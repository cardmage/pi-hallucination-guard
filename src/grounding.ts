/**
 * Stage 2: does the cited page support the statement it is cited for?
 *
 * One small model call per URL, run in parallel. The model sees the passage of the answer with
 * the citation marked, and the parts of the page most relevant to that passage.
 */

import { createHash } from "node:crypto";
import type { Api, AssistantMessage, Model, UserMessage } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { CITED, type Claim, OTHER } from "./claims.ts";
import { Limiter } from "./limiter.ts";
import { selectExcerpt } from "./text.ts";
import type { GroundingConfig, GroundingResult, GroundingVerdict } from "./types.ts";

export const SYSTEM_PROMPT = `You verify citations. You get a PASSAGE from an AI assistant's answer in which one citation is marked ${CITED}, and the content of the cited page (SOURCE). Decide whether SOURCE backs up what PASSAGE attributes to ${CITED}.

Judge only the statement(s) the ${CITED} marker is attached to: normally the sentence, list item or table row that contains it. Ignore statements attached to ${OTHER} citations and statements with no citation.

Work in this order, and write the JSON fields in this order:
1. "quote": the part of SOURCE that speaks to the cited statement, copied verbatim (at most 30 words). Empty if there is none.
2. "compare": one sentence (at most 30 words) saying how the statement and the quote agree or differ, detail by detail: numbers, dates, versions, names, options, defaults, steps, causes, conclusions.
3. "verdict": the verdict that follows from your comparison.

Verdicts:
- SUPPORTED: SOURCE states or clearly implies the cited statement(s). Paraphrase, summary and translation into another language all count. Also SUPPORTED: the citation is only a pointer ("see the docs", "official site", an entry in a list of sources) and SOURCE is the page it is described as.
  Exception: words the passage presents as a direct quotation of the page (in quotation marks) must actually appear in SOURCE, give or take trivial differences. A "quotation" that only resembles what SOURCE says is NOT_FOUND, or CONTRADICTED if SOURCE says otherwise.
- CONTRADICTED: SOURCE speaks to the statement and says something different (another number, date, version, name, behaviour, status, …).
- NOT_FOUND: SOURCE is about the right subject, but the specific cited detail appears nowhere in it.
- UNRELATED: SOURCE has real content, but about a different subject than the cited statement.
- UNKNOWN: SOURCE cannot be judged: it is too short or garbled, or it is not the page content at all (a login or cookie wall, an "enable JavaScript" shell, an error page, a placeholder).

SOURCE may be a PARTIAL view of the page ("[…]" marks omitted text). Judge what is visible; NOT_FOUND then means "not in the visible part".
Be strict about specifics and lenient about wording. Use only SOURCE, never your own knowledge of the topic.

Answer with one line of JSON and nothing else:
{"quote":"…","compare":"…","verdict":"SUPPORTED|CONTRADICTED|NOT_FOUND|UNRELATED|UNKNOWN"}`;

const QUOTED = /"([^"\n]{20,400})"|“([^”\n]{20,400})”|「([^」\n]{12,400})」/g;

function normalizeForQuote(s: string): string {
	return s
		.toLowerCase()
		.replace(/[‘’`]/g, "'")
		.replace(/[“”]/g, '"')
		.replace(/\s+/g, " ")
		.trim();
}

/**
 * Whether words the passage puts in quotation marks occur word for word in the page. Finding a
 * sentence in a long page is string search, not judgement: the judge is told the result instead of
 * being asked to look. With `sourceIsWhole` unset, only hits are reported (a miss proves nothing).
 */
export function quoteCheck(passage: string, source: string, sourceIsWhole: boolean): string {
	const quotes = [...passage.matchAll(QUOTED)].map((m) => (m[1] ?? m[2] ?? m[3])!.trim()).slice(0, 4);
	if (quotes.length === 0) return "";
	const haystack = normalizeForQuote(source);
	const lines: string[] = [];
	for (const q of quotes) {
		const needle = normalizeForQuote(q).replace(/[.,;:!?…]+$/, "");
		if (haystack.includes(needle)) lines.push(`- "${q}" — occurs word for word in the page.`);
		else if (sourceIsWhole) lines.push(`- "${q}" — does NOT occur word for word anywhere in the page. Unless PASSAGE is quoting in translation, the page does not say this.`);
	}
	return lines.length > 0 ? ["", "Exact-match check of the text PASSAGE puts in quotation marks, done by string search over the whole page:", ...lines].join("\n") : "";
}

/**
 * Told to the judge when the cited page is an issue or a pull request. An answer often links one
 * only to say that it was just filed, and the state line of a new item ("open", no comments) then
 * reads like a contradiction of "filed". Kept out of the system prompt so that the judging of
 * every other kind of page stays exactly as it was measured.
 */
export function itemNote(kind: GroundInput["sourceKind"]): string {
	if (!kind) return "";
	return [
		"",
		`SOURCE is ${kind === "issue" ? "an issue" : "a pull request"}. If the cited statement only announces that it was filed, opened or created ("issue filed: …", "PR opened: …", "이슈 등록했습니다: …"), it is SUPPORTED when SOURCE fits what the passage says the item is about: a newly created item is normally open and has no comments yet. Anything the passage says about its state or its content is checked as usual.`,
	].join("\n");
}

/** Added to the prompt when a negative verdict is checked a second time. */
function secondOpinion(first: Parsed): string {
	return [
		"",
		`A first reviewer answered ${first.verdict}${first.detail ? `: ${first.detail}` : ""}`,
		"First reviewers often overlook a passage that does support the statement, or judge a statement the marked citation is not attached to. Read SOURCE again and give your own verdict.",
	].join("\n");
}

const VERDICTS: readonly GroundingVerdict[] = ["SUPPORTED", "CONTRADICTED", "NOT_FOUND", "UNRELATED", "UNKNOWN"];
/** Names other models and older prompts use for the same verdicts. */
const ALIASES: Record<string, GroundingVerdict> = { NOT_SUPPORTED: "NOT_FOUND", ABSENT: "NOT_FOUND", REFUTED: "CONTRADICTED", CONTRADICTS: "CONTRADICTED" };

export interface GroundInput {
	url: string;
	claim: Claim;
	title?: string;
	/** The page is an issue or a pull request (see {@link itemNote}). */
	sourceKind?: "issue" | "pull request";
	/** Full readable text of the page. */
	source: string;
	/** The text is not the whole page (a cut-off body, an API view without every comment). */
	sourcePartial?: boolean;
	/** The text is tool output found in the conversation: it may be a piece of the page, or not this page at all. */
	sourceFragment?: boolean;
}

export function buildPrompt(input: GroundInput, excerpt: string, partial: boolean, note = ""): string {
	return [
		`URL: ${input.url}`,
		"",
		"PASSAGE:",
		'"""',
		input.claim.passage,
		'"""',
		"",
		`SOURCE (${partial ? "PARTIAL" : "COMPLETE"})${input.title ? ` — page title: ${input.title.slice(0, 200)}` : ""}:`,
		'"""',
		excerpt,
		'"""',
		...(note ? [note] : []),
	].join("\n");
}

type Parsed = { verdict: GroundingVerdict; detail: string; quote?: string };

function toVerdict(raw: string): GroundingVerdict | undefined {
	const v = raw.trim().toUpperCase().replace(/[\s-]+/g, "_");
	if ((VERDICTS as readonly string[]).includes(v)) return v as GroundingVerdict;
	return ALIASES[v];
}

/** Reads the verdict from the model output. Tolerates code fences, prose around the JSON, and cut-off JSON. */
export function parseVerdict(text: string): Parsed {
	const body = text.replace(/```(?:json)?/gi, "");
	const start = body.indexOf("{");
	const end = body.lastIndexOf("}");
	if (start !== -1 && end > start) {
		try {
			const j = JSON.parse(body.slice(start, end + 1)) as { verdict?: unknown; compare?: unknown; detail?: unknown; reason?: unknown; quote?: unknown };
			const v = typeof j.verdict === "string" ? toVerdict(j.verdict) : undefined;
			if (v) {
				const detail = [j.compare, j.detail, j.reason].find((x): x is string => typeof x === "string") ?? "";
				const quote = typeof j.quote === "string" ? j.quote.trim().slice(0, 400) : "";
				return { verdict: v, detail: detail.trim().slice(0, 400), ...(quote ? { quote } : {}) };
			}
		} catch {
			// fall through to the field scan
		}
	}
	// Broken JSON (an unescaped quote, a cut-off answer): the verdict field is still readable.
	const field = /"verdict"\s*:\s*"([A-Za-z_ -]+)"/.exec(body);
	const fromField = field ? toVerdict(field[1]!) : undefined;
	if (fromField) {
		const detail = /"(?:compare|detail)"\s*:\s*"((?:[^"\\]|\\.)*)/.exec(body)?.[1] ?? "";
		return { verdict: fromField, detail: detail.slice(0, 400) };
	}
	// Longest names first: "NOT_FOUND" and "UNRELATED" must not be read as part of something else.
	const word = /\b(NOT[_ ]FOUND|NOT[_ ]SUPPORTED|CONTRADICTED|UNRELATED|UNKNOWN|SUPPORTED)\b/.exec(body);
	const fromWord = word ? toVerdict(word[1]!) : undefined;
	if (fromWord) return { verdict: fromWord, detail: "" };
	return { verdict: "UNKNOWN", detail: "unparseable judge output" };
}

function textOf(msg: AssistantMessage): string {
	return msg.content
		.filter((c): c is { type: "text"; text: string } => c.type === "text")
		.map((c) => c.text)
		.join("\n");
}

export interface GrounderOptions {
	model: Model<Api> | undefined;
	registry: Pick<ExtensionContext["modelRegistry"], "streamSimple">;
	config: GroundingConfig;
}

const JUDGE_FAILED = "judge failed";
const MAX_MEMO = 500;
/** After a provider failure (rate limit, outage, timeout) the judge is left alone for this long. */
const COOL_DOWN_MS = 30_000;

export class Grounder {
	/** First error of the session, reported once by the caller. */
	lastError: string | undefined;
	private readonly o: GrounderOptions;
	/** Verdicts by (URL, passage, page): the same citation is judged once, also across a rewrite. */
	private readonly memo = new Map<string, Promise<GroundingResult>>();
	private readonly limiter: Limiter;
	private coolDownUntil = 0;

	constructor(o: GrounderOptions) {
		this.o = o;
		this.limiter = new Limiter(o.config.concurrency);
	}

	get modelLabel(): string {
		return this.o.model ? `${this.o.model.provider}/${this.o.model.id}` : "none";
	}

	/**
	 * Judges one citation. Never throws: failures yield UNKNOWN, which passes.
	 * Identical requests share one model call, so judging can start while the answer is still streaming.
	 */
	judge(input: GroundInput, signal: AbortSignal): Promise<GroundingResult> {
		const key = `${input.url}\n${input.claim.passage}\n${createHash("sha1").update(input.source).digest("hex")}`;
		const known = this.memo.get(key);
		if (known) return known.then((r) => ({ ...r, passes: 0, ms: 0 }));
		const p = this.run(input, signal);
		this.memo.set(key, p);
		if (this.memo.size > MAX_MEMO) this.memo.delete(this.memo.keys().next().value as string);
		// A failed or cancelled call must not stick.
		void p.then((r) => {
			if (r.detail === JUDGE_FAILED && this.memo.get(key) === p) this.memo.delete(key);
		});
		return p;
	}

	private async run(input: GroundInput, signal: AbortSignal): Promise<GroundingResult> {
		const started = Date.now();
		const cfg = this.o.config;
		if (!this.o.model) return { verdict: "UNKNOWN", detail: "no model available for grounding" };

		const query = `${input.claim.plain} ${input.title ?? ""}`;
		const first = selectExcerpt(input.source, query, cfg.maxChars);
		// What a verdict cannot be trusted for: an incomplete page cannot show that something is absent,
		// and stray tool output cannot show what the page is about.
		const incomplete = input.sourcePartial === true || input.sourceFragment === true;
		const moot = (v: GroundingVerdict) => (v === "NOT_FOUND" && incomplete) || (v === "UNRELATED" && input.sourceFragment === true);
		const notes = itemNote(input.sourceKind) + quoteCheck(input.claim.passage, input.source, !incomplete);
		let result = await this.call(input, first.text, first.partial || incomplete, signal, notes);
		let passes = 1;
		if (moot(result.verdict)) return { verdict: "UNKNOWN", detail: "only part of the page was available", model: this.modelLabel, passes, ms: Date.now() - started };

		// A false alarm costs a rewrite and may remove a correct citation, so a negative verdict needs a
		// second opinion — on a larger part of the page when the first look was partial.
		const negative = result.verdict === "CONTRADICTED" || result.verdict === "NOT_FOUND" || result.verdict === "UNRELATED";
		const unseen = result.verdict === "UNKNOWN" && first.partial && result.detail !== JUDGE_FAILED;
		if ((negative || unseen) && cfg.retryMaxChars > 0 && !signal.aborted) {
			const second = first.partial && cfg.retryMaxChars > cfg.maxChars ? selectExcerpt(input.source, query, cfg.retryMaxChars) : first;
			const again = await this.call(input, second.text, second.partial || incomplete, signal, notes + (negative ? secondOpinion(result) : ""));
			passes = 2;
			// No second opinion (provider failure): an unconfirmed negative does not stand.
			result = again.detail === JUDGE_FAILED && negative ? { verdict: "UNKNOWN", detail: "could not be confirmed" } : again;
		}
		if (moot(result.verdict)) result = { verdict: "UNKNOWN", detail: "only part of the page was available" };
		return { ...result, model: this.modelLabel, passes, ms: Date.now() - started };
	}

	private call(input: GroundInput, excerpt: string, partial: boolean, signal: AbortSignal, note = ""): Promise<Parsed> {
		return this.limiter.run(() => this.request(input, excerpt, partial, signal, note));
	}

	private async request(input: GroundInput, excerpt: string, partial: boolean, signal: AbortSignal, note: string): Promise<Parsed> {
		// A provider that just failed is not asked again right away: the remaining citations pass unjudged
		// instead of each waiting for its own timeout.
		if (Date.now() < this.coolDownUntil) return { verdict: "UNKNOWN", detail: JUDGE_FAILED };
		const model = this.o.model!;
		const cfg = this.o.config;
		const timeout = AbortSignal.timeout(cfg.timeoutMs);
		const combined = AbortSignal.any([signal, timeout]);
		const userMessage: UserMessage = {
			role: "user",
			content: [{ type: "text", text: buildPrompt(input, excerpt, partial, note) }],
			timestamp: Date.now(),
		};
		const reasoning = cfg.thinking !== "off" && model.reasoning ? cfg.thinking : undefined;
		let onAbort: (() => void) | undefined;
		try {
			const stream = this.o.registry.streamSimple(
				model,
				{ systemPrompt: SYSTEM_PROMPT, messages: [userMessage] },
				{
					...(reasoning ? { reasoning } : {}),
					signal: combined,
					timeoutMs: cfg.timeoutMs,
					// Fail fast: a check that waits out a rate limit is worse than a citation that passes unjudged.
					maxRetries: 0,
					maxRetryDelayMs: 1000,
					// The answer is one short JSON line, but the verdict comes last: a cut-off answer has none.
					// Thinking, when enabled, needs room of its own.
					maxTokens: reasoning ? 2048 : 512,
				},
			);
			// stream.result() does not observe the abort signal promptly on every provider.
			const aborted = new Promise<never>((_, reject) => {
				if (combined.aborted) {
					reject(combined.reason);
					return;
				}
				onAbort = () => reject(combined.reason);
				combined.addEventListener("abort", onAbort, { once: true });
			});
			aborted.catch(() => {});
			const msg = await Promise.race([stream.result(), aborted]);
			if (msg.stopReason === "error" || msg.stopReason === "aborted") {
				return this.fail(msg.stopReason === "aborted" ? (timeout.aborted ? "timeout" : "aborted") : (msg.errorMessage ?? "provider error"));
			}
			return parseVerdict(textOf(msg));
		} catch (err) {
			if (timeout.aborted) return this.fail("timeout");
			if (signal.aborted) return this.fail("aborted");
			return this.fail(err instanceof Error ? err.message : String(err));
		} finally {
			if (onAbort) combined.removeEventListener("abort", onAbort);
		}
	}

	private fail(why: string): Parsed {
		if (why !== "aborted") {
			this.lastError ??= `grounding model ${this.modelLabel}: ${why}`;
			this.coolDownUntil = Date.now() + COOL_DOWN_MS;
		}
		return { verdict: "UNKNOWN", detail: JUDGE_FAILED };
	}
}
