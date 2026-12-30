import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

export function claudeResume(command: string) {
  // Only a direct, final resume. Never accept a quoted prompt, --continue,
  // --fork-session, shell redirection or another command after it.
  if (/[\r\n]/.test(command)) return;
  return /^(?:(?:cls|cd\s+\/d\s+[^&|<>]+|title\s+[^&|<>]+)\s*&&\s*)*claude(?:\.exe)?\s+--resume\s+("?)([\da-f-]{36})\1(?:\s+--dangerously-skip-permissions)?(?:\s+--model\s+[\w.-]+)?$/i.exec(command.trim())?.[2];
}

type Entry = { pid: number; sessionId: string; procStart: string; status: string; kind: string; cwd: string };

// Do not spawn anything for normal occupancy polls. Check the process tree
// only for a pending signal (or an expired lease) and an idle registry entry.
async function childStart(pid: number, parent: number) {
  if (process.platform !== "win32" || !Number.isSafeInteger(pid) || !Number.isSafeInteger(parent)) return;
  const { stdout } = await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
    `$p=Get-CimInstance Win32_Process -Filter "ProcessId=${pid} AND ParentProcessId=${parent} AND Name='claude.exe'"; ` +
    "if ($p) { (Get-Process -Id $p.ProcessId).StartTime.ToFileTimeUtc() }"
  ], { windowsHide: true, timeout: 4000 });
  return stdout.trim();
}

export class ClaudeSessions {
  private rejected = new Map<string, string>();

  constructor(private dir = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude"), "sessions"),
    private probe = childStart) {}

  private matching(id: string) {
    const matches: Entry[] = [];
    for (const file of fs.readdirSync(this.dir)) {
      if (!/^\d+\.json$/.test(file)) continue;
      const entry: Entry = JSON.parse(fs.readFileSync(path.join(this.dir, file), "utf8"));
      if (entry.sessionId !== id) continue;
      if (!Number.isSafeInteger(entry.pid) || entry.pid <= 0 || file !== entry.pid + ".json") throw Error("Invalid Claude session PID");
      try { process.kill(entry.pid, 0); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === "ESRCH") continue; throw error; }
      matches.push(entry);
    }
    return matches;
  }

  absent(id: string) {
    try { return this.matching(id).length === 0; }
    catch { return false; }
  }

  async idle(id: string, parent: number, cwd: string) {
    try {
      const current = () => {
        const entries = this.matching(id);
        const entry = entries[0];
        if (entries.length === 1 && entry.kind === "interactive" && entry.status === "idle" &&
          typeof entry.procStart === "string" && /^\d+$/.test(entry.procStart) &&
          path.resolve(entry.cwd).toLowerCase() === path.resolve(cwd).toLowerCase()) return entry;
      };
      const found = current();
      if (!found) return;
      // A live process cannot change its original parent or creation time.
      // Avoid spawning a probe on every tick for a session owned elsewhere.
      const identity = [parent, found.pid, found.procStart].join(":");
      if (this.rejected.get(id) === identity) return;
      if (await this.probe(found.pid, parent) !== found.procStart) {
        this.rejected.set(id, identity);
        return;
      }
      this.rejected.delete(id);
      const unchanged = () => {
        try {
          const now = current();
          return now?.pid === found.pid && now.procStart === found.procStart;
        } catch { return false; }
      };
      if (unchanged()) return unchanged;
    } catch { /* Missing, ambiguous or changing native session: no input. */ }
  }
}
