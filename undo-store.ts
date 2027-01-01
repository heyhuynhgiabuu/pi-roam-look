import { randomUUID } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import {
	MAX_CHECKPOINT_FILE_BYTES,
	MAX_CHECKPOINT_STORE_BYTES,
	type RedoBannerState,
} from "./undo-contract.ts";
import { atomicWriteFile, type DiskFileState, sha256Hex } from "./undo-paths.ts";

const STORE_VERSION = 1;
const MAX_TOUCHES = 2000;
const MAX_PENDING_PLANS = 20;
const PENDING_PLAN_TTL_MS = 10 * 60 * 1000;

export type FileTouchRecord = {
	readonly kind: "file";
	readonly seq: number;
	readonly callId: string;
	readonly rootCallId: string;
	readonly runFirstEntryId?: number;
	readonly conversation: ConversationKey;
	readonly rootDir: string;
	readonly canonicalPath: string;
	readonly displayPath: string;
	readonly existedBefore: boolean;
	readonly beforeHash: string | null;
	readonly beforeBlob: string | null;
	readonly beforeSize: number;
	existsAfter?: boolean;
	afterHash?: string | null;
	settled: boolean;
	changed: boolean;
	skippedLarge?: boolean;
	uncheckpointed?: boolean;
};

export type BashTouchRecord = {
	readonly kind: "bash";
	readonly seq: number;
	readonly callId: string;
	readonly rootCallId: string;
	readonly runFirstEntryId?: number;
	readonly conversation: ConversationKey;
};

export type RemoteTouchRecord = {
	readonly kind: "remote";
	readonly seq: number;
	readonly callId: string;
	readonly rootCallId: string;
	readonly runFirstEntryId?: number;
	readonly conversation: ConversationKey;
};

export type TouchRecord = FileTouchRecord | BashTouchRecord | RemoteTouchRecord;

export type ReverseFileRecord = {
	readonly rootDir: string;
	readonly canonicalPath: string;
	readonly displayPath: string;
	readonly existedBeforeUndo: boolean;
	readonly beforeUndoHash: string | null;
	readonly beforeUndoBlob: string | null;
	readonly existedAfterUndo: boolean;
	readonly expectedAfterUndoHash: string | null;
};

export type ReverseCheckpoint = {
	readonly id: string;
	readonly createdAt: number;
	readonly files: ReverseFileRecord[];
};

export type PersistedRedoState = RedoBannerState & {
	readonly reverseId: string | null;
};

type PersistedState = {
	version: number;
	nextSeq: number;
	touches: TouchRecord[];
	evictedByPath: Record<string, number>;
	reverse: ReverseCheckpoint | null;
	redo: PersistedRedoState | null;
};

export type PlannedFileOp = {
	readonly rootDir: string;
	readonly canonicalPath: string;
	readonly displayPath: string;
	readonly action: "restore" | "delete";
	readonly settled: boolean;
	readonly beforeHash: string | null;
	readonly beforeBlob: string | null;
	readonly expectedHash: string | null;
};

export type PendingUndoPlan = {
	readonly kind: "undo";
	readonly planId: string;
	readonly fromConversation: ConversationKey;
	readonly toConversation: ConversationKey;
	readonly restoreFiles: boolean;
	readonly overwriteConflicts: boolean;
	readonly fileOps: PlannedFileOp[];
	readonly summary: string;
	readonly createdAt: number;
};

export type PendingRedoPlan = {
	readonly kind: "redo";
	readonly planId: string;
	readonly fromConversation: ConversationKey;
	readonly targetConversation: ConversationKey;
	readonly reverseId: string | null;
	readonly createdAt: number;
};

export type PendingPlan = PendingUndoPlan | PendingRedoPlan;

export type UndoStoreOptions = {
	readonly maxFileBytes?: number;
	readonly maxStoreBytes?: number;
	readonly now?: () => number;
};

type RedoListener = (redo: RedoBannerState | null) => void;

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function toPublicRedo(redo: PersistedRedoState | null): RedoBannerState | null {
	if (redo === null) return null;
	return {
		conversation: redo.conversation,
		targetConversation: redo.targetConversation,
		hasFiles: redo.hasFiles,
		restoredFileCount: redo.restoredFileCount,
		deletedFileCount: redo.deletedFileCount,
		skippedConflictCount: redo.skippedConflictCount,
		summary: redo.summary,
		createdAt: redo.createdAt,
	};
}

function parsePersistedState(raw: string): PersistedState {
	const parsed: unknown = JSON.parse(raw);
	if (!isRecord(parsed) || parsed.version !== STORE_VERSION) return emptyState();
	const nextSeq = typeof parsed.nextSeq === "number" && Number.isSafeInteger(parsed.nextSeq) && parsed.nextSeq >= 1
		? parsed.nextSeq
		: 1;
	const touches = Array.isArray(parsed.touches)
		? (parsed.touches.filter((item) => isRecord(item) && typeof item.kind === "string") as TouchRecord[])
		: [];
	const reverse = isRecord(parsed.reverse) && typeof parsed.reverse.id === "string" && Array.isArray(parsed.reverse.files)
		? (parsed.reverse as unknown as ReverseCheckpoint)
		: null;
	const redo =
		isRecord(parsed.redo) &&
		typeof parsed.redo.conversation === "string" &&
		typeof parsed.redo.targetConversation === "string"
			? (parsed.redo as unknown as PersistedRedoState)
			: null;
	const evictedByPath: Record<string, number> = {};
	if (isRecord(parsed.evictedByPath)) {
		for (const [key, val] of Object.entries(parsed.evictedByPath)) {
			if (typeof val === "number" && Number.isFinite(val) && val >= 0) evictedByPath[key] = val;
		}
	}
	return { version: STORE_VERSION, nextSeq, touches, evictedByPath, reverse, redo };
}

function emptyState(): PersistedState {
	return { version: STORE_VERSION, nextSeq: 1, touches: [], evictedByPath: {}, reverse: null, redo: null };
}

export class LookUndoStore {
	readonly indexPath: string;
	readonly blobsDir: string;
	readonly maxFileBytes: number;
	readonly maxStoreBytes: number;
	private readonly now: () => number;
	private state: PersistedState;
	private readonly pendingPlans = new Map<string, PendingPlan>();
	private readonly redoListeners = new Set<RedoListener>();

	constructor(baseDir: string, options: UndoStoreOptions = {}) {
		this.indexPath = join(baseDir, "work-look-undo.json");
		this.blobsDir = join(baseDir, "work-look-checkpoints");
		this.maxFileBytes = options.maxFileBytes ?? MAX_CHECKPOINT_FILE_BYTES;
		this.maxStoreBytes = options.maxStoreBytes ?? MAX_CHECKPOINT_STORE_BYTES;
		this.now = options.now ?? (() => Date.now());
		this.state = this.load();
	}

	private load(): PersistedState {
		try {
			if (!existsSync(this.indexPath)) return emptyState();
			return parsePersistedState(readFileSync(this.indexPath, "utf8"));
		} catch {
			return emptyState();
		}
	}

	private save(): void {
		try {
			mkdirSync(dirname(this.indexPath), { recursive: true });
			const tmp = `${this.indexPath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
			writeFileSync(tmp, JSON.stringify(this.state), "utf8");
			renameSync(tmp, this.indexPath);
		} catch {
			// Checkpoint persistence must never crash the worker.
		}
	}

	private blobPath(hash: string): string {
		return join(this.blobsDir, `${hash}.blob`);
	}

	hasBlob(hash: string): boolean {
		if (!/^[a-f0-9]{64}$/.test(hash)) return false;
		return existsSync(this.blobPath(hash));
	}

	readBlob(hash: string): Buffer | undefined {
		if (!this.hasBlob(hash)) return undefined;
		try {
			return readFileSync(this.blobPath(hash));
		} catch {
			return undefined;
		}
	}

	writeBlob(bytes: Buffer): string {
		const hash = sha256Hex(bytes);
		const target = this.blobPath(hash);
		if (!existsSync(target)) {
			mkdirSync(this.blobsDir, { recursive: true });
			atomicWriteFile(target, bytes);
		}
		return hash;
	}

	/** Idempotently records pre-call file state for `(callId, canonicalPath)`. */
	recordBeforeFile(input: {
		readonly callId: string;
		readonly rootCallId: string;
		readonly runFirstEntryId?: number;
		readonly conversation: ConversationKey;
		readonly rootDir: string;
		readonly canonicalPath: string;
		readonly displayPath: string;
		readonly disk: DiskFileState;
	}): void {
		const existing = this.state.touches.find(
			(t): t is FileTouchRecord =>
				t.kind === "file" && t.callId === input.callId && t.canonicalPath === input.canonicalPath,
		);
		if (existing !== undefined) return;

		let existedBefore = false;
		let beforeHash: string | null = null;
		let beforeBlob: string | null = null;
		let beforeSize = 0;
		let skippedLarge: boolean | undefined;
		let uncheckpointed: boolean | undefined;

		switch (input.disk.kind) {
			case "missing":
				existedBefore = false;
				break;
			case "too_large":
				existedBefore = true;
				beforeSize = input.disk.size;
				skippedLarge = true;
				break;
			case "file":
				existedBefore = true;
				beforeHash = input.disk.sha256;
				beforeSize = input.disk.size;
				try {
					beforeBlob = this.writeBlob(input.disk.bytes);
				} catch {
					uncheckpointed = true;
				}
				break;
			case "symlink":
			case "not_file":
				return;
		}

		const record: FileTouchRecord = {
			kind: "file",
			seq: this.state.nextSeq++,
			callId: input.callId,
			rootCallId: input.rootCallId,
			...(input.runFirstEntryId === undefined ? {} : { runFirstEntryId: input.runFirstEntryId }),
			conversation: input.conversation,
			rootDir: input.rootDir,
			canonicalPath: input.canonicalPath,
			displayPath: input.displayPath,
			existedBefore,
			beforeHash,
			beforeBlob,
			beforeSize,
			settled: false,
			changed: false,
			...(skippedLarge ? { skippedLarge: true } : {}),
			...(uncheckpointed ? { uncheckpointed: true } : {}),
		};
		this.state.touches.push(record);
		this.enforceBounds();
		this.save();
	}

	/** Updates post-call disk hash for `callId`; removes no-op touches cleanly regardless of error status. */
	recordAfterFile(callId: string, _isError: boolean, disk: DiskFileState): void {
		const idx = this.state.touches.findIndex((t): t is FileTouchRecord => t.kind === "file" && t.callId === callId);
		if (idx < 0) return;
		const touch = this.state.touches[idx] as FileTouchRecord;

		let existsAfter = false;
		let afterHash: string | null = null;
		if (disk.kind === "file") {
			existsAfter = true;
			afterHash = disk.sha256;
		} else if (disk.kind === "too_large") {
			existsAfter = true;
			touch.skippedLarge = true;
		} else if (disk.kind === "missing") {
			existsAfter = false;
		} else {
			existsAfter = true;
		}

		const changed =
			touch.skippedLarge === true ||
			touch.uncheckpointed === true ||
			touch.existedBefore !== existsAfter ||
			touch.beforeHash !== afterHash;

		if (!changed) {
			this.state.touches.splice(idx, 1);
			this.gcBlobs();
			this.save();
			return;
		}

		touch.existsAfter = existsAfter;
		touch.afterHash = afterHash;
		touch.settled = true;
		touch.changed = true;
		this.save();
	}

	recordBash(input: {
		readonly callId: string;
		readonly rootCallId: string;
		readonly runFirstEntryId?: number;
		readonly conversation: ConversationKey;
	}): void {
		if (this.state.touches.some((t) => t.kind === "bash" && t.callId === input.callId)) return;
		this.state.touches.push({
			kind: "bash",
			seq: this.state.nextSeq++,
			callId: input.callId,
			rootCallId: input.rootCallId,
			...(input.runFirstEntryId === undefined ? {} : { runFirstEntryId: input.runFirstEntryId }),
			conversation: input.conversation,
		});
		this.enforceBounds();
		this.save();
	}

	recordRemote(input: {
		readonly callId: string;
		readonly rootCallId: string;
		readonly runFirstEntryId?: number;
		readonly conversation: ConversationKey;
	}): void {
		if (this.state.touches.some((t) => t.kind === "remote" && t.callId === input.callId)) return;
		this.state.touches.push({
			kind: "remote",
			seq: this.state.nextSeq++,
			callId: input.callId,
			rootCallId: input.rootCallId,
			...(input.runFirstEntryId === undefined ? {} : { runFirstEntryId: input.runFirstEntryId }),
			conversation: input.conversation,
		});
		this.enforceBounds();
		this.save();
	}

	findFileTouch(callId: string): FileTouchRecord | undefined {
		return this.state.touches.find((t): t is FileTouchRecord => t.kind === "file" && t.callId === callId);
	}

	listTouches(): readonly TouchRecord[] {
		return this.state.touches;
	}

	/** Whether an earlier touch on `canonicalPath` at or after `targetEntryId` was dropped past MAX_TOUCHES. */
	isPathEvictedAtOrAfter(canonicalPath: string, targetEntryId: number | undefined): boolean {
		if (targetEntryId === undefined) return false;
		const watermark = this.state.evictedByPath[canonicalPath];
		return watermark !== undefined && watermark >= targetEntryId;
	}

	putPendingPlan(plan: PendingPlan): void {
		this.pruneExpiredPlans();
		while (this.pendingPlans.size >= MAX_PENDING_PLANS) {
			const oldestKey = this.pendingPlans.keys().next().value;
			if (oldestKey === undefined) break;
			this.pendingPlans.delete(oldestKey);
		}
		this.pendingPlans.set(plan.planId, plan);
	}

	peekPendingPlan<K extends PendingPlan["kind"]>(
		planId: string,
		kind: K,
	): Extract<PendingPlan, { kind: K }> | undefined {
		this.pruneExpiredPlans();
		const plan = this.pendingPlans.get(planId);
		if (plan === undefined || plan.kind !== kind) return undefined;
		return plan as Extract<PendingPlan, { kind: K }>;
	}

	takePendingPlan<K extends PendingPlan["kind"]>(planId: string, kind: K): Extract<PendingPlan, { kind: K }> | undefined {
		const plan = this.peekPendingPlan(planId, kind);
		if (plan === undefined) return undefined;
		this.pendingPlans.delete(planId);
		return plan;
	}

	private pruneExpiredPlans(): void {
		const cutoff = this.now() - PENDING_PLAN_TTL_MS;
		for (const [id, plan] of this.pendingPlans) {
			if (plan.createdAt < cutoff) this.pendingPlans.delete(id);
		}
	}

	getRedo(): RedoBannerState | null {
		return toPublicRedo(this.state.redo);
	}

	getPersistedRedo(): PersistedRedoState | null {
		return this.state.redo;
	}

	getReverse(reverseId: string): ReverseCheckpoint | undefined {
		if (this.state.reverse?.id === reverseId) return this.state.reverse;
		return undefined;
	}

	setRedo(redo: PersistedRedoState, reverse: ReverseCheckpoint | null): void {
		this.state.redo = redo;
		this.state.reverse = reverse;
		this.enforceBounds();
		this.save();
		this.notifyRedo();
	}

	clearRedo(): void {
		if (this.state.redo === null && this.state.reverse === null) return;
		this.state.redo = null;
		this.state.reverse = null;
		this.gcBlobs();
		this.save();
		this.notifyRedo();
	}

	subscribeRedo(listener: RedoListener): () => void {
		this.redoListeners.add(listener);
		return () => {
			this.redoListeners.delete(listener);
		};
	}

	private notifyRedo(): void {
		const snapshot = this.getRedo();
		for (const listener of this.redoListeners) listener(snapshot);
	}

	private dropOldestTurnGroup(): boolean {
		const first = this.state.touches[0];
		if (first === undefined) return false;
		const targetRun = first.runFirstEntryId;
		const recordEvicted = (item: TouchRecord) => {
			if (item.kind !== "file") return;
			const runMark = item.runFirstEntryId ?? Number.MAX_SAFE_INTEGER;
			const prev = this.state.evictedByPath[item.canonicalPath] ?? 0;
			if (runMark > prev) this.state.evictedByPath[item.canonicalPath] = runMark;
		};
		if (targetRun === undefined) {
			const dropped = this.state.touches.shift();
			if (dropped !== undefined) recordEvicted(dropped);
		} else {
			for (let i = this.state.touches.length - 1; i >= 0; i -= 1) {
				const item = this.state.touches[i]!;
				if (item.runFirstEntryId === targetRun) {
					recordEvicted(item);
					this.state.touches.splice(i, 1);
				}
			}
		}
		return true;
	}

	/**
	 * Strips blobs from the oldest blob-bearing turn group (marking only that evicted group's touches
	 * `uncheckpointed: true` so later turns' intact pre-turn blobs remain restorable, while rewinding back
	 * through the evicted turn accurately warns).
	 */
	private stripOldestBlobTurnGroup(): boolean {
		const oldest = this.state.touches.find(
			(touch): touch is FileTouchRecord => touch.kind === "file" && touch.beforeBlob !== null,
		);
		if (oldest === undefined) return false;
		const targetRun = oldest.runFirstEntryId;
		let stripped = false;
		for (let i = 0; i < this.state.touches.length; i += 1) {
			const item = this.state.touches[i]!;
			const sameGroup = targetRun === undefined ? item === oldest : item.runFirstEntryId === targetRun;
			if (sameGroup && item.kind === "file" && item.beforeBlob !== null) {
				this.state.touches[i] = {
					...item,
					beforeBlob: null,
					beforeSize: 0,
					uncheckpointed: true,
				};
				stripped = true;
			}
		}
		return stripped;
	}

	private enforceBounds(): void {
		while (this.state.touches.length > MAX_TOUCHES) {
			if (!this.dropOldestTurnGroup()) break;
		}
		this.gcBlobs();
		// Cap touch-referenced blobs independently of the single active reverse checkpoint so a large reverse
		// backup never drains unrelated turn checkpoints.
		let touchBytes = this.measureBlobBytes(this.touchReferencedBlobs());
		while (touchBytes > this.maxStoreBytes) {
			if (!this.stripOldestBlobTurnGroup()) break;
			this.gcBlobs();
			touchBytes = this.measureBlobBytes(this.touchReferencedBlobs());
		}
	}

	private touchReferencedBlobs(): Set<string> {
		const refs = new Set<string>();
		for (const touch of this.state.touches) {
			if (touch.kind === "file" && touch.beforeBlob !== null) refs.add(touch.beforeBlob);
		}
		return refs;
	}

	private referencedBlobs(): Set<string> {
		const refs = this.touchReferencedBlobs();
		if (this.state.reverse !== null) {
			for (const file of this.state.reverse.files) {
				if (file.beforeUndoBlob !== null) refs.add(file.beforeUndoBlob);
			}
		}
		return refs;
	}

	private gcBlobs(): void {
		if (!existsSync(this.blobsDir)) return;
		const refs = this.referencedBlobs();
		try {
			for (const entry of readdirSync(this.blobsDir)) {
				if (!entry.endsWith(".blob")) continue;
				const hash = entry.slice(0, -".blob".length);
				if (!refs.has(hash)) {
					try {
						unlinkSync(join(this.blobsDir, entry));
					} catch {
						// Ignore races or already-removed blobs.
					}
				}
			}
		} catch {
			// Ignore directory scan errors.
		}
	}

	private measureBlobBytes(hashes: ReadonlySet<string>): number {
		if (!existsSync(this.blobsDir) || hashes.size === 0) return 0;
		let total = 0;
		for (const hash of hashes) {
			try {
				total += statSync(this.blobPath(hash)).size;
			} catch {
				// Ignore transient or missing blob.
			}
		}
		return total;
	}
}
