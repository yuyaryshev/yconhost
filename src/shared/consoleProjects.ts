export const TEMP_PROJECT = "Temp";

export function defaultInputPanelOpen(name: string): boolean {
  const key = name.trim().toLowerCase();
  return key === "codexes" || key === "agents_temp";
}

export function isTempProject(name: string): boolean {
  return name.toLowerCase() === TEMP_PROJECT.toLowerCase();
}
