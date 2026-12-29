const threadId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const codexLauncher = /^(?:call\s+)?(?:"(?:[^"\r\n]*[\\/])?y?codex(?:\.(?:exe|cmd|bat))?"|(?:[^\s"&|]*[\\/])?y?codex(?:\.(?:exe|cmd|bat))?)(?=\s|$)/i;

export function launchesCodex(command: string): boolean {
  const commands = command.match(/(?:"[^"]*"|'[^']*'|[^"'&|\r\n])+/g) ?? [];
  return commands.some(part => codexLauncher.test(part.trimStart()));
}

export function codexThreadLink(consoleRecord: {
  command: string;
  readonly?: boolean;
  pendingRestart?: boolean;
  pinnedVariables?: Record<string, string>;
  sourceValues?: Record<string, string>;
}): string | undefined {
  // Edited launch settings may describe the next run, not the live terminal.
  if (consoleRecord.readonly || consoleRecord.pendingRestart) return undefined;
  const value = consoleRecord.pinnedVariables?.session_id ?? consoleRecord.sourceValues?.session_id;
  if (typeof value !== "string") return undefined;
  const id = value.trim();
  if (!threadId.test(id)) return undefined;
  if (!launchesCodex(consoleRecord.command)) return undefined;
  return `codex://threads/${id}`;
}
