// Puts a component of the look around a built-in one whose token hands its replacement no `BuiltIn`. The built-in is
// read from `Components` once the page has it; if a new Pi Roam drops the token, nothing is replaced.
// The idea is that of `look/built-in.ts` in https://github.com/svensvx/pi-roam-modern-design (MIT, see NOTICE.md).

import type { FacetHost, PiRoamPrincipal } from "@earendil-works/pi-roam/v1";
import { contribute, until } from "@earendil-works/pi-roam/v1";
import { Components, componentOf } from "@earendil-works/pi-roam/v1/web";
import type { ComponentEntry, ComponentToken } from "@earendil-works/pi-roam/v1/web/kit";
import type { ComponentType } from "react";
import { lookPlugin } from "./plugin.ts";

export function wrapBuiltIn<Props>(
	host: FacetHost<PiRoamPrincipal>,
	token: ComponentToken<Props>,
	name: string,
	make: (BuiltIn: ComponentType<Props>) => ComponentType<Props>,
): void {
	contribute(host, lookPlugin.id(name), (self) => {
		const components = self.registry(Components);
		const replacement = self.writable<readonly ComponentEntry[]>([]);
		self.contribute(Components, replacement);
		self.onLive(async (ctx) => {
			const all = await until(components, (known) => known.has(token.name), ctx);
			const found = all.get(token.name);
			if (found === undefined) return;
			// Registered for this token, so with its props.
			const BuiltIn = found.value.component as unknown as ComponentType<Props>;
			replacement.set([componentOf(token, make(BuiltIn), { replaces: true })]);
		});
	});
}
