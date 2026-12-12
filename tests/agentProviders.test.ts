import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runProvider, agentAccountEnvironment, type ProviderRequest } from "../src/server/agentProviders.js";
import type { ProviderId } from "../src/shared/agentRuntime.js";

let directory: string, server: http.Server | undefined, endpoint: string;
beforeEach(() => { directory = fs.mkdtempSync(path.join(os.tmpdir(), "provider & (spaces)-")); });
afterEach(async () => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); if (server) { server.closeAllConnections(); await new Promise<void>(resolve => server!.close(() => resolve())); server = undefined; } fs.rmSync(directory, { recursive: true, force: true }); });
function spec(provider: ProviderId, input: ProviderRequest["input"] = "hello"): ProviderRequest {
  return { selection: { provider, model: "test-model", account: "test", reasoningEffort: "medium" }, account: { provider, id: "test", endpoint }, cwd: directory, input, resume: false };
}
async function listen(handler: http.RequestListener) {
  server = http.createServer(handler); await new Promise<void>(resolve => server!.listen(0, "127.0.0.1", resolve));
  endpoint = `http://127.0.0.1:${(server.address() as any).port}`;
}
async function body(req: http.IncomingMessage) { let value = ""; for await (const chunk of req) value += chunk; return JSON.parse(value); }
function cliSpec(provider: "codex" | "claude", source: string): ProviderRequest {
  const fixture = path.join(directory, "protocol-fixture.cjs");
  fs.writeFileSync(fixture, `process.stdin.resume(); process.stdin.on('end', async () => { ${source} });`);
  return { ...spec(provider), account: { provider, id: "test", home: directory, executable: process.execPath, args: [fixture] } };
}
const codexFinal = [{ type: "item.completed", item: { type: "agent_message", text: "done" } }, { type: "turn.completed", usage: {} }];

it("isolates concurrent phase MCP and manifests while sharing a profile, and preserves tool and final events", async () => {
  const run = async (provider: "codex" | "mimic", tag: string, extra = {}) => {
    const manifestFile = path.join(directory, tag + ".json");
    fs.writeFileSync(manifestFile, JSON.stringify({ tag, servers: [tag], ...extra }));
    const events: any[] = [];
    const result = await runProvider({ ...spec(provider), phaseMcp: { mcpServers: { [tag]: { command: process.execPath, args: [tag] } } }, manifestFile, recordingFile: manifestFile,
      account: { provider, id: "test", home: directory, executable: process.execPath, args: [path.resolve("scripts/fixtures/phase-agent.mjs")] } }, (type, data) => events.push({ type, data }));
    return { events, result };
  };
  const original = path.join(directory, "config.toml"); fs.writeFileSync(original, "# original profile\n");
  const [codex, mimic] = await Promise.all([run("codex", "first"), run("mimic", "second")]);
  expect(codex.result).toEqual({ text: "first: hello", nativeSessionId: "phase-thread" });
  expect(mimic.result).toEqual({ text: "second: hello" });
  expect(mimic.events).toEqual(expect.arrayContaining([{ type: "mcp.ready", data: { servers: [{ name: "second", tools: ["replay"] }] } }, { type: "tool.completed", data: { type: "mcpToolCall", tool: "replay" } }]));
  expect(fs.readFileSync(original, "utf8")).toBe("# original profile\n");
  await expect(run("codex", "badMcp", { badMcp: true })).rejects.toThrow("PHASE_MCP_MISMATCH");
  await expect(run("mimic", "fail", { fail: true })).rejects.toThrow("replay mismatch");
  await expect(run("mimic", "exit", { exitCode: 7 })).rejects.toThrow("exited 7");
});
const configWarning = { type: "item.completed", item: { id: "item_0", type: "error", message: "Codex is ignoring 1 unrecognized configuration setting: notice.suppress_unstable_features_warning is ignored" } };

it("sends Ollama a plain model request without tools or fabricated sessions", async () => {
  let packet: any;
  await listen(async (req, res) => { packet = await body(req); res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify({ message: { content: "local result" }, prompt_eval_count: 4, eval_count: 7 })); });
  const events: any[] = [];
  const result = await runProvider(spec("ollama"), (type, data) => events.push({ type, data }));
  expect(packet).toEqual({ model: "test-model", messages: [{ role: "user", content: "hello" }], stream: false });
  expect(result).toEqual({ text: "local result", usage: { input_tokens: 4, output_tokens: 7 } });
  expect(events.map(event => event.type)).toEqual(["message.completed", "usage.reported"]);
  await expect(runProvider({ ...spec("ollama"), resume: true }, () => {})).rejects.toThrow("resume");
});

it("preserves JEV state/questions and sums usage, without leaking the key into events/results/errors", async () => {
  const key = "apikey_test_secret_abcdefghijk"; const file = path.join(directory, "jev-key.txt"); fs.writeFileSync(file, `note\n${key}\n`);
  const packets: any[] = [];
  await listen(async (req, res) => { expect(req.headers.authorization).toBe(`Bearer ${key}`); packets.push(await body(req)); res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify({ answers: { q: "yes" }, echoedKey: key, usage: { input_tokens: 2, output_tokens: 3 } })); });
  const request = spec("jev", { requests: [{ state: { a: 1 }, questions: { q: { type: "choice", instructions: "pick", criteria: { yes: null } } } }, { state: {}, questions: {} }] });
  request.account.credentialFile = file;
  const events: any[] = [];
  const result = await runProvider(request, (type, data) => events.push({ type, data }));
  expect(packets[0]).toMatchObject({ model: "test-model", state: { a: 1 }, questions: { q: { type: "choice" } } });
  expect(result.usage).toEqual({ input_tokens: 4, output_tokens: 6 });
  expect(JSON.stringify({ events, result })).not.toContain(key);
  server!.removeAllListeners("request"); server!.on("request", (_req, res) => { res.statusCode = 403; res.end(`bad ${key}`); });
  await expect(runProvider(request, () => {})).rejects.toThrow("[redacted]");
});

function chatProfile() {
  const file = path.join(directory, "credentials.json");
  fs.writeFileSync(file, JSON.stringify({ access_token: "access-secret-12345", saved_at: new Date().toISOString(), expires_in: 3600, scopes: ["chatgpt.tokens.use.direct"] }));
  const request = spec("chatgpt"); request.account.credentialFile = file; return request;
}

it("parses fragmented UTF-8/CRLF SSE and uses completed text, not the last delta", async () => {
  let packet: any;
  await listen(async (req, res) => {
    packet = await body(req); res.writeHead(200, { "Content-Type": "text/event-stream" });
    const events = [
      { type: "response.output_text.delta", delta: "draft" },
      { type: "response.output_text.done", text: "Итог", output_index: 0, content_index: 0 },
      { type: "response.completed", response: { status: "completed", output: [], usage: { input_tokens: 2 } } }
    ];
    const bytes = Buffer.from(events.map(event => `data: ${JSON.stringify(event)}\r\n\r\n`).join(""));
    for (let offset = 0; offset < bytes.length; offset += 3) res.write(bytes.subarray(offset, offset + 3)); res.end();
  });
  const result = await runProvider(chatProfile(), () => {});
  expect(result.text).toBe("Итог");
  expect(packet).toMatchObject({ store: false, stream: true, model: "test-model", reasoning: { effort: "medium" }, input: [{ role: "user", content: "hello" }] });
  expect(packet).not.toHaveProperty("previous_response_id");
});

it("does not declare completion for a truncated ChatGPT stream or an unauthorized profile", async () => {
  await listen((_req, res) => { res.writeHead(200, { "Content-Type": "text/event-stream" }); res.end('data: {"type":"response.output_text.delta","delta":"not final"}\n\n'); });
  const request = chatProfile();
  await expect(runProvider(request, () => {})).rejects.toThrow("without response.completed");
  fs.writeFileSync(request.account.credentialFile!, JSON.stringify({ access_token: "access-secret-12345", saved_at: new Date().toISOString(), expires_in: 3600, scopes: [] }));
  await expect(runProvider(request, () => {})).rejects.toThrow("not authorized");
});

it("refreshes a ChatGPT token once after 401 and safely persists the profile", async () => {
  const request = chatProfile(); const original = JSON.parse(fs.readFileSync(request.account.credentialFile!, "utf8"));
  fs.writeFileSync(request.account.credentialFile!, JSON.stringify({ ...original, refresh_token: "refresh-secret", client_id: "client" }));
  const calls: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
    calls.push(String(url));
    if (String(url).includes("oauth/token")) return new Response(JSON.stringify({ access_token: "updated-secret", refresh_token: "updated-refresh", expires_in: 3600 }), { status: 200 });
    if (calls.length === 1) return new Response("unauthorized", { status: 401 });
    expect((init.headers as any).Authorization).toBe("Bearer updated-secret");
    return new Response('data: {"type":"response.completed","response":{"status":"completed","output":[{"type":"message","content":[{"type":"output_text","text":"ok"}]}]}}\n\n', { status: 200 });
  }));
  expect((await runProvider(request, () => {})).text).toBe("ok");
  expect(calls).toHaveLength(3);
  expect(JSON.parse(fs.readFileSync(request.account.credentialFile!, "utf8")).access_token).toBe("updated-secret");
  expect(fs.existsSync(request.account.credentialFile! + ".refresh.lock")).toBe(false);
});

for (const provider of ["codex", "claude"] as const) it(`uses the exact ${provider} session/profile and validates the final result`, async () => {
  const fixture = path.join(directory, "fake.cjs"); const capture = path.join(directory, "capture.json");
  const sessionId = "11111111-2222-3333-4444-555555555555";
  fs.writeFileSync(fixture, `let input=''; process.stdin.on('data',x=>input+=x); process.stdin.on('end',()=>{ require('fs').writeFileSync(${JSON.stringify(capture)},JSON.stringify({args:process.argv.slice(2),input,home:process.env.CODEX_HOME,yhome:process.env.YCODEX_HOME,claude:process.env.CLAUDE_CONFIG_DIR,token:process.env.OPENAI_API_KEY})); const events=${JSON.stringify(provider === "codex" ? [{ type: "thread.started", thread_id: sessionId }, { type: "item.completed", item: { type: "agent_message", text: "done" } }, { type: "turn.completed", usage: { input_tokens: 1 } }] : [{ type: "system", session_id: sessionId }, { type: "result", subtype: "success", is_error: false, result: "done" }])}; console.log('benign CLI startup line'); for(const event of events) console.log(JSON.stringify(event)); });`);
  vi.stubEnv("OPENAI_API_KEY", "coordinator-secret");
  const request = spec(provider); request.account = { provider, id: "test", home: directory, executable: process.execPath, args: [fixture] }; request.resume = true; request.nativeSessionId = sessionId;
  request.instructions = "Use the repository instructions";
  if (provider === "claude") { request.alias = "Named Claude"; request.mcpConfigFile = path.join(directory, "mcp.json"); fs.writeFileSync(request.mcpConfigFile, JSON.stringify({ mcpServers: {} })); }
  const result = await runProvider(request, () => {});
  expect(result).toMatchObject({ text: "done", nativeSessionId: sessionId });
  const saved = JSON.parse(fs.readFileSync(capture, "utf8"));
  expect(saved.args).toContain(sessionId); expect(saved.input).toBe("hello"); expect(saved.token).toBeUndefined();
  if (provider === "claude") { expect(saved.args).toContain(request.mcpConfigFile); expect(saved.args).toContain("--append-system-prompt"); expect(saved.args).toContain("Named Claude"); }
  else expect(saved.args).toContain('developer_instructions="Use the repository instructions"');
  expect(provider === "codex" ? saved.home : saved.claude).toBe(directory);
  if (provider === "codex") expect(saved.yhome).toBe(directory);
  fs.writeFileSync(fixture, "process.stdin.resume();process.stdin.on('end',()=>process.exit(0));");
  await expect(runProvider(request, () => {})).rejects.toThrow("no completed final");
});

it.runIf(process.platform === "win32")("runs a cmd wrapper from a path with spaces and shell metacharacters, preserving Codex effort", async () => {
  const wrapper = path.join(directory, "fake wrapper.cmd");
  const fixture = path.resolve("scripts/fixtures/agent-cli.mjs");
  fs.writeFileSync(wrapper, `@echo off\r\n"${process.execPath}" "${fixture}" %*\r\n`);
  const request = spec("codex", "literal & input\nsecond line"); request.account = { provider: "codex", id: "test", executable: wrapper, home: directory };
  const result = await runProvider(request, () => {});
  expect(result.text).toBe("fixture-result: literal & input\nsecond line");
  const call = JSON.parse(fs.readFileSync(path.join(directory, "fixture-calls.jsonl"), "utf8"));
  expect(call.args).toContain('model_reasoning_effort="medium"');
});

it("isolates named profiles from inherited credentials and conversation identity", () => {
  vi.stubEnv("YCODEX_HOME", "old"); vi.stubEnv("CODEX_THREAD_ID", "parent"); vi.stubEnv("ANTHROPIC_API_KEY", "inherited");
  const env = agentAccountEnvironment({ provider: "codex", id: "work", home: directory });
  expect(env.YCODEX_HOME).toBe(directory); expect(env.CODEX_THREAD_ID).toBeUndefined(); expect(env.ANTHROPIC_API_KEY).toBeUndefined();
});

it("reports continuing stdout/stderr chunk activity before newline parsing, without copying text or idle heartbeats", async () => {
  const request = cliSpec("codex", `
    for (let i = 0; i < 8; i++) {
      process.stdout.write('service-chunk ');
      process.stderr.write('stderr-secret ');
      await new Promise(resolve => setTimeout(resolve, 90));
    }
    process.stdout.write('\\n');
    await new Promise(resolve => setTimeout(resolve, 400));
    for (const event of ${JSON.stringify(codexFinal)}) process.stdout.write(JSON.stringify(event) + '\\n');
  `);
  const events: Array<{ type: string; data: any; at: number }> = [];
  await runProvider(request, (type, data) => events.push({ type, data, at: performance.now() }));
  for (const channel of ["stdout", "stderr"]) {
    const activities = events.filter(event => event.type === "provider.activity" && event.data.channel === channel);
    expect(activities.length).toBeGreaterThanOrEqual(3);
    expect(activities.length).toBeLessThanOrEqual(channel === "stdout" ? 5 : 4);
    expect(activities.every(event => Object.keys(event.data).join() === "channel")).toBe(true);
    for (let i = 1; i < activities.length; i++) expect(activities[i].at - activities[i - 1].at).toBeGreaterThanOrEqual(240);
    expect(events.indexOf(activities[0])).toBeLessThan(events.findIndex(event => event.type === "diagnostic"));
  }
  expect(events.some(event => event.type === "provider.error")).toBe(false);
  const stderrActivities = events.filter(event => event.type === "provider.activity" && event.data.channel === "stderr");
  const firstMessage = events.find(event => event.type === "message.completed")!;
  expect(firstMessage.at - stderrActivities.at(-1)!.at).toBeGreaterThan(400);
});

const providerErrors = [
  { type: "error", code: "rate_limit_exceeded", message: "retry later", http_status: 429, resets_at: 1800000000, window_minutes: 300 },
  { type: "turn.failed", error: { code: "usage_limit_exceeded", type: "provider", message: "retry later", http_status: 429, reset: { at: "later" }, window: { minutes: 10080 } } },
  { type: "item.completed", item: { type: "error", code: "context_window_exceeded", message: "context full", http_status: 400 } },
  { type: "result", subtype: "error_max_budget_usd", is_error: true, result: "budget reached", errors: ["budget evidence"], code: "budget", http_status: 429, reset: "later", window: "session" }
];
it.each(providerErrors)("preserves the original $type provider error envelope with codes/status/reset/window", async envelope => {
  const request = cliSpec(envelope.type === "result" ? "claude" : "codex", `console.log(JSON.stringify(${JSON.stringify(envelope)}));`);
  const events: any[] = [];
  await expect(runProvider(request, (type, data) => events.push({ type, data }))).rejects.toThrow();
  expect(events.filter(event => event.type === "provider.error")).toEqual([{ type: "provider.error", data: envelope }]);
});

it.each([false, true])("keeps nonfatal error items as evidence without failing a completed exit-zero Codex turn (warnings after final: %s)", async afterFinal => {
  const warnings = [configWarning, { ...configWarning, item: { ...configWarning.item, id: "item_1", message: "An arbitrary diagnostic, not a keyword allowlist" } }];
  const protocol = afterFinal ? [...codexFinal, ...warnings] : [...warnings, ...codexFinal];
  const request = cliSpec("codex", `for (const event of ${JSON.stringify(protocol)}) process.stdout.write(JSON.stringify(event) + '\\n');`);
  const events: any[] = [];
  expect((await runProvider(request, (type, data) => events.push({ type, data }))).text).toBe("done");
  expect(events.filter(event => event.type === "provider.error").map(event => event.data)).toEqual(warnings);
  expect(events.find(event => event.type === "provider.exited")?.data).toEqual({ exitCode: 0, signal: null, completionType: "turn.completed" });
});

it.each([
  { name: "missing completion", protocol: [configWarning, codexFinal[0]], code: 0, completionType: null },
  { name: "missing final", protocol: [configWarning, codexFinal[1]], code: 0, completionType: "turn.completed" },
  { name: "empty final", protocol: [configWarning, { type: "item.completed", item: { type: "agent_message", text: " " } }, codexFinal[1]], code: 0, completionType: "turn.completed" },
  { name: "nonzero exit despite final", protocol: [configWarning, ...codexFinal], code: 7, completionType: "turn.completed" }
])("does not mistake warnings for success with $name", async ({ protocol, code, completionType }) => {
  const events: any[] = [];
  const request = cliSpec("codex", `for (const event of ${JSON.stringify(protocol)}) process.stdout.write(JSON.stringify(event) + '\\n'); process.exitCode = ${code};`);
  await expect(runProvider(request, (type, data) => events.push({ type, data }))).rejects.toThrow(code ? "CLI exited 7" : "unrecognized configuration");
  expect(events.find(event => event.type === "provider.exited")?.data).toEqual({ exitCode: code, signal: null, completionType });
});

it.each([providerErrors[0], providerErrors[1], providerErrors[3]])("does not clear a terminal $type error after a later successful final and exit zero", async envelope => {
  const claude = envelope.type === "result";
  const final = claude ? [{ type: "result", subtype: "success", is_error: false, result: "done" }] : codexFinal;
  const events: any[] = [];
  const request = cliSpec(claude ? "claude" : "codex", `for (const event of ${JSON.stringify([envelope, ...final])}) process.stdout.write(JSON.stringify(event) + '\\n');`);
  await expect(runProvider(request, (type, data) => events.push({ type, data }))).rejects.toThrow();
  expect(events.filter(event => event.type === "provider.error").map(event => event.data)).toEqual([envelope]);
  expect(events.find(event => event.type === "provider.exited")?.data).toEqual({ exitCode: 0, signal: null, completionType: claude ? "result" : "turn.completed" });
});

it("redacts nonfatal diagnostics while preserving their original envelope and successful outcome", async () => {
  vi.stubEnv("PROVIDER_TEST_TOKEN", "private-test-secret");
  const warning = { ...configWarning, item: { ...configWarning.item, message: "notice private-test-secret", access_token: "another-secret" } };
  const events: any[] = [];
  const request = cliSpec("codex", `for (const event of ${JSON.stringify([warning, ...codexFinal])}) process.stdout.write(JSON.stringify(event) + '\\n');`);
  expect((await runProvider(request, (type, data) => events.push({ type, data }))).text).toBe("done");
  expect(events.find(event => event.type === "provider.error")?.data).toEqual({ ...warning, item: { ...warning.item, message: "notice [redacted]", access_token: "[redacted]" } });
});

it("redacts provider error evidence without dropping its structure or inventing a quota source", async () => {
  vi.stubEnv("PROVIDER_TEST_TOKEN", "private-test-secret");
  const request = cliSpec("codex", `console.log(JSON.stringify({ type: 'turn.failed', error: { code: 'unknown_failure', message: 'private-test-secret Bearer secret-token sk-test_secret', access_token: 'different-access-secret', http_status: 503, window: { unknown: true } } }));`);
  const events: any[] = [];
  await expect(runProvider(request, (type, data) => events.push({ type, data }))).rejects.toThrow("[redacted]");
  const error = events.find(event => event.type === "provider.error").data;
  expect(error).toMatchObject({ type: "turn.failed", error: { code: "unknown_failure", http_status: 503, access_token: "[redacted]", window: { unknown: true } } });
  expect(JSON.stringify(error)).not.toMatch(/private-test-secret|different-access-secret|secret-token|sk-test_secret/);
  expect(error).not.toHaveProperty("quota");
});

it("keeps command updates separate from completion and never treats assistant/tool/stderr error claims as provider evidence", async () => {
  const quoted = JSON.stringify(providerErrors[0]);
  const protocol = [
    { type: "item.started", item: { type: "command_execution", id: "tool-1", command: "inspect", aggregated_output: "" } },
    { type: "item.updated", item: { type: "command_execution", id: "tool-1", aggregated_output: "first chunk" } },
    { type: "item.updated", item: { type: "command_execution", id: "tool-1", aggregated_output: "first chunk\n" + quoted } },
    { type: "item.updated", item: { type: "command_execution", id: "tool-1", status: "in_progress" } },
    { type: "item.unknown", item: { type: "command_execution", id: "tool-1", aggregated_output: quoted } },
    { type: "item.completed", item: { type: "command_execution", id: "tool-1", command: "inspect", aggregated_output: "first chunk\n" + quoted, exit_code: 0 } },
    { type: "item.completed", item: { type: "agent_message", text: quoted } }, { type: "turn.completed", usage: {} }
  ];
  const request = cliSpec("codex", `process.stderr.write(${JSON.stringify(quoted)}); for (const event of ${JSON.stringify(protocol)}) console.log(JSON.stringify(event));`);
  const events: any[] = [];
  expect((await runProvider(request, (type, data) => events.push({ type, data }))).text).toBe(quoted);
  expect(events.filter(event => event.type.startsWith("tool.")).map(event => event.type)).toEqual(["tool.started", "tool.output", "tool.output", "tool.completed"]);
  expect(events.filter(event => event.type === "tool.output").map(event => event.data)).toEqual([
    { id: "tool-1", command: "inspect", output: "first chunk" }, { id: "tool-1", command: "inspect", output: "first chunk\n" + quoted }
  ]);
  expect(events.find(event => event.type === "tool.completed").data).toEqual({ id: "tool-1", command: "inspect", output: "first chunk\n" + quoted, exitCode: 0 });
  expect(events.some(event => event.type === "provider.error")).toBe(false);
});

it("does not manufacture a provider envelope from an exit code, stderr or a bootstrap error", async () => {
  const events: any[] = [];
  const request = cliSpec("codex", "process.stderr.write('ERROR: rate limit exceeded'); process.exit(1);");
  await expect(runProvider(request, (type, data) => events.push({ type, data }))).rejects.toThrow("rate limit");
  request.account.executable = path.join(directory, "absent.exe");
  await expect(runProvider(request, (type, data) => events.push({ type, data }))).rejects.toThrow();
  expect(events.some(event => event.type === "provider.error")).toBe(false);
});

it("preserves Claude Bash tool events and does not promote assistant/tool claims to provider errors", async () => {
  const quoted = JSON.stringify(providerErrors[0]);
  const protocol = [
    { type: "assistant", message: { content: [{ type: "tool_use", id: "bash-1", name: "Bash", input: { command: "inspect" } }, { type: "text", text: quoted }] } },
    { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "bash-1", content: quoted }] } },
    { type: "result", subtype: "success", is_error: false, result: "done" }
  ];
  const events: any[] = [];
  await runProvider(cliSpec("claude", `for (const event of ${JSON.stringify(protocol)}) console.log(JSON.stringify(event));`), (type, data) => events.push({ type, data }));
  expect(events.filter(event => event.type.startsWith("tool."))).toEqual([
    { type: "tool.started", data: { id: "bash-1", command: "inspect" } },
    { type: "tool.completed", data: { id: "bash-1", command: "inspect", output: quoted } }
  ]);
  expect(events.some(event => event.type === "provider.error")).toBe(false);
});
