/** Shared configuration and result types for pi-hallucination-guard. */

export const MODES = ["rewrite", "warn"] as const;
export type Mode = (typeof MODES)[number];

export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type ThinkingSetting = (typeof THINKING_LEVELS)[number];

/** What to do with URLs that need a login the guard does not have. */
export const UNVERIFIED_POLICIES = ["pass", "warn", "agent"] as const;
export type UnverifiedPolicy = (typeof UNVERIFIED_POLICIES)[number];

export interface HttpConfig {
	timeoutMs: number;
	concurrency: number;
	/** `null` = browser-like default user agent. */
	userAgent: string | null;
	/** `"env"` | `"none"` | proxy URL (`http://`, `https://`, `socks5://`). */
	proxy: string;
	/** Hosts that bypass `proxy` when it is a URL. */
	noProxy: string[];
	useSystemCa: boolean;
}

export interface GithubConfig {
	enabled: boolean;
	/** GitHub Enterprise Server hosts (`github.com` is always included). */
	hosts: string[];
}

export interface AtlassianSite {
	/** Host name, e.g. `mycorp.atlassian.net` or `wiki.corp.com`. */
	host: string;
	/** Account email for Atlassian Cloud (Basic auth). Omit for a Server/Data Center PAT (Bearer). */
	email: string | null;
	/** Name of the environment variable that holds the API token / PAT. */
	tokenEnv: string | null;
}

export interface AtlassianConfig {
	enabled: boolean;
	sites: AtlassianSite[];
}

export interface CommandRule {
	/** Host / path patterns (same syntax as `bypassDomains`). */
	match: string[];
	command: string;
	/** Arguments; `{url}` is replaced with the URL. */
	args: string[];
	timeoutMs: number;
}

export interface BrowserConfig {
	enabled: boolean;
	/** Hosts always resolved through the browser (same syntax as `bypassDomains`). */
	hosts: string[];
	/** Also use the browser when another resolver reports that a login is required. */
	fallback: boolean;
	/** Chrome / Edge executable. `null` = auto-detect. */
	executable: string | null;
	/** Profile directory that keeps the login cookies. `null` = `<agentDir>/pi-hallucination-guard/browser`. */
	profileDir: string | null;
	timeoutMs: number;
}

export interface GroundingConfig {
	/** Stage 2: check that the cited page supports the statement it is cited for. */
	enabled: boolean;
	/** `null` = pick the cheapest fast model that is available (see `model.ts`). */
	provider: string | null;
	model: string | null;
	thinking: ThinkingSetting;
	timeoutMs: number;
	concurrency: number;
	/** Source characters sent to the model on the first pass. */
	maxChars: number;
	/** Source characters sent when a negative verdict is checked a second time. 0 = never ask twice. */
	retryMaxChars: number;
}

export interface GuardConfig {
	enabled: boolean;
	mode: Mode;
	maxRewrites: number;
	maxUrls: number;
	skipCodeBlocks: boolean;
	bypassDomains: string[];
	/** Budget for one whole check. When it runs out, unfinished URLs pass. */
	timeoutMs: number;
	/** URLs that the user or a tool result already showed in this session count as existing. */
	trustContext: boolean;
	/** Start resolving URLs while the answer is still streaming. */
	prefetch: boolean;
	unverified: UnverifiedPolicy;
	http: HttpConfig;
	github: GithubConfig;
	atlassian: AtlassianConfig;
	commands: CommandRule[];
	browser: BrowserConfig;
	grounding: GroundingConfig;
}

// ---------------------------------------------------------------------------
// Stage 1: existence
// ---------------------------------------------------------------------------

export type Existence = "exists" | "missing" | "unknown";

export type ResolverId = "context" | "user" | "http" | "github" | "jira" | "confluence" | "command" | "browser";

/** What a resolver learned about one URL. */
export interface Evidence {
	url: string;
	existence: Existence;
	via: ResolverId;
	/** Short human-readable detail: `HTTP 404`, `GitHub API 404`, `login required`, … */
	detail: string;
	status?: number;
	/** The page exists or may exist, but reading it needs credentials the guard lacks. */
	authRequired?: boolean;
	title?: string;
	/** The page is a tracker item with a state of its own, which an answer may link to just to say it was filed. */
	kind?: "issue" | "pull request";
	/** Readable page text, when the resolver fetched it. */
	text?: string;
	/** `text` is not the whole page (a search-result snippet, a cut-off body, an API view without all comments). */
	partial?: boolean;
	/** The result depends on a passing condition (a stalled connection, DNS): not cached. */
	transient?: boolean;
	ms?: number;
}

// ---------------------------------------------------------------------------
// Stage 2: grounding
// ---------------------------------------------------------------------------

/**
 * - `SUPPORTED`: the page states or implies the cited statement.
 * - `CONTRADICTED`: the page says something else.
 * - `NOT_FOUND`: the page is on topic but does not contain the cited detail.
 * - `UNRELATED`: the page is about something else, or is an error / login page.
 * - `UNKNOWN`: could not be judged. Passes.
 */
export type GroundingVerdict = "SUPPORTED" | "CONTRADICTED" | "NOT_FOUND" | "UNRELATED" | "UNKNOWN";

export interface GroundingResult {
	verdict: GroundingVerdict;
	/** For negative verdicts: which statement is unsupported and what the source says instead. */
	detail: string;
	/** The passage of the page the judge based its verdict on. */
	quote?: string;
	/** `provider/model` that judged it. */
	model?: string;
	/** Number of model calls (2 when "not found" in an excerpt was re-checked against more of the page; 0 when reused). */
	passes?: number;
	ms?: number;
}

// ---------------------------------------------------------------------------
// Combined
// ---------------------------------------------------------------------------

export type FindingStatus =
	/** Exists, and the page supports the statement (or grounding was not possible / not enabled). */
	| "ok"
	/** Stage 1 failed: the URL does not exist. */
	| "missing"
	/** Stage 2 failed: the page exists but does not support the statement. */
	| "unsupported"
	/** Could not be checked (login required, blocked, timeout). Never fails on its own. */
	| "unverified";

export interface UrlFinding {
	url: string;
	status: FindingStatus;
	/** True for `missing` and `unsupported`. */
	failed: boolean;
	/** One-line explanation for the user and the agent. */
	reason: string;
	evidence: Evidence;
	grounding?: GroundingResult;
}
