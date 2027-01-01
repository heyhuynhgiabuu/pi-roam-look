import { join } from "node:path";
import { contribute, defineFacet } from "@earendil-works/pi-roam/v1";
import { admitBySessionAccess, defineExtension, section, WorkerRuntime } from "@earendil-works/pi-roam/v1/worker";
import { HarnessPlugins, SessionHarness } from "@earendil-works/pi-roam/v1/worker/harness";
import { LookSteps, type StepsRunSnapshot } from "./contract.ts";
import { lookPlugin } from "./plugin.ts";
import { createLookStepsStore, fileLookStepsStore, type LookStepsStore } from "./steps-store.ts";
import { createStepsHooks, createUpdateStepsTool, STEPS_PROMPT } from "./steps-tool.ts";

export default defineFacet((host) => {
	let sharedStore: LookStepsStore | undefined;
	const storeOf = (dir: string): LookStepsStore => {
		if (sharedStore === undefined) {
			sharedStore = createLookStepsStore(fileLookStepsStore(join(dir, "work-look-steps.json")));
		}
		return sharedStore;
	};

	contribute(host, lookPlugin.id("steps-extension"), (self) => {
		const runtime = self.registry(WorkerRuntime);
		const session = self.registry(SessionHarness);
		const store = storeOf(runtime.value.dir);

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

	host.serve(
		LookSteps,
		({ conversation }, _principal, _admitted, objSelf) => {
			const runtime = objSelf.registry(WorkerRuntime);
			const store = storeOf(runtime.value.dir);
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
});
