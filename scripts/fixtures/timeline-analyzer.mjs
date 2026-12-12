let input = "";
for await (const chunk of process.stdin) input += chunk;
if (input.includes("hidden reasoning") || process.argv.includes("--dangerously-bypass-approvals-and-sandbox") || !process.argv.includes("--ephemeral") || !process.argv.includes('model_reasoning_effort="low"')) {
  throw new Error("Unsafe or unexpected analyzer configuration");
}
const { minimumMs, events } = JSON.parse(input.trimEnd().split("\n").at(-1));
const text = JSON.stringify({ intervals: [{ startMs: minimumMs, endMs: events.at(-1).endMs, title: "Observed work" }] });
console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text } }));
console.log(JSON.stringify({ type: "turn.completed", usage: {} }));
