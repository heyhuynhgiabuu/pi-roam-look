import { join } from "node:path";
import { contribute, defineFacet } from "@earendil-works/pi-roam/v1";
import { admitBySessionAccess, defineExtension, section, WorkerRuntime } from "@earendil-works/pi-roam/v1/worker";
import { HarnessPlugins, HeldThings, SessionHarness } from "@earendil-works/pi-roam/v1/worker/harness";
import { LookSteps, LookUndo, type RedoBannerState, type StepsRunSnapshot } from "./contract.ts";
import { lookPlugin } from "./plugin.ts";
import { createLookStepsStore, fileLookStepsStore, type LookStepsStore } from "./steps-store.ts";
import { createStepsHooks, createUpdateStepsTool, STEPS_PROMPT } from "./steps-tool.ts";
import { createUndoHooks } from "./undo-hook.ts";
import { createUndoService } from "./undo-service.ts";
import { LookUndoStore } from "./undo-store.ts";

export default defineFacet((host) => {
	let sharedStepsStore: LookStepsStore | undefined;
	const stepsStoreOf = (dir: string): LookStepsStore => {
		if (sharedStepsStore === undefined) {
			sharedStepsStore = createLookStepsStore(fileLookStepsStore(join(dir, "work-look-steps.json")));
		}
		return sharedStepsStore;
	};

	let sharedUndoStore: LookUndoStore | undefined;
	const undoStoreOf = (dir: string): LookUndoStore => {
		if (sharedUndoStore === undefined) {
			sharedUndoStore = new LookUndoStore(dir);
		}
		return sharedUndoStore;
	};

	contribute(host, lookPlugin.id("steps-extension"), (self) => {
		const runtime = self.registry(WorkerRuntime);
		const session = self.registry(SessionHarness);
		const store = stepsStoreOf(runtime.value.dir);

		const liveSteps = section(
			"work-look-steps",
			async ({ conversationId }, context) => {
				const harness = session.value;
				if (harness === undefined) return STEPS_PROMPT;
				const record = await harness.durable.commit((tx) => tx.conversation(conversationId), context);
				return record?.owner !== undefined ? undefined : STEPS_PROMPT;
			},
			{ tag: false },
		);

		self.contribute(HarnessPlugins, [
			defineExtension({
				name: lookPlugin.id("steps-extension"),
				sections: [liveSteps],
				tools: [createUpdateStepsTool(store)],
				hooks: createStepsHooks(store),
			}),
		]);
	});

	contribute(host, lookPlugin.id("undo-extension"), (self) => {
		const runtime = self.registry(WorkerRuntime);
		const session = self.registry(SessionHarness);
		const held = self.registry(HeldThings);
		const store = undoStoreOf(runtime.value.dir);

		self.contribute(HarnessPlugins, [
			defineExtension({
				name: lookPlugin.id("undo-extension"),
				hooks: createUndoHooks(store, session, held),
			}),
		]);
	});

	host.serve(
		LookSteps,
		({ conversation }, _principal, _admitted, objSelf) => {
			const runtime = objSelf.registry(WorkerRuntime);
			const store = stepsStoreOf(runtime.value.dir);
			const runs = objSelf.writable<StepsRunSnapshot[]>(store.snapshot(conversation));
			objSelf.open(
				async () => {
					runs.set(store.snapshot(conversation));
					return store.subscribe(conversation, (next) => runs.set(next));
				},
				(unsubscribe) => unsubscribe(),
			);
			return {
				runs: () => objSelf.derive([runs], ([value]) => value),
			};
		},
		{ admit: admitBySessionAccess(LookSteps) },
	);

	host.serve(
		LookUndo,
		(_params, _principal, _admitted, objSelf) => {
			const runtime = objSelf.registry(WorkerRuntime);
			const session = objSelf.registry(SessionHarness);
			const store = undoStoreOf(runtime.value.dir);
			const redo = objSelf.writable<RedoBannerState | null>(store.getRedo());
			objSelf.open(
				async () => {
					redo.set(store.getRedo());
					return store.subscribeRedo((next) => redo.set(next));
				},
				(unsubscribe) => unsubscribe(),
			);
			const service = createUndoService(store, session);
			return {
				redo: () => objSelf.derive([redo], ([value]) => value),
				copyText: service.copyText,
				preview: service.preview,
				prepareRewind: service.prepareRewind,
				applyRestore: service.applyRestore,
				prepareRedo: service.prepareRedo,
				applyRedo: service.applyRedo,
				dismissRedo: service.dismissRedo,
			};
		},
		{ admit: admitBySessionAccess(LookUndo) },
	);
});
