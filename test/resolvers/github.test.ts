import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Exec } from "../../src/exec.ts";
import { GithubResolver, parseGithubUrl } from "../../src/resolvers/github.ts";
import { type Route, type RouteServer, startRouteServer } from "../helpers/servers.ts";

const target = (url: string, hosts: string[] = []) => parseGithubUrl(new URL(url), hosts);

describe("parseGithubUrl", () => {
	it("maps web URLs to API lookups", () => {
		expect(target("https://github.com/acme")).toEqual({ apiHost: "github.com", target: { kind: "account", name: "acme" } });
		expect(target("https://github.com/orgs/acme/repositories")?.target).toEqual({ kind: "account", name: "acme", org: true });
		expect(target("https://github.com/acme/widgets")?.target).toEqual({ kind: "repo", owner: "acme", repo: "widgets" });
		expect(target("https://github.com/acme/widgets.git")?.target).toEqual({ kind: "repo", owner: "acme", repo: "widgets" });
		expect(target("https://github.com/acme/widgets/blob/main/src/a%20b.ts")?.target).toEqual({
			kind: "contents",
			owner: "acme",
			repo: "widgets",
			segments: ["main", "src", "a b.ts"],
			dirOk: false,
		});
		expect(target("https://github.com/acme/widgets/tree/feature/x")?.target).toMatchObject({ kind: "contents", segments: ["feature", "x"], dirOk: true });
		expect(target("https://github.com/acme/widgets/issues/12")?.target).toEqual({ kind: "issue", owner: "acme", repo: "widgets", number: "12" });
		expect(target("https://github.com/acme/widgets/pull/7/files")?.target).toMatchObject({ kind: "issue", number: "7" });
		expect(target("https://github.com/acme/widgets/commit/abc1234")?.target).toMatchObject({ kind: "commit", sha: "abc1234" });
		expect(target("https://github.com/acme/widgets/releases/tag/v1.2.3")?.target).toMatchObject({ kind: "release", tag: "v1.2.3" });
		expect(target("https://github.com/acme/widgets/releases")?.target).toEqual({ kind: "release", owner: "acme", repo: "widgets" });
		expect(target("https://github.com/acme/widgets/actions/runs/123")?.target).toMatchObject({ kind: "run", id: "123" });
		expect(target("https://github.com/acme/widgets/wiki/Home")?.target).toEqual({ kind: "repoPage", owner: "acme", repo: "widgets" });
		expect(target("https://github.com/acme/widgets/issues")?.target).toMatchObject({ kind: "repo" });
	});

	it("handles raw and gist hosts", () => {
		expect(target("https://raw.githubusercontent.com/acme/widgets/main/README.md")?.target).toMatchObject({ kind: "contents", segments: ["main", "README.md"] });
		expect(target("https://raw.githubusercontent.com/acme/widgets/refs/heads/main/README.md")?.target).toMatchObject({ segments: ["main", "README.md"] });
		expect(target("https://gist.github.com/acme/0123456789abcdef")?.target).toEqual({ kind: "gist", id: "0123456789abcdef" });
	});

	it("leaves site pages and other hosts alone", () => {
		expect(target("https://github.com/features/copilot")).toBeUndefined();
		expect(target("https://github.com/")).toBeUndefined();
		expect(target("https://docs.github.com/en/rest")).toBeUndefined();
		expect(target("https://ghe.corp.com/acme/widgets")).toBeUndefined();
	});

	it("recognises configured GitHub Enterprise hosts", () => {
		expect(target("https://ghe.corp.com/acme/widgets/issues/3", ["ghe.corp.com"])).toEqual({
			apiHost: "ghe.corp.com",
			target: { kind: "issue", owner: "acme", repo: "widgets", number: "3" },
		});
		expect(target("https://ghe.corp.com/raw/acme/widgets/main/a.txt", ["ghe.corp.com"])?.target).toMatchObject({ kind: "contents", segments: ["main", "a.txt"] });
	});
});

describe("GithubResolver", () => {
	let api: RouteServer;
	const execCalls: string[][] = [];
	const exec: Exec = async (command, args) => {
		execCalls.push([command, ...args]);
		if (args[0] === "auth" && args[1] === "token") return { code: 0, stdout: "gho_from_cli\n", stderr: "", timedOut: false };
		return { code: 1, stdout: "", stderr: "unexpected", timedOut: false };
	};
	const json = (body: unknown, status = 200) => ({ status, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

	beforeAll(async () => {
		api = await startRouteServer((path): Route => {
			const p = decodeURIComponent(path);
			if (p === "/repos/acme/widgets") return json({ full_name: "acme/widgets", description: "Widget toolkit", stargazers_count: 42, default_branch: "main", private: true });
			if (p === "/repos/acme/widgets/readme") return { headers: { "content-type": "text/plain" }, body: "# Widgets\nInstall with npm." };
			if (p === "/repos/acme/widgets/issues/12") return json({ number: 12, title: "Crash on start", state: "closed", state_reason: "completed", user: { login: "kim" }, body: "It crashes when the config is empty.", comments: 1, labels: [{ name: "bug" }] });
			if (p === "/repos/acme/widgets/issues/12/comments?per_page=30") return json([{ user: { login: "lee" }, created_at: "2026-01-02", body: "Fixed in v1.2.3." }]);
			if (p === "/repos/acme/widgets/issues/7") return json({ number: 7, title: "Add retry", state: "closed", pull_request: { merged_at: "2026-02-03T00:00:00Z" }, user: { login: "kim" }, body: "Adds retry.", comments: 0 });
			if (p === "/repos/acme/widgets/issues/7/comments?per_page=30") return json([]);
			if (p === "/repos/acme/widgets/contents/src/a.ts?ref=main") return { headers: { "content-type": "text/plain" }, body: "export const a = 1;" };
			if (p === "/repos/acme/widgets/contents/src/b.ts?ref=feature/x") return { headers: { "content-type": "text/plain" }, body: "export const b = 2;" };
			if (p === "/repos/acme/widgets/contents/src?ref=main") return json([{ type: "file", path: "src/a.ts" }, { type: "dir", path: "src/lib" }]);
			if (p === "/repos/acme/widgets/releases/tags/v1.2.3") return json({ tag_name: "v1.2.3", name: "v1.2.3", published_at: "2026-03-01", body: "Drops Node 18." });
			if (p === "/repos/acme/limited") return { status: 403, headers: { "content-type": "application/json", "x-ratelimit-remaining": "0" }, body: "{}" };
			if (p === "/users/acme") return json({ login: "acme", type: "Organization", name: "Acme Inc." });
			return json({ message: "Not Found" }, 404);
		});
	});
	afterAll(async () => {
		await api.close();
	});

	const make = (env: NodeJS.ProcessEnv = {}) => new GithubResolver({ enterpriseHosts: ["ghe.corp.com"], apiBase: api.url, http: { timeoutMs: 3000 }, exec, env });
	const resolve = (r: GithubResolver, url: string, wantContent = true) => r.resolve(new URL(url), { signal: new AbortController().signal, wantContent });

	it("takes the token from gh once and sends it to the API", async () => {
		execCalls.length = 0;
		const r = make();
		const a = await resolve(r, "https://github.com/acme/widgets");
		await resolve(r, "https://github.com/acme");
		expect(execCalls).toEqual([["gh", "auth", "token", "--hostname", "github.com"]]);
		expect(api.hits.at(-1)?.headers.authorization).toBe("Bearer gho_from_cli");
		expect(a).toMatchObject({ existence: "exists", via: "github", title: "acme/widgets" });
		expect(a?.text).toContain("Widget toolkit");
		expect(a?.text).toContain("Install with npm.");
	});

	it("prefers tokens from the environment and uses the Enterprise one for Enterprise hosts", async () => {
		execCalls.length = 0;
		const r = make({ GH_TOKEN: "env_token", GH_ENTERPRISE_TOKEN: "ghe_token" });
		await resolve(r, "https://github.com/acme");
		expect(api.hits.at(-1)?.headers.authorization).toBe("Bearer env_token");
		await resolve(r, "https://ghe.corp.com/acme");
		expect(api.hits.at(-1)?.headers.authorization).toBe("Bearer ghe_token");
		expect(execCalls).toEqual([]);
	});

	it("steps aside without a token, so plain HTTP can try", async () => {
		const noToken = new GithubResolver({
			enterpriseHosts: [],
			apiBase: api.url,
			http: { timeoutMs: 3000 },
			exec: async () => ({ code: 1, stdout: "", stderr: "not logged in", timedOut: false }),
			env: {},
		});
		expect(await resolve(noToken, "https://github.com/acme/widgets")).toBeUndefined();
		expect(await resolve(make(), "https://docs.github.com/en/rest")).toBeUndefined();
	});

	it("renders issues and pull requests with state and comments", async () => {
		const issue = await resolve(make(), "https://github.com/acme/widgets/issues/12");
		expect(issue?.title).toBe("Issue #12: Crash on start");
		expect(issue?.kind).toBe("issue");
		expect(issue?.text).toContain("State: closed (completed)");
		expect(issue?.text).toContain("Labels: bug");
		expect(issue?.text).toContain("Fixed in v1.2.3.");
		const pr = await resolve(make(), "https://github.com/acme/widgets/pull/7");
		expect(pr?.title).toBe("PR #7: Add retry");
		expect(pr?.kind).toBe("pull request");
		expect((await resolve(make(), "https://github.com/acme/widgets"))?.kind).toBeUndefined();
		expect(pr?.text).toContain("State: merged");
	});

	it("reads files, also on branches whose name contains a slash, and lists directories", async () => {
		expect((await resolve(make(), "https://github.com/acme/widgets/blob/main/src/a.ts"))?.text).toBe("export const a = 1;");
		expect((await resolve(make(), "https://github.com/acme/widgets/blob/feature/x/src/b.ts"))?.text).toBe("export const b = 2;");
		expect((await resolve(make(), "https://raw.githubusercontent.com/acme/widgets/main/src/a.ts"))?.existence).toBe("exists");
		const dir = await resolve(make(), "https://github.com/acme/widgets/tree/main/src");
		expect(dir?.text).toContain("file src/a.ts");
	});

	it("reports what does not exist as missing", async () => {
		for (const url of [
			"https://github.com/acme/widgets/blob/main/src/nope.ts",
			"https://github.com/acme/widgets/issues/999",
			"https://github.com/acme/nothing",
			"https://github.com/acme/widgets/releases/tag/v9.9.9",
			"https://github.com/nobody-here",
		]) {
			const r = await resolve(make(), url);
			expect(r, url).toMatchObject({ existence: "missing", status: 404 });
		}
		expect((await resolve(make(), "https://github.com/acme/widgets/releases/tag/v1.2.3"))?.text).toContain("Drops Node 18.");
	});

	it("does not guess about rate limits or pages without an API", async () => {
		expect(await resolve(make(), "https://github.com/acme/limited")).toMatchObject({ existence: "unknown", detail: "GitHub API rate limit reached" });
		// A wiki page of a private repository: the repository exists, the page cannot be read.
		expect(await resolve(make(), "https://github.com/acme/widgets/wiki/Home")).toMatchObject({ existence: "unknown", authRequired: true });
		expect(await resolve(make(), "https://github.com/acme/nothing/wiki/Home")).toMatchObject({ existence: "missing" });
	});

	it("asks the web page before believing a 404 from the API", async () => {
		// A tag without a release object, a site page that looks like owner/repo: the API says 404, the page exists.
		const asked: string[] = [];
		const withWeb = (existence: "exists" | "missing") =>
			new GithubResolver({
				enterpriseHosts: [],
				apiBase: api.url,
				http: { timeoutMs: 3000 },
				exec,
				env: { GH_TOKEN: "t" },
				web: async (url) => {
					asked.push(url);
					return existence === "exists"
						? { url, existence, via: "http", detail: "HTTP 200", status: 200, title: "Release v9.9.9", text: "Tag page" }
						: { url, existence, via: "http", detail: "HTTP 404", status: 404 };
				},
			});
		const tag = "https://github.com/acme/widgets/releases/tag/v9.9.9";
		expect(await resolve(withWeb("exists"), tag)).toMatchObject({ existence: "exists", via: "http", title: "Release v9.9.9" });
		expect(await resolve(withWeb("missing"), tag)).toMatchObject({ existence: "missing", via: "github" });
		// A missing file is confirmed with one web request, however many ref / path splits were tried.
		asked.length = 0;
		expect(await resolve(withWeb("missing"), "https://github.com/acme/widgets/blob/main/docs/api/Nope.md")).toMatchObject({ existence: "missing", via: "github" });
		expect(asked).toEqual(["https://github.com/acme/widgets/blob/main/docs/api/Nope.md"]);
		// What the API finds is not asked about.
		asked.length = 0;
		await resolve(withWeb("missing"), "https://github.com/acme/widgets/issues/12");
		expect(asked).toEqual([]);
	});

	it("falls back to `gh api` when the API cannot be reached directly", async () => {
		const calls: string[][] = [];
		const viaCli = new GithubResolver({
			enterpriseHosts: [],
			apiBase: "http://127.0.0.1:1",
			http: { timeoutMs: 2000 },
			env: { GH_TOKEN: "t" },
			exec: async (command, args) => {
				calls.push([command, ...args]);
				return { code: 0, stdout: 'HTTP/2.0 200 OK\r\nContent-Type: application/json\r\n\r\n{"login":"acme","type":"User"}', stderr: "", timedOut: false };
			},
		});
		const r = await resolve(viaCli, "https://github.com/acme");
		expect(r).toMatchObject({ existence: "exists", title: "acme (User)" });
		expect(calls[0]).toEqual(["gh", "api", "--hostname", "github.com", "-i", "-H", "Accept: application/vnd.github+json", "users/acme"]);
	});
});
