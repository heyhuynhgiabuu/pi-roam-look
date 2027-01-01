import {
	arr,
	bool,
	int,
	method,
	nul,
	obj,
	oneOf,
	opt,
	Session,
	SessionId,
	type Static,
	str,
	union,
} from "@earendil-works/pi-roam/v1";
import { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import { lookPlugin } from "./plugin.ts";

export const MAX_CHECKPOINT_FILE_BYTES = 5 * 1024 * 1024;
export const MAX_CHECKPOINT_STORE_BYTES = 50 * 1024 * 1024;
export const MAX_PREVIEW_FILES = 200;
export const MAX_UNDO_SUMMARY_LENGTH = 200;

export const UndoFileActionSchema = oneOf("restore", "delete");
export type UndoFileAction = Static<typeof UndoFileActionSchema>;

export const UndoFilePreviewSchema = obj({
	path: str({ min: 1, max: 1024 }),
	action: UndoFileActionSchema,
	conflict: bool(),
	reason: opt(str({ max: 200 })),
});
export type UndoFilePreview = Static<typeof UndoFilePreviewSchema>;

export const UndoPreviewSchema = obj({
	conversation: ConversationKey,
	entryId: int({ min: 1 }),
	messagePreview: str({ max: MAX_UNDO_SUMMARY_LENGTH }),
	turnsRewound: int({ min: 1 }),
	busy: bool(),
	remoteTouched: bool(),
	hadBash: bool(),
	skippedLargeCount: int({ min: 0 }),
	uncheckpointedCount: int({ min: 0 }),
	files: arr(UndoFilePreviewSchema, { max: MAX_PREVIEW_FILES }),
});
export type UndoPreview = Static<typeof UndoPreviewSchema>;

export const PreparedRewindSchema = obj({
	planId: str({ min: 1, max: 128 }),
	newConversation: ConversationKey,
	restoredText: str(),
	fileCount: int({ min: 0 }),
});
export type PreparedRewind = Static<typeof PreparedRewindSchema>;

export const PreparedRedoSchema = obj({
	planId: str({ min: 1, max: 128 }),
	targetConversation: ConversationKey,
	fileCount: int({ min: 0 }),
});
export type PreparedRedo = Static<typeof PreparedRedoSchema>;

export const RestoreResultSchema = obj({
	restored: arr(str()),
	deleted: arr(str()),
	skippedConflicts: arr(str()),
	errors: arr(str()),
});
export type RestoreResult = Static<typeof RestoreResultSchema>;

export const RedoBannerStateSchema = obj({
	conversation: ConversationKey,
	targetConversation: ConversationKey,
	hasFiles: bool(),
	restoredFileCount: int({ min: 0 }),
	deletedFileCount: int({ min: 0 }),
	skippedConflictCount: int({ min: 0 }),
	summary: str({ max: MAX_UNDO_SUMMARY_LENGTH }),
	createdAt: int({ min: 0 }),
});
export type RedoBannerState = Static<typeof RedoBannerStateSchema>;

/** Session-hosted conversation rewind, local file checkpointing, and redo state. */
export const LookUndo = lookPlugin.remote("undo", {
	version: 1,
	params: { session: SessionId },
	hostAddress: ({ session }) => Session({ session }),
	admission: obj({}),
	state: {
		redo: union([RedoBannerStateSchema, nul()]),
	},
	methods: {
		copyText: method(obj({ conversation: ConversationKey, entryId: int({ min: 1 }) }), str()),
		preview: method(obj({ conversation: ConversationKey, entryId: int({ min: 1 }) }), UndoPreviewSchema),
		prepareRewind: method(
			obj({
				fromConversation: ConversationKey,
				entryId: int({ min: 1 }),
				restoreFiles: bool(),
				overwriteConflicts: bool(),
			}),
			PreparedRewindSchema,
		),
		applyRestore: method(obj({ planId: str({ min: 1, max: 128 }) }), RestoreResultSchema),
		prepareRedo: method(obj({ conversation: ConversationKey }), PreparedRedoSchema),
		applyRedo: method(obj({ planId: str({ min: 1, max: 128 }) }), RestoreResultSchema),
		dismissRedo: method(obj({}), nul()),
	},
	ticks: {
		read: { gives: ["copyText"] },
		configure: {
			gives: [
				"read",
				"redo",
				"preview",
				"prepareRewind",
				"applyRestore",
				"prepareRedo",
				"applyRedo",
				"dismissRedo",
			],
		},
	},
});
