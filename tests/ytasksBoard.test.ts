import { expect, it } from "vitest";
import { acceptanceControl, acceptActionItems, autoConfirmDelay, BoardOrder, boardStart, byAssignee, canEditTask, draftControls, draftCountdown, duration, editChanges, newerReceipt, nextMode, taskAssignees } from "../src/client/ytasksBoard.js";
import type { TaskRow } from "../src/shared/ytasks.js";

const row = (id: number, project: string, name: string, classLikeId?: string) => ({
  id, project, classLikeId, type: classLikeId ? "lite" : "ordinary",
  assignee: { name, id: classLikeId ? "symcode_lite" : name, consoleId: null },
  status: "review", allowedActions: ["accept"]
} as TaskRow);

it("retains off-page and filtered ranks and appends new IDs until the board reopens", () => {
  const order = new BoardOrder();
  order.remember({ orderIds: [8, 4, 2, 1], tasks: [row(8, "A", "owner"), row(4, "A", "agent")] });
  order.remember({ orderIds: [2, 1, 9], tasks: [row(9, "B", "new")] });
  order.remember({ orderIds: [4, 2, 1, 9], tasks: [row(4, "A", "agent"), row(2, "A", "owner")] });
  expect([...order.ids]).toEqual([8, 4, 2, 1, 9]);
  const visible = [row(4, "A", "agent"), row(2, "A", "owner"), row(1, "A", "owner"), row(9, "B", "new")];
  expect([...byAssignee(visible, order).values()].flat().map(t => t.id)).toEqual([2, 1, 4, 9]);
  const reopened = new BoardOrder();
  expect([...reopened.ids]).toEqual([]);
  reopened.remember({ orderIds: [4, 2, 1, 9], tasks: visible });
  expect([...byAssignee(visible, reopened).keys()]).toEqual(["agent", "owner", "new"]);
});

it("preserves separate Lite module positions after their leading rows disappear", () => {
  const order = new BoardOrder();
  const items = [row(8, "A", "A.M", "M"), row(7, "B", "B.M", "M"), row(6, "A", "A.M", "M")];
  order.remember({ orderIds: [8, 7, 6], tasks: items });
  expect([...byAssignee(items.slice(1), order).values()].flat().map(t => t.id)).toEqual([6, 7]);
});

it("cycles only the three server-side done modes", () => {
  expect(nextMode("hide")).toBe("recent");
  expect(nextMode("recent")).toBe("all");
  expect(nextMode("all")).toBe("hide");
});

it("keeps quick assignments in the ordinary draft flow without inventing an acceptance", () => {
  const task = { ...row(1, "A", "owner"), quick: true, status: "draft", autoConfirmAt: "2026-12-29T10:03:00Z",
    allowedActions: ["confirm", "pauseAutoConfirm", "resetAutoConfirm"] };
  expect(draftControls(task)).toMatchObject({ confirm: true, pause: true, reset: true });
  expect(draftControls({ ...task, autoConfirmAt: null })).toMatchObject({ pause: false, reset: true });
  expect(acceptanceControl({ ...task, status: "running", allowedActions: ["submit"] })).toBeUndefined();
  expect(acceptanceControl({ ...task, status: "done", allowedActions: [] })).toBeUndefined();
});

it("distinguishes pending dispatch from pause and follows a shared deadline without a revision bump", () => {
  const paused = { ...row(1, "A", "agent"), revision: 2, status: "draft", autoConfirmAt: null, allowedActions: ["confirm", "resetAutoConfirm"] };
  const pending = { ...paused, dispatchAt: "2026-12-30T09:30:03Z", allowedActions: ["cancel"] };
  const extended = { ...pending, dispatchAt: "2026-12-30T09:30:05Z" };
  expect(draftControls(paused)?.confirm).toBe(true);
  expect(draftControls(pending)).toBeUndefined();
  expect(draftControls({ ...pending, allowedActions: paused.allowedActions })).toBeUndefined();
  expect(newerReceipt(pending, paused)).toBe(true);
  expect(newerReceipt(paused, pending)).toBe(false);
  expect(newerReceipt(extended, pending)).toBe(true);
  expect(newerReceipt(pending, extended)).toBe(false);
  expect(newerReceipt(extended, { ...paused, id: 2 })).toBe(false);
  for (const status of ["queued", "cancelled"]) {
    expect(newerReceipt(extended, { ...paused, revision: 3, status })).toBe(false);
  }
});

it("only offers authorized draft commands and never pauses an already paused timer", () => {
  const start = "2026-12-27T12:03:00Z";
  const task = { ...row(1, "A", "agent"), status: "draft", autoConfirmAt: start, allowedActions: ["confirm", "pauseAutoConfirm", "resetAutoConfirm"] };
  expect(draftControls(task)).toEqual({ confirm: true, pause: true, reset: true, deadline: Date.parse(start) });
  expect(draftControls({ ...task, autoConfirmAt: null })).toMatchObject({ confirm: true, pause: false, reset: true });
  expect(draftControls({ ...task, allowedActions: ["confirm"] })).toMatchObject({ confirm: true, pause: false, reset: false });
  expect(draftControls({ ...task, allowedActions: ["resetAutoConfirm"], autoConfirmAt: null })).toMatchObject({ reset: true, confirm: false, pause: false });
  expect(draftControls({ ...task, allowedActions: ["message", "cancel"] })).toBeUndefined();
  expect(draftControls({ ...task, type: "lite" })).toBeUndefined();
  expect(draftControls({ ...task, status: "queued" })).toBeUndefined();
  expect(acceptanceControl(task)).toBeUndefined();
});

it("counts down the server deadline over three minutes without negative or extra seconds", () => {
  expect(autoConfirmDelay).toBe(180000);
  expect(draftCountdown(180000, -250)).toBe("3:00");
  expect(draftCountdown(180000, 1000)).toBe("2:59");
  expect(draftCountdown(180000, 90000)).toBe("1:30");
  expect(draftCountdown(180000, 179999)).toBe("0:01");
  expect(draftCountdown(180000, 180001)).toBe("0:00");
});

it("allows editing active and paused drafts only when granted, including a full description reset", () => {
  for (const autoConfirmAt of [null, "2026-12-29T14:03:00Z"]) {
    const task = { ...row(1, "A", "agent"), status: "draft", allowedActions: ["edit"], autoConfirmAt };
    expect(canEditTask(task)).toBe(true);
    expect(canEditTask({ ...task, allowedActions: ["message"] })).toBe(false);
    expect(canEditTask({ ...task, type: "lite" })).toBe(false);
    const original = { ...task, title: "Title", description: "Replace me" };
    expect(editChanges({ original, title: original.title, description: "" }, original)).toEqual({ description: "" });
  }
});

it("only edits authorized ordinary queued tasks and never includes untouched fields on conflict", () => {
  const task = { ...row(1, "A", "agent"), status: "queued", allowedActions: ["edit"] };
  expect(canEditTask(task)).toBe(true);
  expect(canEditTask({ ...task, type: "lite" })).toBe(false);
  expect(canEditTask({ ...task, status: "running" })).toBe(false);
  expect(canEditTask({ ...task, allowedActions: [] })).toBe(false);
  const original = { title: "Title", description: "Original", revision: 1 };
  const edit = { ...original, original };
  expect(editChanges(edit, original)).toBeUndefined();
  const latest = { title: "Concurrent", description: "New description" };
  expect(editChanges({ ...edit, title: "  Edited  " }, latest)).toEqual({ title: "Edited" });
  expect(editChanges({ ...edit, description: "" }, latest)).toEqual({ description: "" });
  const description = " \n" + " ".repeat(16382);
  expect(editChanges({ ...edit, description }, latest)).toEqual({ description });
  expect(editChanges({ ...edit, description: description + " " }, latest)).toBeUndefined();
  expect(editChanges({ ...edit, title: " " }, latest)).toBeUndefined();
  expect(editChanges({ ...edit, title: "x".repeat(251) }, latest)).toBeUndefined();
});

it("only offers the server's exact review actions before acceptance starts", () => {
  const task = { ...row(1, "A", "agent"), allowedActions: ["accept", "runAcceptAction"],
    acceptActions: ["Show", "  Agent: A & B\nnext  "] };
  expect(acceptActionItems(task)).toEqual(["Show", "  Agent: A & B\nnext  "]);
  expect(acceptActionItems({ ...task, acceptAt: null })).toEqual(task.acceptActions);
  expect(acceptActionItems({ ...task, acceptAt: "2026-12-29T12:00:15Z" })).toEqual([]);
  expect(acceptActionItems({ ...task, allowedActions: ["accept"] })).toEqual([]);
  expect(acceptActionItems({ ...task, status: "running" })).toEqual([]);
  expect(acceptActionItems({ ...task, type: "lite" })).toEqual([]);
  expect(acceptActionItems({ ...task, acceptActions: undefined })).toEqual([]);
  expect(acceptActionItems({ ...task, acceptActions: [] })).toEqual([]);
});

it("restores a server-scheduled acceptance from a fresh read and obeys permissions", () => {
  const task = row(1, "A", "agent");
  const acceptAt = "2026-12-27T08:00:15.050Z";
  const pending = { ...task, acceptAt, allowedActions: ["message", "cancelAccept"] };
  expect(acceptanceControl(pending)).toEqual({ action: "cancelAccept", deadline: Date.parse(acceptAt), label: "Принять" });
  expect(acceptanceControl({ ...pending, allowedActions: ["accept"] })).toBeUndefined();
  expect(acceptanceControl({ ...pending, type: "lite" })).toBeUndefined();
  expect(acceptanceControl({ ...pending, status: "done" })).toBeUndefined();
  expect(acceptanceControl({ ...pending, acceptAt: null })).toBeUndefined();
  expect(acceptanceControl({ ...task, acceptAt: null })).toEqual({ action: "accept", deadline: null, label: "Принять" });
});

it.each(["queued", "running", "waiting", "blocked"])("only offers authorized closing and undo for %s", status => {
  const task = { ...row(1, "A", "owner"), status };
  expect(acceptanceControl(task)).toEqual({ action: "accept", deadline: null, label: "Закрыть" });
  expect(acceptanceControl({ ...task, allowedActions: ["message", "cancel"] })).toBeUndefined();
  expect(acceptanceControl({ ...task, type: "lite" })).toBeUndefined();
  const acceptAt = "2026-12-27T08:00:15.050Z";
  const pending = { ...task, acceptAt, allowedActions: ["cancelAccept"] };
  expect(acceptanceControl(pending)).toEqual({ action: "cancelAccept", deadline: Date.parse(acceptAt), label: "Закрыть" });
  expect(acceptanceControl({ ...pending, allowedActions: ["accept"] })).toBeUndefined();
  expect(acceptanceControl({ ...pending, acceptAt: "invalid" })).toBeUndefined();
});

it("groups visible ordinary tasks by agent across projects without empty subgroups", () => {
  const rows = [row(1, "A", "agent"), row(2, "A", "another"), row(3, "B", "agent")];
  expect([...byAssignee(rows).values()].map(group => group.map(t => t.id))).toEqual([[1, 3], [2]]);
  expect([...byAssignee(rows.filter(t => t.id !== 2)).keys()]).toEqual(["agent"]);
  expect(byAssignee([]).size).toBe(0);
});

it("separates same-named Lite modules by project and does not expose ordinary acceptance", () => {
  const rows = [row(1, "A", "A.M", "M"), row(2, "B", "B.M", "M"), row(3, "B", "B.Solution storage", "solution:storage")];
  expect([...byAssignee(rows).values()].map(group => group[0].assignee.name)).toEqual(["A.M", "B.M", "B.Solution storage"]);
  expect(acceptanceControl(rows[0])).toBeUndefined();
  const ordinary = row(4, "A", "agent");
  expect(acceptanceControl(ordinary)?.action).toBe("accept");
  expect(acceptanceControl({ ...ordinary, allowedActions: ["message"] })).toBeUndefined();
  expect(acceptanceControl({ ...ordinary, status: "cancelled" })).toBeUndefined();
});

it("adds the Russian day and month only after local midnight, including across years", () => {
  const start = new Date(2026, 11, 12, 9, 30).toISOString();
  expect(boardStart(start, +new Date(2026, 11, 12, 23, 59))).toBe("09:30");
  expect(boardStart(start, +new Date(2026, 11, 13))).toBe("12 декабря 09:30");
  expect(boardStart(start, +new Date(2027, 11, 12))).toBe("12 декабря 09:30");
  const lastMinute = new Date(2026, 11, 31, 23, 59).toISOString();
  expect(boardStart(lastMinute, +new Date(2027, 0, 1))).toBe("31 декабря 23:59");
});

it("matches task actors by console ID, not name or actor prefix, and skips unavailable targets", () => {
  const targets = [{ id: "b", name: "Same", project: "AGENTS_TEMP" }, { id: "a", name: "Same", project: "codexes" }];
  const choices = taskAssignees([
    { id: "codexes:a", consoleId: "a", name: "Same" },
    { id: "codexes:b", consoleId: "b", name: "Same" },
    { id: "codexes:c", consoleId: "c", name: "Same" },
    { id: "owner", consoleId: null, name: "Юрий" },
    { id: "chatgpt", consoleId: null, name: "ChatGPT" },
    { id: "symcode_lite", consoleId: null, name: "Lite" }
  ], targets);
  expect(choices.map(({ id, target }) => [id, target?.project])).toEqual([
    ["codexes:a", "codexes"], ["codexes:b", "AGENTS_TEMP"], ["owner", undefined], ["chatgpt", undefined]
  ]);
});

it("counts whole minutes from the attempt start, without wrapping after 24 hours", () => {
  const start = "2026-12-27T00:00:00Z";
  const at = (minutes: number) => duration(start, Date.parse(start) + minutes * 60_000);
  expect(at(-1)).toBe("0 м");
  expect(at(0)).toBe("0 м");
  expect(at(1)).toBe("1 м");
  expect(at(5)).toBe("5 м");
  expect(at(59.999)).toBe("59 м");
  expect(at(60)).toBe("1 ч 0 м");
  expect(at(61)).toBe("1 ч 1 м");
  expect(at(409)).toBe("6 ч 49 м");
  expect(at(1560)).toBe("26 ч 0 м");
});
