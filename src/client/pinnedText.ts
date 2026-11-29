import { expandPinnedText, pinnedActions, type PinnedAction } from "../shared/pinnedActions.js";
export { expandPinnedText } from "../shared/pinnedActions.js";

export interface PinnedTextPart {
  kind: "text" | "path" | "url";
  text: string;
}

export function pinnedTextParts(text: string): PinnedTextPart[] {
  const result: PinnedTextPart[] = [];
  const pattern = /(["`])((?:[a-z]:[\\/]|\\\\)[^"`\r\n]+)\1|https?:\/\/[^\s<>"`]+|(?<![\w])(?:[a-z]:[\\/]|\\\\)[^\s<>"`()\[\]{}]+/gi;
  let offset = 0;
  for (const match of text.matchAll(pattern)) {
    const quoted = Boolean(match[1]);
    const start = match.index! + (quoted ? 1 : 0);
    const value = quoted ? match[2] : match[0].replace(/[.,;!?)\]}]+$/, "");
    if (start > offset) result.push({ kind: "text", text: text.slice(offset, start) });
    result.push({ kind: /^https?:\/\//i.test(value) ? "url" : "path", text: value });
    offset = start + value.length;
  }
  if (offset < text.length) result.push({ kind: "text", text: text.slice(offset) });
  return result;
}

export function pinnedDisplayParts(text: string, variables: Record<string, string> = {}): Array<PinnedTextPart | { kind: "exec"; text: string; action: PinnedAction }> {
  const result: Array<PinnedTextPart | { kind: "exec"; text: string; action: PinnedAction }> = [];
  let offset = 0;
  for (const action of pinnedActions(text)) {
    result.push(...pinnedTextParts(expandPinnedText(text.slice(offset, action.start), variables)));
    result.push({ kind: "exec", text: expandPinnedText(action.label, variables), action });
    offset = action.end;
  }
  result.push(...pinnedTextParts(expandPinnedText(text.slice(offset), variables)));
  return result;
}
