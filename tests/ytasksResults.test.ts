import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { type AddressInfo } from "node:net";
import express from "express";
import { expect, it, vi, onTestFinished } from "vitest";
import { installYTasksProxy } from "../src/server/ytasksProxy.js";
import { checkPath, launchResult, resultAction, validateResult } from "../src/server/ytasksResults.js";
import type { ResultAction } from "../src/shared/ytasksResultActions.js";

const command: ResultAction = { kind: "command", label: "Node", command: "C:/Tools/node.exe", args: ["--version"], persistent: true };
const task = { id: 13, type: "ordinary", revision: 4, status: "review", resultActions: [command] };
const source = { taskId: 13, expectedRevision: 4, index: 0 };

it.each(["review", "done"])("opens only the stored target of a %s card without mutating it", async status => {
  const post = vi.fn(async () => Response.json({ task: { ...task, status } }));
  const launch = vi.fn(async () => {});
  await resultAction(source, post, launch);
  expect(post.mock.calls).toEqual([["/api/ytasks/read", { view: "task", taskId: 13 }]]);
  expect(launch.mock.calls).toEqual([[command]]);
});

it("refuses arbitrary client fields, wrong status, stale ID, revision and index", async () => {
  const launch = vi.fn();
  const post = vi.fn(async () => Response.json({ task }));
  for (const body of [{ ...source, path: "D:/x" }, { ...source, args: [] }, { ...source, index: -1 },
    { ...source, command }, { consoleId: "a", id: "b", removeId: "c" }, { consoleId: "a", url: "https://example.org" }]) {
    await expect(resultAction(body, post, launch)).rejects.toMatchObject({ status: 400 });
  }
  expect(post).not.toHaveBeenCalled();
  for (const patch of [{ taskId: 14 }, { index: 1 }, { expectedRevision: 3 }]) {
    await expect(resultAction({ ...source, ...patch }, post, launch)).rejects.toMatchObject({ status: 409 });
  }
  await expect(resultAction(source, async () => Response.json({ task: { ...task, status: "running" } }), launch)).rejects.toMatchObject({ status: 409 });
  expect(launch).not.toHaveBeenCalled();
});

it("resolves persistent entries by console and id again, and deletes independently", async () => {
  const saved = { ...command, id: "entry" };
  const post = vi.fn(async (_: string, body: any) => Response.json({ items: body.consoleId === "a" && !body.removeId ? [saved] : [] }));
  const launch = vi.fn();
  expect(await resultAction({ consoleId: "a" }, post, launch)).toEqual({ items: [saved] });
  expect(launch).not.toHaveBeenCalled();
  await resultAction({ consoleId: "a", id: "entry" }, post, launch);
  await expect(resultAction({ consoleId: "b", id: "entry" }, post, launch)).rejects.toMatchObject({ status: 409 });
  await expect(resultAction({ consoleId: "a", id: "stale" }, post, launch)).rejects.toMatchObject({ status: 409 });
  await expect(resultAction({ consoleId: "a", id: "entry" }, async () => Response.json({ items: [{ ...saved, persistent: false }] }), launch)).rejects.toMatchObject({ status: 409 });
  expect(await resultAction({ consoleId: "a", removeId: "entry" }, post, launch)).toEqual({ items: [] });
  expect(post).toHaveBeenLastCalledWith("/internal/yconsole/result-actions", { consoleId: "a", removeId: "entry" });
  expect(launch).toHaveBeenCalledTimes(1);
});

it("rejects unsafe targets from the upstream source", async () => {
  const launch = vi.fn();
  for (const item of [
    ...["//server/doc.md", "D:/folder/../x", "D:/file:stream", "D:/aux.md", "relative.md"].map(path => ({ kind: "file", path })),
    ...["javascript:void(0)", "https://info@example.org", "https://x/\\evil", "file:///D:/x"].map(url => ({ kind: "url", url })),
    ...[{ command: "node.exe" }, { command: "D:/run.cmd" }, { cwd: "relative" }, { args: ["x\n"] },
      { args: [1] }, { args: new Array(65).fill("") }].map(v => ({ ...command, ...v }))
  ]) {
    const post = async () => Response.json({ task: { ...task, resultActions: [{ label: "test", ...item }] } });
    await expect(resultAction(source, post, launch)).rejects.toMatchObject({ status: 400 });
  }
  expect(launch).not.toHaveBeenCalled();
  expect(() => validateResult({ kind: "url", url: "https://example.org/page?q=1&other=2", label: "Site" })).not.toThrow();
});

function temp() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "yc-results-"));
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

it.runIf(process.platform === "win32")("permits a directory and a document but not an executable via the file verb", async () => {
  const dir = temp();
  const doc = path.join(dir, "report & review.md");
  fs.writeFileSync(doc, "Report");
  await checkPath(dir, "file");
  await checkPath(doc, "file");
  await expect(checkPath(process.execPath, "file")).rejects.toMatchObject({ status: 400 });
  await expect(checkPath(doc, "cwd")).rejects.toMatchObject({ status: 400 });
});

it.runIf(process.platform === "win32")("passes literal argv to a real standalone node process with the chosen cwd", async () => {
  const dir = temp();
  const args = ["one & two", "x%TEMP%", "a \"quoted\" arg", ""];
  await launchResult({ kind: "command", label: "Test", command: process.execPath, cwd: dir,
    args: ["-e", "require('fs').writeFileSync('out.json',JSON.stringify(process.argv.slice(1)))", ...args] });
  const file = path.join(dir, "out.json");
  await vi.waitFor(() => expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual(args), { timeout: 5000 });
});

it("requires the local browser origin, uses the owner credential only upstream and returns no token", async () => {
  const app = express().use(express.json());
  const dir = temp();
  const tokenFile = path.join(dir, "owner.token");
  fs.writeFileSync(tokenFile, "fixture-secret\n");
  const launch = vi.fn();
  const listen = async (router: express.Express) => {
    const server = router.listen(0, "127.0.0.1");
    onTestFinished(() => { server.close(); server.closeAllConnections(); });
    await once(server, "listening");
    return "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  };
  const api = express().use(express.json());
  api.post("/api/ytasks/read", (req, res) => {
    if (req.get("authorization") !== "Bearer fixture-secret") { res.sendStatus(401); return; }
    res.json({ task });
  });
  installYTasksProxy(app, { url: await listen(api), tokenFile, launchResult: launch });
  const origin = await listen(app);
  const send = (site: string, from = origin) => fetch(origin + "/api/ytasks/result-actions", {
    method: "POST", headers: { origin: from, "sec-fetch-site": site, "content-type": "application/json" }, body: JSON.stringify(source)
  });
  expect((await send("cross-site")).status).toBe(403);
  expect((await send("same-origin", "http://other")).status).toBe(403);
  expect(launch).not.toHaveBeenCalled();
  expect(await (await send("same-origin")).json()).toEqual({ ok: true });
  expect(launch).toHaveBeenCalledTimes(1);
});
