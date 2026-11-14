/**
 * Stage 1 by hand: resolves URLs with the real resolvers and prints what each one found.
 *
 *   node scripts/resolve.ts <url> [<url> …]
 *
 * Environment:
 *   SHOW_TEXT=<n>   also print the first n characters of the page text
 *   FIND=<regex>    also print every place the page text matches (case-insensitive), with context
 *
 * Uses `~/.pi/agent/pi-hallucination-guard.json` when it exists.
 */

import { homedir } from "node:os";
import { join } from "node:path";
import { getConfigPath, loadConfig } from "../src/config.ts";
import { createDispatcher } from "../src/dispatcher.ts";
import { runCommand } from "../src/exec.ts";
import { Resolvers } from "../src/resolvers/index.ts";

const urls = process.argv.slice(2);
if (urls.length === 0) {
	console.error("usage: node scripts/resolve.ts <url> [<url> …]");
	process.exit(2);
}

const agentDir = process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
const { config, warnings } = await loadConfig(getConfigPath(agentDir));
for (const w of warnings) console.error(`config: ${w}`);
const net = createDispatcher(config.http);
const resolvers = new Resolvers({ config, dispatcher: net.dispatcher, proxyConfigured: net.proxyConfigured, exec: runCommand, agentDir });

const started = Date.now();
const results = await Promise.all(urls.map((url) => resolvers.resolve(url, { signal: new AbortController().signal, wantContent: true })));
for (const r of results) {
	const text = r.text ? ` · ${r.text.length} chars${r.partial ? " (partial)" : ""}` : "";
	console.log(`${r.existence.padEnd(7)} ${String(r.ms ?? 0).padStart(5)}ms  ${r.via.padEnd(10)} ${r.url}`);
	console.log(`        ${r.detail}${r.authRequired ? " [login]" : ""}${r.title ? ` · "${r.title.slice(0, 70)}"` : ""}${text}`);
	if (process.env.SHOW_TEXT && r.text) console.log(r.text.slice(0, Number(process.env.SHOW_TEXT) || 600).replace(/^/gm, "        | "));
	if (process.env.FIND && r.text) {
		const re = new RegExp(process.env.FIND, "gi");
		let shown = 0;
		for (let m = re.exec(r.text); m && shown < 6; m = re.exec(r.text), shown++) {
			const from = Math.max(0, m.index - 160);
			console.log(`        » …${r.text.slice(from, m.index + m[0].length + 260).replace(/\n/g, " ⏎ ")}…`);
			if (m[0].length === 0) re.lastIndex++;
		}
		if (shown === 0) console.log(`        » no match for /${process.env.FIND}/`);
	}
}
console.log(`total ${Date.now() - started}ms`);
await resolvers.close();
await net.dispatcher.close();
