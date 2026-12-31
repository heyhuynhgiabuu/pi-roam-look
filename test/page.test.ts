// The look on the whole page: how the list, the panes and the message box are laid out together needs the app itself.

import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
	BACKGROUND_CONTEXT as context,
	type Ctx,
	type PiRoamPrincipal,
	type SessionId,
	sessionOf,
	type WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import { Project } from "@earendil-works/pi-roam/v1/coding";
import { makeWorkspace, Things } from "@earendil-works/pi-roam/v1/server";
import { SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import {
	BROWSER_SKIP,
	DESKTOP,
	ids,
	openPage,
	owner,
	TEST_MODEL_PROVIDER,
	testModelProvider,
	thingsStore,
} from "@earendil-works/pi-roam/v1/testing";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const NARROW = 780;
/** The message box is a little over the 28rem from which it holds the row. */
const JUST_INSIDE = 806;
const WIDE = 1300;

type Page = Awaited<ReturnType<typeof openPage>>;
type Box = { readonly left: number; readonly right: number; readonly top: number; readonly bottom: number };

describe("the look", { skip: BROWSER_SKIP }, () => {
	let page: Page;
	let pi: WorkspaceId;
	let project: WorkspaceId;
	let inProject: SessionId;
	let atRoot: SessionId;
	let pinned: SessionId;

	before(async () => {
		page = await openPage(
			{
				plugins: [ROOT, TEST_MODEL_PROVIDER],
				as: owner,
				viewport: DESKTOP,
				colorScheme: "dark",
				ownServer: "all cases read one world",
			},
			context,
		);
		const { server, as } = page;
		const store = await thingsStore(server.host, context);
		pi = store.pi;
		const provider = await testModelProvider(server, { workspace: pi, by: as, script: ["Hello."] }, context);
		const by = { kind: "person", person: as.person } as const;
		const root = <T>(fn: (ctx: Ctx<PiRoamPrincipal>) => Promise<T>) => server.host.root(fn, context);
		const session = (workspace: WorkspaceId, name: string) =>
			root(async (ctx) => {
				const input = { model: { provider, model: ids.model("faux-1"), thinking: "off" } } as const;
				const things = await ctx.get(Things, {});
				return sessionOf(
					(await makeWorkspace(things, SessionWorkspace, { workspace, name, input, by }, ctx)).workspace,
				);
			});
		const folder = join(server.home, "shop");
		mkdirSync(folder);
		project = await root(async (ctx) => {
			const things = await ctx.get(Things, {});
			return (await makeWorkspace(things, Project, { workspace: pi, name: "shop", input: { folder }, by }, ctx))
				.workspace;
		});
		inProject = await session(project, "In the project");
		atRoot = await session(pi, "At the root");
		pinned = await session(pi, "Pinned one");
		await store.setMark(
			{ person: as.person, workspace: pinned, row: pinned, mark: "pi.coding.pinned", value: true },
			context,
		);
	});
	after(() => page?.close(context));

	const count = (selector: string) =>
		page.browser.evaluate<number>(`document.querySelectorAll(${JSON.stringify(selector)}).length`);
	const width = (pixels: number) => page.browser.size({ ...DESKTOP, width: pixels });
	const openSession = async (session: SessionId) => {
		await page.open(`/at/w/${session}`);
		await page.browser.wait('document.querySelector("[data-composer-footer] [data-providers-name]") !== null');
		await page.browser.wait(`document.querySelector('[data-coding-row="${session}"]') !== null`);
	};

	it("lists projects before sessions, and each row once", async () => {
		await width(WIDE);
		await openSession(inProject);
		const groups = await page.browser.evaluate<unknown>(`[...document.querySelectorAll(
			"[data-coding-rail] [data-coding-places] > section")].map((section) => [
				section.querySelector("h3").textContent,
				...[...section.querySelectorAll("[data-coding-row]")].map((row) => row.dataset.codingRow),
			])`);
		assert.deepEqual(groups, [
			["Projects", project, inProject],
			["Sessions", atRoot],
		]);
		assert.equal(await count(`[data-coding-pinned] [data-coding-row="${pinned}"]`), 1);
	});

	it("keeps the first data-coding-places around every row, where Pi Roam looks for the row to focus", async () => {
		const rows = await page.browser.evaluate<number>(
			`document.querySelector("[data-coding-places]").querySelectorAll("[data-coding-row]").length`,
		);
		assert.equal(rows, 3);
	});

	it("gives the chat's tab the session's name, once in the head of the window", async () => {
		await page.browser.wait(`document.querySelector("[data-pane-title]").textContent === "In the project"`);
		await page.browser.click("[data-coding-rail-collapse]");
		await page.browser.wait('document.querySelector("[data-coding-sidebar][data-collapsed]") !== null');
		// The bar's title slot stands empty while no title is mounted; the tab beside it is already drawn.
		await page.browser.wait('document.querySelector("[data-pane-title]") !== null');
		assert.equal(await count("[data-title-bar] h1"), 0);
		await page.browser.click("[data-coding-rail-collapse]");
		await page.browser.wait('document.querySelector("[data-coding-sidebar]:not([data-collapsed])") !== null');
	});

	const boxes = async (selector: string) =>
		page.browser.evaluate<Box[]>(`[...document.querySelectorAll(${JSON.stringify(selector)})]
			.map((it) => it.getBoundingClientRect()).filter((box) => box.width > 0)
			.map(({ left, right, top, bottom }) => ({ left, right, top, bottom }))`);
	const apart = (all: readonly Box[]) =>
		[...all].sort((a, b) => a.left - b.left).every((box, at, row) => at === 0 || row[at - 1]!.right <= box.left);
	const CONTROLS = "[data-composer-attach], [data-composer-footer] button, [data-composer-send]";

	it("puts the model and the figures into the message box, clear of its own buttons", async () => {
		await width(WIDE);
		await openSession(inProject);
		const [field] = await boxes("[data-composer-field]");
		const controls = await boxes(CONTROLS);
		assert.ok(controls.length >= 5);
		assert.ok(
			controls.every((box) => box.top >= field!.top && box.bottom <= field!.bottom),
			"inside the box",
		);
		assert.ok(apart(controls), "none over another");
	});

	it("keeps the box's fill while the pointer goes from the text to the model", async () => {
		await width(WIDE);
		await openSession(inProject);
		const fillAt = async (selector: string) => {
			const { x, y, width, height } = await page.browser.box(selector);
			const at = { x: x + width / 2, y: y + height / 2 };
			await page.browser.call("Input.dispatchMouseEvent", { type: "mouseMoved", ...at });
			await page.browser.wait(`document.querySelector(${JSON.stringify(selector)}).matches(":hover")`);
			return page.browser.evaluate<string>(`(() => {
				const field = document.querySelector("[data-composer-field]");
				for (const running of field.getAnimations()) running.finish();
				return getComputedStyle(field).backgroundColor;
			})()`);
		};
		assert.equal(await fillAt("[data-message]"), await fillAt("[data-providers-model-trigger]"));
	});

	it("cuts a long model name where the pane is just wide enough, and keeps the buttons apart", async () => {
		await width(JUST_INSIDE);
		await openSession(inProject);
		await page.browser.evaluate(
			`document.querySelector("[data-providers-name]").textContent = "A model with a very long name, preview 2026"`,
		);
		const [field] = await boxes("[data-composer-field]");
		const controls = await boxes(CONTROLS);
		assert.ok(
			controls.every((box) => box.bottom <= field!.bottom),
			"inside the box",
		);
		assert.ok(apart(controls), "none over another");
	});

	it("opens the list of models from inside the box, and writes where the row covers it", async () => {
		await page.browser.click("[data-providers-model-trigger]");
		await page.browser.wait('document.querySelector("[role=listbox]") !== null');
		await page.browser.evaluate("document.activeElement.blur()");
		await openSession(inProject);
		const under = await page.browser.evaluate<boolean>(`(() => {
			const send = document.querySelector("[data-composer-send]").getBoundingClientRect();
			const last = [...document.querySelectorAll("[data-composer-footer] button")].at(-1).getBoundingClientRect();
			const hit = document.elementFromPoint((last.right + send.left) / 2, send.top + send.height / 2);
			return hit.closest("[data-composer-field]") !== null;
		})()`);
		assert.equal(under, true);
	});

	it("gives the row below the box back to an error, which needs a line of its own", async () => {
		await width(WIDE);
		await openSession(inProject);
		await page.browser.evaluate(`document.querySelector("[data-sessions-location]").insertAdjacentHTML(
			"afterend", "<p data-error-line>The folder is not there any more.</p>")`);
		const [field] = await boxes("[data-composer-field]");
		const [error] = await boxes("[data-composer-footer] [data-error-line]");
		assert.ok(error!.top >= field!.bottom);
	});

	it("leaves the list the colours that a theme gives it", async () => {
		const color = await page.browser.evaluate<string>(`(() => {
			const theme = new CSSStyleSheet();
			theme.replaceSync(":root [data-coding-sidebar] { --semantic-color-background-canvas: rgb(1, 2, 3) }");
			document.adoptedStyleSheets.push(theme);
			const shown = getComputedStyle(document.querySelector("[data-coding-sidebar]")).backgroundColor;
			document.adoptedStyleSheets.pop();
			return shown;
		})()`);
		assert.equal(color, "rgb(1, 2, 3)");
	});

	it("lists the root's things after its sessions, not with the projects", async () => {
		await page.browser.click('[data-coding-things-switch="content"]');
		await page.browser.wait(`document.querySelector("[data-coding-things-label]") !== null`);
		const heading = await page.browser.evaluate<string[]>(`[...document.querySelectorAll("[data-coding-things-label]")]
			.map((label) => label.closest("[data-coding-places] > section").querySelector("h3").textContent)`);
		assert.deepEqual(heading, ["Sessions"]);
		await page.browser.click('[data-coding-things-switch="all"]');
	});

	it("keeps Pi Roam's own row below the box in a narrow pane", async () => {
		await width(NARROW);
		await openSession(inProject);
		const [field] = await boxes("[data-composer-field]");
		const [footer] = await boxes("[data-composer-footer]");
		assert.ok(footer!.top >= field!.bottom);
	});

	it("draws the share of the context as the ring's angle", async () => {
		const [angle, share] = await page.browser.evaluate<[number, number]>(`(() => {
			const meter = document.querySelector('[data-figure="context"] [role="meter"]');
			const fill = meter.firstElementChild.firstElementChild;
			fill.style.transition = "none";
			fill.style.width = "25%";
			const drawn = getComputedStyle(fill, "::before").backgroundImage;
			return [Number.parseFloat(/([\\d.]+)deg/.exec(drawn)[1]), 25];
		})()`);
		assert.ok(Math.abs(angle - share * 3.6) < 2, `${angle} degrees`);
	});

	it("has Vietnamese letters in its own font", async () => {
		const loaded = await page.browser.evaluate<number>(`document.fonts.load('16px "Google Sans"', "ậ")
			.then((faces) => faces.length)`);
		assert.equal(loaded, 1);
	});
});
