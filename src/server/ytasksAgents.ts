import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { readAgentJson, writeAgentJson } from "./agentFiles.js";
import { runProvider } from "./agentProviders.js";
import type { ConsoleManager } from "./consoleManager.js";
import type { FolderService } from "./folderService.js";
import { defaultPinnedText } from "./folders/codexes.mjs";
import { freshDirectory } from "./freshProject.js";

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const unsafe = /[\x00-\x1f"&|<>%!^]|```/;
const digest = (s: string) => crypto.createHash("sha256").update(s).digest("hex");
const pinned = defaultPinnedText + '\n[meld](exec: meld "{{project_dir}}\\docs\\approved" "{{project_dir}}\\docs\\proposed")';

export class AgentCreationError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); }
}

function parse(input: Record<string, unknown>) {
  const invalid = (field: string): never => { throw new AgentCreationError(400, "INVALID_ARGUMENT", "Missing or invalid " + field); };
  if (!input || typeof input !== "object" || Array.isArray(input)) return invalid("body");
  const fields = ["requestId", "name", "description", "cli", "workDir", "projectDir", "persistent", "color", "model", "effort", "freshProject"];
  if (Object.keys(input).some(k => !fields.includes(k))) return invalid("field");
  const { requestId, cli, persistent = false, color, model, effort } = input;
  if (typeof requestId !== "string" || !/^[\w.:-]{1,128}$/.test(requestId)) return invalid("requestId");
  if (cli !== "ycodex" && cli !== "claude") return invalid("cli");
  if (typeof persistent !== "boolean") return invalid("persistent");
  if (color !== undefined && (typeof color !== "string" || !/^#[\da-f]{6}$/i.test(color))) return invalid("color");
  if (model !== undefined && (typeof model !== "string" || !/^[a-z0-9][a-z0-9._-]{0,127}$/i.test(model))) return invalid("model");
  if (effort !== undefined && (cli !== "ycodex" || typeof effort !== "string" || !["low", "medium", "high", "xhigh"].includes(effort))) return invalid("effort");
  const name = typeof input.name === "string" ? input.name.trim() : "";
  if (!name || name.length > 120 || /^DELETED/i.test(name) || unsafe.test(name)) return invalid("name");
  const description = typeof input.description === "string" ? input.description.trim() : "";
  if (!description || description.length > 4000 || description.includes("\0")) return invalid("description");
  function directory(key: string) {
    const dir = input[key];
    if (typeof dir !== "string" || !path.isAbsolute(dir) || unsafe.test(dir) || dir !== dir.trim()) return invalid(key);
    return path.resolve(dir);
  }
  return { requestId, name, description, cli, persistent, color, model, effort, workDir: directory("workDir"), projectDir: directory("projectDir") };
}

type Agent = ReturnType<typeof parse>;
type Result = { consoleId: string; guid: string; persistent: boolean; folder: string };
type Receipt = { hash: string; guid?: string; result?: Result; error?: string };

async function bootstrap(agent: Agent, provider: typeof runProvider) {
  const kind = agent.cli === "claude" ? "claude" : "codex";
  const bound = new Set<string>();
  const timeout = AbortSignal.timeout(120_000);
  const result = await provider({
    purpose: "bootstrap", cwd: agent.workDir, input: "1+1=", resume: false,
    selection: { provider: kind, account: "default", model: agent.model ?? "", reasoningEffort: agent.effort },
    account: { provider: kind, id: "default" }
  }, (type, data) => {
    if (type === "session.bound") bound.add((data as { nativeSessionId: string }).nativeSessionId);
  }, timeout);
  const guid = result.nativeSessionId;
  if (timeout.aborted || !guid || !uuid.test(guid) || bound.size !== 1 || !bound.has(guid)) throw Error("CLI did not confirm one new session GUID");
  if (result.text.trim() !== "2") throw Error("CLI did not answer 1+1= with 2");
  return guid;
}

function resume(agent: Agent, guid: string) {
  const base = agent.cli === "claude" ? `claude --resume ${guid} --dangerously-skip-permissions` :
    `ycodex resume ${guid} --dangerously-bypass-approvals-and-sandbox --bypass-safety-y`;
  return base + (agent.model ? " --model " + agent.model : "") + (agent.effort ? ` -c model_reasoning_effort="${agent.effort}"` : "");
}

export function agentCreator(manager: ConsoleManager, folders: FolderService, provider = runProvider) {
  const settings = manager.getSettings();
  const directory = path.join(settings.dataDir, "ytasks-agents");
  const pending = new Map<string, { hash: string; result: Promise<Result> }>();
  const names = new Set<string>();
  const conflict = (message: string) => new AgentCreationError(409, "CONFLICT", message);

  async function register(agent: Agent, hash: string, proof: unknown): Promise<Result> {
    const file = path.join(directory, digest(agent.requestId) + ".json");
    const saved = readAgentJson<Receipt | null>(file, null);
    if (saved && saved.hash !== hash) throw conflict("requestId was already used for other parameters");
    if (saved?.result) return saved.result;
    if (saved?.error) throw new AgentCreationError(502, "CLI_FAILED", saved.error);
    if (saved && !saved.guid) throw conflict("Previous launch outcome unknown; inspect it before creating a new session");
    const folder = agent.persistent ? settings.codexContexts.projectName : "AGENTS_TEMP";
    const name = agent.name.toLowerCase();
    const key = folder + "/" + name;
    if (names.has(key)) throw conflict("Agent name already being registered in " + folder);
    names.add(key);
    try {
      for (const dir of [agent.workDir, agent.projectDir]) {
        if (!fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory()) throw new AgentCreationError(400, "INVALID_DIRECTORY", "Expected an existing directory: " + dir);
      }
      if (agent.persistent) {
        if (folders.get(folder).type !== "scripted") throw conflict("Codex contexts folder not configured");
        await folders.listFolder(folder);
      } else folders.manualConsoleProject(folder, false);
      const existing = () => manager.list(folder).find(r => r.name.toLowerCase() === name);
      const previous = existing();
      if (previous && (!saved?.guid || previous.sourceKey !== saved.guid)) throw conflict("Agent name already exists in " + folder);
      const unchanged = !saved && agent.cli === "ycodex" ? await freshDirectory(proof, agent.workDir, agent.projectDir) : undefined;
      let guid = saved?.guid;
      if (!guid) {
        // Record the uncertain window before spawning. A retry after a crash must not launch again.
        writeAgentJson(file, { hash });
        try {
          guid = await bootstrap(agent, provider);
        } catch (error) {
          const message = (error instanceof Error ? error.message : "Agent initialization failed").slice(0, 500);
          writeAgentJson(file, { hash, error: message });
          throw new AgentCreationError(502, "CLI_FAILED", message);
        }
        writeAgentJson(file, { hash, guid });
      }
      const command = resume(agent, guid);
      const values = { name: agent.name, description: agent.description, cwd: agent.workDir, background: agent.color ?? "", session_id: guid, pinned_text: pinned };
      if (!previous) {
        if (existing() || manager.list().some(r => r.sourceKey === guid || r.pinnedVariables?.session_id === guid)) throw conflict("Agent name or GUID already registered");
        if (agent.persistent) {
          await folders.createEntry(folder, values, { command, projectDir: agent.projectDir });
        } else {
          folders.manualConsoleProject(folder, false);
          manager.registerConsole({ ...values, command, project: folder, sourceKey: guid, sourceValues: values,
            pinnedVariables: { session_id: guid, work_dir: agent.workDir, project_dir: agent.projectDir, agents_dir: agent.projectDir },
            persistent: false, ytasksAgent: true, noRun: true, gatherErrors: false });
        }
      }
      const row = existing();
      if (!row || row.sourceKey !== guid || row.pinnedVariables?.session_id !== guid || !row.command.endsWith(command) ||
          row.persistent !== agent.persistent) throw conflict("Registration did not match the verified session");
      const result = { guid, folder, consoleId: row.id, persistent: agent.persistent };
      writeAgentJson(file, { hash, result });
      const expected = agent.persistent ? `cd /d "${agent.workDir}" & ${command}` : command;
      if (unchanged?.() && row.command === expected && !previous) {
        manager.expectFreshFolder(row.id, { cwd: agent.workDir, guid, command: expected, unchanged });
      }
      return result;
    } finally { names.delete(key); }
  }

  return async (body: Record<string, unknown>) => {
    const agent = parse(body);
    const hash = digest(JSON.stringify(agent));
    const active = pending.get(agent.requestId);
    if (active && active.hash !== hash) throw conflict("requestId is in use");
    if (active) return active.result;
    // Provenance is first-attempt evidence, never part of the retry identity.
    const result = register(agent, hash, body.freshProject);
    pending.set(agent.requestId, { hash, result });
    try { return await result; } finally { pending.delete(agent.requestId); }
  };
}
