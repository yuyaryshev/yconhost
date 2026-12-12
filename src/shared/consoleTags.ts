export function normalizeTags(tags: unknown): string[] {
  if (tags === undefined) return [];
  if (!Array.isArray(tags) || tags.some(tag => typeof tag !== "string")) throw new Error("tags must be an array of strings");
  const normalized = [...new Set(tags.map(tag => tag.trim()).filter(Boolean))];
  if (normalized.some(tag => /[\r\n]/.test(tag))) throw new Error("Each tag must be a single line");
  return normalized;
}

export function matchesTag(tags: readonly string[] | undefined, tag?: string): boolean {
  const value = tag?.trim();
  return !value || (tags?.includes(value) ?? false);
}
