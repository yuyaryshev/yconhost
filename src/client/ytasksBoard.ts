import type { TaskBoard, TaskRow } from "../shared/ytasks.js";

export type ConsoleTarget = { id: string; project: string; name: string };

export function taskAssignees(actors: TaskBoard["actors"], consoles: ConsoleTarget[]) {
  const byId = new Map(consoles.map(row => [row.id, row]));
  return actors.flatMap(actor => {
    if (actor.id === "symcode_lite") return [];
    const target = actor.consoleId ? byId.get(actor.consoleId) : undefined;
    if (!target && actor.id !== "owner" && actor.id !== "chatgpt") return [];
    return [{ id: actor.id, name: actor.name, target }];
  });
}

export function canEditTask(task: TaskRow) {
  return task.type === "ordinary" && (task.status === "draft" || task.status === "queued") && task.allowedActions.includes("edit");
}

type EditableFields = Pick<TaskRow, "title" | "description">;
export type TaskEdit = EditableFields & { original: EditableFields & Pick<TaskRow, "revision"> };

export function editChanges(edit: TaskEdit, current: EditableFields) {
  const title = edit.title.trim();
  if (!title || title.length > 250 || edit.description.length > 16384) return;
  // Polling may have changed a field the user never touched.
  const changes: Partial<EditableFields> = {};
  if (title !== edit.original.title && title !== current.title) changes.title = title;
  if (edit.description !== edit.original.description && edit.description !== current.description) changes.description = edit.description;
  return Object.keys(changes).length ? changes : undefined;
}

const modes = { hide: "скрыты", recent: "за 10 мин", all: "все" };
export type DoneMode = keyof typeof modes;
export const doneLabel = (mode: DoneMode) => "Завершённые: " + modes[mode];
export const nextMode = (mode: DoneMode): DoneMode => mode === "hide" ? "recent" : mode === "recent" ? "all" : "hide";

function groupKey(task: TaskRow) {
  // Lite shares one service actor across all projects and modules.
  return task.type === "lite"
    ? JSON.stringify([task.project, task.classLikeId || task.assignee.name])
    : task.assignee.id;
}

export class BoardOrder {
  readonly ids = new Set<number>();
  readonly groups = new Map<string, number>();

  remember(page: Pick<TaskBoard, "tasks" | "orderIds">) {
    // The server applies these IDs before pagination. Never drop filtered IDs.
    for (const id of page.orderIds ?? []) this.ids.add(id);
    for (const task of page.tasks) {
      const key = groupKey(task);
      if (!this.groups.has(key)) this.groups.set(key, this.groups.size);
    }
  }
}

export function byAssignee(rows: TaskRow[], order?: BoardOrder) {
  const groups = new Map<string, TaskRow[]>();
  for (const task of rows) {
    const key = groupKey(task);
    const group = groups.get(key);
    if (group) group.push(task);
    else groups.set(key, [task]);
  }
  if (!order) return groups;
  const rank = (key: string) => order.groups.get(key) ?? order.groups.size;
  return new Map([...groups].sort(([a], [b]) => rank(a) - rank(b)));
}

const startDay = new Intl.DateTimeFormat("ru", { day: "numeric", month: "long" });
const startTime = new Intl.DateTimeFormat("ru", { hour: "2-digit", minute: "2-digit" });

export function boardStart(startedAt: string, now: number) {
  const start = new Date(startedAt);
  const today = start.toDateString() === new Date(now).toDateString();
  return today ? startTime.format(start) : `${startDay.format(start)} ${startTime.format(start)}`;
}

export function duration(startedAt: string, now: number) {
  const minutes = Math.floor(Math.max(0, now - Date.parse(startedAt)) / 60_000);
  return minutes < 60 ? `${minutes} м` : `${Math.floor(minutes / 60)} ч ${minutes % 60} м`;
}

export const acceptanceDelay = 15_000;

export function acceptActionItems(task: TaskRow): string[] {
  if (task.type !== "ordinary" || task.status !== "review" || task.acceptAt != null ||
      !task.allowedActions.includes("runAcceptAction")) return [];
  return task.acceptActions ?? [];
}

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

export const autoConfirmDelay = 180_000;

// Scheduling a batch and extending its deadline do not advance the revision.
export function newerReceipt(receipt: TaskRow, current: TaskRow) {
  if (receipt.id !== current.id) return false;
  if (receipt.revision !== current.revision) return receipt.revision > current.revision;
  return !!receipt.dispatchAt && (!current.dispatchAt || Date.parse(receipt.dispatchAt) > Date.parse(current.dispatchAt));
}

export function draftCountdown(deadline: number, now: number) {
  const seconds = Math.ceil(Math.max(0, Math.min(autoConfirmDelay, deadline - now)) / 1000);
  return Math.floor(seconds / 60) + ":" + String(seconds % 60).padStart(2, "0");
}

export function draftControls(task: TaskRow) {
  if (task.type !== "ordinary" || task.status !== "draft" || task.dispatchAt) return;
  const deadline = task.autoConfirmAt ? Date.parse(task.autoConfirmAt) : undefined;
  const confirm = task.allowedActions.includes("confirm");
  const reset = task.allowedActions.includes("resetAutoConfirm");
  const pause = Number.isFinite(deadline) && task.allowedActions.includes("pauseAutoConfirm");
  if (confirm || pause || reset) return { confirm, pause, reset, deadline };
}
