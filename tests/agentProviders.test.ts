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
