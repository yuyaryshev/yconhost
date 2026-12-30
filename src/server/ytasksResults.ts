import { spawn } from "node:child_process";
import { realpath, stat } from "node:fs/promises";
import path from "node:path";
import { resultItems, type ProjectActions, type ResultAction } from "../shared/ytasksResultActions.js";
import type { TaskDetail } from "../shared/ytasks.js";

export class ResultError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

const badTarget = () => new ResultError(400, "Недопустимая цель действия");
const stale = () => new ResultError(409, "Материал изменён или удалён. Откройте меню заново.");
const visible = (s: unknown): s is string => typeof s === "string" && s.length <= 4096
  && !/[\x00-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]/.test(s);
function local(s: unknown): s is string {
  return visible(s) && /^[a-z]:[\\/][^:"<>|?*]*$/i.test(s)
    && s.split(/[\\/]/).slice(1).every(part => !/[. ]$/.test(part) && !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part));
}

// The file verb is for documents, never shortcuts, scripts or executable files.
const documentPath = /\.(?:md|markdown|txt|log|pdf|html?|xml|json5?|jsonl|ya?ml|toml|csv|tsv|rtf|docx?|xlsx?|pptx?|ods|odt|odp|png|jpe?g|gif|bmp|webp|svg|ico|tiff?|mp[34]|webm|wav|avi|mov|zip|7z|rar)$/i;
const executable = /\.exe$/i;

export function validateResult(item: ResultAction) {
  if (!item || !visible(item.label) || !item.label.trim() || item.label.length > 120) throw badTarget();
  if (item.kind === "file" && local(item.path)) return;
  if (item.kind === "command" && local(item.command) && executable.test(item.command)
    && (item.cwd === undefined || local(item.cwd))
    && (item.args === undefined || Array.isArray(item.args) && item.args.length <= 64 && item.args.every(visible))) return;
  if (item.kind === "url" && visible(item.url) && /^https?:\/\/[^\s\\]+$/i.test(item.url) && URL.canParse(item.url)) {
    const url = new URL(item.url);
    if (url.host && !url.username && !url.password) return;
  }
  throw badTarget();
}

export async function checkPath(file: string, kind: "file" | "command" | "cwd") {
  const resolved = await realpath(file);
  if (!local(resolved)) throw badTarget();
  const info = await stat(resolved);
  if (info.isDirectory() && kind !== "command") return;
  const extension = kind === "command" ? executable : documentPath;
  if (!info.isFile() || kind === "cwd" || !extension.test(file) || !extension.test(resolved)) throw badTarget();
}

export async function launchResult(item: ResultAction) {
  validateResult(item);
  if (process.platform !== "win32") throw new ResultError(501, "Открытие доступно только в Windows");
  if (item.kind === "command") {
    await checkPath(item.command, "command");
    if (item.cwd) await checkPath(item.cwd, "cwd");
    return new Promise<void>((resolve, reject) => {
      const child = spawn(item.command, item.args ?? [], {
        shell: false, windowsHide: true, stdio: "ignore", detached: true,
        cwd: item.cwd ?? path.dirname(item.command)
      });
      child.once("error", reject);
      child.once("spawn", () => { child.unref(); resolve(); });
    });
  }
  if (item.kind === "file") await checkPath(item.path, "file");
  // Pass a single literal target to the Windows file association. Never
  // interpolate a path or URL into the fixed helper script.
  const ps = path.join(process.env.SystemRoot!, "System32/WindowsPowerShell/v1.0/powershell.exe");
  const script = "$ErrorActionPreference='Stop'; $p=New-Object System.Diagnostics.ProcessStartInfo; " +
    "$p.UseShellExecute=$true; $p.Verb='open'; $p.FileName=$env:YCONSOLE_DOCUMENT; " +
    "Remove-Item Env:YCONSOLE_DOCUMENT; [void][System.Diagnostics.Process]::Start($p)";
  return new Promise<void>((resolve, reject) => {
    const child = spawn(ps, ["-NoProfile", "-NonInteractive", "-Command", script], {
      shell: false, windowsHide: true, stdio: "ignore",
      env: { ...process.env, YCONSOLE_DOCUMENT: item.kind === "file" ? item.path : item.url }
    });
    child.once("error", reject);
    child.once("close", code => code === 0 ? resolve() : reject(new Error("Open failed")));
  });
}

type Post = (endpoint: string, body: object) => Promise<Response>;

export async function resultAction(body: Record<string, unknown>, post: Post, launch = launchResult) {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw badTarget();
  const keys = Object.keys(body).sort().join(",");
  const { taskId, expectedRevision, index, consoleId, id, removeId } = body;
  let item: ResultAction;
  if (keys === "expectedRevision,index,taskId" && Number.isSafeInteger(taskId) && Number(taskId) > 0
    && Number.isSafeInteger(expectedRevision) && Number(expectedRevision) > 0
    && typeof index === "number" && Number.isInteger(index) && index >= 0 && index < 20) {
    const response = await post("/api/ytasks/read", { view: "task", taskId });
    if (!response.ok) throw stale();
    const { task } = await response.json() as TaskDetail;
    if (task?.id !== taskId || task.revision !== expectedRevision) throw stale();
    item = resultItems(task)[index];
  } else if (typeof consoleId === "string" && /^[a-z0-9_.:-]{1,152}$/i.test(consoleId)
    && (keys === "consoleId" || keys === "consoleId,id" || keys === "consoleId,removeId")) {
    const key = keys === "consoleId,id" ? id : removeId;
    if (keys !== "consoleId" && (typeof key !== "string" || !/^[a-z0-9_.:-]{1,152}$/i.test(key))) throw badTarget();
    const response = await post("/internal/yconsole/result-actions", { consoleId, removeId });
    if (!response.ok) throw new ResultError(response.status, "Не удалось получить действия проекта");
    const registry = await response.json() as ProjectActions;
    if (!id) return registry;
    const matches = registry.items.filter(entry => entry.id === id && entry.persistent === true);
    if (matches.length !== 1) throw stale();
    item = matches[0];
  } else throw new ResultError(400, "Ожидалась только ссылка на сохранённое действие");
  if (!item) throw stale();
  validateResult(item);
  try {
    await launch(item);
  } catch (error) {
    if (error instanceof ResultError) throw error;
    throw new ResultError(422, "Не удалось открыть материал. Проверьте путь и установленное приложение.");
  }
  return { ok: true };
}
