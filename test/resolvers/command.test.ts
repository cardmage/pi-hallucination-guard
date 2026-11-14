import { describe, expect, it } from "vitest";
import { runCommand } from "../../src/exec.ts";
import type { Exec, ExecResult } from "../../src/exec.ts";
import { findCommandRule, resolveCommand } from "../../src/resolvers/command.ts";
import { parseKnownUrl } from "../../src/resolvers/known.ts";
import type { CommandRule } from "../../src/types.ts";

const rule: CommandRule = { match: ["wiki.corp.com", "*.corp.com/docs"], command: "corp-fetch", args: ["--url", "{url}"], timeoutMs: 2000 };
const signal = () => new AbortController().signal;
const fake = (r: Partial<ExecResult>, seen?: { args: string[]; env?: Record<string, string> }[]): Exec => async (_cmd, args, options) => {
	seen?.push({ args: [...args], ...(options.env ? { env: options.env } : {}) });
	return { code: 0, stdout: "", stderr: "", timedOut: false, ...r };
};

describe("command resolver", () => {
	it("finds the rule for a URL", () => {
		expect(findCommandRule("https://wiki.corp.com/x", [rule])).toBe(rule);
		expect(findCommandRule("https://app.corp.com/docs/a", [rule])).toBe(rule);
		expect(findCommandRule("https://app.corp.com/blog", [rule])).toBeUndefined();
	});

	it("passes the URL as an argument and in the environment, never through a shell", async () => {
		const seen: { args: string[]; env?: Record<string, string> }[] = [];
		const url = "https://wiki.corp.com/x?a=1&b=$(rm -rf ~)";
		await resolveCommand(url, rule, fake({ stdout: "body" }, seen), signal());
		expect(seen).toEqual([{ args: ["--url", url], env: { GUARD_URL: url } }]);
	});

	it("maps exit codes: 0 exists, 4 missing, anything else unknown", async () => {
		expect(await resolveCommand("https://wiki.corp.com/x", rule, fake({ stdout: "The page text." }), signal())).toMatchObject({ existence: "exists", via: "command", text: "The page text." });
		expect(await resolveCommand("https://wiki.corp.com/x", rule, fake({ code: 4 }), signal())).toMatchObject({ existence: "missing" });
		const failed = await resolveCommand("https://wiki.corp.com/x", rule, fake({ code: 1, stderr: "token expired\nmore" }), signal());
		expect(failed).toMatchObject({ existence: "unknown" });
		expect(failed.detail).toContain("token expired");
		expect(await resolveCommand("https://wiki.corp.com/x", rule, fake({ code: null, timedOut: true }), signal())).toMatchObject({ existence: "unknown", detail: "corp-fetch timed out" });
		expect(await resolveCommand("https://wiki.corp.com/x", rule, fake({ code: null, error: "spawn corp-fetch ENOENT" }), signal())).toMatchObject({ existence: "unknown" });
	});

	it("understands the JSON form and HTML output", async () => {
		const found = await resolveCommand("https://wiki.corp.com/x", rule, fake({ stdout: '{"exists":true,"title":"Release","text":"Ships on Tuesday."}' }), signal());
		expect(found).toMatchObject({ existence: "exists", title: "Release", text: "Ships on Tuesday." });
		expect(await resolveCommand("https://wiki.corp.com/x", rule, fake({ stdout: '{"exists":false}' }), signal())).toMatchObject({ existence: "missing" });
		const html = await resolveCommand("https://wiki.corp.com/x", rule, fake({ stdout: "<html><head><title>T</title></head><body><p>Hello</p></body></html>" }), signal());
		expect(html).toMatchObject({ title: "T", text: "Hello" });
		// JSON that is not the protocol is content.
		expect((await resolveCommand("https://wiki.corp.com/x", rule, fake({ stdout: '{"key":"PROJ-1"}' }), signal())).text).toBe('{"key":"PROJ-1"}');
	});

	it("runs a real program", async () => {
		const node: CommandRule = { match: ["wiki.corp.com"], command: process.execPath, args: ["-e", "console.log('page for ' + process.argv[1] + ' / ' + process.env.GUARD_URL)", "{url}"], timeoutMs: 10000 };
		const r = await resolveCommand("https://wiki.corp.com/a", node, runCommand, signal());
		expect(r).toMatchObject({ existence: "exists", text: "page for https://wiki.corp.com/a / https://wiki.corp.com/a" });
		const missing: CommandRule = { ...node, args: ["-e", "process.exit(4)"] };
		expect((await resolveCommand("https://wiki.corp.com/a", missing, runCommand, signal())).existence).toBe("missing");
		const absent: CommandRule = { ...node, command: "definitely-not-a-real-program-xyz" };
		expect((await resolveCommand("https://wiki.corp.com/a", absent, runCommand, signal())).existence).toBe("unknown");
	});
});

describe("runCommand", () => {
	it("kills a program that runs past its timeout", async () => {
		const r = await runCommand(process.execPath, ["-e", "setTimeout(() => {}, 10000)"], { timeoutMs: 200 });
		expect(r.timedOut).toBe(true);
		expect(r.code).not.toBe(0);
	});
});

describe("parseKnownUrl", () => {
	const known = (url: string) => parseKnownUrl(new URL(url));
	it("recognises npm, Stack Exchange and YouTube URLs", () => {
		expect(known("https://www.npmjs.com/package/undici")).toEqual({ site: "npm", name: "undici" });
		expect(known("https://www.npmjs.com/package/@types/node/v/22.0.0")).toEqual({ site: "npm", name: "@types/node", version: "22.0.0" });
		expect(known("https://stackoverflow.com/questions/11227809/why-is")).toEqual({ site: "stack", api: "stackoverflow", kind: "questions", id: "11227809" });
		expect(known("https://stackoverflow.com/a/11227902")).toEqual({ site: "stack", api: "stackoverflow", kind: "answers", id: "11227902" });
		expect(known("https://unix.stackexchange.com/q/1234")).toEqual({ site: "stack", api: "unix", kind: "questions", id: "1234" });
		expect(known("https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=3")).toEqual({ site: "youtube", id: "dQw4w9WgXcQ" });
		expect(known("https://youtu.be/dQw4w9WgXcQ")).toEqual({ site: "youtube", id: "dQw4w9WgXcQ" });
	});
	it("leaves everything else to plain HTTP", () => {
		expect(known("https://www.npmjs.com/~someone")).toBeUndefined();
		expect(known("https://stackoverflow.com/questions/tagged/node.js")).toBeUndefined();
		expect(known("https://www.youtube.com/@channel")).toBeUndefined();
		expect(known("https://example.org/package/x")).toBeUndefined();
	});
});
