/** The extension as pi sees it: events in, entries / notifications out. Real HTTP against a local server, a fake judge model. */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { defaultConfig } from "../src/config.ts";
import { COMMAND, createGuard, STATUS_KEY } from "../src/index.ts";
import type { GuardConfig } from "../src/types.ts";
import { fakeModel, fakeRegistry } from "./helpers/fakes.ts";
import { type Route, type RouteServer, startRouteServer } from "./helpers/servers.ts";

const RETRY_PAGE = `<html><head><title>Retry guide</title></head><body><main><p>${"The client retries 7 times by default. ".repeat(10)}</p></main></body></html>`;

let server: RouteServer;
let savedToken: string | undefined;
beforeAll(async () => {
	// The extension asks `gh` for a token at session start and in `/citation-guard status`. A token in
	// the environment keeps these tests independent of whether, and how fast, the machine's gh answers.
	// No test here resolves a GitHub URL, so the placeholder is never sent anywhere.
	savedToken = process.env.GH_TOKEN;
	process.env.GH_TOKEN = "test-token-not-used";
	server = await startRouteServer((path): Route => {
		if (path === "/retry") return { body: RETRY_PAGE };
		if (path === "/private") return { status: 401 };
		return undefined;
	});
});
afterAll(async () => {
	await server.close();
	if (savedToken === undefined) delete process.env.GH_TOKEN;
	else process.env.GH_TOKEN = savedToken;
});

type Handler = (event: Record<string, unknown>, ctx: unknown) => unknown;

interface Session {
	fire(event: string, payload?: Record<string, unknown>): Promise<unknown>;
	settle(answer: string, before?: Record<string, unknown>[], outcome?: string): Promise<{ entries?: Record<string, unknown>[]; continue?: boolean } | undefined>;
	command(args: string): Promise<void>;
	notes: { message: string; type: string }[];
	status: (string | undefined)[];
	judgeCalls: () => number;
	close(): Promise<void>;
}

/** Loads the extension into a minimal fake of pi and starts a session. The judge answers by keyword. */
async function start(over: Partial<GuardConfig> = {}): Promise<Session> {
	const handlers = new Map<string, Handler[]>();
	const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();
	const pi = {
		on: (event: string, handler: Handler) => handlers.set(event, [...(handlers.get(event) ?? []), handler]),
		registerCommand: (name: string, options: { handler: (args: string, ctx: unknown) => Promise<void> }) => commands.set(name, options),
	} as unknown as ExtensionAPI;
	createGuard({ allowPrivate: true, config: { ...defaultConfig(), ...over } })(pi);

	const haiku = fakeModel("anthropic", "claude-haiku-5-5");
	const registry = fakeRegistry({
		models: [haiku],
		// The passage claims "9 times" in the failing scenarios; the page says 7.
		reply: (prompt) => (/retries 9 times/.test(prompt.split("SOURCE")[0]!) ? '{"quote":"retries 7 times","verdict":"CONTRADICTED","detail":"the page says 7 times, not 9"}' : '{"quote":"retries 7 times","verdict":"SUPPORTED","detail":""}'),
	});
	const notes: Session["notes"] = [];
	const status: Session["status"] = [];
	const branch: Record<string, unknown>[] = [];
	const ctx = {
		hasUI: true,
		mode: "rpc",
		ui: {
			notify: (message: string, type: string) => notes.push({ message, type }),
			setStatus: (key: string, text: string | undefined) => {
				expect(key).toBe(STATUS_KEY);
				status.push(text);
			},
		},
		modelRegistry: registry,
		model: fakeModel("anthropic", "claude-sonnet-5-5"),
		scopedModels: [],
		signal: undefined,
		sessionManager: { getBranch: () => branch.map((message) => ({ type: "message", message })) },
	};
	const fire: Session["fire"] = async (event, payload = {}) => {
		let last: unknown;
		for (const h of handlers.get(event) ?? []) last = await h({ type: event, ...payload }, ctx);
		return last;
	};
	await fire("session_start");
	await fire("before_agent_start", { messageType: "user" });
	return {
		fire,
		notes,
		status,
		judgeCalls: () => registry.calls.length,
		settle: async (answer, before = [{ role: "user", content: "question" }], outcome = "completed") => {
			const messages = [...before, { role: "assistant", content: [{ type: "text", text: answer }] }];
			branch.splice(0, branch.length, ...messages);
			return (await fire("agent_before_settle", { outcome, entries: [], continue: false, context: { contextMessages: messages } })) as Awaited<ReturnType<Session["settle"]>>;
		},
		command: (args) => commands.get(COMMAND)!.handler(args, ctx),
		close: async () => {
			await fire("session_shutdown");
		},
	};
}

let session: Session | undefined;
afterEach(async () => {
	await session?.close();
	session = undefined;
});

describe("pi-hallucination-guard extension", () => {
	it("lets a well-sourced answer through and shows the result in the status bar", async () => {
		session = await start();
		const result = await session.settle(`The client retries 7 times by default ([guide](${server.url}/retry)).`);
		expect(result).toBeUndefined();
		expect(session.notes).toEqual([]);
		expect(session.status.at(-1)).toMatch(/^citations: 1 ok \(/);
		expect(session.judgeCalls()).toBe(1);
	});

	it("does nothing for answers without URLs, and for runs that did not complete", async () => {
		session = await start();
		expect(await session.settle("No sources needed here.")).toBeUndefined();
		expect(await session.settle(`See ${server.url}/missing.`, undefined, "aborted")).toBeUndefined();
		expect(session.status).toEqual([undefined]);
	});

	it("sends an answer with a nonexistent URL back for a rewrite — once per prompt", async () => {
		session = await start();
		const first = await session.settle(`The guide is at ${server.url}/missing.`);
		expect(first?.continue).toBe(true);
		const entry = first!.entries![0]!;
		expect(entry).toMatchObject({ type: "custom_message", customType: "pi-hallucination-guard", display: true });
		expect(entry.content).toContain(`These URLs do not exist — delete the links:\n- ${server.url}/missing — HTTP 404`);
		expect(entry.details).toMatchObject({ attempt: 1, findings: [{ status: "missing", via: "http", http: 404 }] });

		// The agent insists: now the user is warned instead of looping.
		const second = await session.settle(`The guide is at ${server.url}/missing.`);
		expect(second?.continue).toBeUndefined();
		expect(second!.entries![0]).toMatchObject({ type: "custom", customType: "pi-hallucination-guard", data: { rewrites: 1 } });
		expect(session.notes.at(-1)).toMatchObject({ type: "warning" });
		expect(session.notes.at(-1)!.message).toContain("1 of 1 cited URL(s) failed verification");

		// A new user prompt gets a new budget.
		await session.fire("before_agent_start", { messageType: "user" });
		expect((await session.settle(`The guide is at ${server.url}/missing.`))?.continue).toBe(true);
	});

	it("sends back an answer whose source says something else", async () => {
		session = await start();
		const result = await session.settle(`The client retries 9 times by default ([guide](${server.url}/retry)).`);
		expect(result?.continue).toBe(true);
		expect(result!.entries![0]!.content).toContain(`- ${server.url}/retry — the page contradicts this: the page says 7 times, not 9`);
		expect(JSON.stringify(result)).not.toContain("retries 7 times by default. The client");
	});

	it("only warns in warn mode", async () => {
		session = await start({ mode: "warn" });
		const result = await session.settle(`See ${server.url}/missing and the guide (${server.url}/retry) on retrying 7 times.`);
		expect(result?.continue).toBeUndefined();
		expect(session.notes[0]!.message).toContain("1 of 2 cited URL(s) failed verification");
		expect(session.status.at(-1)).toMatch(/^citations: 1 ok, 1 missing/);
	});

	it("applies the policy for pages behind a login", async () => {
		const answer = `Details are in ${server.url}/private.`;
		session = await start({ unverified: "pass" });
		expect(await session.settle(answer)).toBeUndefined();
		expect(session.notes).toEqual([]);
		await session.close();

		session = await start({ unverified: "warn" });
		const warned = await session.settle(answer);
		expect(warned?.continue).toBeUndefined();
		expect(session.notes[0]!.message).toContain("1 of 1 cited URL(s) could not be verified");
		await session.close();

		// "agent": the agent is asked to open the page with its own tools…
		session = await start({ unverified: "agent" });
		const asked = await session.settle(answer);
		expect(asked?.continue).toBe(true);
		expect(asked!.entries![0]!.content).toContain("Open each one with your own tools");
		// …and once it has, the tool result vouches for the page.
		const verified = await session.settle(answer, [
			{ role: "user", content: "question" },
			{ role: "assistant", content: [{ type: "toolCall", id: "1", name: "mcp_wiki_fetch", arguments: { url: `${server.url}/private` } }] },
			{ role: "toolResult", toolCallId: "1", toolName: "mcp_wiki_fetch", isError: false, content: [{ type: "text", text: "Internal page. ".repeat(10) }] },
		]);
		expect(verified).toBeUndefined();
	});

	it("starts checking while the answer is streaming", async () => {
		session = await start();
		const partial = `The client retries 7 times by default ([guide](${server.url}/retry)).\n\n${"More text follows while the model keeps writing. ".repeat(4)}`;
		await session.fire("message_update", { message: { role: "assistant", content: [{ type: "text", text: partial }] } });
		await new Promise((r) => setTimeout(r, 300));
		expect(server.hits.some((h) => h.path === "/retry")).toBe(true);
		expect(session.judgeCalls()).toBe(1);
		const hitsBefore = server.hits.length;
		// The final check finds the page fetched and the paragraph judged.
		expect(await session.settle(`${partial}Done.`)).toBeUndefined();
		expect(server.hits.length).toBe(hitsBefore);
		expect(session.judgeCalls()).toBe(1);
	});

	it("is inert when disabled", async () => {
		session = await start({ enabled: false });
		expect(await session.settle(`See ${server.url}/missing.`)).toBeUndefined();
		await session.command("status");
		expect(session.notes.at(-1)!.message).toContain("disabled");
	});

	it("answers /citation-guard status, check and login usage", async () => {
		session = await start();
		await session.settle(`Wrong: the client retries 9 times ([guide](${server.url}/retry)).`);
		await session.command("status");
		const status = session.notes.at(-1)!.message;
		expect(status).toContain("stage 2 (grounding): anthropic/claude-haiku-5-5 (auto), thinking off");
		expect(status).toContain("mode: rewrite (max 1 rewrite(s))");
		expect(status).toContain(`✗ ${server.url}/retry — the page contradicts this`);

		await session.command("check");
		expect(session.notes.at(-1)).toMatchObject({ type: "warning" });
		expect(session.notes.at(-1)!.message).toContain("citations: 0 ok, 1 unsupported");

		await session.command("login not-a-url");
		expect(session.notes.at(-1)!.message).toContain(`usage: /${COMMAND} login`);
	});
});
