import fs from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";

const home = process.env.CODEX_HOME;
const file = path.join(home, "fixture-native-sessions.json");
createInterface({ input: process.stdin }).on("line", line => {
  const call = JSON.parse(line);
  fs.appendFileSync(path.join(home, "fixture-metadata-calls.jsonl"), JSON.stringify({ ...call, home, yhome: process.env.YCODEX_HOME, pid: process.pid, args: process.argv.slice(2) }) + "\n");
  if (!call.id) return;
  const saved = JSON.parse(fs.readFileSync(file, "utf8"));
  let result = {}, error;
  if (call.method === "thread/read") {
    const thread = saved.sessions[call.params.threadId];
    if (!thread) error = { code: -32602, message: "Thread not found in this profile" };
    else result = { thread: { id: saved.mode === "wrong-identity" ? "different-thread" : call.params.threadId, name: thread.name } };
  } else if (call.method === "thread/name/set") {
    if (saved.mode === "unsupported") error = { code: -32601, message: "Unknown method thread/name/set" };
    else if (saved.mode !== "no-readback") {
      saved.sessions[call.params.threadId].name = call.params.name;
      fs.writeFileSync(file, JSON.stringify(saved));
    }
  } else if (call.method !== "initialize") error = { code: -32601, message: "Only metadata calls are permitted by this fixture" };
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: call.id, ...(error ? { error } : { result }) }) + "\n");
});
