import fs from "node:fs";
import path from "node:path";
import type { AgentEvent, AgentRun } from "../shared/agentRuntime.js";
import { readAgentJson, writeAgentJson } from "./agentFiles.js";
import { redactAgentText, runProvider, type ProviderRequest } from "./agentProviders.js";

async function main(): Promise<void> {
  const directory = process.argv[2];
  if (!directory || !path.isAbsolute(directory)) throw new Error("Agent run directory is required");
  const request = readAgentJson<{ run: AgentRun; provider: ProviderRequest }>(path.join(directory, "launch.json"), undefined!);
  if (!request?.run || !request.provider) throw new Error("Agent launch not found");
  const run = request.run;
  let sequence = 0, lastMessage = "", emittedDeltas = false;
  const emit = (type: string, data: any) => {
    const event: AgentEvent = { sequence: ++sequence, type, data, runId: run.id, requestId: run.requestId, at: new Date().toISOString() };
    fs.appendFileSync(path.join(directory, "events.jsonl"), JSON.stringify(event) + "\n", { mode: 0o600 });
    if (type === "session.bound" && typeof data?.nativeSessionId === "string") writeAgentJson(path.join(directory, "session.json"), { nativeSessionId: data.nativeSessionId });
    if (type === "message.delta" && typeof data?.text === "string") { process.stdout.write(data.text); emittedDeltas = true; }
    if (type === "message.completed" && typeof data?.text === "string") {
      if (!emittedDeltas && lastMessage !== data.text) process.stdout.write(data.text + "\n");
      else if (emittedDeltas) process.stdout.write("\n");
      lastMessage = data.text; emittedDeltas = false;
    }
  };
  const save = () => writeAgentJson(path.join(directory, "state.json"), run);
  run.status = "running"; run.pid = process.pid; save(); emit("run.started", { selection: run.selection }); emit("turn.started", {});
  process.stdout.write(`${run.selection.provider} · ${run.selection.model}\n`);
  try {
    const result = await runProvider(request.provider, emit);
    if (lastMessage !== result.text) emit("message.completed", { text: result.text });
    if (result.nativeSessionId) writeAgentJson(path.join(directory, "session.json"), { nativeSessionId: result.nativeSessionId });
    Object.assign(run, { status: "completed", result: result.text, usage: result.usage, finishedAt: new Date().toISOString() });
    save(); emit("turn.completed", { result: result.text, usage: result.usage }); emit("run.exited", { exitCode: 0 });
  } catch (error) {
    const message = redactAgentText(error instanceof Error ? error.message : String(error));
    Object.assign(run, { status: "failed", error: message, finishedAt: new Date().toISOString() });
    save(); emit("turn.failed", { message }); emit("run.exited", { exitCode: 1 });
    process.stderr.write(message + "\n"); process.exitCode = 1;
  }
}

void main().catch(error => { process.stderr.write(redactAgentText(String(error)) + "\n"); process.exitCode = 1; });
