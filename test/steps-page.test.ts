// Live browser verification of the inline Antigravity checklist card inside a real Pi Roam transcript.
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
	BACKGROUND_CONTEXT as context,
	type Ctx,
	idOf,
	type PiRoamPrincipal,
	type SessionId,
	sessionOf,
	ThingsList,
	until,
	uuidv7,
	type WorkspaceId,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import { makeWorkspace, Things } from "@earendil-works/pi-roam/v1/server";
import { AgentConversation, AgentKind, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import {
	BROWSER_SKIP,
	callAnswer,
	DESKTOP,
	ids,
	openPage,
	owner,
	PHONE,
	TEST_MODEL_PROVIDER,
	testModelProvider,
	thingsStore,
	within,
} from "@earendil-works/pi-roam/v1/testing";
import { UPDATE_STEPS_TOOL } from "../contract.ts";

const LOOK = fileURLToPath(new URL("../", import.meta.url));

type Page = Awaited<ReturnType<typeof openPage>>;

describe("inline steps card in the transcript", { skip: BROWSER_SKIP }, () => {
	let page: Page;
	let pi: WorkspaceId;

	before(async () => {
		page = await openPage(
			{
				plugins: [LOOK, TEST_MODEL_PROVIDER],
				as: owner,
				viewport: DESKTOP,
				colorScheme: "dark",
				ownServer: "inline steps card rendering cases",
			},
			context,
		);
		pi = (await thingsStore(page.server.host, context)).pi;
	});

	after(() => page?.close(context));

	async function makeAndRun(name: string, script: string[]): Promise<SessionId> {
		const { server, as } = page;
		const by = { kind: "person", person: as.person } as const;
		const provider = await testModelProvider(server, { workspace: pi, by: as, script }, context);
		const session = await server.host.root(async (ctx) => {
			const input = { model: { provider, model: ids.model("faux-1"), thinking: "off" } } as const;
			const things = await ctx.get(Things, {});
			return sessionOf(
				(await makeWorkspace(things, SessionWorkspace, { workspace: pi, name, input, by }, ctx)).workspace,
			);
		}, context);

		const client = await server.client(as, context);
		await client.root(async (ctx: Ctx<PiRoamPrincipal>) => {
			const things = await ctx.get(ThingsList, { workspace: session, kind: AgentKind.name, from: "" });
			const [row] = (await until(things.list, (list) => list.rows.length > 0, within("agent row", ctx))).rows;
			const agent = await ctx.get(AgentKind.contract, { workspace: session, thing: idOf(AgentKind, row!)! });
			const main = (await until(agent.main, (key) => key !== null, within("main key", ctx)))!;
			const conv = withTicks(await ctx.get(AgentConversation, { session, conversation: main }), "send")!;
			await conv.submit({ parts: ["Run steps."], whenBusy: "steer", requestId: uuidv7() }, ctx);
		}, context);
		return session;
	}

	it("renders exactly one inline card per turn, collapses when all done, and toggles open on click", async () => {
		const session = await makeAndRun("Completed steps", [
			callAnswer(UPDATE_STEPS_TOOL, {
				steps: [
					{ title: "Inspect files", status: "in_progress" },
					{ title: "Run checks", status: "pending" },
				],
			}),
			callAnswer(UPDATE_STEPS_TOOL, {
				steps: [
					{ title: "Inspect files", status: "done" },
					{ title: "Run checks", status: "done" },
				],
			}),
			"All steps completed.",
		]);

		await page.browser.size(DESKTOP);
		await page.open(`/at/w/${session}`);
		await page.browser.wait('document.body.innerText.includes("All steps completed.")');
		await page.browser.wait('document.querySelector(\'[data-look-steps=""] button[aria-expanded="false"]\') !== null');

		const summary = await page.browser.evaluate<{
			cards: number;
			pillText: string;
			itemsBefore: number;
			insideResults: boolean;
		}>(`(() => {
			const cards = document.querySelectorAll('[data-look-steps=""]');
			const btn = cards[0]?.querySelector('button');
			return {
				cards: cards.length,
				pillText: btn?.textContent?.trim() ?? '',
				itemsBefore: cards[0]?.querySelectorAll('li').length ?? 0,
				insideResults: cards[0]?.closest('[data-transcript-results]') !== null,
			};
		})()`);

		assert.equal(summary.cards, 1, "multiple update_steps calls must render exactly one inline card");
		assert.equal(summary.insideResults, true, "checklist card must render inline inside the conversation transcript");
		assert.match(summary.pillText, /2\/2 steps/);
		assert.equal(summary.itemsBefore, 0, "completed checklist defaults collapsed to its summary pill");

		await page.browser.click('[data-look-steps=""] button');
		await page.browser.wait('document.querySelector(\'[data-look-steps=""] button[aria-expanded="true"]\') !== null');

		const expanded = await page.browser.evaluate<{ items: number; width: number }>(`(() => {
			const card = document.querySelector('[data-look-steps=""]');
			const box = card?.getBoundingClientRect();
			return {
				items: card?.querySelectorAll('li').length ?? 0,
				width: box?.width ?? 0,
			};
		})()`);
		assert.equal(expanded.items, 2);
		assert.ok(expanded.width > 120 && expanded.width <= 520, `unexpected desktop card width: ${expanded.width}`);
	});

	it("keeps incomplete/failed checklists expanded with skipped/failed summary and fits narrow mobile viewport", async () => {
		const session = await makeAndRun("Mixed steps", [
			callAnswer(UPDATE_STEPS_TOOL, {
				steps: [
					{ title: "Inspect files", status: "done" },
					{ title: "Apply patch", status: "in_progress" },
					{ title: "Run build", status: "failed" },
					{ title: "Optional cleanup", status: "skipped" },
				],
			}),
			"Stopped midway.",
		]);

		await page.browser.size(PHONE);
		try {
			await page.open(`/at/w/${session}`);
			await page.browser.wait('document.body.innerText.includes("Stopped midway.")');
			await page.browser.wait('document.querySelector(\'[data-look-steps=""] button[aria-expanded="true"]\') !== null');

			const info = await page.browser.evaluate<{
				pillText: string;
				statuses: string[];
				overflowX: number;
				cardRight: number;
				viewportWidth: number;
			}>(`(() => {
				const root = document.querySelector('[data-look-steps=""]');
				const btn = root?.querySelector('button');
				const items = [...(root?.querySelectorAll('li[data-step-status]') ?? [])];
				const box = root?.getBoundingClientRect();
				return {
					pillText: btn?.textContent?.trim() ?? '',
					statuses: items.map((el) => el.getAttribute('data-step-status') ?? ''),
					overflowX: document.documentElement.scrollWidth - window.innerWidth,
					cardRight: box?.right ?? 0,
					viewportWidth: window.innerWidth,
				};
			})()`);

			assert.match(info.pillText, /1\/3 steps/);
			assert.match(info.pillText, /1 skipped/);
			assert.match(info.pillText, /1 failed/);
			assert.deepEqual(info.statuses, ["done", "in_progress", "failed", "skipped"]);
			assert.ok(info.overflowX <= 1, `unexpected horizontal overflow on phone: ${info.overflowX}`);
			assert.ok(info.cardRight <= info.viewportWidth + 1, "card must not clip past narrow viewport");
		} finally {
			await page.browser.size(DESKTOP);
		}
	});
});
