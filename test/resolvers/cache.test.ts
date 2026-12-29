import { afterAll, beforeAll, expect, it } from "vitest";
import { defaultConfig } from "../../src/config.ts";
import { Resolvers } from "../../src/resolvers/index.ts";
import { type RouteServer, startRouteServer } from "../helpers/servers.ts";

let server: RouteServer;
let exists = false;
let hits = 0;
beforeAll(async () => {
	server = await startRouteServer(() => {
		hits++;
		return exists ? { body: "<p>created meanwhile</p>" } : { status: 404 };
	});
});
afterAll(() => server.close());

it("looks a missing address up again after a tool ran, and keeps ordinary pages", async () => {
	const r = new Resolvers({ config: defaultConfig(), exec: async () => ({ code: 1, stdout: "", stderr: "" }) as never, agentDir: ".", allowPrivate: true });
	const get = () => r.resolve(`${server.url}/new`, { signal: new AbortController().signal, wantContent: true });
	expect((await get()).existence).toBe("missing");
	exists = true;
	expect((await get()).existence).toBe("missing");
	r.forgetChangeable();
	expect((await get()).existence).toBe("exists");
	const before = hits;
	r.forgetChangeable();
	await get();
	expect(hits).toBe(before);
	await r.close();
});
