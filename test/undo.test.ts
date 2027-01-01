import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as context, type SessionId, until, withTicks } from "@earendil-works/pi-roam/v1";
import { type ConversationKey, INPUT_ENTRY } from "@earendil-works/pi-roam/v1/harness";
import { ChatEntry } from "@earendil-works/pi-roam/v1/sessions";
import { callsAnswer, within } from "@earendil-works/pi-roam/v1/testing";
import { LookUndo } from "../contract.ts";
import { atomicWriteFile, hashFileIfSafe, resolveSafeWorkspacePath, sha256Hex } from "../undo-paths.ts";
import { clearPendingApply, setPendingApply, takePendingApply } from "../undo-state.ts";
import { LookUndoStore } from "../undo-store.ts";
import { startSessions } from "./sessions.ts";

const LOOK = fileURLToPath(new URL("../", import.meta.url));

function userEntryIds(entries: readonly { id: number; kind: string }[]): number[] {
	return entries.filter((entry) => entry.kind === INPUT_ENTRY).map((entry) => entry.id);
}

describe("undo path confinement & safety", () => {
	it("accepts in-workspace paths (including new nested files) and rejects escapes, symlinks, and .git internals", async () => {
		const root = await mkdtemp(join(tmpdir(), "work-look-paths-"));
		const outside = await mkdtemp(join(tmpdir(), "work-look-outside-"));
		try {
			mkdirSync(join(root, "src"), { recursive: true });
			mkdirSync(join(root, ".git", "hooks"), { recursive: true });
			writeFileSync(join(root, "src", "app.ts"), "export const x = 1;\n");
			writeFileSync(join(outside, "secret.txt"), "outside");
			symlinkSync(join(outside, "secret.txt"), join(root, "src", "link-file.txt"));
			symlinkSync(outside, join(root, "link-dir"));

			const okExisting = resolveSafeWorkspacePath(root, "src/app.ts");
			assert.equal(okExisting.ok, true);
			if (okExisting.ok) assert.equal(okExisting.displayPath, "src/app.ts");

			const okNestedNew = resolveSafeWorkspacePath(root, "src/nested/new-file.ts");
			assert.equal(okNestedNew.ok, true);
			if (okNestedNew.ok) assert.equal(okNestedNew.displayPath, "src/nested/new-file.ts");

			const escapeRel = resolveSafeWorkspacePath(root, "../escape.txt");
			assert.deepEqual(escapeRel, { ok: false, reason: "outside_root" });

			const escapeAbs = resolveSafeWorkspacePath(root, join(outside, "secret.txt"));
			assert.deepEqual(escapeAbs, { ok: false, reason: "outside_root" });

			const symlinkFile = resolveSafeWorkspacePath(root, "src/link-file.txt");
			assert.deepEqual(symlinkFile, { ok: false, reason: "symlink" });

			const symlinkAncestor = resolveSafeWorkspacePath(root, "link-dir/secret.txt");
			assert.deepEqual(symlinkAncestor, { ok: false, reason: "symlink" });

			const gitConfig = resolveSafeWorkspacePath(root, ".git/config");
			assert.deepEqual(gitConfig, { ok: false, reason: "git_internal" });

			const gitUpper = resolveSafeWorkspacePath(root, ".GIT/config");
			assert.deepEqual(gitUpper, { ok: false, reason: "git_internal" });

			const gitNested = resolveSafeWorkspacePath(root, "sub/.Git/hooks/pre-commit");
			assert.deepEqual(gitNested, { ok: false, reason: "git_internal" });

			const dirResult = resolveSafeWorkspacePath(root, "src");
			assert.deepEqual(dirResult, { ok: false, reason: "directory" });

			const hashed = hashFileIfSafe(join(root, "src", "app.ts"), 1024);
			assert.equal(hashed.kind, "file");
			if (hashed.kind === "file") {
				assert.equal(hashed.sha256, sha256Hex(Buffer.from("export const x = 1;\n")));
			}

			const tooLarge = hashFileIfSafe(join(root, "src", "app.ts"), 4);
			assert.equal(tooLarge.kind, "too_large");

			const linkHash = hashFileIfSafe(join(root, "src", "link-file.txt"), 1024);
			assert.equal(linkHash.kind, "symlink");

			// Unreadable file (`chmod 000`) returns `not_file` safely instead of throwing out of hashFileIfSafe.
			if (process.platform !== "win32" && typeof process.getuid === "function" && process.getuid() !== 0) {
				const unreadable = join(root, "src", "unreadable.txt");
				writeFileSync(unreadable, "secret");
				chmodSync(unreadable, 0o000);
				try {
					assert.deepEqual(hashFileIfSafe(unreadable, 1024), { kind: "not_file" });
				} finally {
					chmodSync(unreadable, 0o644);
				}
			}

			// Plan-scoped clearPendingApply never clears a newer plan queued for the same conversation.
			const sess = "01900000-0000-7000-8000-000000000001" as SessionId;
			const conv = "2" as ConversationKey;
			setPendingApply(sess, conv, "plan-new", "redo");
			clearPendingApply(sess, conv, "plan-stale");
			assert.equal(takePendingApply(sess, conv)?.planId, "plan-new");

			assert.throws(() => atomicWriteFile(join(root, "src", "link-file.txt"), Buffer.from("nope")));
		} finally {
			await rm(root, { recursive: true, force: true });
			await rm(outside, { recursive: true, force: true });
		}
	});
});

describe("LookUndoStore persistence, idempotency, caps, and fail-open", () => {
	it("keeps original pre-call snapshot on idempotent replay, drops failed no-ops, enforces blob cap, and fails open on corrupt JSON", async () => {
		const dir = await mkdtemp(join(tmpdir(), "work-look-undo-store-"));
		try {
			const store = new LookUndoStore(dir, { maxFileBytes: 1024, maxStoreBytes: 600 });
			const bufA = Buffer.alloc(400, "a");
			const bufB = Buffer.alloc(400, "b");
			const hashA = sha256Hex(bufA);
			const hashB = sha256Hex(bufB);

			// First beforeTool capture for call-1.
			store.recordBeforeFile({
				callId: "call-1",
				rootCallId: "call-1",
				runFirstEntryId: 1,
				conversation: "1" as ConversationKey,
				rootDir: "/tmp/ws",
				canonicalPath: "/tmp/ws/a.txt",
				displayPath: "a.txt",
				disk: { kind: "file", sha256: hashA, bytes: bufA, size: bufA.byteLength },
			});
			// Re-running beforeTool after an approval sleep must keep original `bufA`.
			store.recordBeforeFile({
				callId: "call-1",
				rootCallId: "call-1",
				runFirstEntryId: 1,
				conversation: "1" as ConversationKey,
				rootDir: "/tmp/ws",
				canonicalPath: "/tmp/ws/a.txt",
				displayPath: "a.txt",
				disk: { kind: "file", sha256: hashB, bytes: bufB, size: bufB.byteLength },
			});
			assert.equal(store.findFileTouch("call-1")?.beforeHash, hashA);

			// Failed OR succeeding no-op tool call is dropped cleanly so untouched files never trigger false conflicts.
			store.recordBeforeFile({
				callId: "call-fail",
				rootCallId: "call-fail",
				runFirstEntryId: 2,
				conversation: "1" as ConversationKey,
				rootDir: "/tmp/ws",
				canonicalPath: "/tmp/ws/b.txt",
				displayPath: "b.txt",
				disk: { kind: "missing" },
			});
			store.recordAfterFile("call-fail", true, { kind: "missing" });
			assert.equal(store.findFileTouch("call-fail"), undefined);

			store.recordBeforeFile({
				callId: "call-noop-ok",
				rootCallId: "call-noop-ok",
				runFirstEntryId: 2,
				conversation: "1" as ConversationKey,
				rootDir: "/tmp/ws",
				canonicalPath: "/tmp/ws/noop.txt",
				displayPath: "noop.txt",
				disk: { kind: "file", sha256: hashA, bytes: bufA, size: bufA.byteLength },
			});
			store.recordAfterFile("call-noop-ok", false, {
				kind: "file",
				sha256: hashA,
				bytes: bufA,
				size: bufA.byteLength,
			});
			assert.equal(store.findFileTouch("call-noop-ok"), undefined);

			// Multi-edit run (call-1 + call-1b in run 1) is evicted as a whole run group without bisecting.
			store.recordBeforeFile({
				callId: "call-1b",
				rootCallId: "call-1b",
				runFirstEntryId: 1,
				conversation: "1" as ConversationKey,
				rootDir: "/tmp/ws",
				canonicalPath: "/tmp/ws/a.txt",
				displayPath: "a.txt",
				disk: { kind: "file", sha256: hashA, bytes: bufA, size: bufA.byteLength },
			});

			// Exceeding maxStoreBytes (600) with a second 400-byte blob on the SAME file (`a.txt`) strips
			// only the oldest run's blobs without poisoning the new turn's intact pre-turn checkpoint.
			store.recordBeforeFile({
				callId: "call-2",
				rootCallId: "call-2",
				runFirstEntryId: 3,
				conversation: "1" as ConversationKey,
				rootDir: "/tmp/ws",
				canonicalPath: "/tmp/ws/a.txt",
				displayPath: "a.txt",
				disk: { kind: "file", sha256: hashB, bytes: bufB, size: bufB.byteLength },
			});
			assert.equal(store.findFileTouch("call-1")?.beforeBlob, null);
			assert.equal(store.findFileTouch("call-1")?.uncheckpointed, true);
			assert.equal(store.findFileTouch("call-1b")?.beforeBlob, null);
			assert.equal(store.findFileTouch("call-1b")?.uncheckpointed, true);
			assert.equal(store.findFileTouch("call-2")?.beforeBlob, hashB);
			assert.equal(store.findFileTouch("call-2")?.uncheckpointed, undefined);
			assert.equal(store.hasBlob(hashA), false);
			assert.equal(store.hasBlob(hashB), true);

			// peekPendingPlan keeps the plan intact for Retry until takePendingPlan consumes it.
			store.putPendingPlan({
				kind: "undo",
				planId: "plan-peek",
				fromConversation: "1" as ConversationKey,
				toConversation: "2" as ConversationKey,
				restoreFiles: false,
				overwriteConflicts: false,
				fileOps: [],
				summary: "retryable",
				createdAt: Date.now(),
			});
			assert.equal(store.peekPendingPlan("plan-peek", "undo")?.planId, "plan-peek");
			assert.equal(store.peekPendingPlan("plan-peek", "undo")?.planId, "plan-peek");
			assert.equal(store.takePendingPlan("plan-peek", "undo")?.planId, "plan-peek");
			assert.equal(store.peekPendingPlan("plan-peek", "undo"), undefined);

			// A large active reverse checkpoint must NOT drain unrelated turn touches in enforceBounds().
			const bigReverse = Buffer.alloc(700, "r");
			const revHash = store.writeBlob(bigReverse);
			store.setRedo(
				{
					conversation: "2" as ConversationKey,
					targetConversation: "1" as ConversationKey,
					hasFiles: true,
					restoredFileCount: 1,
					deletedFileCount: 0,
					skippedConflictCount: 0,
					summary: "big",
					createdAt: Date.now(),
					reverseId: "rev-1",
				},
				{
					id: "rev-1",
					createdAt: Date.now(),
					files: [
						{
							rootDir: "/tmp/ws",
							canonicalPath: "/tmp/ws/rev.txt",
							displayPath: "rev.txt",
							existedBeforeUndo: true,
							beforeUndoHash: revHash,
							beforeUndoBlob: revHash,
							existedAfterUndo: false,
							expectedAfterUndoHash: null,
						},
					],
				},
			);
			assert.notEqual(store.findFileTouch("call-2"), undefined);
			assert.equal(store.hasBlob(revHash), true);

			// Persists & reloads cleanly.
			const reloaded = new LookUndoStore(dir, { maxFileBytes: 1024, maxStoreBytes: 600 });
			assert.equal(reloaded.findFileTouch("call-2")?.beforeHash, hashB);

			// Corrupt JSON fails open without throwing.
			writeFileSync(store.indexPath, "{not-valid-json", "utf8");
			const recovered = new LookUndoStore(dir);
			assert.deepEqual(recovered.listTouches(), []);
			assert.equal(recovered.getRedo(), null);
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});
});

describe("work.look Undo & file checkpoints end-to-end", () => {
	it("rewinds middle turn, restores & deletes files, supports 2nd undo across forked lineage, first-turn empty rewind, and redo", async () => {
		const folder = await mkdtemp(join(tmpdir(), "work-look-undo-e2e-"));
		writeFileSync(join(folder, "existing.txt"), "v0", "utf8");
		const sessions = await startSessions(LOOK, folder);
		try {
			const session = await sessions.make([
				// Turn 1: modify existing.txt -> v1, create t1.txt
				callsAnswer([
					{ tool: "write", args: { path: "existing.txt", content: "v1" } },
					{ tool: "write", args: { path: "t1.txt", content: "one" } },
				]),
				"Turn 1 done.",
				// Turn 2 (and Turn 3 on forked conv2, since faux provider indexes by context's assistant turns)
				callsAnswer([
					{ tool: "edit", args: { path: "existing.txt", oldText: "v1", newText: "v2" } },
					{ tool: "write", args: { path: "t2.txt", content: "two" } },
				]),
				"Turn 2 done.",
			]);

			const conv1 = await sessions.mainKey(session);
			await sessions.send(session, "First prompt");
			await sessions.answer(session, "Turn 1 done.");
			assert.equal(readFileSync(join(folder, "existing.txt"), "utf8"), "v1");
			assert.equal(readFileSync(join(folder, "t1.txt"), "utf8"), "one");

			await sessions.send(session, "Second prompt");
			await sessions.answer(session, "Turn 2 done.");
			assert.equal(readFileSync(join(folder, "existing.txt"), "utf8"), "v2");
			assert.equal(readFileSync(join(folder, "t2.txt"), "utf8"), "two");

			const view1 = await sessions.conversationView(session, conv1);
			const [entry1, entry2] = userEntryIds(view1.entries);
			assert.ok(entry1 !== undefined && entry2 !== undefined);

			// Preview Turn 2 before undoing.
			const preview2 = await sessions.asOwner(async (ctx) => {
				const undo = withTicks(await ctx.get(LookUndo, { session }), "configure")!;
				return undo.preview({ conversation: conv1, entryId: entry2 }, ctx);
			});
			assert.equal(preview2.turnsRewound, 1);
			assert.equal(preview2.busy, false);
			assert.equal(preview2.hadBash, false);
			assert.equal(preview2.messagePreview, "Second prompt");
			assert.deepEqual(
				preview2.files.map((f) => ({ path: f.path, action: f.action, conflict: f.conflict })),
				[
					{ path: "existing.txt", action: "restore", conflict: false },
					{ path: "t2.txt", action: "delete", conflict: false },
				],
			);

			// Step 1: prepareRewind (disk MUST remain untouched until step 3 applyRestore!).
			const prepared2 = await sessions.asOwner(async (ctx) => {
				const undo = withTicks(await ctx.get(LookUndo, { session }), "configure")!;
				return undo.prepareRewind(
					{ fromConversation: conv1, entryId: entry2, restoreFiles: true, overwriteConflicts: false },
					ctx,
				);
			});
			assert.equal(prepared2.restoredText, "Second prompt");
			assert.notEqual(prepared2.newConversation, conv1);
			assert.equal(readFileSync(join(folder, "existing.txt"), "utf8"), "v2");
			assert.equal(existsSync(join(folder, "t2.txt")), true);

			// Step 2: switch main conversation on the server.
			await sessions.setMain(session, prepared2.newConversation);
			assert.equal(await sessions.mainKey(session), prepared2.newConversation);

			// Step 3: applyRestore mutates files and publishes live Redo state.
			const applied2 = await sessions.asOwner(async (ctx) => {
				const undo = withTicks(await ctx.get(LookUndo, { session }), "configure")!;
				return undo.applyRestore({ planId: prepared2.planId }, ctx);
			});
			assert.deepEqual(applied2.restored, ["existing.txt"]);
			assert.deepEqual(applied2.deleted, ["t2.txt"]);
			assert.deepEqual(applied2.skippedConflicts, []);
			assert.deepEqual(applied2.errors, []);
			assert.equal(readFileSync(join(folder, "existing.txt"), "utf8"), "v1");
			assert.equal(existsSync(join(folder, "t2.txt")), false);
			assert.equal(readFileSync(join(folder, "t1.txt"), "utf8"), "one");

			// Verify Redo banner state is published live on the rewound conversation.
			const redoLive = await sessions.asOwner(async (ctx) => {
				const undo = withTicks(await ctx.get(LookUndo, { session }), "configure")!;
				return until(
					undo.redo,
					(value) => value !== null && value.conversation === prepared2.newConversation,
					within("live redo banner", ctx),
				);
			});
			assert.equal(redoLive?.targetConversation, conv1);
			assert.equal(redoLive?.restoredFileCount, 1);
			assert.equal(redoLive?.deletedFileCount, 1);

			// Test Redo: restores BOTH previous conversation branch AND undone files!
			const preparedRedo = await sessions.asOwner(async (ctx) => {
				const undo = withTicks(await ctx.get(LookUndo, { session }), "configure")!;
				return undo.prepareRedo({ conversation: prepared2.newConversation }, ctx);
			});
			assert.equal(preparedRedo.targetConversation, conv1);
			await sessions.setMain(session, conv1);
			const appliedRedo = await sessions.asOwner(async (ctx) => {
				const undo = withTicks(await ctx.get(LookUndo, { session }), "configure")!;
				return undo.applyRedo({ planId: preparedRedo.planId }, ctx);
			});
			assert.deepEqual(appliedRedo.errors, []);
			assert.equal(readFileSync(join(folder, "existing.txt"), "utf8"), "v2");
			assert.equal(readFileSync(join(folder, "t2.txt"), "utf8"), "two");

			// Rewind Turn 2 again, then run Turn 3 on the FORKED conversation, then do a 2nd Undo to Turn 1 (first entry!).
			const prepAgain = await sessions.asOwner(async (ctx) => {
				const undo = withTicks(await ctx.get(LookUndo, { session }), "configure")!;
				return undo.prepareRewind(
					{ fromConversation: conv1, entryId: entry2, restoreFiles: true, overwriteConflicts: false },
					ctx,
				);
			});
			const conv2 = prepAgain.newConversation;
			await sessions.setMain(session, conv2);
			await sessions.asOwner(async (ctx) => {
				const undo = withTicks(await ctx.get(LookUndo, { session }), "configure")!;
				await undo.applyRestore({ planId: prepAgain.planId }, ctx);
			});
			assert.equal(readFileSync(join(folder, "existing.txt"), "utf8"), "v1");

			// Run a new turn on forked conversation conv2 (also auto-clears stale Redo banner!).
			await sessions.send(session, "Third prompt on fork");
			await sessions.answer(session, "Turn 2 done.");
			assert.equal(readFileSync(join(folder, "existing.txt"), "utf8"), "v2");
			assert.equal(readFileSync(join(folder, "t2.txt"), "utf8"), "two");

			// Stale Redo banner must have been cleared once a new turn started on conv2.
			const redoAfterNewTurn = await sessions.asOwner(async (ctx) => {
				const undo = withTicks(await ctx.get(LookUndo, { session }), "configure")!;
				return until(undo.redo, (value) => value === null, within("redo cleared on new turn", ctx));
			});
			assert.equal(redoAfterNewTurn, null);

			// Preview undoing back to Turn 1 (`entry1`) from forked conversation `conv2`:
			// MUST attribute BOTH Turn 1 (from parent conv1) AND the new turn (from conv2),
			// restoring `existing.txt` -> "v0" and deleting BOTH `t1.txt` and `t2.txt`!
			const previewForked = await sessions.asOwner(async (ctx) => {
				const undo = withTicks(await ctx.get(LookUndo, { session }), "configure")!;
				return undo.preview({ conversation: conv2, entryId: entry1 }, ctx);
			});
			assert.equal(previewForked.turnsRewound, 2);
			assert.deepEqual(
				previewForked.files.map((f) => ({ path: f.path, action: f.action, conflict: f.conflict })),
				[
					{ path: "existing.txt", action: "restore", conflict: false },
					{ path: "t1.txt", action: "delete", conflict: false },
					{ path: "t2.txt", action: "delete", conflict: false },
				],
			);

			// Rewinding the VERY FIRST turn (`entry1`) creates an empty ownerless conversation and restores original files!
			const prepFirst = await sessions.asOwner(async (ctx) => {
				const undo = withTicks(await ctx.get(LookUndo, { session }), "configure")!;
				return undo.prepareRewind(
					{ fromConversation: conv2, entryId: entry1, restoreFiles: true, overwriteConflicts: false },
					ctx,
				);
			});
			assert.equal(prepFirst.restoredText, "First prompt");
			await sessions.setMain(session, prepFirst.newConversation);
			const appliedFirst = await sessions.asOwner(async (ctx) => {
				const undo = withTicks(await ctx.get(LookUndo, { session }), "configure")!;
				return undo.applyRestore({ planId: prepFirst.planId }, ctx);
			});
			assert.deepEqual(appliedFirst.restored, ["existing.txt"]);
			assert.deepEqual(appliedFirst.deleted, ["t1.txt", "t2.txt"]);
			assert.equal(readFileSync(join(folder, "existing.txt"), "utf8"), "v0");
			assert.equal(existsSync(join(folder, "t1.txt")), false);
			assert.equal(existsSync(join(folder, "t2.txt")), false);

			const emptyView = await sessions.conversationView(session, prepFirst.newConversation);
			assert.equal(emptyView.entries.length, 0);
		} finally {
			await sessions.close();
			await rm(folder, { recursive: true, force: true });
		}
	});

	it("detects manual disk conflicts (skipping by default, overwriting only when opted in), flags bash, and enforces viewer/outsider ticks", async () => {
		const folder = await mkdtemp(join(tmpdir(), "work-look-undo-conflicts-"));
		writeFileSync(join(folder, "note.txt"), "initial", "utf8");
		const sessions = await startSessions(LOOK, folder);
		try {
			const session = await sessions.make([
				callsAnswer([
					{ tool: "write", args: { path: "note.txt", content: "agent-edit" } },
					{ tool: "bash", args: { command: "echo ok" } },
				]),
				"Edited and ran bash.",
			]);

			const conv1 = await sessions.mainKey(session);
			await sessions.send(session, "Edit note and run bash");
			await sessions.answer(session, "Edited and ran bash.");
			assert.equal(readFileSync(join(folder, "note.txt"), "utf8"), "agent-edit");

			const view = await sessions.conversationView(session, conv1);
			const [entry1] = userEntryIds(view.entries);
			assert.ok(entry1 !== undefined);

			// User manually edits `note.txt` after the turn finished.
			writeFileSync(join(folder, "note.txt"), "manual-user-edit", "utf8");

			const preview = await sessions.asOwner(async (ctx) => {
				const undo = withTicks(await ctx.get(LookUndo, { session }), "configure")!;
				return undo.preview({ conversation: conv1, entryId: entry1 }, ctx);
			});
			assert.equal(preview.hadBash, true);
			assert.deepEqual(preview.files, [
				{ path: "note.txt", action: "restore", conflict: true, reason: "modified_on_disk" },
			]);

			// Security: outsider is denied; viewer gets `copyText` (read) ONLY and CANNOT access `configure` methods or `redo`.
			await assert.rejects(
				() =>
					sessions.asOutsider("Mallory", async (ctx) => {
						const undo = withTicks(await ctx.get(LookUndo, { session }), "read");
						assert.ok(undo !== undefined);
						return undo.copyText({ conversation: conv1, entryId: entry1 }, ctx);
					}),
				/denied|forbidden|no access/i,
			);

			const viewerResult = await sessions.asRole("Viewer", session, "viewer", async (ctx) => {
				const ref = await ctx.get(LookUndo, { session });
				const asRead = withTicks(ref, "read");
				const asConfigure = withTicks(ref, "configure");
				const copied = asRead ? await asRead.copyText({ conversation: conv1, entryId: entry1 }, ctx) : undefined;
				return { copied, hasConfigure: asConfigure !== undefined };
			});
			assert.equal(viewerResult.copied, "Edit note and run bash");
			assert.equal(viewerResult.hasConfigure, false);

			const participantResult = await sessions.asRole("Participant", session, "participant", async (ctx) => {
				const ref = await ctx.get(LookUndo, { session });
				const asRead = withTicks(ref, "read");
				const asConfigure = withTicks(ref, "configure");
				const copied = asRead ? await asRead.copyText({ conversation: conv1, entryId: entry1 }, ctx) : undefined;
				return { copied, hasConfigure: asConfigure !== undefined };
			});
			assert.equal(participantResult.copied, "Edit note and run bash");
			assert.equal(participantResult.hasConfigure, false);

			// ChatEntry (`to: "people"`) is copyable via `copyText` but rejected by `preview` / `prepareRewind`.
			await sessions.send(session, "Side chat to teammates", "people");
			const viewWithChat = await sessions.conversationView(session, conv1);
			const chatEntry = viewWithChat.entries.find((e) => e.kind === ChatEntry.kind);
			assert.ok(chatEntry !== undefined, "chat entry should be committed");
			const copiedChat = await sessions.asOwner(async (ctx) => {
				const undo = withTicks(await ctx.get(LookUndo, { session }), "read")!;
				return undo.copyText({ conversation: conv1, entryId: chatEntry.id }, ctx);
			});
			assert.equal(copiedChat, "Side chat to teammates");
			await assert.rejects(
				() =>
					sessions.asOwner(async (ctx) => {
						const undo = withTicks(await ctx.get(LookUndo, { session }), "configure")!;
						return undo.preview({ conversation: conv1, entryId: chatEntry.id }, ctx);
					}),
				/Only your prompts can be undone/i,
			);

			// Rewind with overwriteConflicts: false preserves manual user edit!
			const prepSafe = await sessions.asOwner(async (ctx) => {
				const undo = withTicks(await ctx.get(LookUndo, { session }), "configure")!;
				return undo.prepareRewind(
					{ fromConversation: conv1, entryId: entry1, restoreFiles: true, overwriteConflicts: false },
					ctx,
				);
			});
			const resSafe = await sessions.asOwner(async (ctx) => {
				const undo = withTicks(await ctx.get(LookUndo, { session }), "configure")!;
				return undo.applyRestore({ planId: prepSafe.planId }, ctx);
			});
			assert.deepEqual(resSafe.skippedConflicts, ["note.txt"]);
			assert.equal(readFileSync(join(folder, "note.txt"), "utf8"), "manual-user-edit");

			// Rewind with overwriteConflicts: true explicitly overwrites back to "initial".
			const prepForce = await sessions.asOwner(async (ctx) => {
				const undo = withTicks(await ctx.get(LookUndo, { session }), "configure")!;
				return undo.prepareRewind(
					{ fromConversation: conv1, entryId: entry1, restoreFiles: true, overwriteConflicts: true },
					ctx,
				);
			});
			const resForce = await sessions.asOwner(async (ctx) => {
				const undo = withTicks(await ctx.get(LookUndo, { session }), "configure")!;
				return undo.applyRestore({ planId: prepForce.planId }, ctx);
			});
			assert.deepEqual(resForce.restored, ["note.txt"]);
			assert.equal(readFileSync(join(folder, "note.txt"), "utf8"), "initial");
		} finally {
			await sessions.close();
			await rm(folder, { recursive: true, force: true });
		}
	});

	it("does not leak steered touches from an abandoned branch after rewinding a mid-run steer", async () => {
		const folder = await mkdtemp(join(tmpdir(), "work-look-undo-steer-"));
		writeFileSync(join(folder, "a.txt"), "v0", "utf8");
		const sessions = await startSessions(LOOK, folder);
		try {
			const session = await sessions.make([
				// Step 1 of initial run: edit a.txt v0 -> v1 and pause briefly via bash so a steer queues mid-run.
				callsAnswer([
					{ tool: "write", args: { path: "a.txt", content: "v1" } },
					{ tool: "bash", args: { command: "sleep 0.35" } },
				]),
				// Steered step inside the SAME run (shares LiveRun.first!): edit a.txt v1 -> v2 and create b.txt.
				callsAnswer([
					{ tool: "edit", args: { path: "a.txt", oldText: "v1", newText: "v2" } },
					{ tool: "write", args: { path: "b.txt", content: "steered" } },
				]),
				"Steered run finished.",
			]);

			const conv1 = await sessions.mainKey(session);
			await sessions.send(session, "Initial turn");
			// Queue a steer while the initial run is busy in `sleep 0.35`.
			await new Promise((r) => setTimeout(r, 100));
			await sessions.send(session, "Steer mid-run");
			await sessions.answer(session, "Steered run finished.");

			assert.equal(readFileSync(join(folder, "a.txt"), "utf8"), "v2");
			assert.equal(readFileSync(join(folder, "b.txt"), "utf8"), "steered");

			const view1 = await sessions.conversationView(session, conv1);
			const [entry1, steerEntry] = userEntryIds(view1.entries);
			assert.ok(entry1 !== undefined && steerEntry !== undefined);

			// Rewind the steered message -> restores a.txt to v1 and deletes steered b.txt.
			const prepSteer = await sessions.asOwner(async (ctx) => {
				const undo = withTicks(await ctx.get(LookUndo, { session }), "configure")!;
				return undo.prepareRewind(
					{ fromConversation: conv1, entryId: steerEntry, restoreFiles: true, overwriteConflicts: false },
					ctx,
				);
			});
			const conv2 = prepSteer.newConversation;
			await sessions.setMain(session, conv2);
			const appliedSteer = await sessions.asOwner(async (ctx) => {
				const undo = withTicks(await ctx.get(LookUndo, { session }), "configure")!;
				return undo.applyRestore({ planId: prepSteer.planId }, ctx);
			});
			assert.deepEqual(appliedSteer.restored, ["a.txt"]);
			assert.deepEqual(appliedSteer.deleted, ["b.txt"]);
			assert.equal(readFileSync(join(folder, "a.txt"), "utf8"), "v1");
			assert.equal(existsSync(join(folder, "b.txt")), false);

			// User creates an unrelated b.txt after rewinding the steer.
			writeFileSync(join(folder, "b.txt"), "user-fresh", "utf8");

			// Preview undoing initial turn (`entry1`) on forked conv2:
			// Must NOT leak abandoned steered touches (no false conflict on a.txt, and b.txt must NOT appear!).
			const previewEntry1 = await sessions.asOwner(async (ctx) => {
				const undo = withTicks(await ctx.get(LookUndo, { session }), "configure")!;
				return undo.preview({ conversation: conv2, entryId: entry1 }, ctx);
			});
			assert.deepEqual(
				previewEntry1.files.map((f) => ({ path: f.path, action: f.action, conflict: f.conflict })),
				[{ path: "a.txt", action: "restore", conflict: false }],
			);

			const prepEntry1 = await sessions.asOwner(async (ctx) => {
				const undo = withTicks(await ctx.get(LookUndo, { session }), "configure")!;
				return undo.prepareRewind(
					{ fromConversation: conv2, entryId: entry1, restoreFiles: true, overwriteConflicts: false },
					ctx,
				);
			});
			await sessions.setMain(session, prepEntry1.newConversation);
			const appliedEntry1 = await sessions.asOwner(async (ctx) => {
				const undo = withTicks(await ctx.get(LookUndo, { session }), "configure")!;
				return undo.applyRestore({ planId: prepEntry1.planId }, ctx);
			});
			assert.deepEqual(appliedEntry1.restored, ["a.txt"]);
			assert.deepEqual(appliedEntry1.deleted, []);
			assert.equal(readFileSync(join(folder, "a.txt"), "utf8"), "v0");
			assert.equal(readFileSync(join(folder, "b.txt"), "utf8"), "user-fresh");
		} finally {
			await sessions.close();
			await rm(folder, { recursive: true, force: true });
		}
	});
});
