import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { replaceJsonFile } from "./jsonStore.js";

export function writeAgentJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${crypto.randomUUID()}.tmp`;
  let fd: number | undefined;
  try {
    fd = fs.openSync(temporary, "wx", 0o600);
    fs.writeFileSync(fd, JSON.stringify(value, null, 2) + "\n");
    fs.fsyncSync(fd); fs.closeSync(fd); fd = undefined;
    replaceJsonFile(temporary, file);
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
    fs.rmSync(temporary, { force: true });
  }
}

export function readAgentJson<T>(file: string, fallback: T): T {
  if (!fs.existsSync(file)) return fallback;
  return JSON.parse(fs.readFileSync(file, "utf8")) as T;
}

export function runtimeId(value: unknown, label = "id"): string {
  if (typeof value !== "string" || !/^[\w.-]{1,160}$/.test(value)) throw new Error(`Invalid ${label}`);
  return value;
}
