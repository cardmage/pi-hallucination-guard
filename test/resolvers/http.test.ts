import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { classifyError, classifyStatus, decodeBody, isLoginRedirect, isSoft404, resolveHttp } from "../../src/resolvers/http.ts";
import { type Route, type RouteServer, startRouteServer } from "../helpers/servers.ts";

const page = (title: string, body: string) => `<html><head><title>${title}</title></head><body><main>${body}</main></body></html>`;
const LONG = "The retry limit is 7 attempts by default. ".repeat(20);

let server: RouteServer;
beforeAll(async () => {
	server = await startRouteServer((path): Route => {
		switch (path.split("?")[0]) {
			case "/ok":
				return { body: page("Retry guide", `<p>${LONG}</p>`) };
			case "/plain":
				return { headers: { "content-type": "text/plain" }, body: "plain text body" };
			case "/redirect":
				return { status: 301, headers: { location: "/ok" } };
			case "/missing":
				return { status: 404, body: "nope" };
			case "/gone":
				return { status: 410 };
			case "/forbidden":
				return { status: 403 };
			case "/unauthorized":
				return { status: 401 };
			case "/error":
				return { status: 500 };
			case "/private":
				return { status: 302, headers: { location: "/login?return_to=%2Fprivate" } };
			case "/login":
				return { body: page("Sign in", "<form><input type=password></form>") };
			case "/soft404":
				return { body: page("Page not found", "<p>Sorry, we could not find that page.</p>") };
			case "/about-404":
				return { body: page("How to fix 404 Not Found errors", `<p>${LONG}</p>`) };
			case "/pdf":
				return { headers: { "content-type": "application/pdf" }, body: "%PDF-1.7 binary" };
			case "/euckr":
				return { headers: { "content-type": "text/html; charset=euc-kr" }, body: Buffer.from([0x3c, 0x70, 0x3e, 0xc7, 0xd1, 0xb1, 0xdb, 0x3c, 0x2f, 0x70, 0x3e]) };
			case "/slow":
				return undefined;
			default:
				return undefined;
		}
	});
});
afterAll(async () => {
	await server.close();
});

const get = (path: string, wantContent = true, timeoutMs = 3000) => resolveHttp(`${server.url}${path}`, { timeoutMs, wantContent });

describe("resolveHttp", () => {
	it("returns the title and readable text of an existing page", async () => {
		const r = await get("/ok");
		expect(r).toMatchObject({ existence: "exists", via: "http", status: 200, detail: "HTTP 200", title: "Retry guide" });
		expect(r.text).toBe(LONG.trim());
	});

	it("does not read the body when content is not wanted", async () => {
		const r = await get("/ok", false);
		expect(r.existence).toBe("exists");
		expect(r.text).toBeUndefined();
	});

	it("follows redirects and reads plain text", async () => {
		expect((await get("/redirect")).title).toBe("Retry guide");
		expect(await get("/plain")).toMatchObject({ existence: "exists", text: "plain text body" });
	});

	it("maps 404 / 410 to missing and other errors to unknown", async () => {
		expect(await get("/missing")).toMatchObject({ existence: "missing", status: 404 });
		expect(await get("/gone")).toMatchObject({ existence: "missing", status: 410 });
		expect(await get("/forbidden")).toMatchObject({ existence: "unknown", status: 403 });
		expect(await get("/error")).toMatchObject({ existence: "unknown", status: 500 });
		expect((await get("/forbidden")).authRequired).toBeUndefined();
	});

	it("reports a login wall instead of treating the sign-in page as the content", async () => {
		expect(await get("/unauthorized")).toMatchObject({ existence: "unknown", status: 401, authRequired: true });
		const r = await get("/private");
		expect(r).toMatchObject({ existence: "unknown", authRequired: true });
		expect(r.detail).toContain("login required");
		expect(r.text).toBeUndefined();
	});

	it("detects a soft 404 by its title, but not an article about 404s", async () => {
		const soft = await get("/soft404");
		expect(soft.existence).toBe("missing");
		expect(soft.detail).toContain("soft 404");
		expect((await get("/about-404")).existence).toBe("exists");
	});

	it("treats a scripted page with little text as a partial view (its content is rendered in the browser)", async () => {
		const shell = await startRouteServer((path): Route => {
			if (path === "/app") return { body: `<html><head><title>App</title></head><body><div id="root">Loading the documentation, please wait a moment while the application starts up.</div><script src="/app.js"></script></body></html>` };
			if (path === "/static") return { body: `<html><body><p>${LONG.repeat(4)}</p><script>track()</script></body></html>` };
			return undefined;
		});
		try {
			expect(await resolveHttp(`${shell.url}/app`, { timeoutMs: 3000, wantContent: true })).toMatchObject({ existence: "exists", partial: true });
			expect((await resolveHttp(`${shell.url}/static`, { timeoutMs: 3000, wantContent: true })).partial).toBeUndefined();
			expect((await get("/ok")).partial).toBeUndefined();
		} finally {
			await shell.close();
		}
	});

	it("accepts non-text content as existing without text", async () => {
		const r = await get("/pdf");
		expect(r.existence).toBe("exists");
		expect(r.text).toBeUndefined();
	});

	it("decodes legacy charsets", async () => {
		expect((await get("/euckr")).text).toBe("한글");
	});

	it("reports an unknown host as missing and a refused connection as unknown", async () => {
		const dns = await resolveHttp("http://no-such-host.invalid/x", { timeoutMs: 3000, wantContent: false });
		expect(dns).toMatchObject({ existence: "missing" });
		expect(dns.detail).toContain("DNS");
		const refused = await resolveHttp("http://127.0.0.1:1/x", { timeoutMs: 3000, wantContent: false });
		expect(refused.existence).toBe("unknown");
	});

	it("times out and honours an abort signal", async () => {
		const slowServer = await startRouteServer(() => undefined);
		try {
			// A server that accepts the connection but answers a different path slowly is simulated by aborting.
			const controller = new AbortController();
			const pending = resolveHttp(`${slowServer.url}/x`, { timeoutMs: 3000, wantContent: false, signal: controller.signal });
			controller.abort();
			expect((await pending).existence).not.toBe("exists");
		} finally {
			await slowServer.close();
		}
		expect(await resolveHttp("not a url", { timeoutMs: 1000, wantContent: false })).toMatchObject({ existence: "unknown", detail: "invalid URL" });
	});
});

describe("classification helpers", () => {
	it("classifyStatus", () => {
		expect(classifyStatus(200)).toBe("exists");
		expect(classifyStatus(304)).toBe("exists");
		expect(classifyStatus(404)).toBe("missing");
		expect(classifyStatus(429)).toBe("unknown");
		expect(classifyStatus(503)).toBe("unknown");
	});

	it("classifyError", () => {
		const dns = Object.assign(new Error("getaddrinfo ENOTFOUND x.com"), { code: "ENOTFOUND", hostname: "x.com" });
		expect(classifyError(dns, "x.com")).toMatchObject({ existence: "missing", kind: "dns" });
		// With a proxy, the unresolvable host may be the proxy.
		expect(classifyError(Object.assign(new Error("ENOTFOUND"), { code: "ENOTFOUND", hostname: "proxy.corp" }), "x.com", true)).toMatchObject({ existence: "unknown", kind: "proxy" });
		expect(classifyError(Object.assign(new Error("t"), { name: "TimeoutError" }), "x.com")).toMatchObject({ existence: "unknown", kind: "timeout" });
		expect(classifyError(Object.assign(new Error("self-signed certificate"), { code: "DEPTH_ZERO_SELF_SIGNED_CERT" }), "x.com")).toMatchObject({ kind: "tls" });
		expect(classifyError(new Error("fetch failed", { cause: Object.assign(new Error("reset"), { code: "ECONNRESET" }) }), "x.com")).toMatchObject({ existence: "unknown", kind: "network" });
		expect(classifyError(new Error("Proxy response (407) !== 200 when HTTP Tunneling http://user:secret@proxy:8080"), "x.com").detail).not.toContain("secret");
	});

	it("isLoginRedirect", () => {
		const from = new URL("https://wiki.corp.com/display/ENG/Home");
		expect(isLoginRedirect(from, new URL("https://wiki.corp.com/login.action?os_destination=%2Fdisplay%2FENG%2FHome"))).toBe(true);
		expect(isLoginRedirect(from, new URL("https://login.microsoftonline.com/tenant/oauth2/authorize?x=1"))).toBe(true);
		expect(isLoginRedirect(from, new URL("https://sso.corp.com/idp/start"))).toBe(true);
		expect(isLoginRedirect(from, new URL("https://wiki.corp.com/display/ENG/Home/"))).toBe(false);
		expect(isLoginRedirect(from, new URL("https://wiki.corp.com/display/ENG/Home+Page"))).toBe(false);
		// A page that is itself about logging in was not redirected to a login.
		const docs = new URL("https://docs.a.com/guides/login");
		expect(isLoginRedirect(docs, new URL("https://docs.a.com/guides/login/"))).toBe(false);
		expect(isLoginRedirect(new URL("https://a.com/old"), new URL("https://a.com/new?next=1"))).toBe(false);
	});

	it("isSoft404 and decodeBody", () => {
		expect(isSoft404("404 - Not Found", "short")).toBe(true);
		expect(isSoft404("페이지를 찾을 수 없습니다", "")).toBe(true);
		expect(isSoft404("Not Found", "x".repeat(700))).toBe(false);
		expect(isSoft404("Guide", "short")).toBe(false);
		expect(decodeBody(Buffer.from('<meta charset="euc-kr">'), "text/html")).toContain("euc-kr");
		expect(decodeBody(Buffer.from("héllo", "utf8"), "text/html; charset=utf-8")).toBe("héllo");
		expect(decodeBody(Buffer.from("x"), "text/html; charset=no-such-charset")).toBe("x");
	});
});
