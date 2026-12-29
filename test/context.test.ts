import { describe, expect, it } from "vitest";
import { ContextIndex, identifiersFor } from "../src/context.ts";
import type { LooseMessage } from "../src/extractor.ts";

const call = (id: string, name: string, args: unknown): LooseMessage => ({ role: "assistant", content: [{ type: "toolCall", id, name, arguments: args }] });
const result = (id: string, name: string, text: string, isError = false): LooseMessage => ({
	role: "toolResult",
	toolCallId: id,
	toolName: name,
	isError,
	content: [{ type: "text", text }],
});

describe("ownWork", () => {
	const PR = "https://github.com/acme/app/pull/42";
	const own = (url: string, name: string, args: unknown, text: string) => {
		const messages = [call("1", name, args), result("1", name, text)];
		return new ContextIndex(messages, messages.length).ownWork(url);
	};

	it("recognises gh commands that write to the item", () => {
		expect(own(PR, "bash", { command: "gh pr create --fill" }, `${PR}\n`)).toBe(true);
		expect(own(PR, "bash", { command: "gh pr merge 42 --squash" }, "Merged")).toBe(true);
		expect(own(PR, "bash", { command: `gh pr edit ${PR} --title x` }, "ok")).toBe(true);
		expect(own(PR, "bash", { command: "gh pr comment 42 -R acme/app --body hi" }, `${PR}#issuecomment-1`)).toBe(true);
		expect(own(PR, "bash", { command: "gh api repos/acme/app/pulls/42/comments -f body=hi" }, "{}")).toBe(true);
	});

	it("does not take reading, other items or other repositories for it", () => {
		expect(own(PR, "bash", { command: "gh pr view 42" }, PR)).toBe(false);
		expect(own(PR, "bash", { command: "gh api repos/acme/app/pulls/42" }, "{}")).toBe(false);
		expect(own(PR, "bash", { command: "gh pr merge 42 -R acme/other" }, "Merged")).toBe(false);
		expect(own(PR, "bash", { command: "gh pr merge 41" }, "Merged")).toBe(false);
		expect(own(PR, "bash", { command: "gh pr create --fill" }, `see ${PR} for background`)).toBe(false);
	});

	it("recognises MCP tools, also behind an adapter", () => {
		expect(own(PR, "mcp__github__create_pull_request", { owner: "acme", repo: "app" }, `{"id":"1","url":"${PR}"}`)).toBe(true);
		expect(own(PR, "mcp", { tool: "github_merge_pull_request", args: { owner: "acme", repo: "app", pullNumber: 42 } }, "{}")).toBe(true);
		expect(own("https://x.atlassian.net/browse/PROJ-12", "createJiraIssue", { summary: "s" }, '{"id":"1","key":"PROJ-12"}')).toBe(true);
		expect(own(PR, "mcp__github__pull_request_read", { owner: "acme", repo: "app", pullNumber: 42 }, PR)).toBe(false);
		expect(own(PR, "memory_write", { text: PR }, PR)).toBe(false);
	});
});

describe("ContextIndex", () => {
	const TIMEOUT_PAGE = "Timeout\nThe default timeout is 30 seconds. It applies to every request unless a per-request value is given.";
	const ISSUE = '{"key":"PROJ-123","summary":"Login fails","description":"Users cannot log in after five failed attempts."}';

	it("treats the result of a tool called with the URL as that tool's view of the page", () => {
		const messages = [
			{ role: "user", content: "what is the timeout?" },
			call("1", "web_fetch", { url: "https://docs.a.com/timeout/" }),
			result("1", "web_fetch", TIMEOUT_PAGE),
		];
		const hit = new ContextIndex(messages, messages.length).lookup("https://docs.a.com/timeout");
		expect(hit).toEqual({ source: "tool", fetched: true, toolName: "web_fetch", text: TIMEOUT_PAGE });
	});

	it("finds URLs inside shell commands and nested arguments", () => {
		const messages = [
			call("1", "bash", { command: "curl -sL https://a.com/page | head -50" }),
			result("1", "bash", `<html><body>${"page body ".repeat(12)}</body></html>`),
			call("2", "batch", { requests: [{ target: { href: "https://b.com/deep" } }] }),
			result("2", "batch", "deep body ".repeat(12)),
		];
		const index = new ContextIndex(messages, messages.length);
		expect(index.lookup("https://a.com/page")?.fetched).toBe(true);
		expect(index.lookup("https://b.com/deep")?.text).toBe("deep body ".repeat(12));
	});

	it("matches MCP-style calls that name the resource without a URL", () => {
		const messages = [
			call("1", "jira_get_issue", { issueKey: "PROJ-123" }),
			result("1", "jira_get_issue", ISSUE),
			call("2", "confluence_get_page", { pageId: "98765432" }),
			result("2", "confluence_get_page", "Release process. ".repeat(10)),
			call("3", "github_get_issue", { owner: "acme", repo: "widgets", issue_number: 42 }),
			result("3", "github_get_issue", `Issue 42: crash on start. ${"Details. ".repeat(10)}`),
			call("4", "bash", { command: "gh issue view 7 --repo acme/widgets" }),
			result("4", "bash", `title: Add retry\nstate: OPEN\n${"body ".repeat(20)}`),
		];
		const index = new ContextIndex(messages, messages.length);
		expect(index.lookup("https://jira.corp.com/browse/PROJ-123")).toMatchObject({ fetched: true, toolName: "jira_get_issue" });
		expect(index.lookup("https://wiki.corp.com/pages/viewpage.action?pageId=98765432")).toMatchObject({ fetched: true });
		expect(index.lookup("https://github.com/acme/widgets/issues/42")).toMatchObject({ fetched: true, toolName: "github_get_issue" });
		expect(index.lookup("https://github.com/acme/widgets/issues/7")).toMatchObject({ fetched: true, toolName: "bash" });
		// A different issue number, or the key as part of a longer one, is not a match.
		expect(index.lookup("https://github.com/acme/widgets/issues/4")).toBeUndefined();
		expect(index.lookup("https://jira.corp.com/browse/PROJ-12")).toBeUndefined();
	});

	it("does not take a number inside something else for an issue number", () => {
		const output = "x".repeat(200);
		const messages = [
			call("1", "bash", { command: "gh pr list --repo acme/widgets 2>&1 | head -n5" }),
			result("1", "bash", output),
			call("2", "bash", { command: "cat acme/widgets/v1.5/notes.md" }),
			result("2", "bash", output),
		];
		const index = new ContextIndex(messages, messages.length);
		for (const n of [1, 2, 5]) expect(index.lookup(`https://github.com/acme/widgets/issues/${n}`), `issue ${n}`).toBeUndefined();
	});

	it("does not take a one-line tool result for a page that was read", () => {
		const messages = [call("1", "write", { path: "notes.md", content: "see https://a.com/invented" }), result("1", "write", "Wrote 1 line to notes.md")];
		expect(new ContextIndex(messages, messages.length).lookup("https://a.com/invented")).toBeUndefined();
	});

	it("ignores failed calls and results that are error pages", () => {
		const messages = [
			call("1", "web_fetch", { url: "https://a.com/gone" }),
			result("1", "web_fetch", "request failed", true),
			call("2", "bash", { command: "curl -i https://a.com/missing" }),
			result("2", "bash", "HTTP/2 404 \ncontent-type: text/html\n\nNot Found"),
		];
		const index = new ContextIndex(messages, messages.length);
		expect(index.lookup("https://a.com/gone")).toBeUndefined();
		expect(index.lookup("https://a.com/missing")).toBeUndefined();
	});

	it("reports URLs that only appear in tool output as listed, with the text around them", () => {
		const text = `${"x".repeat(3000)}\n1. Retry guide — https://docs.a.com/retry\n   The client retries 7 times.\n${"y".repeat(5000)}`;
		const messages = [call("1", "web_search", { query: "retry limit" }), result("1", "web_search", text)];
		const hit = new ContextIndex(messages, messages.length).lookup("https://docs.a.com/retry");
		expect(hit).toMatchObject({ source: "tool", fetched: false, toolName: "web_search" });
		expect(hit?.text).toContain("The client retries 7 times.");
		expect(hit?.text?.length).toBeLessThan(4200);
	});

	it("does not accept a longer URL as proof of a shorter one", () => {
		const messages = [call("1", "web_search", { query: "q" }), result("1", "web_search", "See https://a.com/docs/retry-policy and https://a.com/api/.")];
		const index = new ContextIndex(messages, messages.length);
		expect(index.lookup("https://a.com/docs/retry")).toBeUndefined();
		expect(index.lookup("https://a.com/docs")).toBeUndefined();
		expect(index.lookup("https://a.com/docs/retry-policy")?.fetched).toBe(false);
		expect(index.lookup("https://a.com/api")?.fetched).toBe(false);
	});

	it("knows URLs the user wrote, but not the ones in the guard's own feedback", () => {
		const messages: LooseMessage[] = [
			{ role: "user", content: [{ type: "text", text: "summarise https://user.com/page please" }] },
			{ role: "custom", customType: "pi-hallucination-guard", content: "[pi-hallucination-guard] These URLs do not exist:\n- https://fake.com/x — HTTP 404" },
			{ role: "user", content: "[pi-hallucination-guard] These URLs do not exist:\n- https://fake.com/y — HTTP 404" },
		];
		const index = new ContextIndex(messages, messages.length);
		expect(index.lookup("https://user.com/page")).toEqual({ source: "user", fetched: false });
		expect(index.lookup("https://fake.com/x")).toBeUndefined();
		expect(index.lookup("https://fake.com/y")).toBeUndefined();
	});

	it("only looks at messages before the answer", () => {
		const messages = [{ role: "assistant", content: [{ type: "text", text: "see https://a.com/x" }] }, { role: "user", content: "https://a.com/x looks wrong" }];
		expect(new ContextIndex(messages, 1).lookup("https://a.com/x")).toBeUndefined();
		expect(new ContextIndex(messages, 2).lookup("https://a.com/x")?.source).toBe("user");
	});
});

describe("identifiersFor", () => {
	it("derives the identifiers a tool call would use", () => {
		expect(identifiersFor("https://jira.corp.com/browse/ABC-9")).toEqual([["ABC-9"]]);
		expect(identifiersFor("https://x.atlassian.net/wiki/spaces/ENG/pages/1234567/Title")).toEqual([["1234567"]]);
		expect(identifiersFor("https://wiki.corp.com/display/ENG/Release+Process")).toEqual([["ENG", "Release Process"]]);
		expect(identifiersFor("https://github.com/acme/widgets/pull/7")).toEqual([["acme", "widgets", "7"]]);
		expect(identifiersFor("https://github.com/acme/widgets/blob/main/src/a.ts")).toEqual([["acme", "widgets", "src/a.ts"]]);
		expect(identifiersFor("https://github.com/acme/widgets")).toEqual([]);
		expect(identifiersFor("https://example.org/page")).toEqual([]);
	});
});
