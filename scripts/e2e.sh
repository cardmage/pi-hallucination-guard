#!/usr/bin/env bash
# End-to-end run in the real pi: asks a (weak) model for an answer with source links and prints
# what the guard found. Usage:
#
#   scripts/e2e.sh "<prompt>" [model] [extra pi args…]
#
# The answer goes to stdout, the guard's trace below it: every lookup with the second it finished
# (counted from the first one), then each check.
set -u
prompt="$1"
model="${2:-anthropic/claude-haiku-4-5}"
shift; shift 2>/dev/null || true
trace="$(mktemp)"
# pi is a native Windows program under Git Bash: give it a native path.
command -v cygpath >/dev/null 2>&1 && trace="$(cygpath -w "$trace")"
start=$(date +%s)
MSYS_NO_PATHCONV=1 PI_HALLUCINATION_GUARD_LOG="$trace" pi -p --no-session -ne -nc -e ./ --model "$model" --thinking off "$@" "$prompt" 2>&1 | grep -v '^Warning: No models match'
end=$(date +%s)
echo "--- guard trace (whole run: $((end - start))s)"
node -e '
const lines = require("fs").readFileSync(process.argv[1], "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
if (lines.length === 0) console.log("(no check ran: no URLs in the answer)");
const t0 = lines.length ? Date.parse(lines[0].time) : 0;
const at = (j) => ((Date.parse(j.time) - t0) / 1000).toFixed(1).padStart(5) + "s";
for (const j of lines) {
  if (j.event === "resolve") {
    console.log(`${at(j)} lookup ${j.existence.padEnd(7)} ${String(j.ms).padStart(5)}ms ${j.via.padEnd(10)} ${j.url}`);
  } else {
    console.log(`${at(j)} ${j.action.toUpperCase()} after ${j.ms}ms, judge ${j.model ?? "-"}`);
    for (const f of j.findings) console.log(`         ${f.status.padEnd(11)} ${f.via.padEnd(10)} ${f.url}\n             ${f.reason.slice(0, 200)}`);
    for (const s of j.skipped) console.log(`         skipped     ${s.url} (${s.reason})`);
  }
}' "$trace"
rm -f "$trace"
