import { once } from "node:events";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import express from "express";
import { expect, it, onTestFinished, vi } from "vitest";
import { installYTasksProxy, ytasksRequest } from "../src/server/ytasksProxy.js";

function config(url: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "yc-updates-"));
  onTestFinished(() => fs.rmSync(dir, { force: true, recursive: true }));
  const tokenFile = path.join(dir, "test.token");
  fs.writeFileSync(tokenFile, "fixture");
  return { url, tokenFile };
}

it("reserves the 65 s transport budget for updates only", async () => {
  const target = config("http://127.0.0.1:4349");
  const timeout = vi.spyOn(AbortSignal, "timeout");
  const transport = vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({}));
  try {
    await ytasksRequest(target, "/api/ytasks/read", { view: "updates" });
    await ytasksRequest(target, "/api/ytasks/read", { view: "board" });
    await ytasksRequest(target, "/api/ytasks/act", { action: "wait" });
    await ytasksRequest(target, "/api/ytasks/read", { view: "chatgpt" });
    await ytasksRequest(target, "/api/ytasks/act", { view: "updates" });
    expect(timeout.mock.calls.map(([ms]) => ms)).toEqual([65000, 5000, 8000, 8000, 5000]);
  } finally {
    transport.mockRestore();
    timeout.mockRestore();
  }
});

async function listen(app: express.Express) {
  const server = app.listen(0, "127.0.0.1");
  onTestFinished(() => {
    server.close();
    server.closeAllConnections();
  });
  await once(server, "listening");
  return "http://127.0.0.1:" + (server.address() as AddressInfo).port;
}

it("preserves distinct agent and owner reporters for siblings on the board and in cards", async () => {
  const upstream = express().use(express.json());
  const endpoint = "/api/ytasks/read";
  const assignee = { id: "codexes:b", name: "Bravo", consoleId: "b" };
  const tasks = [
    { id: 2, parentId: 1, assignee, reporter: { id: "codexes:a", name: "Alfa", consoleId: "a" } },
    { id: 3, parentId: 1, assignee, reporter: { id: "owner", name: "Owner", consoleId: null } }
  ];
  upstream.post(endpoint, (req, res) => {
    res.json(req.body.view === "board" ? { tasks } : { task: tasks.find(t => t.id === req.body.taskId) });
  });
  const proxy = express().use(express.json());
  installYTasksProxy(proxy, config(await listen(upstream)));
  const origin = await listen(proxy);
  const read = async (body: object) => (await fetch(origin + endpoint, {
    method: "POST", headers: { origin, "sec-fetch-site": "same-origin", "content-type": "application/json" },
    body: JSON.stringify(body)
  })).json();
  expect(await read({ view: "board" })).toEqual({ tasks });
  for (const task of tasks) expect(await read({ view: "task", taskId: task.id })).toEqual({ task });
});

it("closes the upstream updates poll when its HTTP client disconnects", async () => {
  const upstream = express().use(express.json());
  const endpoint = "/api/ytasks/read";
  const poll = new Promise<express.Response>(resolve => {
    upstream.post(endpoint, (_req, res) => resolve(res));
  });
  const proxy = express().use(express.json());
  installYTasksProxy(proxy, config(await listen(upstream)));
  const origin = await listen(proxy);
  const client = new AbortController();
  const pending = fetch(origin + endpoint, {
    method: "POST", signal: client.signal,
    headers: { origin, "sec-fetch-site": "same-origin", "content-type": "application/json" },
    body: JSON.stringify({ view: "updates", after: 31, timeoutMs: 55000 })
  });
  const response = await poll;
  expect(response.req.body).toEqual({ view: "updates", after: 31, timeoutMs: 55000 });
  const closed = once(response, "close", { signal: AbortSignal.timeout(3000) });
  client.abort();
  await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  await closed;
  expect(response.writableEnded).toBe(false);
});

it.each(["confirm", "pause-auto-confirm"])("forwards %s unchanged and never retries a stale draft", async verb => {
  const upstream = express().use(express.json());
  const endpoint = "/api/ytasks/" + verb;
  const received: unknown[] = [];
  upstream.post(endpoint, (req, res) => {
    received.push(req.body);
    res.status(409).json({ error: { code: "STALE" } });
  });
  const proxy = express().use(express.json());
  installYTasksProxy(proxy, config(await listen(upstream)));
  const origin = await listen(proxy);
  const payload = { requestId: "draft-test", taskId: 35, expectedRevision: 2 };
  const send = (site: string) => fetch(origin + endpoint, {
    method: "POST", headers: { origin, "sec-fetch-site": site, "content-type": "application/json" },
    body: JSON.stringify(payload)
  });
  expect((await send("cross-site")).status).toBe(403);
  const response = await send("same-origin");
  expect(response.status).toBe(409);
  expect(await response.json()).toEqual({ error: { code: "STALE" } });
  expect(received).toEqual([payload]);
});
