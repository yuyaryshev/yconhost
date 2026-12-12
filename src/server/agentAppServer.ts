import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import type { ProviderEmit, ProviderRequest, ProviderResult } from "./agentProviders.js";

// The worker owns the pipe; the existing broker owns the entire process tree.
export async function runAppServer(child: ChildProcessWithoutNullStreams, request: ProviderRequest, emit: ProviderEmit, terminate: () => void, signal?: AbortSignal): Promise<ProviderResult> {
  const lines = createInterface({ input: child.stdout });
  const pending = new Map<number, { resolve(value: any): void; reject(error: Error): void }>();
  let rejectTurn!: (error: Error) => void, finishTurn!: () => void;
  const turnComplete = new Promise<void>((resolve, reject) => { finishTurn = resolve; rejectTurn = reject; });
  void turnComplete.catch(() => undefined);
  let failed: Error | undefined, serial = 0, bytes = 0, stderr = "", threadId: string | undefined, turnId: string | undefined, final = "", completed = false;
  const early: any[] = [];
  const fail = (error: Error) => {
    failed ??= error;
    for (const call of pending.values()) call.reject(failed);
    pending.clear(); rejectTurn(failed);
  };
  const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve => child.once("close", (code, signal) => {
    if (!completed || code !== 0) fail(new Error(`App-server exited ${code}${stderr ? ": " + stderr : ""}`));
    resolve({ code, signal });
  }));
  child.once("error", fail);
  child.stdin.on("error", fail);
  const activity = new Map<string, number>();
  const onChunk = (channel: "stdout" | "stderr", chunk: Buffer) => {
    bytes += chunk.length;
    const now = performance.now();
    if (now - (activity.get(channel) ?? -Infinity) >= 250) { activity.set(channel, now); emit("provider.activity", { channel }); }
    if (bytes > 16 * 1024 * 1024) { fail(new Error("App-server output exceeds 16 MiB")); terminate(); }
  };
  child.stdout.on("data", chunk => onChunk("stdout", chunk));
  child.stderr.on("data", chunk => { onChunk("stderr", chunk); stderr = (stderr + String(chunk)).slice(-4096); });
  const send = (packet: object) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...packet }) + "\n");
  const call = async (method: string, params: object = {}) => {
    if (failed) throw failed;
    const id = ++serial;
    const response = new Promise<any>((resolve, reject) => { pending.set(id, { resolve, reject }); send({ id, method, params }); });
    const timer = setTimeout(() => fail(new Error(`App-server ${method} timed out`)), 25_000);
    try { return await response; } finally { clearTimeout(timer); pending.delete(id); }
  };
  const notification = (packet: any) => {
    const p = packet.params ?? {};
    if (!turnId || p.threadId !== threadId || (p.turnId ?? p.turn?.id) !== turnId || completed) return;
    if (packet.method === "item/completed" && p.item?.type === "agentMessage" && p.item.phase !== "commentary" && typeof p.item.text === "string") final = p.item.text;
    if (p.item?.type === "mcpToolCall" || p.item?.type === "commandExecution") {
      if (packet.method === "item/started") emit("tool.started", p.item);
      if (packet.method === "item/completed") emit("tool.completed", p.item);
    }
    if (packet.method === "turn/completed") {
      if (p.turn?.status !== "completed" || !final.trim()) {
        emit("provider.error", packet);
        fail(new Error(p.turn?.error?.message || (typeof p.turn?.error === "string" ? p.turn.error : "App-server turn failed or has no final message")));
      } else { completed = true; finishTurn(); }
    }
  };
  lines.on("line", line => {
    if (failed) return;
    try {
      const packet = JSON.parse(line);
      if (packet.id !== undefined && packet.method) {
        // Do not auto-approve interactive provider requests.
        send({ id: packet.id, error: { code: -32601, message: "Interactive requests are not supported by this Runtime adapter" } });
      } else if (packet.id !== undefined) {
        const call = pending.get(packet.id);
        if (packet.error) { emit("provider.error", packet); call?.reject(new Error(String(packet.error.message || "App-server request failed"))); }
        else call?.resolve(packet.result);
      } else if (packet.method) {
        if (!turnId && packet.params?.threadId === threadId && threadId) early.push(packet);
        notification(packet);
      }
    } catch (error) { fail(new Error(`Invalid app-server event: ${String(error)}`)); }
  });
  const abort = () => { fail(new Error("App-server run aborted")); terminate(); };
  signal?.addEventListener("abort", abort, { once: true });
  try {
    signal?.throwIfAborted();
    await call("initialize", { clientInfo: { name: "yconhost", version: "0.1.0" }, capabilities: { experimentalApi: true } });
    send({ method: "initialized" });
    const effective = await call("config/read", { cwd: request.cwd, includeLayers: false });
    if (!effective?.config) throw new Error("App-server did not return its effective configuration");
    const servers = request.phaseMcp?.mcpServers ?? {};
    const config: Record<string, unknown> = {};
    for (const name of Object.keys(effective.config.mcp_servers ?? {})) {
      if (!/^[\w-]+$/.test(name)) throw new Error("Unsupported inherited MCP server name");
      config[`mcp_servers.${name}.enabled`] = false;
    }
    for (const [name, server] of Object.entries(servers)) {
      const key = `mcp_servers.${name}`;
      Object.assign(config, { [key + ".command"]: server.command, [key + ".args"]: server.args ?? [], [key + ".enabled"]: true, [key + ".required"]: true });
      if (request.manifestFile) config[key + ".env.SYMCODE_STAGE_MANIFEST"] = request.manifestFile;
    }
    if (request.selection.reasoningEffort) config.model_reasoning_effort = request.selection.reasoningEffort;
    const resumed = request.resume;
    const thread = await call(resumed ? "thread/resume" : "thread/start", { cwd: request.cwd, config, model: request.selection.model,
      ...(request.instructions ? { developerInstructions: request.instructions } : {}),
      ...(resumed ? { threadId: request.nativeSessionId } : {}) });
    threadId = thread?.thread?.id;
    if (typeof threadId !== "string" || !threadId || resumed && threadId !== request.nativeSessionId) throw new Error("App-server did not return the expected thread identity");
    if (request.selection.provider === "codex") emit("session.bound", { nativeSessionId: threadId });
    const observed: { name: string; runtimeStatus: string; tools?: object; toolsError?: unknown }[] = [];
    let cursor: string | undefined;
    for (let page = 0; ; page++) {
      if (page >= 32) throw new Error("Too many MCP status pages");
      const status = await call("mcpServerStatus/list", { threadId, detail: "toolsAndAuthOnly", ...(cursor ? { cursor } : {}) });
      if (!Array.isArray(status?.data)) throw new Error("Invalid phase MCP status");
      observed.push(...status.data);
      cursor = status.nextCursor;
      if (!cursor) break;
    }
    const enabled = observed.filter(server => server.runtimeStatus !== "disabled");
    if (enabled.length !== Object.keys(servers).length || new Set(enabled.map(server => server.name)).size !== enabled.length
      || enabled.some(server => !Object.hasOwn(servers, server.name) || server.runtimeStatus !== "connected" || server.toolsError)
      || observed.some(server => server.runtimeStatus === "disabled" && Object.keys(server.tools ?? {}).length)) throw new Error("PHASE_MCP_MISMATCH: connected servers differ from the launch configuration");
    emit("mcp.ready", { servers: enabled.map(server => ({ name: server.name, tools: Object.keys(server.tools ?? {}) })) });
    const turn = await call("turn/start", { threadId, input: [{ type: "text", text: request.input }] });
    turnId = turn?.turn?.id;
    if (typeof turnId !== "string" || !turnId) throw new Error("Missing app-server turn identity");
    for (const packet of early.splice(0)) notification(packet);
    await turnComplete;
    child.stdin.end();
    const outcome = await Promise.race([closed, delay(5000, null, { ref: false })]);
    if (!outcome) throw new Error("App-server did not close after end of input");
    emit("provider.exited", { exitCode: outcome.code, signal: outcome.signal, completionType: "turn/completed" });
    if (failed) throw failed;
    emit("message.completed", { text: final });
    return { text: final, nativeSessionId: request.selection.provider === "codex" ? threadId : undefined };
  } finally {
    signal?.removeEventListener("abort", abort);
    lines.close(); child.stdin.destroy();
    if (child.exitCode === null && child.signalCode === null) { terminate(); await Promise.race([closed, delay(3000, undefined, { ref: false })]); }
  }
}
