import { bindHttp } from "./httpListener.js";
import { createApp, attachWebSocket } from "./api.js";
import { ConsoleManager } from "./consoleManager.js";
import { ConsoleStore } from "./consoleStore.js";
import { LogStore } from "./logStore.js";
import { ProjectStore } from "./projectStore.js";
import { loadSettings } from "./settings.js";
import { PtyTerminalFactory } from "./terminal.js";
import { FolderService } from "./folderService.js";
import { migrateBuiltinFolders } from "./folderMigration.js";
import { RuntimeClient } from "./runtimeClient.js";
import { configuredProxy } from "./ytasksProxy.js";
import { YTasksWork } from "./ytasksWork.js";
import { YTasksTechnical } from "./ytasksTechnical.js";
import { ChatWork } from "./chatgptWork.js";

async function main(): Promise<void> {
  const settings = loadSettings();
  const stopBeforeReady = (message: unknown) => { if (message === "shutdown") process.exit(0); };
  process.on("message", stopBeforeReady);
  const server = await bindHttp(settings.host, settings.port, process.env.pm_id !== undefined && process.env.YCONHOST_TERMINAL_MODE === "broker");
  const starting = (_: unknown, res: import("node:http").ServerResponse) => {
    res.writeHead(503, { "Retry-After": "1" }).end();
  };
  server.on("request", starting);
  const factory = process.env.YCONHOST_TERMINAL_MODE === "direct" ? new PtyTerminalFactory() : new RuntimeClient(settings.dataDir);
  const manager = new ConsoleManager(settings, new LogStore(settings), factory, new ConsoleStore(settings), new ProjectStore(settings));
  await manager.initializeRuntime();
  const folders = new FolderService(manager);
  await migrateBuiltinFolders(folders, settings);
  folders.adoptRegistry();
  await folders.initialize();
  const app = createApp(manager, { folders });
  const tasks = configuredProxy();
  const work = tasks && process.env.YCONHOST_YTASKS_WORK === "1" && factory instanceof RuntimeClient
    ? new YTasksWork(manager, app.locals.control, tasks) : undefined;
  const chat = work && tasks?.browser ? new ChatWork(settings.dataDir, tasks, tasks.browser) : undefined;
  server.off("request", starting);
  server.on("request", app);
  const wss = attachWebSocket(server, manager, folders);

  let shuttingDown = false;
  function shutdown(): void {
    if (shuttingDown) return;
    shuttingDown = true;
    work?.dispose();
    chat?.dispose();
    folders.dispose();
    app.locals.control.dispose();
    manager.dispose();
    for (const client of wss.clients) client.terminate();
    wss.close();
    server.close();
    // Allow taskkill and native PTY cleanup to finish before PM2's kill timeout.
    setTimeout(() => process.exit(0), 1500);
  }
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  process.off("message", stopBeforeReady);
  process.on("message", (message) => { if (message === "shutdown") shutdown(); });

  if (work && tasks) work.start(new YTasksTechnical(manager, app.locals.control, tasks));
  chat?.start();
  console.log(`yconhost listening on http://${settings.host}:${settings.port}`);
}

void main().catch((error) => {
  console.error("[yconhost] Startup failed:", error);
  process.exit(1);
});
