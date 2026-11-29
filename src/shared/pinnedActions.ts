export function expandPinnedText(text: string, variables: Record<string, string> = {}): string {
  return text.replace(/\{\{\s*([a-zA-Z_][\w]*)\s*\}\}/g, (token, name: string) => Object.hasOwn(variables, name) && typeof variables[name] === "string" ? variables[name] : token);
}

export interface PinnedAction {
  index: number;
  start: number;
  end: number;
  label: string;
  command: string;
}

// Parse before substitutions: variable values must never introduce new actions.
export function pinnedActions(text: string): PinnedAction[] {
  const result: PinnedAction[] = [];
  const startPattern = /\[([^\]\r\n]+)\]\(exec:[ \t]*/gi;
  for (let match = startPattern.exec(text); match; match = startPattern.exec(text)) {
    const commandStart = startPattern.lastIndex;
    let quote = "";
    let depth = 1;
    for (let cursor = commandStart; cursor < text.length; cursor++) {
      const character = text[cursor];
      if (/[\r\n]/.test(character)) break;
      if (quote) { if (character === quote) quote = ""; continue; }
      if (character === '"' || character === "'") { quote = character; continue; }
      if (character === "(") depth++;
      if (character !== ")" || --depth > 0) continue;
      const command = text.slice(commandStart, cursor).trim();
      if (command) result.push({ index: result.length, start: match.index, end: cursor + 1, label: match[1], command });
      startPattern.lastIndex = cursor + 1;
      break;
    }
  }
  return result;
}

export async function pinnedActionRevision(text: string, variables: Record<string, string> = {}, cwd = ""): Promise<string> {
  const source = JSON.stringify([text, Object.keys(variables).sort().map((key) => [key, variables[key]]), cwd]);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(source));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}
