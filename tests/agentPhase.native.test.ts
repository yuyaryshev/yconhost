import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { expect, it } from "vitest";
import { runProvider } from "../src/server/agentProviders.js";

const mimic = process.env.YCONHOST_TEST_MIMIC;
it.runIf(Boolean(mimic))("runs the real Lite Mimic app-server without an LLM, including a replay mismatch", async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "yconhost-mimic-native-"));
  const manifestFile = path.join(cwd, "manifest.json"), recordingFile = path.join(cwd, "replay.json");
  fs.writeFileSync(manifestFile, JSON.stringify({ runId: "new-run", projectRoot: cwd, classlike: { id: "app" }, stage: "test", input: { id: "input" } }));
  fs.writeFileSync(recordingFile, JSON.stringify({ version: 1, sourceRoot: path.join(cwd, "old"), recordedLiteRoot: path.join(cwd, "old-lite"),
    records: [{ owner: "app", stage: "test", inputId: "input", runId: "old-run", prompt: "Replay this exact input", final: "Recorded result", actions: [] }] }));
  const run = (input: string) => runProvider({ selection: { provider: "mimic", account: "test", model: "mimic" },
    account: { id: "test", provider: "mimic", executable: process.execPath, args: [mimic!] }, phaseMcp: { mcpServers: {} }, manifestFile, recordingFile, cwd, input, resume: false }, () => undefined);
  try {
    expect((await run("Replay this exact input")).text).toBe("Recorded result");
    await expect(run("Different input")).rejects.toThrow("Recorded prompt differs");
  } finally { fs.rmSync(cwd, { recursive: true, force: true }); }
}, 30000);

const ycodex = process.env.YCONHOST_TEST_YCODEX;
it.runIf(Boolean(ycodex))("runs the installed YCodex with a phase MCP and a local Responses fixture, leaving its profile unchanged", async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "yconhost-ycodex-phase-"));
  const home = path.join(cwd, "profile"); fs.mkdirSync(home);
  const manifestFile = path.join(cwd, "manifest.json");
  fs.writeFileSync(manifestFile, '{"stage":"test"}');
  const serverScript = path.join(cwd, "server.cjs");
  fs.writeFileSync(serverScript, `
    if (process.env.SYMCODE_STAGE_MANIFEST !== process.argv[2]) throw Error('Wrong manifest');
    const send = (id, result) => console.log(JSON.stringify({jsonrpc:'2.0', id, result}));
    require('node:readline').createInterface({input: process.stdin}).on('line', line => {
      const p = JSON.parse(line);
      if (p.method === 'initialize') send(p.id,{protocolVersion:p.params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'phase',version:'1'}});
      if (p.method === 'tools/list') send(p.id,{tools:[{name:'phase_marker',description:'Isolated fixture',inputSchema:{type:'object'}}]});
      if (p.id !== undefined && !['initialize','tools/list'].includes(p.method)) console.log(JSON.stringify({jsonrpc:'2.0',id:p.id,error:{code:-32601,message:'Unsupported fixture method'}}));
    });`);
  let requests = 0;
  const mock = http.createServer(async (req, res) => {
    for await (const _chunk of req) { /* Loopback only. */ }
    requests++;
    const id = crypto.randomUUID(), item = { id: "msg_" + id, type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Phase fixture OK", annotations: [] }] };
    const response = { id: "resp_" + id, object: "response", status: "completed", output: [item], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } };
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    for (const event of [{ type: "response.created", response: { ...response, status: "in_progress", output: [] } }, { type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress", content: [] } }, { type: "response.output_item.done", output_index: 0, item }, { type: "response.completed", response }]) res.write(`data: ${JSON.stringify(event)}\n\n`);
    res.end();
  });
  await new Promise<void>(resolve => mock.listen(0, "127.0.0.1", resolve));
  const configFile = path.join(home, "config.toml");
  const config = `model = "fixture"\nmodel_provider = "local"\n[model_providers.local]\nname = "Fixture"\nbase_url = "http://127.0.0.1:${(mock.address() as {port:number}).port}/v1"\nwire_api = "responses"\nrequires_openai_auth = false\n[mcp_servers.inherited]\ncommand = "must-not-launch"\n[projects.${JSON.stringify(cwd)}]\ntrust_level = "trusted"\n`;
  fs.writeFileSync(configFile, config);
  try {
    const events: any[] = [];
    const result = await runProvider({ selection: { provider: "codex", account: "test", model: "fixture" },
      account: { id: "test", provider: "codex", executable: ycodex!, home }, input: "Phase test", cwd, resume: false, manifestFile,
      phaseMcp: { mcpServers: { phase: { command: process.execPath, args: [serverScript, manifestFile] } } } }, (type, data) => events.push({ type, data }), AbortSignal.timeout(40000));
    expect(result.text).toBe("Phase fixture OK");
    expect(result.nativeSessionId).toBeTruthy();
    expect(events).toContainEqual({ type: "mcp.ready", data: { servers: [{ name: "phase", tools: ["phase_marker"] }] } });
    expect(requests).toBeGreaterThan(0);
    expect(fs.readFileSync(configFile, "utf8")).toBe(config);
  } finally { mock.closeAllConnections(); await new Promise<void>(resolve => mock.close(() => resolve())); }
}, 50000);
