import type { SessionId } from "@earendil-works/pi-roam/v1";
import type { ConversationKey } from "@earendil-works/pi-roam/v1/harness";

const ENTRY_TTL_MS = 2 * 60 * 1000;
const MAX_ENTRIES = 20;

type PendingPrefillEntry = {
	readonly text: string;
	readonly createdAt: number;
};

export type PendingApplyEntry = {
	readonly planId: string;
	readonly kind: "undo" | "redo";
	readonly createdAt: number;
};

const pendingPrefills = new Map<string, PendingPrefillEntry>();
const pendingApplies = new Map<string, PendingApplyEntry>();
const applyListeners = new Set<() => void>();
let applyVersion = 0;

function bumpApplyVersion(): void {
	applyVersion += 1;
	for (const listener of applyListeners) listener();
}

function keyOf(session: SessionId, conversation: ConversationKey): string {
	return `${session}/${conversation}`;
}

function prune<T extends { readonly createdAt: number }>(map: Map<string, T>): void {
	const cutoff = Date.now() - ENTRY_TTL_MS;
	for (const [key, entry] of map) {
		if (entry.createdAt < cutoff) map.delete(key);
	}
	while (map.size > MAX_ENTRIES) {
		const oldest = map.keys().next().value;
		if (oldest === undefined) break;
		map.delete(oldest);
	}
}

/** Saves undone prompt text to fill into the composer once `FrameBody` remounts on the rewound conversation. */
export function setPendingPrefill(session: SessionId, conversation: ConversationKey, text: string): void {
	prune(pendingPrefills);
	const trimmed = text.trim();
	if (trimmed.length === 0) {
		pendingPrefills.delete(keyOf(session, conversation));
		return;
	}
	pendingPrefills.set(keyOf(session, conversation), { text, createdAt: Date.now() });
}

export function clearPendingPrefill(session: SessionId, conversation: ConversationKey): void {
	pendingPrefills.delete(keyOf(session, conversation));
}

export function consumePendingPrefill(session: SessionId, conversation: ConversationKey): string | undefined {
	prune(pendingPrefills);
	const key = keyOf(session, conversation);
	const entry = pendingPrefills.get(key);
	if (entry === undefined) return undefined;
	pendingPrefills.delete(key);
	return entry.text;
}

/** Hands off step 3 (`applyRestore` / `applyRedo`) across the `FrameBody` remount triggered by `setMain`. */
export function setPendingApply(
	session: SessionId,
	conversation: ConversationKey,
	planId: string,
	kind: "undo" | "redo",
): void {
	prune(pendingApplies);
	pendingApplies.set(keyOf(session, conversation), { planId, kind, createdAt: Date.now() });
	bumpApplyVersion();
}

export function clearPendingApply(session: SessionId, conversation: ConversationKey, planId?: string): void {
	const key = keyOf(session, conversation);
	if (planId !== undefined) {
		const current = pendingApplies.get(key);
		if (current === undefined || current.planId !== planId) return;
	}
	if (pendingApplies.delete(key)) {
		bumpApplyVersion();
	}
}

export function getPendingApplyVersion(): number {
	return applyVersion;
}

export function takePendingApply(
	session: SessionId,
	conversation: ConversationKey,
): PendingApplyEntry | undefined {
	prune(pendingApplies);
	const key = keyOf(session, conversation);
	const entry = pendingApplies.get(key);
	if (entry === undefined) return undefined;
	pendingApplies.delete(key);
	return entry;
}

export function subscribePendingApply(listener: () => void): () => void {
	applyListeners.add(listener);
	return () => {
		applyListeners.delete(listener);
	};
}
