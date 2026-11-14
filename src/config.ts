/** Loads and validates `<agentDir>/pi-hallucination-guard.json`. */

import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
	type AtlassianSite,
	type CommandRule,
	type GuardConfig,
	MODES,
	THINKING_LEVELS,
	UNVERIFIED_POLICIES,
} from "./types.ts";

export const CONFIG_FILE_NAME = "pi-hallucination-guard.json";
export const LEGACY_CONFIG_FILE_NAME = "pi-guard.json";

export function defaultConfig(): GuardConfig {
	return {
		enabled: true,
		mode: "rewrite",
		maxRewrites: 1,
		maxUrls: 20,
		skipCodeBlocks: true,
		bypassDomains: [],
		timeoutMs: 20000,
		trustContext: true,
		prefetch: true,
		unverified: "pass",
		http: {
			timeoutMs: 8000,
			concurrency: 12,
			userAgent: null,
			proxy: "env",
			noProxy: [],
			useSystemCa: true,
		},
		github: { enabled: true, hosts: [] },
		atlassian: { enabled: true, sites: [] },
		commands: [],
		browser: {
			enabled: false,
			hosts: [],
			fallback: true,
			executable: null,
			profileDir: null,
			timeoutMs: 15000,
		},
		grounding: {
			enabled: true,
			provider: null,
			model: null,
			thinking: "off",
			timeoutMs: 10000,
			concurrency: 5,
			maxChars: 24000,
			retryMaxChars: 60000,
		},
	};
}

export function getConfigPath(agentDir: string): string {
	const primary = join(agentDir, CONFIG_FILE_NAME);
	if (existsSync(primary)) return primary;
	const legacy = join(agentDir, LEGACY_CONFIG_FILE_NAME);
	if (existsSync(legacy)) return legacy;
	return primary;
}

export interface ConfigLoadResult {
	config: GuardConfig;
	/** Validation / parse problems. Invalid values fall back to their defaults. */
	warnings: string[];
	/** Whether a config file was found. */
	found: boolean;
}

type Obj = Record<string, unknown>;

function isObj(v: unknown): v is Obj {
	return typeof v === "object" && v !== null && !Array.isArray(v);
}

class Validator {
	readonly warnings: string[] = [];

	private warn(key: string, expected: string, value: unknown): void {
		this.warnings.push(`"${key}": expected ${expected}, got ${JSON.stringify(value)} (using default)`);
	}

	note(message: string): void {
		this.warnings.push(message);
	}

	bool(src: Obj, key: string, path: string, fallback: boolean): boolean {
		if (!(key in src) || src[key] === undefined) return fallback;
		const v = src[key];
		if (typeof v === "boolean") return v;
		this.warn(path, "boolean", v);
		return fallback;
	}

	int(src: Obj, key: string, path: string, fallback: number, min: number, max = Number.MAX_SAFE_INTEGER): number {
		if (!(key in src) || src[key] === undefined) return fallback;
		const v = src[key];
		if (typeof v === "number" && Number.isInteger(v) && v >= min && v <= max) return v;
		this.warn(path, `integer in [${min}, ${max}]`, v);
		return fallback;
	}

	enumOf<T extends string>(src: Obj, key: string, path: string, allowed: readonly T[], fallback: T): T {
		if (!(key in src) || src[key] === undefined) return fallback;
		const v = src[key];
		if (typeof v === "string" && (allowed as readonly string[]).includes(v)) return v as T;
		this.warn(path, allowed.map((a) => `"${a}"`).join(" | "), v);
		return fallback;
	}

	nullableString(src: Obj, key: string, path: string, fallback: string | null): string | null {
		if (!(key in src) || src[key] === undefined) return fallback;
		const v = src[key];
		if (v === null) return null;
		if (typeof v === "string") return v.trim() === "" ? null : v.trim();
		this.warn(path, "string or null", v);
		return fallback;
	}

	string(src: Obj, key: string, path: string, fallback: string): string {
		if (!(key in src) || src[key] === undefined) return fallback;
		const v = src[key];
		if (typeof v === "string" && v.trim() !== "") return v.trim();
		this.warn(path, "non-empty string", v);
		return fallback;
	}

	stringArray(src: Obj, key: string, path: string, fallback: string[]): string[] {
		if (!(key in src) || src[key] === undefined) return fallback;
		const v = src[key];
		if (Array.isArray(v) && v.every((x) => typeof x === "string")) {
			return v.map((x: string) => x.trim()).filter((x) => x !== "");
		}
		this.warn(path, "array of strings", v);
		return fallback;
	}

	/** Array of objects; `map` converts each element and may reject it by returning `undefined`. */
	objects<T>(src: Obj, key: string, path: string, map: (item: Obj, path: string) => T | undefined): T[] {
		if (!(key in src) || src[key] === undefined) return [];
		const v = src[key];
		if (!Array.isArray(v)) {
			this.warn(path, "array of objects", v);
			return [];
		}
		const out: T[] = [];
		v.forEach((item, i) => {
			if (!isObj(item)) {
				this.warn(`${path}[${i}]`, "object", item);
				return;
			}
			const mapped = map(item, `${path}[${i}]`);
			if (mapped !== undefined) out.push(mapped);
		});
		return out;
	}

	section(src: Obj, key: string): Obj {
		const v = src[key];
		if (v === undefined) return {};
		if (isObj(v)) return v;
		this.warn(key, "object", v);
		return {};
	}
}

/** Validates a parsed JSON value, merging it onto the defaults. Never throws. */
export function validateConfig(raw: unknown): { config: GuardConfig; warnings: string[] } {
	const d = defaultConfig();
	const val = new Validator();
	if (raw === undefined || raw === null) return { config: d, warnings: [] };
	if (!isObj(raw)) {
		return { config: d, warnings: ["config root must be a JSON object (using defaults)"] };
	}

	const h = val.section(raw, "http");
	const gh = val.section(raw, "github");
	const at = val.section(raw, "atlassian");
	const br = val.section(raw, "browser");
	const gr = val.section(raw, "grounding");

	// 0.1 names: `verifier` was the stage-2 model, `verifyContent` its switch; `decider` is gone.
	const legacy = val.section(raw, "verifier");
	const pick = (key: string): Obj => (key in gr ? gr : legacy);
	const enabledSrc: Obj = "enabled" in gr || !("verifyContent" in raw) ? gr : { enabled: raw.verifyContent };
	if ("decider" in raw) val.note('"decider" was removed (there is no answer decider any more); the setting is ignored');

	const sites = val.objects<AtlassianSite>(at, "sites", "atlassian.sites", (item, path) => {
		const host = val
			.string(item, "host", `${path}.host`, "")
			.toLowerCase()
			.replace(/^[a-z]+:\/\//, "")
			.replace(/\/.*$/, "");
		if (!host) {
			val.note(`"${path}": "host" is required (entry ignored)`);
			return undefined;
		}
		if ("token" in item) {
			val.note(`"${path}.token" is not read: put the token in an environment variable and name it in "tokenEnv"`);
		}
		return {
			host,
			email: val.nullableString(item, "email", `${path}.email`, null),
			tokenEnv: val.nullableString(item, "tokenEnv", `${path}.tokenEnv`, null),
		};
	});

	const commands = val.objects<CommandRule>(raw, "commands", "commands", (item, path) => {
		const command = val.string(item, "command", `${path}.command`, "");
		const match = val.stringArray(item, "match", `${path}.match`, []);
		if (!command || match.length === 0) {
			val.note(`"${path}": "command" and a non-empty "match" are required (entry ignored)`);
			return undefined;
		}
		return {
			match,
			command,
			args: val.stringArray(item, "args", `${path}.args`, ["{url}"]),
			timeoutMs: val.int(item, "timeoutMs", `${path}.timeoutMs`, 10000, 500, 120_000),
		};
	});

	const config: GuardConfig = {
		enabled: val.bool(raw, "enabled", "enabled", d.enabled),
		mode: val.enumOf(raw, "mode", "mode", MODES, d.mode),
		maxRewrites: val.int(raw, "maxRewrites", "maxRewrites", d.maxRewrites, 0, 10),
		maxUrls: val.int(raw, "maxUrls", "maxUrls", d.maxUrls, 1, 200),
		skipCodeBlocks: val.bool(raw, "skipCodeBlocks", "skipCodeBlocks", d.skipCodeBlocks),
		bypassDomains: val.stringArray(raw, "bypassDomains", "bypassDomains", d.bypassDomains),
		timeoutMs: val.int(raw, "timeoutMs", "timeoutMs", d.timeoutMs, 1000, 600_000),
		trustContext: val.bool(raw, "trustContext", "trustContext", d.trustContext),
		prefetch: val.bool(raw, "prefetch", "prefetch", d.prefetch),
		unverified: val.enumOf(raw, "unverified", "unverified", UNVERIFIED_POLICIES, d.unverified),
		http: {
			timeoutMs: val.int(h, "timeoutMs", "http.timeoutMs", d.http.timeoutMs, 500, 120_000),
			concurrency: val.int(h, "concurrency", "http.concurrency", d.http.concurrency, 1, 64),
			userAgent: val.nullableString(h, "userAgent", "http.userAgent", d.http.userAgent),
			proxy: val.string(h, "proxy", "http.proxy", d.http.proxy),
			noProxy: val.stringArray(h, "noProxy", "http.noProxy", d.http.noProxy),
			useSystemCa: val.bool(h, "useSystemCa", "http.useSystemCa", d.http.useSystemCa),
		},
		github: {
			enabled: val.bool(gh, "enabled", "github.enabled", d.github.enabled),
			hosts: val.stringArray(gh, "hosts", "github.hosts", d.github.hosts).map((x) => x.toLowerCase()),
		},
		atlassian: {
			enabled: val.bool(at, "enabled", "atlassian.enabled", d.atlassian.enabled),
			sites,
		},
		commands,
		browser: {
			enabled: val.bool(br, "enabled", "browser.enabled", d.browser.enabled),
			hosts: val.stringArray(br, "hosts", "browser.hosts", d.browser.hosts),
			fallback: val.bool(br, "fallback", "browser.fallback", d.browser.fallback),
			executable: val.nullableString(br, "executable", "browser.executable", d.browser.executable),
			profileDir: val.nullableString(br, "profileDir", "browser.profileDir", d.browser.profileDir),
			timeoutMs: val.int(br, "timeoutMs", "browser.timeoutMs", d.browser.timeoutMs, 1000, 120_000),
		},
		grounding: {
			enabled: val.bool(enabledSrc, "enabled", "grounding.enabled", d.grounding.enabled),
			provider: val.nullableString(pick("provider"), "provider", "grounding.provider", d.grounding.provider),
			model: val.nullableString(pick("model"), "model", "grounding.model", d.grounding.model),
			thinking: val.enumOf(gr, "thinking", "grounding.thinking", THINKING_LEVELS, d.grounding.thinking),
			timeoutMs: val.int(pick("timeoutMs"), "timeoutMs", "grounding.timeoutMs", d.grounding.timeoutMs, 1000, 600_000),
			concurrency: val.int(gr, "concurrency", "grounding.concurrency", d.grounding.concurrency, 1, 32),
			maxChars: val.int(gr, "maxChars", "grounding.maxChars", d.grounding.maxChars, 1000, 400_000),
			retryMaxChars: val.int(gr, "retryMaxChars", "grounding.retryMaxChars", d.grounding.retryMaxChars, 0, 800_000),
		},
	};
	return { config, warnings: val.warnings };
}

/** Parses config file text (UTF-8 BOM and CRLF tolerant). Never throws. */
export function parseConfigText(text: string): { config: GuardConfig; warnings: string[] } {
	const stripped = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
	if (stripped.trim() === "") return { config: defaultConfig(), warnings: [] };
	let raw: unknown;
	try {
		raw = JSON.parse(stripped);
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		return { config: defaultConfig(), warnings: [`invalid JSON: ${msg} (using defaults)`] };
	}
	return validateConfig(raw);
}

/** Reads the config file. A missing file yields the defaults without warnings. Never throws. */
export async function loadConfig(path: string): Promise<ConfigLoadResult> {
	let text: string;
	try {
		text = await readFile(path, "utf8");
	} catch (err) {
		const code = (err as NodeJS.ErrnoException)?.code;
		if (code === "ENOENT" || code === "ENOTDIR") {
			return { config: defaultConfig(), warnings: [], found: false };
		}
		const msg = err instanceof Error ? err.message : String(err);
		return { config: defaultConfig(), warnings: [`cannot read ${path}: ${msg} (using defaults)`], found: true };
	}
	return { ...parseConfigText(text), found: true };
}
