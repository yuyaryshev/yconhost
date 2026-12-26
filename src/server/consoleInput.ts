import headless from "@xterm/headless";
import type { TerminalScreen } from "./runtimeProtocol.js";

export interface ConsoleWriteResult {
  status: "draft" | "submitted" | "queued" | "unconfirmed" | "error";
  writeAcknowledged: boolean;
  submitKeySent: boolean;
  evidence: "composer" | "tui_history" | "tui_queue" | "none";
  message: string;
  runId?: string;
}

export interface ComposerScreen {
  status?: string;
  sessionId?: string;
  ready: boolean;
  empty: boolean;
  draft: string;
  history: string;
  queue: string;
}

// Read the active Codex composer, not earlier user prompts in its transcript.
export async function codexComposer(screen: TerminalScreen): Promise<ComposerScreen> {
  const terminal = new headless.Terminal({ cols: screen.cols, rows: screen.rows, scrollback: 0, allowProposedApi: true });
  try {
    await new Promise<void>(resolve => terminal.write(screen.output, resolve));
    const buffer = terminal.buffer.active;
    const lines = Array.from({ length: screen.rows }, (_, y) => buffer.getLine(buffer.baseY + y)?.translateToString(true) ?? "");
    let prompt = -1;
    for (let y = 0; y < lines.length; y++) if (/^\s*\u203a(?: |$)/u.test(lines[y])) prompt = y;
    // The configured status line can wrap at the session ID. Only inspect
    // the footer after the blank composer separator, never transcript text.
    const footer = lines.findIndex((line, y) => y >= Math.max(screen.rows - 5, prompt + 2, buffer.cursorY + 2) && !lines[y - 1]?.trim() && /\u00b7/.test(line));
    const statusLine = footer < 0 ? "" : lines.slice(footer, -1).map(line => line.trim()).join("");
    const status = /\u00b7\s*(Ready|Working|Thinking|Waiting|Running|Busy)$/i.exec(statusLine)?.[1].toLowerCase();
    const sessionId = /([\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12})\s*\u00b7\s*[^\u00b7]+$/i.exec(statusLine)?.[1];
    const end = status || sessionId ? footer - 1 : screen.rows - 3;
    const ready = terminal.modes.bracketedPasteMode && prompt >= 0 && prompt <= end && end - prompt <= 12
      && buffer.cursorY >= prompt && buffer.cursorY <= end
      && !/input disabled|direct input is disabled|reconnecting|disconnected|Vim: Normal/i.test(lines.slice(prompt).join("\n"));
    if (!ready) return { ready: false, empty: false, draft: "", history: "", queue: "" };
    const content: string[] = [];
    let hasText = false;
    for (let y = prompt; y <= end; y++) {
      const line = buffer.getLine(buffer.baseY + y)!;
      let text = "";
      for (let x = 2; x < screen.cols; x++) {
        const cell = line.getCell(x)!;
        const chars = cell.getChars();
        // The empty-composer suggestion is dim; actual draft characters are not.
        if (chars.trim() && !cell.isDim()) hasText = true;
        text += cell.isDim() ? " " : chars || " ";
      }
      content.push(text.trimEnd());
    }
    const history = lines.slice(0, prompt).join("\n");
    const queueStart = history.lastIndexOf("Queued follow-up inputs");
    return { ready, empty: !hasText, draft: content.join("\n").trim(), history, queue: queueStart < 0 ? "" : history.slice(queueStart), status, sessionId };
  } finally { terminal.dispose(); }
}

export function composerOccupancy(screen: ComposerScreen) {
  if (!screen.ready) return "unknown";
  if (!screen.empty || screen.queue) return "busy";
  return screen.status === "ready" ? "free" : screen.status ? "busy" : "unknown";
}

const compact = (value: string) => value.replace(/\s/gu, "");
export function matchesDraft(draft: string, text: string): boolean {
  if (compact(draft) === compact(text)) return true;
  const characters = [...text];
  const marker = `[Pasted Content ${characters.length} chars]`;
  const shown = draft.trim();
  // ConPTY can deliver the first glyph separately. YCodex then collapses only
  // the remaining text; other redraws show the glyph with the full-size token.
  return characters.length > 1000 && (shown === marker || shown === characters[0] + marker
    || shown === `${characters[0]}[Pasted Content ${characters.length - 1} chars]`);
}

function showsUserMessage(history: string, text: string): boolean {
  return history.split(/(?:^|\n)\s*\u203a /u).slice(1).some(block => {
    const lines = block.split("\n");
    const continuation = lines.slice(1).findIndex(line => line.trim() && !/^ {2}/.test(line));
    return compact(lines.slice(0, continuation < 0 ? undefined : continuation + 1).join("\n")).includes(compact(text));
  });
}

export async function writeConsoleText(options: {
  data: string;
  automaticSessionId?: string;
  waitForUserConfirmation: boolean;
  codex: boolean;
  runId?: string;
  read(): Promise<TerminalScreen>;
  write(data: string): Promise<void>;
  timeoutMs?: number;
}): Promise<ConsoleWriteResult> {
  let writeAcknowledged = false, submitKeySent = false;
  const result = (status: ConsoleWriteResult["status"], evidence: ConsoleWriteResult["evidence"], message: string): ConsoleWriteResult => ({ status, writeAcknowledged, submitKeySent, evidence, message, runId: options.runId });
  if (typeof options.waitForUserConfirmation !== "boolean" || typeof options.data !== "string") return result("error", "none", "data must be a string and waitForUserConfirmation is a required boolean without a default. Nothing was written.");
  const text = options.data.replace(/\r\n?/g, "\n");
  if (!text.trim() || Buffer.byteLength(text) > 65536 || /[\x00-\x08\x0b-\x1f\x7f]/.test(text) || text.includes("\t")) return result("error", "none", "Text input requires 1..65536 UTF-8 bytes without terminal control characters. Use the human terminal UI for keys, not this text operation.");
  if (!options.codex || /^[!/]/.test(text.trimStart())) return result("error", "none", "Text input supports Codex/YCodex message composers, not shell/slash commands or unknown TUIs. Nothing was written. Use the terminal UI or the dedicated shell-command tools instead.");
  let attempted = false;
  try {
    const before = await codexComposer(await options.read());
    if (options.automaticSessionId && (before.sessionId !== options.automaticSessionId || composerOccupancy(before) !== "free")) return result("error", "none", "Expected an idle matching session. Nothing was written.");
    if (!before.ready || !before.empty) return result("error", "none", before.ready ? "The composer already contains a draft. Nothing was written or replaced." : "The target composer is not ready or cannot be identified safely. Nothing was written.");
    attempted = true;
    await options.write(`\x1b[200~${text}\x1b[201~`);
    writeAcknowledged = true;
    const timeout = options.timeoutMs ?? 6000;
    const wait = async (check: (screen: ComposerScreen) => boolean) => {
      const deadline = Date.now() + timeout;
      do {
        const screen = await codexComposer(await options.read());
        if (check(screen)) return screen;
        await new Promise(resolve => setTimeout(resolve, 100));
      } while (Date.now() < deadline);
      return undefined;
    };
    const pasted = await wait(screen => screen.ready && matchesDraft(screen.draft, text));
    if (!pasted) return result("unconfirmed", "none", "PTY acknowledged the paste, but its complete composer draft was not observed. No submit key was sent. Inspect the console; do not retry automatically.");
    if (options.waitForUserConfirmation) return result("draft", "composer", "Text is visible in the composer. Waiting for a human to confirm; no submit key was sent.");
    // A rendered paste is not enough: let the TUI leave its paste-burst window,
    // then recheck ownership before sending exactly one confirmation key.
    await new Promise(resolve => setTimeout(resolve, 250));
    const current = await codexComposer(await options.read());
    if (options.automaticSessionId && (current.sessionId !== options.automaticSessionId || current.status !== "ready")) return result("unconfirmed", "none", "Session or status changed after paste; no Enter was sent.");
    if (!current.ready || current.draft !== pasted.draft || !matchesDraft(current.draft, text)) return result("unconfirmed", "none", "The composer changed before confirmation. No submit key was sent; inspect it manually.");
    submitKeySent = true;
    await options.write("\r");
    const observed = await wait(screen => screen.ready && screen.empty && (compact(screen.queue).includes(compact(text)) || showsUserMessage(screen.history, text)));
    if (!observed) return result("unconfirmed", "none", "One Enter was written, but TUI submission was not observed. No input was retried. Inspect the console/session before sending more input.");
    if (compact(observed.queue).includes(compact(text))) return result("queued", "tui_queue", "The TUI shows this input in its queue, not as an executed task or model response.");
    return result("submitted", "tui_history", "The composer cleared and the TUI shows the user message in its transcript. This does not prove model delivery, generation or command execution.");
  } catch (error) {
    return result(attempted ? "unconfirmed" : "error", "none", `${String(error instanceof Error ? error.message : error)}. Input was not retried${attempted ? "; delivery may be uncertain; inspect the console" : "; nothing was written"}.`);
  }
}
