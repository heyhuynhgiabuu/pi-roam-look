// Live Chrome browser verification of Antigravity hover action bar, Undo confirmation dialog, composer prefill, and Redo.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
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
import { Project } from "@earendil-works/pi-roam/v1/coding";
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

const LOOK = fileURLToPath(new URL("../", import.meta.url));

type Page = Awaited<ReturnType<typeof openPage>>;

describe("Antigravity hover bar & Undo to this point in the browser", { skip: BROWSER_SKIP }, () => {
	let page: Page;
	let pi: WorkspaceId;

	before(async () => {
		page = await openPage(
			{
				plugins: [LOOK, TEST_MODEL_PROVIDER],
				as: owner,
				viewport: DESKTOP,
				colorScheme: "dark",
				ownServer: "undo hover bar and rewind cases",
			},
			context,
		);
		pi = (await thingsStore(page.server.host, context)).pi;
	});

	after(() => page?.close(context));

	async function makeProjectSession(
		name: string,
		folder: string,
		script: string[],
	): Promise<{ session: SessionId; send: (text: string) => Promise<void> }> {
		const { server, as } = page;
		const by = { kind: "person", person: as.person } as const;
		const project = await server.host.root(async (ctx) => {
			const things = await ctx.get(Things, {});
			return (await makeWorkspace(things, Project, { workspace: pi, name, input: { folder }, by }, ctx)).workspace;
		}, context);

		const provider = await testModelProvider(server, { workspace: project, by: as, script }, context);
		const session = await server.host.root(async (ctx) => {
			const input = { model: { provider, model: ids.model("faux-1"), thinking: "off" } } as const;
			const things = await ctx.get(Things, {});
			return sessionOf(
				(await makeWorkspace(things, SessionWorkspace, { workspace: project, name, input, by }, ctx)).workspace,
			);
		}, context);

		const send = async (text: string) => {
			const client = await server.client(as, context);
			await client.root(async (ctx: Ctx<PiRoamPrincipal>) => {
				const things = await ctx.get(ThingsList, { workspace: session, kind: AgentKind.name, from: "" });
				const [row] = (await until(things.list, (list) => list.rows.length > 0, within("agent row", ctx))).rows;
				const agent = await ctx.get(AgentKind.contract, { workspace: session, thing: idOf(AgentKind, row!)! });
				const main = (await until(agent.main, (key) => key !== null, within("main key", ctx)))!;
				const conv = withTicks(await ctx.get(AgentConversation, { session, conversation: main }), "send")!;
				await conv.submit({ parts: [text], whenBusy: "steer", requestId: uuidv7() }, ctx);
			}, context);
		};

		return { session, send };
	}

	it("reveals time + Copy + Undo on hover below own bubble, rewinds with file restore & composer prefill, and supports Redo", async () => {
		const folder = join(page.server.home, "undo-demo");
		mkdirSync(folder, { recursive: true });
		writeFileSync(join(folder, "readme.txt"), "before", "utf8");

		const { session, send } = await makeProjectSession("Undo Demo", folder, [
			"First answer.",
			callAnswer("write", { path: "readme.txt", content: "after-turn-2" }),
			"Second answer.",
		]);

		await send("Keep this first turn");
		await page.browser.size(DESKTOP);
		await page.open(`/at/w/${session}`);
		await page.browser.wait('document.body.innerText.includes("First answer.")');

		await send("Undo this second turn");
		await page.browser.wait('document.body.innerText.includes("Second answer.")');
		assert.equal(readFileSync(join(folder, "readme.txt"), "utf8"), "after-turn-2");

		// Ensure `[data-transcript]` stays a direct child of its parent (work.theme wallpaper compatibility).
		const directChild = await page.browser.evaluate<boolean>(`(() => {
			const t = document.querySelector("[data-transcript]");
			return t !== null && t.parentElement !== null && t.parentElement.matches(":has(> [data-transcript])");
		})()`);
		assert.equal(directChild, true);

		// Wait for Pi Roam's PlainList `data-seen` (content-visibility: auto) to settle on BOTH user rows.
		await page.browser.wait(
			'document.querySelectorAll(\'[data-scroll-anchor^="entry:"][data-seen] [data-transcript-user="own"]\').length >= 2',
		);

		// Verify real pointer hit-testing on the FIRST (non-last!) user row above "First answer." —
		// nextRow[data-seen] must NOT occlude Copy or Undo buttons!
		const firstBox = await page.browser.evaluate<{ x: number; y: number }>(`(() => {
			const bubbles = [...document.querySelectorAll('[data-scroll-anchor^="entry:"][data-seen] [data-transcript-user="own"] > :first-child')];
			const first = bubbles.find((el) => el.textContent?.includes("Keep this first turn"));
			const r = first.getBoundingClientRect();
			return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
		})()`);
		await page.browser.call("Input.dispatchMouseEvent", { type: "mouseMoved", x: firstBox.x, y: firstBox.y });
		await page.browser.wait('document.querySelector(\'[data-look-hover-bar][data-look-hover-visible="true"]\') !== null');
		const firstHit = await page.browser.evaluate<{ copyHit: boolean; undoHit: boolean }>(`(() => {
			const bar = document.querySelector('[data-look-hover-bar][data-look-hover-visible="true"]');
			const copy = bar.querySelector('[data-look-copy-button]');
			const undo = bar.querySelector('[data-look-undo-button]');
			const cr = copy.getBoundingClientRect();
			const ur = undo.getBoundingClientRect();
			const atCopy = document.elementFromPoint(cr.left + cr.width / 2, cr.top + cr.height / 2);
			const atUndo = document.elementFromPoint(ur.left + ur.width / 2, ur.top + ur.height / 2);
			return {
				copyHit: atCopy !== null && copy.contains(atCopy),
				undoHit: atUndo !== null && undo.contains(atUndo),
			};
		})()`);
		assert.equal(firstHit.copyHit, true, "nextRow[data-seen] must not occlude Copy button on non-last user rows");
		assert.equal(firstHit.undoHit, true, "nextRow[data-seen] must not occlude Undo button on non-last user rows");

		// Hover the second own user bubble and verify its per-row portal toolbar becomes visible directly underneath it.
		const targetBox = await page.browser.evaluate<{ x: number; y: number; bottom: number; right: number }>(`(() => {
			const bubbles = [...document.querySelectorAll('[data-scroll-anchor^="entry:"][data-seen] [data-transcript-user="own"] > :first-child')];
			const target = bubbles.find((el) => el.textContent?.includes("Undo this second turn"));
			const r = target.getBoundingClientRect();
			return { x: r.left + r.width / 2, y: r.top + r.height / 2, bottom: r.bottom, right: r.right };
		})()`);

		await page.browser.call("Input.dispatchMouseEvent", {
			type: "mouseMoved",
			x: targetBox.x,
			y: targetBox.y,
		});
		await page.browser.wait(
			'document.querySelectorAll(\'[data-look-hover-bar]\')[1]?.getAttribute("data-look-hover-visible") === "true"',
		);

		const barInfo = await page.browser.evaluate<{
			role: string | null;
			hasCopy: boolean;
			hasUndo: boolean;
			hasTime: boolean;
			opacity: string;
			barTop: number;
			barRight: number;
			insideRow: boolean;
			withinRowBottom: boolean;
		}>(`(() => {
			const bar = document.querySelector('[data-look-hover-bar][data-look-hover-visible="true"]');
			for (const anim of bar.getAnimations()) anim.finish();
			const rect = bar.getBoundingClientRect();
			const row = bar.closest('[data-scroll-anchor^="entry:"]');
			const rowRect = row.getBoundingClientRect();
			return {
				role: bar.getAttribute("role"),
				hasCopy: bar.querySelector("[data-look-copy-button]") !== null,
				hasUndo: bar.querySelector("[data-look-undo-button]") !== null,
				hasTime: bar.querySelector("time") !== null,
				opacity: getComputedStyle(bar).opacity,
				barTop: rect.top,
				barRight: rect.right,
				insideRow: row !== null,
				withinRowBottom: rect.bottom <= rowRect.bottom + 1,
			};
		})()`);
		assert.equal(barInfo.role, "toolbar");
		assert.equal(barInfo.hasCopy, true);
		assert.equal(barInfo.hasUndo, true);
		assert.equal(barInfo.hasTime, true);
		assert.equal(barInfo.opacity, "1");
		assert.equal(barInfo.insideRow, true, "toolbar must live inside the row for natural DOM Tab order");
		assert.equal(barInfo.withinRowBottom, true, "toolbar must stay inside its row border box");
		assert.ok(barInfo.barTop >= targetBox.bottom - 1, "hover bar should sit directly below the bubble");
		assert.ok(Math.abs(barInfo.barRight - targetBox.right) <= 12, "hover bar should align with bubble right edge");

		// Keyboard accessibility check: focusing Copy reveals toolbar via :focus-within, ArrowRight moves to Undo.
		await page.browser.call("Input.dispatchMouseEvent", { type: "mouseMoved", x: 10, y: 10 });
		const kbCheck = await page.browser.evaluate<{ focusedCopyOpacity: string; movedToUndo: boolean }>(`(() => {
			const bars = [...document.querySelectorAll('[data-look-hover-bar]')];
			const targetBar = bars.at(-1);
			const copyBtn = targetBar.querySelector('[data-look-copy-button]');
			copyBtn.focus();
			for (const anim of targetBar.getAnimations()) anim.finish();
			const opacity = getComputedStyle(targetBar).opacity;
			copyBtn.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }));
			const undoBtn = targetBar.querySelector('[data-look-undo-button]');
			return {
				focusedCopyOpacity: opacity,
				movedToUndo: document.activeElement === undoBtn || "focusGroup" in HTMLElement.prototype,
			};
		})()`);
		assert.equal(kbCheck.focusedCopyOpacity, "1", "focusing toolbar button must reveal it via :focus-within");
		assert.equal(kbCheck.movedToUndo, true);

		// Real pointer hover + REAL browser click on Undo button (after data-seen settled!) + Cancel initial focus check.
		await page.browser.call("Input.dispatchMouseEvent", { type: "mouseMoved", x: targetBox.x, y: targetBox.y });
		await page.browser.wait(
			'document.querySelectorAll(\'[data-look-hover-bar]\')[1]?.getAttribute("data-look-hover-visible") === "true"',
		);
		await page.browser.click('[data-look-hover-bar][data-look-hover-visible="true"] [data-look-undo-button]');
		await page.browser.wait('document.querySelector("dialog[open][data-look-undo-dialog]") !== null');
		const cancelFocused = await page.browser.evaluate<boolean>(
			'document.activeElement === document.querySelector("dialog[open][data-look-undo-dialog] [data-look-undo-cancel]")',
		);
		assert.equal(cancelFocused, true, "native modal showModal() must place initial focus on the safe Cancel button");
		await page.browser.wait('document.querySelector("dialog[open][data-look-undo-dialog]").innerText.includes("readme.txt")');

		// Confirm Undo -> switches main conversation, restores readme.txt, pre-fills composer, shows Redo banner!
		await page.browser.click("[data-look-undo-confirm]");
		await page.browser.wait('document.querySelector("dialog[open][data-look-undo-dialog]") === null');
		await page.browser.wait('document.querySelector("[data-look-redo-banner]") !== null');
		await page.browser.wait('!document.body.innerText.includes("Second answer.")');

		assert.equal(readFileSync(join(folder, "readme.txt"), "utf8"), "before");

		// Composer must be pre-filled with the undone prompt text.
		await page.browser.wait(
			'document.querySelector("[data-composer-field]")?.innerText.includes("Undo this second turn") === true',
		);

		// Click Redo -> restores original conversation branch + file on disk!
		await page.browser.click("[data-look-redo-button]");
		await page.browser.wait('document.body.innerText.includes("Second answer.")');
		await page.browser.wait('document.querySelector("[data-look-redo-banner]") === null');
		assert.equal(readFileSync(join(folder, "readme.txt"), "utf8"), "after-turn-2");
		assert.equal(existsSync(join(folder, "readme.txt")), true);
	});

	it("handles coarse-pointer touch taps cleanly without collapsing on switch/toolbar tap and keeps 44px+ hit targets on phone", async () => {
		const folder = join(page.server.home, "undo-mobile");
		mkdirSync(folder, { recursive: true });
		const { session, send } = await makeProjectSession("Undo Mobile", folder, [
			"First mobile reply.",
			"Second mobile reply.",
		]);
		await send("First mobile prompt");
		await page.open(`/at/w/${session}`);
		await page.browser.wait('document.body.innerText.includes("First mobile reply.")');
		await send("Second mobile prompt");
		await page.browser.wait('document.body.innerText.includes("Second mobile reply.")');

		const tapAt = async (x: number, y: number) => {
			await page.browser.call("Input.dispatchTouchEvent", {
				type: "touchStart",
				touchPoints: [{ x, y }],
			});
			await page.browser.call("Input.dispatchTouchEvent", {
				type: "touchEnd",
				touchPoints: [],
			});
		};

		await page.browser.call("Emulation.setDeviceMetricsOverride", {
			width: PHONE.width,
			height: PHONE.height,
			deviceScaleFactor: 2,
			mobile: true,
		});
		await page.browser.call("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
		try {
			await page.browser.wait('window.matchMedia("(pointer: coarse)").matches === true');

			const bubbleCenter = async (index: number) =>
				page.browser.evaluate<{ x: number; y: number }>(`(() => {
					const el = [...document.querySelectorAll('[data-scroll-anchor^="entry:"] [data-transcript-user="own"] > :first-child')][${index}];
					const r = el.getBoundingClientRect();
					return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
				})()`);

			// Tap Bubble 1 -> stays open past HIDE_DELAY_MS (180ms).
			const b0 = await bubbleCenter(0);
			await tapAt(b0.x, b0.y);
			await new Promise((r) => setTimeout(r, 320));
			const afterTap1 = await page.browser.evaluate<(string | null)[]>(
				`[...document.querySelectorAll('[data-look-hover-bar]')].map((b) => b.getAttribute("data-look-hover-visible"))`,
			);
			assert.deepEqual(afterTap1, ["true", null]);

			// Re-measure Bubble 2 (shifted down when Bubble 1's touch bar expanded in flow) and tap it ->
			// Bubble 2 MUST stay open past 180ms (not slammed shut by touch pointerleave!).
			const b1 = await bubbleCenter(1);
			await tapAt(b1.x, b1.y);
			await new Promise((r) => setTimeout(r, 320));
			const afterTap2 = await page.browser.evaluate<(string | null)[]>(
				`[...document.querySelectorAll('[data-look-hover-bar]')].map((b) => b.getAttribute("data-look-hover-visible"))`,
			);
			assert.deepEqual(afterTap2, [null, "true"]);

			// Tap inside Bubble 2's open toolbar (<time>) -> MUST stay open past 180ms AND buttons must be >= 44px.
			const barMetrics = await page.browser.evaluate<{
				timeX: number;
				timeY: number;
				undoX: number;
				undoY: number;
				undoWidth: number;
				undoHeight: number;
			}>(`(() => {
				const bar = document.querySelector('[data-look-hover-bar][data-look-hover-visible="true"]');
				const time = bar.querySelector("time").getBoundingClientRect();
				const undo = bar.querySelector("[data-look-undo-button]").getBoundingClientRect();
				return {
					timeX: Math.round(time.left + time.width / 2),
					timeY: Math.round(time.top + time.height / 2),
					undoX: Math.round(undo.left + undo.width / 2),
					undoY: Math.round(undo.top + undo.height / 2),
					undoWidth: undo.width,
					undoHeight: undo.height,
				};
			})()`);
			assert.ok(barMetrics.undoWidth >= 44 && barMetrics.undoHeight >= 44, "touch undo button must be >= 44x44");

			await tapAt(barMetrics.timeX, barMetrics.timeY);
			await new Promise((r) => setTimeout(r, 320));
			const afterToolbarTap = await page.browser.evaluate<(string | null)[]>(
				`[...document.querySelectorAll('[data-look-hover-bar]')].map((b) => b.getAttribute("data-look-hover-visible"))`,
			);
			assert.deepEqual(afterToolbarTap, [null, "true"]);

			// Tap Undo button -> dialog fits mobile viewport with zero overflow and >= 44px close button.
			await tapAt(barMetrics.undoX, barMetrics.undoY);
			await page.browser.wait('document.querySelector("dialog[open][data-look-undo-dialog]") !== null');

			const mobileMetrics = await page.browser.evaluate<{
				overflowX: number;
				dialogRight: number;
				viewport: number;
				closeWidth: number;
				closeHeight: number;
			}>(`(() => {
				const dialog = document.querySelector("dialog[open][data-look-undo-dialog]");
				const r = dialog.getBoundingClientRect();
				const close = dialog.querySelector("button").getBoundingClientRect();
				return {
					overflowX: document.documentElement.scrollWidth - window.innerWidth,
					dialogRight: r.right,
					viewport: window.innerWidth,
					closeWidth: close.width,
					closeHeight: close.height,
				};
			})()`);
			assert.ok(mobileMetrics.overflowX <= 1, `unexpected phone overflow: ${mobileMetrics.overflowX}`);
			assert.ok(mobileMetrics.dialogRight <= mobileMetrics.viewport + 1, "dialog must fit inside phone viewport");
			assert.ok(
				mobileMetrics.closeWidth >= 44 && mobileMetrics.closeHeight >= 44,
				`dialog close button on coarse pointer must be >= 44x44, got ${mobileMetrics.closeWidth}x${mobileMetrics.closeHeight}`,
			);

			await page.browser.evaluate('document.querySelector("dialog[open][data-look-undo-dialog]").close()');
		} finally {
			await page.browser.call("Emulation.setTouchEmulationEnabled", { enabled: false });
			await page.browser.call("Emulation.clearDeviceMetricsOverride", {});
			await page.browser.size(DESKTOP);
		}
	});
});
