import { expect, it } from "vitest";
import { conditionText, displayState, groupTasks, lanes, placeDrafts, visible, type Job, type Question } from "../src/client/ytasksTwoModel.js";

const owner = { id: "owner", name: "Юрий", consoleId: null };
const worker = { id: "codexes:worker", name: "Таня", consoleId: "worker" };
const task = (id: number, patch: Partial<Job> = {}) => ({
  id, project: "X", type: "ordinary", status: "review", reporter: owner, assignee: worker, allowedActions: ["ask"], ...patch
} as Job);
const ask = (id: number): Question => ({ id, text: String(id), author: worker, recipient: owner,
  answer: null, blocking: false, allowedActions: ["answerQuestion"] });

it("reserves only linked rows and preserves independent manually chosen positions", () => {
  const rows = [task(2), task(1)];
  const drafts = [{ key: "fix", slot: 0 }, { key: "second", slot: 1 }];
  const paired = placeDrafts(lanes(rows, new Set([2])), drafts);
  expect([...paired.positions]).toEqual([["fix", 1], ["second", 2]]);
  expect(paired.blanks).toEqual([3]);
  expect([...placeDrafts(lanes(rows.slice(1), new Set()), drafts).positions]).toEqual([["fix", 0], ["second", 1]]);
  expect(placeDrafts([], []).blanks).toEqual([0, 1, 2]);
  expect(placeDrafts([], [{ slot: 2, key: "last" }]).blanks).toEqual([0, 1, 3]);
});

it("keeps each answer addressed, even when questions cross and one is answered", () => {
  const first = ask(20);
  const second = { ...ask(21), blocking: true };
  const row = task(1, { questions: [first, second] });
  expect(lanes([row], new Set([1])).map(lane => lane.question?.id ?? lane.ask)).toEqual([20, 21, true]);
  expect(displayState(row)).toBe("waiting");
  first.answer = { text: "Ответ", author: owner, createdAt: "" };
  expect(lanes([row], new Set()).map(lane => lane.question?.id)).toEqual([21]);
  expect(placeDrafts(lanes([row], new Set()), [{ slot: 0, key: "free" }]).positions.get("free")).toBe(1);
});

it("filters only delegated work and never infers the reporter from a parent or the assignee", () => {
  const mine = task(1);
  const delegated = task(2, { reporter: worker, origin: "agent", status: "running" });
  const failure = task(3, { reporter: worker, isFailure: true });
  const draft = task(4, { status: "draft", origin: "voice" });
  const tasks = [delegated, failure, draft, mine];
  expect(groupTasks(tasks, "issues").get("X")).toEqual({ own: [mine], drafts: [draft], agents: [failure] });
  expect(groupTasks(tasks, "all").get("X")?.agents).toEqual([delegated, failure]);
  expect(groupTasks(tasks, "none").get("X")).toEqual({ own: [mine], drafts: [draft], agents: [] });
  expect(visible(task(5, { reporter: worker, type: "lite" }), "none")).toBe(true);
});

it("distinguishes waiting for an agent or a condition, a technical handoff, and a delivery failure", () => {
  const queued = task(1, { status: "queued", deliveryPhase: "queued" });
  expect(displayState(queued)).toBe("queued");
  expect(displayState({ ...queued, startPending: true })).toBe("condition");
  expect(displayState({ ...queued, deliveryPhase: "sending" })).toBe("sending");
  expect(displayState({ ...queued, deliveryPhase: "failed" })).toBe("failure");
  expect(displayState(task(2))).toBe("review");
  expect(displayState(task(2, { status: "done" }))).toBe("done");
  expect(conditionText({ kind: "submitted", taskId: 5 }, [])).toContain("№5");
  expect(conditionText({ kind: "free", consoleId: worker.consoleId }, [worker])).toContain(worker.name);
});
