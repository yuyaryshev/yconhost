import { expect, it } from "vitest";
import { blocksDirectInput, isPassiveMouseMove, isWindowsTerminalReply, panelPaste, restoreConptyMouse, unlockDuration } from "../src/client/terminalInput.js";
import headless from "@xterm/headless";
import serialize from "@xterm/addon-serialize";

it("only unlocks direct typing for five minutes, without blocking terminal scroll", () => {
  expect(unlockDuration).toBe(300000);
  for (const data of ["a", "\r", "\x03", "\x1b[A", "paste", "\x1b[200~text\x1b[201~", "\x1b[<0;1;1M"]) {
    expect(blocksDirectInput(true, 0, data)).toBe(true);
    expect(blocksDirectInput(true, unlockDuration, data, 299999)).toBe(false);
    expect(blocksDirectInput(true, unlockDuration, data, 300000)).toBe(true);
    expect(blocksDirectInput(false, 0, data)).toBe(false);
  }
  for (const code of [64, 65, 68, 81]) expect(blocksDirectInput(true, 0, "\x1b[<" + code + ";1;1M")).toBe(false);
  expect(blocksDirectInput(true, 0, "\x1b[<64;1;1Mtext")).toBe(true);
});

it("submits a single bracketed paste or native shell lines with one final Enter", () => {
  expect(panelPaste("One\r\n  two\nthree", true)).toBe("\x1b[200~One\n  two\nthree\x1b[201~\r");
  expect(panelPaste("echo 1\necho 2", false)).toBe("echo 1\recho 2\r");
  expect(() => panelPaste("bad\x1b[201~", true)).toThrow();
});

it("excludes only passive SGR motion from console input", () => {
  for (const code of [35, 39, 43, 51, 63]) expect(isPassiveMouseMove("\x1b[<" + code + ";132;20M")).toBe(true);
  for (const code of [0, 1, 2, 32, 33, 34, 64, 65, 80, 81]) expect(isPassiveMouseMove("\x1b[<" + code + ";132;20M")).toBe(false);
  expect(isPassiveMouseMove("text\x1b[<35;132;20M")).toBe(false);
});

it("restores SGR wheel reporting when reattaching to a serialized ConPTY screen", async () => {
  const terminal = new headless.Terminal({ allowProposedApi: true, scrollback: 0 });
  const addon = new serialize.SerializeAddon();
  terminal.loadAddon(addon);
  const snapshot = (data: string) => new Promise<string>(resolve => terminal.write(data, () => resolve(addon.serialize({ scrollback: 0 }))));
  try {
    const plain = await snapshot("shell");
    expect(restoreConptyMouse(plain)).toBe(plain);
    const active = await snapshot("\x1b[?1049h\x1b[?1003;1006h");
    const restored = restoreConptyMouse(active);
    expect(restored).toContain("\x1b[?1003;1006h");
    expect(restoreConptyMouse(restored)).toBe(restored);
    const disabled = await snapshot("\x1b[?1003;1006l");
    expect(restoreConptyMouse(disabled)).toBe(disabled);
  } finally { terminal.dispose(); }
});

it("does not inject Windows terminal reports into command input", () => {
  for (const reply of ["\x1b[?1;2c", "\x1b[>0;276;0c", "\x1b[O", "\x1b[I", "\x1b]10;rgb:e8e8/ecec/efef\x1b\\", "\x1b]11;rgb:0000/1919/3232\x07"]) {
    expect(isWindowsTerminalReply("cmd.exe", reply)).toBe(true);
    expect(isWindowsTerminalReply("/bin/bash", reply)).toBe(false);
  }
  for (const input of ["echo hello\r", "\x1b[A", "\x03", "ycodex resume thread\r", "\x1b[200~pasted text\x1b[201~"]) {
    expect(isWindowsTerminalReply("cmd.exe", input)).toBe(false);
  }
});
