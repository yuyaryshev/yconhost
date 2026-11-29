import { spawn } from "node:child_process";
import stringArgv from "string-argv";
import { expandPinnedText } from "../shared/pinnedActions.js";
import { buildTerminalEnv } from "./terminal.js";

export interface PinnedLaunch {
  command: string;
  variables: Record<string, string>;
  cwd: string;
}

export function pinnedLaunchArguments({ command, variables }: PinnedLaunch): string[] {
  if (!command.trim() || /[\0\r\n]/.test(command)) throw new Error("Invalid executable command");
  // Split the saved template first, so a substituted path cannot inject arguments.
  const args = stringArgv(command).map((argument) => expandPinnedText(argument, variables));
  if (!args[0] || args.some((argument) => /[\0\r\n]|\{\{\s*[\w]+\s*\}\}/.test(argument))) throw new Error("Unresolved or invalid command variables");
  return args;
}

export async function launchPinnedAction(action: PinnedLaunch): Promise<{ pid: number }> {
  const [executable, ...args] = pinnedLaunchArguments(action);
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, {
      cwd: action.cwd, env: buildTerminalEnv(process.env), shell: false,
      detached: true, windowsHide: false, stdio: "ignore"
    });
    child.once("error", reject);
    child.once("spawn", () => { child.unref(); resolve({ pid: child.pid! }); });
  });
}
