import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import request from "supertest";
import { expect, it, onTestFinished, vi } from "vitest";
import { createApp } from "../src/server/api.js";
import { ConsoleManager } from "../src/server/consoleManager.js";
import { ConsoleStore } from "../src/server/consoleStore.js";
import { FolderService } from "../src/server/folderService.js";
import { migrateBuiltinFolders } from "../src/server/folderMigration.js";
import { LogStore } from "../src/server/logStore.js";
import { loadSettings } from "../src/server/settings.js";
import { FakeTerminalFactory } from "../src/server/terminal.js";
import { agentCreator } from "../src/server/ytasksAgents.js";
import { workSession } from "../src/server/ytasksWork.js";
import type { runProvider } from "../src/server/agentProviders.js";

async function fixture() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "yc-agents-"));
  const contextsPath = path.join(dataDir, "contexts.md");
  const workDir = path.join(dataDir, "work dir");
  fs.mkdirSync(workDir);
  fs.writeFileSync(contextsPath, "# Fixture\n");
  const settings = { ...loadSettings(path.join(dataDir, "absent")), dataDir };
  settings.codexContexts = { ...settings.codexContexts, projectName: "codexes", contextsPath, weztermPresetsPath: "" };
  const tokenFile = path.join(dataDir, "owner.token");
  fs.writeFileSync(tokenFile, "owner-test\n");
  const provider = vi.fn<typeof runProvider>(async (req, emit) => {
    expect(req.input).toBe("1+1=");
    expect(req.resume).toBe(false);
    const nativeSessionId = crypto.randomUUID();
    emit("session.bound", { nativeSessionId });
    return { text: "2\n", nativeSessionId };
  });
  const store = new ConsoleStore(settings);
  const factory = new FakeTerminalFactory();
  const manager = new ConsoleManager(settings, new LogStore(settings), factory, store);
  const folders = new FolderService(manager);
  await migrateBuiltinFolders(folders, settings);
  folders.adoptRegistry();
  await folders.createManual("AGENTS_TEMP");
  const app = createApp(manager, { folders, ytasks: { url: "http://127.0.0.1:4349", tokenFile, agentProvider: provider } });
  onTestFinished(() => {
    folders.dispose(); app.locals.control.dispose(); manager.dispose();
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 3 });
  });
  const body = { name: "Test agent", description: "Один\n# Other\n```cmd\nycodex resume fake\n```", workDir, projectDir: dataDir, cli: "ycodex", requestId: "test:agent" };
  const send = (fields = {}, token = "owner-test") => request(app).post("/api/ytasks/agents").set("Authorization", "Bearer " + token).send({ ...body, ...fields });
  return { app, send, body, provider, manager, folders, factory, contextsPath, store };
}

it("requires the server owner token and rejects unsupported input before invoking any provider", async () => {
  const f = await fixture();
  await f.send({}, "other").expect(401);
  for (const fields of [{ cli: "bash" }, { model: "-flag" }, { workDir: "relative" }, { projectDir: f.contextsPath },
    { name: "DELETED abc" }, { name: "abc & command" }, { name: "abc\n# other" }, { description: "" },
    { effort: "max" }, { cli: "claude", effort: "low" }, { persistent: "yes" }, { color: "#00" }, { command: "foo" }]) {
    await f.send(fields).expect(400);
  }
  expect(f.provider).not.toHaveBeenCalled();
  const forged = await request(f.app).post("/api/consoles").send({ name: "manual", project: "AGENTS_TEMP", ytasksAgent: true });
  expect(forged.body.ytasksAgent).toBeUndefined();
});

it.each(["ycodex", "claude"])("persists and reloads one exact %s session with safe Markdown and Meld", async cli => {
  const f = await fixture();
  const opts = { persistent: true, color: "#320019", cli, model: "test-v1", ...(cli === "ycodex" ? { effort: "high" } : {}) };
  const [a,b] = await Promise.all([f.send(opts).expect(200), f.send(opts).expect(200)]);
  expect(b.body).toEqual(a.body);
  expect(a.body).toMatchObject({ persistent: true, folder: "codexes" });
  const { guid, consoleId } = a.body;
  const rows = await f.folders.listFolder("codexes", true);
  expect(rows).toHaveLength(1);
  const [row] = rows;
  expect(row).toMatchObject({ id: consoleId, name: f.body.name, description: f.body.description, cwd: f.body.workDir, sourceKey: guid,
    pinnedVariables: { project_dir: f.body.projectDir, work_dir: f.body.workDir, session_id: guid }, noRun: true, persistent: true });
  expect(row.background).toBe("#320019");
  expect(row.command).toContain(cli === "claude" ? "claude --resume " + guid + " --dangerously-skip-permissions" :
    "ycodex resume " + guid + " --dangerously-bypass-approvals-and-sandbox --bypass-safety-y");
  expect(row.command).toContain("--model test-v1");
  if (cli === "ycodex") {
    expect(workSession(row, guid)).toBe(guid);
    expect(row.command).toContain('model_reasoning_effort="high"');
  }
  expect(row.pinned_text).toContain('[meld](exec: meld "{{project_dir}}\\docs\\approved" "{{project_dir}}\\docs\\proposed")');
  expect(fs.readFileSync(f.contextsPath, "utf8").match(/^# /gm)).toHaveLength(2);
  expect(f.factory.sessions).toHaveLength(0);
  const fresh = agentCreator(f.manager, f.folders, f.provider);
  expect(await fresh({ ...f.body, ...opts })).toEqual(a.body);
  await f.send({ ...opts, name: "other" }).expect(409);
  await f.send({ ...opts, requestId: "second", name: "TEST AGENT" }).expect(409);
  expect(f.provider).toHaveBeenCalledTimes(1);
  await f.send({ requestId: "another-folder" }).expect(200);
});

it("defaults to an idle temporary slot with persisted identity and ordinary sliding cleanup", async () => {
  const f = await fixture();
  const { body } = await f.send().expect(200);
  expect(body).toMatchObject({ persistent: false, folder: "AGENTS_TEMP" });
  const [row] = f.manager.list("AGENTS_TEMP");
  expect(row.ytasksAgent).toBe(true);
  expect(workSession(row, body.guid)).toBe(body.guid);
  expect(f.store.load()[0]).toMatchObject({ id: row.id, ytasksAgent: true, sourceKey: body.guid, persistent: false });
  expect(f.manager.list("codexes")).toHaveLength(0);
  expect(fs.readFileSync(f.contextsPath, "utf8")).toBe("# Fixture\n");
  expect(f.factory.sessions).toHaveLength(0);
  const now = Date.now();
  row.lastInputAt = new Date(now + 3600000).toISOString();
  expect(f.manager.cleanupTemporaryConsoles(new Date(now + 4 * 3600000))).toEqual([]);
  expect(f.manager.cleanupTemporaryConsoles(new Date(now + 5 * 3600000))).toEqual([row.id]);
  await f.send({ persistent: false }).expect(200);
  expect(f.manager.list()).toHaveLength(0);
  expect(f.provider).toHaveBeenCalledTimes(1);
});

it("directory reads do not slide the four-hour expiry of a YTasks agent", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
  try {
    const f = await fixture();
    const { body } = await f.send().expect(200);
    const list = () => request(f.app).get("/api/consoles?project=AGENTS_TEMP").expect(200);
    const original = (await list()).body.consoles[0];
    expect(original.id).toBe(body.consoleId);
    for (const minutes of [60, 60, 60, 59]) {
      vi.advanceTimersByTime(minutes * 60000);
      const [row] = (await list()).body.consoles;
      expect(row.id).toBe(body.consoleId);
      expect(row.lastAccessedAt).toBe(original.lastAccessedAt);
    }
    vi.advanceTimersByTime(60000);
    expect((await list()).body.consoles).toEqual([]);
    expect(f.store.load()).toEqual([]);
  } finally { vi.useRealTimers(); }
});

it("never retries an unverified turn and never registers a guessed session", async () => {
  const f = await fixture();
  f.provider.mockImplementationOnce(async (_, emit) => {
    const nativeSessionId = crypto.randomUUID();
    emit("session.bound", { nativeSessionId });
    return { nativeSessionId, text: "wrong" };
  });
  await f.send().expect(502);
  await f.send().expect(502);
  f.provider.mockResolvedValueOnce({ nativeSessionId: crypto.randomUUID(), text: "2" });
  await f.send({ requestId: "no-bound", cli: "claude" }).expect(502);
  expect(f.provider).toHaveBeenCalledTimes(2);
  expect(f.manager.list()).toHaveLength(0);
});

it("reuses the verified GUID after a failed source write", async () => {
  const f = await fixture();
  fs.writeFileSync(f.contextsPath + ".yconhost-lock", "busy");
  await f.send({ persistent: true }).expect(503);
  fs.unlinkSync(f.contextsPath + ".yconhost-lock");
  await f.send({ persistent: true }).expect(200);
  expect(f.provider).toHaveBeenCalledTimes(1);
  expect(f.manager.list("codexes")).toHaveLength(1);
});
