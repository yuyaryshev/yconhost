import fs from "node:fs";
import type { Express } from "express";
import { ChatBrowser } from "./chatgptBrowser.js";
import { AgentCreationError, type agentCreator } from "./ytasksAgents.js";
import type { runProvider } from "./agentProviders.js";
import { resultAction, ResultError, type launchResult } from "./ytasksResults.js";

export type YTasksProxyConfig = { url: string; tokenFile: string; browser?: ChatBrowser; agentProvider?: typeof runProvider; launchResult?: typeof launchResult };

export function ytasksRequest(config: YTasksProxyConfig, path: string, body?: unknown, signal?: AbortSignal) {
  const url = new URL(config.url);
  if (url.protocol !== "http:" || !["127.0.0.1", "[::1]", "localhost"].includes(url.hostname) || url.username || url.password) throw new Error("Expected loopback YTasks URL");
  const token = fs.readFileSync(config.tokenFile, "utf8").trim();
  if (!token) throw new Error("Missing YTasks bearer");
  const wait = path === "/api/ytasks/act" && (body as { action?: unknown } | undefined)?.action === "wait";
  const view = path === "/api/ytasks/read" ? (body as { view?: unknown } | undefined)?.view : undefined;
  const timeout = AbortSignal.timeout(view === "updates" ? 65000 : wait || view === "chatgpt" ? 8000 : 5000);
  return fetch(new URL(path, url), {
    method: body === undefined ? "GET" : "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify(body), redirect: "error", signal: signal ? AbortSignal.any([signal, timeout]) : timeout
  });
}

export function installYTasksProxy(app: Express, config = configuredProxy(), create?: ReturnType<typeof agentCreator>): void {
  app.post("/api/ytasks/agents", async (req, res) => {
    res.set("Cache-Control", "no-store");
    try {
      const token = config && fs.readFileSync(config.tokenFile, "utf8").trim();
      if (!token || req.get("authorization") !== "Bearer " + token) throw new AgentCreationError(401, "UNAUTHORIZED", "Owner bearer required");
      if (!create || !config.agentProvider && new URL(config.url).port !== "4350") throw new AgentCreationError(503, "UNAVAILABLE", "Agent creation disabled");
      res.json(await create(req.body));
    } catch (error) {
      const failure = error instanceof AgentCreationError ? error : new AgentCreationError(503, "REGISTRATION_FAILED", error instanceof Error ? error.message : "Registration failed");
      res.status(failure.status).json({ error: { code: failure.code, message: failure.message } });
    }
  });
  app.get("/api/ytasks/chatgpt/targets", async (req, res) => {
    res.set("Cache-Control", "no-store");
    try {
      const key = config && fs.readFileSync(config.tokenFile, "utf8").trim();
      if (!key || req.get("authorization") !== "Bearer " + key) { res.sendStatus(401); return; }
      if (!config?.browser) { res.sendStatus(503); return; }
      res.json(await config.browser.targets());
    } catch { res.status(503).json({ error: "ChatGPT browser unavailable" }); }
  });
  app.get("/api/ytasks/status", (_req, res) => res.json({ enabled: Boolean(config) }));
  for (const operation of ["read", "act", "blocked-by", "confirm", "pause-auto-confirm", "result-actions"] as const) {
    app.post(`/api/ytasks/${operation}`, async (req, res) => {
      const fail = (status: number, code: string, message: string) => res.status(status).json({ error: { code, message } });
      const origin = `${req.protocol}://${req.get("host")}`;
      if (req.get("sec-fetch-site") !== "same-origin" || req.get("origin") !== origin || !req.is("application/json")) {
        fail(403, "same_origin_required", "YTasks requires the local YConsole browser origin"); return;
      }
      if (!config) { fail(503, "not_configured", "YTasks is not configured in YConsole"); return; }
      if (res.destroyed) return;
      const poll = operation === "read" && req.body?.view === "updates" ? new AbortController() : undefined;
      const cancel = () => poll?.abort();
      if (poll) res.once("close", cancel);
      try {
        if (operation === "result-actions") {
          res.set("Cache-Control", "no-store");
          if (!["localhost", "127.0.0.1", "[::1]"].includes(req.hostname)
            || !["::1", "127.0.0.1", "::ffff:127.0.0.1"].includes(req.socket.remoteAddress ?? "")) {
            fail(403, "local_only", "Открытие доступно только на локальном компьютере"); return;
          }
          res.json(await resultAction(req.body, (path, body) => ytasksRequest(config, path, body), config.launchResult));
          return;
        }
        const response = await ytasksRequest(config, `/api/ytasks/${operation}`, req.body ?? {}, poll?.signal);
        const result = await response.json();
        if (!res.destroyed) res.status(response.status).json(result);
      } catch (error) {
        if (!res.destroyed && error instanceof ResultError) fail(error.status, "result_action", error.message);
        else if (!res.destroyed) fail(503, "ytasks_unavailable", "YTasks is unavailable; the result of a submitted action may be unknown");
      } finally {
        if (poll) res.off("close", cancel);
      }
    });
  }
}

export function configuredProxy(): YTasksProxyConfig | undefined {
  const url = process.env.YCONHOST_YTASKS_URL;
  const tokenFile = process.env.YCONHOST_YTASKS_TOKEN_FILE;
  // Test services must explicitly supply their own isolated browser.
  return url && tokenFile ? { url, tokenFile, browser: new URL(url).port === "4350" ? new ChatBrowser() : undefined } : undefined;
}
