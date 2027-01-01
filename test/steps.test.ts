import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as context, until, withTicks } from "@earendil-works/pi-roam/v1";
import {
	callAnswer,
	ROOT_CONVERSATION,
	TEST_MODEL_PROVIDER,
	type TestHarness,
	testHarness,
	testServer,
	within,
} from "@earendil-works/pi-roam/v1/testing";
import { fauxAssistantMessage, fauxText, fauxToolCall, ROOT_CONVERSATION_ID } from "@earendil-works/pi-roam/v1/worker";
import {
	LookSteps,
	MAX_STEPS,
	parseStepItems,
	parseUpdateStepsDetails,
	type StepItem,
	summarizeSteps,
	UPDATE_STEPS_TOOL,
	type UpdateStepsDetails,
} from "../contract.ts";
import {
	isAnchoredStepsResult,
	isFailedCall,
	progressTag,
	resolveStepsCardState,
	stepsFromCall,
} from "../steps-card-model.ts";
import { createLookStepsStore, fileLookStepsStore } from "../steps-store.ts";
import { startSessions } from "./sessions.ts";

const LOOK = fileURLToPath(new URL("../", import.meta.url));

async function committedStepDetails(h: TestHarness): Promise<UpdateStepsDetails[]> {
	const open = await h.harness(context);
	const conv = await open.durable.conversation(ROOT_CONVERSATION_ID, context);
	assert.ok(conv !== undefined, "root conversation must exist");
	const page = await conv.entries({ order: "ascending" }, 200, undefined, context);
	return page.items
		.filter((entry) => entry.kind === "pi.tool-result")
		.map((entry) => {
			const msg = entry.model?.[0] as { toolName?: string; details?: unknown } | undefined;
			return msg?.toolName === UPDATE_STEPS_TOOL ? parseUpdateStepsDetails(msg.details as never) : undefined;
		})
		.filter((details): details is UpdateStepsDetails => details !== undefined);
}

const toolTurn = (...calls: ReturnType<typeof fauxToolCall>[]) =>
	fauxAssistantMessage(calls, { stopReason: "toolUse" });

describe("contract parsing & progress math", () => {
	it("computes progress excluding skipped steps and guards all-skipped without NaN", () => {
		const mixed = summarizeSteps([
			{ title: "Inspect", status: "done" },
			{ title: "Verify", status: "done" },
			{ title: "Implement", status: "in_progress" },
			{ title: "Review", status: "pending" },
			{ title: "Skip extra", status: "skipped" },
		]);
		assert.deepEqual(mixed, {
			total: 5,
			done: 2,
			inProgress: 1,
			pending: 1,
			skipped: 1,
			failed: 0,
			denom: 4,
			ratio: 0.5,
			allComplete: false,
		});

		const doneAll = summarizeSteps([
			{ title: "A", status: "done" },
			{ title: "B", status: "done" },
			{ title: "C", status: "skipped" },
		]);
		assert.equal(doneAll.denom, 2);
		assert.equal(doneAll.ratio, 1);
		assert.equal(doneAll.allComplete, true);

		const allSkipped = summarizeSteps([
			{ title: "A", status: "skipped" },
			{ title: "B", status: "skipped" },
		]);
		assert.equal(allSkipped.denom, 0);
		assert.equal(allSkipped.ratio, 1);
		assert.equal(allSkipped.allComplete, true);

		const failed = summarizeSteps([
			{ title: "A", status: "done" },
			{ title: "B", status: "failed" },
		]);
		assert.equal(failed.denom, 2);
		assert.equal(failed.ratio, 0.5);
		assert.equal(failed.allComplete, false);
	});

	it("validates step items and tool details strictly", () => {
		assert.equal(parseStepItems([]), undefined);
		assert.equal(
			parseStepItems(Array.from({ length: MAX_STEPS + 1 }, (_, i) => ({ title: `S${i}`, status: "pending" }))),
			undefined,
		);
		assert.equal(parseStepItems([{ title: "   ", status: "pending" }]), undefined);
		assert.equal(parseStepItems([{ title: "a".repeat(161), status: "pending" }]), undefined);
		assert.equal(parseStepItems([{ title: "Ok", status: "bogus" }]), undefined);

		const trimmed = parseStepItems([{ title: "  Run tests  ", status: "done" }]);
		assert.deepEqual(trimmed, [{ title: "Run tests", status: "done" }]);

		assert.equal(parseUpdateStepsDetails(undefined), undefined);
		assert.equal(
			parseUpdateStepsDetails({ anchor: "yes", conversation: "1", runKey: "r1", steps: trimmed }),
			undefined,
		);
		assert.equal(
			parseUpdateStepsDetails({ anchor: true, conversation: "not-a-key", runKey: "r1", steps: trimmed }),
			undefined,
		);
		assert.equal(parseUpdateStepsDetails({ anchor: true, conversation: "0", runKey: "r1", steps: trimmed }), undefined);
		assert.deepEqual(
			parseUpdateStepsDetails({
				anchor: true,
				conversation: "1",
				runKey: "r1",
				steps: [{ title: "Run", status: "done" }],
			}),
			{ anchor: true, conversation: "1", runKey: "r1", steps: [{ title: "Run", status: "done" }] },
		);
	});

	it("card model anchors only first call and resolves running, settled, failed, fallback, and override states", () => {
		assert.equal(isFailedCall("error"), true);
		assert.equal(isFailedCall("interrupted"), true);
		assert.equal(isFailedCall("done"), false);
		assert.equal(isFailedCall("running"), false);

		assert.equal(
			isAnchoredStepsResult({
				anchor: true,
				conversation: "1",
				runKey: "r1",
				steps: [{ title: "One", status: "in_progress" }],
			}),
			true,
		);
		assert.equal(
			isAnchoredStepsResult({
				anchor: false,
				conversation: "1",
				runKey: "r1",
				steps: [{ title: "One", status: "done" }],
			}),
			false,
		);
		assert.equal(isAnchoredStepsResult(undefined), false);

		const initial: StepItem[] = [
			{ title: "One", status: "in_progress" },
			{ title: "Two", status: "pending" },
		];
		const running = resolveStepsCardState(
			initial,
			{ runKey: "r1", steps: initial, active: true, updatedAt: 10 },
			null,
		);
		assert.equal(running.active, true);
		assert.equal(running.showPill, false);
		assert.equal(running.isOpen, true);

		const settledDone = resolveStepsCardState(
			initial,
			{
				runKey: "r1",
				steps: [
					{ title: "One", status: "done" },
					{ title: "Two", status: "done" },
				],
				active: false,
				updatedAt: 20,
			},
			null,
		);
		assert.equal(settledDone.showPill, true);
		assert.equal(settledDone.defaultOpen, false);
		assert.equal(settledDone.isOpen, false);

		const manuallyOpened = resolveStepsCardState(
			initial,
			{
				runKey: "r1",
				steps: [
					{ title: "One", status: "done" },
					{ title: "Two", status: "done" },
				],
				active: false,
				updatedAt: 20,
			},
			true,
		);
		assert.equal(manuallyOpened.isOpen, true);

		const fallbackPaused = resolveStepsCardState(initial, undefined, null);
		assert.equal(fallbackPaused.active, false);
		assert.equal(fallbackPaused.showPill, true);
		assert.equal(fallbackPaused.defaultOpen, true);
		assert.equal(fallbackPaused.isOpen, true);

		assert.equal(progressTag(initial), "0/2");
		assert.equal(progressTag([{ title: "Skipped", status: "skipped" }]), undefined);
		assert.deepEqual(
			stepsFromCall({ args: { kind: "object", value: { steps: initial } }, details: undefined }),
			initial,
		);
	});
});

describe("LookStepsStore persistence, anchor claims, and pruning", () => {
	it("claims anchor synchronously, keeps anchor on replay, persists atomically, and restores settled", async () => {
		const dir = await mkdtemp(join(tmpdir(), "work-look-store-"));
		const path = join(dir, "work-look-steps.json");
		try {
			const store = createLookStepsStore(fileLookStepsStore(path));
			const seen: number[] = [];
			const unsub = store.subscribe("conv-1", (runs) => seen.push(runs.length));

			const first = store.record("conv-1", "run-1", "call-a", [{ title: "Step 1", status: "in_progress" }], 100);
			const second = store.record("conv-1", "run-1", "call-b", [{ title: "Step 1", status: "done" }], 110);
			const replay = store.record("conv-1", "run-1", "call-a", [{ title: "Step 1", status: "done" }], 120);

			assert.equal(first.anchor, true);
			assert.equal(second.anchor, false);
			assert.equal(replay.anchor, true);
			assert.equal(seen.length, 3);
			assert.equal(store.snapshot("conv-1")[0]?.active, true);

			unsub();

			// Cold-start reload restores runs as settled (active: false), preserving anchorCallId.
			const reloaded = createLookStepsStore(fileLookStepsStore(path));
			assert.equal(reloaded.snapshot("conv-1").length, 1);
			assert.equal(reloaded.snapshot("conv-1")[0]?.active, false);
			assert.equal(reloaded.syncActiveRun("conv-1", "run-1", 200), true);
			assert.equal(reloaded.snapshot("conv-1")[0]?.active, true);
			assert.equal(reloaded.syncActiveRun("conv-1", "run-2", 210), true);
			assert.equal(reloaded.snapshot("conv-1")[0]?.active, false);
			assert.equal(reloaded.syncActiveRun("conv-1", "run-2", 215), false);

			assert.equal(reloaded.syncActiveRun("conv-1", "run-1", 220), true);
			assert.equal(reloaded.settleConversation("conv-1", 230), true);
			assert.equal(reloaded.snapshot("conv-1")[0]?.active, false);
			assert.equal(reloaded.settleConversation("conv-1", 240), false);
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});

	it("fails open on corrupt JSON file", async () => {
		const dir = await mkdtemp(join(tmpdir(), "work-look-corrupt-"));
		const path = join(dir, "work-look-steps.json");
		try {
			await writeFile(path, "{broken json");
			const store = createLookStepsStore(fileLookStepsStore(path));
			assert.deepEqual(store.snapshot("1"), []);
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});

	it("prunes oldest settled runs under caps without dropping active runs", () => {
		const store = createLookStepsStore(undefined, { perConversation: 2, global: 3 });
		const s: StepItem[] = [{ title: "Work", status: "done" }];
		store.record("c1", "r1", "call-1", s, 10);
		store.settleConversation("c1", 11);
		store.record("c1", "r2", "call-2", s, 20);
		store.settleConversation("c1", 21);
		store.record("c1", "r3", "call-3", [{ title: "Active", status: "in_progress" }], 30);

		assert.deepEqual(
			store.snapshot("c1").map((r) => r.runKey),
			["r2", "r3"],
		);
		assert.equal(store.snapshot("c1")[1]?.active, true);

		store.record("c2", "r4", "call-4", s, 40);
		store.settleConversation("c2", 41);
		store.record("c2", "r5", "call-5", [{ title: "Active 2", status: "in_progress" }], 50);

		const allKeys = [...store.snapshot("c1"), ...store.snapshot("c2")].map((r) => r.runKey);
		assert.equal(allKeys.length, 3);
		assert.ok(allKeys.includes("r3"));
		assert.ok(allKeys.includes("r5"));
		assert.ok(!allKeys.includes("r2"));
	});
});

describe("work.look live steps in Pi Roam harness", () => {
	it("offers update_steps directly without a local folder, keeps one anchor across parallel/multi-round calls, and persists across worker restart", async () => {
		const t = await testServer({ plugins: [LOOK, TEST_MODEL_PROVIDER] }, context);
		try {
			const h = await testHarness(t, { plugins: [LOOK] }, context);
			try {
				h.respond([
					toolTurn(
						fauxToolCall(UPDATE_STEPS_TOOL, {
							steps: [
								{ title: "Inspect files", status: "in_progress" },
								{ title: "Apply change", status: "pending" },
								{ title: "Verify tests", status: "pending" },
							],
						}),
						fauxToolCall(UPDATE_STEPS_TOOL, {
							steps: [
								{ title: "Inspect files", status: "done" },
								{ title: "Apply change", status: "in_progress" },
								{ title: "Verify tests", status: "pending" },
							],
						}),
					),
					toolTurn(
						fauxToolCall(UPDATE_STEPS_TOOL, {
							steps: [
								{ title: "Inspect files", status: "done" },
								{ title: "Apply change", status: "done" },
								{ title: "Verify tests", status: "done" },
							],
						}),
					),
					fauxAssistantMessage([fauxText("All done.")]),
				]);

				await h.ask("Do the three-step task.", context);

				const sectionsText = JSON.stringify([...h.sections()]);
				assert.match(sectionsText, /update_steps/);

				const detailsList = await committedStepDetails(h);
				assert.equal(detailsList.length, 3);
				assert.equal(detailsList.filter((d) => d.anchor).length, 1);
				assert.equal(new Set(detailsList.map((d) => d.runKey)).size, 1);

				const conv = detailsList[0]!.conversation;
				const runs = await h.host.root(async (ctx) => {
					const ref = withTicks(await ctx.get(LookSteps, { session: h.session, conversation: conv }), "read")!;
					return until(ref.runs, (list) => list.length === 1 && list[0]!.active === false, within("settled runs", ctx));
				}, context);

				assert.equal(runs.length, 1);
				assert.equal(runs[0]!.runKey, detailsList[0]!.runKey);
				assert.equal(runs[0]!.active, false);
				assert.deepEqual(
					runs[0]!.steps.map((s) => s.status),
					["done", "done", "done"],
				);

				await h.restart(context);
				const afterRestart = await h.host.root(async (ctx) => {
					const ref = withTicks(await ctx.get(LookSteps, { session: h.session, conversation: conv }), "read")!;
					return until(ref.runs, (list) => list.length === 1, within("restarted runs", ctx));
				}, context);
				assert.equal(afterRestart[0]!.active, false);
				assert.deepEqual(
					afterRestart[0]!.steps.map((s) => s.status),
					["done", "done", "done"],
				);
			} finally {
				await h.close(context);
			}
		} finally {
			await t.close(context);
		}
	});

	it("rejects blank step titles and blocks codemode callers", async () => {
		const t = await testServer({ plugins: [LOOK, TEST_MODEL_PROVIDER] }, context);
		try {
			const h = await testHarness(t, { plugins: [LOOK] }, context);
			try {
				h.respond([
					toolTurn(
						fauxToolCall(UPDATE_STEPS_TOOL, {
							steps: [{ title: "   ", status: "in_progress" }],
						}),
					),
					toolTurn(
						fauxToolCall("codemode", {
							code: `return await tools.${UPDATE_STEPS_TOOL}({ steps: [{ title: "From script", status: "done" }] });`,
						}),
					),
					fauxAssistantMessage([fauxText("Handled.")]),
				]);

				await h.ask("Test validation.", context);
				const results = h.results();
				const blankRes = results.find((r) => r.tool === UPDATE_STEPS_TOOL);
				assert.equal(blankRes?.isError, true);

				const codeRes = results.find((r) => r.tool === "codemode");
				assert.equal(codeRes?.isError, true);
			} finally {
				await h.close(context);
			}
		} finally {
			await t.close(context);
		}
	});

	it("hides update_steps from subagents even when explicitly requested, while offering it to main", async () => {
		const folder = await mkdtemp(join(tmpdir(), "work-look-subagent-"));
		const sessions = await startSessions(LOOK, folder);
		try {
			const spawn = callAnswer("codemode", {
				code: 'return await tools.pi__subagents__tools__spawn({ name: "helper", task: "Try update_steps.", tools: ["update_steps"], wait: true });',
			});
			const session = await sessions.make([
				spawn,
				callAnswer(UPDATE_STEPS_TOOL, {
					steps: [{ title: "Only main should run", status: "done" }],
				}),
				"Done.",
			]);
			await sessions.send(session);
			const view = await sessions.answer(session, "Done.");
			const codemodeResult = view.entries.find((entry) => {
				const msg = entry.model?.[0] as { toolName?: string } | undefined;
				return entry.kind === "pi.tool-result" && msg?.toolName === "codemode";
			});
			assert.match(JSON.stringify(codemodeResult?.model), /Done\./);

			const [subagentKey] = await sessions.subagentKeys(session);
			assert.ok(subagentKey !== undefined, "expected a spawned subagent conversation");
			const subagentView = await sessions.conversationView(session, subagentKey);
			const subagentStepResult = subagentView.entries
				.filter((entry) => entry.kind === "pi.tool-result")
				.map((entry) => entry.model?.[0] as { toolName?: string; isError?: boolean; details?: unknown } | undefined)
				.find((msg) => msg?.toolName === UPDATE_STEPS_TOOL);
			assert.ok(subagentStepResult !== undefined, "subagent should have an update_steps tool-result entry");
			assert.equal(subagentStepResult.isError, true, "subagent update_steps call must fail");
			assert.equal(parseUpdateStepsDetails(subagentStepResult.details as never), undefined);

			const subagentSystems = subagentView.entries
				.filter((entry) => entry.kind === "pi.system")
				.map((entry) => JSON.stringify(entry.model));
			assert.doesNotMatch(subagentSystems.join("\n"), /work-look-steps/);

			const subagentRuns = await sessions.asOwner(async (ctx) => {
				const ref = withTicks(await ctx.get(LookSteps, { session, conversation: subagentKey }), "read")!;
				return until(ref.runs, () => true, within("subagent runs", ctx));
			});
			assert.equal(subagentRuns.length, 0);

			const stepResults = view.entries
				.filter((entry) => entry.kind === "pi.tool-result")
				.map((entry) => {
					const msg = entry.model?.[0] as { toolName?: string; details?: unknown } | undefined;
					return msg?.toolName === UPDATE_STEPS_TOOL ? parseUpdateStepsDetails(msg.details as never) : undefined;
				})
				.filter((d): d is UpdateStepsDetails => d !== undefined);
			assert.equal(stepResults.length, 1);
			assert.equal(stepResults[0]!.anchor, true);
		} finally {
			await sessions.close();
			await rm(folder, { recursive: true, force: true });
		}
	});

	it("creates distinct anchored cards for separate user turns", async () => {
		const t = await testServer({ plugins: [LOOK, TEST_MODEL_PROVIDER] }, context);
		try {
			const h = await testHarness(t, { plugins: [LOOK] }, context);
			try {
				h.respond([
					toolTurn(
						fauxToolCall(UPDATE_STEPS_TOOL, {
							steps: [{ title: "Turn 1 step", status: "done" }],
						}),
					),
					fauxAssistantMessage([fauxText("Turn 1 done.")]),
					toolTurn(
						fauxToolCall(UPDATE_STEPS_TOOL, {
							steps: [{ title: "Turn 2 step", status: "done" }],
						}),
					),
					fauxAssistantMessage([fauxText("Turn 2 done.")]),
				]);

				await h.ask("First turn.", context);
				await h.ask("Second turn.", context);
				const detailsList = await committedStepDetails(h);

				assert.equal(detailsList.length, 2);
				assert.equal(detailsList[0]!.anchor, true);
				assert.equal(detailsList[1]!.anchor, true);
				assert.notEqual(detailsList[0]!.runKey, detailsList[1]!.runKey);
			} finally {
				await h.close(context);
			}
		} finally {
			await t.close(context);
		}
	});

	it("keeps the same runKey when steered mid-run and settles to paused when unfinished", async () => {
		const t = await testServer({ plugins: [LOOK, TEST_MODEL_PROVIDER] }, context);
		try {
			const h = await testHarness(t, { plugins: [LOOK] }, context);
			try {
				const open = await h.harness(context);
				const conv = await open.durable.conversation(ROOT_CONVERSATION_ID, context);
				assert.ok(conv !== undefined, "root conversation must exist");
				let releaseSecondModelCall!: () => void;
				const secondModelCallEntered = new Promise<void>((resolve) => {
					const release = new Promise<void>((done) => {
						releaseSecondModelCall = done;
					});
					h.respond([
						toolTurn(
							fauxToolCall(UPDATE_STEPS_TOOL, {
								steps: [
									{ title: "Step 1", status: "in_progress" },
									{ title: "Step 2", status: "pending" },
								],
							}),
						),
						async () => {
							resolve();
							await release;
							return toolTurn(
								fauxToolCall(UPDATE_STEPS_TOOL, {
									steps: [
										{ title: "Step 1", status: "done" },
										{ title: "Step 2", status: "in_progress" },
									],
								}),
							);
						},
						fauxAssistantMessage([fauxText("Done after steer.")]),
					]);
				});

				const runPromise = h.ask("Start work.", context);
				await secondModelCallEntered;

				const activeRuns = await h.host.root(async (ctx) => {
					const ref = withTicks(
						await ctx.get(LookSteps, { session: h.session, conversation: ROOT_CONVERSATION }),
						"read",
					)!;
					return until(ref.runs, (list) => list.length === 1 && list[0]!.active === true, within("active run", ctx));
				}, context);
				assert.equal(activeRuns[0]!.active, true);

				await conv.submit({ type: "input", content: "Also check edge case.", whenBusy: "steer" }, context);
				releaseSecondModelCall();
				await runPromise;

				const detailsList = await committedStepDetails(h);
				assert.equal(detailsList.length, 2);
				assert.equal(detailsList[0]!.anchor, true);
				assert.equal(detailsList[1]!.anchor, false);
				assert.equal(detailsList[0]!.runKey, detailsList[1]!.runKey);

				const settled = await h.host.root(async (ctx) => {
					const ref = withTicks(
						await ctx.get(LookSteps, { session: h.session, conversation: ROOT_CONVERSATION }),
						"read",
					)!;
					return until(ref.runs, (list) => list.length === 1 && list[0]!.active === false, within("paused run", ctx));
				}, context);
				assert.equal(settled[0]!.active, false);
				assert.equal(settled[0]!.steps[1]!.status, "in_progress");
			} finally {
				await h.close(context);
			}
		} finally {
			await t.close(context);
		}
	});

	it("serves live LookSteps to an authorized person over a real server-managed worker and denies outsiders", async () => {
		const folder = await mkdtemp(join(tmpdir(), "work-look-e2e-"));
		const sessions = await startSessions(LOOK, folder);
		try {
			const session = await sessions.make([
				callAnswer(UPDATE_STEPS_TOOL, {
					steps: [
						{ title: "Inspect repo", status: "in_progress" },
						{ title: "Finish task", status: "pending" },
					],
				}),
				callAnswer(UPDATE_STEPS_TOOL, {
					steps: [
						{ title: "Inspect repo", status: "done" },
						{ title: "Finish task", status: "done" },
					],
				}),
				"All finished.",
			]);
			await sessions.send(session);
			const view = await sessions.answer(session, "All finished.");
			const stepResults = view.entries
				.filter((entry) => entry.kind === "pi.tool-result")
				.map((entry) => {
					const msg = entry.model?.[0] as { toolName?: string; details?: unknown } | undefined;
					return msg?.toolName === UPDATE_STEPS_TOOL ? parseUpdateStepsDetails(msg.details as never) : undefined;
				})
				.filter((d): d is UpdateStepsDetails => d !== undefined);
			assert.equal(stepResults.length, 2);
			assert.equal(stepResults[0]!.anchor, true);
			assert.equal(stepResults[1]!.anchor, false);
			assert.equal(stepResults[0]!.runKey, stepResults[1]!.runKey);

			const mainKey = await sessions.mainKey(session);
			const ownerRuns = await sessions.asOwner(async (ctx) => {
				const ref = withTicks(await ctx.get(LookSteps, { session, conversation: mainKey }), "read")!;
				return until(
					ref.runs,
					(list) => list.length === 1 && list[0]!.active === false,
					within("owner LookSteps snapshot", ctx),
				);
			});
			assert.equal(ownerRuns[0]!.runKey, stepResults[0]!.runKey);
			assert.deepEqual(
				ownerRuns[0]!.steps.map((s) => s.status),
				["done", "done"],
			);

			await assert.rejects(
				() =>
					sessions.asOutsider("Stranger", async (ctx) => {
						await ctx.get(LookSteps, { session, conversation: mainKey });
					}),
				/no access to this session/,
			);
		} finally {
			await sessions.close();
			await rm(folder, { recursive: true, force: true });
		}
	});
});
