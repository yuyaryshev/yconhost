import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { migrateMeldActions, parseSections } from "../src/server/folders/codexes.mjs";

const arguments_ = process.argv.slice(2);
const source = arguments_.find((argument) => !argument.startsWith("--"));
if (!source) throw new Error("Usage: node scripts/migrate-meld-actions.mjs <contexts.md> [--write]");
const file = path.resolve(source);
const bytes = fs.readFileSync(file);
const before = bytes.toString("utf8");
const after = migrateMeldActions(before);
const launches = (text) => parseSections(text).map((item) => [item.name, item.command, item.cwd, item.session_id, item.background, item.description, item.deleted]);
if (JSON.stringify(launches(before)) !== JSON.stringify(launches(after))) throw new Error("Migration changes launch definitions; aborting");
if (migrateMeldActions(after) !== after) throw new Error("Migration is not idempotent; aborting");
const originalSections = parseSections(before);
const changedSections = parseSections(after).filter((item, index) => item.raw !== originalSections[index].raw).map((item) => item.name);
let backup;
if (arguments_.includes("--write") && after !== before) {
  const directory = path.resolve("data/source-backups", `meld-actions-${Date.now()}`);
  fs.mkdirSync(directory, { recursive: true });
  backup = path.join(directory, path.basename(file));
  fs.copyFileSync(file, backup);
  const lock = `${file}.yconhost-lock`;
  const fd = fs.openSync(lock, "wx");
  const temporary = `${file}.${crypto.randomUUID()}.tmp`;
  try {
    if (!fs.readFileSync(file).equals(bytes)) throw new Error("Markdown changed during migration; retry");
    const out = fs.openSync(temporary, "wx");
    try { fs.writeFileSync(out, after, "utf8"); fs.fsyncSync(out); } finally { fs.closeSync(out); }
    fs.renameSync(temporary, file);
  } finally {
    fs.closeSync(fd);
    fs.rmSync(lock, { force: true });
    fs.rmSync(temporary, { force: true });
  }
}
console.log(JSON.stringify({ file, changedSections, written: arguments_.includes("--write") && after !== before, launchDefinitionsUnchanged: true, backup }, null, 2));
