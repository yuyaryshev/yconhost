import headless from "@xterm/headless";
import type { TaskOccupancy } from "../shared/ytasks.js";
import type { TerminalScreen } from "./runtimeProtocol.js";

const divider = /^\s*─{5,}/u;

// Claude uses the same chevron for menus and old messages. Only inspect the
// input box around the live cursor, never the text of earlier turns.
export async function claudeOccupancy(screen: TerminalScreen): Promise<TaskOccupancy> {
  const terminal = new headless.Terminal({ cols: screen.cols, rows: screen.rows, scrollback: 0, allowProposedApi: true });
  try {
    await new Promise<void>(resolve => terminal.write(screen.output, resolve));
    if (!terminal.modes.bracketedPasteMode) return "unknown";
    const buffer = terminal.buffer.active;
    const line = (y: number) => buffer.getLine(buffer.baseY + y)!;
    const text = (y: number) => line(y).translateToString(true);
    let top = buffer.cursorY - 1;
    while (top >= 0 && !divider.test(text(top))) top--;
    if (top < 0) return "unknown";
    const prompt = /^(\s*)❯(?:\s|$)/u.exec(text(top + 1));
    if (!prompt) return "unknown";
    const inputStart = prompt[1].length + 2;
    let bottom = buffer.cursorY + 1;
    while (bottom < screen.rows && !divider.test(text(bottom))) bottom++;
    if (bottom === screen.rows) return "unknown";

    // Ignore dim autocomplete hints, but retain text when the cursor is at Home.
    if (buffer.cursorY > top + 1 || buffer.cursorX > inputStart) return "draft";
    for (let y = top + 1; y < bottom; y++) {
      const row = line(y);
      for (let x = y === top + 1 ? inputStart : 0; x < screen.cols; x++) {
        const cell = row.getCell(x)!;
        if (cell.getChars().trim() && !cell.isDim()) return "draft";
      }
    }
    for (let y = bottom + 1; y < screen.rows; y++) {
      if (/\besc to interrupt\b/i.test(text(y))) return "busy";
    }
    // Narrow footers may omit the shortcut. Active spinner lines end the
    // verb with an ellipsis; completed summaries ("✻ Worked for ...") don't.
    for (let y = top - 1; y >= Math.max(0, top - 2); y--) {
      if (/^\s*[·✢✳✶✻✽]\s+[^…\n]{1,60}(?:…|\.{3})/u.test(text(y))) return "busy";
    }
    return "free";
  } finally { terminal.dispose(); }
}
