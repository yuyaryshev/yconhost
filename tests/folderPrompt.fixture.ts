export function prompt(cwd: string, runId: string) {
  const output = ["Folder access", cwd, "", "Trust this folder? Codex can read, edit, and run files here, subject to your permission settings.",
    "Folder settings can run code automatically, even without a model request. Continue only if you trust these files.",
    "Your trust decision will be saved.", "› 1. Trust and continue", "2. Back to Agent Command Center", "enter continue · esc back · ctrl+c quit"].join("\r\n");
  return { cols: 175, rows: 36, runId, output };
}
