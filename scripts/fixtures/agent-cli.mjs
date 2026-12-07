import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";

const args = process.argv.slice(2);
const value = (...flags) => { const index = args.findIndex(arg => flags.includes(arg)); return index < 0 ? undefined : args[index + 1]; };
const claude = args.includes("--print");
const sessionId = value("resume", "--resume", "--session-id") || crypto.randomUUID();
const model = value("-m", "--model");
let input = "";
process.stdin.setEncoding("utf8");
for await (const chunk of process.stdin) input += chunk;
fs.appendFileSync(path.join(process.cwd(), "fixture-calls.jsonl"), JSON.stringify({ pid: process.pid, sessionId, args, input }) + "\n");
const emit = event => process.stdout.write(JSON.stringify(event) + "\n");
emit(claude ? { type: "system", session_id: sessionId } : { type: "thread.started", thread_id: sessionId });
if (model === "hang") {
  const child = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { windowsHide: true, stdio: "ignore" });
  fs.writeFileSync(path.join(process.cwd(), "fixture-child.pid"), String(child.pid));
  await new Promise(() => {});
}
if (model === "slow") await new Promise(resolve => setTimeout(resolve, 2300));
if (model === "slow-long") await new Promise(resolve => setTimeout(resolve, 15000));
if (model === "error") { process.stderr.write("fixture provider failed\n"); process.exit(1); }
if (model === "warning" || model === "warning-nonzero") {
  emit({ type: "item.completed", item: { id: "item_0", type: "error", message: "Codex is ignoring 1 unrecognized configuration setting: notice.suppress_unstable_features_warning is ignored" } });
}
if (model === "telemetry") {
  process.stderr.write("fixture provider stderr activity\n");
  emit({ type: "item.started", item: { type: "command_execution", id: "fixture-tool", command: "inspect", aggregated_output: "" } });
  emit({ type: "item.updated", item: { type: "command_execution", id: "fixture-tool", aggregated_output: "partial output" } });
  emit({ type: "item.completed", item: { type: "command_execution", id: "fixture-tool", aggregated_output: "partial output\ndone", exit_code: 0 } });
}
if (model === "telemetry-error") {
  emit({ type: "turn.failed", error: { code: "rate_limit_exceeded", http_status: 429, message: "fixture limit", window_minutes: 300, resets_at: 1800000000 } });
  process.exitCode = 1;
} else {
  const text = `fixture-result: ${input}`;
  if (claude) emit({ type: "result", subtype: "success", is_error: false, result: text, usage: { input_tokens: 1, output_tokens: 2 } });
  else {
    emit({ type: "item.completed", item: { type: "agent_message", text } });
    emit({ type: "turn.completed", usage: { input_tokens: 1, output_tokens: 2 } });
  }
}
if (model === "warning-nonzero") process.exitCode = 7;
