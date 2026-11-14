/**
 * Shows the passage and source excerpt the stage 2 model would get for one cited URL.
 *
 *   node scripts/excerpt.ts "<answer text containing the URL>" [maxChars]
 */

import { homedir } from "node:os";
import { join } from "node:path";
import { claimFor } from "../src/claims.ts";
import { defaultConfig } from "../src/config.ts";
import { createDispatcher } from "../src/dispatcher.ts";
import { runCommand } from "../src/exec.ts";
import { extractUrls } from "../src/extractor.ts";
import { Resolvers } from "../src/resolvers/index.ts";
import { selectExcerpt } from "../src/text.ts";

const answer = process.argv[2] ?? "";
const maxChars = Number(process.argv[3]) || defaultConfig().grounding.maxChars;
const config = defaultConfig();
const net = createDispatcher(config.http);
const resolvers = new Resolvers({ config, dispatcher: net.dispatcher, exec: runCommand, agentDir: join(homedir(), ".pi", "agent") });
const urls = extractUrls(answer);
for (const u of urls) {
	const claim = claimFor(answer, u, urls);
	const e = await resolvers.resolve(u.url, { signal: new AbortController().signal, wantContent: true });
	console.log(`=== ${u.url} — ${e.existence} (${e.detail}), ${e.text?.length ?? 0} chars`);
	console.log(`--- claim (${claim.kind})\n${claim.passage}`);
	if (!e.text) continue;
	const ex = selectExcerpt(e.text, `${claim.plain} ${e.title ?? ""}`, maxChars);
	console.log(`--- excerpt (${ex.partial ? "PARTIAL" : "COMPLETE"}, ${ex.text.length} chars)\n${ex.text}`);
}
await resolvers.close();
await net.dispatcher.close();
