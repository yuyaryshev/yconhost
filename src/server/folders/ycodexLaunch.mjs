import os from "node:os";
import path from "node:path";

export const ycodexCommand = "ycodex";

// Match the installed ycodex.cmd launcher, not the upstream CODEX_HOME fallback.
export function ycodexHome(env = process.env) {
  return path.resolve(env.YCODEX_HOME || path.join(env.USERPROFILE || os.homedir(), ".ycodex-overlay"));
}
