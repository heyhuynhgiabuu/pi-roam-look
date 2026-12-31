// The list with its projects and its sessions under a heading each, projects first. Pi Roam draws both as one tree
// (its "places" section); here that same section is drawn twice, each time over a model that leaves the other half out.

import type { WorkspaceId } from "@earendil-works/pi-roam/v1";
import { useMessages } from "@earendil-works/pi-roam/v1/web";
import type { CodingRailSection, LevelThings, RailModel } from "@earendil-works/pi-roam/v1/web/coding";
import { type ComponentType, createContext, useContext, useId, useMemo } from "react";
import { messages } from "./messages.ts";
import styles from "./rail.module.css";

type RailProps = { readonly model: RailModel };
type SectionProps = { readonly root: WorkspaceId; readonly model: RailModel };

const PLACES = "pi.coding.places";

/** The built-in places section. A context, so that `SplitPlaces` stays one component and never remounts its rows. */
const BuiltInPlaces = createContext<CodingRailSection["component"] | undefined>(undefined);

export function railWithHeadings(BuiltIn: ComponentType<RailProps>): ComponentType<RailProps> {
	return function Rail({ model }) {
		const places = model.sections.find((section) => section.part === PLACES);
		const split = useMemo(() => withSplitPlaces(model), [model]);
		return (
			<BuiltInPlaces value={places?.component}>
				<BuiltIn model={split} />
			</BuiltInPlaces>
		);
	};
}

function withSplitPlaces(model: RailModel): RailModel {
	const sections = model.sections.map((section) =>
		section.part === PLACES ? { ...section, component: SplitPlaces } : section,
	);
	return { ...model, sections };
}

function SplitPlaces({ root, model }: SectionProps) {
	const { t } = useMessages(messages);
	const projects = useMemo(() => onlyRootProjects(model), [model]);
	const sessions = useMemo(() => withoutRootProjects(model), [model]);
	return (
		// Pi Roam moves the focus of a row that went away into the first `data-coding-places`: this one holds both halves.
		<div className={styles.places} data-coding-places={root}>
			<Half model={projects} root={root} title={t("projects")} />
			<Half model={sessions} root={root} title={t("sessions")} />
		</div>
	);
}

function Half({ root, model, title }: SectionProps & { readonly title: string }) {
	const Places = useContext(BuiltInPlaces);
	const heading = useId();
	if (Places === undefined) return null;
	return (
		<section aria-labelledby={heading} className={styles.half}>
			<h3 className={styles.heading} id={heading}>
				{title}
			</h3>
			<Places model={model} root={root} />
		</section>
	);
}

const NO_THINGS: LevelThings = { kind: "ready", content: [], here: [], above: [], aboveCount: 0, hidden: [] };

/** The root's projects with all they hold. */
function onlyRootProjects(model: RailModel): RailModel {
	return {
		...model,
		things: (workspace, ...rest) => (workspace === model.root ? NO_THINGS : model.things(workspace, ...rest)),
		level: (held) => {
			const level = model.level(held);
			return level.workspace === model.root ? { ...level, sessions: [] } : level;
		},
	};
}

/** The root's own sessions with its things around them, as Pi Roam orders them: documents and boards first, the rest last. */
function withoutRootProjects(model: RailModel): RailModel {
	return {
		...model,
		level: (held) => {
			const level = model.level(held);
			return level.workspace === model.root ? { ...level, places: [] } : level;
		},
	};
}
