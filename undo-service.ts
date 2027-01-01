import { randomUUID } from "node:crypto";
import { unlinkSync } from "node:fs";
import type { Conversation, Cursor, EntryRecord } from "@earendil-works/pi-durable";
import { type Context, invalid, type RegistryValue, until } from "@earendil-works/pi-roam/v1";
import {
	type ConversationKey,
	conversationId,
	conversationKey,
	INPUT_ENTRY,
	inputAuthor,
	saidParts,
} from "@earendil-works/pi-roam/v1/harness";
import { type ChatData, ChatEntry } from "@earendil-works/pi-roam/v1/sessions";
import { LiveDoc } from "@earendil-works/pi-roam/v1/worker";
import type { OpenHarness } from "@earendil-works/pi-roam/v1/worker/harness";
import {
	MAX_PREVIEW_FILES,
	MAX_UNDO_SUMMARY_LENGTH,
	type PreparedRedo,
	type PreparedRewind,
	type RestoreResult,
	type UndoFilePreview,
	type UndoPreview,
} from "./undo-contract.ts";
import { atomicWriteFile, hashFileIfSafe, resolveSafeWorkspacePath } from "./undo-paths.ts";
import type {
	FileTouchRecord,
	LookUndoStore,
	PlannedFileOp,
	ReverseFileRecord,
} from "./undo-store.ts";

const MAX_SCAN_ENTRIES = 5000;
const PAGE_SIZE = 200;

type TextPart = { readonly type: "text"; readonly text: string };

function isTextPart(part: unknown): part is TextPart {
	return (
		part !== null &&
		typeof part === "object" &&
		(part as { type?: unknown }).type === "text" &&
		typeof (part as { text?: unknown }).text === "string"
	);
}

/** Extracts clean person-authored text from an entry (stripping sender block, chat digest, and mention expansions). */
export function extractCleanUserText(entry: EntryRecord, allowChat: boolean): string | undefined {
	if (entry.kind === ChatEntry.kind) {
		if (!allowChat) return undefined;
		const data = entry.data as unknown as ChatData | undefined;
		return typeof data?.said === "string" ? data.said : undefined;
	}
	if (entry.kind !== INPUT_ENTRY) return undefined;
	const author = inputAuthor(entry);
	if (author?.kind !== "person") return undefined;

	const rawContent = (entry.model?.[0] as { content?: unknown } | undefined)?.content;
	if (typeof rawContent === "string") return rawContent;
	if (!Array.isArray(rawContent)) return "";
	const parts = saidParts(rawContent, entry);
	return parts
		.filter(isTextPart)
		.map((part) => part.text)
		.join("\n\n");
}

function summarizeMessage(text: string): string {
	const compact = text.replace(/\s+/g, " ").trim();
	if (compact.length <= MAX_UNDO_SUMMARY_LENGTH) return compact;
	return `${compact.slice(0, MAX_UNDO_SUMMARY_LENGTH - 1)}…`;
}

async function openHarness(
	harnessRegistry: RegistryValue<OpenHarness | undefined>,
	ctx: Context,
): Promise<OpenHarness> {
	const opened = (await until(harnessRegistry, (value) => value !== undefined, ctx))!;
	if (opened.closing) throw invalid("args", "This session is closed.");
	return opened;
}

async function openTopLevelConversation(
	opened: OpenHarness,
	key: ConversationKey,
	ctx: Context,
): Promise<Conversation> {
	const id = conversationId(key);
	const conv = await opened.durable.conversation(id, ctx);
	if (conv === undefined) throw invalid("args", "Conversation not found.");
	const record = await opened.durable.commit((tx) => tx.conversation(id), ctx);
	if (record?.owner !== undefined) throw invalid("args", "Undo is only available on the main conversation.");
	return conv;
}

async function listEntriesFrom(conv: Conversation, minEntryId: number, ctx: Context): Promise<EntryRecord[]> {
	const all: EntryRecord[] = [];
	let cursor: Cursor | undefined;
	while (all.length < MAX_SCAN_ENTRIES) {
		const page = await conv.entries(
			{ minEntryId: minEntryId as EntryRecord["id"], order: "ascending" },
			PAGE_SIZE,
			cursor,
			ctx,
		);
		all.push(...page.items);
		if (page.next === undefined || page.items.length === 0) return all;
		cursor = page.next;
	}
	throw invalid("args", "Too many entries after this message to undo safely.");
}

async function findPreviousEntryId(
	conv: Conversation,
	entryId: number,
	ctx: Context,
): Promise<EntryRecord["id"] | undefined> {
	if (entryId <= 1) return undefined;
	const page = await conv.entries(
		{ maxEntryId: (entryId - 1) as EntryRecord["id"], order: "descending" },
		1,
		undefined,
		ctx,
	);
	return page.items[0]?.id;
}

type CollectedScope = {
	readonly turnsRewound: number;
	readonly hadBash: boolean;
	readonly remoteTouched: boolean;
	readonly skippedLargeCount: number;
	readonly uncheckpointedCount: number;
	readonly previews: UndoFilePreview[];
	readonly fileOps: PlannedFileOp[];
};

function collectCallIds(entries: readonly EntryRecord[]): Set<string> {
	const callIds = new Set<string>();
	for (const entry of entries) {
		const messages = entry.model;
		if (!Array.isArray(messages)) continue;
		for (const msg of messages) {
			if (msg === null || typeof msg !== "object") continue;
			const role = (msg as { role?: unknown }).role;
			if (role === "toolResult") {
				const toolCallId = (msg as { toolCallId?: unknown }).toolCallId;
				if (typeof toolCallId === "string" && toolCallId.length > 0) callIds.add(toolCallId);
			} else if (role === "assistant") {
				const content = (msg as { content?: unknown }).content;
				if (!Array.isArray(content)) continue;
				for (const block of content) {
					if (
						block !== null &&
						typeof block === "object" &&
						(block as { type?: unknown }).type === "toolCall" &&
						typeof (block as { id?: unknown }).id === "string"
					) {
						callIds.add((block as { id: string }).id);
					}
				}
			}
		}
	}
	return callIds;
}

/**
 * Matches a touch strictly by tool-call ancestry in `rewoundSlice` (including multi-level nested
 * `executeTool()` calls whose `callId` is `<parentCallId>/<key>`), never by `runFirstEntryId`,
 * so steered turns from an abandoned branch never leak into a forked conversation.
 */
function matchesCallAncestry(callIds: ReadonlySet<string>, callId: string, rootCallId: string): boolean {
	if (callIds.has(callId) || callIds.has(rootCallId)) return true;
	let cursor = rootCallId;
	for (;;) {
		const slash = cursor.lastIndexOf("/");
		if (slash <= 0) return false;
		cursor = cursor.slice(0, slash);
		if (callIds.has(cursor)) return true;
	}
}

function collectRewoundScope(store: LookUndoStore, rewoundSlice: readonly EntryRecord[]): CollectedScope {
	let turnsRewound = 0;
	for (const entry of rewoundSlice) {
		if (entry.kind === INPUT_ENTRY && inputAuthor(entry)?.kind === "person") turnsRewound += 1;
	}
	if (turnsRewound < 1) turnsRewound = 1;

	const callIds = collectCallIds(rewoundSlice);
	const matched = store
		.listTouches()
		.filter((touch) => matchesCallAncestry(callIds, touch.callId, touch.rootCallId))
		.sort((a, b) => a.seq - b.seq);

	let hadBash = false;
	let remoteTouched = false;
	const byPath = new Map<string, { first: FileTouchRecord; last: FileTouchRecord; skippedLarge: boolean; uncheckpointed: boolean }>();

	for (const touch of matched) {
		if (touch.kind === "bash") {
			hadBash = true;
			continue;
		}
		if (touch.kind === "remote") {
			remoteTouched = true;
			continue;
		}
		if (touch.settled && !touch.changed) continue;
		const existing = byPath.get(touch.canonicalPath);
		if (existing === undefined) {
			byPath.set(touch.canonicalPath, {
				first: touch,
				last: touch,
				skippedLarge: touch.skippedLarge === true,
				uncheckpointed: touch.uncheckpointed === true,
			});
		} else {
			existing.last = touch;
			if (touch.skippedLarge === true) existing.skippedLarge = true;
			if (touch.uncheckpointed === true) existing.uncheckpointed = true;
		}
	}

	const targetEntryId = rewoundSlice[0]?.id;
	let skippedLargeCount = 0;
	let uncheckpointedCount = 0;
	const previews: UndoFilePreview[] = [];
	const fileOps: PlannedFileOp[] = [];

	for (const group of byPath.values()) {
		if (group.skippedLarge) {
			skippedLargeCount += 1;
			continue;
		}
		if (group.uncheckpointed || store.isPathEvictedAtOrAfter(group.first.canonicalPath, targetEntryId)) {
			uncheckpointedCount += 1;
			continue;
		}

		const { first, last } = group;
		const action: "restore" | "delete" = first.existedBefore ? "restore" : "delete";
		if (action === "restore" && (first.beforeBlob === null || !store.hasBlob(first.beforeBlob))) {
			uncheckpointedCount += 1;
			continue;
		}

		const safe = resolveSafeWorkspacePath(first.rootDir, first.displayPath);
		if (!safe.ok || safe.canonicalPath !== first.canonicalPath) {
			if (previews.length < MAX_PREVIEW_FILES) {
				previews.push({
					path: first.displayPath,
					action,
					conflict: true,
					reason: "path_changed",
				});
			}
			continue;
		}

		const disk = hashFileIfSafe(first.canonicalPath, store.maxFileBytes);
		// Skip files that already match the target pre-turn state.
		if (action === "restore" && disk.kind === "file" && disk.sha256 === first.beforeHash) continue;
		if (action === "delete" && disk.kind === "missing") continue;

		let conflict = false;
		let reason: string | undefined;
		const expectedHash = last.settled ? (last.existsAfter ? (last.afterHash ?? null) : null) : null;

		if (disk.kind === "symlink" || disk.kind === "not_file") {
			conflict = true;
			reason = "path_changed";
		} else if (disk.kind === "too_large") {
			conflict = true;
			reason = "too_large";
		} else {
			const currentHash = disk.kind === "file" ? disk.sha256 : null;
			if (!last.settled || currentHash !== expectedHash) {
				conflict = true;
				reason = "modified_on_disk";
			}
		}

		if (previews.length >= MAX_PREVIEW_FILES) {
			uncheckpointedCount += 1;
			continue;
		}

		previews.push({
			path: first.displayPath,
			action,
			conflict,
			...(reason === undefined ? {} : { reason }),
		});

		if (disk.kind !== "symlink" && disk.kind !== "not_file") {
			fileOps.push({
				rootDir: first.rootDir,
				canonicalPath: first.canonicalPath,
				displayPath: first.displayPath,
				action,
				settled: last.settled,
				beforeHash: first.beforeHash,
				beforeBlob: first.beforeBlob,
				expectedHash: last.settled ? expectedHash : null,
			});
		}
	}

	return {
		turnsRewound,
		hadBash,
		remoteTouched,
		skippedLargeCount,
		uncheckpointedCount,
		previews,
		fileOps,
	};
}

export function createUndoService(
	store: LookUndoStore,
	harnessRegistry: RegistryValue<OpenHarness | undefined>,
) {
	return {
		copyText: async (
			{ conversation, entryId }: { readonly conversation: ConversationKey; readonly entryId: number },
			ctx: Context,
		): Promise<string> => {
			const opened = await openHarness(harnessRegistry, ctx);
			const conv = await opened.durable.conversation(conversationId(conversation), ctx);
			if (conv === undefined) throw invalid("args", "Conversation not found.");
			const page = await conv.entries(
				{ minEntryId: entryId as EntryRecord["id"], maxEntryId: entryId as EntryRecord["id"], order: "ascending" },
				5,
				undefined,
				ctx,
			);
			const entry = page.items.find((item) => item.id === entryId);
			if (entry === undefined) throw invalid("args", "Message not found.");
			const text = extractCleanUserText(entry, true);
			if (text === undefined) throw invalid("args", "Message cannot be copied as user text.");
			return text;
		},

		preview: async (
			{ conversation, entryId }: { readonly conversation: ConversationKey; readonly entryId: number },
			ctx: Context,
		): Promise<UndoPreview> => {
			const opened = await openHarness(harnessRegistry, ctx);
			const conv = await openTopLevelConversation(opened, conversation, ctx);
			const busy = await conv.commit(async (tx) => (await tx.doc(LiveDoc, conv.id)).run !== undefined, ctx);
			const rewoundSlice = await listEntriesFrom(conv, entryId, ctx);
			const target = rewoundSlice[0];
			if (target === undefined || target.id !== entryId) {
				throw invalid("args", "Message not found in this conversation.");
			}

			const text = extractCleanUserText(target, false);
			if (text === undefined) throw invalid("args", "Only your prompts can be undone.");

			const scope = collectRewoundScope(store, rewoundSlice);
			return {
				conversation,
				entryId,
				messagePreview: summarizeMessage(text),
				turnsRewound: scope.turnsRewound,
				busy,
				remoteTouched: scope.remoteTouched,
				hadBash: scope.hadBash,
				skippedLargeCount: scope.skippedLargeCount,
				uncheckpointedCount: scope.uncheckpointedCount,
				files: scope.previews,
			};
		},

		prepareRewind: async (
			{
				fromConversation,
				entryId,
				restoreFiles,
				overwriteConflicts,
			}: {
				readonly fromConversation: ConversationKey;
				readonly entryId: number;
				readonly restoreFiles: boolean;
				readonly overwriteConflicts: boolean;
			},
			ctx: Context,
		): Promise<PreparedRewind> => {
			const opened = await openHarness(harnessRegistry, ctx);
			const conv = await openTopLevelConversation(opened, fromConversation, ctx);
			const busy = await conv.commit(async (tx) => (await tx.doc(LiveDoc, conv.id)).run !== undefined, ctx);
			if (busy) {
				throw invalid("args", "Wait for the current response to finish or stop it before undoing.");
			}

			const rewoundSlice = await listEntriesFrom(conv, entryId, ctx);
			const target = rewoundSlice[0];
			if (target === undefined || target.id !== entryId) {
				throw invalid("args", "Message not found in this conversation.");
			}

			const restoredText = extractCleanUserText(target, false);
			if (restoredText === undefined) throw invalid("args", "Only your prompts can be undone.");

			const scope = collectRewoundScope(store, rewoundSlice);
			const previousEntryId = await findPreviousEntryId(conv, entryId, ctx);
			const created =
				previousEntryId !== undefined
					? await conv.fork(previousEntryId, { ownership: { kind: "ownerless" } }, ctx)
					: await opened.durable.createConversation({ ownership: { kind: "ownerless" } }, ctx);

			const newConversation = conversationKey(created.id);
			const planId = randomUUID();
			const fileOps = restoreFiles ? scope.fileOps : [];

			store.putPendingPlan({
				kind: "undo",
				planId,
				fromConversation,
				toConversation: newConversation,
				restoreFiles,
				overwriteConflicts,
				fileOps,
				summary: summarizeMessage(restoredText),
				createdAt: Date.now(),
			});

			return {
				planId,
				newConversation,
				restoredText,
				fileCount: fileOps.length,
			};
		},

		applyRestore: async ({ planId }: { readonly planId: string }, ctx: Context): Promise<RestoreResult> => {
			const opened = await openHarness(harnessRegistry, ctx);
			const peeked = store.peekPendingPlan(planId, "undo");
			if (peeked === undefined) throw invalid("args", "Undo plan expired or already applied.");

			const targetConv = await openTopLevelConversation(opened, peeked.toConversation, ctx);
			const targetBusy = await targetConv.commit(
				async (tx) => (await tx.doc(LiveDoc, targetConv.id)).run !== undefined,
				ctx,
			);
			if (targetBusy) {
				throw invalid("args", "Wait for the current response to finish before restoring files.");
			}
			const sourceConv = await openTopLevelConversation(opened, peeked.fromConversation, ctx);
			const sourceBusy = await sourceConv.commit(
				async (tx) => (await tx.doc(LiveDoc, sourceConv.id)).run !== undefined,
				ctx,
			);
			if (sourceBusy) {
				throw invalid("args", "Wait for the current response to finish before restoring files.");
			}

			// Consume plan synchronously after async guards so transient busy rejections preserve Retry restore.
			const plan = store.takePendingPlan(planId, "undo");
			if (plan === undefined) throw invalid("args", "Undo plan expired or already applied.");

			const restored: string[] = [];
			const deleted: string[] = [];
			const skippedConflicts: string[] = [];
			const errors: string[] = [];
			const reverseFiles: ReverseFileRecord[] = [];

			if (plan.restoreFiles && plan.fileOps.length > 0) {
				for (const op of plan.fileOps) {
					const safe = resolveSafeWorkspacePath(op.rootDir, op.displayPath);
					if (!safe.ok || safe.canonicalPath !== op.canonicalPath) {
						errors.push(`${op.displayPath}: unsafe path`);
						continue;
					}

					const disk = hashFileIfSafe(op.canonicalPath, store.maxFileBytes);
					if (disk.kind === "symlink" || disk.kind === "not_file") {
						errors.push(`${op.displayPath}: path changed to symlink or directory`);
						continue;
					}

					// Skip if already matching desired pre-turn state.
					if (op.action === "restore" && disk.kind === "file" && disk.sha256 === op.beforeHash) continue;
					if (op.action === "delete" && disk.kind === "missing") continue;

					// Live conflict re-check immediately before touching disk; unsettled touches always count as conflicts.
					const currentHash = disk.kind === "file" ? disk.sha256 : null;
					const conflicted = !op.settled || disk.kind === "too_large" || currentHash !== op.expectedHash;
					if (conflicted && !plan.overwriteConflicts) {
						skippedConflicts.push(op.displayPath);
						continue;
					}

					// Capture reverse checkpoint of current disk bytes before mutating.
					let beforeUndoBlob: string | null = null;
					if (disk.kind === "file") {
						try {
							beforeUndoBlob = store.writeBlob(disk.bytes);
						} catch {
							errors.push(`${op.displayPath}: failed to save redo backup`);
							continue;
						}
					} else if (disk.kind === "too_large") {
						errors.push(`${op.displayPath}: current file exceeds 5 MiB backup limit`);
						continue;
					}

					try {
						if (op.action === "restore") {
							if (op.beforeBlob === null) {
								errors.push(`${op.displayPath}: missing checkpoint blob`);
								continue;
							}
							const targetBytes = store.readBlob(op.beforeBlob);
							if (targetBytes === undefined) {
								errors.push(`${op.displayPath}: missing checkpoint blob`);
								continue;
							}
							atomicWriteFile(op.canonicalPath, targetBytes);
							restored.push(op.displayPath);
							reverseFiles.push({
								rootDir: op.rootDir,
								canonicalPath: op.canonicalPath,
								displayPath: op.displayPath,
								existedBeforeUndo: disk.kind === "file",
								beforeUndoHash: currentHash,
								beforeUndoBlob,
								existedAfterUndo: true,
								expectedAfterUndoHash: op.beforeHash,
							});
						} else {
							unlinkSync(op.canonicalPath);
							deleted.push(op.displayPath);
							reverseFiles.push({
								rootDir: op.rootDir,
								canonicalPath: op.canonicalPath,
								displayPath: op.displayPath,
								existedBeforeUndo: disk.kind === "file",
								beforeUndoHash: currentHash,
								beforeUndoBlob,
								existedAfterUndo: false,
								expectedAfterUndoHash: null,
							});
						}
					} catch (error) {
						errors.push(`${op.displayPath}: ${error instanceof Error ? error.message : String(error)}`);
					}
				}
			}

			const reverseId = reverseFiles.length > 0 ? randomUUID() : null;
			const now = Date.now();
			store.setRedo(
				{
					conversation: plan.toConversation,
					targetConversation: plan.fromConversation,
					hasFiles: reverseFiles.length > 0,
					restoredFileCount: restored.length,
					deletedFileCount: deleted.length,
					skippedConflictCount: skippedConflicts.length,
					summary: plan.summary,
					createdAt: now,
					reverseId,
				},
				reverseId === null ? null : { id: reverseId, createdAt: now, files: reverseFiles },
			);

			return { restored, deleted, skippedConflicts, errors };
		},

		prepareRedo: async (
			{ conversation }: { readonly conversation: ConversationKey },
			ctx: Context,
		): Promise<PreparedRedo> => {
			const opened = await openHarness(harnessRegistry, ctx);
			const redo = store.getPersistedRedo();
			if (redo === null || redo.conversation !== conversation) {
				throw invalid("args", "Nothing to redo for this conversation.");
			}

			const currentConv = await openTopLevelConversation(opened, conversation, ctx);
			const busy = await currentConv.commit(async (tx) => (await tx.doc(LiveDoc, currentConv.id)).run !== undefined, ctx);
			if (busy) {
				throw invalid("args", "Wait for the current response to finish or stop it before redoing.");
			}

			// Verify target conversation still exists before committing to switching back.
			await openTopLevelConversation(opened, redo.targetConversation, ctx);

			const reverse = redo.reverseId === null ? undefined : store.getReverse(redo.reverseId);
			const planId = randomUUID();
			store.putPendingPlan({
				kind: "redo",
				planId,
				fromConversation: conversation,
				targetConversation: redo.targetConversation,
				reverseId: redo.reverseId,
				createdAt: Date.now(),
			});

			return {
				planId,
				targetConversation: redo.targetConversation,
				fileCount: reverse?.files.length ?? 0,
			};
		},

		applyRedo: async ({ planId }: { readonly planId: string }, ctx: Context): Promise<RestoreResult> => {
			const opened = await openHarness(harnessRegistry, ctx);
			const peeked = store.peekPendingPlan(planId, "redo");
			if (peeked === undefined) throw invalid("args", "Redo plan expired or already applied.");

			const targetConv = await openTopLevelConversation(opened, peeked.targetConversation, ctx);
			const targetBusy = await targetConv.commit(
				async (tx) => (await tx.doc(LiveDoc, targetConv.id)).run !== undefined,
				ctx,
			);
			if (targetBusy) {
				throw invalid("args", "Wait for the current response to finish before redoing.");
			}
			const sourceConv = await openTopLevelConversation(opened, peeked.fromConversation, ctx);
			const sourceBusy = await sourceConv.commit(
				async (tx) => (await tx.doc(LiveDoc, sourceConv.id)).run !== undefined,
				ctx,
			);
			if (sourceBusy) {
				throw invalid("args", "Wait for the current response to finish before redoing.");
			}

			const plan = store.takePendingPlan(planId, "redo");
			if (plan === undefined) throw invalid("args", "Redo plan expired or already applied.");

			const restored: string[] = [];
			const deleted: string[] = [];
			const skippedConflicts: string[] = [];
			const errors: string[] = [];

			const reverse = plan.reverseId === null ? undefined : store.getReverse(plan.reverseId);
			if (reverse !== undefined) {
				for (const file of reverse.files) {
					const safe = resolveSafeWorkspacePath(file.rootDir, file.displayPath);
					if (!safe.ok || safe.canonicalPath !== file.canonicalPath) {
						errors.push(`${file.displayPath}: unsafe path`);
						continue;
					}

					const disk = hashFileIfSafe(file.canonicalPath, store.maxFileBytes);
					if (disk.kind === "symlink" || disk.kind === "not_file" || disk.kind === "too_large") {
						skippedConflicts.push(file.displayPath);
						continue;
					}

					const currentHash = disk.kind === "file" ? disk.sha256 : null;
					const matchesAfterUndo = file.existedAfterUndo
						? disk.kind === "file" && currentHash === file.expectedAfterUndoHash
						: disk.kind === "missing";
					if (!matchesAfterUndo) {
						skippedConflicts.push(file.displayPath);
						continue;
					}

					try {
						if (file.existedBeforeUndo) {
							if (file.beforeUndoBlob === null) {
								errors.push(`${file.displayPath}: missing redo backup`);
								continue;
							}
							const bytes = store.readBlob(file.beforeUndoBlob);
							if (bytes === undefined) {
								errors.push(`${file.displayPath}: missing redo backup`);
								continue;
							}
							atomicWriteFile(file.canonicalPath, bytes);
							restored.push(file.displayPath);
						} else if (disk.kind === "file") {
							unlinkSync(file.canonicalPath);
							deleted.push(file.displayPath);
						}
					} catch (error) {
						errors.push(`${file.displayPath}: ${error instanceof Error ? error.message : String(error)}`);
					}
				}
			}

			store.clearRedo();
			return { restored, deleted, skippedConflicts, errors };
		},

		dismissRedo: async (): Promise<null> => {
			store.clearRedo();
			return null;
		},
	};
}
