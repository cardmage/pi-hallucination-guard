/** Diagnostics: one JSON line per event, appended to the file named by `PI_HALLUCINATION_GUARD_LOG`. */

import { appendFile } from "node:fs/promises";

export function tracing(): boolean {
	return !!process.env.PI_HALLUCINATION_GUARD_LOG;
}

export async function trace(record: Record<string, unknown>): Promise<void> {
	const path = process.env.PI_HALLUCINATION_GUARD_LOG;
	if (!path) return;
	try {
		await appendFile(path, `${JSON.stringify({ time: new Date().toISOString(), ...record })}\n`);
	} catch {
		// Logging must never break a session.
	}
}
