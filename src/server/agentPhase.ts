import fs from "node:fs";
import path from "node:path";
import type { PhaseMcpConfig } from "../shared/agentRuntime.js";

export function requireLocalFile(value: unknown, label: string): string {
  if (typeof value !== "string" || !path.isAbsolute(value) || !fs.statSync(value, { throwIfNoEntry: false })?.isFile()) throw new Error(`${label} must be an existing absolute file`);
  return value;
}

export function readPhaseMcp(file: string): PhaseMcpConfig {
  requireLocalFile(file, "mcpConfigFile");
  if (fs.statSync(file).size > 64 * 1024) throw new Error("Phase MCP configuration exceeds 64 KiB");
  const data = JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
  if (!data || Object.keys(data).length !== 1 || !data.mcpServers || typeof data.mcpServers !== "object" || Array.isArray(data.mcpServers)) throw new Error("Expected {mcpServers:{name:{command,args?}}}");
  const servers = Object.entries(data.mcpServers);
  if (servers.length > 32) throw new Error("At most 32 phase MCP servers are supported");
  const valid = (s: unknown) => typeof s === "string" && s.length <= 8192 && !/[\0\r\n]/.test(s);
  for (const [name, value] of servers) {
    const server = value as PhaseMcpConfig["mcpServers"][string];
    if (!/^[\w-]{1,80}$/.test(name) || !server || Object.keys(server).some(key => key !== "command" && key !== "args")
        || !valid(server.command) || !server.command.trim() || server.args !== undefined && (!Array.isArray(server.args) || server.args.length > 128 || !server.args.every(valid))) throw new Error(`Invalid phase MCP server: ${name}`);
  }
  return data;
}
