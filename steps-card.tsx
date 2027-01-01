import { useHeld, useMessages } from "@earendil-works/pi-roam/v1/web";
import type { ToolCall, ToolCard } from "@earendil-works/pi-roam/v1/web/transcript";
import { useId, useMemo, useState } from "react";
import {
	LookSteps,
	messages,
	parseUpdateStepsDetails,
	type StepItem,
	type StepStatus,
	type StepsSummary,
	summarizeSteps,
} from "./contract.ts";
import {
	isAnchoredStepsResult,
	isFailedCall,
	progressTag,
	resolveStepsCardState,
	stepsFromCall,
} from "./steps-card-model.ts";
import styles from "./steps-card.module.css";

const STEPS_READ = ["runs"] as const;
const RING_RADIUS = 5.5;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

type StatusMessageKey =
	| "statusDone"
	| "statusInProgress"
	| "statusPaused"
	| "statusPending"
	| "statusSkipped"
	| "statusFailed";

const STATUS_CLASS: Record<StepStatus, string | undefined> = {
	done: styles.done,
	in_progress: styles.inProgress,
	pending: styles.pending,
	skipped: styles.skipped,
	failed: styles.failed,
};

export const UPDATE_STEPS_CARD: ToolCard = {
	describe: (call) => {
		const steps = stepsFromCall(call);
		const tag = progressTag(steps);
		const summary = steps === undefined ? undefined : summarizeSteps(steps);
		return {
			kind: "tool",
			verb: messages.message("cardUpdated"),
			...(tag === undefined ? {} : { object: tag }),
			...(summary !== undefined && summary.denom === 0
				? { extra: messages.message("pillSkipped", summary.skipped) }
				: {}),
		};
	},
	running: () => ({
		kind: "tool",
		verb: messages.message("cardUpdating"),
	}),
	description: (call) => {
		if (isFailedCall(call.status)) return undefined;
		const steps = stepsFromCall(call);
		if (steps === undefined) return undefined;
		const summary = summarizeSteps(steps);
		if (summary.denom === 0) return messages.message("pillSkipped", summary.skipped);
		return messages.message("pillSteps", summary.done, summary.denom);
	},
	summary: (count, place) => ({
		message: messages.message("cardUpdatedTimes", count, place),
		count,
	}),
	hasResult: (call) => isAnchoredStepsResult(call.details),
	result: ({ call }) => <StepsCardResult call={call} />,
	input: () => null,
	detail: ({ call }) => <StepsDetailSnapshot call={call} />,
};

function StepsCardResult({ call }: { readonly call: ToolCall }) {
	const parsed = parseUpdateStepsDetails(call.details);
	const holdParams = useMemo(
		() => (parsed === undefined ? undefined : { session: call.session, conversation: parsed.conversation }),
		[call.session, parsed?.conversation],
	);
	const hold = useHeld(LookSteps, holdParams, STEPS_READ);
	const [override, setOverride] = useState<boolean | null>(null);
	const listId = useId();

	if (parsed === undefined) return null;

	const liveRun =
		hold.kind === "ready" ? hold.held.data.runs.find((run) => run.runKey === parsed.runKey) : undefined;
	const { steps, active, summary, isOpen, showPill } = resolveStepsCardState(parsed.steps, liveRun, override);

	return (
		<div className={styles.root} data-look-steps="" data-active={active ? "true" : "false"}>
			{showPill && (
				<StepsSummaryPill
					summary={summary}
					isOpen={isOpen}
					controlsId={listId}
					onToggle={() => setOverride(!isOpen)}
				/>
			)}
			{isOpen && (
				<div className={styles.card} id={listId}>
					<StepsList steps={steps} active={active} />
				</div>
			)}
		</div>
	);
}

function errorTextOf(call: ToolCall): string | undefined {
	const text = call.output.trim();
	if (text.length > 0) return text;
	const diag = call.diagnostics
		.filter((entry) => entry.severity === "error")
		.map((entry) => entry.message.trim())
		.filter((message) => message.length > 0)
		.join("\n");
	return diag.length > 0 ? diag : undefined;
}

function StepsDetailSnapshot({ call }: { readonly call: ToolCall }) {
	const steps = stepsFromCall(call);
	const errorText = isFailedCall(call.status) ? errorTextOf(call) : undefined;
	if (steps === undefined && errorText === undefined) return null;
	return (
		<div className={styles.detailCard}>
			{errorText !== undefined && <pre className={styles.errorOutput}>{errorText}</pre>}
			{steps !== undefined && <StepsList steps={steps} active={false} />}
		</div>
	);
}

function StepsSummaryPill({
	summary,
	isOpen,
	controlsId,
	onToggle,
}: {
	readonly summary: StepsSummary;
	readonly isOpen: boolean;
	readonly controlsId: string;
	readonly onToggle: () => void;
}) {
	const { t } = useMessages(messages);
	const offset = RING_CIRCUMFERENCE * (1 - Math.max(0, Math.min(1, summary.ratio)));

	return (
		<button
			type="button"
			className={styles.pill}
			aria-expanded={isOpen}
			aria-controls={isOpen ? controlsId : undefined}
			onClick={onToggle}
		>
			<svg className={styles.ring} viewBox="0 0 14 14" aria-hidden="true">
				<circle className={styles.ringTrack} cx="7" cy="7" r={RING_RADIUS} fill="none" strokeWidth="1.6" />
				<circle
					className={styles.ringArc}
					cx="7"
					cy="7"
					r={RING_RADIUS}
					fill="none"
					strokeWidth="1.6"
					strokeLinecap="round"
					strokeDasharray={RING_CIRCUMFERENCE}
					strokeDashoffset={offset}
				/>
			</svg>
			<span className={styles.pillText}>
				{summary.denom > 0 ? t("pillSteps", summary.done, summary.denom) : t("pillSkipped", summary.skipped)}
				{summary.denom > 0 && summary.skipped > 0 && (
					<span className={styles.pillMeta}> · {t("pillSkipped", summary.skipped)}</span>
				)}
				{summary.failed > 0 && <span className={styles.pillFailed}> · {t("pillFailed", summary.failed)}</span>}
			</span>
		</button>
	);
}

function StepsList({ steps, active }: { readonly steps: readonly StepItem[]; readonly active: boolean }) {
	const { t } = useMessages(messages);
	return (
		<ul className={styles.list} role="list">
			{steps.map((step, index) => (
				<li
					key={`${index}:${step.title}`}
					className={`${styles.item} ${STATUS_CLASS[step.status] ?? ""}`}
					data-step-status={step.status}
				>
					<span className={styles.icon} aria-hidden="true">
						<StepGlyph status={step.status} active={active} />
					</span>
					<span className={styles.visuallyHidden}>{statusLabel(step.status, active, t)}: </span>
					<span className={styles.title}>{step.title}</span>
				</li>
			))}
		</ul>
	);
}

function statusLabel(
	status: StepItem["status"],
	active: boolean,
	t: (key: StatusMessageKey) => string,
): string {
	switch (status) {
		case "done":
			return t("statusDone");
		case "in_progress":
			return active ? t("statusInProgress") : t("statusPaused");
		case "pending":
			return t("statusPending");
		case "skipped":
			return t("statusSkipped");
		case "failed":
			return t("statusFailed");
	}
}

function StepGlyph({ status, active }: { readonly status: StepItem["status"]; readonly active: boolean }) {
	switch (status) {
		case "done":
			return (
				<svg className={styles.iconSvg} viewBox="0 0 16 16" fill="none">
					<circle cx="8" cy="8" r="6.25" stroke="currentColor" strokeWidth="1.25" />
					<path
						d="M5.4 8.2L7.2 10L10.8 6.2"
						stroke="currentColor"
						strokeWidth="1.35"
						strokeLinecap="round"
						strokeLinejoin="round"
					/>
				</svg>
			);
		case "in_progress":
			if (active) {
				return (
					<span className={styles.activeDots}>
						<span className={styles.dot} />
						<span className={styles.dot} />
						<span className={styles.dot} />
						<span className={styles.dot} />
					</span>
				);
			}
			return (
				<svg className={styles.iconSvg} viewBox="0 0 16 16" fill="none">
					<rect x="5" y="4" width="2" height="8" rx="0.75" fill="currentColor" />
					<rect x="9" y="4" width="2" height="8" rx="0.75" fill="currentColor" />
				</svg>
			);
		case "pending":
			return (
				<svg className={styles.iconSvg} viewBox="0 0 16 16" fill="none">
					<circle cx="8" cy="8" r="6.25" stroke="currentColor" strokeWidth="1.25" />
				</svg>
			);
		case "skipped":
			return (
				<svg className={styles.iconSvg} viewBox="0 0 16 16" fill="none">
					<circle
						cx="8"
						cy="8"
						r="6.25"
						stroke="currentColor"
						strokeWidth="1.25"
						strokeDasharray="2.2 2.4"
					/>
				</svg>
			);
		case "failed":
			return (
				<svg className={styles.iconSvg} viewBox="0 0 16 16" fill="none">
					<circle cx="8" cy="8" r="6.25" stroke="currentColor" strokeWidth="1.25" />
					<path
						d="M5.75 5.75L10.25 10.25M10.25 5.75L5.75 10.25"
						stroke="currentColor"
						strokeWidth="1.35"
						strokeLinecap="round"
					/>
				</svg>
			);
	}
}
