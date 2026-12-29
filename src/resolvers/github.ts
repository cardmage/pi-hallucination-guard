/**
 * GitHub resolver. Uses the REST API with the token of the `gh` CLI (or `GH_TOKEN` / `GITHUB_TOKEN`),
 * so private repositories and GitHub Enterprise Server work where an anonymous GET sees a 404.
 * Falls back to spawning `gh api` when the API cannot be reached directly.
 */

import type { Exec } from "../exec.ts";
import type { Evidence } from "../types.ts";
import { type HttpOptions, httpGet, MAX_TEXT_CHARS } from "./http.ts";

/** First path segments on github.com that are site pages, not accounts. */
const RESERVED = new Set(
	"about account advisories apps blog codespaces collections contact copilot customer-stories dashboard discussions education enterprise enterprises events explore features gist github-copilot issues join login logout marketplace mobile new nonprofit notifications open-source organizations pricing pulls readme resources search security sessions settings signup site solutions sponsors stars team topics trending user-attachments users watching".split(
		" ",
	),
);

export type GithubTarget =
	| { kind: "account"; name: string; org?: boolean }
	| { kind: "repo"; owner: string; repo: string }
	| { kind: "contents"; owner: string; repo: string; segments: string[]; dirOk: boolean }
	| { kind: "issue"; owner: string; repo: string; number: string }
	| { kind: "commit"; owner: string; repo: string; sha: string }
	| { kind: "release"; owner: string; repo: string; tag?: string }
	| { kind: "tags"; owner: string; repo: string }
	| { kind: "run"; owner: string; repo: string; id: string }
	| { kind: "gist"; id: string }
	/** A page type without an API (wiki, discussions, …): only the repository can be checked. */
	| { kind: "repoPage"; owner: string; repo: string };

const NAME = /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/;
const REPO = /^[A-Za-z0-9._-]+$/;

function decodeSegments(pathname: string): string[] | undefined {
	try {
		return pathname
			.split("/")
			.filter((s) => s !== "")
			.map((s) => decodeURIComponent(s));
	} catch {
		return undefined;
	}
}

/** Maps a GitHub web URL to what must be looked up. `apiHost` is `github.com` or the Enterprise host. */
export function parseGithubUrl(u: URL, enterpriseHosts: readonly string[] = []): { apiHost: string; target: GithubTarget } | undefined {
	const host = u.hostname.toLowerCase();
	let segs = decodeSegments(u.pathname);
	if (!segs) return undefined;
	let apiHost: string;
	let gist = false;
	let raw = false;
	if (host === "github.com" || host === "www.github.com") apiHost = "github.com";
	else if (host === "gist.github.com") {
		apiHost = "github.com";
		gist = true;
	} else if (host === "raw.githubusercontent.com") {
		apiHost = "github.com";
		raw = true;
	} else if (enterpriseHosts.includes(host)) {
		apiHost = host;
		if (segs[0] === "gist") {
			gist = true;
			segs = segs.slice(1);
		} else if (segs[0] === "raw") {
			raw = true;
			segs = segs.slice(1);
		}
	} else return undefined;

	if (gist) {
		const id = segs[segs.length > 1 ? 1 : 0];
		return id && /^[0-9a-f]{6,}$/i.test(id) ? { apiHost, target: { kind: "gist", id } } : undefined;
	}
	if (raw) {
		const [owner, repo, ...rest] = segs;
		if (!owner || !repo || rest.length < 2) return undefined;
		// raw.githubusercontent.com/o/r/refs/heads/<branch>/<path> is the long form of /o/r/<branch>/<path>.
		const segments = rest[0] === "refs" && (rest[1] === "heads" || rest[1] === "tags") ? rest.slice(2) : rest;
		return { apiHost, target: { kind: "contents", owner, repo, segments, dirOk: false } };
	}

	const [owner, repoRaw, section, ...rest] = segs;
	if (!owner) return undefined;
	if (owner === "orgs" && repoRaw && NAME.test(repoRaw)) return { apiHost, target: { kind: "account", name: repoRaw, org: true } };
	if (RESERVED.has(owner.toLowerCase()) || !NAME.test(owner)) return undefined;
	if (!repoRaw) return { apiHost, target: { kind: "account", name: owner } };
	const repo = repoRaw.replace(/\.git$/, "");
	if (!REPO.test(repo)) return undefined;
	const base = { owner, repo };
	if (!section) return { apiHost, target: { kind: "repo", ...base } };

	switch (section) {
		case "blob":
		case "raw":
		case "blame":
		case "edit":
			return rest.length >= 2 ? { apiHost, target: { kind: "contents", ...base, segments: rest, dirOk: false } } : undefined;
		case "tree":
		case "commits":
			return rest.length >= 1 ? { apiHost, target: { kind: "contents", ...base, segments: rest, dirOk: true } } : { apiHost, target: { kind: "repo", ...base } };
		case "issues":
		case "pull":
			if (rest[0] && /^\d+$/.test(rest[0])) return { apiHost, target: { kind: "issue", ...base, number: rest[0] } };
			return { apiHost, target: { kind: "repo", ...base } };
		case "commit":
			return rest[0] && /^[0-9a-f]{4,40}$/i.test(rest[0]) ? { apiHost, target: { kind: "commit", ...base, sha: rest[0] } } : undefined;
		case "releases":
			if (rest[0] === "tag" && rest[1]) return { apiHost, target: { kind: "release", ...base, tag: rest.slice(1).join("/") } };
			if (rest[0] === "download") return { apiHost, target: { kind: "repoPage", ...base } };
			return { apiHost, target: { kind: "release", ...base } };
		case "tags":
			return { apiHost, target: { kind: "tags", ...base } };
		case "actions":
			if (rest[0] === "runs" && rest[1] && /^\d+$/.test(rest[1])) return { apiHost, target: { kind: "run", ...base, id: rest[1] } };
			return { apiHost, target: { kind: "repo", ...base } };
		case "pulls":
		case "branches":
		case "security":
		case "pulse":
		case "graphs":
		case "network":
		case "stargazers":
		case "forks":
		case "watchers":
		case "contributors":
		case "labels":
		case "milestones":
		case "projects":
		case "settings":
			return { apiHost, target: { kind: "repo", ...base } };
		default:
			return { apiHost, target: { kind: "repoPage", ...base } };
	}
}

export interface GithubResolverOptions {
	enterpriseHosts: readonly string[];
	/** Overrides the REST API base URL of every host (tests). */
	apiBase?: string;
	http: Omit<HttpOptions, "signal">;
	exec: Exec;
	/** Plain request for the web page of a URL, used to confirm a 404 from the API. */
	web?: (url: string, opts: { signal: AbortSignal; wantContent: boolean }) => Promise<Evidence>;
	env?: NodeJS.ProcessEnv;
}

interface ApiResponse {
	status: number;
	body: string;
	rateLimited?: boolean;
}

type Json = Record<string, unknown>;

function asObj(v: unknown): Json {
	return v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : {};
}
function str(v: unknown): string {
	return typeof v === "string" ? v : typeof v === "number" || typeof v === "boolean" ? String(v) : "";
}
function parse(body: string): unknown {
	try {
		return JSON.parse(body);
	} catch {
		return undefined;
	}
}
function lines(...parts: (string | false | undefined)[]): string {
	return parts.filter((p): p is string => typeof p === "string" && p !== "").join("\n");
}

export class GithubResolver {
	private readonly tokens = new Map<string, Promise<string | undefined>>();
	private readonly env: NodeJS.ProcessEnv;
	private readonly o: GithubResolverOptions;

	constructor(o: GithubResolverOptions) {
		this.o = o;
		this.env = o.env ?? process.env;
	}

	/** Token for a host: environment first, then `gh auth token`. Cached for the session. */
	token(apiHost: string): Promise<string | undefined> {
		let t = this.tokens.get(apiHost);
		if (!t) {
			t = this.loadToken(apiHost);
			this.tokens.set(apiHost, t);
		}
		return t;
	}

	private async loadToken(apiHost: string): Promise<string | undefined> {
		const fromEnv =
			apiHost === "github.com"
				? this.env.GH_TOKEN || this.env.GITHUB_TOKEN
				: this.env.GH_ENTERPRISE_TOKEN || this.env.GITHUB_ENTERPRISE_TOKEN;
		if (fromEnv) return fromEnv.trim();
		const r = await this.o.exec("gh", ["auth", "token", "--hostname", apiHost], { timeoutMs: 5000 });
		const token = r.code === 0 ? r.stdout.trim() : "";
		return token || undefined;
	}

	private apiBase(apiHost: string): string {
		if (this.o.apiBase) return this.o.apiBase;
		return apiHost === "github.com" ? "https://api.github.com" : `https://${apiHost}/api/v3`;
	}

	private async api(apiHost: string, token: string, endpoint: string, signal: AbortSignal, rawContent = false): Promise<ApiResponse> {
		const accept = rawContent ? "application/vnd.github.raw+json" : "application/vnd.github+json";
		try {
			const res = await httpGet(`${this.apiBase(apiHost)}/${endpoint}`, {
				...this.o.http,
				signal,
				readBody: true,
				headers: { authorization: `Bearer ${token}`, accept, "x-github-api-version": "2022-11-28" },
			});
			const rateLimited = (res.status === 403 || res.status === 429) && res.headers.get("x-ratelimit-remaining") === "0";
			return { status: res.status, body: res.body ?? "", ...(rateLimited ? { rateLimited } : {}) };
		} catch (err) {
			if (signal.aborted) throw err;
			// The API host is unreachable from here (odd proxy setup): let gh do the request.
			const r = await this.o.exec("gh", ["api", "--hostname", apiHost, "-i", "-H", `Accept: ${accept}`, endpoint], {
				timeoutMs: this.o.http.timeoutMs,
				signal,
			});
			const m = /^HTTP\/[\d.]+ (\d{3})/.exec(r.stdout);
			if (!m) throw err;
			const split = r.stdout.search(/\r?\n\r?\n/);
			return { status: Number(m[1]), body: split === -1 ? "" : r.stdout.slice(split).trimStart() };
		}
	}

	/** Returns `undefined` when the URL is not a GitHub URL this resolver understands, or no token is available. */
	async resolve(u: URL, opts: { signal: AbortSignal; wantContent: boolean }): Promise<Evidence | undefined> {
		// Which API call a GitHub URL corresponds to is a guess (site pages look like repositories, a tag
		// may have no release, a ref may contain slashes). Before a 404 from the API counts as "missing",
		// the web page itself is asked — once, however many code paths want to know.
		let webPage: Promise<Evidence | undefined> | undefined;
		const web = (): Promise<Evidence | undefined> => {
			webPage ??= this.o.web ? this.o.web(u.href, opts).catch(() => undefined) : Promise.resolve(undefined);
			return webPage;
		};
		const found = await this.lookup(u, opts, web);
		if (found?.existence !== "missing") return found;
		const page = await web();
		return page?.existence === "exists" ? page : found;
	}

	private async lookup(u: URL, opts: { signal: AbortSignal; wantContent: boolean }, web: () => Promise<Evidence | undefined>): Promise<Evidence | undefined> {
		const parsed = parseGithubUrl(u, this.o.enterpriseHosts);
		if (!parsed) return undefined;
		const token = await this.token(parsed.apiHost);
		if (!token) return undefined;
		const url = u.href;
		const call = (endpoint: string, rawContent = false) => this.api(parsed.apiHost, token, endpoint, opts.signal, rawContent);
		const t = parsed.target;
		const enc = encodeURIComponent;
		try {
			switch (t.kind) {
				case "account": {
					const r = await call(`${t.org ? "orgs" : "users"}/${enc(t.name)}`);
					return this.finish(url, r, (j) => ({
						title: `${str(j.login)} (${str(j.type) || "account"})`,
						text: lines(`GitHub ${str(j.type) || "account"}: ${str(j.login)}`, str(j.name), str(j.bio) || str(j.description), str(j.company), str(j.blog)),
					}));
				}
				case "repo": {
					const repoPath = `repos/${enc(t.owner)}/${enc(t.repo)}`;
					const [r, readme] = await Promise.all([call(repoPath), opts.wantContent ? call(`${repoPath}/readme`, true) : undefined]);
					return this.finish(url, r, (j) => ({
						title: str(j.full_name),
						text: lines(
							`GitHub repository ${str(j.full_name)}`,
							str(j.description),
							`Stars: ${str(j.stargazers_count)} · Forks: ${str(j.forks_count)} · Language: ${str(j.language)} · License: ${str(asObj(j.license).spdx_id)}`,
							`Default branch: ${str(j.default_branch)} · Archived: ${str(j.archived)} · Last push: ${str(j.pushed_at)}`,
							Array.isArray(j.topics) && j.topics.length ? `Topics: ${j.topics.join(", ")}` : "",
							str(j.homepage) ? `Homepage: ${str(j.homepage)}` : "",
							readme && readme.status === 200 ? `\nREADME:\n${readme.body}` : "",
						),
					}));
				}
				case "contents":
					return await this.contents(url, t, call, web);
				case "issue": {
					const issuePath = `repos/${enc(t.owner)}/${enc(t.repo)}/issues/${t.number}`;
					const [r, comments] = await Promise.all([call(issuePath), opts.wantContent ? call(`${issuePath}/comments?per_page=30`) : undefined]);
					return this.finish(url, r, (j) => {
						const pr = asObj(j.pull_request);
						const isPr = "pull_request" in j;
						const state = isPr && pr.merged_at ? `merged (${str(pr.merged_at)})` : `${str(j.state)}${j.state_reason ? ` (${str(j.state_reason)})` : ""}`;
						const labels = Array.isArray(j.labels) ? j.labels.map((l) => str(asObj(l).name)).filter(Boolean) : [];
						const commentList = comments?.status === 200 ? (parse(comments.body) as unknown[]) : [];
						return {
							// An issue with all of its comments is the whole page; a pull request also has a diff and reviews.
							complete: !isPr && opts.wantContent && Number(j.comments ?? 0) <= 30,
							kind: isPr ? "pull request" : "issue",
							title: `${isPr ? "PR" : "Issue"} #${str(j.number)}: ${str(j.title)}`,
							text: lines(
								`${isPr ? "Pull request" : "Issue"} #${str(j.number)} in ${t.owner}/${t.repo}: ${str(j.title)}`,
								`State: ${state} · Author: ${str(asObj(j.user).login)} · Created: ${str(j.created_at)} · Comments: ${str(j.comments)}${isPr ? " (code reviews, review comments, CI checks and the diff are not shown here)" : ""}`,
								labels.length ? `Labels: ${labels.join(", ")}` : "",
								"",
								str(j.body),
								...(Array.isArray(commentList)
									? commentList.map((c) => `\nComment by ${str(asObj(asObj(c).user).login)} (${str(asObj(c).created_at)}):\n${str(asObj(c).body)}`)
									: []),
							),
						};
					});
				}
				case "commit": {
					const r = await call(`repos/${enc(t.owner)}/${enc(t.repo)}/commits/${enc(t.sha)}`);
					return this.finish(url, r, (j) => {
						const c = asObj(j.commit);
						const files = Array.isArray(j.files) ? j.files.map((f) => `${str(asObj(f).status)} ${str(asObj(f).filename)} (+${str(asObj(f).additions)} -${str(asObj(f).deletions)})`) : [];
						return {
							title: `Commit ${str(j.sha).slice(0, 10)}: ${str(c.message).split("\n")[0]}`,
							text: lines(
								`Commit ${str(j.sha)} in ${t.owner}/${t.repo}`,
								`Author: ${str(asObj(c.author).name)} · Date: ${str(asObj(c.author).date)}`,
								"",
								str(c.message),
								files.length ? `\nFiles changed:\n${files.join("\n")}` : "",
							),
						};
					});
				}
				case "release": {
					const base = `repos/${enc(t.owner)}/${enc(t.repo)}/releases`;
					if (t.tag && t.tag !== "latest") {
						const r = await call(`${base}/tags/${enc(t.tag)}`);
						return this.finish(url, r, (j) => ({ title: `Release ${str(j.tag_name)}: ${str(j.name)}`, text: renderRelease(j), complete: true }));
					}
					const r = await call(t.tag === "latest" ? `${base}/latest` : `${base}?per_page=10`);
					return this.finish(url, r, (j, all) => ({
						title: `Releases of ${t.owner}/${t.repo}`,
						text: Array.isArray(all) ? all.map((x) => renderRelease(asObj(x)).slice(0, 3000)).join("\n\n") : renderRelease(j),
					}));
				}
				case "tags": {
					const r = await call(`repos/${enc(t.owner)}/${enc(t.repo)}/tags?per_page=50`);
					return this.finish(url, r, (_j, all) => ({
						title: `Tags of ${t.owner}/${t.repo}`,
						text: Array.isArray(all) ? `Tags: ${all.map((x) => str(asObj(x).name)).join(", ")}` : "",
					}));
				}
				case "run": {
					const r = await call(`repos/${enc(t.owner)}/${enc(t.repo)}/actions/runs/${t.id}`);
					return this.finish(url, r, (j) => ({
						title: `Workflow run ${str(j.id)}: ${str(j.name)}`,
						text: lines(
							`GitHub Actions run ${str(j.id)} in ${t.owner}/${t.repo}: ${str(j.name)} — ${str(j.display_title)}`,
							`Status: ${str(j.status)} · Conclusion: ${str(j.conclusion)} · Branch: ${str(j.head_branch)} · Event: ${str(j.event)} · Started: ${str(j.run_started_at)}`,
						),
					}));
				}
				case "gist": {
					const r = await call(`gists/${enc(t.id)}`);
					return this.finish(url, r, (j) => ({
						title: `Gist: ${str(j.description) || t.id}`,
						text: lines(
							str(j.description),
							...Object.values(asObj(j.files)).map((f) => `\nFile ${str(asObj(f).filename)}:\n${str(asObj(f).content)}`),
						),
					}));
				}
				case "repoPage": {
					const r = await call(`repos/${enc(t.owner)}/${enc(t.repo)}`);
					if (r.status === 404) return this.finish(url, r, () => ({ title: "", text: "" }));
					if (r.status !== 200) return this.finish(url, r, () => ({ title: "", text: "" }));
					// The repository exists. A public one can be read like any web page; a private page has no API.
					if (asObj(parse(r.body)).private === false) return undefined;
					return { url, existence: "unknown", via: "github", detail: "private repository page without an API", authRequired: true };
				}
			}
		} catch (err) {
			return { url, existence: "unknown", via: "github", detail: opts.signal.aborted ? "aborted" : `GitHub API unreachable: ${err instanceof Error ? err.message : String(err)}` };
		}
	}

	/** Files and directories: the ref may contain slashes, so the split between ref and path is tried from the left. */
	private async contents(
		url: string,
		t: Extract<GithubTarget, { kind: "contents" }>,
		call: (endpoint: string, rawContent?: boolean) => Promise<ApiResponse>,
		web: () => Promise<Evidence | undefined>,
	): Promise<Evidence> {
		const enc = encodeURIComponent;
		const attempt = (refLen: number): Promise<ApiResponse> => {
			const ref = t.segments.slice(0, refLen).join("/");
			const path = t.segments.slice(refLen).map(enc).join("/");
			return call(`repos/${enc(t.owner)}/${enc(t.repo)}/contents/${path}?ref=${enc(ref)}`, true);
		};
		// A file needs at least one path segment; a directory URL may be only a ref.
		const maxRefLen = Math.min(t.dirOk ? t.segments.length : t.segments.length - 1, 4);
		let r = await attempt(1);
		if (r.status === 404 && maxRefLen > 1) {
			// The web page is asked at the same time, so a file that really is missing costs one more round trip, not two.
			void web();
			const others = await Promise.all(Array.from({ length: maxRefLen - 1 }, (_, i) => attempt(i + 2)));
			r = others.find((x) => x.status === 200) ?? r;
		}
		const name = t.segments.slice(1).join("/") || t.segments[0]!;
		return this.finish(url, r, (_j, all) => {
			if (Array.isArray(all)) {
				return {
					complete: true,
					title: `${t.owner}/${t.repo}: ${name}/`,
					text: `Directory ${name} in ${t.owner}/${t.repo}:\n${all.map((e) => `${str(asObj(e).type)} ${str(asObj(e).path)}`).join("\n")}`,
				};
			}
			return { title: `${t.owner}/${t.repo}: ${name}`, text: r.body, complete: true };
		});
	}

	/**
	 * `render` turns the API answer into page text. Most API answers show less than the web page
	 * (no diff, no file list, only the first comments), so the text counts as partial unless
	 * `render` says it is `complete`.
	 */
	private finish(url: string, r: ApiResponse, render: (obj: Json, parsed: unknown) => { title: string; text: string; complete?: boolean; kind?: Evidence["kind"] }): Evidence {
		const base = { url, via: "github" as const, status: r.status };
		if (r.status === 200) {
			const parsed = parse(r.body);
			const page = render(asObj(parsed), parsed);
			return {
				...base,
				existence: "exists",
				detail: "GitHub API 200",
				...(page.title ? { title: page.title } : {}),
				...(page.kind ? { kind: page.kind } : {}),
				...(page.text ? { text: page.text.slice(0, MAX_TEXT_CHARS) } : {}),
				...(page.complete && page.text.length <= MAX_TEXT_CHARS ? {} : { partial: true }),
			};
		}
		if (r.status === 404 || r.status === 410) {
			return { ...base, existence: "missing", detail: `GitHub API ${r.status} (not found, or not visible to the gh account)` };
		}
		if (r.status === 401) return { ...base, existence: "unknown", detail: "GitHub token rejected (run `gh auth login`)", authRequired: true };
		if (r.rateLimited) return { ...base, existence: "unknown", detail: "GitHub API rate limit reached" };
		return { ...base, existence: "unknown", detail: `GitHub API ${r.status}` };
	}
}

function renderRelease(j: Json): string {
	return lines(
		`Release ${str(j.tag_name)}${str(j.name) && str(j.name) !== str(j.tag_name) ? ` — ${str(j.name)}` : ""}`,
		`Published: ${str(j.published_at)}${j.prerelease ? " (pre-release)" : ""}`,
		str(j.body),
	);
}
