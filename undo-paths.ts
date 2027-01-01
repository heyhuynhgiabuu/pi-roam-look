import { createHash, randomBytes } from "node:crypto";
import {
	chmodSync,
	lstatSync,
	mkdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

export type SafePathFailureReason =
	| "empty"
	| "root_missing"
	| "outside_root"
	| "symlink"
	| "directory"
	| "git_internal";

export type SafePathResult =
	| {
			readonly ok: true;
			readonly realRoot: string;
			readonly canonicalPath: string;
			readonly displayPath: string;
	  }
	| {
			readonly ok: false;
			readonly reason: SafePathFailureReason;
	  };

export type DiskFileState =
	| { readonly kind: "missing" }
	| { readonly kind: "symlink" }
	| { readonly kind: "not_file" }
	| { readonly kind: "too_large"; readonly size: number }
	| { readonly kind: "file"; readonly sha256: string; readonly bytes: Buffer; readonly size: number };

export function sha256Hex(data: Buffer): string {
	return createHash("sha256").update(data).digest("hex");
}

function hasGitSegment(relPath: string): boolean {
	return relPath.split(/[\\/]+/).some((segment) => segment.toLowerCase() === ".git");
}

function expandHome(rawPath: string): string {
	if (rawPath === "~") return homedir();
	if (rawPath.startsWith("~/") || rawPath.startsWith("~\\")) return join(homedir(), rawPath.slice(2));
	return rawPath;
}

function isStrictSubpath(realRoot: string, candidate: string): string | undefined {
	const rel = relative(realRoot, candidate);
	if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return undefined;
	return rel;
}

/**
 * Resolves `rawPath` within `rootDir`, rejecting escapes outside the resolved root,
 * any symlink at the target or along existing ancestor segments inside the root,
 * directories, and `.git` internals (case-insensitively).
 */
export function resolveSafeWorkspacePath(rootDir: string, rawPath: string): SafePathResult {
	const trimmed = rawPath.trim();
	if (trimmed.length === 0) return { ok: false, reason: "empty" };

	let realRoot: string;
	try {
		realRoot = realpathSync(rootDir);
	} catch {
		return { ok: false, reason: "root_missing" };
	}

	const expanded = expandHome(trimmed);
	// Normalize an absolute path whose unresolved root prefix aliases `realRoot` (e.g. macOS `/var` -> `/private/var`).
	const resolvedInputRoot = resolve(rootDir);
	let candidate: string;
	if (isAbsolute(expanded)) {
		const abs = resolve(expanded);
		const relToRawRoot = isStrictSubpath(resolvedInputRoot, abs);
		candidate = relToRawRoot !== undefined ? resolve(realRoot, relToRawRoot) : abs;
	} else {
		candidate = resolve(realRoot, expanded);
	}

	const relCandidate = isStrictSubpath(realRoot, candidate);
	if (relCandidate === undefined) return { ok: false, reason: "outside_root" };
	if (hasGitSegment(relCandidate)) return { ok: false, reason: "git_internal" };

	// Walk every segment from `realRoot` downwards without following symlinks so symlinked parents
	// (even pointing outside `realRoot`) are caught explicitly as `symlink`.
	const parts = relCandidate.split(sep);
	let walk = realRoot;
	let deepestExisting = realRoot;
	for (let i = 0; i < parts.length; i += 1) {
		walk = join(walk, parts[i]!);
		try {
			const stat = lstatSync(walk);
			if (stat.isSymbolicLink()) return { ok: false, reason: "symlink" };
			if (i === parts.length - 1 && stat.isDirectory()) return { ok: false, reason: "directory" };
			deepestExisting = walk;
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code === "ENOENT" || code === "ENOTDIR") break;
			return { ok: false, reason: "outside_root" };
		}
	}

	// Final realpath check on the deepest existing ancestor guards against mount/TOCTOU escapes.
	try {
		const realDeepest = realpathSync(deepestExisting);
		if (realDeepest !== realRoot && isStrictSubpath(realRoot, realDeepest) === undefined) {
			return { ok: false, reason: "outside_root" };
		}
	} catch {
		return { ok: false, reason: "outside_root" };
	}

	return {
		ok: true,
		realRoot,
		canonicalPath: candidate,
		displayPath: relCandidate.split(sep).join("/"),
	};
}

/** Stats a file without following symlinks and reads + SHA-256 hashes it when within `maxBytes`. */
export function hashFileIfSafe(canonicalPath: string, maxBytes: number): DiskFileState {
	let stat: ReturnType<typeof lstatSync>;
	try {
		stat = lstatSync(canonicalPath);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return { kind: "missing" };
		return { kind: "not_file" };
	}
	if (stat.isSymbolicLink()) return { kind: "symlink" };
	if (!stat.isFile()) return { kind: "not_file" };
	if (stat.size > maxBytes) return { kind: "too_large", size: stat.size };
	let bytes: Buffer;
	try {
		bytes = readFileSync(canonicalPath);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return { kind: "missing" };
		return { kind: "not_file" };
	}
	if (bytes.byteLength > maxBytes) return { kind: "too_large", size: bytes.byteLength };
	return {
		kind: "file",
		sha256: sha256Hex(bytes),
		bytes,
		size: bytes.byteLength,
	};
}

/** Writes `data` atomically into `targetPath`, preserving existing POSIX mode bits and rejecting symlinks. */
export function atomicWriteFile(targetPath: string, data: Buffer): void {
	const dir = dirname(targetPath);
	mkdirSync(dir, { recursive: true });
	let existingMode: number | undefined;
	try {
		const stat = lstatSync(targetPath);
		if (stat.isSymbolicLink()) throw new Error("Refusing to write through a symlink");
		if (stat.isDirectory()) throw new Error("Refusing to overwrite a directory");
		existingMode = stat.mode & 0o777;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
	const tmp = join(dir, `.work-look-tmp-${process.pid}-${randomBytes(6).toString("hex")}`);
	try {
		writeFileSync(tmp, data);
		if (existingMode !== undefined) {
			try {
				chmodSync(tmp, existingMode);
			} catch {
				// Best-effort POSIX permission preservation.
			}
		}
		renameSync(tmp, targetPath);
	} catch (error) {
		try {
			unlinkSync(tmp);
		} catch {
			// Best-effort cleanup of temp file.
		}
		throw error;
	}
}
