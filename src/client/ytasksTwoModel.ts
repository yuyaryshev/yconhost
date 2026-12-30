import { byAssignee, type BoardOrder } from "./ytasksBoard.js";
import type { TaskActor, TaskBoard, TaskCondition, TaskRow } from "../shared/ytasks.js";

export type Condition = TaskCondition & { shortId?: number | null };

export function taskNumber(id: number, shortId?: number | null) {
  return shortId == null ? "ID " + id : "№" + shortId;
}

export function matchesJob(task: Job, query?: string) {
  if (!query) return true;
  if (/^[#№]\d+$/.test(query)) return task.shortId === Number(query.slice(1));
  if (/^id\s+\d+$/.test(query)) return task.id === Number(query.slice(2));
  return [task.title, task.description, task.project, task.assignee.name, task.reporter.name,
    ...(task.questions ?? []).map(q => q.text)].some(s => s?.toLowerCase().includes(query));
}

export function editorCondition(job?: TaskRow): Condition | null {
  const value = job?.startCondition;
  return value?.kind === "submitted" ? { ...value, shortId: job?.startConditionShortId } : value ?? null;
}

export function wireCondition(value: Condition | null): TaskCondition | null {
  return value?.kind === "submitted" ? { kind: "submitted", taskId: value.taskId } : value;
}
export type Question = {
  id: number; text: string; author: TaskActor; recipient: TaskActor; blocking: boolean;
  answer: { text: string; author: TaskActor; createdAt: string } | null; allowedActions: string[];
};
export type Job = TaskRow & {
  titlePending?: boolean;
  origin?: "manual" | "voice" | "agent" | "system";
  startPending?: boolean;
  questions?: Question[]; deliveryPhase?: "queued" | "sending" | "failed" | null;
  deliveryReason?: string | null; isFailure?: boolean;
};
export type Page = Omit<TaskBoard, "tasks"> & { tasks: Job[] };
export type Visibility = "issues" | "all" | "none";
export const visibilityLabels = { issues: "Только сбои", all: "Все", none: "Скрыть все" };

export function conditionText(condition: Condition, actors: TaskActor[]) {
  switch (condition.kind) {
    case "submitted": return "После сдачи " + taskNumber(condition.taskId, condition.shortId);
    case "free": return "Освободится: " + (actors.find(a => a.consoleId === condition.consoleId)?.name ?? condition.consoleId);
    case "time": return "С " + new Date(condition.until).toLocaleString("ru", { dateStyle: "short", timeStyle: "short" });
  }
}

export function isAgent(job: Job) {
  return job.type === "ordinary" && (job.origin === "agent" || !job.origin && job.reporter.id.startsWith("codexes:"));
}

export function isEditableDraft(job: Job) {
  return job.type === "ordinary" && job.status === "draft" && !job.dispatchAt;
}

export function displayState(job: Job) {
  if (job.deliveryPhase === "failed" || job.chatgpt?.state === "failed") return "failure";
  if (job.startPending || (job.dispatchAt && job.startCondition)) return "condition";
  if (job.questions?.some(q => !q.answer && q.blocking) || job.blockedBy?.reason === "Question") return "waiting";
  if (job.blockedBy) return "condition";
  if (job.dispatchAt) return "queued";
  if (job.deliveryPhase === "sending") return "sending";
  if (job.deliveryFailure || job.isFailure) return "failure";
  return job.status;
}

export function visible(job: Job, mode: Visibility) {
  if (!isAgent(job)) return true;
  return mode === "all" || mode === "issues" && (job.isFailure || ["failure", "waiting", "blocked"].includes(displayState(job)));
}

export type Lane = { job: Job; question?: Question; ask?: boolean };
export function lanes(jobs: Job[], asking: Set<number>) {
  const rows: Lane[] = [];
  for (const job of jobs) {
    const start = rows.length;
    for (const question of job.questions ?? []) if (!question.answer) rows.push({ job, question });
    if (asking.has(job.id) && job.allowedActions.includes("ask")) rows.push({ job, ask: true });
    if (start === rows.length) rows.push({ job });
  }
  return rows;
}

export type StackItem = { height: number; link?: string };

// Keep the left stack packed. Insert each dispatched draft at the closest
// available row boundary, without reordering any of the existing tasks.
type CardPosition = { id: number; top: number; height: number };
export function placeDispatched(ids: number[], left: CardPosition[], moved: CardPosition[]) {
  if (!moved.length || !left.length) return ids;
  const moving = new Set(moved.map(item => item.id));
  const result = ids.filter(id => !moving.has(id));
  let previous = -1;
  let insertedHeight = 0;
  for (const item of [...moved].sort((a, b) => a.top - b.top)) {
    const before = left.find(row => row.top + insertedHeight + row.height / 2 > item.top);
    const index = before ? result.indexOf(before.id) : result.indexOf(left[left.length - 1].id) + 1;
    previous = Math.max(previous + 1, index);
    result.splice(previous, 0, item.id);
    insertedHeight += item.height;
  }
  return result;
}

// Free editors fill the space above the next link only when they fit completely.
// Add space on the left only if a previous set of replies is taller than its task.
export function stackLayout(left: StackItem[], right: StackItem[], gap: number) {
  const free = right.filter(item => !item.link);
  const linked = new Map(right.filter(item => item.link).map(item => [item.link, item]));
  const positions = new Map<StackItem, { order: number; margin: number }>();
  let leftTop = 0, rightTop = 0, next = 0, order = 0;
  function place(item: StackItem, margin = 0) {
    positions.set(item, { order: order++, margin });
    rightTop += item.height + margin + gap;
  }
  for (const item of left) {
    const related = item.link && linked.get(item.link);
    if (related) {
      while (next < free.length && rightTop + free[next].height + gap <= leftTop) place(free[next++]);
      const start = Math.max(leftTop, rightTop);
      positions.set(item, { order: 0, margin: start - leftTop });
      place(related, start - rightTop);
      leftTop = start;
    }
    leftTop += item.height + gap;
  }
  while (next < free.length) place(free[next++]);
  return positions;
}

export function groupTasks(tasks: Job[], mode: Visibility, order?: BoardOrder) {
  const rows = tasks.filter(task => visible(task, mode));
  return {
    ordinary: byAssignee(rows.filter(task => task.type === "ordinary"), order),
    lite: byAssignee(rows.filter(task => task.type === "lite"), order)
  };
}
