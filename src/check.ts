/**
 * The check itself, independent of pi's event plumbing:
 * extract URLs → stage 1 (existence) → stage 2 (grounding), every URL in parallel.
 */

import { claimFor } from "./claims.ts";
import { ContextIndex } from "./context.ts";
import { type ExtractedUrl, extractUrls, type LooseMessage } from "./extractor.ts";
import { type SkipReason, skipReason } from "./filter.ts";
import type { GroundInput } from "./grounding.ts";
import type { ResolveOptions } from "./resolvers/index.ts";
import type { Evidence, GroundingResult, GuardConfig, UrlFinding } from "./types.ts";

/** Below this, a page has too little text to judge a statement against. */
const MIN_SOURCE_CHARS = 80;

export interface CheckDeps {
	config: GuardConfig;
	resolvers: {
		resolve(url: string, opts: ResolveOptions): Promise<Evidence>;
		hasRoute(url: string): boolean;
	};
	/** Stage 2 judge. Absent = stage 1 only. */
	judge?: (input: GroundInput, signal: AbortSignal) => Promise<GroundingResult>;
	/** Check private / loopback hosts too (tests). */
	allowPrivate?: boolean;
}

export interface CheckReport {
	findings: UrlFinding[];
	skipped: { url: string; reason: SkipReason | "limit" }[];
	ms: number;
	/** True when the overall budget ran out before every URL was done. */
	timedOut: boolean;
}

/** URLs of an answer that must be checked, and the ones left out. */
export function selectUrls(
	answer: string,
	deps: Pick<CheckDeps, "config" | "resolvers" | "allowPrivate">,
): { all: ExtractedUrl[]; candidates: ExtractedUrl[]; skipped: CheckReport["skipped"] } {
	const cfg = deps.config;
	const all = extractUrls(answer, { skipCodeBlocks: cfg.skipCodeBlocks });
	const candidates: ExtractedUrl[] = [];
	const skipped: CheckReport["skipped"] = [];
	for (const u of all) {
		const reason = skipReason(u.url, cfg.bypassDomains);
		// An internal host is skipped unless the user set up a way to read it.
		if (reason === "private" && (deps.allowPrivate || deps.resolvers.hasRoute(u.url))) candidates.push(u);
		else if (reason) skipped.push({ url: u.url, reason });
		else candidates.push(u);
	}
	for (const u of candidates.splice(cfg.maxUrls)) skipped.push({ url: u.url, reason: "limit" });
	return { all, candidates, skipped };
}

function finding(evidence: Evidence, grounding?: GroundingResult): UrlFinding {
	const url = evidence.url;
	if (evidence.existence === "missing") {
		return { url, status: "missing", failed: true, reason: `does not exist: ${evidence.detail}`, evidence };
	}
	if (evidence.existence === "unknown") {
		return { url, status: "unverified", failed: false, reason: `could not verify: ${evidence.detail}`, evidence };
	}
	if (grounding?.verdict === "CONTRADICTED" || grounding?.verdict === "NOT_FOUND" || grounding?.verdict === "UNRELATED") {
		const what = { CONTRADICTED: "the page contradicts this", NOT_FOUND: "the page does not say this", UNRELATED: "the page is not about this" }[grounding.verdict];
		return {
			url,
			status: "unsupported",
			failed: true,
			reason: grounding.detail ? `${what}: ${grounding.detail}` : what,
			evidence,
			grounding,
		};
	}
	return { url, status: "ok", failed: false, reason: evidence.detail, evidence, ...(grounding ? { grounding } : {}) };
}

function fromContext(url: string, hit: { source: "user" | "tool"; fetched?: boolean; toolName?: string; text?: string }): Evidence {
	if (hit.source === "user") return { url, existence: "exists", via: "user", detail: "given by the user" };
	return {
		url,
		existence: "exists",
		via: "context",
		detail: hit.fetched ? `read in this session with ${hit.toolName ?? "a tool"}` : `returned by ${hit.toolName ?? "a tool"} in this session`,
		...(hit.text ? { text: hit.text, partial: true } : {}),
	};
}

/** How long the live page is waited for when the conversation already holds a tool's view of it. */
const LIVE_PAGE_WAIT_MS = 2500;

/**
 * Both stages for one URL of `text`.
 * `speculative` is set while the answer is still streaming: only statements that can no longer
 * change (the URL's own paragraph) are judged then; the verdict is reused by the final check.
 */
async function checkUrl(
	text: string,
	c: ExtractedUrl,
	all: readonly ExtractedUrl[],
	context: ContextIndex | undefined,
	deps: CheckDeps,
	signal: AbortSignal,
	speculative = false,
): Promise<UrlFinding> {
	// What the agent says about a pull request or an issue it has just written is a report of its own work
	// (tests run, comments left, merged), not something cited from the page: only the address is checked.
	const grounding = deps.config.grounding.enabled && deps.judge !== undefined && !context?.ownWork(c.url);
	const hit = context?.lookup(c.url);
	let evidence: Evidence;
	if (hit && !grounding) {
		// Something in the conversation vouches for the URL; with stage 2 off there is nothing more to learn.
		evidence = fromContext(c.url, hit);
	} else {
		// The live page is the better source to judge against: tool output may be cut off, filtered,
		// or belong to a different call than it seems.
		const live = deps.resolvers.resolve(c.url, { signal, wantContent: grounding });
		let resolved: Evidence | undefined;
		if (hit?.fetched) {
			// But a page the agent already read through a tool (an MCP server, gh) is not worth waiting long for.
			let timer: NodeJS.Timeout | undefined;
			const patience = new Promise<undefined>((r) => {
				timer = setTimeout(() => r(undefined), LIVE_PAGE_WAIT_MS);
			});
			resolved = await Promise.race([live, patience]);
			clearTimeout(timer);
			live.catch(() => undefined);
		} else {
			resolved = await live;
		}
		// The conversation outweighs an anonymous 404 or a login wall: the agent did not make this URL up.
		if (hit && (!resolved || resolved.existence !== "exists" || !resolved.text)) evidence = { ...fromContext(c.url, hit), ms: resolved?.ms ?? LIVE_PAGE_WAIT_MS };
		else evidence = resolved!;
	}

	if (!grounding || evidence.existence !== "exists" || !evidence.text || evidence.text.length < MIN_SOURCE_CHARS) return finding(evidence);
	const claim = claimFor(text, c, all);
	if (speculative && claim.kind !== "inline") return finding(evidence);
	const result = await deps.judge!(
		{
			url: c.url,
			claim,
			...(evidence.title ? { title: evidence.title } : {}),
			...(evidence.kind ? { sourceKind: evidence.kind } : {}),
			source: evidence.text,
			...(evidence.partial ? { sourcePartial: true } : {}),
			// Tool output found in the conversation may not even be this page.
			...(evidence.via === "context" ? { sourceFragment: true } : {}),
		},
		signal,
	);
	return finding(evidence, result);
}

/**
 * Checks every URL of `answer`. `messages[0 .. answerIndex)` is the conversation before it.
 * Never throws; a URL whose check fails or runs out of time is reported as unverified.
 */
export async function checkAnswer(
	answer: string,
	messages: readonly LooseMessage[],
	answerIndex: number,
	deps: CheckDeps,
	signal: AbortSignal,
): Promise<CheckReport> {
	const started = Date.now();
	const cfg = deps.config;
	const { all, candidates, skipped } = selectUrls(answer, deps);
	if (candidates.length === 0) return { findings: [], skipped, ms: 0, timedOut: false };

	const context = cfg.trustContext ? new ContextIndex(messages, answerIndex, cfg.github.hosts) : undefined;
	const budget = AbortSignal.timeout(cfg.timeoutMs);
	const combined = AbortSignal.any([signal, budget]);
	const expired = new Promise<"expired">((resolve) => {
		if (combined.aborted) resolve("expired");
		else combined.addEventListener("abort", () => resolve("expired"), { once: true });
	});

	const findings = await Promise.all(
		candidates.map(async (c): Promise<UrlFinding> => {
			const pending = checkUrl(answer, c, all, context, deps, combined).catch(
				(err): UrlFinding =>
					finding({ url: c.url, existence: "unknown", via: "http", detail: err instanceof Error ? err.message : String(err) }),
			);
			const r = await Promise.race([pending, expired]);
			if (r !== "expired") return r;
			return finding({ url: c.url, existence: "unknown", via: "http", detail: signal.aborted ? "aborted" : `not finished within ${cfg.timeoutMs} ms` });
		}),
	);
	return { findings, skipped, ms: Date.now() - started, timedOut: budget.aborted };
}

const ITEM_START = /^\s*(?:[-*+]|\d{1,3}[.)])\s+|^\s*\|/;

/** True when the paragraph / list item holding the URL is complete in `text` (more text follows it). */
export function blockClosed(text: string, c: ExtractedUrl): boolean {
	const lineEnd = text.indexOf("\n", c.index + c.length);
	if (lineEnd === -1) return false;
	const line = text.slice(text.lastIndexOf("\n", c.index) + 1, lineEnd);
	if (ITEM_START.test(line)) {
		const nextEnd = text.indexOf("\n", lineEnd + 1);
		if (nextEnd === -1) return false;
		const next = text.slice(lineEnd + 1, nextEnd);
		// An indented line that is not a new item continues this one.
		return !/^\s{2,}\S/.test(next) || ITEM_START.test(next);
	}
	return text.indexOf("\n\n", c.index + c.length) !== -1;
}

/**
 * Work that can start while the answer is still being written. Call it with the text so far:
 * every complete URL is resolved, and URLs whose paragraph is complete are judged as well.
 * `started` remembers what was begun, so repeated calls are cheap. Results land in the
 * resolver cache and the judge's memo; {@link checkAnswer} then finds them ready.
 */
export function speculate(
	text: string,
	context: ContextIndex | undefined,
	deps: CheckDeps,
	signal: AbortSignal,
	started: { resolved: Set<string>; judged: Set<string> },
): void {
	const { all, candidates } = selectUrls(text, deps);
	for (const c of candidates) {
		// The last URL may still be growing.
		if (c.index + c.length >= text.length - 1) continue;
		if (blockClosed(text, c)) {
			if (started.judged.has(c.key)) continue;
			started.judged.add(c.key);
			started.resolved.add(c.key);
			void checkUrl(text, c, all, context, deps, signal, true).catch(() => undefined);
		} else if (!started.resolved.has(c.key)) {
			started.resolved.add(c.key);
			void deps.resolvers.resolve(c.url, { signal, wantContent: deps.config.grounding.enabled && deps.judge !== undefined }).catch(() => undefined);
		}
	}
}
