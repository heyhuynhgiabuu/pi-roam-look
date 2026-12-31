import { defineFacet, Translations } from "@earendil-works/pi-roam/v1";
import { Components, componentOf } from "@earendil-works/pi-roam/v1/web";
import { CodingScreenTitle, RailView } from "@earendil-works/pi-roam/v1/web/coding";
import { PaneTab } from "@earendil-works/pi-roam/v1/web/layout";
import { wrapBuiltIn } from "./built-in.ts";
import "./fonts.css";
import "./look.css";
import { messages } from "./messages.ts";
import { railWithHeadings } from "./rail.tsx";
import { ScreenTitle, tabWithSessionName } from "./session-tab.tsx";

export default defineFacet((host, self) => {
	self.contribute(Translations, messages.translations);
	self.contribute(Components, [componentOf(CodingScreenTitle, ScreenTitle, { replaces: true })]);
	wrapBuiltIn(host, RailView, "rail", railWithHeadings);
	wrapBuiltIn(host, PaneTab, "session-tab", tabWithSessionName);
});
