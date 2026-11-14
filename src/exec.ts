/** Runs a program without a shell. URLs come from model output, so they must never reach a shell. */

import { spawn } from "node:child_process";

export interface ExecOptions {
	timeoutMs: number;
	signal?: AbortSignal;
	/** Extra environment variables. */
	env?: Record<string, string>;
	/** Stops reading stdout after this many bytes (the process is killed). */
	maxBytes?: number;
}

export interface ExecResult {
	/** Exit code; `null` when the process did not start or was killed. */
	code: number | null;
	stdout: string;
	stderr: string;
	timedOut: boolean;
	/** Set when the process could not be started. */
	error?: string;
}

export type Exec = (command: string, args: readonly string[], options: ExecOptions) => Promise<ExecResult>;

/** Never throws. */
export const runCommand: Exec = (command, args, options) =>
	new Promise<ExecResult>((resolve) => {
		const maxBytes = options.maxBytes ?? 4 * 1024 * 1024;
		const out: Buffer[] = [];
		const err: Buffer[] = [];
		let outBytes = 0;
		let errBytes = 0;
		let timedOut = false;
		let settled = false;
		let child: ReturnType<typeof spawn>;
		const finish = (r: ExecResult) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			options.signal?.removeEventListener("abort", onAbort);
			resolve(r);
		};
		const result = (code: number | null, error?: string): ExecResult => ({
			code,
			stdout: Buffer.concat(out).toString("utf8"),
			stderr: Buffer.concat(err).toString("utf8"),
			timedOut,
			...(error ? { error } : {}),
		});
		const kill = () => {
			try {
				child.kill();
			} catch {
				// already gone
			}
		};
		const onAbort = () => kill();
		const timer = setTimeout(() => {
			timedOut = true;
			kill();
		}, options.timeoutMs);

		try {
			child = spawn(command, [...args], {
				shell: false,
				windowsHide: true,
				stdio: ["ignore", "pipe", "pipe"],
				env: options.env ? { ...process.env, ...options.env } : process.env,
			});
		} catch (e) {
			finish(result(null, e instanceof Error ? e.message : String(e)));
			return;
		}
		if (options.signal?.aborted) kill();
		else options.signal?.addEventListener("abort", onAbort, { once: true });

		child.stdout?.on("data", (chunk: Buffer) => {
			if (outBytes >= maxBytes) return;
			out.push(outBytes + chunk.length > maxBytes ? chunk.subarray(0, maxBytes - outBytes) : chunk);
			outBytes += chunk.length;
			if (outBytes >= maxBytes) kill();
		});
		child.stderr?.on("data", (chunk: Buffer) => {
			if (errBytes >= 64 * 1024) return;
			err.push(chunk);
			errBytes += chunk.length;
		});
		child.on("error", (e) => finish(result(null, e.message)));
		child.on("close", (code) => finish(result(code)));
	});
