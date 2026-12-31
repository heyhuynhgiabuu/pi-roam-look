// The chat's tab has the name of its session instead of "Chat", so the head of the window says what is open. The title
// that Pi Roam puts into the bar beside a small list would say it a second time, so on a desktop it goes.
// After `look/head.tsx` in https://github.com/svensvx/pi-roam-modern-design (MIT, see NOTICE.md).

import { SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { useNarrowViewport, useWorkspace } from "@earendil-works/pi-roam/v1/web";
import { type CodingScreenTitleProps, useSessionTabs } from "@earendil-works/pi-roam/v1/web/coding";
import { useRoute } from "@earendil-works/pi-roam/v1/web/kit";
import type { PaneTabProps } from "@earendil-works/pi-roam/v1/web/layout";
import type { ComponentType } from "react";

const INFO = ["info"] as const;

/** The name of the session at the page's address, if it shows one. */
function useSessionName(): string | undefined {
	const route = useRoute();
	const target = route.kind === "target" || route.kind === "at" ? route.target : undefined;
	const hold = useWorkspace(target?.kind === "workspace" ? target.workspace : undefined, INFO);
	const info = hold.kind === "ready" ? hold.held.data.info : undefined;
	return info?.kind === SessionWorkspace.name ? info.name : undefined;
}

export function tabWithSessionName(BuiltIn: ComponentType<PaneTabProps>): ComponentType<PaneTabProps> {
	function ChatTab(props: PaneTabProps) {
		const name = useSessionName();
		return <BuiltIn {...props} tab={{ ...props.tab, title: name ?? props.tab.title }} />;
	}
	return function Tab(props) {
		const views = useSessionTabs()?.views;
		const isChat = views?.some(({ pane, kind }) => pane === props.tab.pane && kind === "transcript");
		return isChat ? <ChatTab {...props} /> : <BuiltIn {...props} />;
	};
}

export function ScreenTitle({ shows, BuiltIn }: CodingScreenTitleProps) {
	const phone = useNarrowViewport();
	return shows.kind === "session" && !phone ? null : <BuiltIn shows={shows} />;
}
