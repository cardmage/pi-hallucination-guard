/** Regression tests for hostile or broken input: malformed pages, redirects into private networks, stalled bodies. */

import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CITED } from "../src/claims.ts";
import { defaultConfig } from "../src/config.ts";
import type { Exec } from "../src/exec.ts";
import { Grounder, type GroundInput } from "../src/grounding.ts";
import { Limiter } from "../src/limiter.ts";
import { resolveCommand } from "../src/resolvers/command.ts";
import { BlockedHostError, httpGet, resolveHttp } from "../src/resolvers/http.ts";
import { htmlToText } from "../src/text.ts";
import { fakeModel, fakeRegistry } from "./helpers/fakes.ts";
import { type Route, type RouteServer, startRouteServer } from "./helpers/servers.ts";

describe("htmlToText on malformed markup", () => {
	const timed = (html: string) => {
		const started = performance.now();
		const page = htmlToText(html);
		return { page, ms: performance.now() - started };
	};

	it("stays linear on tags, comments and elements that are never closed", () => {
		// Each of these took seconds per 100 KB with regex-based stripping.
		for (const [name, html] of [
			["unfinished tags", "<p a ".repeat(200_000)],
			["unclosed comments", "<!-- x ".repeat(150_000)],
			["unclosed nav", "<nav>item ".repeat(100_000)],
			["unclosed script", `<p>before</p>${"<script>var a = 1; ".repeat(100_000)}`],
			["stray less-than signs", "a < b ".repeat(200_000)],
			["unclosed title", `<title>${"t ".repeat(300_000)}`],
		] as const) {
			const { ms } = timed(html);
			expect(ms, name).toBeLessThan(1500);
		}
	});

	it("keeps the text around the damage", () => {
		expect(htmlToText("<p>one</p><!-- never closed <p>two</p>").text).toBe("one");
		expect(htmlToText("<p>one</p><script>never closed <p>two</p>").text).toBe("one");
		expect(htmlToText("<p>one</p><nav>menu <p>two</p>").text).toBe("one\nmenu\ntwo");
		expect(htmlToText("if a < b and b > c then <b>ok</b>").text).toBe("if a < b and b > c then ok");
		expect(htmlToText("<p>cut off in the middle of a <a href=").text).toBe("cut off in the middle of a");
		expect(htmlToText("<TITLE>Upper</TITLE><BODY><P>Case</P><SCRIPT>x()</SCRIPT></BODY>")).toEqual({ title: "Upper", text: "Case" });
	});
});

describe("private-network guard", () => {
	let inner: RouteServer;
	let outer: RouteServer;
	beforeAll(async () => {
		inner = await startRouteServer((): Route => ({ body: "<html><body>internal admin page with secrets</body></html>" }));
		outer = await startRouteServer((path): Route => {
			if (path === "/to-inner") return { status: 302, headers: { location: `http://localhost:${inner.port}/admin` } };
			if (path === "/to-metadata") return { status: 302, headers: { location: "http://169.254.169.254/latest/meta-data/" } };
			if (path === "/hop") return { status: 302, headers: { location: "/final" } };
			if (path === "/final") return { body: "<html><body>public page</body></html>" };
			if (path === "/loop") return { status: 302, headers: { location: "/loop" } };
			return undefined;
		});
	});
	afterAll(async () => {
		await inner.close();
		await outer.close();
	});

	// The test server itself is on loopback, so it is the one host the guard is told to accept.
	const guarded = { timeoutMs: 3000, allowPrivate: (host: string) => host === "127.0.0.1" };

	it("does not follow a redirect into a private host", async () => {
		const before = inner.hits.length;
		await expect(httpGet(`${outer.url}/to-inner`, { ...guarded, readBody: true })).rejects.toBeInstanceOf(BlockedHostError);
		await expect(httpGet(`${outer.url}/to-metadata`, guarded)).rejects.toBeInstanceOf(BlockedHostError);
		expect(inner.hits.length).toBe(before);
		const r = await resolveHttp(`${outer.url}/to-inner`, { ...guarded, wantContent: true });
		expect(r).toMatchObject({ existence: "unknown" });
		expect(r.detail).toContain("private host");
		expect(r.text).toBeUndefined();
	});

	it("refuses a private host given directly, and a name that resolves to loopback", async () => {
		await expect(httpGet(`http://localhost:${inner.port}/admin`, guarded)).rejects.toBeInstanceOf(BlockedHostError);
		// `localhost.` style public names that point at 127.0.0.1 exist; the platform resolver knows this one.
		const viaName = await resolveHttp(`http://localtest.me:${inner.port}/admin`, { ...guarded, wantContent: true });
		expect(viaName.existence).not.toBe("exists");
		expect(viaName.text).toBeUndefined();
	});

	it("still follows ordinary redirects, and gives up on endless ones", async () => {
		const ok = await httpGet(`${outer.url}/hop`, { ...guarded, readBody: true });
		expect(ok.status).toBe(200);
		expect(ok.finalUrl).toBe(`${outer.url}/final`);
		expect(ok.body).toContain("public page");
		const loop = await httpGet(`${outer.url}/loop`, guarded);
		expect(loop.status).toBe(302);
	});

	it("does not pass credentials on to another origin", async () => {
		const elsewhere = await startRouteServer((): Route => ({ body: "ok" }));
		const first = await startRouteServer((): Route => ({ status: 302, headers: { location: `${elsewhere.url}/landing` } }));
		try {
			await httpGet(`${first.url}/start`, { timeoutMs: 3000, headers: { authorization: "Bearer secret", accept: "application/json" } });
			expect(first.hits[0]!.headers.authorization).toBe("Bearer secret");
			expect(elsewhere.hits[0]!.headers.authorization).toBeUndefined();
			expect(elsewhere.hits[0]!.headers.accept).toBe("application/json");
		} finally {
			await first.close();
			await elsewhere.close();
		}
	});
});

describe("bodies that stop arriving", () => {
	it("marks the text as partial and not to be cached", async () => {
		const server = http.createServer((_req, res) => {
			res.writeHead(200, { "content-type": "text/html" });
			res.write(`<html><head><title>Long page</title></head><body><p>${"The first part arrives. ".repeat(20)}</p>`);
			// …and then nothing more.
		});
		await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
		const port = (server.address() as AddressInfo).port;
		try {
			const r = await resolveHttp(`http://127.0.0.1:${port}/`, { timeoutMs: 700, wantContent: true });
			expect(r).toMatchObject({ existence: "exists", partial: true, transient: true });
			expect(r.text).toContain("The first part arrives.");
		} finally {
			server.closeAllConnections();
			await new Promise<void>((r) => server.close(() => r()));
		}
	});
});

describe("Limiter", () => {
	it("never runs more than its limit, in arrival order", async () => {
		for (const limit of [1, 3]) {
			const limiter = new Limiter(limit);
			let active = 0;
			let peak = 0;
			const order: number[] = [];
			await Promise.all(
				Array.from({ length: 12 }, (_, i) =>
					limiter.run(async () => {
						active++;
						peak = Math.max(peak, active);
						order.push(i);
						// Finishing tasks and new arrivals in the same tick are where an off-by-one would show.
						await (i % 2 ? Promise.resolve() : new Promise((r) => setTimeout(r, 2)));
						active--;
					}),
				),
			);
			expect(peak, `limit ${limit}`).toBe(limit);
			expect(order).toEqual(Array.from({ length: 12 }, (_, i) => i));
		}
	});

	it("frees the slot of a task that throws", async () => {
		const limiter = new Limiter(1);
		await expect(limiter.run(async () => Promise.reject(new Error("boom")))).rejects.toThrow("boom");
		expect(await limiter.run(async () => "next")).toBe("next");
	});
});

describe("command arguments", () => {
	it("passes a URL with replacement patterns through unchanged", async () => {
		const url = "https://wiki.corp.com/x?a=$&b=$$1&c=$`";
		let seen: string[] = [];
		const exec: Exec = async (_cmd, args) => {
			seen = [...args];
			return { code: 0, stdout: "body", stderr: "", timedOut: false };
		};
		await resolveCommand(url, { match: ["wiki.corp.com"], command: "fetch", args: ["--url={url}", "{url}"], timeoutMs: 1000 }, exec, new AbortController().signal);
		expect(seen).toEqual([`--url=${url}`, url]);
	});
});

describe("what a verdict can be trusted for", () => {
	const model = fakeModel("anthropic", "claude-haiku-5-5");
	const input = (over: Partial<GroundInput> = {}): GroundInput => ({
		url: "https://a.com/doc",
		claim: { kind: "inline", passage: `The limit is 7 (${CITED}).`, plain: "The limit is 7" },
		source: "Limits\nThe limit is 7 attempts.",
		...over,
	});
	const judge = async (verdict: string, over: Partial<GroundInput>) => {
		const registry = fakeRegistry({ models: [model], reply: JSON.stringify({ quote: "", compare: "x", verdict }) });
		const result = await new Grounder({ model, registry, config: defaultConfig().grounding }).judge(input(over), new AbortController().signal);
		return { verdict: result.verdict, calls: registry.calls.length };
	};

	it("an incomplete page cannot show that something is absent", async () => {
		expect(await judge("NOT_FOUND", { sourcePartial: true })).toEqual({ verdict: "UNKNOWN", calls: 1 });
		expect(await judge("NOT_FOUND", { sourceFragment: true })).toEqual({ verdict: "UNKNOWN", calls: 1 });
		expect(await judge("NOT_FOUND", {})).toEqual({ verdict: "NOT_FOUND", calls: 2 });
	});

	it("stray tool output cannot show what the page is about, but an API view of the page can", async () => {
		expect(await judge("UNRELATED", { sourceFragment: true })).toEqual({ verdict: "UNKNOWN", calls: 1 });
		expect(await judge("UNRELATED", { sourcePartial: true })).toEqual({ verdict: "UNRELATED", calls: 2 });
	});

	it("a contradiction counts wherever it is found", async () => {
		expect(await judge("CONTRADICTED", { sourceFragment: true, sourcePartial: true })).toEqual({ verdict: "CONTRADICTED", calls: 2 });
	});
});
