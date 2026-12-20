import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AtlassianResolver, adfToText, decodeTinyLink, parseAtlassianUrl } from "../../src/resolvers/atlassian.ts";
import { type Route, type RouteServer, startRouteServer } from "../helpers/servers.ts";

const parse = (url: string, known = false) => parseAtlassianUrl(new URL(url), known);

describe("parseAtlassianUrl", () => {
	it("recognises Jira issue URLs on any host", () => {
		expect(parse("https://issues.apache.org/jira/browse/KAFKA-1")).toEqual({ product: "jira", base: "https://issues.apache.org/jira", kind: "issue", key: "KAFKA-1" });
		expect(parse("https://mycorp.atlassian.net/browse/proj-12")).toMatchObject({ base: "https://mycorp.atlassian.net", key: "PROJ-12" });
		expect(parse("https://mycorp.atlassian.net/jira/software/projects/PROJ/boards/3?selectedIssue=PROJ-9", true)).toMatchObject({ kind: "issue", key: "PROJ-9", base: "https://mycorp.atlassian.net" });
		expect(parse("https://jira.corp.com/projects/PROJ/issues/PROJ-5")).toMatchObject({ kind: "issue", key: "PROJ-5", base: "https://jira.corp.com" });
		expect(parse("https://mycorp.atlassian.net/browse/PROJ", true)).toMatchObject({ kind: "project", key: "PROJ" });
		// A bare project key is too generic to guess on an unknown host.
		expect(parse("https://shop.example.org/browse/SHOES")).toBeUndefined();
	});

	it("recognises Confluence page URLs (Cloud and Server)", () => {
		expect(parse("https://mycorp.atlassian.net/wiki/spaces/ENG/pages/123456/Release+Process")).toEqual({
			product: "confluence",
			base: "https://mycorp.atlassian.net/wiki",
			kind: "page",
			id: "123456",
			space: "ENG",
		});
		expect(parse("https://cwiki.apache.org/confluence/pages/viewpage.action?pageId=27846330")).toMatchObject({ kind: "page", id: "27846330", base: "https://cwiki.apache.org/confluence" });
		expect(parse("https://cwiki.apache.org/confluence/display/KAFKA/Kafka+Improvement+Proposals")).toEqual({
			product: "confluence",
			base: "https://cwiki.apache.org/confluence",
			kind: "title",
			space: "KAFKA",
			title: "Kafka Improvement Proposals",
		});
		expect(parse("https://wiki.corp.com/display/ENG")).toMatchObject({ kind: "space", space: "ENG" });
		expect(parse("https://mycorp.atlassian.net/wiki/spaces/ENG/overview")).toMatchObject({ kind: "space", space: "ENG" });
		expect(parse("https://docs.corp.com/pages/viewpage.action?spaceKey=ENG&title=Home", true)).toMatchObject({ kind: "title", space: "ENG", title: "Home" });
	});

	it("only guesses generic shapes on hosts known to be Atlassian", () => {
		expect(parse("https://shop.example.org/display/shoes/red")).toBeUndefined();
		expect(parse("https://shop.example.org/display/shoes/red", true)).toMatchObject({ product: "confluence", kind: "title" });
		expect(parse("https://example.org/blog/post")).toBeUndefined();
	});

	it("decodes tiny links", () => {
		// 27846330 = 0x01A8E6BA → bytes BA E6 A8 01 → base64 "uuaoAQ".
		expect(decodeTinyLink("uuaoAQ")).toBe("27846330");
		expect(parse("https://mycorp.atlassian.net/wiki/x/uuaoAQ")).toMatchObject({ kind: "page", id: "27846330" });
		expect(decodeTinyLink("!!")).toBeUndefined();
	});

	it("flattens Atlassian Document Format", () => {
		const adf = { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Login " }, { type: "text", text: "fails." }] }, { type: "paragraph", content: [{ type: "text", text: "Second." }] }] };
		expect(adfToText(adf)).toBe("Login fails.\nSecond.");
		expect(adfToText("plain")).toBe("plain");
		expect(adfToText(null)).toBe("");
	});
});

describe("AtlassianResolver", () => {
	let server: RouteServer;
	let host: string;
	const json = (body: unknown, status = 200) => ({ status, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
	const TOKEN_HEADER = `Bearer pat-123`;

	beforeAll(async () => {
		server = await startRouteServer((path, req): Route => {
			const p = decodeURIComponent(path);
			const authed = req.headers.authorization === TOKEN_HEADER;
			// --- Jira: PUB is a public project, SEC needs a login.
			if (p.startsWith("/jira/rest/api/2/issue/PUB-1?")) return json({ key: "PUB-1", fields: { summary: "Login fails", status: { name: "Resolved" }, resolution: { name: "Fixed" }, issuetype: { name: "Bug" }, description: "Users cannot log in after 5 attempts.", comment: { comments: [{ author: { displayName: "Kim" }, created: "2026-01-01", body: "Fixed in 2.3.1." }] } } });
			if (p.startsWith("/jira/rest/api/2/issue/PUB-")) return json({ errorMessages: ["You do not have the permission to see the specified issue.", "Login Required"] }, 401);
			if (p === "/jira/rest/api/2/project/PUB") return json({ key: "PUB", name: "Public" });
			if (p.startsWith("/jira/rest/api/2/issue/SEC-1?")) return authed ? json({ key: "SEC-1", fields: { summary: "Secret plan", status: { name: "Open" } } }) : json({ errorMessages: ["Login Required"] }, 401);
			if (p.startsWith("/jira/rest/api/2/issue/SEC-")) return json({ errorMessages: ["Issue Does Not Exist"] }, authed ? 404 : 401);
			if (p === "/jira/rest/api/2/project/SEC") return authed ? json({ key: "SEC" }) : json({}, 401);
			// --- Confluence
			if (p.startsWith("/wiki/rest/api/content/1001?")) return json({ id: "1001", title: "Release Process", space: { key: "ENG", name: "Engineering" }, body: { storage: { value: "<p>Releases ship every <strong>second Tuesday</strong>.</p>" } } });
			if (p.startsWith("/wiki/rest/api/content/")) return json({ message: "No content found" }, 404);
			if (p === "/wiki/rest/api/space/ENG") return json({ key: "ENG", name: "Engineering" });
			if (p.startsWith("/wiki/rest/api/content?spaceKey=ENG&title=Release Process")) return json({ results: [{ id: "1001", title: "Release Process", space: { key: "ENG" }, body: { storage: { value: "<p>Releases ship every second Tuesday.</p>" } } }] });
			if (p.startsWith("/wiki/rest/api/content?spaceKey=ENG")) return json({ results: [] });
			if (p.startsWith("/wiki/rest/api/content?spaceKey=HID")) return json({ results: [] });
			// --- Not Atlassian at all
			if (p.startsWith("/shop/")) return { status: 200, body: "<html><body>Red shoes</body></html>" };
			return undefined;
		});
		host = `127.0.0.1:${server.port}`;
	});
	afterAll(async () => {
		await server.close();
	});

	const anonymous = () => new AtlassianResolver({ sites: [], http: { timeoutMs: 3000 }, env: {} });
	const withToken = () => new AtlassianResolver({ sites: [{ host, email: null, tokenEnv: "MY_PAT" }], http: { timeoutMs: 3000 }, env: { MY_PAT: "pat-123" } });
	const resolve = (r: AtlassianResolver, path: string, wantContent = true) => r.resolve(new URL(`http://${host}${path}`), { signal: new AbortController().signal, wantContent });

	it("reads a public Jira issue anonymously", async () => {
		const r = await resolve(anonymous(), "/jira/browse/PUB-1");
		expect(r).toMatchObject({ existence: "exists", via: "jira", title: "PUB-1: Login fails", kind: "issue" });
		expect(r?.text).toContain("Status: Resolved");
		expect(r?.text).toContain("Resolution: Fixed");
		expect(r?.text).toContain("Users cannot log in after 5 attempts.");
		expect(r?.text).toContain("Comment by Kim (2026-01-01):\nFixed in 2.3.1.");
		expect(server.hits.at(-1)?.headers.authorization).toBeUndefined();
	});

	it("tells a missing issue in a public project from one behind a login", async () => {
		expect(await resolve(anonymous(), "/jira/browse/PUB-999")).toMatchObject({ existence: "missing", via: "jira" });
		expect(await resolve(anonymous(), "/jira/browse/SEC-1")).toMatchObject({ existence: "unknown", authRequired: true });
		expect(await resolve(anonymous(), "/jira/browse/SEC-999")).toMatchObject({ existence: "unknown", authRequired: true });
	});

	it("sends the configured token only to its site, and then trusts a 404", async () => {
		expect(await resolve(withToken(), "/jira/browse/SEC-1")).toMatchObject({ existence: "exists", title: "SEC-1: Secret plan" });
		expect(server.hits.at(-1)?.headers.authorization).toBe(TOKEN_HEADER);
		expect(await resolve(withToken(), "/jira/browse/SEC-999")).toMatchObject({ existence: "missing", status: 404 });
		const other = new AtlassianResolver({ sites: [{ host: "other.corp.com", email: null, tokenEnv: "MY_PAT" }], http: { timeoutMs: 3000 }, env: { MY_PAT: "pat-123" } });
		await resolve(other, "/jira/browse/PUB-1");
		expect(server.hits.at(-1)?.headers.authorization).toBeUndefined();
		// The same host on another port is another service.
		const otherPort = new AtlassianResolver({ sites: [{ host: "127.0.0.1:1", email: null, tokenEnv: "MY_PAT" }], http: { timeoutMs: 3000 }, env: { MY_PAT: "pat-123" } });
		await resolve(otherPort, "/jira/browse/PUB-1");
		expect(server.hits.at(-1)?.headers.authorization).toBeUndefined();
	});

	it("builds Basic auth for Cloud sites, and sends credentials only over https to the configured host and port", () => {
		const r = new AtlassianResolver({ sites: [{ host: "mycorp.atlassian.net", email: "me@corp.com", tokenEnv: "T" }], http: { timeoutMs: 1000 }, env: { T: "tok" } });
		const basic = `Basic ${Buffer.from("me@corp.com:tok").toString("base64")}`;
		expect(r.authHeader(new URL("https://mycorp.atlassian.net/browse/AB-1"))).toBe(basic);
		expect(r.authHeader(new URL("https://MyCorp.atlassian.net:443/wiki/x/abc"))).toBe(basic);
		expect(r.authHeader(new URL("http://mycorp.atlassian.net/browse/AB-1"))).toBeUndefined();
		expect(r.authHeader(new URL("https://mycorp.atlassian.net:8443/browse/AB-1"))).toBeUndefined();
		expect(r.authHeader(new URL("https://evil.atlassian.net/browse/AB-1"))).toBeUndefined();
		expect(r.isKnownHost("evil.atlassian.net")).toBe(true);
		expect(r.site("mycorp.atlassian.net")).toBeDefined();
		const unset = new AtlassianResolver({ sites: [{ host: "a.b", email: null, tokenEnv: "UNSET" }], http: { timeoutMs: 1 }, env: {} });
		expect(unset.authHeader(new URL("https://a.b/browse/AB-1"))).toBeUndefined();
	});

	it("reads blog post URLs by their id, not by the year in the path", () => {
		expect(parse("https://mycorp.atlassian.net/wiki/spaces/ENG/blog/2024/03/05/123456789/Title")).toMatchObject({ kind: "page", id: "123456789", space: "ENG" });
	});

	it("reads Confluence pages by id and by title", async () => {
		const byId = await resolve(anonymous(), "/wiki/spaces/ENG/pages/1001/Release+Process");
		expect(byId).toMatchObject({ existence: "exists", via: "confluence", title: "Release Process" });
		expect(byId?.text).toContain("Releases ship every second Tuesday.");
		expect(byId?.text).toContain("space ENG — Engineering");
		const byTitle = await resolve(anonymous(), "/wiki/display/ENG/Release+Process");
		expect(byTitle).toMatchObject({ existence: "exists", title: "Release Process" });
	});

	it("reports missing Confluence pages only where the space is visible", async () => {
		expect(await resolve(anonymous(), "/wiki/spaces/ENG/pages/9999/Nope")).toMatchObject({ existence: "missing" });
		expect(await resolve(anonymous(), "/wiki/display/ENG/Invented+Page")).toMatchObject({ existence: "missing" });
		expect(await resolve(anonymous(), "/wiki/display/HID/Invented+Page")).toMatchObject({ existence: "unknown", authRequired: true });
	});

	it("steps aside when the host is not Jira / Confluence after all", async () => {
		const known = new AtlassianResolver({ sites: [{ host, email: null, tokenEnv: null }], http: { timeoutMs: 3000 }, env: {} });
		expect(await resolve(known, "/shop/display/shoes/red")).toBeUndefined();
		expect(await resolve(anonymous(), "/some/other/page")).toBeUndefined();
	});
});
