import { execFile, execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import type { AgentAccount, ModelSelection, PhaseMcpConfig } from "../shared/agentRuntime.js";
import { writeAgentJson } from "./agentFiles.js";
import { runAppServer } from "./agentAppServer.js";

export interface ProviderRequest {
  selection: ModelSelection;
  account: AgentAccount;
  cwd: string;
  input: string | Record<string, unknown>;
  nativeSessionId?: string;
  alias?: string;
  instructions?: string;
  mcpConfigFile?: string;
  phaseMcp?: PhaseMcpConfig;
  manifestFile?: string;
  recordingFile?: string;
  purpose?: "timeline" | "bootstrap";
  resume: boolean;
}
export interface ProviderResult { text: string; nativeSessionId?: string; usage?: Record<string, unknown> }
export type ProviderEmit = (type: string, data: unknown) => void;
const maxOutput = 16 * 1024 * 1024;

async function* responseChunks(body: ReadableStream<Uint8Array>): AsyncGenerator<Uint8Array> {
  const reader = body.getReader();
  try {
    while (true) { const chunk = await reader.read(); if (chunk.done) return; yield chunk.value; }
  } finally { await reader.cancel().catch(() => undefined); reader.releaseLock(); }
}

export function redactAgentText(text: string, secrets: string[] = []): string {
  for (const secret of secrets.filter(value => typeof value === "string" && value.length >= 4)) text = text.split(secret).join("[redacted]");
  return text.replace(/\b(?:apikey_|sk-)[A-Za-z0-9_-]+\b/g, "[redacted]").replace(/(Bearer\s+)[\w.+/=-]+/gi, "$1[redacted]")
    .replace(/("(?:access_token|refresh_token|api_key|apiKey|authorization)"\s*:\s*")[^"]+/gi, "$1[redacted]");
}

async function responseText(response: Response): Promise<string> {
  if (!response.body) return "";
  let bytes = 0;
  const chunks: Uint8Array[] = [];
  for await (const chunk of responseChunks(response.body)) {
    bytes += chunk.length;
    if (bytes > maxOutput) throw new Error("Provider response exceeds 16 MiB");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function readJsonResponse(response: Response): Promise<Record<string, any>> {
  const text = await responseText(response);
  if (!response.ok) throw new Error(`Provider HTTP ${response.status}: ${text.slice(0, 4096)}`);
  return JSON.parse(text);
}

export async function runProvider(request: ProviderRequest, publish: ProviderEmit, signal?: AbortSignal): Promise<ProviderResult> {
  const secrets = Object.entries(process.env).filter(([key]) => /KEY|TOKEN|PASSWORD/i.test(key)).map(([, value]) => value!).filter(Boolean);
  const emit: ProviderEmit = (type, data) => publish(type, JSON.parse(redactAgentText(JSON.stringify(data ?? null), secrets)));
  const safeResult = (result: ProviderResult): ProviderResult => JSON.parse(redactAgentText(JSON.stringify(result), secrets));
  try {
    if (["codex", "claude", "mimic"].includes(request.selection.provider)) return safeResult(await runCli(request, emit, signal));
    if (request.resume) throw new Error("This provider does not support remote session resume");
    if (request.selection.provider === "ollama") {
      if (typeof request.input !== "string") throw new Error("Ollama input must be text");
      const result = await readJsonResponse(await fetch(request.account.endpoint || "http://127.0.0.1:11434/api/chat", { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model: request.selection.model, messages: [{ role: "user", content: request.input }], stream: false }), signal }));
      if (result.error || typeof result.message?.content !== "string") throw new Error(String(result.error || "Ollama returned no message"));
      const usage = { input_tokens: result.prompt_eval_count ?? null, output_tokens: result.eval_count ?? null };
      emit("message.completed", { text: result.message.content }); emit("usage.reported", usage);
      return safeResult({ text: result.message.content, usage });
    }
    if (request.selection.provider === "jev") {
      if (!request.account.credentialFile) throw new Error("Configure a JEV credential file");
      const source = fs.readFileSync(request.account.credentialFile, "utf8").replace(/^\uFEFF/, "").trim();
      const keys = [...new Set(source.match(/\bapikey_[A-Za-z0-9_-]+\b/g) ?? [])];
      const key = keys.length === 1 ? keys[0] : !keys.length && source && !/\s/.test(source) ? source : undefined;
      if (!key) throw new Error("JEV key file must contain one key");
      secrets.push(key);
      const packet = typeof request.input === "string" ? JSON.parse(request.input) : request.input;
      if (!Array.isArray(packet.requests) || !packet.requests.length || packet.requests.length > 100) throw new Error("JEV expects {requests:[{state,questions}]}");
      const responses: unknown[] = [];
      let inputTokens = 0, outputTokens = 0;
      for (const item of packet.requests) {
        if (!item || !item.questions || typeof item.questions !== "object") throw new Error("JEV questions are required");
        const result = await readJsonResponse(await fetch(request.account.endpoint || "https://api.typesafe.ai/v1/systemone", { method: "POST", signal,
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` }, body: JSON.stringify({ ...item, model: request.selection.model }) }));
        responses.push(result); inputTokens += Number(result.usage?.input_tokens ?? 0); outputTokens += Number(result.usage?.output_tokens ?? 0);
      }
      const text = JSON.stringify({ responses }); const usage = { input_tokens: inputTokens, output_tokens: outputTokens };
      emit("message.completed", { text }); emit("usage.reported", usage); return safeResult({ text, usage });
    }
    const file = request.account.credentialFile;
    if (!file) throw new Error("Configure a ChatGPT credential file");
    let auth = await chatGptCredentials(file, false, signal);
    secrets.push(auth.access_token, auth.refresh_token);
    if (!auth.scopes?.includes("chatgpt.tokens.use.direct")) throw new Error("ChatGPT plan usage is not authorized by this profile");
    const send = () => {
      if (!auth.scopes?.includes("chatgpt.tokens.use.direct")) throw new Error("ChatGPT plan usage is not authorized by this profile");
      return fetch(request.account.endpoint || "https://api.openai.com/v1/responses", { method: "POST", signal,
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${auth.access_token}` },
      body: JSON.stringify({ model: request.selection.model, reasoning: { effort: request.selection.reasoningEffort || "medium" }, store: false, stream: true,
        input: [{ role: "user", content: typeof request.input === "string" ? request.input : JSON.stringify(request.input) }] }) });
    };
    let response = await send();
    if (response.status === 401) { await response.body?.cancel(); auth = await chatGptCredentials(file, true, signal); secrets.push(auth.access_token, auth.refresh_token); response = await send(); }
    if (!response.ok) throw new Error(`ChatGPT HTTP ${response.status}: ${(await responseText(response)).slice(0, 4096)}`);
    if (!response.body) throw new Error("ChatGPT returned no stream");
    let pending = "", deltas = "", done: ProviderResult | undefined, bytes = 0;
    const items = new Map<number, string>();
    const parts = new Map<string, { index: number; part: number; text: string }>();
    const decoder = new TextDecoder();
    const packet = (block: string) => {
      const data = block.split(/\r?\n/).filter(line => line.startsWith("data:")).map(line => line.slice(5).trimStart()).join("\n");
      if (!data || data === "[DONE]") return;
      const event = JSON.parse(data);
      if (["error", "response.failed", "response.incomplete"].includes(event.type)) throw new Error(`ChatGPT response failed: ${event.response?.error?.code || event.error?.code || event.type}`);
      if (event.type === "response.output_text.delta" && typeof event.delta === "string") { deltas += event.delta; emit("message.delta", { text: event.delta }); }
      if (event.type === "response.output_text.done" && typeof event.text === "string") { const index = event.output_index ?? 0, part = event.content_index ?? 0; parts.set(`${index}:${part}`, { index, part, text: event.text }); }
      if (event.type === "response.output_item.done" && event.item?.type === "message") items.set(event.output_index ?? 0, (event.item.content ?? []).filter((part: any) => part.type === "output_text").map((part: any) => part.text ?? "").join(""));
      if (event.type === "response.completed") {
        if (event.response?.status !== "completed") throw new Error("ChatGPT response is not completed");
        const text = event.response.output?.length ? event.response.output.filter((item: any) => item.type === "message").flatMap((item: any) => item.content ?? []).filter((part: any) => part.type === "output_text").map((part: any) => part.text ?? "").join("") : items.size ? [...items].sort(([a], [b]) => a - b).map(([, text]) => text).join("") : parts.size ? [...parts.values()].sort((a, b) => a.index - b.index || a.part - b.part).map(part => part.text).join("") : deltas;
        done = { text, usage: event.response.usage ?? {} };
      }
    };
    for await (const chunk of responseChunks(response.body)) {
      bytes += chunk.length; if (bytes > maxOutput) throw new Error("Provider response exceeds 16 MiB");
      pending += decoder.decode(chunk, { stream: true });
      let separator: RegExpExecArray | null;
      while ((separator = /\r?\n\r?\n/.exec(pending))) { packet(pending.slice(0, separator.index)); pending = pending.slice(separator.index + separator[0].length); }
    }
    pending += decoder.decode(); if (pending.trim()) packet(pending);
    if (!done) throw new Error("ChatGPT stream ended without response.completed");
    if (!done.text.trim()) throw new Error("ChatGPT returned no final message");
    emit("message.completed", { text: done.text }); emit("usage.reported", done.usage); return safeResult(done);
  } catch (error) { throw new Error(redactAgentText(error instanceof Error ? error.message : String(error), secrets)); }
}

async function chatGptCredentials(file: string, force: boolean, signal?: AbortSignal): Promise<any> {
  const read = () => { try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { throw new Error("Cannot read ChatGPT credential file"); } };
  const original = read();
  const valid = (value: any) => typeof value.access_token === "string" && Date.parse(value.saved_at) + Number(value.expires_in) * 1000 > Date.now() + 60_000;
  if (!force && valid(original)) return original;
  const lockPath = `${file}.refresh.lock`;
  let lock: number | undefined;
  const deadline = Date.now() + 20_000;
  while (lock === undefined) {
    signal?.throwIfAborted();
    try { lock = fs.openSync(lockPath, "wx", 0o600); fs.writeFileSync(lock, String(process.pid)); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const owner = fs.readFileSync(lockPath, "utf8");
      if (/^\d+$/.test(owner)) { try { process.kill(Number(owner), 0); } catch (probe) { if ((probe as NodeJS.ErrnoException).code === "ESRCH" && fs.readFileSync(lockPath, "utf8") === owner) fs.rmSync(lockPath, { force: true }); } }
      if (Date.now() >= deadline) throw new Error("ChatGPT credential refresh is busy");
      await delay(100, undefined, { signal });
    }
  }
  try {
    const latest = read();
    if (latest.access_token !== original.access_token && valid(latest)) return latest;
    if (!latest.refresh_token || !latest.client_id) throw new Error("ChatGPT sign-in must be renewed");
    const response = await fetch("https://auth.openai.com/api/accounts/oauth/token", { method: "POST", signal, headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "refresh_token", client_id: latest.client_id, refresh_token: latest.refresh_token, resource: "https://api.openai.com/v1" }) });
    if (!response.ok) { await response.body?.cancel(); throw new Error(`ChatGPT refresh HTTP ${response.status}`); }
    const tokens = await readJsonResponse(response);
    if (typeof tokens.access_token !== "string") throw new Error("Missing refreshed ChatGPT token");
    const updated = { ...latest, ...tokens, scopes: typeof tokens.scope === "string" ? tokens.scope.split(/\s+/) : latest.scopes, saved_at: new Date().toISOString() };
    writeAgentJson(file, updated); return updated;
  } finally { fs.closeSync(lock); fs.rmSync(lockPath, { force: true }); }
}

export function agentAccountEnvironment(account: AgentAccount): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (/^(?:ANTHROPIC_|OPENAI_|CODEX_API_KEY|CLAUDE_CODE_OAUTH_TOKEN|CLAUDE_CODE_USE_|CLAUDECODE|CLAUDE_CODE_SESSION_ID|CODEX_SESSION_ID|CODEX_THREAD_ID|YOPENCONSOLE_PIPE_ID)/i.test(key)) delete env[key];
  if (account.home) {
    env[account.provider === "claude" ? "CLAUDE_CONFIG_DIR" : "CODEX_HOME"] = account.home;
    if (account.provider === "codex") env.YCODEX_HOME = account.home;
  }
  return env;
}

async function runCli(request: ProviderRequest, emit: ProviderEmit, signal?: AbortSignal): Promise<ProviderResult> {
  if (typeof request.input !== "string") throw new Error("CLI input must be text");
  const claude = request.selection.provider === "claude";
  const bootstrap = request.purpose === "bootstrap";
  const model = request.selection.model ? [claude ? "--model" : "-m", request.selection.model] : [];
  const mimic = request.selection.provider === "mimic";
  const appServer = mimic || Boolean(request.phaseMcp);
  const nativeId = request.nativeSessionId || (claude ? crypto.randomUUID() : undefined);
  const mcpConfigFile = request.mcpConfigFile || request.account.mcpConfigFile;
  if (mcpConfigFile && (!claude || !path.isAbsolute(mcpConfigFile) || !fs.statSync(mcpConfigFile).isFile())) throw new Error("Claude MCP config must be an existing absolute file");
  const args = [...(request.account.args ?? []), ...(appServer ? (mimic ? ["--recording", request.recordingFile!, "app-server"] : ["app-server", "--listen", "stdio://"]) : claude ? ["--print", "--verbose", "--output-format", "stream-json", "--include-partial-messages", "--dangerously-skip-permissions", ...model,
    ...(bootstrap ? ["--tools", ""] : []),
    ...(mcpConfigFile ? ["--mcp-config", mcpConfigFile] : []), ...(request.instructions ? ["--append-system-prompt", request.instructions] : []), ...(request.alias ? ["--name", request.alias] : []),
    ...(request.selection.reasoningEffort ? ["--effort", request.selection.reasoningEffort === "minimal" ? "low" : request.selection.reasoningEffort] : []), ...(request.resume ? ["--resume", nativeId!] : ["--session-id", nativeId!])] :
    [...(bootstrap ? ["--no-daemon", "--bypass-safety-y"] : []), "exec", ...(request.resume ? ["resume", nativeId!] : ["--skip-git-repo-check", "-C", request.cwd]),
      ...(request.purpose === "timeline" ? ["--ephemeral", "--ignore-user-config", "--sandbox", "read-only", "--disable", "shell_tool", "--disable", "code_mode", "--disable", "apps", "--disable", "plugins", "-c", 'web_search="disabled"', "-c", 'approval_policy="never"'] : ["--dangerously-bypass-approvals-and-sandbox"]),
      "--json", ...model,
      ...(request.selection.reasoningEffort ? ["-c", `model_reasoning_effort="${request.selection.reasoningEffort}"`] : []),
      ...(request.instructions ? ["-c", `developer_instructions=${JSON.stringify(request.instructions)}`] : []), "-"])];
  let executable = request.account.executable || (claude ? "claude" : "ycodex");
  if (mimic && (!request.account.executable || !request.recordingFile || !request.manifestFile)) throw new Error("Configure a Mimic executable, recordingFile and manifestFile");
  const env = agentAccountEnvironment(request.account);
  if (appServer) {
    delete env.SYMCODE_STAGE_MANIFEST;
    if (request.manifestFile) env.SYMCODE_STAGE_MANIFEST = request.manifestFile;
    if (mimic) env.SYMCODE_YCONSOLE_RUN = "1";
  }
  if (process.platform === "win32" && !/[\\/]/.test(executable)) executable = execFileSync("where.exe", [executable], { encoding: "utf8", windowsHide: true, env, timeout: 5000 }).trim().split(/\r?\n/).find(file => /\.(exe|cmd|bat)$/i.test(file)) || executable;
  const batch = process.platform === "win32" && /\.(cmd|bat)$/i.test(executable);
  if (batch && [executable, ...args].some(value => /[%!^\r\n]/.test(value))) throw new Error("Unsupported characters in batch executable arguments");
  const child = batch ? spawn(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", `""${executable}" ${args.map(value => `"${value.replaceAll('"', '""')}"`).join(" ")}"`], { cwd: request.cwd, env, windowsHide: true, windowsVerbatimArguments: true, stdio: "pipe" }) :
    spawn(executable, args, { cwd: request.cwd, env, windowsHide: true, stdio: "pipe" });
  const terminate = () => {
    if (!child.pid || child.exitCode !== null) return;
    if (process.platform === "win32") execFile("taskkill.exe", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true }, () => undefined);
    else child.kill("SIGTERM");
  };
  if (appServer) return runAppServer(child, request, emit, terminate, signal);
  signal?.addEventListener("abort", terminate, { once: true });
  if (signal?.aborted) terminate();
  let outputBytes = 0, stderr = "", failure = "", itemDiagnostic = "", finalText = "", sessionId = nativeId, usage: Record<string, unknown> | undefined;
  let completionType: "turn.completed" | "result" | null = null;
  const commands = new Map<string, string>();
  const lastActivity: Partial<Record<"stdout" | "stderr", number>> = {};
  const activity = (channel: "stdout" | "stderr") => {
    const now = performance.now();
    if (lastActivity[channel] === undefined || now - lastActivity[channel]! >= 250) {
      lastActivity[channel] = now;
      emit("provider.activity", { channel });
    }
  };
  child.stderr.on("data", chunk => { activity("stderr"); stderr = (stderr + String(chunk)).slice(-8192); });
  child.stdout.on("data", chunk => { activity("stdout"); outputBytes += chunk.length; if (outputBytes > maxOutput) { failure = "Provider output exceeds 16 MiB"; terminate(); } });
  const lines = createInterface({ input: child.stdout });
  lines.on("line", line => {
    let event: any;
    try { event = JSON.parse(line); }
    catch { emit("diagnostic", { source: "cli", text: line }); return; }
    try {
      if (event.type === "thread.started" || event.type === "system" && event.session_id) {
        sessionId = event.thread_id || event.session_id;
        if (typeof sessionId !== "string" || request.resume && sessionId !== nativeId) throw new Error("CLI returned a different session identity");
        emit("session.bound", { nativeSessionId: sessionId });
      }
      // Only protocol error envelopes carry provider provenance, never message/tool text.
      if (event.type === "error" || event.type === "turn.failed" || event.type === "item.completed" && event.item?.type === "error" || event.type === "result" && (event.is_error || event.subtype !== "success")) {
        emit("provider.error", event);
        const message = String(event.error?.message || event.item?.message || event.message || event.result || event.errors?.join?.("\n") || "Provider failed");
        // Codex also uses error items for nonfatal config/deprecation warnings.
        if (event.type === "item.completed") itemDiagnostic = message;
        else failure = message;
      }
      if (event.type === "turn.completed") { completionType = "turn.completed"; usage = event.usage; }
      if (event.type === "result") { completionType = "result"; if (event.is_error || event.subtype !== "success") failure = String(event.result || "Claude failed"); else finalText = String(event.result || ""); usage = event.usage; }
      if (event.type === "stream_event" && event.event?.delta?.type === "text_delta") emit("message.delta", { text: event.event.delta.text });
      if (event.item?.type === "agent_message" && typeof event.item.text === "string") {
        if (event.type === "item.completed") finalText = event.item.text;
        emit(event.type === "item.completed" ? "message.completed" : "message.delta", { text: event.item.text });
      }
      if (event.item?.type === "command_execution") {
        const id = event.item.id;
        const command = event.item.command ?? commands.get(id);
        if (event.type === "item.started") commands.set(id, command ?? "");
        const data = { id, command, output: event.item.aggregated_output, exitCode: event.item.exit_code };
        if (event.type === "item.started") emit("tool.started", data);
        else if (event.type === "item.completed") { emit("tool.completed", data); commands.delete(id); }
        else if (event.type === "item.updated" && typeof data.output === "string") emit("tool.output", data);
      }
      for (const block of event.message?.content ?? []) {
        if (event.type === "assistant" && block.type === "text") emit("message.completed", { text: block.text });
        if (event.type === "assistant" && block.type === "tool_use" && block.name === "Bash") { commands.set(block.id, block.input?.command || ""); emit("tool.started", { id: block.id, command: block.input?.command }); }
        if (block.type === "tool_result" && commands.has(block.tool_use_id)) { emit("tool.completed", { id: block.tool_use_id, command: commands.get(block.tool_use_id), output: block.content }); commands.delete(block.tool_use_id); }
      }
    } catch (error) { failure = error instanceof Error ? error.message : "Invalid provider event"; }
  });
  child.stdin.on("error", error => { failure ||= error.message; });
  const instructions = path.join(request.cwd, "AGENTS.md");
  const prompt = claude && !bootstrap && fs.existsSync(instructions) ? `Repository instructions:\n${fs.readFileSync(instructions, "utf8")}\n\n${request.input}` : request.input;
  child.stdin.end(prompt);
  try {
    const { code, exitSignal } = await new Promise<{ code: number | null; exitSignal: NodeJS.Signals | null }>((resolve, reject) => { child.once("error", reject); child.once("close", (code, exitSignal) => resolve({ code, exitSignal })); });
    emit("provider.exited", { exitCode: code, signal: exitSignal, completionType });
    if (failure) throw new Error(failure);
    if (code !== 0) throw new Error(`CLI exited ${code}${exitSignal ? ` (${exitSignal})` : ""}${stderr || itemDiagnostic ? `: ${stderr || itemDiagnostic}` : ""}`);
    if (!completionType || !finalText.trim()) throw new Error(itemDiagnostic || "CLI returned no completed final response");
    if (usage) emit("usage.reported", usage);
    return { text: finalText, nativeSessionId: sessionId, usage };
  } finally { signal?.removeEventListener("abort", terminate); lines.close(); }
}
