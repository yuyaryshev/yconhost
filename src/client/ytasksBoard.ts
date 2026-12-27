import type { TaskRow } from "../shared/ytasks.js";

const modes = { hide: "скрыты", recent: "за 10 мин", all: "все" };
export type DoneMode = keyof typeof modes;
export const doneLabel = (mode: DoneMode) => "Завершённые: " + modes[mode];
export const nextMode = (mode: DoneMode): DoneMode => mode === "hide" ? "recent" : mode === "recent" ? "all" : "hide";

export function byAssignee(rows: TaskRow[]) {
  const groups = new Map<string, TaskRow[]>();
  for (const task of rows) {
    // Lite shares one service actor across all projects and modules.
    const key = task.type === "lite"
      ? JSON.stringify([task.project, task.classLikeId || task.assignee.name])
      : task.assignee.id;
    const group = groups.get(key);
    if (group) group.push(task);
    else groups.set(key, [task]);
  }
  return groups;
}

const startDay = new Intl.DateTimeFormat("ru", { day: "numeric", month: "long" });
const startTime = new Intl.DateTimeFormat("ru", { hour: "2-digit", minute: "2-digit" });
const minuteCount = new Intl.NumberFormat("ru", { style: "unit", unit: "minute", unitDisplay: "long" });

export function boardStart(startedAt: string, now: number) {
  const start = new Date(startedAt);
  const today = start.toDateString() === new Date(now).toDateString();
  return today ? startTime.format(start) : `${startDay.format(start)} ${startTime.format(start)}`;
}

export function duration(startedAt: string, now: number) {
  const minutes = Math.floor(Math.max(0, now - Date.parse(startedAt)) / 60_000);
  return minutes < 60 ? minuteCount.format(minutes) : `${Math.floor(minutes / 60)} ч ${minutes % 60} м`;
}

export const acceptanceDelay = 15_000;

export function acceptanceControl(task: TaskRow) {
  if (task.type !== "ordinary" || !["review", "queued", "running", "waiting", "blocked"].includes(task.status)) return;
  const label = task.status === "review" ? "Принять" : "Закрыть";
  if (task.acceptAt != null) {
    const deadline = Date.parse(task.acceptAt);
    if (Number.isFinite(deadline) && task.allowedActions.includes("cancelAccept")) {
      return { action: "cancelAccept", deadline, label } as const;
    }
    return;
  }
  if (task.allowedActions.includes("accept")) return { action: "accept", deadline: null, label } as const;
}

export const autoConfirmDelay = 90_000;

export function draftControls(task: TaskRow) {
  if (task.type !== "ordinary" || task.status !== "draft") return;
  const deadline = task.autoConfirmAt ? Date.parse(task.autoConfirmAt) : undefined;
  const confirm = task.allowedActions.includes("confirm");
  const pause = Number.isFinite(deadline) && task.allowedActions.includes("pauseAutoConfirm");
  if (confirm || pause) return { confirm, pause, deadline };
}
