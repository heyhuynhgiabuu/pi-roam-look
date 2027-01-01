// Real sessions on a test server, with a scripted model, for Look's worker & Chord admission tests.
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
	withTicks,
} from "@earendil-works/pi-roam/v1";
import { Project } from "@earendil-works/pi-roam/v1/coding";
import type { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import { makeWorkspace, Things } from "@earendil-works/pi-roam/v1/server";
import { AgentConversation, AgentKind, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import {
	ids,
	owner as machineOwner,
	person as makePerson,
	TEST_MODEL_PROVIDER,
	testModelProvider,
	testServer,
	thingsStore,
	within,
} from "@earendil-works/pi-roam/v1/testing";
import type { ConversationView } from "@earendil-works/pi-roam/v1/web";

export type Sessions = Awaited<ReturnType<typeof startSessions>>;

/** A server with `plugin`, and a project on `folder` whose sessions a person writes to. */
export async function startSessions(plugin: string, folder: string) {
	const server = await testServer({ plugins: [plugin, TEST_MODEL_PROVIDER] }, context);
	const owner = await machineOwner(server, context);
	const by = { kind: "person", person: owner.person } as const;
	const asOwner = async <T>(work: (ctx: Ctx<PiRoamPrincipal>) => Promise<T>): Promise<T> =>
		(await server.client(owner, context)).root(work, context);

	const home = await server.host.root(async (ctx) => {
		const things = await ctx.get(Things, {});
		const pi = await things.pi({}, ctx);
		const input = { folder: ids.folder(folder) };
		return (await makeWorkspace(things, Project, { workspace: pi, name: "Home", input, by }, ctx)).workspace;
	}, context);

	return {
		asOwner,
		asOutsider: async <T>(name: string, work: (ctx: Ctx<PiRoamPrincipal>) => Promise<T>): Promise<T> => {
			const outsider = await makePerson(server, { name }, context);
			return (await server.client(outsider, context)).root(work, context);
		},
		asRole: async <T>(
			name: string,
			session: SessionId,
			role: "viewer" | "participant" | "editor",
			work: (ctx: Ctx<PiRoamPrincipal>) => Promise<T>,
		): Promise<T> => {
			const guest = await makePerson(server, { name }, context);
			const store = await thingsStore(server.host, context);
			await store.setRole(
				{
					workspace: session,
					party: { kind: "person", person: guest.person },
					role,
					source: { kind: "manual" },
					by,
				},
				context,
			);
			return (await server.client(guest, context)).root(work, context);
		},
		setMain: (session: SessionId, conversation: ConversationKey) =>
			asOwner(async (ctx) => {
				const agent = withTicks(await agentOf(session, ctx), "configure")!;
				await agent.setMain({ conversation }, ctx);
			}),
		mainKey: (session: SessionId): Promise<ConversationKey> =>
			asOwner(async (ctx) => {
				const agent = await agentOf(session, ctx);
				return (await until(agent.main, (key) => key !== null, within("the main conversation", ctx)))!;
			}),
		subagentKeys: (session: SessionId): Promise<ConversationKey[]> =>
			asOwner(async (ctx) => {
				const agent = await agentOf(session, ctx);
				const main = (await until(agent.main, (key) => key !== null, within("the main conversation", ctx)))!;
				const rows = await until(
					agent.conversations,
					(list) => list.rows.some((item) => item.conversation !== main),
					within("a subagent conversation", ctx),
				);
				return rows.rows.filter((item) => item.conversation !== main).map((item) => item.conversation);
			}),
		conversationView: (session: SessionId, conversation: ConversationKey) =>
			asOwner(async (ctx) => {
				const ref = withTicks(await ctx.get(AgentConversation, { session, conversation }), "read")!;
				return (await until(
					ref.view,
					(view) => view !== null,
					within("conversation view", ctx),
				)) as unknown as ConversationView;
			}),
		make: async (script: string[]): Promise<SessionId> => {
			const provider = await testModelProvider(server, { workspace: home, by: owner, script }, context);
			const model = { provider, model: ids.model("faux-1"), thinking: "off" } as const;
			return server.host.root(async (ctx) => {
				const things = await ctx.get(Things, {});
				const session = { workspace: home, name: "Errands", input: { model }, by };
				return sessionOf((await makeWorkspace(things, SessionWorkspace, session, ctx)).workspace);
			}, context);
		},
		send: (session: SessionId, text = "Go.", to?: "agent" | "people") =>
			asOwner(async (ctx) => {
				const conversation = withTicks(await mainOf(session, ctx), "send")!;
				await conversation.submit(
					{
						parts: [text],
						whenBusy: "steer",
						...(to === undefined ? {} : { to }),
						requestId: uuidv7(),
					},
					ctx,
				);
			}),
		answer: (session: SessionId, text: string) =>
			asOwner(async (ctx) => {
				const conversation = withTicks(await mainOf(session, ctx), "read")!;
				const says = (view: unknown) => hasAnswer(view as ConversationView | null, text);
				return (await until(
					conversation.view,
					says,
					within(`the answer "${text}"`, ctx),
				)) as unknown as ConversationView;
			}),
		close: () => server.close(context),
	};
}

async function agentOf(session: SessionId, ctx: Ctx<PiRoamPrincipal>) {
	const things = await ctx.get(ThingsList, { workspace: session, kind: AgentKind.name, from: "" });
	const [row] = (await until(things.list, (list) => list.rows.length > 0, within("the agent's row", ctx))).rows;
	return ctx.get(AgentKind.contract, { workspace: session, thing: idOf(AgentKind, row!)! });
}

async function mainOf(session: SessionId, ctx: Ctx<PiRoamPrincipal>) {
	const agent = await agentOf(session, ctx);
	const main = (await until(agent.main, (key) => key !== null, within("the main conversation", ctx)))!;
	return ctx.get(AgentConversation, { session, conversation: main });
}

function hasAnswer(view: ConversationView | null, text: string): boolean {
	return (view?.entries ?? []).some(({ kind, model }) => {
		const message = model?.[0];
		if (kind !== "pi.assistant" || message?.role !== "assistant") return false;
		return message.content.some((part) => part.type === "text" && part.text === text);
	});
}
