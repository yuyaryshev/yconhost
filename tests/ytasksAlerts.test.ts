import { expect, it, vi } from "vitest";
import { consumeUpdate, cycleAlert, inWork, playDue } from "../src/client/ytasksAlerts.js";

const start = Date.parse("2026-12-27T12:00:00Z");
const event = (id: number, status: string, taskId = 42) => ({ id, taskId, status, createdAt: new Date(start).toISOString() });
const minute = 60000;

it("cycles from off to once, repeat and off independently for each task", () => {
  const watches = {};
  cycleAlert(watches, 42, 10);
  cycleAlert(watches, 43, 12);
  expect(watches).toMatchObject({ 42: { mode: "once" } });
  cycleAlert(watches, 42, 12);
  expect(watches).toMatchObject({ 42: { mode: "repeat", after: 10 } });
  cycleAlert(watches, 42, 13);
  expect(watches).toEqual({ 43: { mode: "once", after: 12 } });
});

it.each(["waiting", "blocked", "review", "cancelled", "done", "new-status"])("catches even a brief exit to %s exactly once", status => {
  const watches = {};
  const ding = vi.fn(() => true);
  cycleAlert(watches, 42, 10);
  for (const update of [event(10, status), event(11, status, 43), event(12, "running"), event(13, "queued")]) {
    consumeUpdate(watches, update);
    playDue(watches, start, ding);
  }
  expect(ding).not.toHaveBeenCalled();
  expect(inWork(status)).toBe(false);
  consumeUpdate(watches, event(14, status));
  consumeUpdate(watches, event(15, "running"));
  playDue(watches, start, ding);
  consumeUpdate(watches, event(14, status));
  playDue(watches, start, ding);
  expect(ding).toHaveBeenCalledTimes(1);
  expect(watches).toEqual({});
});

it("rings immediately and at five-minute intervals for less than an hour, even after resuming work", () => {
  const watches = {};
  const ding = vi.fn(() => true);
  cycleAlert(watches, 42, 10);
  cycleAlert(watches, 42, 10);
  consumeUpdate(watches, event(11, "waiting"));
  for (let i = 0; i <= 60; i++) {
    playDue(watches, start + minute * i, ding);
    expect(ding).toHaveBeenCalledTimes(Math.min(12, 1 + Math.floor(i / 5)));
    if (i === 1) consumeUpdate(watches, event(12, "running"));
  }
  expect(watches).toEqual({});
});

it("keeps a blocked sound pending, skips missed ticks and respects manual stop", () => {
  const watches = {};
  const ding = vi.fn(() => true);
  cycleAlert(watches, 42, 10);
  cycleAlert(watches, 42, 10);
  consumeUpdate(watches, event(11, "blocked"));
  playDue(watches, start, () => false);
  playDue(watches, start + minute * 17, ding);
  playDue(watches, start + minute * 19, ding);
  expect(ding).toHaveBeenCalledTimes(1);
  playDue(watches, start + minute * 20, ding);
  cycleAlert(watches, 42, 11);
  playDue(watches, start + minute * 25, ding);
  expect(ding).toHaveBeenCalledTimes(2);
  expect(watches).toEqual({});
});
