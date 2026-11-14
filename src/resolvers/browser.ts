/**
 * Browser resolver: drives Chrome / Edge over the DevTools protocol with a dedicated profile.
 *
 * The profile keeps cookies, so a site that needs an interactive login (SSO, MFA) is logged
 * into once with `login()` — a visible window — and read headlessly afterwards.
 * No dependency: the browser is a child process and the protocol runs over Node's WebSocket.
 */

import { type ChildProcess, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { isPrivateOrLocal } from "../filter.ts";
import type { Evidence } from "../types.ts";
import { classifyStatus, isLoginRedirect, isSoft404, MAX_TEXT_CHARS } from "./http.ts";

/** Standard install locations, most common first. */
export function findBrowser(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string | undefined {
	const candidates: string[] = [];
	if (platform === "win32") {
		for (const root of [env.PROGRAMFILES, env["PROGRAMFILES(X86)"], env.LOCALAPPDATA]) {
			if (!root) continue;
			candidates.push(join(root, "Google", "Chrome", "Application", "chrome.exe"), join(root, "Microsoft", "Edge", "Application", "msedge.exe"));
		}
	} else if (platform === "darwin") {
		candidates.push(
			"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
			"/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
			"/Applications/Chromium.app/Contents/MacOS/Chromium",
		);
	} else {
		candidates.push(
			"/usr/bin/google-chrome",
			"/usr/bin/google-chrome-stable",
			"/usr/bin/chromium",
			"/usr/bin/chromium-browser",
			"/usr/bin/microsoft-edge",
			"/snap/bin/chromium",
		);
	}
	return candidates.find((c) => existsSync(c));
}

interface CdpMessage {
	id?: number;
	method?: string;
	params?: Record<string, unknown>;
	result?: Record<string, unknown>;
	error?: { message?: string };
	sessionId?: string;
}

/** Minimal DevTools protocol client over one WebSocket. */
class Cdp {
	private nextId = 1;
	private readonly pending = new Map<number, { resolve: (v: Record<string, unknown>) => void; reject: (e: Error) => void }>();
	private readonly listeners = new Set<(m: CdpMessage) => void>();
	closed = false;
	private readonly ws: WebSocket;

	private constructor(ws: WebSocket) {
		this.ws = ws;
		ws.addEventListener("message", (ev) => {
			let msg: CdpMessage;
			try {
				msg = JSON.parse(typeof ev.data === "string" ? ev.data : String(ev.data)) as CdpMessage;
			} catch {
				return;
			}
			if (msg.id !== undefined) {
				const p = this.pending.get(msg.id);
				if (!p) return;
				this.pending.delete(msg.id);
				if (msg.error) p.reject(new Error(msg.error.message ?? "CDP error"));
				else p.resolve(msg.result ?? {});
				return;
			}
			for (const l of this.listeners) l(msg);
		});
		const onClose = () => {
			this.closed = true;
			for (const p of this.pending.values()) p.reject(new Error("browser connection closed"));
			this.pending.clear();
		};
		ws.addEventListener("close", onClose);
		ws.addEventListener("error", onClose);
	}

	static connect(url: string, timeoutMs: number): Promise<Cdp> {
		return new Promise((resolve, reject) => {
			const ws = new WebSocket(url);
			const timer = setTimeout(() => {
				ws.close();
				reject(new Error("timeout connecting to the browser"));
			}, timeoutMs);
			ws.addEventListener("open", () => {
				clearTimeout(timer);
				resolve(new Cdp(ws));
			});
			ws.addEventListener("error", () => {
				clearTimeout(timer);
				reject(new Error("cannot connect to the browser"));
			});
		});
	}

	send(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<Record<string, unknown>> {
		if (this.closed) return Promise.reject(new Error("browser connection closed"));
		const id = this.nextId++;
		return new Promise((resolve, reject) => {
			this.pending.set(id, { resolve, reject });
			this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
		});
	}

	on(listener: (m: CdpMessage) => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	close(): void {
		try {
			this.ws.close();
		} catch {
			// ignore
		}
	}
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export interface BrowserResolverOptions {
	executable: string | null;
	profileDir: string;
	timeoutMs: number;
	/** With this set, a page that ends up on a private-network host is only read if the callback admits the host. */
	allowPrivate?: (hostname: string) => boolean;
	/** Extra browser flags (tests). */
	extraArgs?: string[];
}

/** Script run in the page: title, final URL, readable text and whether a password field is shown. */
const READ_PAGE = `(() => {
  const root = document.querySelector('main, article, [role=main], #main-content, #content') || document.body;
  const text = (root && root.innerText && root.innerText.length > 200 ? root.innerText : (document.body ? document.body.innerText : '')) || '';
  return JSON.stringify({
    title: document.title || '',
    url: location.href,
    text: text.slice(0, ${MAX_TEXT_CHARS}),
    password: !!document.querySelector('input[type=password]'),
  });
})()`;

export class BrowserResolver {
	private child: ChildProcess | undefined;
	private cdp: Promise<Cdp> | undefined;
	private idleTimer: NodeJS.Timeout | undefined;
	private loginActive = false;
	private readonly o: BrowserResolverOptions;

	constructor(o: BrowserResolverOptions) {
		this.o = o;
	}

	get executable(): string | undefined {
		return this.o.executable ?? findBrowser();
	}

	private async launch(): Promise<Cdp> {
		const exe = this.executable;
		if (!exe) throw new Error("no Chrome or Edge found (set browser.executable)");
		if (this.loginActive) throw new Error("the login window is open; close it first");
		await mkdir(this.o.profileDir, { recursive: true });
		const portFile = join(this.o.profileDir, "DevToolsActivePort");
		await rm(portFile, { force: true });
		const child = spawn(
			exe,
			[
				"--headless=new",
				"--remote-debugging-port=0",
				`--user-data-dir=${this.o.profileDir}`,
				"--no-first-run",
				"--no-default-browser-check",
				"--disable-gpu",
				"--window-size=1280,900",
				...(this.o.extraArgs ?? []),
				"about:blank",
			],
			{ stdio: "ignore", windowsHide: true },
		);
		this.child = child;
		child.on("exit", () => {
			if (this.child === child) {
				this.child = undefined;
				this.cdp = undefined;
			}
		});
		child.on("error", () => {});

		const deadline = Date.now() + 15000;
		for (;;) {
			if (child.exitCode !== null) throw new Error("the browser exited at startup (is the profile in use by another browser?)");
			try {
				const [port, path] = (await readFile(portFile, "utf8")).trim().split("\n");
				if (port && path) return await Cdp.connect(`ws://127.0.0.1:${port.trim()}${path.trim()}`, 5000);
			} catch {
				// Not written yet.
			}
			if (Date.now() > deadline) {
				child.kill();
				throw new Error("the browser did not start in time");
			}
			await sleep(100);
		}
	}

	private connection(): Promise<Cdp> {
		if (!this.cdp) {
			const p = this.launch();
			this.cdp = p;
			p.catch(() => {
				if (this.cdp === p) this.cdp = undefined;
			});
		}
		return this.cdp;
	}

	private touch(): void {
		if (this.idleTimer) clearTimeout(this.idleTimer);
		// Do not keep a browser around for a session that stopped citing URLs.
		this.idleTimer = setTimeout(() => void this.close(), 120_000);
		this.idleTimer.unref();
	}

	/** Loads the URL in a fresh tab and reads the rendered page. Never throws. */
	async resolve(url: string, opts: { signal: AbortSignal; wantContent: boolean }): Promise<Evidence> {
		const base = { url, via: "browser" as const };
		let cdp: Cdp;
		try {
			cdp = await this.connection();
			if (cdp.closed) {
				this.cdp = undefined;
				cdp = await this.connection();
			}
		} catch (err) {
			return { ...base, existence: "unknown", detail: `browser: ${err instanceof Error ? err.message : String(err)}` };
		}
		this.touch();

		let targetId: string | undefined;
		let off: (() => void) | undefined;
		try {
			targetId = String((await cdp.send("Target.createTarget", { url: "about:blank" })).targetId);
			const sessionId = String((await cdp.send("Target.attachToTarget", { targetId, flatten: true })).sessionId);
			let status: number | undefined;
			let loaded = false;
			let mainFrame: string | undefined;
			off = cdp.on((m) => {
				if (m.sessionId !== sessionId) return;
				if (m.method === "Network.responseReceived" && m.params?.type === "Document") {
					const frame = String(m.params.frameId ?? "");
					if (!mainFrame || frame === mainFrame) status = Number((m.params.response as { status?: number } | undefined)?.status);
				} else if (m.method === "Page.loadEventFired") loaded = true;
			});
			await cdp.send("Network.enable", {}, sessionId);
			await cdp.send("Page.enable", {}, sessionId);
			const nav = await cdp.send("Page.navigate", { url }, sessionId);
			mainFrame = String(nav.frameId ?? "");
			if (typeof nav.errorText === "string" && nav.errorText) {
				const dns = /ERR_NAME_NOT_RESOLVED/.test(nav.errorText);
				return { ...base, existence: dns ? "missing" : "unknown", detail: dns ? "DNS: host not found" : `browser: ${nav.errorText}` };
			}

			const deadline = Date.now() + this.o.timeoutMs;
			while (!loaded && Date.now() < deadline && !opts.signal.aborted) await sleep(50);
			if (opts.signal.aborted) return { ...base, existence: "unknown", detail: "aborted" };

			// Single-page apps fill in after `load`: wait until the text stops growing.
			const read = async () => {
				const r = await cdp.send("Runtime.evaluate", { expression: READ_PAGE, returnByValue: true }, sessionId);
				return JSON.parse(String((r.result as { value?: string } | undefined)?.value ?? "{}")) as {
					title?: string;
					url?: string;
					text?: string;
					password?: boolean;
				};
			};
			let page = await read();
			const settleUntil = Math.min(deadline, Date.now() + 3000);
			let stable = 0;
			while (Date.now() < settleUntil && stable < 2 && !opts.signal.aborted) {
				await sleep(250);
				const next = await read();
				stable = (next.text?.length ?? 0) === (page.text?.length ?? 0) && next.url === page.url ? stable + 1 : 0;
				page = next;
			}

			const text = (page.text ?? "").trim();
			const title = page.title ?? "";
			const httpStatus = status ?? (loaded ? 200 : undefined);
			if (httpStatus === undefined) return { ...base, existence: "unknown", detail: "browser: page did not load in time" };
			const existence = classifyStatus(httpStatus);
			const common = { ...base, status: httpStatus };
			let finalUrl: URL | undefined;
			try {
				finalUrl = new URL(page.url ?? url);
			} catch {
				finalUrl = undefined;
			}
			// Like a redirect over plain HTTP: a public URL must not be a way to read an internal page.
			if (finalUrl && this.o.allowPrivate && isPrivateOrLocal(finalUrl.hostname) && !this.o.allowPrivate(finalUrl.hostname)) {
				return { ...common, existence: "unknown", detail: `not read: ended on the private host ${finalUrl.hostname}` };
			}
			const onLogin = (finalUrl && isLoginRedirect(new URL(url), finalUrl)) || (page.password === true && text.length < 3000);
			if (httpStatus === 401 || onLogin) {
				return { ...common, existence: "unknown", authRequired: true, detail: `login required — run /citation-guard login ${new URL(url).origin}` };
			}
			if (existence !== "exists") return { ...common, existence, detail: `HTTP ${httpStatus} (browser)` };
			if (isSoft404(title, text)) return { ...common, existence: "missing", detail: `the page says "${title.slice(0, 80)}" (soft 404)` };
			return {
				...common,
				existence: "exists",
				detail: `HTTP ${httpStatus} (browser)`,
				...(title ? { title } : {}),
				...(text && opts.wantContent ? { text } : {}),
			};
		} catch (err) {
			return { ...base, existence: "unknown", detail: `browser: ${err instanceof Error ? err.message : String(err)}` };
		} finally {
			off?.();
			if (targetId) cdp.send("Target.closeTarget", { targetId }).catch(() => {});
		}
	}

	/**
	 * Opens a visible browser window on the guard's profile so the user can log in.
	 * Resolves when the window is closed. The cookies stay in the profile.
	 */
	async login(url: string): Promise<void> {
		const exe = this.executable;
		if (!exe) throw new Error("no Chrome or Edge found (set browser.executable)");
		await this.close();
		await mkdir(this.o.profileDir, { recursive: true });
		this.loginActive = true;
		try {
			await new Promise<void>((resolve, reject) => {
				const child = spawn(exe, [`--user-data-dir=${this.o.profileDir}`, "--no-first-run", "--no-default-browser-check", "--new-window", url], {
					stdio: "ignore",
				});
				child.on("error", reject);
				child.on("exit", () => resolve());
			});
		} finally {
			this.loginActive = false;
		}
	}

	/** Stops the headless browser. Idempotent. */
	async close(): Promise<void> {
		if (this.idleTimer) clearTimeout(this.idleTimer);
		this.idleTimer = undefined;
		const pending = this.cdp;
		const child = this.child;
		this.cdp = undefined;
		this.child = undefined;
		if (pending) {
			try {
				const cdp = await pending;
				await Promise.race([cdp.send("Browser.close"), sleep(1500)]).catch(() => {});
				cdp.close();
			} catch {
				// never connected
			}
		}
		if (child && child.exitCode === null) {
			const exited = new Promise<void>((r) => child.once("exit", () => r()));
			await Promise.race([exited, sleep(2000)]);
			if (child.exitCode === null) child.kill();
		}
	}
}
