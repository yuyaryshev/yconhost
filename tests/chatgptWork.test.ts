import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { afterEach, expect, it, vi } from "vitest";
import { chatAddress, destinationError } from "../src/shared/chatgpt.js";
import { BrowserRefusal, ChatBrowser, matchesConversation } from "../src/server/chatgptBrowser.js";
import { ChatWork } from "../src/server/chatgptWork.js";
import { installYTasksProxy } from "../src/server/ytasksProxy.js";

const projectUrl = "https://chatgpt.com/g/g-p-example/project";
const chatUrl = "https://chatgpt.com/c/123";
const scoped = "https://chatgpt.com/g/g-p-example/c/123";
let dir: string;
afterEach(() => {
  vi.restoreAllMocks();
  if (dir) fs.rmSync(dir, { force: true, recursive: true });
});

function fixture() {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "yc-gpt-"));
  const config = { tokenFile: path.join(dir, "test.token"), url: "http://127.0.0.1:4349" };
  fs.writeFileSync(config.tokenFile, "fixture-only");
  const job = { taskId: 7, deliveryId: randomUUID(), state: "queued", chatgpt: { mode: "existing", chatUrl }, text: "Private test input" };
  const items = [job];
  const responses: any[] = [];
  const driver = {
    prepare: vi.fn(async () => ({ tab: "target", url: chatUrl, previous: "old" })),
    send: vi.fn(async () => {}),
    inspect: vi.fn(async () => ({ url: chatUrl, messageId: "new", answer: "Private test response" }))
  };
  let now = Date.now();
  const worker = () => new ChatWork(dir, config, driver, () => now);
  const transport = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, options) => {
    expect(String(url)).toBe(config.url + "/internal/yconsole/chatgpt/work");
    if (options?.method === "GET") return Response.json({ items });
    responses.push(JSON.parse(String(options?.body)));
    return Response.json({ ok: true });
  });
  return { config, job, items, driver, worker, responses, transport, advance(ms: number) { now += ms; } };
}

it("only accepts canonical ChatGPT URLs and checks the actual project, even for simple links", () => {
  expect(chatAddress(scoped)).toEqual({ id: "123", projectUrl });
  expect(destinationError({ mode: "new", projectUrl })).toBeUndefined();
  expect(destinationError({ mode: "new", chatUrl })).toBeTruthy();
  expect(destinationError({ mode: "existing", chatUrl: scoped, projectUrl: projectUrl.replace("example", "other") })).toBeTruthy();
  for (const url of [chatUrl + "/", chatUrl + "#", chatUrl + "?a", chatUrl.replace(".com", ".com:443"),
    chatUrl.replace("chatgpt", "a@chatgpt"), chatUrl.replace(".com", ".com.invalid"), scoped.replace("g-p-", "g-")]) {
    expect(destinationError({ mode: "existing", chatUrl: url })).toBeTruthy();
  }
  const target = { mode: "existing" as const, chatUrl, projectUrl };
  expect(matchesConversation(target, chatUrl)).toBe(false);
  expect(matchesConversation(target, scoped)).toBe(true);
  expect(matchesConversation(target, scoped.replace("123", "456"))).toBe(false);
  expect(matchesConversation({ mode: "new" }, scoped)).toBe(false);
});

it("requires the server token before discovery and never discovers on idle polls", async () => {
  const f = fixture();
  const browser = new ChatBrowser(9433);
  const targets = vi.spyOn(browser, "targets").mockResolvedValue({ chats: [], projects: [] });
  const app = express();
  installYTasksProxy(app, { ...f.config, browser });
  const endpoint = "/api/ytasks/chatgpt/targets";
  f.items.length = 0;
  await f.worker().poll();
  await request(app).get(endpoint).expect(401);
  await request(app).get(endpoint).set("Authorization", "Bearer wrong").expect(401);
  expect(targets).not.toHaveBeenCalled();
  expect(f.driver.prepare).not.toHaveBeenCalled();
  await request(app).get(endpoint).set("Authorization", "Bearer fixture-only").expect(200, { chats: [], projects: [] });
  expect(targets).toHaveBeenCalledOnce();
});

it("persists the send before CDP, resumes observation after restart and does not journal either text", async () => {
  const f = fixture();
  f.driver.send.mockRejectedValueOnce(Error("lost connection after click"));
  await f.worker().poll();
  expect(f.responses[0]).toEqual({ taskId: f.job.taskId, deliveryId: f.job.deliveryId, state: "sending" });
  expect(f.responses[1]).toMatchObject({ state: "accepted", conversationUrl: chatUrl });
  f.job.state = "accepted";
  await f.worker().poll();
  expect(f.responses[2]).toMatchObject({ state: "done", text: "Private test response", conversationUrl: chatUrl });
  await f.worker().poll();
  expect(f.driver.send).toHaveBeenCalledOnce();
  expect(f.responses).toHaveLength(3);
  expect(fs.readFileSync(path.join(dir, "ytasks-chatgpt.json"), "utf8")).not.toContain("Private");
  f.job.deliveryId = randomUUID();
  f.job.state = "queued";
  await f.worker().poll();
  expect(f.driver.send).toHaveBeenCalledTimes(2);
});

it.each([[409, false], [202, true], [200, false]])("requires a current sending permit (HTTP %i, ok %s)", async (status, ok) => {
  const f = fixture();
  const jobs = () => Promise.resolve(Response.json({ items: f.items }));
  f.transport.mockImplementationOnce(jobs).mockImplementationOnce(jobs).mockImplementationOnce(async (_, options) => {
    expect(JSON.parse(String(options?.body))).toEqual({ deliveryId: f.job.deliveryId, taskId: 7, state: "sending" });
    return Response.json({ ok }, { status });
  });
  await f.worker().poll();
  expect(f.driver.send).not.toHaveBeenCalled();
  expect(f.driver.inspect).not.toHaveBeenCalled();
  f.job.deliveryId = randomUUID();
  f.job.text = "Edited text";
  await f.worker().poll();
  expect(f.driver.send).toHaveBeenCalledOnce();
  expect(f.driver.send.mock.calls[0]).toContain("Edited text");
});

it("retries a lost permit response on restart, never the browser input", async () => {
  const f = fixture();
  const jobs = () => Promise.resolve(Response.json({ items: f.items }));
  f.transport.mockImplementationOnce(jobs).mockImplementationOnce(jobs).mockRejectedValueOnce(Error("lost permit"));
  await f.worker().poll();
  expect(f.driver.send).not.toHaveBeenCalled();
  await f.worker().poll();
  await f.worker().poll();
  expect(f.driver.prepare).toHaveBeenCalledOnce();
  expect(f.driver.send).toHaveBeenCalledOnce();
  expect(f.responses.filter(r => r.state === "sending")).toHaveLength(1);
});

it("honors cancellation after navigation and refuses a foreign draft before click", async () => {
  const f = fixture();
  f.driver.prepare.mockImplementationOnce(async () => {
    f.items.length = 0;
    return { tab: "target", url: chatUrl, previous: "old" };
  });
  await f.worker().poll();
  expect(f.driver.send).not.toHaveBeenCalled();
  expect(f.responses).toEqual([]);
  f.items.push(f.job);
  f.driver.prepare.mockRejectedValueOnce(new BrowserRefusal("draft"));
  await f.worker().poll();
  expect(f.responses[0]).toMatchObject({ state: "failed" });
  expect(f.driver.send).not.toHaveBeenCalled();
});

it("does not repeat an uncertain send or send when accepted without local state", async () => {
  const f = fixture();
  f.driver.inspect.mockRejectedValue(Error("CDP offline"));
  await f.worker().poll();
  f.advance(61_000);
  await f.worker().poll();
  expect(f.responses[1]).toMatchObject({ state: "unconfirmed" });
  f.job.deliveryId = randomUUID();
  f.job.state = "accepted";
  await f.worker().poll();
  expect(f.responses[2]).toMatchObject({ state: "unconfirmed" });
  expect(f.driver.send).toHaveBeenCalledOnce();
});

it("never takes a result from a different chat, or after the 30 minute timeout", async () => {
  const f = fixture();
  f.driver.inspect.mockResolvedValueOnce({ url: chatUrl + "4", messageId: "foreign", answer: "secret" });
  await f.worker().poll();
  expect(f.responses[1].state).toBe("unconfirmed");
  expect(f.responses[1].text).toBeUndefined();
  f.job.deliveryId = randomUUID();
  await f.worker().poll();
  f.job.state = "accepted";
  f.advance(1800001);
  await f.worker().poll();
  expect(f.responses.at(-1).state).toBe("unconfirmed");
});
