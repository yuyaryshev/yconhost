export const unlockDuration = 5 * 60_000;

export function blocksDirectInput(open: boolean, until: number, data: string, now = Date.now()): boolean {
  // SGR wheel reports still scroll an interactive TUI while typing is locked.
  if (!open || now < until) return false;
  const mouse = /^\x1b\[<(\d{1,3});\d+;\d+M$/.exec(data);
  return !mouse || (Number(mouse[1]) & ~(1 | 4 | 8 | 16)) !== 64;
}

export function panelPaste(text: string, bracketed: boolean): string {
  const lines = text.replace(/\r\n?/g, "\n");
  if (/[\x00-\x08\x0b-\x1f\x7f]/.test(lines)) throw new Error("Недопустимые управляющие символы");
  return (bracketed ? "\x1b[200~" + lines + "\x1b[201~" : lines.replace(/\n/g, "\r")) + "\r";
}

// ConPTY enables 1003 and 1006 together. SerializeAddon keeps the tracking
// mode but loses SGR encoding, leaving xterm to emit legacy binary reports.
export function restoreConptyMouse(output: string): string {
  return output.replace("\x1b[?1003h", "\x1b[?1003;1006h");
}

// ConPTY requests all motion. Hover is not a user input for console activity
// tracking; keep clicks, dragging and wheel reports (including modifiers).
export function isPassiveMouseMove(data: string): boolean {
  const report = /^\x1b\[<(\d{1,3});\d+;\d+M$/.exec(data);
  const modifiers = 4 | 8 | 16; // Shift, Alt, Ctrl
  return !!report && (Number(report[1]) & ~modifiers) === 35;
}

export function isWindowsTerminalReply(shell: string, data: string): boolean {
  if (!/(?:^|[\\/])(?:cmd|powershell|pwsh)(?:\.exe)?$/i.test(shell)) return false;
  // ConPTY handles device reports itself. Replaying browser reports feeds them to the prompt.
  return /^\x1b\[(?:\?|>)[\d;]*c$/.test(data)
    || /^\x1b\[[IO]$/.test(data)
    || /^\x1b\](?:10|11|12);rgb:[\da-f/]+(?:\x07|\x1b\\)$/i.test(data);
}
