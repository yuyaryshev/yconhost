import headless from "@xterm/headless";
import type { TaskOccupancy } from "../shared/ytasks.js";
import type { TerminalScreen } from "./runtimeProtocol.js";
import type { ComposerScreen } from "./consoleInput.js";

const divider = /^\s*─{5,}/u;

// Claude uses the same chevron for menus and old messages. Only inspect the
// input box around the live cursor, never the text of earlier turns.
export async function claudeOccupancy(screen: TerminalScreen): Promise<TaskOccupancy> {
  const composer = await claudeComposer(screen);
  if (!composer.ready) return "unknown";
  if (!composer.empty) return "draft";
  return composer.status === "ready" ? "free" : "busy";
}

export async function claudeComposer(screen: TerminalScreen): Promise<ComposerScreen> {
  const unknown = { ready: false, empty: false, draft: "", queue: "", history: "" };
  const terminal = new headless.Terminal({ cols: screen.cols, rows: screen.rows, scrollback: 0, allowProposedApi: true });
  try {
    await new Promise<void>(resolve => terminal.write(screen.output, resolve));
    if (!terminal.modes.bracketedPasteMode) return unknown;
    const buffer = terminal.buffer.active;
    const line = (y: number) => buffer.getLine(buffer.baseY + y)!;
    const text = (y: number) => line(y).translateToString(true);
    let top = buffer.cursorY - 1;
    while (top >= 0 && !divider.test(text(top))) top--;
    if (top < 0) return unknown;
    const prompt = /^(\s*)❯(?:\s|$)/u.exec(text(top + 1));
    if (!prompt) return unknown;
    const inputStart = prompt[1].length + 2;
    let bottom = buffer.cursorY + 1;
    while (bottom < screen.rows && !divider.test(text(bottom))) bottom++;
    if (bottom === screen.rows) return unknown;

    // Ignore dim autocomplete hints, but retain text when the cursor is at Home.
    const lines: string[] = [];
    for (let y = top + 1; y < bottom; y++) {
      const row = line(y);
      let content = "";
      for (let x = y === top + 1 ? inputStart : 0; x < screen.cols; x++) {
        const cell = row.getCell(x)!;
        content += cell.isDim() ? " " : cell.getChars() || " ";
      }
      lines.push(content.trimEnd());
    }
    let status = "ready";
    for (let y = bottom + 1; y < screen.rows; y++) {
      if (/\besc to interrupt\b/i.test(text(y))) status = "busy";
    }
    // Narrow footers may omit the shortcut. Active spinner lines end the
    // verb with an ellipsis; completed summaries ("✻ Worked for ...") don't.
    for (let y = top - 1; y >= Math.max(0, top - 2); y--) {
      if (/^\s*[·✢✳✶✻✽]\s+[^…\n]{1,60}(?:…|\.{3})/u.test(text(y))) status = "busy";
    }
    const draft = lines.join("\n").trim();
    const empty = !draft && buffer.cursorY === top + 1 && buffer.cursorX <= inputStart;
    return { ready: true, empty, draft, status, lines, cursor: { row: buffer.cursorY - top - 1, column: buffer.cursorX - inputStart },
      queue: "", history: Array.from({ length: top }, (_, y) => text(y)).join("\n") };
  } finally { terminal.dispose(); }
}
