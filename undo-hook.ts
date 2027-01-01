import type { RegistryValue } from "@earendil-works/pi-roam/v1";
import { conversationKey } from "@earendil-works/pi-roam/v1/harness";
import { GenerationTask, hook, LiveDoc, ToolTask } from "@earendil-works/pi-roam/v1/worker";
import type { Holding, OpenHarness } from "@earendil-works/pi-roam/v1/worker/harness";
import { hashFileIfSafe, resolveSafeWorkspacePath } from "./undo-paths.ts";
import type { LookUndoStore } from "./undo-store.ts";

const THIS_DEVICE_KIND = "pi.environments.this-device";

function isLocalThisDevice(holding: Holding | undefined | null, machineId: string): boolean {
	if (holding === undefined || holding === null) return false;
	for (const list of holding.things.values()) {
		for (const item of list) {
			if (item.kind === THIS_DEVICE_KIND && String(item.thing) === machineId) return true;
		}
	}
	return false;
}

function isFileMutationTool(name: string, args: Record<string, unknown> | undefined): string | undefined {
	if (name !== "write" && name !== "edit") return undefined;
	if (args === undefined) return undefined;
	const rawPath = args.path;
	if (typeof rawPath !== "string" || rawPath.trim().length === 0) return undefined;
	return rawPath;
}

const READONLY_TERMINAL_TOOLS = new Set([
	"pi__terminals__tools__list",
	"pi__terminals__tools__read",
	"pi__terminals__tools__capture",
]);

function isShellTool(name: string): boolean {
	if (name === "bash" || name === "powershell") return true;
	return name.startsWith("pi__terminals__tools__") && !READONLY_TERMINAL_TOOLS.has(name);
}

/**
 * ToolTask + GenerationTask hooks for local file checkpointing and stale-redo cleanup.
 * Every hook fails open (never throws, never blocks or alters tool execution).
 */
export function createUndoHooks(
	store: LookUndoStore,
	session: RegistryValue<OpenHarness | undefined>,
	held: RegistryValue<Holding | undefined | null>,
) {
	return [
		hook(ToolTask, {
			beforeTool: async (call, api, context) => {
				try {
					const harness = session.value;
					if (harness === undefined) return undefined;
					const record = await harness.durable.commit((tx) => tx.conversation(api.conversationId), context);
					if (record?.owner !== undefined) return undefined;

					const conversation = conversationKey(api.conversationId);
					const live = await api.snapshot(LiveDoc, api.conversationId, context);
					const runFirstEntryId = live?.run?.first;
					const callId = call.id;
					const rootCallId = call.parent?.callId ?? callId;

					if (isShellTool(call.name)) {
						store.recordBash({
							callId,
							rootCallId,
							...(runFirstEntryId === undefined ? {} : { runFirstEntryId }),
							conversation,
						});
						return undefined;
					}

					const rawPath = isFileMutationTool(call.name, call.arguments);
					if (rawPath === undefined) return undefined;

					const location = await harness.location(conversation, context);
					if (location === undefined) return undefined;

					if (!isLocalThisDevice(held.value, String(location.machine))) {
						store.recordRemote({
							callId,
							rootCallId,
							...(runFirstEntryId === undefined ? {} : { runFirstEntryId }),
							conversation,
						});
						return undefined;
					}

					const safe = resolveSafeWorkspacePath(location.folder, rawPath);
					if (!safe.ok) return undefined;

					const disk = hashFileIfSafe(safe.canonicalPath, store.maxFileBytes);
					store.recordBeforeFile({
						callId,
						rootCallId,
						...(runFirstEntryId === undefined ? {} : { runFirstEntryId }),
						conversation,
						rootDir: safe.realRoot,
						canonicalPath: safe.canonicalPath,
						displayPath: safe.displayPath,
						disk,
					});
				} catch {
					// Fail open: checkpointing must never block or fail a tool call.
				}
				return undefined;
			},

			afterTool: async (call, result) => {
				try {
					const touch = store.findFileTouch(call.id);
					if (touch === undefined) return undefined;
					const disk = hashFileIfSafe(touch.canonicalPath, store.maxFileBytes);
					store.recordAfterFile(call.id, result.isError === true, disk);
				} catch {
					// Fail open: never alter tool results on checkpoint I/O errors.
				}
				return undefined;
			},
		}),

		hook(GenerationTask, {
			beforeRequest: (_request, api) => {
				try {
					const redo = store.getRedo();
					if (redo !== null && redo.conversation === conversationKey(api.conversationId)) {
						store.clearRedo();
					}
				} catch {
					// Ignore.
				}
				return undefined;
			},
		}),
	];
}
