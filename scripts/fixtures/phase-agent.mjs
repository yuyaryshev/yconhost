import { createInterface } from "node:readline";
import fs from "node:fs";

const lines = createInterface({ input: process.stdin });
const write = packet => process.stdout.write(JSON.stringify(packet) + "\n");
const manifest = JSON.parse(fs.readFileSync(process.env.SYMCODE_STAGE_MANIFEST, "utf8"));
const names = manifest.servers;
for await (const line of lines) {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) continue;
  const reply = result => write({ id, result });
  switch (method) {
    case "initialize": reply({}); break;
    case "config/read": reply({ config: { mcp_servers: { inherited: {} } } }); break;
    case "thread/start":
      if (params.config["mcp_servers.inherited.enabled"] !== false || names.some(name => params.config[`mcp_servers.${name}.args`][0] !== manifest.tag)) throw Error("Wrong phase config");
      reply({ thread: { id: "phase-thread" } }); break;
    case "mcpServerStatus/list": reply({ data: [{ name: "inherited", runtimeStatus: "disabled" }, ...names.map(name => ({ name, runtimeStatus: manifest.badMcp ? "disconnected" : "connected", tools: { replay: {} } }))] }); break;
    case "turn/start": {
      if (manifest.hang) { reply({ turn: { id: "phase-turn" } }); break; }
      const input = params.input[0].text;
      const emit = (method, values) => write({ method, params: { threadId: "phase-thread", turnId: "phase-turn", ...values } });
      reply({ turn: { id: "phase-turn" } });
      emit("item/completed", { item: { type: "mcpToolCall", tool: "replay" } });
      emit("item/completed", { item: { type: "agentMessage", phase: "final_answer", text: manifest.tag + ": " + input } });
      emit("turn/completed", { turn: { id: "phase-turn", status: manifest.fail ? "failed" : "completed", error: manifest.fail ? "replay mismatch" : undefined } });
      if (manifest.exitCode) process.exitCode = manifest.exitCode;
      break;
    }
    default: throw Error("Unexpected " + method);
  }
}
