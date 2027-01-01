import {
	arr,
	bool,
	checkValue,
	int,
	type JsonValue,
	lit,
	obj,
	Session,
	SessionId,
	type Static,
	str,
	union,
} from "@earendil-works/pi-roam/v1";
import { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import { lookPlugin } from "./plugin.ts";

export { messages } from "./messages.ts";
export {
	LookUndo,
	MAX_CHECKPOINT_FILE_BYTES,
	MAX_CHECKPOINT_STORE_BYTES,
	MAX_PREVIEW_FILES,
	MAX_UNDO_SUMMARY_LENGTH,
	type PreparedRedo,
	type PreparedRewind,
	type RedoBannerState,
	type RestoreResult,
	type UndoFileAction,
	type UndoFilePreview,
	type UndoPreview,
} from "./undo-contract.ts";

export const UPDATE_STEPS_TOOL = "update_steps";
export const MAX_STEPS = 12;
export const MAX_TITLE_LENGTH = 160;
export const MAX_RUNS_PER_CONVERSATION = 200;
export const MAX_RUNS_GLOBAL = 1000;

export const STEP_STATUSES = ["pending", "in_progress", "done", "skipped", "failed"] as const;
export type StepStatus = (typeof STEP_STATUSES)[number];

export const StepStatusSchema = union([
	lit("pending"),
	lit("in_progress"),
	lit("done"),
	lit("skipped"),
	lit("failed"),
]);

export const StepItemSchema = obj({
	title: str({ min: 1, max: MAX_TITLE_LENGTH }),
	status: StepStatusSchema,
});

export type StepItem = Static<typeof StepItemSchema>;

export const StepsRunSnapshotSchema = obj({
	runKey: str({ min: 1, max: 128 }),
	steps: arr(StepItemSchema, { min: 1, max: MAX_STEPS }),
	active: bool(),
	updatedAt: int({ min: 0 }),
});

export type StepsRunSnapshot = Static<typeof StepsRunSnapshotSchema>;

/** Session-hosted live checklist runs per conversation, bounded to recent history. */
export const LookSteps = lookPlugin.remote("steps", {
	version: 1,
	params: { session: SessionId, conversation: ConversationKey },
	hostAddress: ({ session }) => Session({ session }),
	admission: obj({}),
	state: {
		runs: arr(StepsRunSnapshotSchema, { max: MAX_RUNS_PER_CONVERSATION }),
	},
	ticks: {
		read: { gives: ["runs"] },
	},
});

export type UpdateStepsDetails = {
	anchor: boolean;
	conversation: ConversationKey;
	runKey: string;
	steps: StepItem[];
};

export type StepsSummary = {
	readonly total: number;
	readonly done: number;
	readonly inProgress: number;
	readonly pending: number;
	readonly skipped: number;
	readonly failed: number;
	readonly denom: number;
	readonly ratio: number;
	readonly allComplete: boolean;
};

const VALID_STATUSES: ReadonlySet<string> = new Set(STEP_STATUSES);

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Validates an untrusted array of step items (tool details, args, or persisted disk state). */
export function parseStepItems(raw: unknown): StepItem[] | undefined {
	if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_STEPS) return undefined;
	const items: StepItem[] = [];
	for (const entry of raw) {
		if (!isRecord(entry)) return undefined;
		if (typeof entry.title !== "string") return undefined;
		const title = entry.title.trim();
		if (title.length === 0 || title.length > MAX_TITLE_LENGTH) return undefined;
		if (typeof entry.status !== "string" || !VALID_STATUSES.has(entry.status)) return undefined;
		items.push({ title, status: entry.status as StepStatus });
	}
	return items;
}

/** Parses committed `update_steps` tool details from Durable transcript entries. */
export function parseUpdateStepsDetails(raw: JsonValue | undefined): UpdateStepsDetails | undefined {
	if (!isRecord(raw)) return undefined;
	if (typeof raw.anchor !== "boolean") return undefined;
	if (typeof raw.conversation !== "string" || checkValue(ConversationKey, raw.conversation) !== undefined)
		return undefined;
	if (typeof raw.runKey !== "string" || raw.runKey.length === 0 || raw.runKey.length > 128) return undefined;
	const steps = parseStepItems(raw.steps);
	if (steps === undefined) return undefined;
	return {
		anchor: raw.anchor,
		conversation: raw.conversation as ConversationKey,
		runKey: raw.runKey,
		steps,
	};
}

/** Computes pill progress counts; denominator excludes `skipped` steps and guards `0/0`. */
export function summarizeSteps(steps: readonly StepItem[]): StepsSummary {
	let done = 0;
	let inProgress = 0;
	let pending = 0;
	let skipped = 0;
	let failed = 0;
	for (const step of steps) {
		switch (step.status) {
			case "done":
				done += 1;
				break;
			case "in_progress":
				inProgress += 1;
				break;
			case "pending":
				pending += 1;
				break;
			case "skipped":
				skipped += 1;
				break;
			case "failed":
				failed += 1;
				break;
		}
	}
	const total = steps.length;
	const denom = total - skipped;
	const ratio = denom === 0 ? 1 : done / denom;
	const allComplete = denom === 0 ? failed === 0 : done === denom && failed === 0;
	return { total, done, inProgress, pending, skipped, failed, denom, ratio, allComplete };
}
