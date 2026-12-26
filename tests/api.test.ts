import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/server/api.js";
import { ConsoleManager } from "../src/server/consoleManager.js";
import { ConsoleStore } from "../src/server/consoleStore.js";
import { LogStore } from "../src/server/logStore.js";
import { ProjectStore } from "../src/server/projectStore.js";
import { buildTerminalEnv, mergeWindowsEnvironment, FakeTerminalFactory } from "../src/server/terminal.js";
import type { AppSettings } from "../src/server/types.js";
import { configureCodexFixture } from "./folderFixtures.js";
import { pinnedActionRevision } from "../src/shared/pinnedActions.js";

function testSettings(dataDir: string): AppSettings {
  return {
    host: "127.0.0.1",
    port: 0,
    dataDir,
    defaultShell: "powershell.exe",
    terminal: {
      cols: 160,
      rows: 40,
      scrollback: 0
    },
    log: {
      maxBytes: 1024 * 1024,
      rotateFiles: 2,
      scrollbackBytes: 4096
    },
    cards: {
      maxPerConsole: 500,
      scanTailBytes: 1024 * 1024
    },
    codexContexts: {
      projectName: "codexes",
      contextsPath: path.join(dataDir, "Codex contexts.md"),
      weztermPresetsPath: path.join(dataDir, "yy_wezterm_codexes.lua")
    },
    temporaryConsoles: {
      ttlHours: 4,
      cleanupIntervalMs: 60000
    }
  };
}

async function waitFor(predicate: () => boolean, timeoutMs = 1000): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error("waitFor timeout");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe("HTTP API", () => {
  let dir: string;
  let factory: FakeTerminalFactory;
  let manager: ConsoleManager;
  let app: ReturnType<typeof createApp>;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "yconhost-"));
    factory = new FakeTerminalFactory();
    manager = new ConsoleManager(testSettings(dir), new LogStore(testSettings(dir)), factory);
    app = createApp(manager);
  });

  afterEach(() => { app.locals.folders.dispose(); manager.dispose(); });

  it("reports health", async () => {
    const response = await request(app).get("/api/health").expect(200);
    expect(response.body.ok).toBe(true);
  });

  it("requires boolean text confirmation before any write and keeps UI keystrokes on a separate raw channel", async () => {
    const created = manager.create({ name: "input compatibility", project: "Default", cwd: dir });
    const call = (args: object) => request(app).post("/mcp").send({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "write_console", arguments: { id: created.id, ...args } } });
    const tools = await request(app).post("/mcp").send({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    const schema = tools.body.result.tools.find((tool: any) => tool.name === "write_console").inputSchema;
    for (const name of ["write_console", "send_console_command", "run_console_command", "runtime_start", "runtime_input"]) {
      expect(tools.body.result.tools.find((tool: any) => tool.name === name).description).toContain("Для задач агентам лучше ytasks!");
    }
    expect(schema.properties.waitForUserConfirmation).toEqual({ type: "boolean" });
    expect(schema.required).toEqual(["id", "data", "waitForUserConfirmation"]);
    expect(schema.properties.waitForUserConfirmation).not.toHaveProperty("default");
    await request(app).post(`/api/consoles/${created.id}/input`).send({ data: "must not write" }).expect(400);
    expect((await call({ data: "must not write" })).body.result.isError).toBe(true);
    expect(factory.sessions[0].writes).toEqual([]);
    await request(app).post(`/api/consoles/${created.id}/raw-input`).send({ data: "raw\r" }).expect(200, { ok: true });
    expect(factory.sessions[0].writes).toEqual(["raw\r"]);
    const draftResult = { status: "draft" as const, writeAcknowledged: true, submitKeySent: false, evidence: "composer" as const, message: "draft" };
    const write = vi.spyOn(manager, "writeText").mockResolvedValue(draftResult);
    const draft = await call({ data: "text\nnext", waitForUserConfirmation: true });
    expect(JSON.parse(draft.body.result.content[0].text)).toEqual(draftResult);
    expect(write).toHaveBeenLastCalledWith(created.id, "text\nnext", true);
    const sent = { ...draftResult, status: "submitted" as const, submitKeySent: true, evidence: "tui_history" as const };
    write.mockResolvedValue(sent);
    await request(app).post(`/api/consoles/${created.id}/input`).send({ data: "text", waitForUserConfirmation: false }).expect(200, sent);
    expect(write).toHaveBeenLastCalledWith(created.id, "text", false);
    expect(factory.sessions[0].writes).toEqual(["raw\r"]);
    write.mockRestore();
    for (const invalid of [null, "false", 0]) {
      await request(app).post(`/api/consoles/${created.id}/input`).send({ data: "never", waitForUserConfirmation: invalid }).expect(400);
      expect((await call({ data: "never", waitForUserConfirmation: invalid })).body.result.isError).toBe(true);
    }
    expect(factory.sessions[0].writes).toEqual(["raw\r"]);
  });

  it("launches only saved pinned actions, detects stale data and never writes into the console", async () => {
    const launch = vi.fn().mockResolvedValue({ pid: 123 });
    app = createApp(manager, { folders: app.locals.folders, launchPinnedAction: launch });
    const record = manager.registerConsole({ project: "Default", name: "Meld", cwd: dir, pinned_text: '[meld](exec: meld "{{work_dir}}\\a" "{{work_dir}}\\b")' });
    const current = manager.get(record.id);
    const revision = await pinnedActionRevision(current.pinned_text!, current.pinnedVariables, current.cwd);
    const url = `/api/consoles/${record.id}/pinned-actions`;
    await request(app).post(url).send({ index: 0, revision }).expect(200, { ok: true, pid: 123 });
    expect(launch).toHaveBeenCalledWith({ command: 'meld "{{work_dir}}\\a" "{{work_dir}}\\b"', variables: current.pinnedVariables, cwd: dir });
    expect(factory.sessions).toHaveLength(0);
    expect(manager.get(record.id).status).toBe("idle");
    await request(app).post(url).send({ index: 0, revision: "stale" }).expect(400);
    await request(app).post(url).send({ index: 10, revision }).expect(404);
    await request(app).post(url).send({ index: -1, revision }).expect(400);
    await request(app).post(url).send({ index: 0, revision, command: "injected" }).expect(400);
    await request(app).post(url).set("Origin", "https://foreign.example").send({ index: 0, revision }).expect(400);
    expect(launch).toHaveBeenCalledTimes(1);
    manager.start(record.id);
    launch.mockRejectedValueOnce(new Error("Meld is missing"));
    const failure = await request(app).post(url).send({ index: 0, revision }).expect(400);
    expect(failure.body.error).toBe("Meld is missing");
    expect(factory.sessions[0].writes).toEqual([]);
  });

  it("builds a color-capable terminal environment", () => {
    const env = buildTerminalEnv({ NO_COLOR: "1" });
    expect(env.TERM).toBe("xterm-256color");
    expect(env.COLORTERM).toBe("truecolor");
    expect(env.FORCE_COLOR).toBe("1");
    expect(env.CLICOLOR_FORCE).toBe("1");
    expect(env.NO_COLOR).toBeUndefined();
  });

  it("refreshes Windows environment case-insensitively while retaining inherited tools", () => {
    const env = mergeWindowsEnvironment({ Path: "C:\\old-tools;C:\\Windows", Profile: "stale" }, {
      machine: { PATH: "%SystemRoot%;D:\\ycodex\\bin", SystemRoot: "C:\\Windows" },
      user: { Path: "D:\\user-tools;D:\\ycodex\\bin", PROFILE: "current" }
    });
    expect(env.PATH?.split(";")).toEqual(["C:\\Windows", "D:\\ycodex\\bin", "D:\\user-tools", "C:\\old-tools"]);
    expect(env.PROFILE).toBe("current");
    expect(env.Path).toBeUndefined();
  });

  it("creates, lists, reads, writes and deletes a console", async () => {
    const created = await request(app).post("/api/consoles").send({ name: "dev", command: "echo ok", project: "Default", cwd: dir }).expect(200);
    expect(created.body.name).toBe("dev");

    factory.sessions[0].push("hello\r\n");
    factory.sessions[0].push("\x1b[31merror happened\x1b[0m\r\n");
    factory.sessions[0].push("still running\r\n");
    await new Promise((resolve) => setTimeout(resolve, 600));

    const list = await request(app).get("/api/consoles").expect(200);
    expect(list.body.consoles).toHaveLength(1);
    expect(list.body.consoles[0].unseenErrorCount).toBe(1);

    const snapshot = await request(app).get(`/api/consoles/${created.body.id}`).expect(200);
    expect(snapshot.body.outputTail).toContain("hello");
    expect(snapshot.body.unseenErrorCount).toBe(1);
    expect(snapshot.body.errorMatches.map((item: { line: string }) => item.line)).toContain("error happened");

    const afterView = await request(app).get("/api/consoles").expect(200);
    expect(afterView.body.consoles[0].unseenErrorCount).toBe(1);

    const read = await request(app).post(`/api/consoles/${created.body.id}/read`).expect(200);
    expect(read.body.unseenErrorCount).toBe(0);

    const renamed = await request(app).post(`/api/consoles/${created.body.id}/name`).send({ name: "renamed dev" }).expect(200);
    expect(renamed.body.name).toBe("renamed dev");

    const output = await request(app).get(`/api/consoles/${created.body.id}/output`).expect(200);
    expect(output.body.output).toContain("hello");

    const tail = await request(app).get(`/api/consoles/${created.body.id}/output?tailLines=2`).expect(200);
    expect(tail.body.output).toContain("error happened");

    await request(app).post(`/api/consoles/${created.body.id}/raw-input`).send({ data: "dir\r" }).expect(200);
    expect(factory.sessions[0].writes.at(-1)).toBe("dir\r");

    const state = await request(app).get(`/api/consoles/${created.body.id}/state?tailLines=2`).expect(200);
    expect(state.body.lastInputAt).toBeTruthy();
    expect(state.body.lastOutputAt).toBeTruthy();
    expect(state.body.tail).toContain("still running");
    expect(state.body.tailLines).toEqual(expect.arrayContaining([expect.stringContaining("still running")]));

    await request(app).delete(`/api/consoles/${created.body.id}`).expect(200);
    await request(app).get(`/api/consoles/${created.body.id}`).expect(404);
  });

  it("marks pending cards read before the debounce fires and only shows subsequent errors as unread", async () => {
    const created = await request(app).post("/api/consoles").send({ name: "read-race", cwd: dir }).expect(200);
    factory.sessions[0].push("Error: first failure\r\nWarning: old diagnostic\r\nInfo: old message\r\n");
    const read = await request(app).post(`/api/consoles/${created.body.id}/read`).expect(200);
    expect(read.body.unseenErrorCount).toBe(0);
    expect(read.body.readCardHashes).toHaveLength(3);
    expect(read.body.readCardHashes.every((hash: string) => /^sha256:[a-f0-9]{64}$/.test(hash))).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 600));
    const snapshot = await request(app).get(`/api/consoles/${created.body.id}`).expect(200);
    expect(snapshot.body.cards).toHaveLength(3);
    expect(snapshot.body.cards.every((card: { read: boolean }) => card.read)).toBe(true);
    expect(snapshot.body.unseenErrorCount).toBe(0);
    expect(snapshot.body.outputTail).toContain("first failure");

    factory.sessions[0].push("Error: second failure\r\n");
    await new Promise((resolve) => setTimeout(resolve, 600));
    const updated = await request(app).get(`/api/consoles/${created.body.id}`).expect(200);
    expect(updated.body.unseenErrorCount).toBe(1);
    expect(updated.body.cards.filter((card: { read: boolean }) => !card.read).map((card: { title: string }) => card.title)).toEqual(["Error: second failure"]);
  });

  it("removes idle, exited and running Default slots from persistent state", async () => {
    const settings = testSettings(dir);
    const store = new ConsoleStore(settings);
    const terminalFactory = new FakeTerminalFactory();
    const stored = new ConsoleManager(settings, new LogStore(settings), terminalFactory, store);
    const storedApp = createApp(stored);
    let restored: ConsoleManager | undefined;
    try {
      const idle = stored.registerConsole({ project: "Default", name: "idle", persistent: true });
      const exited = stored.create({ name: "exited", project: "Default" });
      terminalFactory.sessions[0].emit("exit", 0);
      const running = stored.create({ name: "running", project: "Default" });
      const keep = stored.registerConsole({ project: "Default", name: "keep", persistent: true });
      expect([idle.status, exited.status, running.status]).toEqual(["idle", "exited", "running"]);
      for (const record of [idle, exited, running]) {
        await request(storedApp).delete(`/api/consoles/${record.id}`).expect(200);
        await request(storedApp).get(`/api/consoles/${record.id}`).expect(404);
        expect(store.load().some((definition) => definition.id === record.id)).toBe(false);
      }
      expect(terminalFactory.sessions[1].killed).toBe(true);
      stored.dispose();
      restored = new ConsoleManager(settings, new LogStore(settings), new FakeTerminalFactory(), store);
      expect(restored.list().map((record) => record.id)).toEqual([keep.id]);
    } finally { stored.dispose(); restored?.dispose(); }
  });

  it.each([
    ["mywins.json", false], ["mywins.json", true],
    ["my_wins.json", false], ["my_wins.json", true]
  ] as const)("deletes only the requested project entry from %s (running=%s)", async (fileName, running) => {
    const configPath = path.join(dir, fileName);
    const keepConfig = { cmd: "echo keep", background: "STD_GREEN" };
    fs.writeFileSync(configPath, JSON.stringify({ custom: { retain: true }, wins: {
      remove: { cmd: "echo remove", no_run: !running }, keep: keepConfig,
      idle: { cmd: "echo idle", no_run: true }
    } }));
    const created = await request(app).post("/api/batch").set("Sec-Fetch-Site", "same-origin").send({ projectPath: dir }).expect(200);
    const [target, keep, idle] = created.body;
    const sessionsBefore = factory.sessions.length;
    await request(app).delete(`/api/consoles/${target.id}/entry`).send({ confirmed: true }).expect(200);
    const document = JSON.parse(fs.readFileSync(configPath, "utf8"));
    expect(document.custom).toEqual({ retain: true });
    expect(Object.keys(document.wins)).toEqual(["keep", "idle"]);
    expect(document.wins.keep).toEqual(keepConfig);
    expect(manager.list(path.basename(dir)).map((record) => record.id)).toEqual([keep.id, idle.id]);
    expect(manager.get(keep.id)).toMatchObject({ status: "running", pid: keep.pid });
    expect(manager.get(idle.id).status).toBe("idle");
    expect(factory.sessions).toHaveLength(sessionsBefore);
    if (running) expect(factory.sessions[0].killed).toBe(true);
    await request(app).get(`/api/consoles/${target.id}`).expect(404);
    const reloaded = await request(app).post(`/api/projects/${path.basename(dir)}/reload`).expect(200);
    expect(reloaded.body.map((record: { name: string }) => record.name)).toEqual(["keep", "idle"]);
  });

  it("persists read cards across restart and flushes pending project-wide acknowledgements", async () => {
    const settings = testSettings(dir);
    const storedFactory = new FakeTerminalFactory();
    const stored = new ConsoleManager(settings, new LogStore(settings), storedFactory, new ConsoleStore(settings));
    const storedApp = createApp(stored);
    let restored: ConsoleManager | undefined;
    try {
      const first = stored.create({ name: "first", project: "read-project", cwd: dir });
      const second = stored.create({ name: "second", project: "read-project", cwd: dir });
      storedFactory.sessions[0].push("Error: first pending\r\n");
      storedFactory.sessions[1].push("Error: second pending\r\n");
      await request(storedApp).post("/api/projects/read-project/read").expect(200);
      expect(stored.get(first.id).cards[0].read).toBe(true);
      expect(stored.get(second.id).cards[0].read).toBe(true);
      stored.dispose();

      // Older versions stored the normalized diagnostic text as the read key.
      const file = path.join(dir, "consoles.json");
      const definitions = JSON.parse(fs.readFileSync(file, "utf8"));
      definitions.find((item: { id: string }) => item.id === first.id).readCardHashes = ["error:Error: first pending"];
      fs.writeFileSync(file, JSON.stringify(definitions));

      const restoredFactory = new FakeTerminalFactory();
      restored = new ConsoleManager(settings, new LogStore(settings), restoredFactory, new ConsoleStore(settings));
      expect(restoredFactory.sessions).toHaveLength(0);
      expect(restored.get(first.id).unseenErrorCount).toBe(0);
      expect(restored.get(first.id).cards[0].read).toBe(true);
      expect(restored.get(first.id).readCardHashes?.[0]).toMatch(/^sha256:[a-f0-9]{64}$/);
      expect(restored.readOutput(second.id)).toContain("second pending");
    } finally { stored.dispose(); restored?.dispose(); }
  });

  it("creates consoles from my_wins.json in order and keeps no_run entries idle", async () => {
    fs.writeFileSync(
      path.join(dir, "my_wins.json"),
      JSON.stringify({ wins: { watch: { cmd: "npm run watch" }, disabled: { cmd: "npm test", no_run: true } } }),
      "utf8"
    );

    const response = await request(app).post("/api/batch").set("Sec-Fetch-Site", "same-origin").send({ projectPath: dir }).expect(200);
    expect(response.body.map((item: { name: string }) => item.name)).toEqual(["watch", "disabled"]);
    expect(response.body[0]).toMatchObject({ name: "watch", status: "running" });
    expect(response.body[1]).toMatchObject({ name: "disabled", status: "idle", noRun: true });
    expect(factory.sessions).toHaveLength(1);

    await request(app).post(`/api/projects/${path.basename(dir)}/restart-except-no-run`).expect(200);
    expect(factory.sessions).toHaveLength(2);
    const afterRestart = manager.list(path.basename(dir));
    expect(afterRestart.find((item) => item.name === "watch")?.status).toBe("running");
    expect(afterRestart.find((item) => item.name === "disabled")).toMatchObject({ status: "idle", noRun: true });

    await request(app).delete(`/api/consoles/${response.body[0].id}`).expect(200);
    expect(manager.get(response.body[0].id).status).toBe("idle");

    const projects = await request(app).get("/api/projects").expect(200);
    expect(projects.body.projects).toContainEqual(
      expect.objectContaining({
        name: path.basename(dir),
        consoleCount: 2
      })
    );
  });

  it("tracks recent projects, prevents duplicate opens and supports project actions", async () => {
    fs.writeFileSync(path.join(dir, "my_wins.json"), JSON.stringify({ wins: { one: { cmd: "npm run one" }, two: { cmd: "npm run two" } } }), "utf8");
    const settings = testSettings(dir);
    const projectManager = new ConsoleManager(settings, new LogStore(settings), factory, undefined, new ProjectStore(settings));
    const projectApp = createApp(projectManager);

    const opened = await request(projectApp).post("/api/batch").set("Sec-Fetch-Site", "same-origin").send({ projectPath: dir }).expect(200);
    expect(opened.body).toHaveLength(2);
    expect(factory.sessions).toHaveLength(2);

    const duplicate = await request(projectApp).post("/api/batch").set("Sec-Fetch-Site", "same-origin").send({ projectPath: dir }).expect(200);
    expect(duplicate.body).toHaveLength(2);
    expect(factory.sessions).toHaveLength(2);

    const recent = await request(projectApp).get("/api/recent-projects").expect(200);
    expect(recent.body.projects[0]).toMatchObject({ path: dir, name: path.basename(dir) });

    factory.sessions[0].push("Build error\r\n");
    await request(projectApp).post(`/api/projects/${path.basename(dir)}/read`).expect(200);
    expect(projectManager.list(path.basename(dir)).every((item) => item.unseenErrorCount === 0)).toBe(true);

    await request(projectApp).post(`/api/projects/${path.basename(dir)}/stop`).expect(200);
    expect(projectManager.list(path.basename(dir)).every((item) => item.status === "exited")).toBe(true);

    await request(projectApp).post(`/api/projects/${path.basename(dir)}/start`).expect(200);
    expect(projectManager.list(path.basename(dir)).every((item) => item.status === "running")).toBe(true);

    fs.writeFileSync(path.join(dir, "my_wins.json"), JSON.stringify({ wins: { two: { cmd: "npm run two:changed" }, three: { cmd: "npm run three", no_run: true } } }), "utf8");
    const reloaded = await request(projectApp).post(`/api/projects/${path.basename(dir)}/reload`).expect(200);
    expect(reloaded.body.map((item: { name: string }) => item.name)).toEqual(["two", "three"]);
    expect(projectManager.list(path.basename(dir)).map((item) => item.name)).toEqual(["two", "three", "one"]);
    expect(projectManager.list(path.basename(dir))[2]).toMatchObject({ name: "one", orphaned: true, status: "running" });
    expect(projectManager.list(path.basename(dir))[0]).toMatchObject({ name: "two", command: "npm run two:changed" });
    expect(projectManager.list(path.basename(dir))[1]).toMatchObject({ name: "three", status: "idle" });

    await request(projectApp).delete(`/api/projects/${path.basename(dir)}`).expect(200);
    expect(projectManager.list(path.basename(dir))).toHaveLength(0);
  });

  it("validates batch projectPath", async () => {
    await request(app).post("/api/batch").set("Sec-Fetch-Site", "same-origin").send({}).expect(400);
  });

  it("supports MCP-managed projects and registered console slots without mywins", async () => {
    const settings = testSettings(dir);
    const projectStore = new ProjectStore(settings);
    const managedFactory = new FakeTerminalFactory();
    const managedManager = new ConsoleManager(settings, new LogStore(settings), managedFactory, undefined, projectStore);
    const managedApp = createApp(managedManager);

    const project = await request(managedApp).post("/api/projects").set("Sec-Fetch-Site", "same-origin").send({ name: "mcp_project" }).expect(200);
    expect(project.body).toMatchObject({ name: "mcp_project" });

    const projects = await request(managedApp).get("/api/projects").expect(200);
    expect(projects.body.projects).toContainEqual(expect.objectContaining({ name: "mcp_project", consoleCount: 0 }));

    const tools = await request(managedApp).post("/mcp").send({ method: "tools/list" }).expect(200);
    expect(tools.body.tools.map((tool: { name: string }) => tool.name)).toEqual(expect.arrayContaining(["list_projects", "register_console"]));
    expect(tools.body.tools.map((tool: { name: string }) => tool.name)).not.toContain("create_project");

    const registered = await request(managedApp)
      .post("/mcp")
      .send({ method: "tools/call", params: { name: "register_console", arguments: { project: "mcp_project", name: "slot", command: "echo slot", cwd: dir } } })
      .expect(200);
    const slot = JSON.parse(registered.body.content[0].text);
    expect(slot).toMatchObject({ project: "mcp_project", name: "slot", status: "idle", command: "echo slot", persistent: false });
    expect(managedFactory.sessions).toHaveLength(0);

    const reloadedManager = new ConsoleManager(settings, new LogStore(settings), new FakeTerminalFactory(), undefined, projectStore);
    expect(reloadedManager.listProjects()).toContainEqual(expect.objectContaining({ name: "mcp_project" }));
  });

  it("treats MCP-created console slots as temporary unless persistent is requested", async () => {
    const settings = testSettings(dir);
    settings.temporaryConsoles.ttlHours = 4;
    const managedFactory = new FakeTerminalFactory();
    const managedManager = new ConsoleManager(settings, new LogStore(settings), managedFactory, undefined, new ProjectStore(settings));
    const managedApp = createApp(managedManager);

    await request(managedApp).post("/api/projects").set("Sec-Fetch-Site", "same-origin").send({ name: "scratch" }).expect(200);
    const temporary = await request(managedApp)
      .post("/mcp")
      .send({ method: "tools/call", params: { name: "register_console", arguments: { project: "scratch", name: "temp", command: "echo temp", cwd: dir } } })
      .expect(200);
    const tempSlot = JSON.parse(temporary.body.content[0].text);
    expect(tempSlot).toMatchObject({ project: "scratch", name: "temp", status: "idle", persistent: false });

    const permanent = await request(managedApp)
      .post("/mcp")
      .send({ method: "tools/call", params: { name: "register_console", arguments: { project: "scratch", name: "keep", command: "echo keep", cwd: dir, persistent: true } } })
      .expect(200);
    const keepSlot = JSON.parse(permanent.body.content[0].text);
    expect(keepSlot).toMatchObject({ project: "scratch", name: "keep", status: "idle", persistent: true });

    const removed = managedManager.cleanupTemporaryConsoles(new Date(Date.now() + 5 * 60 * 60 * 1000));
    expect(removed).toEqual([tempSlot.id]);
    expect(() => managedManager.get(tempSlot.id)).toThrow(/not found/);
    expect(managedManager.get(keepSlot.id)).toMatchObject({ id: keepSlot.id, persistent: true });
  });

  it("defaults agent and HTTP console creation to Temp without creating other folders", async () => {
    const call = (name: string, args: object) => request(app).post("/mcp")
      .send({ method: "tools/call", params: { name, arguments: args } }).expect(200);
    for (const name of ["create_console", "register_console"]) {
      const response = await call(name, { name, command: "echo temp", cwd: dir });
      expect(response.body.result.isError).not.toBe(true);
      expect(JSON.parse(response.body.result.content[0].text)).toMatchObject({
        project: "Temp", persistent: false, status: name === "register_console" ? "idle" : "running"
      });
      const refused = await call(name, { project: "Other", name: `${name}-unknown`, cwd: dir, persistent: true });
      expect(refused.body.result.isError).toBe(true);
      const explicit = await call(name, { project: " default ", name: `${name}-explicit`, cwd: dir, persistent: true });
      expect(JSON.parse(explicit.body.result.content[0].text)).toMatchObject({ project: "Default", persistent: true });
    }
    expect(manager.listProjects()).toContainEqual(expect.objectContaining({ name: "Temp", type: "manual", consoleCount: 2 }));
    const tools = await request(app).post("/mcp").send({ method: "tools/list" }).expect(200);
    for (const name of ["create_console", "register_console"]) {
      const tool = tools.body.result.tools.find((tool: { name: string }) => tool.name === name);
      expect(tool.description).toContain("Unknown folders are rejected");
      expect(tool.inputSchema.properties.project.default).toBe("Temp");
      expect(tool.inputSchema.required ?? []).not.toContain("project");
    }
    const http = await request(app).post("/api/consoles").send({ name: "UI console", cwd: dir }).expect(200);
    expect(http.body).toMatchObject({ project: "Temp", persistent: false });
    const deleted = manager.cleanupTemporaryConsoles(new Date(Date.now() + 5 * 60 * 60 * 1000));
    expect(deleted).toHaveLength(3);
    expect(manager.list("Temp")).toHaveLength(0);
    expect(manager.list("Default")).toHaveLength(2);
  });

  it("rejects implicit folder creation and refuses persistent Temp slots before starting processes", async () => {
    const call = (name: string, args: object) => request(app).post("/mcp").send({ method: "tools/call", params: { name, arguments: args } }).expect(200);
    const before = manager.listProjects().map(p => p.name);
    const refused = (response: Awaited<ReturnType<typeof call>>) => expect(response.body.result.isError).toBe(true);
    refused(await call("create_project", { name: "forbidden" }));
    refused(await call("update_folder_settings", { project: "missing", type: "manual", name: "forbidden" }));
    refused(await call("update_folder_settings", { project: "Default", type: "my_wins", projectPath: dir, confirmed: true }));
    await request(app).post("/api/projects").send({ name: "forbidden" }).expect(403);
    await request(app).post("/api/projects").set("Sec-Fetch-Site", "same-origin").set("Origin", "https://foreign.example").send({ name: "forbidden" }).expect(403);
    await request(app).post("/api/batch").send({ projectPath: dir }).expect(403);
    await request(app).delete("/api/projects/Temp").expect(400);
    for (const name of ["create_console", "register_console", "runtime_create_console"]) {
      const common = { name: "test", cwd: dir, requestId: `request-${name}` };
      for (const project of [undefined, "", "   ", " tEmP "]) refused(await call(name, { ...common, project, persistent: true }));
      refused(await call(name, { ...common, project: "forbidden", persistent: false }));
      refused(await call(name, { ...common, project: null, persistent: false }));
    }
    await request(app).post("/api/consoles").send({ project: "typo", name: "no" }).expect(404);
    await request(app).post("/api/runtime/consoles").send({ name: "no", cwd: dir, requestId: "typo", project: "typo", persistent: false }).expect(404);
    expect(manager.listProjects().map(p => p.name)).toEqual(before);
    expect(factory.sessions).toHaveLength(0);
    expect(manager.list()).toHaveLength(0);
    refused(await call("create_folder_entry", { project: "Temp", persistent: true, values: { name: "bad" } }));
    await call("create_folder_entry", { project: "Temp", values: { name: "ordinary" } });
    expect(manager.list("Temp")[0]).toMatchObject({ persistent: false });
    const run = await call("runtime_create_console", { name: "worker", cwd: dir, requestId: "worker", project: " ", persistent: false, tags: [" FC ", "FC", ""] });
    expect(JSON.parse(run.body.result.content[0].text)).toMatchObject({ project: "Temp", persistent: false, tags: ["FC"] });
    await request(app).post("/api/projects").set("Sec-Fetch-Site", "same-origin").send({ name: "garden-test" }).expect(200);
    const garden = await request(app).post("/api/runtime/consoles").send({ name: "Garden agent", cwd: dir, project: "garden-test", requestId: "garden-test-agent-1-create", externalKey: "garden-test-agent-1", persistent: true }).expect(200);
    expect(garden.body).toMatchObject({ project: "garden-test", status: "idle", persistent: true, tags: [] });
    expect(manager.cleanupTemporaryConsoles(new Date(Date.now() + 5 * 3600000))).not.toContain(garden.body.id);
  });

  it("creates an empty manual folder only through the explicit MCP tool and preserves it across restart", async () => {
    const toolName = "yconsole_project_create";
    const call = (args: object) => request(app).post("/mcp")
      .send({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: toolName, arguments: args } }).expect(200);
    const tools = await request(app).post("/mcp").send({ method: "tools/list" }).expect(200);
    const tool = tools.body.result.tools.find((item: { name: string }) => item.name === toolName);
    expect(tool.description).toContain("MUST NOT call this tool without a direct instruction from the owner to create this specific named folder");
    expect(tool.description).toContain("A general task, a missing folder, or a Garden requirement is not permission");
    expect(tool.inputSchema.required).toEqual(["name"]);

    const before = manager.listProjects();
    for (const args of [{}, { name: "  " }, { name: 123 }, { name: " temp " }, { name: "DEFAULT" }]) {
      expect((await call(args)).body.result.isError).toBe(true);
    }
    expect(manager.listProjects()).toEqual(before);

    const results = await Promise.all([call({ name: " garden-authorized " }), call({ name: "GARDEN-AUTHORIZED" })]);
    const created = results.map(response => response.body.result).filter(result => !result.isError);
    expect(created).toHaveLength(1);
    const folder = JSON.parse(created[0].content[0].text);
    expect(folder).toMatchObject({ id: expect.any(String), type: "manual", name: expect.stringMatching(/^garden-authorized$/i) });
    expect(results.find(response => response.body.result.isError)?.body.result.content[0].text).toMatch(/already exists/);
    expect(manager.listProjects()).toContainEqual(expect.objectContaining({ id: folder.id, name: folder.name, consoleCount: 0 }));
    expect(factory.sessions).toHaveLength(0);

    const settings = testSettings(dir);
    const restored = new ConsoleManager(settings, new LogStore(settings), new FakeTerminalFactory());
    const restoredApp = createApp(restored);
    try {
      expect(restoredApp.locals.folders.get(folder.name)).toMatchObject({ id: folder.id, name: folder.name, type: "manual" });
      const response = await request(restoredApp).post("/api/runtime/consoles").send({
        requestId: "explicit-folder-test", name: "Garden test", cwd: dir, persistent: true, project: "garden-authorized"
      }).expect(200);
      expect(response.body).toMatchObject({ project: folder.name, status: "idle", persistent: true });
    } finally { restoredApp.locals.control.dispose(); restoredApp.locals.folders.dispose(); restored.dispose(); }
  });

  it("normalizes tags, composes exact filters, and retains tag edits across restart and old definitions", async () => {
    const settings = testSettings(dir);
    const store = new ConsoleStore(settings);
    const legacy = manager.registerConsole({ name: "Legacy", project: "Default" });
    const { tags: _tags, ...old } = legacy;
    fs.writeFileSync(path.join(dir, "consoles.json"), JSON.stringify([old]));
    const managed = new ConsoleManager(settings, new LogStore(settings), new FakeTerminalFactory(), store);
    const tagApp = createApp(managed);
    const call = (name: string, args: object) => request(tagApp).post("/mcp").send({ method: "tools/call", params: { name, arguments: args } }).expect(200);
    try {
      expect(managed.list("Default")[0].tags).toEqual([]);
      const seeded = await call("register_console", { project: "Default", name: "Tagged", tags: [" FC ", "FC", "", "fc", "C++", "multi word"] });
      const console = JSON.parse(seeded.body.result.content[0].text);
      expect(console.tags).toEqual(["FC", "fc", "C++", "multi word"]);
      const other = await request(tagApp).post("/api/consoles").send({ name: "Other", tags: ["FC"] }).expect(200);
      const list = await call("list_consoles", { project: "Default", tag: " FC " });
      expect(JSON.parse(list.body.result.content[0].text).map((row: any) => row.id)).toEqual([console.id]);
      expect((await request(tagApp).get("/api/consoles").query({ tag: "Fc" }).expect(200)).body.consoles).toEqual([]);
      expect((await request(tagApp).get("/api/consoles").query({ tag: "FC", project: "Temp" }).expect(200)).body.consoles.map((row: any) => row.id)).toEqual([other.body.id]);
      expect((await request(tagApp).get("/api/consoles").expect(200)).body.consoles).toHaveLength(3);
      await request(tagApp).put(`/api/consoles/${console.id}/tags`).send({ tags: [" keep ", "keep"] }).expect(200, { tags: ["keep"] });
      expect(managed.list().find(row => row.id === console.id)?.lastAccessedAt).toEqual(expect.any(String));
      await request(tagApp).put(`/api/consoles/${console.id}/tags`).send({ tags: ["valid", 1] }).expect(400);
      expect(JSON.parse((await call("set_console_tags", { id: other.body.id, tags: [] })).body.result.content[0].text)).toEqual({ tags: [] });
      managed.restart(console.id);
      expect(managed.get(console.id).tags).toEqual(["keep"]);
    } finally { tagApp.locals.folders.dispose(); tagApp.locals.control.dispose(); managed.dispose(); }
    const reloaded = new ConsoleManager(settings, new LogStore(settings), new FakeTerminalFactory(), store);
    try {
      expect(reloaded.list(undefined, "keep").map(row => row.name)).toEqual(["Tagged"]);
      expect(reloaded.get(legacy.id).tags).toEqual([]);
    } finally { reloaded.dispose(); }
  });

  it("slides Temp TTL repeatedly on targeted reads and silent input, then stops the silent process after inactivity", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const start = Date.parse("2026-12-12T08:00:00Z");
      const hour = 3600000;
      vi.setSystemTime(start);
      const row = manager.create({ project: "Temp", name: "silent", cwd: dir, persistent: false });
      const session = factory.sessions.at(-1)!;
      vi.spyOn(session, "write").mockImplementation(() => {});
      vi.setSystemTime(start + 3 * hour);
      await manager.write(row.id, "no echo");
      vi.setSystemTime(start + 6 * hour);
      expect(manager.cleanupTemporaryConsoles()).toEqual([]);
      expect(manager.getState(row.id).lastOutputAt).toBeUndefined();
      vi.setSystemTime(start + 9 * hour);
      manager.get(row.id);
      vi.setSystemTime(start + 12 * hour);
      expect(manager.cleanupTemporaryConsoles()).toEqual([]);
      expect(session.killed).toBe(false);
      expect(manager.list("Temp")[0].persistent).toBe(false);
      vi.setSystemTime(start + 13 * hour);
      manager.list("Temp");
      expect(manager.cleanupTemporaryConsoles()).toEqual([row.id]);
      expect(session.killed).toBe(true);
    } finally { vi.useRealTimers(); }
  });

  it("expires running temporary shells but preserves recently read or productive sessions", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2026-10-16T00:00:00Z"));
      const stale = manager.create({ persistent: false, cwd: dir });
      const read = manager.create({ persistent: false, cwd: dir });
      const productive = manager.create({ persistent: false, cwd: dir });
      const permanent = manager.create({ persistent: true, cwd: dir });
      vi.setSystemTime(new Date("2026-10-16T03:59:59Z"));
      expect(manager.cleanupTemporaryConsoles()).toEqual([]);
      manager.readOutput(read.id);
      factory.sessions[2].push("still working\r\n");
      vi.setSystemTime(new Date("2026-10-16T04:00:00Z"));
      manager.list();
      manager.listProjects();
      expect(manager.cleanupTemporaryConsoles()).toEqual([stale.id]);
      expect(factory.sessions[0].killed).toBe(true);
      expect(manager.list().map((item) => item.id)).toEqual([read.id, productive.id, permanent.id]);
    } finally {
      manager.dispose();
      vi.useRealTimers();
    }
  });

  it("preserves inactivity across service restart and never respawns saved consoles", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const settings = testSettings(dir);
    const store = new ConsoleStore(settings);
    let first: ConsoleManager | undefined;
    let second: ConsoleManager | undefined;
    try {
      vi.setSystemTime(new Date("2026-10-16T00:00:00Z"));
      first = new ConsoleManager(settings, new LogStore(settings), new FakeTerminalFactory(), store);
      const temp = first.create({ persistent: false, cwd: dir });
      const permanent = first.create({ cwd: dir });
      first.dispose();
      const legacy = store.load();
      delete legacy[0].createdAt;
      delete legacy[0].updatedAt;
      fs.writeFileSync(path.join(dir, "consoles.json"), JSON.stringify(legacy));
      vi.setSystemTime(new Date("2026-10-16T05:00:00Z"));
      const restartedFactory = new FakeTerminalFactory();
      second = new ConsoleManager(settings, new LogStore(settings), restartedFactory, store);
      expect(second.list().map((item) => item.id)).toEqual([permanent.id]);
      expect(second.list()[0].createdAt).toBe(permanent.createdAt);
      expect(store.load().some((item) => item.id === temp.id)).toBe(false);
      expect(restartedFactory.sessions).toHaveLength(0);
    } finally {
      second?.dispose();
      vi.useRealTimers();
    }
  });

  it("imports Codex and Claude contexts as idle colored slots and starts only on explicit start", async () => {
    fs.writeFileSync(
      path.join(dir, "yy_wezterm_codexes.lua"),
      "local built_in_presets = {\n" +
        "  { id = 'stable', name = 'stable', background = '#000032', command = 'set \"YCODEX_HOME=C:\\\\Users\\\\Administrator\\\\.ycodex\" && cd /d D:\\\\work\\\\stable && ycodex --bypass-safety-y resume stable-thread --dangerously-bypass-approvals-and-sandbox' },\n" +
        "}\nreturn {}\n",
      "utf8"
    );
    fs.writeFileSync(
      path.join(dir, "Codex contexts.md"),
      "# Dynamic context\nColor: `#320000`\n\n```cmd\nset \"CODEX_HOME=C:\\Users\\Administrator\\.codex\"\ncd /d D:\\work\\dynamic && codex resume dynamic-thread --dangerously-bypass-approvals-and-sandbox\n```\n" +
        "# khb_microservices_claude\nColor: `#003200`\n\n```cmd\ncls && cd /d D:\\work\\microservices && claude --resume claude-thread --dangerously-skip-permissions\n```\n",
      "utf8"
    );
    const settings = testSettings(dir);
    const managedFactory = new FakeTerminalFactory();
    const managedManager = new ConsoleManager(settings, new LogStore(settings), managedFactory, undefined, new ProjectStore(settings));
    const managedApp = createApp(managedManager);

    await configureCodexFixture(managedApp.locals.folders, settings);
    expect(managedManager.list("codexes")).toHaveLength(3);
    expect(managedFactory.sessions).toHaveLength(0);
    const listed = await request(managedApp).post("/api/projects/codexes/list").send({}).expect(200);
    const imported = { body: { project: "codexes", imported: listed.body.length, consoles: listed.body } };
    await request(managedApp).post("/api/codex-contexts/import").send({}).expect(404);
    expect(imported.body).toMatchObject({ project: "codexes", imported: 3 });
    expect(imported.body.consoles.map((item: { name: string }) => item.name)).toEqual(["stable", "Dynamic context", "khb_microservices_claude"]);
    expect(imported.body.consoles[0]).toMatchObject({ status: "idle", noRun: true, persistent: true, background: "#000032" });
    expect(imported.body.consoles[0].autoStartOnOpen).toBeUndefined();
    expect(imported.body.consoles[1]).toMatchObject({ status: "idle", noRun: true, background: "#320000" });
    expect(imported.body.consoles[1].autoStartOnOpen).toBeUndefined();
    expect(imported.body.consoles[1].command).toContain("ycodex --bypass-safety-y resume dynamic-thread");
    expect(imported.body.consoles[1].command).not.toContain("CODEX_HOME=");
    expect(imported.body.consoles[1].command).not.toContain("YCODEX_HOME=");
    expect(imported.body.consoles[2]).toMatchObject({
      status: "idle", noRun: true, persistent: true, background: "#003200",
      command: "cls && cd /d D:\\work\\microservices && claude --resume claude-thread --dangerously-skip-permissions"
    });
    expect(managedFactory.sessions).toHaveLength(0);

    const started = await request(managedApp).post(`/api/consoles/${imported.body.consoles[0].id}/start`).send({}).expect(200);
    expect(started.body).toMatchObject({ name: "stable", status: "running" });
    expect(managedFactory.sessions).toHaveLength(1);
    const launchedAt = started.body.lastStartedAt;
    expect(launchedAt).toBeTruthy();

    const tools = await request(managedApp).post("/mcp").send({ method: "tools/list" }).expect(200);
    expect(tools.body.tools.map((tool: { name: string }) => tool.name)).toContain("list_folder");
    expect(tools.body.tools.map((tool: { name: string }) => tool.name)).not.toContain("import_codex_contexts");

    const mcpImport = await request(managedApp)
      .post("/mcp")
      .send({ method: "tools/call", params: { name: "list_folder", arguments: { project: "codexes" } } })
      .expect(200);
    expect(JSON.parse(mcpImport.body.content[0].text)).toHaveLength(3);
    expect(managedManager.list("codexes").map((item) => item.id)).toEqual(imported.body.consoles.map((item: { id: string }) => item.id));
    expect(managedManager.list("codexes")[0].lastStartedAt).toBe(launchedAt);
    expect(managedFactory.sessions).toHaveLength(1);
    managedApp.locals.folders.dispose();
    managedManager.dispose();
  });

  it("persists renamed console definitions across manager restart by recreating them", async () => {
    const settings = testSettings(dir);
    const store = new ConsoleStore(settings);
    const firstFactory = new FakeTerminalFactory();
    const firstManager = new ConsoleManager(settings, new LogStore(settings), firstFactory, store);
    const created = firstManager.create({ name: "before rename", command: "echo ok", cwd: dir });
    firstManager.rename(created.id, "after rename");

    const secondFactory = new FakeTerminalFactory();
    const secondManager = new ConsoleManager(settings, new LogStore(settings), secondFactory, store);
    const list = secondManager.list();

    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ id: created.id, name: "after rename", command: "echo ok", cwd: dir });
    expect(list[0].lastStartedAt).toBe(created.lastStartedAt);
    expect(secondFactory.sessions).toHaveLength(0);
  });

  it("supports signals, restart and MCP tools", async () => {
    const created = await request(app).post("/api/consoles").send({ command: "pwsh", cwd: dir }).expect(200);
    await request(app).post(`/api/consoles/${created.body.id}/signal`).send({ signal: "ctrl+c" }).expect(200);
    expect(factory.sessions[0].writes.at(-1)).toBe("\x03");

    const restarted = await request(app).post(`/api/consoles/${created.body.id}/restart`).expect(200);
    expect(restarted.body.id).toBe(created.body.id);
    expect(factory.sessions[0].killed).toBe(true);

    const tools = await request(app).post("/mcp").send({ method: "tools/list" }).expect(200);
    expect(tools.body.tools.map((tool: { name: string }) => tool.name)).toContain("list_consoles");
    expect(tools.body.tools.map((tool: { name: string }) => tool.name)).toEqual(expect.arrayContaining(["create_console", "close_console", "restart_console", "restart_project_except_no_run", "send_console_command", "run_console_command", "get_console_state", "list_folder"]));
    expect(tools.body.tools.find((tool: { name: string }) => tool.name === "run_console_command").description).toContain("wait");
    expect(tools.body.tools.find((tool: { name: string }) => tool.name === "get_console_state").description).toContain("last input");

    const read = await request(app)
      .post("/mcp")
      .send({ method: "tools/call", params: { name: "read_console", arguments: { id: restarted.body.id } } })
      .expect(200);
    expect(read.body.content[0].type).toBe("text");

    const stateRead = await request(app)
      .post("/mcp")
      .send({ method: "tools/call", params: { name: "get_console_state", arguments: { id: restarted.body.id, tailLines: 3 } } })
      .expect(200);
    expect(JSON.parse(stateRead.body.content[0].text)).toMatchObject({ id: restarted.body.id, tailLines: expect.any(Array) });

    await request(app)
      .post("/mcp")
      .send({ method: "tools/call", params: { name: "send_console_command", arguments: { id: restarted.body.id, command: "echo ok" } } })
      .expect(200);
    expect(factory.sessions.at(-1)?.writes.at(-1)).toBe("echo ok\r");

    const sent = await manager.runCommand(restarted.body.id, "echo sent", { wait: false });
    expect(sent.status).toBe("started");
    expect(factory.sessions.at(-1)?.writes.at(-1)).toBe("echo sent\r");

    const waited = manager.runCommand(restarted.body.id, "echo waited", { wait: true, timeoutMs: 1000 });
    await waitFor(() => factory.sessions.at(-1)?.writes.some((write) => write.includes("__YCONHOST_DONE_")) ?? false);
    const markerWrite = factory.sessions.at(-1)?.writes.find((write) => write.includes("__YCONHOST_DONE_")) ?? "";
    const marker = markerWrite.match(/(__YCONHOST_DONE_[a-f0-9]+)/)?.[1];
    expect(marker).toBeTruthy();
    factory.sessions.at(-1)?.push(`waited\r\n${marker}:0\r\n`);
    await expect(waited).resolves.toMatchObject({ status: "completed", exitCode: 0, output: expect.stringContaining("waited") });

    const mcpCreated = await request(app)
      .post("/mcp")
      .send({ method: "tools/call", params: { name: "create_console", arguments: { name: "mcp", command: "echo mcp", cwd: dir } } })
      .expect(200);
    const createdFromMcp = JSON.parse(mcpCreated.body.content[0].text);
    expect(createdFromMcp).toMatchObject({ name: "mcp", command: "echo mcp" });

    await request(app)
      .post("/mcp")
      .send({ method: "tools/call", params: { name: "close_console", arguments: { id: createdFromMcp.id } } })
      .expect(200);
    expect(() => manager.get(createdFromMcp.id)).toThrow(/not found/);
  });

});
