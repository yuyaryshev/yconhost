import { expect, it, vi } from "vitest";
import { boardStart, byAssignee, canAccept, draftControls, duration, nextMode, scheduleAcceptance } from "../src/client/ytasksBoard.js";
import type { TaskRow } from "../src/shared/ytasks.js";

const row = (id: number, project: string, name: string, classLikeId?: string) => ({
  id, project, classLikeId, type: classLikeId ? "lite" : "ordinary",
  assignee: { name, id: classLikeId ? "symcode_lite" : name, consoleId: null },
  status: "review", allowedActions: ["accept"]
} as TaskRow);

it("cycles only the three server-side done modes", () => {
  expect(nextMode("hide")).toBe("recent");
  expect(nextMode("recent")).toBe("all");
  expect(nextMode("all")).toBe("hide");
});

it("only offers authorized draft commands and never pauses an already paused timer", () => {
  const start = "2026-12-27T12:01:30Z";
  const task = { ...row(1, "A", "agent"), status: "draft", autoConfirmAt: start, allowedActions: ["confirm", "pauseAutoConfirm"] };
  expect(draftControls(task)).toEqual({ confirm: true, pause: true, deadline: Date.parse(start) });
  expect(draftControls({ ...task, autoConfirmAt: null })).toMatchObject({ confirm: true, pause: false });
  expect(draftControls({ ...task, allowedActions: ["confirm"] })).toMatchObject({ confirm: true, pause: false });
  expect(draftControls({ ...task, allowedActions: ["message", "cancel"] })).toBeUndefined();
  expect(draftControls({ ...task, type: "lite" })).toBeUndefined();
  expect(draftControls({ ...task, status: "queued" })).toBeUndefined();
  expect(canAccept(task)).toBe(false);
});

it("cancels one review at 14999 ms and sends the other exactly once at 15000 ms", () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  try {
    const accepted: number[] = [];
    const first = scheduleAcceptance(() => accepted.push(1));
    scheduleAcceptance(() => accepted.push(2));
    vi.advanceTimersByTime(14999);
    expect(accepted).toEqual([]);
    first.cancel();
    vi.advanceTimersByTime(1);
    expect(accepted).toEqual([2]);
    vi.advanceTimersByTime(60000);
    expect(accepted).toEqual([2]);
  } finally { vi.useRealTimers(); }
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
  expect(canAccept(rows[0])).toBe(false);
  const ordinary = row(4, "A", "agent");
  expect(canAccept(ordinary)).toBe(true);
  expect(canAccept({ ...ordinary, allowedActions: ["message"] })).toBe(false);
  expect(canAccept({ ...ordinary, status: "running" })).toBe(false);
});

it("adds the Russian day and month only after local midnight, including across years", () => {
  const start = new Date(2026, 11, 12, 9, 30).toISOString();
  expect(boardStart(start, +new Date(2026, 11, 12, 23, 59))).toBe("09:30");
  expect(boardStart(start, +new Date(2026, 11, 13))).toBe("12 декабря 09:30");
  expect(boardStart(start, +new Date(2027, 11, 12))).toBe("12 декабря 09:30");
  const lastMinute = new Date(2026, 11, 31, 23, 59).toISOString();
  expect(boardStart(lastMinute, +new Date(2027, 0, 1))).toBe("31 декабря 23:59");
});

it("counts whole minutes from the attempt start, without wrapping after 24 hours", () => {
  const start = "2026-12-27T00:00:00Z";
  const at = (minutes: number) => duration(start, Date.parse(start) + minutes * 60_000);
  expect(at(-1)).toBe("0 минут");
  expect(at(1)).toBe("1 минута");
  expect(at(4)).toBe("4 минуты");
  expect(at(11)).toBe("11 минут");
  expect(at(21)).toBe("21 минута");
  expect(at(59.999)).toBe("59 минут");
  expect(at(60)).toBe("1 ч 0 м");
  expect(at(135)).toBe("2 ч 15 м");
  expect(at(1560)).toBe("26 ч 0 м");
});
