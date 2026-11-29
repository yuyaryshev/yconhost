import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { pinnedActions, pinnedActionRevision } from "../src/shared/pinnedActions.js";
import { pinnedDisplayParts } from "../src/client/pinnedText.js";
import { pinnedLaunchArguments, launchPinnedAction } from "../src/server/pinnedActions.js";
import { migrateMeldActions, parseSections } from "../src/server/folders/codexes.mjs";

it("parses multiple actions, quotes and balanced parentheses without exposing their commands as text", () => {
  const text = 'Notes [meld](exec: "C:\\Program Files (x86)\\Meld\\meld.exe" "{{project_dir}}\\a" "D:\\b") and [other](exec: tool (a))';
  const actions = pinnedActions(text);
  expect(actions).toHaveLength(2);
  expect(actions[0].command).toBe('"C:\\Program Files (x86)\\Meld\\meld.exe" "{{project_dir}}\\a" "D:\\b"');
  expect(actions[1].command).toBe("tool (a)");
  const parts = pinnedDisplayParts(text, { project_dir: "D:\\Project with spaces" });
  expect(parts.map((part) => part.text).join("")).toBe("Notes meld and other");
  expect(parts.filter((part) => part.kind === "exec")).toHaveLength(2);
});

it("keeps malformed actions literal and never creates actions through substitutions", () => {
  for (const text of ['[x](exec: )', '[x](exec: "missing quote)', '[x](exec: one\ntwo)', '[x](https://example.com)']) expect(pinnedActions(text)).toEqual([]);
  expect(pinnedDisplayParts("{{value}}", { value: "[x](exec: tool)" }).some((part) => part.kind === "exec")).toBe(false);
});

it("revisions cover text, variable values and cwd, regardless of key insertion order", async () => {
  const revision = await pinnedActionRevision("text", { a: "1", b: "2" }, "cwd");
  expect(revision).toMatch(/^[a-f0-9]{64}$/);
  expect(await pinnedActionRevision("text", { b: "2", a: "1" }, "cwd")).toBe(revision);
  expect(await pinnedActionRevision("text", { a: "new", b: "2" }, "cwd")).not.toBe(revision);
  expect(await pinnedActionRevision("changed", { a: "1", b: "2" }, "cwd")).not.toBe(revision);
  expect(await pinnedActionRevision("text", { a: "1", b: "2" }, "different")).not.toBe(revision);
});

it("preserves Windows paths and treats substituted quotes and shell operators as literal arguments", () => {
  const command = 'meld "{{project_dir}}\\approved" "D:\\Other (x86)\\proposed"';
  const variables = { project_dir: 'D:\\Space & "quoted"' };
  expect(pinnedLaunchArguments({ command, variables, cwd: "." })).toEqual(["meld", variables.project_dir + "\\approved", "D:\\Other (x86)\\proposed"]);
  expect(() => pinnedLaunchArguments({ command, variables: {}, cwd: "." })).toThrow("variables");
});

it("starts an independent executable without a shell and reports missing programs", async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pinned action & (spaces)-"));
  const output = path.join(cwd, "result.json");
  const payload = path.join(cwd, "literal & argument.txt");
  const script = path.join(cwd, "probe.cjs");
  fs.writeFileSync(script, "require('fs').writeFileSync(process.argv[2], JSON.stringify({cwd:process.cwd(), argument:process.argv[3]}))");
  try {
    const result = await launchPinnedAction({ command: '"{{node}}" "{{script}}" "{{output}}" "{{payload}}"', variables: { node: process.execPath, script, output, payload }, cwd });
    expect(result.pid).toBeGreaterThan(0);
    await expect.poll(() => fs.existsSync(output), { timeout: 5000 }).toBe(true);
    expect(JSON.parse(fs.readFileSync(output, "utf8"))).toEqual({ cwd, argument: payload });
    await expect(launchPinnedAction({ command: "yconhost-nonexistent-program-928389", variables: {}, cwd })).rejects.toThrow(/ENOENT/);
  } finally { fs.rmSync(cwd, { recursive: true, force: true }); }
});

it("migrates standalone Meld lines and pinned commands, preserving launches and fence/newline structure", () => {
  const before = '# One\r\nColor: #320000\r\n```cmd\r\ncd /d "D:\\work"\r\nycodex resume guid\r\nmeld D:\\one.md D:\\two.md\r\n```\r\n\r\n```pinned_text\r\nNotes\r\n```\r\n# Two\r\n```cmd\r\nycodex resume guid2\r\n```\r\n~~~pinned_text\r\nmeld "{{project_dir}}\\a (old)" "{{project_dir}}\\b"\r\n~~~\r\n';
  const after = migrateMeldActions(before);
  const launches = (value: string) => parseSections(value).map((item) => [item.name, item.command, item.cwd, item.session_id, item.background, item.description]);
  expect(launches(after)).toEqual(launches(before));
  expect(after).toContain('[meld](exec: meld "D:\\one.md" "D:\\two.md")');
  expect(after).toContain('[meld](exec: meld "{{project_dir}}\\a (old)" "{{project_dir}}\\b")');
  expect(parseSections(after)[0].pinned_text).toBe('Notes\n[meld](exec: meld "D:\\one.md" "D:\\two.md")');
  expect(after.replaceAll("\r\n", "")).not.toContain("\n");
  expect(migrateMeldActions(after)).toBe(after);
});
