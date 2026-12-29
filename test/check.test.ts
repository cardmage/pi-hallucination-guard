import { describe, expect, it } from "vitest";
import { CITED } from "../src/claims.ts";
import { blockClosed, type CheckDeps, checkAnswer, selectUrls, speculate } from "../src/check.ts";
import { defaultConfig } from "../src/config.ts";
import { ContextIndex } from "../src/context.ts";
import { extractUrls, type LooseMessage } from "../src/extractor.ts";
import type { GroundInput } from "../src/grounding.ts";
import { actionable, buildFullReport, buildRewriteMessage, buildStatus, buildWarning, classify, slim } from "../src/report.ts";
import type { Evidence, GroundingResult, GuardConfig } from "../src/types.ts";

const PAGE = "Retry guide. The client retries 7 times by default and waits 250 ms between attempts. ".repeat(3);

interface Harness {
	deps: CheckDeps;
	resolved: string[];
	judged: GroundInput[];
}

/** `pages` maps a URL to its evidence (or to page text); unknown URLs are missing. */
function harness(pages: Record<string, Partial<Evidence> | string>, verdicts: Record<string, GroundingResult["verdict"]> = {}, over: Partial<GuardConfig> = {}, withJudge = true): Harness {
	const resolved: string[] = [];
	const judged: GroundInput[] = [];
	const deps: CheckDeps = {
		config: { ...defaultConfig(), ...over },
		resolvers: {
			hasRoute: (url) => url.includes("routed.corp"),
			resolve: async (url) => {
				resolved.push(url);
				const p = pages[url];
				if (p === undefined) return { url, existence: "missing", via: "http", status: 404, detail: "HTTP 404" };
				if (typeof p === "string") return { url, existence: "exists", via: "http", status: 200, detail: "HTTP 200", text: p };
				return { url, existence: "exists", via: "http", detail: "HTTP 200", ...p };
			},
		},
		...(withJudge
			? {
					judge: async (input: GroundInput) => {
						judged.push(input);
						const v = verdicts[input.url] ?? "SUPPORTED";
						return { verdict: v, detail: v === "SUPPORTED" ? "" : "the page says 7, not 9" };
					},
				}
			: {}),
	};
	return { deps, resolved, judged };
}

const signal = () => new AbortController().signal;
const run = (answer: string, h: Harness, messages: LooseMessage[] = []) => checkAnswer(answer, messages, messages.length, h.deps, signal());

describe("selectUrls", () => {
	it("skips example, private and bypassed hosts, and honours the URL limit", () => {
		const h = harness({}, {}, { bypassDomains: ["skip.me"], maxUrls: 2 });
		const answer = "https://a.com/1 https://example.com/x http://localhost:3000/ https://skip.me/y https://intranet.corp/z https://b.com/2 https://c.com/3";
		const { candidates, skipped } = selectUrls(answer, h.deps);
		expect(candidates.map((c) => c.url)).toEqual(["https://a.com/1", "https://b.com/2"]);
		expect(skipped).toEqual([
			{ url: "https://example.com/x", reason: "example" },
			{ url: "http://localhost:3000/", reason: "private" },
			{ url: "https://skip.me/y", reason: "bypass" },
			{ url: "https://intranet.corp/z", reason: "private" },
			{ url: "https://c.com/3", reason: "limit" },
		]);
	});

	it("checks an internal host once a resolver is set up for it", () => {
		const h = harness({});
		expect(selectUrls("see https://wiki.routed.corp/page and https://wiki.other.corp/page", h.deps).candidates.map((c) => c.url)).toEqual(["https://wiki.routed.corp/page"]);
		expect(selectUrls("http://127.0.0.1:8080/x", { ...h.deps, allowPrivate: true }).candidates).toHaveLength(1);
	});

	it("ignores URLs in code unless told otherwise", () => {
		const answer = "Run `curl https://a.com/api` then read https://b.com/docs.\n```\nfetch('https://c.com/x')\n```";
		expect(selectUrls(answer, harness({}).deps).candidates.map((c) => c.url)).toEqual(["https://b.com/docs"]);
		expect(selectUrls(answer, harness({}, {}, { skipCodeBlocks: false }).deps).candidates).toHaveLength(3);
	});
});

describe("the agent's own pull request", () => {
	const PR = "https://github.com/acme/app/pull/42";
	const bash = (command: string, text: string, isError = false): LooseMessage[] => [
		{ role: "assistant", content: [{ type: "toolCall", id: "1", name: "bash", arguments: { command } }] },
		{ role: "toolResult", toolCallId: "1", toolName: "bash", isError, content: [{ type: "text", text }] },
	];
	const contradicted = () => harness({ [PR]: PAGE }, { [PR]: "CONTRADICTED" });

	it("does not judge the report of a pull request the agent created", async () => {
		const h = contradicted();
		const r = await run(`PR을 머지했습니다: ${PR}`, h, bash("git push && gh pr create --fill", `Creating pull request\n${PR}\n`));
		expect(r.findings[0]!.status).toBe("ok");
		expect(h.judged).toHaveLength(0);
	});

	it("still judges a pull request the agent only read, or failed to write", async () => {
		for (const messages of [bash("gh pr view 42", `${PR}\n`), bash("gh pr merge 42", "not mergeable", true), []]) {
			expect((await run(`Merged: ${PR}`, contradicted(), messages)).findings[0]!.status).toBe("unsupported");
		}
	});

	it("still reports a created-looking address that does not exist", async () => {
		const r = await run("PR: https://github.com/acme/app/pull/43", harness({}), bash("gh pr create --fill", `${PR}\n`));
		expect(r.findings[0]!.status).toBe("missing");
	});
});

describe("checkAnswer", () => {
	it("returns nothing to do for an answer without checkable URLs", async () => {
		const h = harness({});
		expect(await run("No links here, only https://example.com/demo.", h)).toMatchObject({ findings: [], timedOut: false });
		expect(h.resolved).toEqual([]);
	});

	it("stage 1: a URL that does not exist fails without asking the judge", async () => {
		const h = harness({ "https://a.com/real": PAGE });
		const report = await run("See [real](https://a.com/real) and [fake](https://a.com/fake).", h);
		expect(report.findings.map((f) => [f.url, f.status, f.failed])).toEqual([
			["https://a.com/real", "ok", false],
			["https://a.com/fake", "missing", true],
		]);
		expect(report.findings[1]!.reason).toBe("does not exist: HTTP 404");
		expect(h.judged.map((j) => j.url)).toEqual(["https://a.com/real"]);
	});

	it("stage 2: an existing page that does not support the statement fails", async () => {
		const h = harness({ "https://a.com/retry": PAGE, "https://a.com/other": PAGE, "https://a.com/shoes": PAGE }, { "https://a.com/retry": "CONTRADICTED", "https://a.com/other": "NOT_FOUND", "https://a.com/shoes": "UNRELATED" });
		const report = await run("The client retries 9 times (https://a.com/retry).\n\nIt logs to syslog (https://a.com/other).\n\nShoes are red (https://a.com/shoes).", h);
		expect(report.findings.map((f) => f.status)).toEqual(["unsupported", "unsupported", "unsupported"]);
		expect(report.findings.map((f) => f.reason)).toEqual([
			"the page contradicts this: the page says 7, not 9",
			"the page does not say this: the page says 7, not 9",
			"the page is not about this: the page says 7, not 9",
		]);
		expect(h.judged[0]!.claim.passage).toBe(`The client retries 9 times (${CITED}).`);
		expect(h.judged[0]!.source).toBe(PAGE);
	});

	it("passes what cannot be judged: no text, too little text, an UNKNOWN verdict", async () => {
		const h = harness(
			{ "https://a.com/pdf": { title: "A PDF" }, "https://a.com/tiny": "Too short.", "https://a.com/odd": PAGE },
			{ "https://a.com/odd": "UNKNOWN" },
		);
		const report = await run("One (https://a.com/pdf), two (https://a.com/tiny), three (https://a.com/odd).", h);
		expect(report.findings.map((f) => f.status)).toEqual(["ok", "ok", "ok"]);
		expect(h.judged.map((j) => j.url)).toEqual(["https://a.com/odd"]);
	});

	it("reports what could not be checked as unverified, never as failed", async () => {
		const h = harness({
			"https://wiki.routed.corp/page": { existence: "unknown", detail: "login required (redirected to sso.corp.com/login)", authRequired: true },
			"https://blocked.com/x": { existence: "unknown", detail: "HTTP 403", status: 403 },
		});
		const report = await run("See https://wiki.routed.corp/page and https://blocked.com/x.", h);
		expect(report.findings.map((f) => [f.status, f.failed])).toEqual([
			["unverified", false],
			["unverified", false],
		]);
		expect(report.findings[0]!.reason).toBe("could not verify: login required (redirected to sso.corp.com/login)");
	});

	it("runs stage 1 only when grounding is off or no judge is available", async () => {
		const off = harness({ "https://a.com/retry": PAGE }, { "https://a.com/retry": "CONTRADICTED" }, { grounding: { ...defaultConfig().grounding, enabled: false } });
		expect((await run("Retries 9 times (https://a.com/retry).", off)).findings[0]!.status).toBe("ok");
		expect(off.judged).toEqual([]);
		const noJudge = harness({ "https://a.com/retry": PAGE }, {}, {}, false);
		expect((await run("Retries 9 times (https://a.com/retry).", noJudge)).findings[0]!.status).toBe("ok");
	});

	describe("evidence from the conversation", () => {
		const fetched: LooseMessage[] = [
			{ role: "user", content: "what does the internal wiki say about retries? also check https://user.com/given" },
			{ role: "assistant", content: [{ type: "toolCall", id: "t1", name: "confluence_get_page", arguments: { pageId: "9876543" } }] },
			{ role: "toolResult", toolCallId: "t1", toolName: "confluence_get_page", isError: false, content: [{ type: "text", text: `Retry policy\n${PAGE}` }] },
			{ role: "assistant", content: [{ type: "toolCall", id: "t2", name: "web_search", arguments: { query: "retry" } }] },
			{ role: "toolResult", toolCallId: "t2", toolName: "web_search", isError: false, content: [{ type: "text", text: "1. https://listed.com/retry — The client retries 7 times.\n2. https://listed.com/dead — old" }] },
		];

		const WIKI = "https://wiki.routed.corp/pages/viewpage.action?pageId=9876543";

		it("accepts a page the guard cannot open when the agent read it with a tool, and judges against that tool's output", async () => {
			// The guard's own request ends at a login wall.
			const h = harness({ [WIKI]: { existence: "unknown", detail: "login required", authRequired: true } });
			const report = await run(`The wiki says the client retries 7 times (${WIKI}).`, h, fetched);
			expect(report.skipped).toEqual([]);
			expect(report.findings[0]).toMatchObject({ status: "ok", evidence: { via: "context", detail: "read in this session with confluence_get_page" } });
			expect(h.judged[0]!.source).toContain("retries 7 times");
			// Tool output may be cut off or belong to another call: it is never treated as the complete page.
			expect(h.judged[0]).toMatchObject({ sourcePartial: true, sourceFragment: true });
		});

		it("prefers the live page when the guard can open it too", async () => {
			const h = harness({ [WIKI]: `Live page. ${PAGE}` });
			const report = await run(`The wiki says the client retries 7 times (${WIKI}).`, h, fetched);
			expect(report.findings[0]).toMatchObject({ status: "ok", evidence: { via: "http" } });
			expect(h.judged[0]!.source).toContain("Live page.");
			expect(h.judged[0]!.sourceFragment).toBeUndefined();
		});

		it("does not wait long for the live page of something the agent already read", async () => {
			const h = harness({});
			h.deps.resolvers.resolve = () => new Promise<Evidence>(() => {});
			const started = Date.now();
			const report = await run(`The wiki says the client retries 7 times (${WIKI}).`, h, fetched);
			expect(Date.now() - started).toBeLessThan(4000);
			expect(report.timedOut).toBe(false);
			expect(report.findings[0]).toMatchObject({ status: "ok", evidence: { via: "context" } });
		});

		it("still fails a statement the tool output contradicts", async () => {
			const h = harness({}, { [WIKI]: "CONTRADICTED" });
			const report = await run(`The wiki says the client retries 9 times (${WIKI}).`, h, fetched);
			expect(report.findings[0]!.status).toBe("unsupported");
		});

		it("trusts a URL a tool returned, and prefers the live page for the content", async () => {
			const h = harness({ "https://listed.com/retry": PAGE });
			const report = await run("Retries 7 times (https://listed.com/retry). Old info (https://listed.com/dead).", h, fetched);
			expect(report.findings.map((f) => [f.status, f.evidence.via])).toEqual([
				["ok", "http"],
				// The live request says 404, but the search tool vouches for it: not a hallucination.
				["ok", "context"],
			]);
			expect(h.judged.map((j) => [j.url, j.sourcePartial ?? false])).toEqual([
				["https://listed.com/retry", false],
				["https://listed.com/dead", true],
			]);
		});

		it("accepts a URL the user gave even when it cannot be opened", async () => {
			const h = harness({});
			const report = await run("As you asked, I looked at https://user.com/given.", h, fetched);
			expect(report.findings[0]).toMatchObject({ status: "ok", evidence: { via: "user", detail: "given by the user" } });
		});

		it("does none of this when trustContext is off", async () => {
			const h = harness({}, {}, { trustContext: false });
			const report = await run("See https://user.com/given.", h, fetched);
			expect(report.findings[0]!.status).toBe("missing");
		});
	});

	it("gives up on slow URLs when the budget runs out, and keeps the finished ones", async () => {
		const h = harness({ "https://a.com/fast": PAGE }, {}, { timeoutMs: 1000 });
		const inner = h.deps.resolvers.resolve;
		h.deps.resolvers.resolve = (url, opts) => (url.includes("slow") ? new Promise<Evidence>(() => {}) : inner(url, opts));
		const started = Date.now();
		const report = await run("Fast (https://a.com/fast) and slow (https://a.com/slow).", h);
		expect(Date.now() - started).toBeLessThan(3000);
		expect(report.timedOut).toBe(true);
		expect(report.findings.map((f) => f.status)).toEqual(["ok", "unverified"]);
		expect(report.findings[1]!.reason).toContain("not finished within 1000 ms");
	});

	it("survives a resolver or judge that throws", async () => {
		const h = harness({ "https://a.com/ok": PAGE });
		h.deps.resolvers.resolve = async () => {
			throw new Error("resolver exploded");
		};
		const report = await run("See https://a.com/ok.", h);
		expect(report.findings[0]).toMatchObject({ status: "unverified", failed: false });
		expect(report.findings[0]!.reason).toContain("resolver exploded");
	});
});

describe("speculate", () => {
	const text = "First claim: retries 7 times (https://a.com/one).\n\n- item with link https://a.com/two\n- next item\n\nStill being written https://a.com/three and then https://a.com/fo";
	const urls = extractUrls(text);

	it("knows which paragraphs are complete", () => {
		expect(urls.map((u) => blockClosed(text, u))).toEqual([true, true, false, false]);
	});

	it("judges finished paragraphs, resolves the rest, and leaves the URL still being typed alone", async () => {
		const h = harness({ "https://a.com/one": PAGE, "https://a.com/two": PAGE, "https://a.com/three": PAGE });
		const started = { resolved: new Set<string>(), judged: new Set<string>() };
		speculate(text, undefined, h.deps, signal(), started);
		speculate(text, undefined, h.deps, signal(), started);
		await new Promise((r) => setTimeout(r, 20));
		expect(h.resolved.sort()).toEqual(["https://a.com/one", "https://a.com/three", "https://a.com/two"]);
		expect(h.judged.map((j) => j.url).sort()).toEqual(["https://a.com/one", "https://a.com/two"]);
		// The final check builds the same passage, so the judge's memo answers it.
		const final = `${text}ur.\n`;
		const all = extractUrls(final);
		const report = await checkAnswer(final, [], 0, h.deps, signal());
		expect(report.findings).toHaveLength(4);
		const again = h.judged.filter((j) => j.url === "https://a.com/one");
		expect(again).toHaveLength(2);
		expect(again[0]!.claim.passage).toBe(again[1]!.claim.passage);
		expect(all[0]!.url).toBe("https://a.com/one");
	});

	it("also fetches what the agent already read, so the live page is ready for the final check", async () => {
		const messages: LooseMessage[] = [
			{ role: "assistant", content: [{ type: "toolCall", id: "1", name: "fetch", arguments: { url: "https://a.com/three" } }] },
			{ role: "toolResult", toolCallId: "1", toolName: "fetch", isError: false, content: [{ type: "text", text: PAGE }] },
		];
		const h = harness({ "https://a.com/three": PAGE });
		speculate(text, new ContextIndex(messages, messages.length), h.deps, signal(), { resolved: new Set(), judged: new Set() });
		await new Promise((r) => setTimeout(r, 20));
		expect(h.resolved).toContain("https://a.com/three");
	});
});

describe("reports", () => {
	const build = async () => {
		const h = harness(
			{
				"https://a.com/ok": PAGE,
				"https://a.com/wrong": PAGE,
				"https://wiki.routed.corp/p": { existence: "unknown", detail: "login required", authRequired: true },
				"https://blocked.com/x": { existence: "unknown", detail: "HTTP 403" },
			},
			{ "https://a.com/wrong": "CONTRADICTED" },
		);
		return run("Good (https://a.com/ok).\n\nWrong (https://a.com/wrong).\n\nGone (https://a.com/gone).\n\nWiki (https://wiki.routed.corp/p).\n\nBlocked (https://blocked.com/x).", h);
	};

	it("classifies findings and picks what the agent must act on", async () => {
		const o = classify((await build()).findings);
		expect([o.ok.length, o.missing.length, o.unsupported.length, o.unverified.length, o.needLogin.length]).toEqual([1, 1, 1, 2, 1]);
		expect(actionable(o, "pass").map((f) => f.url)).toEqual(["https://a.com/gone", "https://a.com/wrong"]);
		expect(actionable(o, "agent").map((f) => f.url)).toEqual(["https://a.com/gone", "https://a.com/wrong", "https://wiki.routed.corp/p"]);
	});

	it("tells the agent what failed and how to fix it", async () => {
		const o = classify((await build()).findings);
		const msg = buildRewriteMessage(o, "pass");
		expect(msg.startsWith("[pi-hallucination-guard]")).toBe(true);
		expect(msg).toContain("These URLs do not exist — delete the links:\n- https://a.com/gone — HTTP 404");
		expect(msg).toContain("- https://a.com/wrong — the page contradicts this: the page says 7, not 9");
		expect(msg).not.toContain("wiki.routed.corp");
		expect(msg).toContain("never guess or construct URLs");
		const agent = buildRewriteMessage(o, "agent");
		expect(agent).toContain("Open each one with your own tools");
		expect(agent).toContain("- https://wiki.routed.corp/p — login required");
		expect(agent).not.toContain("blocked.com");
	});

	it("warns the user, shows a status line and a full report", async () => {
		const report = await build();
		const o = classify(report.findings);
		expect(buildWarning(o, "pass", 5)).toBe(
			"pi-hallucination-guard: 2 of 5 cited URL(s) failed verification\n✗ https://a.com/gone — does not exist: HTTP 404\n✗ https://a.com/wrong — the page contradicts this: the page says 7, not 9",
		);
		expect(buildWarning(o, "warn", 5).split("\n")).toHaveLength(5);
		expect(buildWarning({ ...o, missing: [], unsupported: [] }, "warn", 5)).toContain("2 of 5 cited URL(s) could not be verified");
		expect(buildStatus(report)).toMatch(/^citations: 1 ok, 1 missing, 1 unsupported, 2 unverified \(\d+\.\ds\)$/);
		const full = buildFullReport(report);
		expect(full).toContain("✓ https://a.com/ok — HTTP 200 [http · supported]");
		expect(full).toContain("? https://blocked.com/x — could not verify: HTTP 403 [http]");
		expect(buildFullReport({ findings: [], skipped: [], ms: 0, timedOut: false })).toContain("no URLs to check");
	});

	it("keeps page text out of what is stored", async () => {
		const stored = JSON.stringify((await build()).findings.map(slim));
		expect(stored).not.toContain("Retry guide");
		expect(JSON.parse(stored)[1]).toEqual({ url: "https://a.com/wrong", status: "unsupported", reason: "the page contradicts this: the page says 7, not 9", via: "http", http: 200, verdict: "CONTRADICTED" });
	});
});
