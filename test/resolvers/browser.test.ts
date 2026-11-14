import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BrowserResolver, findBrowser } from "../../src/resolvers/browser.ts";
import { type Route, type RouteServer, startRouteServer } from "../helpers/servers.ts";

const executable = findBrowser();
// Needs a real Chrome / Edge. CI images without one skip the suite.
const suite = executable && !process.env.GUARD_SKIP_BROWSER ? describe : describe.skip;

suite("BrowserResolver (real browser)", () => {
	let server: RouteServer;
	let profileDir: string;
	let browser: BrowserResolver;
	const signal = () => new AbortController().signal;

	beforeAll(async () => {
		server = await startRouteServer((path, req): Route => {
			const cookie = req.headers.cookie ?? "";
			switch (path.split("?")[0]) {
				case "/public":
					return { body: "<html><head><title>Public page</title></head><body><main><p>Everyone can read the launch date: 3 March.</p></main></body></html>" };
				case "/spa":
					// The content only exists after the script ran.
					return { body: "<html><head><title>App</title></head><body><div id=root></div><script>setTimeout(() => { document.getElementById('root').innerText = 'Rendered by JavaScript: quota is 500 requests.'; document.title = 'Quota'; }, 300)</script></body></html>" };
				case "/session":
					// Stands in for the user signing in through the visible window.
					return { headers: { "set-cookie": "sid=ok; Max-Age=3600; Path=/", "content-type": "text/html" }, body: "<html><body>signed in</body></html>" };
				case "/private":
					if (cookie.includes("sid=ok")) return { body: "<html><head><title>Internal wiki</title></head><body><p>The on-call rotation changes every Monday.</p></body></html>" };
					return { status: 302, headers: { location: "/login?return_to=%2Fprivate" } };
				case "/login":
					return { body: "<html><head><title>Sign in</title></head><body><form><input name=user><input type=password name=pw></form></body></html>" };
				case "/missing":
					return { status: 404, body: "<html><body>no such page</body></html>" };
				default:
					return undefined;
			}
		});
		profileDir = await mkdtemp(join(tmpdir(), "guard-browser-"));
		browser = new BrowserResolver({ executable: executable!, profileDir, timeoutMs: 15000 });
	}, 30000);

	afterAll(async () => {
		await browser.close();
		await server.close();
		await rm(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }).catch(() => {});
	}, 30000);

	it("reads a page, including what JavaScript renders", async () => {
		const plain = await browser.resolve(`${server.url}/public`, { signal: signal(), wantContent: true });
		expect(plain).toMatchObject({ existence: "exists", via: "browser", status: 200, title: "Public page" });
		expect(plain.text).toContain("launch date: 3 March");
		const spa = await browser.resolve(`${server.url}/spa`, { signal: signal(), wantContent: true });
		expect(spa.existence).toBe("exists");
		expect(spa.text).toContain("quota is 500 requests");
	}, 60000);

	it("reports 404 and unknown hosts as missing", async () => {
		expect(await browser.resolve(`${server.url}/missing`, { signal: signal(), wantContent: false })).toMatchObject({ existence: "missing", status: 404 });
		expect(await browser.resolve("http://no-such-host.invalid/", { signal: signal(), wantContent: false })).toMatchObject({ existence: "missing" });
	}, 60000);

	it("sees the login wall first, and the page once the profile holds the session", async () => {
		const before = await browser.resolve(`${server.url}/private`, { signal: signal(), wantContent: true });
		expect(before).toMatchObject({ existence: "unknown", authRequired: true });
		expect(before.detail).toContain("/citation-guard login");

		await browser.resolve(`${server.url}/session`, { signal: signal(), wantContent: false });
		const after = await browser.resolve(`${server.url}/private`, { signal: signal(), wantContent: true });
		expect(after).toMatchObject({ existence: "exists", title: "Internal wiki" });
		expect(after.text).toContain("on-call rotation changes every Monday");

		// The session lives in the profile: it survives a restart of the browser.
		await browser.close();
		const again = await browser.resolve(`${server.url}/private`, { signal: signal(), wantContent: true });
		expect(again.existence).toBe("exists");
	}, 90000);

	it("resolves several pages at once", async () => {
		const results = await Promise.all([1, 2, 3].map(() => browser.resolve(`${server.url}/public`, { signal: signal(), wantContent: true })));
		expect(results.every((r) => r.existence === "exists")).toBe(true);
	}, 60000);
});

describe("BrowserResolver without a browser", () => {
	it("reports the problem instead of throwing", async () => {
		const dir = await mkdtemp(join(tmpdir(), "guard-nobrowser-"));
		const broken = new BrowserResolver({ executable: join(dir, "no-such-browser.exe"), profileDir: join(dir, "profile"), timeoutMs: 2000 });
		const r = await broken.resolve("https://example.org/", { signal: new AbortController().signal, wantContent: true });
		expect(r.existence).toBe("unknown");
		expect(r.detail).toContain("browser");
		await broken.close();
		await rm(dir, { recursive: true, force: true }).catch(() => {});
	}, 30000);
});
