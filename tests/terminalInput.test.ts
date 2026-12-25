import { expect, it } from "vitest";
import { isPassiveMouseMove, isWindowsTerminalReply, restoreConptyMouse } from "../src/client/terminalInput.js";
import headless from "@xterm/headless";
import serialize from "@xterm/addon-serialize";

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
