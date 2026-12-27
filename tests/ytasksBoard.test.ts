import { expect, it, vi } from "vitest";
import { boardStart, byAssignee, canAccept, duration, nextMode, scheduleAcceptance } from "../src/client/ytasksBoard.js";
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
  const at = (ms: number) => duration(start, Date.parse(start) + ms);
  expect(at(-1)).toBe("00:00");
  expect(at(479999)).toBe("00:07");
  expect(at(480000)).toBe("00:08");
  expect(at(3600000)).toBe("01:00");
  expect(at(4320000)).toBe("01:12");
  expect(at(93600000)).toBe("26:00");
});
