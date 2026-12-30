import { expect, it } from "vitest";
import { conditionText, displayState, groupTasks, lanes, composerRows, visible, type Job, type Question } from "../src/client/ytasksTwoModel.js";

const owner = { id: "owner", name: "Юрий", consoleId: null };
const worker = { id: "codexes:worker", name: "Таня", consoleId: "worker" };
const task = (id: number, patch: Partial<Job> = {}) => ({
  id, project: "X", type: "ordinary", status: "review", reporter: owner, assignee: worker, allowedActions: ["ask"], ...patch
} as Job);
const ask = (id: number): Question => ({ id, text: String(id), author: worker, recipient: owner,
  answer: null, blocking: false, allowedActions: ["answerQuestion"] });

it("offers exactly one primary editor plus one per review, never per running or queued row", () => {
  const layout = (jobs: Job[]) => composerRows(lanes(jobs, new Set()));
  expect(layout([])).toEqual({ primary: 0, reviews: new Map() });
  const running = task(1, { status: "running" });
  const queued = task(2, { status: "queued" });
  expect(layout([running, queued])).toEqual({ primary: 0, reviews: new Map() });
  expect(layout([task(9), running, task(3), queued])).toEqual({ primary: 1, reviews: new Map([[9, 0], [3, 2]]) });
  expect(layout([task(9)])).toEqual({ primary: 1, reviews: new Map([[9, 0]]) });
});

it("uses the same assignee groups as the classic board, including separate Lite modules", () => {
  const current = task(128, { status: "running", project: "YTasks 2" });
  const previous = task(125, { project: "YTasks" });
  const other = task(127, { project: "YTasks 2", assignee: owner, origin: "agent" });
  const lite = [task(10, { type: "lite", classLikeId: "first" }), task(11, { type: "lite", classLikeId: "second" })];
  const { ordinary, lite: modules } = groupTasks([current, previous, other, ...lite], "all");
  expect([...ordinary.values()]).toEqual([[current, previous], [other]]);
  expect([...modules.values()]).toEqual([[lite[0]], [lite[1]]]);
});

it("keeps each answer addressed, even when questions cross and one is answered", () => {
  const first = ask(20);
  const second = { ...ask(21), blocking: true };
  const row = task(1, { questions: [first, second] });
  expect(lanes([row], new Set([1])).map(lane => lane.question?.id ?? lane.ask)).toEqual([20, 21, true]);
  expect(displayState(row)).toBe("waiting");
  first.answer = { text: "Ответ", author: owner, createdAt: "" };
  expect(lanes([row], new Set()).map(lane => lane.question?.id)).toEqual([21]);
  expect(composerRows(lanes([row], new Set()))).toEqual({ primary: 1, reviews: new Map() });
});

it("filters only delegated work and never infers the reporter from a parent or the assignee", () => {
  const mine = task(1);
  const delegated = task(2, { reporter: worker, origin: "agent", status: "running" });
  const failure = task(3, { reporter: worker, isFailure: true });
  const draft = task(4, { status: "draft", origin: "voice" });
  const tasks = [delegated, failure, draft, mine];
  expect(groupTasks(tasks, "issues").ordinary.get(worker.id)).toEqual([failure, draft, mine]);
  expect(groupTasks(tasks, "all").ordinary.get(worker.id)).toEqual(tasks);
  expect(groupTasks(tasks, "none").ordinary.get(worker.id)).toEqual([draft, mine]);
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
