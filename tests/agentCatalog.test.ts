import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { AgentCatalog, providerCapabilities } from "../src/server/agentCatalog.js";
import { ycodexHome } from "../src/server/folders/ycodexLaunch.mjs";

let directory: string, catalog: AgentCatalog;
beforeEach(() => { directory = fs.mkdtempSync(path.join(os.tmpdir(), "yconhost-catalog-")); catalog = new AgentCatalog(directory); });
afterEach(() => fs.rmSync(directory, { recursive: true, force: true }));

it("owns principal and category defaults and preserves explicit choices", () => {
  expect(catalog.resolve({ input: "test" }).selection).toEqual({ provider: "codex", account: "default", model: "gpt-6.1-sol", reasoningEffort: "medium" });
  expect(catalog.resolve({ provider: "claude", input: "test" }).selection.model).toBe("sonnet");
  expect(catalog.resolve({ provider: "claude", model: "opus", reasoningEffort: "high", input: "test" }).selection).toMatchObject({ model: "opus", reasoningEffort: "high" });
  const config = catalog.get(); config.defaults.claude.model = "new-default"; config.principal = { provider: "claude", account: "default", model: "principal", reasoningEffort: "low" };
  catalog.save(config);
  expect(new AgentCatalog(directory).resolve({ input: "test" }).selection.model).toBe("principal");
  expect(catalog.resolve({ provider: "claude", input: "test" }).selection.model).toBe("new-default");
});

it("does not claim live input, remote HTTP sessions, tool agents or discovered latest models", () => {
  expect(providerCapabilities("ollama")).toMatchObject({ inputWhileRunning: false, resumeSession: false, toolEvents: false });
  expect(providerCapabilities("jev").structuredInput).toBe(true);
  expect(catalog.list().providers.every(provider => provider.models.every(model => model.source === "configured"))).toBe(true);
  expect(() => catalog.resolve({ provider: "ollama", input: "hi" })).toThrow("model");
});

it("rejects inline secrets, duplicate profiles and command fragments in model IDs", () => {
  const config = catalog.get();
  (config.accounts[0] as any).apiKey = "never-inline";
  expect(() => catalog.save(config)).toThrow("inline secrets");
  expect(() => catalog.resolve({ model: "model & injected", input: "hi" })).toThrow("model");
  const duplicate = catalog.get(); duplicate.accounts.push(duplicate.accounts[0]);
  expect(() => catalog.save(duplicate)).toThrow("duplicate");
});

it("adds the codexes profile and an unconfigured Mimic to old catalogs without rewriting them", () => {
  const config = catalog.get();
  delete (config.defaults as any).mimic;
  config.accounts = config.accounts.filter(account => account.provider !== "mimic" && account.id !== "codexes");
  config.accounts[0].home = path.join(directory, "legacy");
  const file = path.join(directory, "agent-runtime.json"), saved = JSON.stringify(config);
  fs.writeFileSync(file, saved);
  expect(catalog.resolve({ input: "default" }).account.home).toBe(config.accounts[0].home);
  expect(catalog.resolve({ provider: "codex", account: "codexes", input: "folder" }).account).toMatchObject({ executable: "ycodex", home: ycodexHome() });
  expect(catalog.list().providers.find(item => item.id === "mimic")?.accounts[0].configured).toBe(false);
  expect(fs.readFileSync(file, "utf8")).toBe(saved);
});
