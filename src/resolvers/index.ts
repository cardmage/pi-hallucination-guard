/**
 * Stage 1 router: picks the resolver that can actually see a URL.
 *
 *   command rule → browser host → GitHub API → Jira / Confluence API → plain HTTP
 *   … and the browser again when the result is "login required" (`browser.fallback`).
 */

import { join } from "node:path";
import type { Dispatcher } from "undici";
import type { Exec } from "../exec.ts";
import { canonicalKey } from "../extractor.ts";
import { matchesBypass } from "../filter.ts";
import { Limiter } from "../limiter.ts";
import { trace, tracing } from "../trace.ts";
import type { Evidence, GuardConfig } from "../types.ts";
import { AtlassianResolver, parseAtlassianUrl } from "./atlassian.ts";
import { BrowserResolver } from "./browser.ts";
import { findCommandRule, resolveCommand } from "./command.ts";
import { GithubResolver, parseGithubUrl } from "./github.ts";
import { type HttpOptions, resolveHttp } from "./http.ts";
import { parseKnownUrl, resolveKnown } from "./known.ts";

export interface ResolveOptions {
	signal: AbortSignal;
	wantContent: boolean;
}

export interface ResolversDeps {
	config: GuardConfig;
	dispatcher?: Dispatcher;
	proxyConfigured?: boolean;
	exec: Exec;
	agentDir: string;
	env?: NodeJS.ProcessEnv;
	/** Lift the private-network restriction (tests against local servers). */
	allowPrivate?: boolean;
}

const MAX_CACHE = 300;

function changeable(e: Evidence): boolean {
	return e.existence === "missing" || e.via === "github" || e.via === "jira" || e.via === "confluence";
}

export class Resolvers {
	readonly github: GithubResolver;
	readonly atlassian: AtlassianResolver;
	readonly browser: BrowserResolver;
	private readonly http: Omit<HttpOptions, "signal">;
	private readonly limiter: Limiter;
	private readonly browserLimiter = new Limiter(3);
	/** Decisive results, by canonical URL. */
	private readonly cache = new Map<string, Evidence>();
	private readonly inflight = new Map<string, Promise<Evidence>>();
	/** Raised by {@link forgetChangeable}: a lookup begun before it must not be cached after it. */
	private generation = 0;
	private readonly deps: ResolversDeps;

	constructor(deps: ResolversDeps) {
		this.deps = deps;
		const cfg = deps.config;
		this.http = {
			...(deps.dispatcher ? { dispatcher: deps.dispatcher } : {}),
			timeoutMs: cfg.http.timeoutMs,
			userAgent: cfg.http.userAgent,
			proxyConfigured: deps.proxyConfigured ?? false,
			allowPrivate: (hostname) => deps.allowPrivate === true || this.isConfiguredHost(hostname),
		};
		this.limiter = new Limiter(cfg.http.concurrency);
		this.github = new GithubResolver({
			enterpriseHosts: cfg.github.hosts,
			http: this.http,
			exec: deps.exec,
			web: (url, o) => resolveHttp(url, { ...this.http, signal: o.signal, wantContent: o.wantContent }),
			...(deps.env ? { env: deps.env } : {}),
		});
		this.atlassian = new AtlassianResolver({ sites: cfg.atlassian.sites, http: this.http, ...(deps.env ? { env: deps.env } : {}) });
		this.browser = new BrowserResolver({
			executable: cfg.browser.executable,
			profileDir: cfg.browser.profileDir ?? join(deps.agentDir, "pi-hallucination-guard", "browser"),
			timeoutMs: cfg.browser.timeoutMs,
			allowPrivate: (hostname) => deps.allowPrivate === true || this.isConfiguredHost(hostname),
		});
	}

	/** Hosts the user named in the configuration: the only private-network hosts that may be contacted. */
	private isConfiguredHost(hostname: string): boolean {
		const cfg = this.deps.config;
		const h = hostname.toLowerCase();
		return (
			cfg.github.hosts.includes(h) ||
			this.atlassian.site(h) !== undefined ||
			matchesBypass(h, cfg.browser.hosts) ||
			cfg.commands.some((r) => matchesBypass(h, r.match))
		);
	}

	/**
	 * True when a resolver was set up for this URL's host on purpose. Such URLs are checked even
	 * on private / internal hosts, which are skipped otherwise.
	 */
	hasRoute(url: string): boolean {
		const cfg = this.deps.config;
		let host: string;
		try {
			host = new URL(url).hostname.toLowerCase();
		} catch {
			return false;
		}
		if (findCommandRule(url, cfg.commands)) return true;
		if (cfg.browser.enabled && matchesBypass(url, cfg.browser.hosts)) return true;
		if (cfg.github.enabled && cfg.github.hosts.includes(host)) return true;
		if (cfg.atlassian.enabled && this.atlassian.site(host)) return true;
		return false;
	}

	/** Which resolver would take the URL first (for `/citation-guard status` and logs). */
	route(url: string): string {
		const cfg = this.deps.config;
		let u: URL;
		try {
			u = new URL(url);
		} catch {
			return "http";
		}
		if (findCommandRule(url, cfg.commands)) return "command";
		if (cfg.browser.enabled && matchesBypass(url, cfg.browser.hosts)) return "browser";
		if (cfg.github.enabled && parseGithubUrl(u, cfg.github.hosts)) return "github";
		const at = cfg.atlassian.enabled ? parseAtlassianUrl(u, this.atlassian.isKnownHost(u.hostname)) : undefined;
		if (at) return at.product;
		if (parseKnownUrl(u)) return "api";
		return "http";
	}

	cached(url: string): Evidence | undefined {
		return this.cache.get(canonicalKey(url));
	}

	/** Resolves a URL, sharing work with an identical request already in flight. Never throws. */
	resolve(url: string, opts: ResolveOptions): Promise<Evidence> {
		const key = canonicalKey(url);
		const hit = this.cache.get(key);
		if (hit && (!opts.wantContent || hit.text !== undefined || hit.existence === "missing")) return Promise.resolve({ ...hit, url, ms: 0 });
		const running = this.inflight.get(key);
		if (running) return running.then((e) => ({ ...e, url }));

		const started = Date.now();
		const generation = this.generation;
		// An in-flight request is shared (prefetch + final check), so it must not die with one caller's signal.
		const own = new AbortController();
		const onAbort = () => own.abort();
		opts.signal.addEventListener("abort", onAbort, { once: true });
		if (opts.signal.aborted) own.abort();
		const p = this.limiter
			.run(() => this.dispatch(url, { signal: own.signal, wantContent: opts.wantContent }))
			.catch((err): Evidence => ({ url, existence: "unknown", via: "http", detail: err instanceof Error ? err.message : String(err) }))
			.then((e) => {
				const out = { ...e, ms: Date.now() - started };
				if (tracing()) void trace({ event: "resolve", url, via: e.via, existence: e.existence, detail: e.detail, ms: out.ms });
				if (e.existence !== "unknown" && !e.transient && (generation === this.generation || !changeable(e))) {
					if (this.cache.size >= MAX_CACHE) this.cache.delete(this.cache.keys().next().value as string);
					this.cache.set(key, out);
				}
				return out;
			})
			.finally(() => {
				if (this.inflight.get(key) === p) this.inflight.delete(key);
				opts.signal.removeEventListener("abort", onAbort);
			});
		this.inflight.set(key, p);
		return p;
	}

	private async dispatch(url: string, opts: ResolveOptions): Promise<Evidence> {
		const cfg = this.deps.config;
		let u: URL;
		try {
			u = new URL(url);
		} catch {
			return { url, existence: "unknown", via: "http", detail: "invalid URL" };
		}
		const viaBrowser = () => this.browserLimiter.run(() => this.browser.resolve(url, opts));
		let result: Evidence | undefined;

		const rule = findCommandRule(url, cfg.commands);
		if (rule) {
			result = await resolveCommand(url, rule, this.deps.exec, opts.signal);
			if (result.existence !== "unknown") return result;
		}
		if (cfg.browser.enabled && matchesBypass(url, cfg.browser.hosts)) return viaBrowser();

		const plainHttp = () => resolveHttp(url, { ...this.http, signal: opts.signal, wantContent: opts.wantContent });
		const fromApi =
			(cfg.github.enabled ? await this.github.resolve(u, opts) : undefined) ??
			(cfg.atlassian.enabled ? await this.atlassian.resolve(u, opts) : undefined) ??
			(await resolveKnown(u, this.http, opts));
		result = fromApi ?? result;
		if (!fromApi) {
			const http = await plainHttp();
			// Keep the command's explanation when plain HTTP knows no better.
			result = result && http.existence === "unknown" && !http.authRequired ? result : http;
		}

		// A real browser gets past login walls (with the saved sign-in) and most bot blocks.
		const walled = result!.authRequired || result!.status === 403 || result!.status === 429 || result!.status === 503;
		if (result!.existence === "unknown" && walled && cfg.browser.enabled && cfg.browser.fallback && !opts.signal.aborted) {
			const viaB = await viaBrowser();
			if (viaB.existence !== "unknown" || viaB.authRequired) return viaB;
		}
		return result!;
	}

	/** Fetches the GitHub token ahead of the first check (it costs a process spawn). */
	warmUp(): void {
		if (this.deps.config.github.enabled) void this.github.token("github.com").catch(() => undefined);
	}

	/**
	 * Drops what a tool call or the user may have changed since it was looked up: a pull request that
	 * was open may be merged now, and an address that did not exist may have been created.
	 */
	forgetChangeable(): void {
		this.generation++;
		this.inflight.clear();
		for (const [key, e] of this.cache) if (changeable(e)) this.cache.delete(key);
	}

	clear(): void {
		this.cache.clear();
	}

	async close(): Promise<void> {
		await this.browser.close();
	}
}
