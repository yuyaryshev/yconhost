import headless from "@xterm/headless";
import { claudeComposer } from "./claudeOccupancy.js";
import { trustPromptPath } from "./freshProject.js";
import type { TerminalScreen } from "./runtimeProtocol.js";

export interface ConsoleWriteResult {
  status: "draft" | "submitted" | "queued" | "unconfirmed" | "error";
  writeAcknowledged: boolean;
  submitKeySent: boolean;
  evidence: "composer" | "tui_history" | "tui_queue" | "none";
  message: string;
  runId?: string;
  draftRestored?: boolean;
}

export interface ComposerScreen {
  folderAccess?: boolean;
  status?: string;
  model?: string;
  sessionId?: string;
  ready: boolean;
  empty: boolean;
  draft: string;
  lines?: string[];
  cursor?: { row: number; column: number };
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
    if (lines.some(line => line.trim() === "› 1. Trust and continue")) {
      const visible = lines.map(line => line.trim()).filter(Boolean);
      // A partial titled prompt is diagnostic only; confirmLaunchFolder checks the full screen twice.
      if (visible[0] === "Folder access" || trustPromptPath(visible)) {
        return { ready: false, empty: false, draft: "", history: "", queue: "", folderAccess: true };
      }
    }
    let prompt = -1;
    for (let y = 0; y < lines.length; y++) if (/^\s*\u203a(?: |$)/u.test(lines[y])) prompt = y;
    // The configured status line can wrap at the session ID. Only inspect
    // the footer after the blank composer separator, never transcript text.
    const footer = lines.findIndex((line, y) => y >= Math.max(screen.rows - 5, prompt + 2, buffer.cursorY + 2) && !lines[y - 1]?.trim() && /\u00b7/.test(line));
    // YCodex hides the shortcuts row while composing. The status then ends
    // on the very last row, including during YTasks' pre-Enter identity check.
    const runStatus = /\u00b7\s*(Ready|Working|Thinking|Waiting|Running|Busy)$/i;
    const statusEnd = footer === screen.rows - 1 || runStatus.test(lines.at(-1)!.trim())
      ? screen.rows : screen.rows - 1;
    const statusLine = footer < 0 ? "" : lines.slice(footer, statusEnd).map(line => line.trim()).join("");
    const status = runStatus.exec(statusLine)?.[1].toLowerCase();
    const model = statusLine.split("\u00b7", 1)[0].trim().replace(/\s+(?:minimal|low|medium|high|xhigh|none)$/i, "");
    const sessionId = /([\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12})\s*\u00b7\s*[^\u00b7]+$/i.exec(statusLine)?.[1];
    const end = status || sessionId ? footer - 2 : screen.rows - 3;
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
    const cursor = { row: buffer.cursorY - prompt, column: buffer.cursorX - 2 };
    return { ready, empty: !hasText && cursor.column <= 0 && cursor.row === 0, draft: content.join("\n").trim(), lines: content, cursor,
      history, queue: queueStart < 0 ? "" : history.slice(queueStart), status, sessionId, model };
  } finally { terminal.dispose(); }
}

export function composerOccupancy(screen: ComposerScreen) {
  if (!screen.ready) return "unknown";
  if (!screen.empty) return "draft";
  if (screen.status === "ready") return screen.queue ? "unknown" : "free";
  return screen.status ? "busy" : "unknown";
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

function showsUserMessage(history: string, text: string, claude: boolean): boolean {
  const prompt = claude ? /(?:^|\n)\s*❯\s/u : /(?:^|\n)\s*\u203a /u;
  return history.split(prompt).slice(1).some(block => {
    const lines = block.split("\n");
    const continuation = lines.slice(1).findIndex(line => line.trim() && !/^ {2}/.test(line));
    return compact(lines.slice(0, continuation < 0 ? undefined : continuation + 1).join("\n")).includes(compact(text));
  });
}

interface TextOperation {
  data: string;
  automaticSessionId?: string;
  claudeIdle?: () => boolean;
  beforeConfirmation?: () => Promise<void>;
  delivery?: { enterOnly: boolean; acknowledged(): void };
  waitForUserConfirmation: boolean;
  codex: boolean;
  runId?: string;
  read(): Promise<TerminalScreen>;
  write(data: string): Promise<void>;
  timeoutMs?: number;
}

const paste = (text: string) => `\x1b[200~${text}\x1b[201~`;

async function observe(options: TextOperation, check: (screen: ComposerScreen) => boolean, timeout = options.timeoutMs ?? 6000) {
  const deadline = Date.now() + timeout;
  do {
    const screen = await (options.claudeIdle ? claudeComposer : codexComposer)(await options.read());
    if (check(screen)) return screen;
    await new Promise(resolve => setTimeout(resolve, 100));
  } while (Date.now() < deadline);
}

// Use the TUI's own kill buffer (Ctrl+U / Ctrl+Y), never the OS clipboard.
// For multiple lines, restore one verified plain-text paste: ConPTY can
// swallow a leading newline when only the suffix is pasted after Ctrl+Y.
async function withSavedDraft(options: TextOperation, before: ComposerScreen, send: () => Promise<ConsoleWriteResult>): Promise<ConsoleWriteResult> {
  const refusal = (message: string): ConsoleWriteResult => ({ status: "error", evidence: "none", message,
    runId: options.runId, writeAcknowledged: false, submitKeySent: false });
  const lines = before.lines;
  if (!lines || options.waitForUserConfirmation || options.automaticSessionId || !before.sessionId || !before.status ||
      !before.draft || lines.some(line => !line.trim() || /\[Image |\[Pasted Content |[\x00-\x1f\x7f]/i.test(line)) ||
      (lines.length > 1 && before.draft.length > 900)) {
    return refusal("An existing draft cannot be safely moved for this operation. Nothing was written.");
  }
  const matches = (s: ComposerScreen) => s.ready && s.sessionId === before.sessionId &&
    s.lines?.length === lines.length && s.lines.every((line, i) => line === lines[i]);
  const stable = await codexComposer(await options.read());
  if (!matches(stable)) return refusal("Draft changed before input. Nothing was written.");

  // Ctrl+A/E navigate logical lines, not wrapped display rows. Verify every
  // line end before cutting anything, including trailing whitespace.
  if (lines.length > 1) {
    await options.write("\x01".repeat(lines.length));
    if (!await observe(options, s => matches(s) && s.cursor?.row === 0 && s.cursor.column === 0, 500))
      return refusal("Cannot verify the start of this draft. No command was sent.");
  }
  for (const [row, line] of lines.entries()) {
    await options.write("\x05");
    if (!await observe(options, s => matches(s) && s.cursor?.row === row && s.cursor.column === line.length, 500))
      return refusal("Cannot verify draft line boundaries. No command was sent.");
  }
  let outcome: ConsoleWriteResult;
  try {
    await options.write("\x15".repeat(2 * lines.length - 1));
    const empty = await observe(options, s => s.ready && s.empty && s.sessionId === before.sessionId, 1200);
    if (!empty) throw Error("Cannot verify the empty composer");
    outcome = await send();
  } catch {
    outcome = refusal("Could not verify the temporary draft removal. No command was submitted.");
  }
  let restored = false;
  try {
    const current = await codexComposer(await options.read());
    if (matches(current)) restored = true;
    else if (current.ready && current.sessionId === before.sessionId && current.empty) {
      await options.write(lines.length === 1 ? "\x19" : paste(lines.join("\n")));
      restored = Boolean(await observe(options, matches, 1200));
      if (restored && lines.length > 1) {
        // A human Enter immediately after return must not extend a paste burst.
        await new Promise(resolve => setTimeout(resolve, 250));
        restored = matches(await codexComposer(await options.read()));
      }
    }
  } catch { /* No retry: a transport failure can follow an accepted yank. */ }
  return { ...outcome, draftRestored: restored, message: outcome.message + (restored
    ? " Previous draft restored." : " WARNING: draft restoration not confirmed. Inspect the console; do not retry.") };
}

export async function writeConsoleText(options: TextOperation): Promise<ConsoleWriteResult> {
  let writeAcknowledged = false, submitKeySent = false;
  const result = (status: ConsoleWriteResult["status"], evidence: ConsoleWriteResult["evidence"], message: string): ConsoleWriteResult => ({ status, writeAcknowledged, submitKeySent, evidence, message, runId: options.runId });
  if (typeof options.waitForUserConfirmation !== "boolean" || typeof options.data !== "string") return result("error", "none", "data must be a string and waitForUserConfirmation is a required boolean without a default. Nothing was written.");
  const text = options.data.replace(/\r\n?/g, "\n");
  if (!text.trim() || Buffer.byteLength(text) > 65536 || /[\x00-\x08\x0b-\x1f\x7f]/.test(text) || text.includes("\t")) return result("error", "none", "Text input requires 1..65536 UTF-8 bytes without terminal control characters. Use the human terminal UI for keys, not this text operation.");
  const claude = !!options.claudeIdle;
  if ((claude ? !options.automaticSessionId || options.waitForUserConfirmation : !options.codex) || /^[!/]/.test(text.trimStart())) return result("error", "none", "Text input supports Codex/YCodex message composers, not shell/slash commands or unknown TUIs. Nothing was written. Use the terminal UI or the dedicated shell-command tools instead.");
  const composer = claude ? claudeComposer : codexComposer;
  const matchesSession = (s: ComposerScreen) => options.claudeIdle ? options.claudeIdle() : s.sessionId === options.automaticSessionId;
  let before: ComposerScreen;
  try {
    before = await composer(await options.read());
    if (options.delivery?.enterOnly) {
      const exact = (s: ComposerScreen) => options.automaticSessionId && !options.waitForUserConfirmation &&
        matchesSession(s) && s.ready && s.status === "ready" && !s.queue && s.lines?.length === 1 &&
        s.lines[0] === text && s.cursor?.row === 0 && s.cursor.column === text.length;
      if (!exact(before)) return result("error", "none", "Not an exact pending signal");
      await options.beforeConfirmation?.();
      if (!exact(await composer(await options.read()))) return result("error", "none", "Pending signal changed");
      submitKeySent = true;
      await options.write("\r");
      options.delivery.acknowledged();
      return result("unconfirmed", "none", "Awaiting YTasks receipt");
    }
    if (options.automaticSessionId && (!matchesSession(before) || composerOccupancy(before) !== "free")) return result("error", "none", "Expected an idle matching session. Nothing was written.");
    if (!before.ready) return result("error", "none", "The target composer is not ready or cannot be identified safely. Nothing was written.");
    if (!before.empty) return await withSavedDraft(options, before, send);
    return await send();
  } catch (error) {
    return result("error", "none", String(error));
  }

  async function send(): Promise<ConsoleWriteResult> {
    try {
      await options.write(paste(text));
      writeAcknowledged = true;
      const pasted = await observe(options, screen => screen.ready && matchesDraft(screen.draft, text));
      if (!pasted) return result("unconfirmed", "none", "PTY acknowledged the paste, but its complete composer draft was not observed. No submit key was sent. Inspect the console; do not retry automatically.");
      if (options.waitForUserConfirmation) return result("draft", "composer", "Text is visible in the composer. Waiting for a human to confirm; no submit key was sent.");
      // A rendered paste is not enough: let the TUI leave its paste-burst window,
      // then recheck ownership before sending exactly one confirmation key.
      await new Promise(resolve => setTimeout(resolve, 250));
      await options.beforeConfirmation?.();
      const current = await composer(await options.read());
      if (before.sessionId && current.sessionId !== before.sessionId) return result("unconfirmed", "none", "Session changed; no Enter sent.");
      if (options.automaticSessionId && (!matchesSession(current) || current.status !== "ready" || current.queue)) return result("unconfirmed", "none", "Session or status changed after paste; no Enter was sent.");
      if (!current.ready || current.draft !== pasted.draft || !matchesDraft(current.draft, text)) return result("unconfirmed", "none", "The composer changed before confirmation. No submit key was sent; inspect it manually.");
      submitKeySent = true;
      await options.write("\r");
      if (options.delivery) {
        options.delivery.acknowledged();
        return result("unconfirmed", "none", "Awaiting YTasks receipt");
      }
      const observed = await observe(options, screen => screen.ready && screen.empty && (compact(screen.queue).includes(compact(text)) || showsUserMessage(screen.history, text, claude)));
      if (!observed) return result("unconfirmed", "none", "One Enter was written, but TUI submission was not observed. No input was retried. Inspect the console/session before sending more input.");
      if (compact(observed.queue).includes(compact(text))) return result("queued", "tui_queue", "The TUI shows this input in its queue, not as an executed task or model response.");
      return result("submitted", "tui_history", "The composer cleared and the TUI shows the user message in its transcript. This does not prove model delivery, generation or command execution.");
    } catch (error) {
      return result("unconfirmed", "none", `${String(error instanceof Error ? error.message : error)}. Input was not retried; delivery may be uncertain; inspect the console.`);
    }
  }
}
