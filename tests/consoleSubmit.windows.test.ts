import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { pathToFileURL } from "node:url";
import { expect, it } from "vitest";
import { TerminalHost } from "../src/server/terminalHost.js";
import { RuntimeClient } from "../src/server/runtimeClient.js";
import { ConsoleManager } from "../src/server/consoleManager.js";
import { LogStore } from "../src/server/logStore.js";
import { loadSettings } from "../src/server/settings.js";
import { createApp } from "../src/server/api.js";
import { codexComposer } from "../src/server/consoleInput.js";
import { taskSignal, YTasksWork } from "../src/server/ytasksWork.js";

async function until(check: () => boolean | Promise<boolean>, timeout = 20000) {
  const deadline = Date.now() + timeout;
  while (!await check()) { if (Date.now() > deadline) throw new Error("Real Codex submit test timed out"); await new Promise(resolve => setTimeout(resolve, 100)); }
}
const executable = process.env.YCONHOST_TEST_CODEX_EXE ?? "D:/ProgsReady/ycodex/current/bin/codex.exe";

it.runIf(process.platform === "win32" && process.env.YCONHOST_TEST_REAL_CODEX === "1" && fs.existsSync(executable))("submits real isolated Codex multiline messages once, preserves human drafts, and observes busy/delayed input over HTTP/MCP", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "yconhost-submit-"));
  const home = path.join(root, "profile"); fs.mkdirSync(home);
  const audit: any = { at: new Date().toISOString(), cases: [] };
  let offers: object[] = [];
  const checks: any[] = [];
  let slow = false;
  const mock = http.createServer(async (req, res) => {
    if (req.url === "/internal/yconsole/receipt") {
      let body = "";
      for await (const chunk of req) body += chunk;
      const check = JSON.parse(body);
      checks.push(check);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, current: true, confirmed: true, receipt: { callId: "fixture", at: new Date().toISOString(), channel: check.channel } }));
      return;
    }
    if (req.url === "/internal/yconsole/work") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ observedAt: new Date().toISOString(), items: offers }));
      return;
    }
    for await (const _chunk of req) { /* Consume the local request, never forward it. */ }
    if (slow) await new Promise(resolve => setTimeout(resolve, 2500));
    if (res.destroyed) return;
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    const id = crypto.randomUUID();
    const item = { id: `msg_${id}`, type: "message", status: "completed", role: "assistant", content: [{ type: "output_text", text: "Fixture OK", annotations: [] }] };
    const response = { id: `resp_${id}`, object: "response", status: "completed", output: [item], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } };
    for (const event of [{ type: "response.created", response: { ...response, status: "in_progress", output: [] } }, { type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress", content: [] } }, { type: "response.output_text.delta", item_id: item.id, output_index: 0, content_index: 0, delta: "Fixture OK" }, { type: "response.output_item.done", output_index: 0, item }, { type: "response.completed", response }]) res.write(`data: ${JSON.stringify(event)}\n\n`);
    res.end();
  });
  await new Promise<void>(resolve => mock.listen(0, "127.0.0.1", resolve));
  const mockPort = (mock.address() as any).port;
  fs.writeFileSync(path.join(home, "config.toml"), `model = "fixture"\nmodel_provider = "local"\n[model_providers.local]\nname = "Local fixture"\nbase_url = "http://127.0.0.1:${mockPort}/v1"\nwire_api = "responses"\nrequires_openai_auth = false\n[projects.${JSON.stringify(root)}]\ntrust_level = "trusted"\n`);
  fs.appendFileSync(path.join(home, "config.toml"), '[tui]\nstatus_line = ["model", "thread-id", "run-state"]\n');
  const settings = { ...loadSettings(path.join(root, "absent")), dataDir: path.join(root, "state") };
  settings.terminal = { ...settings.terminal, host: "standard", cols: 160, rows: 45 };
  const broker = new TerminalHost(settings); await broker.listen();
  const client = new RuntimeClient(settings.dataDir);
  const manager = new ConsoleManager(settings, new LogStore(settings), client); await manager.initializeRuntime();
  const app = createApp(manager); const server = http.createServer(app);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as any).port;
  audit.port = port; audit.mockPort = mockPort;
  const api = async (url: string, body: unknown) => { const r = await fetch(`http://127.0.0.1:${port}${url}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }); const v = await r.json(); expect(r.ok, JSON.stringify(v)).toBe(true); return v; };
  const messages = (): string[] => {
    const records: any[] = [];
    if (!fs.existsSync(path.join(home, "sessions"))) return [];
    for (const file of fs.readdirSync(path.join(home, "sessions"), { recursive: true, encoding: "utf8" }).filter(file => file.endsWith(".jsonl"))) {
      for (const line of fs.readFileSync(path.join(home, "sessions", file), "utf8").split("\n")) { try { records.push(JSON.parse(line)); } catch { /* A writer may have a partial last line. */ } }
    }
    // Original Codex and paginated YCodex use different canonical user events.
    return records.filter(r => r.type === "event_msg" && (r.payload.type === "user_message" || r.payload.type === "item_completed" && r.payload.item?.type === "UserMessage"))
      .map(r => r.payload.message ?? r.payload.item.content.map((c: any) => c.text ?? "").join(""));
  };
  let slotId: string | undefined;
  try {
    const slot = manager.create({ name: "Isolated submit verification", cwd: root, shell: "cmd.exe", args: ["/d", "/c", `set "CODEX_HOME=${home}"&& set "YCODEX_HOME=${home}"&& "${executable}" --no-daemon --bypass-safety-y --dangerously-bypass-approvals-and-sandbox --disable memories "BOOT fixture"`] });
    slotId = slot.id;
    const composer = async () => codexComposer(await manager.terminalScreen(slot.id));
    await until(async () => { const s = await composer(); return s.ready && s.empty && s.history.includes("Fixture OK"); });
    const write = (data: string, waitForUserConfirmation: boolean) => api(`/api/consoles/${slot.id}/input`, { data, waitForUserConfirmation });
    const missing = await fetch(`http://127.0.0.1:${port}/api/consoles/${slot.id}/input`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ data: "MISSING-BOOLEAN-MUST-NOT-SEND" }) });
    expect(missing.status).toBe(400);
    const missingMcp = await api("/mcp", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "write_console", arguments: { id: slot.id, data: "MISSING-BOOLEAN-MUST-NOT-SEND" } } });
    expect(missingMcp.result.isError).toBe(true);
    expect((await composer()).empty).toBe(true);
    expect(messages().some(text => text.includes("MISSING-BOOLEAN-MUST-NOT-SEND"))).toBe(false);
    audit.cases.push({ name: "required boolean missing over HTTP and MCP", rejectedBeforeWrite: true });
    const first = `AUTO-${crypto.randomUUID()}\nSecond line with spaces\nThird line`;
    const sent = await write(first, false); expect(sent.status).toBe("submitted");
    await until(() => messages().includes(first));
    audit.cases.push({ name: "multiline auto", ...sent, nativeCount: messages().filter(m => m === first).length });
    await until(async () => (await composer()).empty);

    const draft = `HUMAN-${crypto.randomUUID()}\nConfirm manually`;
    const prepared = await write(draft, true); expect(prepared.status).toBe("draft");
    await new Promise(resolve => setTimeout(resolve, 500)); expect(messages()).not.toContain(draft);
    const refused = await write("MUST NOT APPEND", true); expect(refused.status).toBe("error");
    expect((await composer()).draft).not.toContain("MUST NOT APPEND");
    const separate = "SEPARATE-" + crypto.randomUUID();
    const sentAroundDraft = await write(separate, false);
    expect(sentAroundDraft).toMatchObject({ status: "submitted", draftRestored: true });
    expect((await composer()).draft).toEqual(draft);
    await until(() => messages().includes(separate));
    expect(messages()).not.toContain(draft);
    expect(messages().filter(m => m === separate)).toHaveLength(1);
    await manager.write(slot.id, "\r"); // Simulates the human's single Enter, not a client auto-submit.
    await until(() => messages().includes(draft));
    audit.cases.push({ name: "human confirmation and foreign draft refusal", ...prepared, refused: refused.status, nativeCount: messages().filter(m => m === draft).length });
    await until(async () => { const s = await composer(); return s.empty && !/Working \(/.test(s.history); });

    const single = "Набранный текст " + crypto.randomUUID();
    await manager.write(slot.id, single);
    await until(async () => (await composer()).draft === single);
    const independent = "Independent " + crypto.randomUUID() + "\nSecond line";
    const throughMcp = await api("/mcp", { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "write_console", arguments: { id: slot.id, data: independent, waitForUserConfirmation: false } } });
    expect(JSON.parse(throughMcp.result.content[0].text)).toMatchObject({ status: "submitted", draftRestored: true });
    await until(() => messages().includes(independent));
    expect((await composer()).draft).toEqual(single);
    expect(messages()).not.toContain(single);
    await manager.write(slot.id, "\r");
    await until(() => messages().includes(single));
    for (const text of [independent, single]) expect(messages().filter(m => m === text)).toHaveLength(1);
    await until(async () => { const s = await composer(); return s.empty && s.status === "ready"; });

    slow = true;
    const busyFirst = `SLOW-${crypto.randomUUID()}`;
    expect((await write(busyFirst, false)).status).toBe("submitted");
    expect((await composer()).history).toMatch(/Working \(/);
    const busyNext = `BUSY-${crypto.randomUUID()}\nQueued or steered exactly once`;
    const busyResult = await api("/mcp", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "write_console", arguments: { id: slot.id, data: busyNext, waitForUserConfirmation: false } } });
    expect(busyResult.result.isError).not.toBe(true);
    const busy = JSON.parse(busyResult.result.content[0].text);
    expect(["submitted", "queued"]).toContain(busy.status);
    await until(() => messages().includes(busyNext));
    await new Promise(resolve => setTimeout(resolve, 3500));
    for (const text of [first, draft, busyFirst, busyNext]) expect(messages().filter(m => m === text)).toHaveLength(1);
    expect(messages().some(text => text.includes("MUST NOT APPEND"))).toBe(false);
    audit.cases.push({ name: "busy delayed model via MCP", ...busy, nativeCount: messages().filter(m => m === busyNext).length });
    slow = false;
    await until(async () => (await composer()).empty);
    const large = (`\u0417-LARGE-${crypto.randomUUID()}\n` + "Long paste with unicode \u0442\u0435\u0441\u0442. ".repeat(65)).slice(0, 1204) + ".";
    const largeResult = await write(large, false); expect(largeResult.status).toBe("submitted");
    await until(() => messages().includes(large));
    expect(messages().filter(m => m === large)).toHaveLength(1);
    audit.cases.push({ name: "large collapsed Unicode paste", ...largeResult, nativeCount: 1 });
    if (process.env.YCONHOST_TEST_ENTRY_CLIENT) {
      const { consoleWrite } = await import(pathToFileURL(path.resolve(process.env.YCONHOST_TEST_ENTRY_CLIENT)).href);
      const entryConfig = { yconsoleUrl: `http://127.0.0.1:${port}/mcp` };
      const missing = await consoleWrite(entryConfig, { id: slot.id, data: "ENTRY-MISSING-MUST-NOT-SEND" }, new AbortController().signal);
      expect(missing.isError).toBe(true);
      expect(messages().some(text => text.includes("ENTRY-MISSING-MUST-NOT-SEND"))).toBe(false);
      const text = `ENTRY-${crypto.randomUUID()}\nSingle upstream text operation`;
      const forwarded = await consoleWrite(entryConfig, { id: slot.id, data: text, waitForUserConfirmation: false }, new AbortController().signal);
      expect(forwarded.isError).not.toBe(true);
      const result = JSON.parse(forwarded.content[0].text);
      expect(result.status).toBe("submitted");
      await until(() => messages().includes(text));
      expect(messages().filter(m => m === text)).toHaveLength(1);
      const human = `ENTRY-HUMAN-${crypto.randomUUID()}`;
      const prepared = await consoleWrite(entryConfig, { id: slot.id, data: human, waitForUserConfirmation: true }, new AbortController().signal);
      expect(JSON.parse(prepared.content[0].text).status).toBe("draft");
      expect(messages()).not.toContain(human);
      await manager.write(slot.id, "\r");
      await until(() => messages().includes(human));
      expect(messages().filter(m => m === human)).toHaveLength(1);
      audit.cases.push({ name: "actual llm_entry_mcp client interoperability", ...result, nativeCount: 1, humanConfirmation: true, missingBooleanRefused: true });
    }
    // Resume only the isolated fixture, exactly as an already-open codexes
    // slot. The /work response and inference endpoint both live on loopback.
    await until(async () => (await composer()).status === "ready");
    const sessionId = (await composer()).sessionId!;
    expect(sessionId).toBeTruthy();
    manager.stop(slot.id);
    slotId = undefined;
    const command = `set "CODEX_HOME=${home}"&& set "YCODEX_HOME=${home}"&& set "PATH=${path.dirname(executable)};%PATH%"&& codex.exe --no-daemon resume ${sessionId} --disable memories`;
    const live = manager.registerConsole({ name: "live-test", project: settings.codexContexts.projectName,
      sourceKey: sessionId, sourceValues: { session_id: sessionId }, shell: "cmd.exe", cwd: root,
      command, args: ["/d", "/c", command], start: true });
    slotId = live.id;
    const current = async () => codexComposer(await manager.terminalScreen(live.id));
    await until(async () => { const s = await current(); return s.sessionId === sessionId && s.status === "ready"; });
    const runId = live.runId;
    const tokenFile = path.join(root, "fixture.token");
    fs.writeFileSync(tokenFile, "test");
    const config = { url: `http://127.0.0.1:${mockPort}`, tokenFile };
    const deliveryId = crypto.randomUUID();
    const signal = taskSignal(deliveryId);
    offers = [{ consoleId: live.id, taskId: 1, deliveryId, sessionId, status: "queued", signal }];
    let work = new YTasksWork(manager, app.locals.control, config);
    try {
      await manager.write(live.id, "manual draft");
      await until(async () => (await current()).draft === "manual draft");
      await work.poll();
      expect((await current()).draft).toBe("manual draft");
      await manager.write(live.id, "\x15");
      await until(async () => (await current()).empty);
      await work.poll();
      await until(() => messages().includes(signal));
      await until(() => checks.length > 0);
      expect(checks[0]).toMatchObject({ operation: "check", taskId: 1, channel: "cli", deliveryId });
      work.dispose();
      work = new YTasksWork(manager, app.locals.control, config);
      await work.poll();
      await until(async () => (await current()).status === "ready");
      await work.poll();
      expect(messages().filter(m => m === signal)).toHaveLength(1);
      offers = [{ consoleId: live.id, taskId: 1, deliveryId, sessionId, status: "running", signal, wakeId: crypto.randomUUID() }];
      await until(async () => { await work.poll(); return messages().filter(m => m === signal).length >= 2; });
      work.dispose();
      work = new YTasksWork(manager, app.locals.control, config);
      await until(async () => (await current()).status === "ready");
      await work.poll();
      expect(messages().filter(m => m === signal)).toHaveLength(2);
      expect(app.locals.control.get(live.id).binding).toBeUndefined();
      expect(manager.list().find(row => row.id === live.id)?.runId).toBe(runId);
      audit.cases.push({ name: "YTasks existing live draft to free, restart", nativeCount: 1 });
      audit.cases.push({ name: "YTasks same delivery, new wake, restart", nativeCount: 1 });
    } finally { work.dispose(); }
    audit.ok = true;
  } finally {
    if (slotId) audit.finalScreen = await codexComposer(await manager.terminalScreen(slotId));
    app.locals.folders.dispose(); app.locals.control.dispose(); manager.dispose(); client.disconnect();
    await broker.close(); server.closeAllConnections(); mock.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve())); await new Promise<void>(resolve => mock.close(() => resolve()));
    audit.profile = home;
    fs.mkdirSync("data/console-submit-verification", { recursive: true });
    fs.writeFileSync("data/console-submit-verification/native-smoke.json", JSON.stringify(audit, null, 2));
    // Retain only isolated test artifacts for diagnosis; all test processes are stopped.
  }
}, 90000);
