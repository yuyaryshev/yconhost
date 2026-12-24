export const providerIds = ["codex", "chatgpt", "claude", "ollama", "jev", "mimic"] as const;
export type ProviderId = typeof providerIds[number];
export interface ModelSelection { provider: ProviderId; account: string; model: string; reasoningEffort?: string }
export interface AgentAccount {
  id: string;
  provider: ProviderId;
  home?: string;
  credentialFile?: string;
  endpoint?: string;
  executable?: string;
  args?: string[];
  mcpConfigFile?: string;
}
export interface AgentConfiguration {
  defaults: Record<ProviderId, { model: string; account: string; reasoningEffort?: string }>;
  principal: ModelSelection;
  accounts: AgentAccount[];
}
export interface AgentLaunch {
  provider?: ProviderId;
  account?: string;
  model?: string;
  reasoningEffort?: string;
  sessionRef?: string;
  input: string | Record<string, unknown>;
  alias?: string;
  instructions?: string;
  mcpConfigFile?: string;
  manifestFile?: string;
  recordingFile?: string;
}
export interface PhaseMcpServer { command: string; args?: string[] }
export interface PhaseMcpConfig { mcpServers: Record<string, PhaseMcpServer> }
export interface AgentEvent { sequence: number; at: string; type: string; data: unknown; requestId: string; runId: string }
export interface SessionRenameResult {
  sessionRef: string;
  provider: ProviderId;
  account: string;
  home?: string;
  nativeSessionId?: string;
  name: string;
  renamed: boolean;
  supported: boolean;
  message: string;
}
export interface AgentRun {
  id: string;
  consoleId: string;
  consoleRunId?: string;
  pid?: number;
  requestId: string;
  selection: ModelSelection;
  sessionRef: string;
  status: "starting" | "running" | "completed" | "failed" | "stopped" | "unknown";
  startedAt: string;
  finishedAt?: string;
  result?: string;
  error?: string;
  usage?: Record<string, unknown>;
}
export interface PanelAction { id: string; label: string; dialog?: { title: string; text?: string; required?: boolean } }
export interface ControlPanel { text: string; actions: PanelAction[] }
export interface ControlBinding {
  id: string;
  consoleId: string;
  runId: string;
  serviceId: string;
  panel?: ControlPanel;
  revision: number;
  expiresAt: string;
}
export interface ControlDisconnect { consoleId: string; serviceId: string; controlId: string }
export interface ControlView { binding?: ControlBinding; disconnected?: ControlDisconnect; requests: ControlActionRequest[]; startedAt: string }
export interface ControlActionRequest {
  id: string;
  requestId: string;
  consoleId: string;
  runId: string;
  controlId: string;
  serviceId: string;
  actionId: string;
  text?: string;
  createdAt: string;
  expiresAt: string;
  status: "pending" | "accepted" | "completed" | "rejected";
  message?: string;
}
