import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { providerIds, type AgentAccount, type AgentConfiguration, type AgentLaunch, type ModelSelection, type ProviderId } from "../shared/agentRuntime.js";
import { readAgentJson, runtimeId, writeAgentJson } from "./agentFiles.js";
import { ycodexCommand, ycodexHome } from "./folders/ycodexLaunch.mjs";

export function agentDefaults(): AgentConfiguration {
  return {
    principal: { provider: "codex", account: "default", model: "gpt-6.1-sol", reasoningEffort: "medium" },
    defaults: {
      codex: { model: "gpt-6.1-sol", account: "default", reasoningEffort: "medium" },
      chatgpt: { model: "gpt-6.1-sol", account: "default", reasoningEffort: "medium" },
      claude: { model: "sonnet", account: "default", reasoningEffort: "medium" },
      ollama: { model: "", account: "default" }, jev: { model: "jev-latest", account: "default" },
      mimic: { model: "mimic", account: "default" }
    },
    accounts: [
      { id: "default", provider: "codex", home: ycodexHome(), executable: ycodexCommand },
      { id: "default", provider: "claude", home: path.resolve(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude")), executable: "claude" },
      { id: "default", provider: "chatgpt", credentialFile: path.join(process.env.LOCALAPPDATA || os.homedir(), "symcode-lite-raw", "credentials.json"), endpoint: "https://api.openai.com/v1/responses" },
      { id: "default", provider: "ollama", endpoint: "http://127.0.0.1:11434/api/chat" },
      { id: "default", provider: "jev", endpoint: "https://api.typesafe.ai/v1/systemone" },
      { id: "default", provider: "mimic" }
    ]
  };
}

export function providerCapabilities(provider: ProviderId) {
  return { messageInput: true, inputWhileRunning: false, resumeSession: provider === "codex" || provider === "claude", renameSession: provider === "codex", structuredEvents: true,
    toolEvents: ["codex", "claude", "mimic"].includes(provider), nativeSession: provider === "codex" || provider === "claude", structuredInput: provider === "jev",
    ...(provider === "codex" || provider === "mimic" ? { phaseMcp: true } : {}) };
}

export class AgentCatalog {
  private readonly file: string;
  constructor(dataDir: string) { this.file = path.join(dataDir, "agent-runtime.json"); }
  get(): AgentConfiguration { return this.validate(readAgentJson(this.file, agentDefaults())); }
  save(value: AgentConfiguration): AgentConfiguration { const config = this.validate(value); writeAgentJson(this.file, config); return config; }

  resolve(launch: AgentLaunch): { selection: ModelSelection; account: AgentAccount } {
    const config = this.get();
    const provider = launch.provider ?? config.principal.provider;
    if (!providerIds.includes(provider)) throw new Error("Unknown provider");
    const defaults = launch.provider === undefined ? config.principal : { provider, ...config.defaults[provider] };
    const selection: ModelSelection = { provider, account: launch.account ?? defaults.account, model: launch.model ?? defaults.model,
      ...(launch.reasoningEffort ?? defaults.reasoningEffort ? { reasoningEffort: launch.reasoningEffort ?? defaults.reasoningEffort } : {}) };
    this.validateSelection(selection);
    const account = config.accounts.find(item => item.id === selection.account && item.provider === provider);
    if (!account) throw new Error("Account not found for provider");
    return { selection, account };
  }

  list() {
    const config = this.get();
    return { ...config, providers: providerIds.map(id => ({ id, capabilities: providerCapabilities(id), models: [...new Set([config.defaults[id].model, ...(config.principal.provider === id ? [config.principal.model] : [])])].filter(Boolean).map(model => ({ id: model, source: "configured" })),
      accounts: config.accounts.filter(account => account.provider === id).map(account => ({ id: account.id, configured: id === "mimic" ? Boolean(account.executable) : id === "ollama" || id === "codex" || id === "claude" ? true : Boolean(account.credentialFile && fs.existsSync(account.credentialFile)), status: "unchecked" })) })) };
  }

  private validateSelection(selection: ModelSelection): void {
    runtimeId(selection.account, "account");
    if (!providerIds.includes(selection.provider) || typeof selection.model !== "string" || !/^[\w./:-]{1,200}$/.test(selection.model)) throw new Error("Choose a valid model for the provider");
    if (selection.reasoningEffort !== undefined && !["minimal", "low", "medium", "high", "xhigh"].includes(selection.reasoningEffort)) throw new Error("Invalid reasoning effort");
  }

  private validate(config: AgentConfiguration): AgentConfiguration {
    if (!config || !Array.isArray(config.accounts) || !config.defaults || !config.principal || config.accounts.length > 100) throw new Error("Invalid agent configuration");
    if (Object.keys(config).some(key => !["defaults", "principal", "accounts"].includes(key))) throw new Error("Unknown configuration field");
    config = structuredClone(config);
    // Extend old catalogs in memory without rewriting accounts or changing the principal.
    config.defaults.mimic ??= { model: "mimic", account: "default" };
    if (!config.accounts.some(account => account.provider === "mimic")) config.accounts.push({ provider: "mimic", id: "default" });
    if (!config.accounts.some(account => account.provider === "codex" && account.id === "codexes")) config.accounts.push({ provider: "codex", id: "codexes", executable: ycodexCommand, home: ycodexHome() });
    const seen = new Set<string>();
    for (const account of config.accounts) {
      runtimeId(account.id, "account");
      if (!providerIds.includes(account.provider) || seen.has(`${account.provider}:${account.id}`)) throw new Error("Invalid or duplicate account");
      seen.add(`${account.provider}:${account.id}`);
      for (const field of ["home", "credentialFile", "endpoint", "executable", "mcpConfigFile"] as const) if (account[field] !== undefined && (typeof account[field] !== "string" || /[\0\r\n]/.test(account[field]!) || account[field]!.length > 4096)) throw new Error(`Invalid account ${field}`);
      for (const field of ["home", "credentialFile", "mcpConfigFile"] as const) if (account[field] && !path.isAbsolute(account[field]!)) throw new Error(`${field} must be absolute`);
      if (account.mcpConfigFile && account.provider !== "claude") throw new Error("Account mcpConfigFile is Claude-only; use launch.mcpConfigFile for Codex/Mimic");
      if (account.endpoint) { const url = new URL(account.endpoint); if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) throw new Error("Invalid account endpoint"); }
      if (account.args !== undefined && (!Array.isArray(account.args) || account.args.some(arg => typeof arg !== "string" || /[\0\r\n]/.test(arg)))) throw new Error("Invalid executable args");
      if (Object.keys(account).some(key => !["id", "provider", "home", "credentialFile", "endpoint", "executable", "args", "mcpConfigFile"].includes(key))) throw new Error("Use a credential file, not inline secrets");
    }
    this.validateSelection(config.principal);
    if (!seen.has(`${config.principal.provider}:${config.principal.account}`)) throw new Error("Principal account not found");
    for (const provider of providerIds) {
      const selected = config.defaults[provider];
      if (!selected || typeof selected.model !== "string") throw new Error("Missing or invalid provider defaults");
      this.validateSelection({ provider, ...selected, model: selected.model || "not-configured" });
      if (!seen.has(`${provider}:${selected.account}`)) throw new Error(`Default account not found for ${provider}`);
    }
    return structuredClone(config);
  }
}
