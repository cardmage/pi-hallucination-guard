import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { defaultConfig, getConfigPath, loadConfig, parseConfigText, validateConfig } from "../src/config.ts";

describe("validateConfig", () => {
	it("returns defaults for empty input", () => {
		expect(validateConfig(undefined)).toEqual({ config: defaultConfig(), warnings: [] });
		expect(validateConfig({})).toEqual({ config: defaultConfig(), warnings: [] });
	});

	it("merges a partial config onto the defaults, section by section", () => {
		const { config, warnings } = validateConfig({
			mode: "warn",
			unverified: "agent",
			http: { proxy: "http://proxy:8080", noProxy: [".corp.com", " "] },
			github: { hosts: ["GHE.Corp.com"] },
			grounding: { provider: "anthropic", model: "claude-haiku-5-5", maxChars: 8000, thinking: "low" },
			browser: { enabled: true, hosts: ["wiki.corp.com"] },
		});
		expect(warnings).toEqual([]);
		expect(config.mode).toBe("warn");
		expect(config.unverified).toBe("agent");
		expect(config.maxRewrites).toBe(1);
		expect(config.http).toEqual({ ...defaultConfig().http, proxy: "http://proxy:8080", noProxy: [".corp.com"] });
		expect(config.github.hosts).toEqual(["ghe.corp.com"]);
		expect(config.grounding).toEqual({ ...defaultConfig().grounding, provider: "anthropic", model: "claude-haiku-5-5", maxChars: 8000, thinking: "low" });
		expect(defaultConfig().grounding.thinking).toBe("off");
		expect(config.browser).toEqual({ ...defaultConfig().browser, enabled: true, hosts: ["wiki.corp.com"] });
	});

	it("reads Atlassian sites and never accepts a token in the file", () => {
		const { config, warnings } = validateConfig({
			atlassian: {
				sites: [
					{ host: "https://MyCorp.atlassian.net/wiki", email: "me@corp.com", tokenEnv: "ATLASSIAN_API_TOKEN" },
					{ host: "wiki.corp.com", tokenEnv: "CONFLUENCE_PAT", token: "secret" },
					{ email: "x@y.z" },
					"nonsense",
				],
			},
		});
		expect(config.atlassian.sites).toEqual([
			{ host: "mycorp.atlassian.net", email: "me@corp.com", tokenEnv: "ATLASSIAN_API_TOKEN" },
			{ host: "wiki.corp.com", email: null, tokenEnv: "CONFLUENCE_PAT" },
		]);
		expect(JSON.stringify(config)).not.toContain("secret");
		expect(warnings.some((w) => w.includes("tokenEnv"))).toBe(true);
		expect(warnings.some((w) => w.includes('"host" is required'))).toBe(true);
		expect(warnings.some((w) => w.includes("atlassian.sites[3]"))).toBe(true);
	});

	it("reads command rules and drops incomplete ones", () => {
		const { config, warnings } = validateConfig({
			commands: [
				{ match: ["wiki.corp.com"], command: "corp-fetch" },
				{ match: ["*.corp.com/docs"], command: "node", args: ["fetch.js", "{url}"], timeoutMs: 3000 },
				{ command: "no-match" },
			],
		});
		expect(config.commands).toEqual([
			{ match: ["wiki.corp.com"], command: "corp-fetch", args: ["{url}"], timeoutMs: 10000 },
			{ match: ["*.corp.com/docs"], command: "node", args: ["fetch.js", "{url}"], timeoutMs: 3000 },
		]);
		expect(warnings).toHaveLength(1);
	});

	it("maps the 0.1 settings: verifier → grounding, verifyContent → grounding.enabled, decider → ignored", () => {
		const { config, warnings } = validateConfig({
			verifyContent: false,
			verifier: { provider: "openai", model: "gpt-x", timeoutMs: 5000 },
			decider: { enabled: true },
		});
		expect(config.grounding.enabled).toBe(false);
		expect(config.grounding.provider).toBe("openai");
		expect(config.grounding.model).toBe("gpt-x");
		expect(config.grounding.timeoutMs).toBe(5000);
		expect(warnings).toEqual([expect.stringContaining('"decider" was removed')]);
		// The new names win over the old ones.
		const both = validateConfig({ verifyContent: false, verifier: { model: "old" }, grounding: { enabled: true, model: "new" } });
		expect(both.config.grounding.enabled).toBe(true);
		expect(both.config.grounding.model).toBe("new");
	});

	it("falls back to defaults for invalid values and reports each one", () => {
		const { config, warnings } = validateConfig({
			enabled: "yes",
			mode: "block",
			maxRewrites: -1,
			maxUrls: 0,
			timeoutMs: 10,
			unverified: "ask",
			bypassDomains: "a.com",
			http: { timeoutMs: 1, concurrency: 0, proxy: "" },
			grounding: { thinking: "ultra", concurrency: 99 },
			github: [],
		});
		expect(config).toEqual(defaultConfig());
		expect(warnings).toHaveLength(13);
	});

	it("rejects a non-object root", () => {
		expect(validateConfig([]).warnings).toHaveLength(1);
		expect(validateConfig("x").config).toEqual(defaultConfig());
	});
});

describe("parseConfigText", () => {
	it("tolerates a BOM, CRLF and empty text", () => {
		expect(parseConfigText('﻿{\r\n  "mode": "warn"\r\n}\r\n').config.mode).toBe("warn");
		expect(parseConfigText("").warnings).toEqual([]);
		expect(parseConfigText("  \n").config).toEqual(defaultConfig());
	});

	it("reports invalid JSON and uses defaults", () => {
		const r = parseConfigText("{ mode: warn }");
		expect(r.config).toEqual(defaultConfig());
		expect(r.warnings[0]).toContain("invalid JSON");
	});
});

describe("loadConfig", () => {
	let dir: string;
	beforeAll(async () => {
		dir = await mkdtemp(join(tmpdir(), "guard-config-"));
	});
	afterAll(async () => {
		await rm(dir, { recursive: true, force: true });
	});

	it("uses defaults without warnings when the file is missing", async () => {
		const r = await loadConfig(join(dir, "nope.json"));
		expect(r).toEqual({ config: defaultConfig(), warnings: [], found: false });
	});

	it("reads a file and prefers the current file name over the legacy one", async () => {
		expect(getConfigPath(dir)).toBe(join(dir, "pi-hallucination-guard.json"));
		await writeFile(join(dir, "pi-guard.json"), '{"mode":"warn"}');
		expect(getConfigPath(dir)).toBe(join(dir, "pi-guard.json"));
		await writeFile(join(dir, "pi-hallucination-guard.json"), '{"maxUrls":5}');
		expect(getConfigPath(dir)).toBe(join(dir, "pi-hallucination-guard.json"));
		const r = await loadConfig(getConfigPath(dir));
		expect(r.found).toBe(true);
		expect(r.config.maxUrls).toBe(5);
	});
});
