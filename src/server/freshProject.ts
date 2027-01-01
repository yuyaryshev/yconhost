import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import headless from "@xterm/headless";
import type { TerminalScreen } from "./runtimeProtocol.js";
import type { TerminalSession } from "./terminal.js";
import type { ConsoleRecord } from "./types.js";

type FreshProject = { path: string; dev: string; ino: string; birthtimeNs: string };
type Tree = { [name: string]: Tree | null };
const git = { HEAD: null, config: null, objects: { info: {}, pack: {} }, refs: { heads: {}, tags: {} } };
const docs = { actual: {}, approved: {}, proposed: {} };

function exactTree(dir: string, tree: Tree): boolean {
  const names = fs.readdirSync(dir);
  return names.length === Object.keys(tree).length && names.every(name => {
    if (!Object.hasOwn(tree, name)) return false;
    const file = path.join(dir, name);
    const stat = fs.lstatSync(file);
    return tree[name] === null ? stat.isFile() && stat.nlink === 1 && stat.size <= 4096
      : stat.isDirectory() && exactTree(file, tree[name]);
  });
}

function fingerprint(proof: FreshProject) {
  const dir = proof.path;
  const stat = fs.lstatSync(dir, { bigint: true });
  if (!stat.isDirectory() || !stat.ino || !stat.birthtimeNs || fs.realpathSync.native(dir) !== dir ||
    String(stat.dev) !== proof.dev || String(stat.ino) !== proof.ino || String(stat.birthtimeNs) !== proof.birthtimeNs) return;
  const withDocs = fs.existsSync(path.join(dir, "docs"));
  if (!exactTree(dir, withDocs ? { ".git": git, docs } : { ".git": git })) return;
  const head = fs.readFileSync(path.join(dir, ".git", "HEAD"), "utf8");
  const config = fs.readFileSync(path.join(dir, ".git", "config"), "utf8");
  if (!/^ref: refs\/heads\/[\w./-]+\r?\n?$/.test(head)) return;
  return JSON.stringify([withDocs, head, config]);
}

// Reject injected includes, hooks and alternate remotes even if the folder
// was changed between YTasks' inspection and our first observation.
async function emptyCloneConfig(dir: string) {
  const { stdout } = await promisify(execFile)("git", ["config", "--file", path.join(dir, ".git", "config"),
    "--no-includes", "--null", "--list"], { windowsHide: true, timeout: 5000 });
  const entries = stdout.split("\0").filter(Boolean);
  const origin = /^remote\.origin\.url\nhttps:\/\/[\w.-]+\/[\w.-]+\/[\w.-]+\.git$/;
  return entries.filter(entry => origin.test(entry)).length === 1 && entries.every(entry =>
    origin.test(entry) || /^core\.(filemode|bare|logallrefupdates|symlinks|ignorecase|precomposeunicode)\n(true|false)$/.test(entry) ||
    entry === "core.repositoryformatversion\n0" || entry === "remote.origin.fetch\n+refs/heads/*:refs/remotes/origin/*" ||
    /^branch\.[\w./-]+\.(?:remote\norigin|merge\nrefs\/heads\/[\w./-]+)$/.test(entry));
}

// Only the owner endpoint receives this one-use evidence from YTasks, never
// console metadata, Markdown or an arbitrary task payload. Fail closed on drift.
export async function freshDirectory(value: unknown, cwd: string, project: string) {
  if (!value || typeof value !== "object" || cwd !== project) return;
  const proof = value as FreshProject;
  if (proof.path !== cwd || Object.keys(proof).length !== 4) return;
  try {
    const initial = fingerprint(proof);
    if (!initial || !await emptyCloneConfig(cwd) || fingerprint(proof) !== initial) return;
    return () => {
      try { return fingerprint(proof) === initial; }
      catch { return false; }
    };
  } catch { return; }
}

// YCodex can render the same startup dialog with the path as its first line.
// Match the entire visible dialog, not just an option in the transcript.
export function trustPromptPath(lines: string[]) {
  const start = lines[0] === "Folder access" ? 1 : 0;
  const cwd = lines[start];
  if (!cwd || !path.isAbsolute(cwd)) return;
  const warning = "Trust this folder? Codex can read, edit, and run files here, subject to your permission settings. " +
    "Folder settings can run code automatically, even without a model request. Continue only if you trust these files. Your trust decision will be saved.";
  if (lines.slice(start + 1, -3).join(" ") === warning && lines.at(-3) === "› 1. Trust and continue" &&
      lines.at(-2) === "2. Back to Agent Command Center" && lines.at(-1) === "enter continue · esc back · ctrl+c quit") return cwd;
}

export async function folderPrompt(screen: TerminalScreen, cwd: string) {
  const terminal = new headless.Terminal({ cols: screen.cols, rows: screen.rows, scrollback: 0, allowProposedApi: true });
  try {
    await new Promise<void>(resolve => terminal.write(screen.output, resolve));
    const buffer = terminal.buffer.active;
    const lines = Array.from({ length: screen.rows }, (_, y) =>
      buffer.getLine(buffer.baseY + y)?.translateToString(true).trim() ?? "").filter(Boolean);
    // YCodex paints the composer while resume is still loading, before Folder access.
    if (lines[0]?.startsWith(">_ OpenAI Codex (") && lines[1] === "loading" && lines[2] === "Resuming session…") return "pending";
    if (trustPromptPath(lines) === cwd) return "trust";
    return lines[0] === "Folder access" || lines.some(line => line.startsWith("›")) ? "other" : "pending";
  } finally { terminal.dispose(); }
}

async function resumeProcess(parent: number, target: string) {
  if (process.platform !== "win32" || !Number.isSafeInteger(parent) || parent < 1) return false;
  const { stdout } = await promisify(execFile)("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
    "Get-CimInstance Win32_Process -Filter \"ParentProcessId=" + parent + "\" | Select-Object ExecutablePath,CommandLine | ConvertTo-Json -Compress"
  ], { windowsHide: true, timeout: 5000 });
  const child = JSON.parse(stdout);
  return /[\\/]ycodex[\\/]current(?:-[\da-f]+)?[\\/]bin[\\/]codex\.exe$/i.test(child?.ExecutablePath) &&
    /(?:^|\s)resume\s+"?([\w-]+)"?(?=\s|$)/i.exec(child.CommandLine)?.[1] === target;
}

export type FirstLaunch = { cwd: string; guid: string; command: string; unchanged: () => boolean };

export async function confirmLaunchFolder(launch: FirstLaunch, row: ConsoleRecord, session: TerminalSession,
  current: () => boolean, reserve: () => boolean, authorize?: () => Promise<boolean>, verifyProcess = resumeProcess) {
  const { cwd, guid, command, unchanged } = launch;
  const { runId } = row;
  const valid = () => current() && row.runId === runId && row.cwd === cwd && row.sourceKey === guid &&
    row.command === command && row.args.length === 2 && row.args[0] === "/K" && row.args[1] === command &&
    path.basename(row.shell).toLowerCase() === "cmd.exe" && !row.pendingRestart && !row.nativeCli?.visible;
  if (!runId || !session.snapshot || !valid() || !unchanged()) return;
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline && valid()) {
    // A fresh registration watches startup. A work poll already saw Folder access.
    if (!authorize) await delay(200);
    if (!valid()) return;
    if (!row.pid) { if (authorize) return; continue; }
    const screen = await session.snapshot();
    if (screen.runId !== runId) return;
    const prompt = await folderPrompt(screen, cwd);
    if (prompt === "pending" && !authorize) continue;
    if (prompt !== "trust" || !valid()) return;
    const pid = row.pid;
    if (!await verifyProcess(pid, guid) || !valid()) return;
    if (authorize && !await authorize()) return;
    const final = await session.snapshot();
    if (final.runId !== runId || await folderPrompt(final, cwd) !== "trust" || !valid() || row.pid !== pid ||
      !unchanged() || !reserve()) return;
    await session.write("\r");
    return true;
  }
}
