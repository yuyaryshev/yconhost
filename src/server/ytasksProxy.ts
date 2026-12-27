import fs from "node:fs";
import type { Express } from "express";
import { ChatBrowser } from "./chatgptBrowser.js";

export type YTasksProxyConfig = { url: string; tokenFile: string; browser?: ChatBrowser };

export function ytasksRequest(config: YTasksProxyConfig, path: string, body?: unknown) {
  const url = new URL(config.url);
  if (url.protocol !== "http:" || !["127.0.0.1", "[::1]", "localhost"].includes(url.hostname) || url.username || url.password) throw new Error("Expected loopback YTasks URL");
  const token = fs.readFileSync(config.tokenFile, "utf8").trim();
  if (!token) throw new Error("Missing YTasks bearer");
  const wait = path === "/api/ytasks/act" && (body as { action?: unknown } | undefined)?.action === "wait";
  const targets = path === "/api/ytasks/read" && (body as { view?: unknown } | undefined)?.view === "chatgpt";
  return fetch(new URL(path, url), {
    method: body === undefined ? "GET" : "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify(body), redirect: "error", signal: AbortSignal.timeout(wait || targets ? 8000 : 5000)
  });
}

export function installYTasksProxy(app: Express, config = configuredProxy()): void {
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
  for (const operation of ["read", "act", "blocked-by"] as const) {
    app.post(`/api/ytasks/${operation}`, async (req, res) => {
      const fail = (status: number, code: string, message: string) => res.status(status).json({ error: { code, message } });
      const origin = `${req.protocol}://${req.get("host")}`;
      if (req.get("sec-fetch-site") !== "same-origin" || req.get("origin") !== origin || !req.is("application/json")) {
        fail(403, "same_origin_required", "YTasks requires the local YConsole browser origin"); return;
      }
      if (!config) { fail(503, "not_configured", "YTasks is not configured in YConsole"); return; }
      try {
        const response = await ytasksRequest(config, `/api/ytasks/${operation}`, req.body ?? {});
        res.status(response.status).json(await response.json());
      } catch {
        fail(503, "ytasks_unavailable", "YTasks is unavailable; the result of a submitted action may be unknown");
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
