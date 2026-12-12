export const TEMP_PROJECT = "Temp";

export function isTempProject(name: string): boolean {
  return name.toLowerCase() === TEMP_PROJECT.toLowerCase();
}
