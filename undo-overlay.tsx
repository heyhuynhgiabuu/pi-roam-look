import { Button, Notice } from "@earendil-works/elanor-react";
import type { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import {
	CheckIcon,
	CloseIcon,
	UndoIcon,
	useAction,
	useHeld,
	useMessages,
	WarningIcon,
} from "@earendil-works/pi-roam/v1/web";
import { useMainConversation, useSessionAgent } from "@earendil-works/pi-roam/v1/web/sessions";
import type { TranscriptProps } from "@earendil-works/pi-roam/v1/web/transcript";
import {
	type ComponentType,
	useCallback,
	useEffect,
	useId,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
	useSyncExternalStore,
} from "react";
import { createPortal } from "react-dom";
import { LookUndo, messages, type RedoBannerState, type UndoPreview } from "./contract.ts";
import styles from "./undo-overlay.module.css";
import {
	clearPendingApply,
	clearPendingPrefill,
	getPendingApplyVersion,
	type PendingApplyEntry,
	setPendingApply,
	setPendingPrefill,
	subscribePendingApply,
	takePendingApply,
} from "./undo-state.ts";

const NO_READ = [] as const;
const REDO_READ = ["redo"] as const;
const HIDE_DELAY_MS = 180;
const STATUS_RESET_MS = 1800;

type RowTarget = {
	readonly entryId: number;
	readonly row: HTMLElement;
	readonly bubble: HTMLElement;
	readonly slot: HTMLDivElement;
	readonly isChatRow: boolean;
	readonly dateTime: string;
	readonly fallbackTimeLabel: string;
};

type ApplyBannerError = {
	readonly kind: "undo" | "redo";
	readonly message?: string;
	readonly skippedCount?: number;
	readonly retryPlan?: PendingApplyEntry;
};

type RelativeTimeLabels = {
	readonly justNow: () => string;
	readonly minutesAgo: (minutes: number) => string;
	readonly hoursAgo: (hours: number) => string;
};

type PreviewOutcome =
	| { readonly ok: true; readonly value: UndoPreview }
	| { readonly ok: false; readonly error: string };

type RewindOutcome = { readonly ok: true } | { readonly ok: false; readonly error: string };

function parseEntryId(anchor: string | undefined): number | undefined {
	if (anchor === undefined || !anchor.startsWith("entry:")) return undefined;
	const raw = anchor.slice("entry:".length);
	const parsed = Number(raw);
	return Number.isSafeInteger(parsed) && parsed > 0 && String(parsed) === raw ? parsed : undefined;
}

function isCoarsePointer(): boolean {
	return (
		typeof window !== "undefined" &&
		typeof window.matchMedia === "function" &&
		window.matchMedia("(pointer: coarse)").matches
	);
}

function readBubbleSyncText(bubble: HTMLElement): string {
	const paragraphs = [...bubble.querySelectorAll("p")];
	if (paragraphs.length > 0) {
		return paragraphs
			.map((node) => node.textContent ?? "")
			.join("\n\n")
			.trim();
	}
	return "";
}

function formatRelativeLabel(dateTime: string, fallback: string, labels: RelativeTimeLabels): string {
	if (dateTime.length === 0) return fallback;
	const parsed = Date.parse(dateTime);
	if (!Number.isFinite(parsed)) return fallback;
	const diffSec = Math.max(0, Math.floor((Date.now() - parsed) / 1000));
	if (diffSec < 60) return labels.justNow();
	const diffMin = Math.floor(diffSec / 60);
	if (diffMin < 60) return labels.minutesAgo(diffMin);
	const diffHr = Math.floor(diffMin / 60);
	if (diffHr < 24) return labels.hoursAgo(diffHr);
	return fallback;
}

function formatTooltipTime(dateTime: string, fallback: string): string {
	if (dateTime.length === 0) return fallback;
	const parsed = Date.parse(dateTime);
	if (!Number.isFinite(parsed)) return fallback;
	try {
		return new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(new Date(parsed));
	} catch {
		return fallback;
	}
}

/**
 * Wraps Pi Roam's `Transcript` in a Fragment (preserving `> [data-transcript]` for `work.theme` wallpapers!)
 * to add Antigravity's hover/focus action bar (`time · Copy · Undo`), confirmation modal, and inline Redo banner.
 */
export function transcriptWithUndo(BuiltIn: ComponentType<TranscriptProps>): ComponentType<TranscriptProps> {
	return function UndoTranscript(props: TranscriptProps) {
		const { session, conversation, revealPlacement } = props;
		const mainHold = useMainConversation(session);
		const isMain =
			conversation !== undefined &&
			revealPlacement !== "side" &&
			mainHold.kind === "ready" &&
			mainHold.main === conversation;

		const agentHold = useSessionAgent(session, NO_READ);
		const agentConfigure = agentHold.kind === "ready" ? agentHold.held.can.configure : undefined;
		const canConfigure = isMain && agentConfigure !== undefined;

		const undoParams = useMemo(() => (conversation === undefined ? undefined : { session }), [session, conversation]);
		const undoHold = useHeld(LookUndo, undoParams, canConfigure ? REDO_READ : NO_READ);
		const undoReady = undoHold.kind === "ready" ? undoHold.held : undefined;
		const undoConfigure = undoReady?.can.configure;
		const undoRead = undoReady?.can.read;

		const heldRedo =
			undoHold.kind === "ready" && "redo" in undoHold.held.data ? undoHold.held.data.redo : null;
		const redoBanner: RedoBannerState | null =
			canConfigure && heldRedo?.conversation === conversation ? heldRedo : null;

		const { overlap: runUndoAction } = useAction(undoConfigure);
		const { overlap: runReadAction } = useAction(undoRead);
		const { run: runAgentAction } = useAction(agentConfigure);

		const [applyError, setApplyError] = useState<ApplyBannerError | null>(null);
		const [applyBusy, setApplyBusy] = useState(false);
		const [redoBusy, setRedoBusy] = useState(false);
		const applyInFlightRef = useRef(false);
		const redoInFlightRef = useRef(false);

		const pendingVersion = useSyncExternalStore(subscribePendingApply, getPendingApplyVersion, () => 0);

		const executeApply = useCallback(
			async (entry: PendingApplyEntry) => {
				if (undoConfigure === undefined || applyInFlightRef.current) return;
				applyInFlightRef.current = true;
				setApplyBusy(true);
				setApplyError(null);
				try {
					const outcome = await runUndoAction((ctx) =>
						entry.kind === "undo"
							? undoConfigure.applyRestore({ planId: entry.planId }, ctx)
							: undoConfigure.applyRedo({ planId: entry.planId }, ctx),
					);
					if (outcome.kind === "failed") {
						setApplyError({ kind: entry.kind, message: outcome.error, retryPlan: entry });
						return;
					}
					if (outcome.kind === "done" && outcome.value.errors.length > 0) {
						setApplyError({ kind: entry.kind, message: outcome.value.errors.join("; ") });
					} else if (
						outcome.kind === "done" &&
						entry.kind === "redo" &&
						outcome.value.skippedConflicts.length > 0
					) {
						setApplyError({ kind: "redo", skippedCount: outcome.value.skippedConflicts.length });
					} else {
						setApplyError(null);
					}
				} finally {
					applyInFlightRef.current = false;
					setApplyBusy(false);
				}
			},
			[undoConfigure, runUndoAction],
		);

		useEffect(() => {
			if (
				!isMain ||
				conversation === undefined ||
				undoConfigure === undefined ||
				applyBusy ||
				applyInFlightRef.current
			)
				return;
			void pendingVersion;
			const pending = takePendingApply(session, conversation);
			if (pending === undefined) return;
			void executeApply(pending);
		}, [isMain, session, conversation, undoConfigure, executeApply, pendingVersion, applyBusy]);

		const handleRedo = useCallback(async () => {
			if (
				redoInFlightRef.current ||
				!isMain ||
				conversation === undefined ||
				undoConfigure === undefined ||
				agentConfigure === undefined
			)
				return;
			redoInFlightRef.current = true;
			setRedoBusy(true);
			setApplyError(null);
			try {
				const prep = await runUndoAction((ctx) => undoConfigure.prepareRedo({ conversation }, ctx));
				if (prep.kind !== "done") {
					if (prep.kind === "failed") setApplyError({ kind: "redo", message: prep.error });
					return;
				}
				const { planId, targetConversation } = prep.value;
				setPendingApply(session, targetConversation, planId, "redo");
				const switched = await runAgentAction((ctx) =>
					agentConfigure.setMain({ conversation: targetConversation }, ctx),
				);
				if (switched.kind !== "done") {
					clearPendingApply(session, targetConversation, planId);
					if (switched.kind === "failed") setApplyError({ kind: "redo", message: switched.error });
				}
			} finally {
				redoInFlightRef.current = false;
				setRedoBusy(false);
			}
		}, [isMain, session, conversation, undoConfigure, agentConfigure, runUndoAction, runAgentAction]);

		const handleDismissRedo = useCallback(() => {
			if (undoConfigure === undefined) return;
			void runUndoAction((ctx) => undoConfigure.dismissRedo({}, ctx));
		}, [undoConfigure, runUndoAction]);

		const copyText = useMemo(
			() =>
				undoRead === undefined || conversation === undefined
					? undefined
					: async (entryId: number) => {
							const res = await runReadAction((ctx) => undoRead.copyText({ conversation, entryId }, ctx));
							return res.kind === "done" ? res.value : undefined;
						},
			[undoRead, conversation, runReadAction],
		);

		const loadPreview = useMemo(
			() =>
				undoConfigure === undefined || conversation === undefined
					? undefined
					: async (entryId: number): Promise<PreviewOutcome> => {
							const res = await runUndoAction((ctx) => undoConfigure.preview({ conversation, entryId }, ctx));
							if (res.kind === "done") return { ok: true, value: res.value };
							return {
								ok: false,
								error: res.kind === "failed" ? res.error : "Preview unavailable.",
							};
						},
			[undoConfigure, conversation, runUndoAction],
		);

		const confirmRewind = useMemo(
			() =>
				undoConfigure === undefined || agentConfigure === undefined || conversation === undefined
					? undefined
					: async (
							entryId: number,
							restoreFiles: boolean,
							overwriteConflicts: boolean,
						): Promise<RewindOutcome> => {
							const prep = await runUndoAction((ctx) =>
								undoConfigure.prepareRewind(
									{
										fromConversation: conversation,
										entryId,
										restoreFiles,
										overwriteConflicts,
									},
									ctx,
								),
							);
							if (prep.kind !== "done") {
								return {
									ok: false,
									error: prep.kind === "failed" ? prep.error : "Undo could not start.",
								};
							}
							const { planId, newConversation, restoredText } = prep.value;
							setPendingPrefill(session, newConversation, restoredText);
							setPendingApply(session, newConversation, planId, "undo");
							const switched = await runAgentAction((ctx) =>
								agentConfigure.setMain({ conversation: newConversation }, ctx),
							);
							if (switched.kind !== "done") {
								clearPendingPrefill(session, newConversation);
								clearPendingApply(session, newConversation, planId);
								return {
									ok: false,
									error: switched.kind === "failed" ? switched.error : "Could not switch conversation.",
								};
							}
							return { ok: true };
						},
			[undoConfigure, agentConfigure, session, conversation, runUndoAction, runAgentAction],
		);

		return (
			<>
				{isMain && (redoBanner !== null || applyError !== null) ? (
					<UndoBanner
						redo={redoBanner}
						applyError={applyError}
						applyBusy={applyBusy}
						redoBusy={redoBusy}
						onRedo={handleRedo}
						onDismissRedo={handleDismissRedo}
						onRetryApply={
							applyError?.retryPlan === undefined
								? undefined
								: () => {
										const retry = applyError.retryPlan;
										if (retry !== undefined) void executeApply(retry);
									}
						}
						onDismissError={() => setApplyError(null)}
					/>
				) : null}
				<BuiltIn {...props} />
				{conversation !== undefined ? (
					<UndoHoverOverlay
						key={conversation}
						conversation={conversation}
						allowUndo={canConfigure && undoConfigure !== undefined}
						copyText={copyText}
						loadPreview={loadPreview}
						confirmRewind={confirmRewind}
					/>
				) : null}
			</>
		);
	};
}

function UndoBanner({
	redo,
	applyError,
	applyBusy,
	redoBusy,
	onRedo,
	onDismissRedo,
	onRetryApply,
	onDismissError,
}: {
	readonly redo: RedoBannerState | null;
	readonly applyError: ApplyBannerError | null;
	readonly applyBusy: boolean;
	readonly redoBusy: boolean;
	readonly onRedo: () => void;
	readonly onDismissRedo: () => void;
	readonly onRetryApply?: () => void;
	readonly onDismissError: () => void;
}) {
	const { t } = useMessages(messages);
	const filesTotal = redo === null ? 0 : redo.restoredFileCount + redo.deletedFileCount;

	return (
		<div className={styles.bannerWrap}>
			{applyError !== null ? (
				<Notice.Root semantic="warning" live={true} onClose={onDismissError} data-look-undo-error="">
					<Notice.Icon />
					<Notice.Title>
						{applyError.skippedCount !== undefined
							? t("redoSkippedNotice", applyError.skippedCount)
							: applyError.kind === "redo"
								? t("redoApplyFailed", applyError.message ?? "")
								: t("undoApplyFailed", applyError.message ?? "")}
					</Notice.Title>
					<Notice.Actions>
						{onRetryApply !== undefined ? (
							<Notice.Action disabled={applyBusy} onClick={onRetryApply}>
								{t("undoRetry")}
							</Notice.Action>
						) : null}
					</Notice.Actions>
					<Notice.Close aria-label={t("undoDismiss")} />
				</Notice.Root>
			) : null}
			{redo !== null ? (
				<Notice.Root semantic="information" live={true} onClose={onDismissRedo} data-look-redo-banner="">
					<Notice.Icon />
					<Notice.Title>
						{filesTotal > 0
							? redo.skippedConflictCount > 0
								? t("redoBannerWithSkipped", redo.summary, filesTotal, redo.skippedConflictCount)
								: t("redoBannerWithFiles", redo.summary, filesTotal)
							: redo.skippedConflictCount > 0
								? t("redoBannerSkippedOnly", redo.summary, redo.skippedConflictCount)
								: t("redoBanner", redo.summary)}
					</Notice.Title>
					<Notice.Actions>
						<Notice.Action disabled={redoBusy} onClick={onRedo} data-look-redo-button="">
							{t("redoAction")}
						</Notice.Action>
					</Notice.Actions>
					<Notice.Close aria-label={t("undoDismiss")} />
				</Notice.Root>
			) : null}
		</div>
	);
}

/**
 * Portals a lightweight per-row action toolbar right after each own committed user bubble inside `ListRow`,
 * giving natural DOM Tab order, hover/focus/tap reveal, and zero scroll desync.
 */
function UndoHoverOverlay({
	conversation,
	allowUndo,
	copyText,
	loadPreview,
	confirmRewind,
}: {
	readonly conversation: ConversationKey;
	readonly allowUndo: boolean;
	readonly copyText?: (entryId: number) => Promise<string | undefined>;
	readonly loadPreview?: (entryId: number) => Promise<PreviewOutcome>;
	readonly confirmRewind?: (
		entryId: number,
		restoreFiles: boolean,
		overwriteConflicts: boolean,
	) => Promise<RewindOutcome>;
}) {
	const { t } = useMessages(messages);
	const anchorRef = useRef<HTMLSpanElement | null>(null);
	const hideTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
	const statusTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
	const lastStatusRef = useRef("");

	const [targets, setTargets] = useState<readonly RowTarget[]>([]);
	const [activeEntryId, setActiveEntryId] = useState<number | null>(null);
	const [copyFeedback, setCopyFeedback] = useState<{ readonly entryId: number; readonly ok: boolean } | null>(null);
	const [statusAnnouncement, setStatusAnnouncement] = useState("");
	const [dialogTarget, setDialogTarget] = useState<number | null>(null);

	const activeRef = useRef(activeEntryId);
	activeRef.current = activeEntryId;
	const dialogOpenRef = useRef(false);
	dialogOpenRef.current = dialogTarget !== null;

	const cancelHide = useCallback(() => {
		if (hideTimer.current !== undefined) {
			clearTimeout(hideTimer.current);
			hideTimer.current = undefined;
		}
	}, []);

	const scheduleHide = useCallback(() => {
		cancelHide();
		hideTimer.current = setTimeout(() => {
			if (dialogOpenRef.current) return;
			setActiveEntryId(null);
		}, HIDE_DELAY_MS);
	}, [cancelHide]);

	// Discover committed own user rows inside the sibling `[data-transcript]` and attach/clean portal slots.
	useEffect(() => {
		const parent = anchorRef.current?.parentElement;
		if (parent === null || parent === undefined) return;

		const slotByRow = new Map<HTMLElement, RowTarget>();
		let scheduled = false;
		let disposed = false;

		const syncRows = () => {
			scheduled = false;
			if (disposed) return;
			const transcriptEl = parent.querySelector<HTMLElement>(`[data-transcript="${CSS.escape(conversation)}"]`);
			const seen = new Set<HTMLElement>();
			let changed = false;

			if (transcriptEl !== null) {
				const rows = transcriptEl.querySelectorAll<HTMLElement>('[data-scroll-anchor^="entry:"]');
				for (const row of rows) {
					const userRoot = row.querySelector<HTMLElement>('[data-transcript-user="own"]');
					if (userRoot === null) continue;
					if (userRoot.querySelector("[data-transcript-drawn]") !== null) continue;
					const entryId = parseEntryId(row.dataset.scrollAnchor);
					if (entryId === undefined) continue;
					const bubble = userRoot.firstElementChild as HTMLElement | null;
					if (bubble === null) continue;

					seen.add(row);
					const isChatRow = userRoot.children.length > 1;
					const timeEl = bubble.querySelector("time");
					const dateTime = timeEl?.getAttribute("datetime") ?? "";
					const fallbackTimeLabel = timeEl?.textContent?.trim() ?? "";

					const existing = slotByRow.get(row);
					if (existing !== undefined) {
						if (
							existing.entryId !== entryId ||
							existing.bubble !== bubble ||
							existing.isChatRow !== isChatRow ||
							existing.dateTime !== dateTime ||
							existing.fallbackTimeLabel !== fallbackTimeLabel
						) {
							slotByRow.set(row, {
								...existing,
								entryId,
								bubble,
								isChatRow,
								dateTime,
								fallbackTimeLabel,
							});
							changed = true;
						}
						if (!existing.slot.isConnected) row.appendChild(existing.slot);
						continue;
					}

					const slot = document.createElement("div");
					slot.className = styles.rowSlot;
					row.appendChild(slot);
					slotByRow.set(row, {
						entryId,
						row,
						bubble,
						slot,
						isChatRow,
						dateTime,
						fallbackTimeLabel,
					});
					changed = true;
				}
			}

			for (const [row, target] of slotByRow) {
				if (!seen.has(row) || !row.isConnected) {
					target.slot.remove();
					slotByRow.delete(row);
					changed = true;
				}
			}

			if (changed) {
				setTargets([...slotByRow.values()]);
			}
		};

		const scheduleSync = () => {
			if (scheduled) return;
			scheduled = true;
			queueMicrotask(syncRows);
		};

		const entryOfTarget = (eventTarget: EventTarget | null): number | undefined => {
			if (!(eventTarget instanceof Element)) return undefined;
			const row = eventTarget.closest<HTMLElement>('[data-scroll-anchor^="entry:"]');
			if (row === null) return undefined;
			return slotByRow.get(row)?.entryId;
		};

		const onPointerOver = (event: PointerEvent) => {
			if (event.pointerType === "touch") return;
			const entryId = entryOfTarget(event.target);
			if (entryId !== undefined) {
				cancelHide();
				setActiveEntryId(entryId);
			} else if (activeRef.current !== null && !dialogOpenRef.current) {
				scheduleHide();
			}
		};

		const onPointerLeave = (event: PointerEvent) => {
			if (event.pointerType === "touch") return;
			if (activeRef.current !== null && !dialogOpenRef.current) scheduleHide();
		};

		const onClick = (event: MouseEvent) => {
			if (!isCoarsePointer()) return;
			cancelHide();
			if (event.target instanceof Element && event.target.closest('[role="toolbar"]') !== null) return;
			const entryId = entryOfTarget(event.target);
			if (entryId === undefined) {
				if (!dialogOpenRef.current) setActiveEntryId(null);
				return;
			}
			setActiveEntryId((prev) => (prev === entryId ? null : entryId));
		};

		syncRows();
		const observer = new MutationObserver((mutations) => {
			// Ignore mutations on or inside our own portal slots (such as Copy/Check icon swaps).
			for (const mutation of mutations) {
				const node = mutation.target;
				if (node instanceof Element && node.closest(`.${styles.rowSlot}`) !== null) continue;
				scheduleSync();
				return;
			}
		});
		observer.observe(parent, { childList: true, subtree: true });

		parent.addEventListener("pointerover", onPointerOver);
		parent.addEventListener("pointerleave", onPointerLeave);
		parent.addEventListener("click", onClick);

		return () => {
			disposed = true;
			cancelHide();
			observer.disconnect();
			parent.removeEventListener("pointerover", onPointerOver);
			parent.removeEventListener("pointerleave", onPointerLeave);
			parent.removeEventListener("click", onClick);
			for (const target of slotByRow.values()) target.slot.remove();
			slotByRow.clear();
		};
	}, [conversation, cancelHide, scheduleHide]);

	// Keep active class on each row's portal slot in sync for coarse-pointer flow expansion (including active copy feedback).
	useEffect(() => {
		for (const target of targets) {
			const isActive = activeEntryId === target.entryId || copyFeedback?.entryId === target.entryId;
			target.slot.className = isActive ? `${styles.rowSlot} ${styles.rowSlotActive}` : styles.rowSlot;
		}
	}, [targets, activeEntryId, copyFeedback]);

	useEffect(
		() => () => {
			clearTimeout(hideTimer.current);
			clearTimeout(statusTimer.current);
		},
		[],
	);

	const handleCopy = useCallback(
		async (entryId: number, bubble: HTMLElement) => {
			const fallbackText = readBubbleSyncText(bubble);

			// Share one promise across ClipboardItem and writeText fallback so copyText RPC runs at most once.
			const textPromise: Promise<string> = (async () => {
				if (copyText !== undefined) {
					try {
						const remote = await copyText(entryId);
						if (remote !== undefined && remote.length > 0) return remote;
					} catch {
						// Fall back to visible paragraph text.
					}
				}
				return fallbackText;
			})();

			let succeeded = false;
			try {
				if (typeof ClipboardItem !== "undefined" && typeof navigator.clipboard?.write === "function") {
					const blobPromise = textPromise.then((text) => new Blob([text], { type: "text/plain" }));
					await navigator.clipboard.write([new ClipboardItem({ "text/plain": blobPromise })]);
					succeeded = true;
				}
			} catch {
				// Fall back to clipboard.writeText below.
			}

			if (!succeeded) {
				try {
					const text = await textPromise;
					await navigator.clipboard.writeText(text);
					succeeded = true;
				} catch {
					succeeded = false;
				}
			}

			clearTimeout(statusTimer.current);
			const baseMessage = succeeded ? t("copiedStatus") : t("copyFailedStatus");
			// Alternate a trailing no-break space so consecutive identical copies always re-announce (including VoiceOver).
			const announcement = baseMessage === lastStatusRef.current ? `${baseMessage}\u00A0` : baseMessage;
			lastStatusRef.current = announcement;
			setStatusAnnouncement(announcement);
			setCopyFeedback({ entryId, ok: succeeded });
			statusTimer.current = setTimeout(() => {
				setCopyFeedback(null);
				setStatusAnnouncement("");
			}, STATUS_RESET_MS);
		},
		[copyText, t],
	);

	const timeLabels = useMemo<RelativeTimeLabels>(
		() => ({
			justNow: () => t("timeJustNow"),
			minutesAgo: (minutes) => t("timeMinutesAgo", minutes),
			hoursAgo: (hours) => t("timeHoursAgo", hours),
		}),
		[t],
	);

	const closeDialog = useCallback(() => setDialogTarget(null), []);
	const openUndoDialog = useCallback(
		(entryId: number) => {
			cancelHide();
			setDialogTarget(entryId);
		},
		[cancelHide],
	);

	return (
		<>
			<span ref={anchorRef} className={styles.anchor} aria-hidden="true" />
			<p role="status" className={styles.visuallyHidden}>
				{statusAnnouncement}
			</p>
			{targets.map((target) =>
				createPortal(
					<RowActionToolbar
						key={target.entryId}
						target={target}
						visible={activeEntryId === target.entryId}
						copyState={copyFeedback?.entryId === target.entryId ? (copyFeedback.ok ? "copied" : "failed") : "idle"}
						showUndo={
							allowUndo &&
							!target.isChatRow &&
							loadPreview !== undefined &&
							confirmRewind !== undefined
						}
						timeLabels={timeLabels}
						onPointerEnter={cancelHide}
						onPointerLeave={scheduleHide}
						onCopy={handleCopy}
						onUndo={openUndoDialog}
					/>,
					target.slot,
				),
			)}
			{dialogTarget !== null && loadPreview !== undefined && confirmRewind !== undefined ? (
				<UndoConfirmDialog
					entryId={dialogTarget}
					loadPreview={loadPreview}
					confirmRewind={confirmRewind}
					onClose={closeDialog}
				/>
			) : null}
		</>
	);
}

function RowActionToolbar({
	target,
	visible,
	copyState,
	showUndo,
	timeLabels,
	onPointerEnter,
	onPointerLeave,
	onCopy,
	onUndo,
}: {
	readonly target: RowTarget;
	readonly visible: boolean;
	readonly copyState: "idle" | "copied" | "failed";
	readonly showUndo: boolean;
	readonly timeLabels: RelativeTimeLabels;
	readonly onPointerEnter: () => void;
	readonly onPointerLeave: () => void;
	readonly onCopy: (entryId: number, bubble: HTMLElement) => Promise<void>;
	readonly onUndo: (entryId: number) => void;
}) {
	const { t } = useMessages(messages);
	const toolbarRef = useRef<HTMLDivElement | null>(null);

	// Roving-tabindex fallback ONLY when native `focusgroup` is unsupported (Safari/Firefox).
	useLayoutEffect(() => {
		const bar = toolbarRef.current;
		if (bar === null || "focusGroup" in HTMLElement.prototype) return;
		const buttons = [...bar.querySelectorAll<HTMLButtonElement>("button")];
		if (buttons.length === 0) return;

		const activeEl = document.activeElement;
		const activeIdx = activeEl instanceof HTMLButtonElement ? buttons.indexOf(activeEl) : -1;
		const initialIdx = activeIdx >= 0 ? activeIdx : 0;
		buttons.forEach((btn, idx) => {
			btn.tabIndex = idx === initialIdx ? 0 : -1;
		});

		const onFocusIn = (event: FocusEvent) => {
			const focused = event.target;
			if (!(focused instanceof HTMLButtonElement) || !buttons.includes(focused)) return;
			for (const btn of buttons) btn.tabIndex = btn === focused ? 0 : -1;
		};

		const onKeyDown = (event: KeyboardEvent) => {
			const active = document.activeElement;
			const currentIndex = active instanceof HTMLButtonElement ? buttons.indexOf(active) : -1;
			if (currentIndex < 0) return;
			const rtl = getComputedStyle(bar).direction === "rtl";
			let nextIndex = -1;
			if (event.key === "ArrowRight") {
				nextIndex = (currentIndex + (rtl ? -1 : 1) + buttons.length) % buttons.length;
			} else if (event.key === "ArrowLeft") {
				nextIndex = (currentIndex + (rtl ? 1 : -1) + buttons.length) % buttons.length;
			} else if (event.key === "Home") {
				nextIndex = 0;
			} else if (event.key === "End") {
				nextIndex = buttons.length - 1;
			} else {
				return;
			}
			event.preventDefault();
			const targetBtn = buttons[nextIndex]!;
			for (const btn of buttons) btn.tabIndex = btn === targetBtn ? 0 : -1;
			targetBtn.focus();
		};

		bar.addEventListener("focusin", onFocusIn);
		bar.addEventListener("keydown", onKeyDown);
		return () => {
			bar.removeEventListener("focusin", onFocusIn);
			bar.removeEventListener("keydown", onKeyDown);
		};
	}, [showUndo]);

	const relativeTime = formatRelativeLabel(target.dateTime, target.fallbackTimeLabel, timeLabels);
	const tooltipTime = formatTooltipTime(target.dateTime, target.fallbackTimeLabel);

	const shown = visible || copyState !== "idle";
	const copyLabel =
		copyState === "copied" ? t("copiedStatus") : copyState === "failed" ? t("copyFailedStatus") : t("copyMessage");

	return (
		<div
			ref={toolbarRef}
			role="toolbar"
			aria-label={t("undoToolbarLabel")}
			{...({ focusgroup: "toolbar wrap" } as Record<string, string>)}
			className={shown ? `${styles.toolbar} ${styles.toolbarVisible}` : styles.toolbar}
			data-look-hover-bar={String(target.entryId)}
			data-look-hover-visible={shown ? "true" : undefined}
			onPointerEnter={(event) => {
				if (event.pointerType === "touch") return;
				onPointerEnter();
			}}
			onPointerLeave={(event) => {
				if (event.pointerType === "touch") return;
				onPointerLeave();
			}}
		>
			{relativeTime.length > 0 ? (
				<time className={styles.timeLabel} dateTime={target.dateTime || undefined} title={tooltipTime}>
					{relativeTime}
				</time>
			) : null}
			<button
				type="button"
				className={copyState === "failed" ? `${styles.actionButton} ${styles.actionFailed}` : styles.actionButton}
				aria-label={copyLabel}
				title={copyLabel}
				data-look-copy-button=""
				onClick={() => void onCopy(target.entryId, target.bubble)}
			>
				{copyState === "copied" ? (
					<CheckIcon className={styles.actionIcon} aria-hidden="true" />
				) : copyState === "failed" ? (
					<WarningIcon className={styles.actionIcon} aria-hidden="true" />
				) : (
					<CopyGlyph className={styles.actionIcon} />
				)}
			</button>
			{showUndo ? (
				<button
					type="button"
					className={styles.actionButton}
					aria-label={t("undoToHere")}
					title={t("undoToHere")}
					data-look-undo-button=""
					onClick={() => onUndo(target.entryId)}
				>
					<UndoIcon className={styles.actionIcon} aria-hidden="true" />
				</button>
			) : null}
		</div>
	);
}

function UndoConfirmDialog({
	entryId,
	loadPreview,
	confirmRewind,
	onClose,
}: {
	readonly entryId: number;
	readonly loadPreview: (entryId: number) => Promise<PreviewOutcome>;
	readonly confirmRewind: (
		entryId: number,
		restoreFiles: boolean,
		overwriteConflicts: boolean,
	) => Promise<RewindOutcome>;
	readonly onClose: () => void;
}) {
	const { t } = useMessages(messages);
	const dialogRef = useRef<HTMLDialogElement | null>(null);
	const cancelRef = useRef<HTMLButtonElement | null>(null);
	const titleId = useId();
	const [preview, setPreview] = useState<UndoPreview | null>(null);
	const [loading, setLoading] = useState(true);
	const [error, setError] = useState<string | null>(null);
	const [restoreFiles, setRestoreFiles] = useState(true);
	const [overwriteConflicts, setOverwriteConflicts] = useState(false);
	const [submitting, setSubmitting] = useState(false);
	const submittingRef = useRef(false);

	// Open as native modal dialog; set HTML `autofocus` on Cancel before `showModal()` so native modal focus picks Cancel.
	useLayoutEffect(() => {
		const dialog = dialogRef.current;
		if (dialog === null) return;
		cancelRef.current?.setAttribute("autofocus", "");
		if (!dialog.open) dialog.showModal();

		const onNativeClose = () => {
			dialog.returnValue = "";
			onClose();
		};
		const onNativeCancel = (event: Event) => {
			if (submittingRef.current) event.preventDefault();
		};
		dialog.addEventListener("close", onNativeClose);
		dialog.addEventListener("cancel", onNativeCancel);

		let removeFallback: (() => void) | undefined;
		if (!("closedBy" in HTMLDialogElement.prototype)) {
			const outside = (event: PointerEvent) => {
				const rect = dialog.getBoundingClientRect();
				return (
					event.clientX < rect.left ||
					event.clientX > rect.right ||
					event.clientY < rect.top ||
					event.clientY > rect.bottom
				);
			};
			let pressedOutside = false;
			const onDown = (event: PointerEvent) => {
				pressedOutside = outside(event);
			};
			const onUp = (event: PointerEvent) => {
				if (!submittingRef.current && pressedOutside && outside(event)) dialog.close();
				pressedOutside = false;
			};
			dialog.addEventListener("pointerdown", onDown);
			dialog.addEventListener("pointerup", onUp);
			removeFallback = () => {
				dialog.removeEventListener("pointerdown", onDown);
				dialog.removeEventListener("pointerup", onUp);
			};
		}

		return () => {
			dialog.removeEventListener("close", onNativeClose);
			dialog.removeEventListener("cancel", onNativeCancel);
			removeFallback?.();
		};
	}, [onClose]);

	const loadPreviewRef = useRef(loadPreview);
	loadPreviewRef.current = loadPreview;

	useEffect(() => {
		let cancelled = false;
		setLoading(true);
		setError(null);
		void loadPreviewRef.current(entryId).then((outcome) => {
			if (cancelled) return;
			setLoading(false);
			if (outcome.ok) {
				setPreview(outcome.value);
				setRestoreFiles(outcome.value.files.length > 0);
				setOverwriteConflicts(false);
			} else {
				setError(outcome.error);
			}
		});
		return () => {
			cancelled = true;
		};
	}, [entryId]);

	const conflictedCount = preview?.files.filter((file) => file.conflict).length ?? 0;
	const canSubmit = !loading && !submitting && preview !== null && !preview.busy;

	const handleConfirm = async () => {
		if (!canSubmit || preview === null || submittingRef.current) return;
		submittingRef.current = true;
		setSubmitting(true);
		setError(null);
		try {
			const outcome = await confirmRewind(
				entryId,
				preview.files.length > 0 && restoreFiles,
				restoreFiles && overwriteConflicts,
			);
			if (outcome.ok) {
				dialogRef.current?.close("confirm");
				return;
			}
			submittingRef.current = false;
			setSubmitting(false);
			setError(outcome.error);
		} catch (caught) {
			submittingRef.current = false;
			setSubmitting(false);
			setError(caught instanceof Error ? caught.message : String(caught));
		}
	};

	return (
		<dialog
			ref={dialogRef}
			className={styles.dialog}
			aria-labelledby={titleId}
			{...({ closedby: submitting ? "none" : "any" } as Record<string, string>)}
			data-look-undo-dialog=""
		>
			<div className={styles.dialogBody}>
				<div className={styles.dialogHeader}>
					<h2 id={titleId} className={styles.dialogTitle}>
						{t("undoDialogTitle")}
					</h2>
					<button
						type="button"
						className={styles.dialogClose}
						aria-label={t("undoCancel")}
						disabled={submitting}
						onClick={() => dialogRef.current?.close("cancel")}
					>
						<CloseIcon className={styles.actionIcon} aria-hidden="true" />
					</button>
				</div>

				{loading ? <p className={styles.metaText}>{t("undoLoadingPreview")}</p> : null}
				{error !== null ? <p className={styles.errorBox}>{error}</p> : null}

				{preview !== null ? (
					<>
						{preview.messagePreview.length > 0 ? (
							<p className={styles.promptQuote}>“{preview.messagePreview}”</p>
						) : null}
						<p className={styles.metaText}>{t("undoRewindsTurns", preview.turnsRewound)}</p>

						{preview.busy ? <p className={styles.warnBox}>{t("undoBusyWarning")}</p> : null}
						{preview.remoteTouched ? <p className={styles.warnBox}>{t("undoRemoteWarning")}</p> : null}
						{preview.hadBash ? <p className={styles.warnBox}>{t("undoBashWarning")}</p> : null}
						{preview.skippedLargeCount > 0 ? (
							<p className={styles.metaText}>{t("undoLargeSkipped", preview.skippedLargeCount)}</p>
						) : null}
						{preview.uncheckpointedCount > 0 ? (
							<p className={styles.metaText}>{t("undoUncheckpointedSkipped", preview.uncheckpointedCount)}</p>
						) : null}

						{preview.files.length > 0 ? (
							<>
								<label className={styles.checkRow}>
									<input
										type="checkbox"
										className={styles.checkInput}
										checked={restoreFiles}
										onChange={(event) => setRestoreFiles(event.target.checked)}
										data-look-undo-restore-files=""
									/>
									<span>{t("undoRestoreFilesToggle", preview.files.length)}</span>
								</label>

								<ul className={styles.fileList} role="list">
									{preview.files.map((file) => (
										<li key={file.path} className={styles.fileRow}>
											<span className={styles.filePath} title={file.path}>
												{file.path}
											</span>
											<span className={styles.fileBadges}>
												{file.conflict ? (
													<span className={styles.badgeConflict}>{t("undoFileModified")}</span>
												) : null}
												<span className={file.action === "delete" ? styles.badgeDelete : styles.badgeRestore}>
													{file.action === "delete" ? t("undoFileDelete") : t("undoFileRestore")}
												</span>
											</span>
										</li>
									))}
								</ul>

								{restoreFiles && conflictedCount > 0 ? (
									<label className={styles.checkRow}>
										<input
											type="checkbox"
											className={styles.checkInput}
											checked={overwriteConflicts}
											onChange={(event) => setOverwriteConflicts(event.target.checked)}
											data-look-undo-overwrite=""
										/>
										<span>{t("undoOverwriteConflicts", conflictedCount)}</span>
									</label>
								) : null}
							</>
						) : null}
					</>
				) : null}

				<div className={styles.dialogFooter}>
					<Button
						ref={cancelRef}
						type="button"
						hierarchy="secondary"
						disabled={submitting}
						data-look-undo-cancel=""
						onClick={() => dialogRef.current?.close("cancel")}
					>
						{t("undoCancel")}
					</Button>
					<Button
						type="button"
						hierarchy="primary"
						semantic="negative"
						disabled={!canSubmit}
						pending={submitting}
						data-look-undo-confirm=""
						onClick={() => void handleConfirm()}
					>
						{t("undoConfirm")}
					</Button>
				</div>
			</div>
		</dialog>
	);
}

function CopyGlyph({ className }: { readonly className?: string }) {
	return (
		<svg className={className} viewBox="0 0 16 16" fill="none" aria-hidden="true">
			<rect x="5.25" y="5.25" width="8" height="8.5" rx="1.5" stroke="currentColor" strokeWidth="1.25" />
			<path
				d="M10.75 5.25V3.75C10.75 2.92 10.08 2.25 9.25 2.25H3.75C2.92 2.25 2.25 2.92 2.25 3.75V9.25C2.25 10.08 2.92 10.75 3.75 10.75H5.25"
				stroke="currentColor"
				strokeWidth="1.25"
				strokeLinecap="round"
			/>
		</svg>
	);
}
