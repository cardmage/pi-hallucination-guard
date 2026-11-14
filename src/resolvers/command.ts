/**
 * User-defined resolver: runs a program for URLs that only a site-specific tool can read
 * (an MCP client CLI, an SSO-aware fetch script, …).
 *
 * Contract:
 *   exit 0  → the page exists; stdout is its content (text, markdown, HTML, or the JSON below)
 *   exit 4  → the page does not exist
 *   other   → could not tell
 * stdout may be `{"exists": true|false, "title": "…", "text": "…"}` to say all of this explicitly.
 * The URL is passed as an argument (`{url}`) and as `GUARD_URL`; no shell is involved.
 */

import type { Exec } from "../exec.ts";
import { matchesBypass } from "../filter.ts";
import { htmlToText, looksLikeHtml } from "../text.ts";
import type { CommandRule, Evidence } from "../types.ts";
import { MAX_TEXT_CHARS } from "./http.ts";

export const EXIT_MISSING = 4;

export function findCommandRule(url: string, rules: readonly CommandRule[]): CommandRule | undefined {
	return rules.find((r) => matchesBypass(url, r.match));
}

export async function resolveCommand(url: string, rule: CommandRule, exec: Exec, signal: AbortSignal): Promise<Evidence> {
	// A function replacement: a URL may contain `$&` and friends, which a string replacement would expand.
	const args = rule.args.map((a) => a.replaceAll("{url}", () => url));
	const r = await exec(rule.command, args, { timeoutMs: rule.timeoutMs, signal, env: { GUARD_URL: url } });
	const base = { url, via: "command" as const };
	if (r.error) return { ...base, existence: "unknown", detail: `cannot run ${rule.command}: ${r.error}` };
	if (r.timedOut) return { ...base, existence: "unknown", detail: `${rule.command} timed out` };
	if (signal.aborted) return { ...base, existence: "unknown", detail: "aborted" };

	const out = r.stdout.trim();
	if (out.startsWith("{")) {
		try {
			const j = JSON.parse(out) as { exists?: unknown; title?: unknown; text?: unknown };
			if (typeof j.exists === "boolean") {
				const text = typeof j.text === "string" ? j.text.trim() : "";
				return {
					...base,
					existence: j.exists ? "exists" : "missing",
					detail: `${rule.command}: ${j.exists ? "found" : "not found"}`,
					...(typeof j.title === "string" && j.title ? { title: j.title } : {}),
					...(text ? { text: text.slice(0, MAX_TEXT_CHARS) } : {}),
				};
			}
		} catch {
			// Not the JSON form: treat stdout as content.
		}
	}
	if (r.code === EXIT_MISSING) return { ...base, existence: "missing", detail: `${rule.command}: not found (exit ${EXIT_MISSING})` };
	if (r.code !== 0) {
		const why = r.stderr.trim().split("\n")[0]?.slice(0, 160) ?? "";
		return { ...base, existence: "unknown", detail: `${rule.command} exited with ${r.code}${why ? `: ${why}` : ""}` };
	}
	const page = looksLikeHtml(out) ? htmlToText(out) : { title: "", text: out };
	return {
		...base,
		existence: "exists",
		detail: `${rule.command}: found`,
		...(page.title ? { title: page.title } : {}),
		...(page.text ? { text: page.text.slice(0, MAX_TEXT_CHARS) } : {}),
	};
}
