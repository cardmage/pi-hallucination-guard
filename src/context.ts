/**
 * Evidence already in the conversation.
 *
 * A URL the agent read with a tool (web fetch, `gh`, an MCP server for Jira / Confluence, …) was
 * not made up: the tool result vouches for it. This is how sites the guard cannot reach itself —
 * MCP-only, SSO-only — get verified.
 *
 * Matching a citation to a tool call is a heuristic, and tool output is often cut off or filtered.
 * So this evidence can only speak *for* a citation (it exists; the output supports or contradicts
 * the statement) — never show that the page lacks something.
 */

import { CUSTOM_TYPE, canonicalKey, extractUrls, LEGACY_CUSTOM_TYPE, type LooseMessage, textOfContent } from "./extractor.ts";
import { parseAtlassianUrl } from "./resolvers/atlassian.ts";
import { parseGithubUrl } from "./resolvers/github.ts";

export interface ContextHit {
	source: "user" | "tool";
	/**
	 * True when a tool was called *for* this URL (the URL, or its issue key / page id, is in the
	 * call's arguments), so the result is probably that tool's view of the page. False when the URL
	 * merely appears in some tool output (a search result list, a link on another page).
	 */
	fetched: boolean;
	toolName?: string;
	/** The tool result (fetched) or the text around the URL (listed). */
	text?: string;
}

interface ToolCall {
	id: string;
	name: string;
	/** All string values of the arguments, joined. */
	argText: string;
	/** Canonical keys of the URLs in the arguments. */
	urlKeys: Set<string>;
	/** The arguments as written, for shell commands. */
	command: string;
	/** Name of the tool that was really called (MCP adapters take it as an argument). */
	target: string;
}

/** `gh` / `glab` subcommands that write to an item, with the item when it comes first. */
const WRITE_CLI = /\b(?:gh|glab)\s+(?:pr|mr|issue)\s+(?:create|new|edit|update|merge|ready|comment|note|review|close|reopen)\b(?:[ \t]+["']?#?([^\s"';|&]+))?([^\n;|&]*)/gi;
/** `gh api` calls that write: an explicit method, or fields without a method. */
const WRITE_API = /\bgh\s+api\b(?=[^\n;|&]*\s(?:-X\s*|--method[\s=]+)(?:POST|PATCH|PUT)\b|(?![^\n;|&]*\s(?:-X\s*|--method[\s=]+)GET\b)[^\n;|&]*\s(?:-f|-F|--field|--raw-field|--input)\b)[^\n;|&]*/gi;
const ITEM_TOOL = /issue|pull|merge|comment|review|jira|confluence|(?:^|[_-])(?:pr|mr)(?:[_-]|$)/i;
const WRITE_TOOL = /(?:^|[_-])(?:create|update|edit|add|merge|submit|write|transition|close|reopen)(?:[_-]|$)|(?:create|update|edit|add|merge|transition)(?=[A-Z])/;
const READ_TOOL = /(?:^|[_-])(?:get|list|search|read|fetch|find)(?:[_-]|$)/i;
/** A write tool answers with the item it wrote; anything longer may list other items too. */
const MAX_WRITE_RESULT = 2000;

interface ToolResult {
	toolName: string;
	text: string;
	lower: string;
}

/** Shortest tool output that can be a page the tool read. */
const MIN_PAGE_CHARS = 80;
/** Characters that would mean the match is only the beginning of a longer URL. */
const URL_CONTINUES = /[A-Za-z0-9/_%?&=~+@:-]/;
/** Tool output that is an error report even though the tool call "succeeded" (`curl` on a 404). */
const ERRORISH = /^\s*(?:HTTP\/[\d.]+ (?:4\d\d|5\d\d)|(?:error|fatal)\b[^\n]{0,80}\b(?:404|not found)|404:? not found|\{\s*"(?:message|error)"\s*:\s*"not found)/i;

function isGuardMessage(msg: LooseMessage): boolean {
	if (msg.customType === CUSTOM_TYPE || msg.customType === LEGACY_CUSTOM_TYPE) return true;
	const text = textOfContent(msg.content).trimStart();
	return text.startsWith("[pi-hallucination-guard]") || text.startsWith("[pi-guard]");
}

function collectStrings(value: unknown, out: string[], depth = 0): void {
	if (depth > 6) return;
	if (typeof value === "string") out.push(value);
	else if (typeof value === "number") out.push(String(value));
	else if (Array.isArray(value)) for (const v of value) collectStrings(v, out, depth + 1);
	else if (value && typeof value === "object") for (const v of Object.values(value)) collectStrings(v, out, depth + 1);
}

function stringArg(args: unknown, name: string): string {
	const v = args && typeof args === "object" ? (args as Record<string, unknown>)[name] : undefined;
	return typeof v === "string" ? v : "";
}

function hasToken(haystackLower: string, token: string): boolean {
	const t = token.toLowerCase();
	let from = 0;
	for (;;) {
		const at = haystackLower.indexOf(t, from);
		if (at === -1) return false;
		const before = haystackLower[at - 1];
		const after = haystackLower[at + t.length];
		// A bare number is everywhere (`2>&1`, `-n5`, `v1.5`): it only counts as a value of its own.
		const ok = /^\d+$/.test(t)
			? (before === undefined || /[\s"'#/=:(]/.test(before)) && (after === undefined || /[\s"',)/]/.test(after))
			: !(before && /[a-z0-9]/.test(before)) && !(after && /[a-z0-9]/.test(after));
		if (ok) return true;
		from = at + 1;
	}
}

/**
 * Identifiers that name the same resource as the URL in a tool call that takes no URL
 * (`jira_get_issue({ issueKey: "PROJ-12" })`). Each inner list must match completely.
 */
export function identifiersFor(url: string, enterpriseHosts: readonly string[] = []): string[][] {
	let u: URL;
	try {
		u = new URL(url);
	} catch {
		return [];
	}
	const at = parseAtlassianUrl(u, /\.atlassian\.net$/i.test(u.hostname));
	if (at) {
		if (at.product === "jira" && at.kind === "issue") return [[at.key]];
		if (at.product === "confluence" && at.kind === "page" && at.id.length >= 5) return [[at.id]];
		if (at.product === "confluence" && at.kind === "title") return [[at.space, at.title]];
		return [];
	}
	const gh = parseGithubUrl(u, enterpriseHosts)?.target;
	if (!gh) return [];
	switch (gh.kind) {
		case "issue":
			return [[gh.owner, gh.repo, gh.number]];
		case "commit":
			return [[gh.owner, gh.repo, gh.sha.slice(0, 7)]];
		case "contents": {
			// The ref / path split is unknown: accept the path after a one-segment ref.
			const path = gh.segments.slice(1).join("/");
			return path ? [[gh.owner, gh.repo, path]] : [];
		}
		case "release":
			return gh.tag ? [[gh.owner, gh.repo, gh.tag]] : [];
		case "run":
			return [[gh.owner, gh.repo, gh.id]];
		default:
			return [];
	}
}

export class ContextIndex {
	private readonly userKeys = new Set<string>();
	private readonly calls: ToolCall[] = [];
	private readonly results = new Map<string, ToolResult>();
	private readonly orderedResults: ToolResult[] = [];

	private readonly enterpriseHosts: readonly string[];

	/** Indexes `messages[0 .. end)`: everything before the answer being checked. */
	constructor(messages: readonly LooseMessage[], end: number, enterpriseHosts: readonly string[] = []) {
		this.enterpriseHosts = enterpriseHosts;
		for (let i = 0; i < end && i < messages.length; i++) {
			const msg = messages[i];
			if (!msg || isGuardMessage(msg)) continue;
			if (msg.role === "user") {
				for (const u of extractUrls(textOfContent(msg.content), { skipCodeBlocks: false })) this.userKeys.add(u.key);
			} else if (msg.role === "assistant" && Array.isArray(msg.content)) {
				for (const part of msg.content as { type?: unknown; id?: unknown; name?: unknown; arguments?: unknown }[]) {
					if (part?.type !== "toolCall" || typeof part.id !== "string") continue;
					const strings: string[] = [];
					collectStrings(part.arguments, strings);
					const argText = strings.join("\n");
					this.calls.push({
						id: part.id,
						name: typeof part.name === "string" ? part.name : "tool",
						argText: argText.toLowerCase(),
						command: stringArg(part.arguments, "command"),
						target: stringArg(part.arguments, "tool") || (typeof part.name === "string" ? part.name : ""),
						urlKeys: new Set(extractUrls(argText, { skipCodeBlocks: false }).map((x) => x.key)),
					});
				}
			} else if (msg.role === "toolResult") {
				if (msg.isError === true) continue;
				const text = textOfContent(msg.content);
				if (!text.trim()) continue;
				const r: ToolResult = { toolName: typeof msg.toolName === "string" ? msg.toolName : "tool", text, lower: text.toLowerCase() };
				if (typeof msg.toolCallId === "string") this.results.set(msg.toolCallId, r);
				this.orderedResults.push(r);
			}
		}
	}

	/**
	 * True when the agent itself created or changed the issue / pull request behind this URL in this
	 * session (`gh pr create`, `gh pr merge 12`, an MCP `create_pull_request`, …). Only calls that
	 * succeeded count.
	 */
	ownWork(url: string): boolean {
		const key = canonicalKey(url);
		const ids = identifiersFor(url, this.enterpriseHosts);
		const names = (textLower: string) => ids.some((all) => all.every((t) => hasToken(textLower, t)));
		return this.calls.some((call) => {
			const result = this.results.get(call.id);
			if (!result) return false;
			if (call.command) {
				let wrote = false;
				for (const m of call.command.matchAll(WRITE_CLI)) {
					wrote = true;
					const item = m[1] ?? "";
					if (/^https?:/i.test(item) && canonicalKey(item) === key) return true;
					// "gh pr merge 12": the repository is the current one unless -R names another.
					const repo = /\s(?:-R|--repo)[\s=]+["']?([^\s"']+)/.exec(m[2] ?? "")?.[1]?.toLowerCase();
					if (/^\d+$/.test(item) && ids.some((all) => all.length === 3 && all[2] === item && (!repo || repo.endsWith(`${all[0]}/${all[1]}`.toLowerCase())))) return true;
				}
				for (const m of call.command.matchAll(WRITE_API)) if (names(m[0].toLowerCase())) return true;
				// These commands print the address of the item on a line of its own.
				return wrote && result.text.split("\n").some((l) => /^\s*https?:\/\/\S+\s*$/.test(l) && canonicalKey(l.trim()) === key);
			}
			if (!ITEM_TOOL.test(call.target) || !WRITE_TOOL.test(call.target) || READ_TOOL.test(call.target)) return false;
			// The arguments of a "create" call can only name other items (in its body).
			if (!/create/i.test(call.target) && (call.urlKeys.has(key) || names(call.argText))) return true;
			return extractUrls(result.text, { skipCodeBlocks: false })[0]?.key === key || (result.text.length <= MAX_WRITE_RESULT && names(result.lower));
		});
	}

	lookup(url: string): ContextHit | undefined {
		const key = canonicalKey(url);

		// 1. A tool was called for this URL (or for the issue / page it names).
		const ids = identifiersFor(url, this.enterpriseHosts);
		for (let i = this.calls.length - 1; i >= 0; i--) {
			const call = this.calls[i]!;
			const byUrl = call.urlKeys.has(key);
			const byId = !byUrl && ids.some((all) => all.every((t) => hasToken(call.argText, t)));
			if (!byUrl && !byId) continue;
			const result = this.results.get(call.id);
			// A one-line result ("wrote 3 lines", "ok") is not a page that was read.
			if (!result || result.text.length < MIN_PAGE_CHARS || ERRORISH.test(result.text.slice(0, 400))) continue;
			return { source: "tool", fetched: true, toolName: result.toolName, text: result.text };
		}

		// 2. Some tool output mentions the URL.
		const needles = [...new Set([url, key, key.replace(/^https?:\/\//, "")])].map((n) => n.toLowerCase());
		for (let i = this.orderedResults.length - 1; i >= 0; i--) {
			const r = this.orderedResults[i]!;
			for (const needle of needles) {
				let from = 0;
				for (;;) {
					const at = r.lower.indexOf(needle, from);
					if (at === -1) break;
					const next = r.lower[at + needle.length];
					const after = r.lower[at + needle.length + 1];
					const ends = next === undefined || !URL_CONTINUES.test(next) || (next === "/" && (after === undefined || !URL_CONTINUES.test(after)));
					if (ends) {
						const start = Math.max(0, at - 1500);
						const end = Math.min(r.text.length, at + needle.length + 2500);
						return { source: "tool", fetched: false, toolName: r.toolName, text: r.text.slice(start, end) };
					}
					from = at + 1;
				}
			}
		}

		// 3. The user wrote it.
		if (this.userKeys.has(key)) return { source: "user", fetched: false };
		return undefined;
	}
}
