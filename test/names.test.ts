// A rule on a name that a new Pi Roam no longer has does nothing, without an error. So this says which names are gone.

import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { it } from "node:test";
import { fileURLToPath } from "node:url";

const LOOK = fileURLToPath(new URL("../", import.meta.url));
/** `scripts/test.sh` links the packages of the installed Pi Roam here. */
const PACKAGES = join(LOOK, "node_modules/@earendil-works");

const read = (folder: string, files: string) =>
	globSync(files, { cwd: folder })
		.map((file) => readFileSync(join(folder, file), "utf8"))
		.join("\n");
const names = (text: string, name: RegExp) => new Set([...text.matchAll(name)].map(([, found]) => found!));

const css = read(LOOK, "*.css").replace(/\/\*[\s\S]*?\*\//g, "");
const styles = [
	read(PACKAGES, "pi-roam/{src,plugins}/**/*.css"),
	read(PACKAGES, "{design-tokens,elanor-react}/dist/**/*.css"),
].join("\n");
const code = [
	read(PACKAGES, "pi-roam/{src,plugins}/**/*.{ts,tsx}"),
	read(PACKAGES, "elanor-react/dist/**/*.{js,css}"),
].join("\n");

it("uses only tokens that Pi Roam sets", () => {
	const known = names(styles, /(--[a-z][a-z0-9-]*)\s*:/g);
	const used = [...names(css, /(--[a-z][a-z0-9-]*)/g)].filter((name) => !name.startsWith("--look-"));
	assert.ok(used.length > 10);
	assert.deepEqual(
		used.filter((name) => !known.has(name)),
		[],
	);
});

it("selects only data-* names that Pi Roam draws", () => {
	const known = names(code, /\b(data-[a-z][a-z0-9-]*)/g);
	const used = [...names(css, /\[(data-[a-z][a-z0-9-]*)/g)];
	assert.ok(used.length > 20);
	assert.deepEqual(
		used.filter((name) => !known.has(name)),
		[],
	);
});

it("splits the section of the list by the names that Pi Roam still has for it", () => {
	assert.match(read(PACKAGES, "pi-roam/plugins/coding/web.tsx"), /part: codingPlugin\.id\("places"\)/);
	assert.match(read(PACKAGES, "pi-roam/plugins/coding/rail-menu.tsx"), /querySelector\("\[data-coding-places\]"\)/);
});
