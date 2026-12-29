import type { FolderCapabilities, FolderType, SourceMetadata } from "./folderTypes.js";

export type ConsoleStatus = "idle" | "starting" | "running" | "ready" | "exited";

export interface NativeWindowState {
  hwnd?: string;
  visible: boolean;
  cols: number;
  rows: number;
}

export interface ConsoleCreateRequest extends SourceMetadata {
  tags?: string[];
  runtimeAgent?: boolean;
  lastStartedAt?: string;
  createdAt?: string;
  updatedAt?: string;
  id?: string;
  name?: string;
  project?: string;
  projectPath?: string;
  cwd?: string;
  command?: string;
  shell?: string;
  args?: string[];
  noRun?: boolean;
  autoStartOnOpen?: boolean;
  ansiParserEnabled?: boolean;
  gatherErrors?: boolean;
  readCardHashes?: string[];
  lastInputAt?: string;
  lastOutputAt?: string;
  lastAccessedAt?: string;
  persistent?: boolean;
  background?: string;
  backgroundColor?: ThemeColorPair;
}

export interface ConsoleRegisterRequest extends ConsoleCreateRequest {
  project: string;
  start?: boolean;
}

export interface ConsoleDefinition extends SourceMetadata {
  tags?: string[];
  runtimeAgent?: boolean;
  lastStartedAt?: string;
  createdAt?: string;
  updatedAt?: string;
  id: string;
  name: string;
  project: string;
  projectPath?: string;
  cwd: string;
  command: string;
  shell: string;
  args: string[];
  noRun?: boolean;
  autoStartOnOpen?: boolean;
  status?: ConsoleStatus;
  lastInputAt?: string;
  lastOutputAt?: string;
  lastAccessedAt?: string;
  persistent?: boolean;
  background?: string;
  backgroundColor?: ThemeColorPair;
  ansiParserEnabled: boolean;
  gatherErrors?: boolean;
  readCardHashes?: string[];
}

export interface ConsoleRecord extends SourceMetadata {
  tags: string[];
  runtimeAgent?: boolean;
  runId?: string;
  runtimeConnected?: boolean;
  lastStartedAt?: string;
  id: string;
  name: string;
  project: string;
  projectPath?: string;
  cwd: string;
  command: string;
  shell: string;
  args: string[];
  noRun?: boolean;
  autoStartOnOpen?: boolean;
  pid?: number;
  status: ConsoleStatus;
  ansiParserEnabled: boolean;
  gatherErrors?: boolean;
  gatherErrorsOverride?: boolean;
  readCardHashes?: string[];
  errorCount: number;
  unseenErrorCount: number;
  createdAt: string;
  updatedAt: string;
  lastInputAt?: string;
  lastOutputAt?: string;
  lastAccessedAt?: string;
  persistent?: boolean;
  background?: string;
  backgroundColor?: ThemeColorPair;
  exitCode?: number;
  readonly?: boolean;
  source?: "managed" | "external";
  capabilities?: FolderCapabilities;
  nativeCli?: NativeWindowState;
}

export interface ConsoleSnapshot extends ConsoleRecord {
  outputTail: string;
  errorMatches: ErrorMatch[];
  cards: ExtractedCard[];
}

export interface ConsoleSessionState extends ConsoleRecord {
  tail: string;
  tailLines: string[];
}

export interface ProjectSummary {
  id?: string;
  type?: FolderType;
  capabilities?: FolderCapabilities;
  error?: string;
  gatherErrors: boolean;
  inputPanelOpen?: boolean;
  isLarge: boolean;
  name: string;
  projectPath?: string;
  consoleCount: number;
  runningCount: number;
  readyCount: number;
  unseenErrorCount: number;
}

export interface ManagedProject {
  id?: string;
  type?: FolderType;
  projectPath?: string;
  scriptPath?: string;
  intervalSeconds?: number;
  closeRemoves?: boolean;
  inputPanelOpen?: boolean;
  gatherErrors?: boolean;
  name: string;
  createdAt: string;
  updatedAt: string;
}

export interface ErrorMatch {
  id: string;
  createdAt: string;
  line: string;
  reason: string;
}

export type ExtractedCardCategory = "error" | "warning" | "info" | "message";
export type ExtractedCardKind = "persistent" | "temporary";

export interface ExtractedCard {
  id: string;
  kind: ExtractedCardKind;
  category: ExtractedCardCategory;
  title: string;
  message: string;
  rawText: string;
  hash: string;
  read?: boolean;
  createdAt: string;
  bufferY?: number;
}

export interface RecentProject {
  path: string;
  name: string;
  openedAt: string;
}

export interface ThemeColorPair {
  dark: string;
  light: string;
}

export interface AppSettings {
  host: string;
  port: number;
  dataDir: string;
  defaultShell: string;
  terminal: {
    cols: number;
    rows: number;
    scrollback: number;
    host?: "standard" | "yopenconsole";
    yopenconsolePath?: string;
  };
  log: {
    maxBytes: number;
    rotateFiles: number;
    scrollbackBytes: number;
  };
  cards: {
    maxPerConsole: number;
    scanTailBytes: number;
  };
  codexContexts: {
    projectName: string;
    contextsPath: string;
    weztermPresetsPath?: string;
  };
  temporaryConsoles: {
    ttlHours: number;
    cleanupIntervalMs: number;
  };
}

export interface BatchWinConfig {
  pinned_text?: string;
  cmd?: string;
  command?: string;
  cwd?: string;
  no_run?: boolean;
  ansiParserEnabled?: boolean;
  background?: string;
  backgroung?: string;
}

export interface MywinsEntry {
  pinned_text?: string;
  name: string;
  cmd?: string;
  command?: string;
  cwd?: string;
  no_run?: boolean;
  ansiParserEnabled?: boolean;
  background?: string;
}
