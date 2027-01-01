// In-memory reactive store + atomic JSON persistence for work.look live checklists inside WorkerRuntime.dir.
import { readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import {
	MAX_RUNS_GLOBAL,
	MAX_RUNS_PER_CONVERSATION,
	parseStepItems,
	type StepItem,
	type StepsRunSnapshot,
} from "./contract.ts";

type StoredRun = {
	readonly runKey: string;
	readonly anchorCallId: string;
	steps: readonly StepItem[];
	active: boolean;
	updatedAt: number;
	seq: number;
};

type SerializedRun = {
	readonly runKey: string;
	readonly anchorCallId: string;
	readonly steps: readonly StepItem[];
	readonly updatedAt: number;
};

type SerializedConversation = {
	readonly conversation: string;
	readonly runs: readonly SerializedRun[];
};

type SerializedFile = {
	readonly version: 1;
	readonly conversations: readonly SerializedConversation[];
};

export type LookStepsFileStore = {
	load(): Map<string, StoredRun[]>;
	save(conversations: ReadonlyMap<string, ReadonlyMap<string, StoredRun>>): void;
};

export type RecordResult = {
	readonly anchor: boolean;
	readonly run: StepsRunSnapshot;
};

export type LookStepsStore = {
	record(conversation: string, runKey: string, callId: string, steps: readonly StepItem[], now: number): RecordResult;
	/** Re-activates `runKey` if present (resumed run) and deactivates any other active run in the conversation. */
	syncActiveRun(conversation: string, runKey: string, now: number): boolean;
	settleConversation(conversation: string, now: number): boolean;
	snapshot(conversation: string): StepsRunSnapshot[];
	subscribe(conversation: string, listener: (runs: StepsRunSnapshot[]) => void): () => void;
};

let tmpSeq = 0;

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseSerializedRun(raw: unknown, seq: number): StoredRun | undefined {
	if (!isRecord(raw)) return undefined;
	if (typeof raw.runKey !== "string" || raw.runKey.length === 0 || raw.runKey.length > 128) return undefined;
	if (typeof raw.anchorCallId !== "string" || raw.anchorCallId.length === 0) return undefined;
	if (typeof raw.updatedAt !== "number" || !Number.isInteger(raw.updatedAt) || raw.updatedAt < 0) return undefined;
	const steps = parseStepItems(raw.steps);
	if (steps === undefined) return undefined;
	// Restored runs always start settled; GenerationTask.beforeRequest re-activates any resumed live run.
	return {
		runKey: raw.runKey,
		anchorCallId: raw.anchorCallId,
		steps,
		active: false,
		updatedAt: raw.updatedAt,
		seq,
	};
}

/** Atomic JSON file store for checklist history. Fails open on missing or damaged state. */
export function fileLookStepsStore(path: string): LookStepsFileStore {
	return {
		load(): Map<string, StoredRun[]> {
			const loaded = new Map<string, StoredRun[]>();
			let parsed: unknown;
			try {
				parsed = JSON.parse(readFileSync(path, "utf8"));
			} catch {
				return loaded;
			}
			if (!isRecord(parsed) || parsed.version !== 1 || !Array.isArray(parsed.conversations)) return loaded;
			let seq = 0;
			for (const entry of parsed.conversations) {
				if (!isRecord(entry) || typeof entry.conversation !== "string" || !Array.isArray(entry.runs)) {
					return new Map();
				}
				const runs: StoredRun[] = [];
				for (const rawRun of entry.runs) {
					const run = parseSerializedRun(rawRun, ++seq);
					if (run === undefined) return new Map();
					runs.push(run);
				}
				if (runs.length > 0) loaded.set(entry.conversation, runs);
			}
			return loaded;
		},
		save(conversations: ReadonlyMap<string, ReadonlyMap<string, StoredRun>>): void {
			const serialized: SerializedConversation[] = [];
			for (const [conversation, runs] of conversations) {
				if (runs.size === 0) continue;
				const ordered = [...runs.values()]
					.sort((a, b) => a.updatedAt - b.updatedAt || a.seq - b.seq)
					.map((run): SerializedRun => ({
						runKey: run.runKey,
						anchorCallId: run.anchorCallId,
						steps: run.steps,
						updatedAt: run.updatedAt,
					}));
				serialized.push({ conversation, runs: ordered });
			}
			if (serialized.length === 0) {
				rmSync(path, { force: true });
				return;
			}
			const payload: SerializedFile = { version: 1, conversations: serialized };
			const tmp = `${path}.${process.pid}.${++tmpSeq}.tmp`;
			try {
				writeFileSync(tmp, JSON.stringify(payload), "utf8");
				renameSync(tmp, path);
			} catch (error) {
				try {
					unlinkSync(tmp);
				} catch {
					// Best-effort cleanup of temp file.
				}
				throw error;
			}
		},
	};
}

function toSnapshot(run: StoredRun): StepsRunSnapshot {
	return {
		runKey: run.runKey,
		steps: run.steps.map((step) => ({ title: step.title, status: step.status })),
		active: run.active,
		updatedAt: run.updatedAt,
	};
}

function sanitizeNow(now: number): number {
	return Number.isFinite(now) && now >= 0 ? Math.floor(now) : Date.now();
}

/**
 * Per-worker reactive checklist store. Synchronous `record()` claims `anchorCallId` atomically so parallel
 * same-round `update_steps` calls never spawn duplicate inline cards, while a crash-replay of the anchor call
 * keeps `anchor: true`.
 */
export function createLookStepsStore(
	fileStore?: LookStepsFileStore,
	limits: { readonly perConversation?: number; readonly global?: number } = {},
): LookStepsStore {
	const maxPerConversation = limits.perConversation ?? MAX_RUNS_PER_CONVERSATION;
	const maxGlobal = limits.global ?? MAX_RUNS_GLOBAL;
	const conversations = new Map<string, Map<string, StoredRun>>();
	const listeners = new Map<string, Set<(runs: StepsRunSnapshot[]) => void>>();
	let seq = 0;

	if (fileStore !== undefined) {
		for (const [conversation, runs] of fileStore.load()) {
			const map = new Map<string, StoredRun>();
			for (const run of runs) {
				seq = Math.max(seq, run.seq);
				map.set(run.runKey, run);
			}
			if (map.size > 0) conversations.set(conversation, map);
		}
	}

	const snapshotOf = (conversation: string): StepsRunSnapshot[] => {
		const runs = conversations.get(conversation);
		if (runs === undefined || runs.size === 0) return [];
		return [...runs.values()]
			.sort((a, b) => a.updatedAt - b.updatedAt || a.seq - b.seq)
			.slice(-maxPerConversation)
			.map(toSnapshot);
	};

	const notify = (conversation: string) => {
		const set = listeners.get(conversation);
		if (set === undefined || set.size === 0) return;
		const snap = snapshotOf(conversation);
		for (const listener of set) listener(snap);
	};

	const persist = () => {
		if (fileStore === undefined) return;
		try {
			fileStore.save(conversations);
		} catch {
			// Checklist persistence fails open so disk errors never break a run.
		}
	};

	const prune = (touched: Set<string>) => {
		for (const [conversation, runs] of conversations) {
			if (runs.size <= maxPerConversation) continue;
			const settled = [...runs.values()]
				.filter((run) => !run.active)
				.sort((a, b) => a.updatedAt - b.updatedAt || a.seq - b.seq);
			const dropCount = runs.size - maxPerConversation;
			for (let i = 0; i < dropCount && i < settled.length; i += 1) {
				runs.delete(settled[i]!.runKey);
				touched.add(conversation);
			}
		}

		let total = 0;
		for (const runs of conversations.values()) total += runs.size;
		if (total <= maxGlobal) return;

		const allSettled: { readonly conversation: string; readonly run: StoredRun }[] = [];
		for (const [conversation, runs] of conversations) {
			for (const run of runs.values()) {
				if (!run.active) allSettled.push({ conversation, run });
			}
		}
		allSettled.sort((a, b) => a.run.updatedAt - b.run.updatedAt || a.run.seq - b.run.seq);
		let excess = total - maxGlobal;
		for (const item of allSettled) {
			if (excess <= 0) break;
			const runs = conversations.get(item.conversation);
			if (runs === undefined) continue;
			runs.delete(item.run.runKey);
			if (runs.size === 0) conversations.delete(item.conversation);
			touched.add(item.conversation);
			excess -= 1;
		}
	};

	if (conversations.size > 0) prune(new Set());

	return {
		record(conversation, runKey, callId, steps, now) {
			const timestamp = sanitizeNow(now);
			let runs = conversations.get(conversation);
			if (runs === undefined) {
				runs = new Map();
				conversations.set(conversation, runs);
			}

			// A new run starting in the same conversation supersedes any earlier lingering active flag.
			for (const other of runs.values()) {
				if (other.runKey !== runKey && other.active) {
					other.active = false;
				}
			}

			const existing = runs.get(runKey);
			const cloned = steps.map((step) => ({ title: step.title, status: step.status }));
			let stored: StoredRun;
			if (existing === undefined) {
				stored = {
					runKey,
					anchorCallId: callId,
					steps: cloned,
					active: true,
					updatedAt: timestamp,
					seq: ++seq,
				};
				runs.set(runKey, stored);
			} else {
				existing.steps = cloned;
				existing.active = true;
				existing.updatedAt = timestamp;
				existing.seq = ++seq;
				stored = existing;
			}

			const touched = new Set<string>([conversation]);
			prune(touched);
			persist();
			for (const conv of touched) notify(conv);
			return {
				anchor: stored.anchorCallId === callId,
				run: toSnapshot(stored),
			};
		},

		syncActiveRun(conversation, runKey, now) {
			const runs = conversations.get(conversation);
			if (runs === undefined) return false;
			const timestamp = sanitizeNow(now);
			let changed = false;
			for (const run of runs.values()) {
				if (run.runKey === runKey) {
					if (!run.active) {
						run.active = true;
						run.updatedAt = timestamp;
						run.seq = ++seq;
						changed = true;
					}
				} else if (run.active) {
					run.active = false;
					changed = true;
				}
			}
			if (changed) {
				persist();
				notify(conversation);
			}
			return changed;
		},

		settleConversation(conversation, now) {
			const runs = conversations.get(conversation);
			if (runs === undefined) return false;
			const timestamp = sanitizeNow(now);
			let changed = false;
			for (const run of runs.values()) {
				if (run.active) {
					run.active = false;
					run.updatedAt = timestamp;
					changed = true;
				}
			}
			if (changed) {
				persist();
				notify(conversation);
			}
			return changed;
		},

		snapshot(conversation) {
			return snapshotOf(conversation);
		},

		subscribe(conversation, listener) {
			let set = listeners.get(conversation);
			if (set === undefined) {
				set = new Set();
				listeners.set(conversation, set);
			}
			set.add(listener);
			return () => {
				set.delete(listener);
				if (set.size === 0) listeners.delete(conversation);
			};
		},
	};
}
