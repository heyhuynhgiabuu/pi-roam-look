import { defineFacet, Translations } from "@earendil-works/pi-roam/v1";
import { Components, componentOf } from "@earendil-works/pi-roam/v1/web";
import { CodingScreenTitle, RailView } from "@earendil-works/pi-roam/v1/web/coding";
import { PaneTab } from "@earendil-works/pi-roam/v1/web/layout";
import { SessionComposer, toolCard, Transcript } from "@earendil-works/pi-roam/v1/web/transcript";
import { wrapBuiltIn } from "./built-in.ts";
import { UPDATE_STEPS_TOOL } from "./contract.ts";
import "./fonts.css";
import "./look.css";
import { messages } from "./messages.ts";
import { railWithHeadings } from "./rail.tsx";
import { ScreenTitle, tabWithSessionName } from "./session-tab.tsx";
import { UPDATE_STEPS_CARD } from "./steps-card.tsx";
import { composerWithUndoPrefill } from "./undo-composer.tsx";
import { transcriptWithUndo } from "./undo-overlay.tsx";

export default defineFacet((host, self) => {
	self.contribute(Translations, messages.translations);
	self.contribute(Components, [componentOf(CodingScreenTitle, ScreenTitle, { replaces: true })]);
	toolCard(self, UPDATE_STEPS_TOOL, UPDATE_STEPS_CARD);
	wrapBuiltIn(host, RailView, "rail", railWithHeadings);
	wrapBuiltIn(host, PaneTab, "session-tab", tabWithSessionName);
	wrapBuiltIn(host, Transcript, "undo-transcript", transcriptWithUndo);
	wrapBuiltIn(host, SessionComposer, "undo-composer", composerWithUndoPrefill);
});
