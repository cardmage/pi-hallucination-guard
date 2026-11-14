import { homedir } from "node:os";
import { join } from "node:path";
import { defaultConfig } from "../src/config.ts";
import { createDispatcher } from "../src/dispatcher.ts";
import { runCommand } from "../src/exec.ts";
import { Resolvers } from "../src/resolvers/index.ts";
const config = defaultConfig();
const net = createDispatcher(config.http);
const r = new Resolvers({ config, dispatcher: net.dispatcher, exec: runCommand, agentDir: join(homedir(), ".pi", "agent") });
const [url, ...pats] = process.argv.slice(2);
const e = await r.resolve(url!, { signal: new AbortController().signal, wantContent: true });
console.log(e.existence, e.detail, e.title, e.text?.length);
for (const p of pats) {
  const re = new RegExp(p, "gi"); let m; let n = 0;
  while ((m = re.exec(e.text ?? "")) && n++ < 3) console.log(`  [${p}] …${(e.text ?? "").slice(Math.max(0, m.index - 150), m.index + 250).replace(/\n/g, " ⏎ ")}…`);
}
await net.dispatcher.close();
