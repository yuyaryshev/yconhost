import { byAssignee, type BoardOrder } from "./ytasksBoard.js";
import type { TaskActor, TaskBoard, TaskRow } from "../shared/ytasks.js";

export type Condition = { kind: "time"; until: string } | { kind: "submitted"; taskId: number } | { kind: "free"; consoleId: string };
export type Question = {
  id: number; text: string; author: TaskActor; recipient: TaskActor; blocking: boolean;
  answer: { text: string; author: TaskActor; createdAt: string } | null; allowedActions: string[];
};
export type Job = TaskRow & {
  titlePending?: boolean;
  origin?: "manual" | "voice" | "agent" | "system";
  startCondition?: Condition | null; startPending?: boolean;
  questions?: Question[]; deliveryPhase?: "queued" | "sending" | "failed" | null;
  deliveryReason?: string | null; isFailure?: boolean;
};
export type Page = Omit<TaskBoard, "tasks"> & { tasks: Job[] };
export type Visibility = "issues" | "all" | "none";
export const visibilityLabels = { issues: "Только сбои", all: "Все", none: "Скрыть все" };

export function conditionText(condition: Condition, actors: TaskActor[]) {
  switch (condition.kind) {
    case "submitted": return "После сдачи №" + condition.taskId;
    case "free": return "Освободится: " + (actors.find(a => a.consoleId === condition.consoleId)?.name ?? condition.consoleId);
    case "time": return "С " + new Date(condition.until).toLocaleString("ru", { dateStyle: "short", timeStyle: "short" });
  }
}

export function isAgent(job: Job) {
  return job.type === "ordinary" && (job.origin === "agent" || !job.origin && job.reporter.id.startsWith("codexes:"));
}

export function displayState(job: Job) {
  if (job.deliveryFailure || job.deliveryPhase === "failed" || job.chatgpt?.state === "failed") return "failure";
  if (job.startPending) return "condition";
  if (job.questions?.some(q => !q.answer && q.blocking) || job.blockedBy?.reason === "Question") return "waiting";
  if (job.isFailure) return "failure";
  if (job.blockedBy) return "condition";
  if (job.deliveryPhase === "sending") return "sending";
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

// Only reviews get a second writing space. A question takes over that space
// while it is open; text typed there is kept by review ID, never by row index.
export function composerRows(left: Lane[]) {
  const reviews = new Map<number, number>();
  let primary = -1;
  left.forEach(({ job, question, ask }, index) => {
    if (question || ask) return;
    if (job.status === "review") reviews.set(job.id, index);
    else if (primary < 0) primary = index;
  });
  return { reviews, primary: primary < 0 ? left.length : primary };
}

export function groupTasks(tasks: Job[], mode: Visibility, order?: BoardOrder) {
  const rows = tasks.filter(task => visible(task, mode));
  return {
    ordinary: byAssignee(rows.filter(task => task.type === "ordinary"), order),
    lite: byAssignee(rows.filter(task => task.type === "lite"), order)
  };
}
