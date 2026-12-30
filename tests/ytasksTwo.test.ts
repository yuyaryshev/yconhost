import { expect, it, vi } from "vitest";
import { sendOnEnter } from "../src/client/ytasksSend.js";
import { editorCondition, matchesJob, taskNumber, wireCondition } from "../src/client/ytasksTwoModel.js";
import { conditionText, displayState, groupTasks, isEditableDraft, lanes, placeDispatched, stackLayout, visible, type Job, type Question } from "../src/client/ytasksTwoModel.js";

it("sends only on the first Ctrl+Enter and keeps plain Enter for multiline editors", () => {
  const send = vi.fn();
  const event = { key: "Enter", ctrlKey: true, nativeEvent: { isComposing: false },
    preventDefault: vi.fn(), stopPropagation: vi.fn() } as unknown as Parameters<typeof sendOnEnter>[0];
  sendOnEnter(event, undefined);
  for (const patch of [{ ctrlKey: false }, { shiftKey: true }, { altKey: true }, { metaKey: true }, { key: "a" }]) {
    sendOnEnter({ ...event, ...patch }, send);
  }
  sendOnEnter({ ...event, nativeEvent: { ...event.nativeEvent, isComposing: true } }, send);
  expect(event.preventDefault).not.toHaveBeenCalled();
  sendOnEnter(event, send);
  sendOnEnter({ ...event, repeat: true }, send);
  expect(send).toHaveBeenCalledTimes(1);
  expect(event.preventDefault).toHaveBeenCalledTimes(2);
  expect(event.stopPropagation).toHaveBeenCalledTimes(2);
  sendOnEnter({ ...event, ctrlKey: false }, send, true);
  expect(send).toHaveBeenCalledTimes(2);
});

const owner = { id: "owner", name: "Юрий", consoleId: null };
const worker = { id: "codexes:worker", name: "Таня", consoleId: "worker" };
const task = (id: number, patch: Partial<Job> = {}) => ({
  id, project: "X", type: "ordinary", status: "review", reporter: owner, assignee: worker, allowedActions: ["ask"], ...patch
} as Job);
const ask = (id: number): Question => ({ id, text: String(id), author: worker, recipient: owner,
  answer: null, blocking: false, allowedActions: ["answerQuestion"] });

it("packs both stacks independently when no review has an open follow-up", () => {
  const tasks = [{ height: 110 }, { height: 180 }, { height: 85 }];
  const editors = [{ height: 74 }, { height: 400 }];
  const layout = stackLayout(tasks, editors, 10);
  expect([...layout.entries()]).toEqual([[editors[0], { order: 0, margin: 0 }], [editors[1], { order: 1, margin: 0 }]]);
});

it("fits drafts before a link, defers a tall draft, and aligns the next question after multiple follow-ups", () => {
  const review = { height: 100, link: "r" };
  const question = { height: 90, link: "q" };
  const short = { height: 70 }, tall = { height: 300 };
  const continuations = { height: 220, link: "r" }, answer = { height: 80, link: "q" };
  const layout = stackLayout([{ height: 120 }, review, question], [short, tall, continuations, answer], 10);
  expect(layout.get(short)).toEqual({ order: 0, margin: 0 });
  expect(layout.get(continuations)).toEqual({ order: 1, margin: 50 });
  expect(layout.get(question)?.margin).toBe(120);
  expect(layout.get(answer)).toEqual({ order: 2, margin: 0 });
  expect(layout.get(tall)).toEqual({ order: 3, margin: 0 });
});

it("moves confirmed drafts across at the nearest left row without moving existing tasks relative to one another", () => {
  const left = [{ id: 1, top: 20, height: 90 }, { id: 2, top: 120, height: 160 }];
  const ids = [1, 9, 2, 3, 4, 5];
  const card = (id: number, top: number) => ({ id, top, height: 95 });
  expect(placeDispatched(ids, left, [card(3, 110)])).toEqual([1, 9, 3, 2, 4, 5]);
  expect(placeDispatched(ids, left, [card(5, 215), card(3, 110)])).toEqual([1, 9, 3, 5, 2, 4]);
  expect(placeDispatched(ids, left, [card(3, 465), card(4, 18), card(5, 350)]))
    .toEqual([4, 1, 9, 2, 5, 3]);
  expect(placeDispatched(ids, [], [card(5, 0)])).toEqual(ids);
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
  expect(conditionText({ kind: "submitted", taskId: 5 }, [])).toContain("ID 5");
  expect(conditionText({ kind: "free", consoleId: worker.consoleId }, [worker])).toContain(worker.name);
});

it("uses current numbers for exact lookup but canonical IDs for links and conditions", () => {
  const archived = task(1, { shortId: null, title: "№1" });
  const current = task(101, { shortId: 1, generation: 2 });
  expect(taskNumber(1, null)).toBe("ID 1");
  expect(taskNumber(101, 1)).toBe("№1");
  for (const q of ["#1", "№1"]) {
    expect([archived, current, task(102, { shortId: 10 })].filter(t => matchesJob(t, q))).toEqual([current]);
  }
  expect(matchesJob(archived, "id 1")).toBe(true);
  const condition = editorCondition(task(104, { startCondition: { kind: "submitted", taskId: 101 }, startConditionShortId: 1 }));
  expect(conditionText(condition!, [])).toBe("После сдачи №1");
  expect(wireCondition(condition)).toEqual({ kind: "submitted", taskId: 101 });
});

it("moves the confirmed draft left as queued, not sending, during the dispatch countdown", () => {
  const draft = task(42, { status: "draft", autoConfirmAt: "2030-01-01T00:00:00Z" });
  const batch = { ...draft, dispatchAt: "2030-01-01T00:00:03Z" };
  expect(isEditableDraft(draft)).toBe(true);
  expect(isEditableDraft(batch)).toBe(false);
  expect(displayState(batch)).toBe("queued");
  expect(displayState({ ...batch, startCondition: { kind: "free", consoleId: "other" } })).toBe("condition");
});

it("uses the server delivery phase, preserves actual waits, and clears the failure after a late receipt", () => {
  const sent = task(9, { status: "queued", deliveryPhase: "sending", origin: "agent" });
  const failure = { code: "read_timeout", at: "2026-12-30T12:00:00Z" };
  expect(displayState({ ...sent, deliveryFailure: failure })).toBe("sending");
  expect(visible(sent, "issues")).toBe(false);
  expect(displayState({ ...sent, deliveryPhase: "queued", deliveryReason: "Исполнитель занят" })).toBe("queued");
  expect(displayState({ ...sent, status: "waiting", questions: [{ ...ask(1), blocking: true }] })).toBe("waiting");
  expect(displayState({ ...sent, blockedBy: { reason: "AnotherTask", dependsOn: 111 } })).toBe("condition");
  const failed = { ...sent, deliveryPhase: "failed" as const, deliveryFailure: failure };
  expect(displayState(failed)).toBe("failure");
  expect(visible(failed, "issues")).toBe(true);
  expect(displayState({ ...failed, deliveryPhase: null, deliveryFailure: null, status: "running" })).toBe("running");
});
