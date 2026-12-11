import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { ConsoleManager } from "../src/server/consoleManager.js";
import { FakeTerminalFactory } from "../src/server/terminal.js";
import { LogStore } from "../src/server/logStore.js";
import { loadSettings } from "../src/server/settings.js";

it("refuses overlapping input and never sends confirmation to a restarted replacement run", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "console-write-"));
  const settings = { ...loadSettings(path.join(dir, "absent")), dataDir: dir };
  const factory = new FakeTerminalFactory();
  const manager = new ConsoleManager(settings, new LogStore(settings), factory);
  try {
    const console = manager.create({ name: "Codex", command: "ycodex", cwd: dir });
    let release!: () => void, started!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    const writing = new Promise<void>(resolve => { started = resolve; });
    const original = factory.sessions[0];
    Object.assign(original, { snapshot: async () => ({ cols: 80, rows: 10, output: "\x1bc\x1b[?2004h\x1b[8;1H\u203a \x1b[8;3H" }) });
    original.write = async data => { original.writes.push(data); started(); await pending; };
    const operation = manager.writeText(console.id, "one task", false);
    await writing;
    await expect(manager.write(console.id, "foreign input")).rejects.toThrow("in progress");
    await expect(manager.runCommand(console.id, "echo foreign")).rejects.toThrow("in progress");
    await expect(manager.writeText(console.id, "another task", false)).rejects.toThrow("in progress");
    manager.restart(console.id);
    release();
    expect(await operation).toMatchObject({ status: "unconfirmed", submitKeySent: false });
    expect(original.writes).toEqual(["\x1b[200~one task\x1b[201~"]);
    expect(factory.sessions[1].writes).toEqual([]);
    await manager.write(console.id, "raw works again");
    expect(factory.sessions[1].writes).toEqual(["raw works again"]);
  } finally { manager.dispose(); fs.rmSync(dir, { recursive: true, force: true }); }
});
