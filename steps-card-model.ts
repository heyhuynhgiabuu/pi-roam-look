import type { JsonValue } from "@earendil-works/pi-roam/v1";
import type { CallStatus, CardCall } from "@earendil-works/pi-roam/v1/web/transcript";
import {
	parseStepItems,
	parseUpdateStepsDetails,
	type StepItem,
	type StepsRunSnapshot,
	type StepsSummary,
	summarizeSteps,
} from "./contract.ts";

export type ResolvedStepsCardState = {
	readonly steps: readonly StepItem[];
	readonly active: boolean;
	readonly summary: StepsSummary;
	readonly defaultOpen: boolean;
	readonly isOpen: boolean;
	readonly showPill: boolean;
};

/** Whether a tool call ended in failure or interruption and should expose its error output. */
export function isFailedCall(status: CallStatus): boolean {
	return status === "error" || status === "interrupted";
}

/** Reads step items from committed tool details first, falling back to call arguments. */
export function stepsFromCall(
	call: Pick<CardCall, "args"> & { readonly details?: JsonValue },
): readonly StepItem[] | undefined {
	const fromDetails = parseUpdateStepsDetails(call.details);
	if (fromDetails !== undefined) return fromDetails.steps;
	if (call.args.kind === "object" && "steps" in call.args.value) {
		return parseStepItems(call.args.value.steps);
	}
	return undefined;
}

/** Compact step count suffix for ActivityRow / StepsPane labels (e.g. `2/4`), omitted when all steps are skipped. */
export function progressTag(steps: readonly StepItem[] | undefined): string | undefined {
	if (steps === undefined || steps.length === 0) return undefined;
	const summary = summarizeSteps(steps);
	if (summary.denom === 0) return undefined;
	return `${summary.done}/${summary.denom}`;
}

/** Only the first `update_steps` call of a run mounts the inline checklist card. */
export function isAnchoredStepsResult(details: JsonValue | undefined): boolean {
	return parseUpdateStepsDetails(details)?.anchor === true;
}

/**
 * Pure display state for the inline card:
 * - While `active`: expanded card only (no summary pill above it).
 * - Once settled: summary pill visible; defaults collapsed when all non-skipped steps are `done`,
 *   expanded when incomplete/paused/failed, and respects manual toggle override.
 */
export function resolveStepsCardState(
	fallbackSteps: readonly StepItem[],
	liveRun: StepsRunSnapshot | undefined,
	override: boolean | null,
): ResolvedStepsCardState {
	const steps = liveRun?.steps ?? fallbackSteps;
	const active = liveRun?.active ?? false;
	const summary = summarizeSteps(steps);
	const defaultOpen = !summary.allComplete;
	const isOpen = active ? true : (override ?? defaultOpen);
	return {
		steps,
		active,
		summary,
		defaultOpen,
		isOpen,
		showPill: !active,
	};
}
