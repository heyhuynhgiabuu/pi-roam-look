import { arr, obj } from "@earendil-works/pi-roam/v1";
import { conversationKey } from "@earendil-works/pi-roam/v1/harness";
import { GenerationTask, hook, LiveDoc } from "@earendil-works/pi-roam/v1/worker";
import { defineTool } from "@earendil-works/pi-roam/v1/worker/harness";
import {
	MAX_STEPS,
	MAX_TITLE_LENGTH,
	parseStepItems,
	StepItemSchema,
	UPDATE_STEPS_TOOL,
	type UpdateStepsDetails,
} from "./contract.ts";
import type { LookStepsStore } from "./steps-store.ts";

export const STEPS_PROMPT = [
	"You have `update_steps` to show the person a compact live checklist for the current turn.",
	"Use it when a request takes 3 to 12 distinct steps (a plan, multi-step edit, research + implementation, or verification flow).",
	"Skip it for simple questions, 1-2 step lookups, or conversational replies.",
	"Always send the full ordered list (each call replaces the previous list). Keep titles short and imperative (2-6 words, plain language, no secrets or tokens).",
	"Call it in parallel with the first tool call of a step: mark active step `in_progress` (at most one unless truly parallel), and mark each finished step `done` (or `skipped`/`failed`) as you move on.",
	"Before your final reply, call it once more with every step settled.",
].join(" ");

const UPDATE_STEPS_PARAMS = obj({
	steps: arr(StepItemSchema, { min: 1, max: MAX_STEPS }),
});

/** Direct main-conversation tool that updates the turn's single inline checklist card. */
export function createUpdateStepsTool(store: LookStepsStore) {
	return defineTool({
		name: UPDATE_STEPS_TOOL,
		direct: true,
		scope: "main",
		callers: ["model"],
		replay: "safe",
		description: [
			"Show or update the live checklist of steps you are carrying out for this turn (1 to 12 short steps).",
			"Always send the full ordered list; each call replaces the previous checklist in place.",
			"Skip for 1-2 step requests or simple questions. Never include secrets, keys, or tokens in step titles.",
		].join(" "),
		parameters: UPDATE_STEPS_PARAMS,
		execute: async (args, api, context) => {
			const steps = parseStepItems(args.steps);
			if (steps === undefined) {
				return {
					isError: true,
					output: [
						{
							type: "text",
							text: `Invalid steps: provide 1 to ${MAX_STEPS} steps with non-empty titles (max ${MAX_TITLE_LENGTH} chars).`,
						},
					],
				};
			}
			const live = await api.snapshot(LiveDoc, api.conversationId, context);
			const conversation = conversationKey(api.conversationId);
			const runKey = live?.run?.first !== undefined ? String(live.run.first) : String(api.callId).slice(0, 128);
			const { anchor } = store.record(conversation, runKey, String(api.callId), steps, api.now());
			const details: UpdateStepsDetails = {
				anchor,
				conversation,
				runKey,
				steps,
			};
			return {
				output: [{ type: "text", text: "OK" }],
				details,
			};
		},
	});
}

/** Tracks run start/resume and end/abort so the active indicator flips to settled/paused automatically. */
export function createStepsHooks(store: LookStepsStore) {
	return [
		hook(GenerationTask, {
			beforeRequest: async (_request, api, context) => {
				const live = await api.snapshot(LiveDoc, api.conversationId, context);
				const runKey = live?.run?.first;
				if (runKey !== undefined) {
					store.syncActiveRun(conversationKey(api.conversationId), String(runKey), api.now());
				}
				return undefined;
			},
			onRunEnd: (_end, api) => {
				store.settleConversation(conversationKey(api.conversationId), api.now());
			},
		}),
	];
}
