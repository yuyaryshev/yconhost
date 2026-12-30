import type { TaskActor, TaskBoard, TaskRow } from "../shared/ytasks.js";

export type Condition = { kind: "time"; until: string } | { kind: "submitted"; taskId: number } | { kind: "free"; consoleId: string };
export type Question = {
  id: number; text: string; author: TaskActor; recipient: TaskActor; blocking: boolean;
  answer: { text: string; author: TaskActor; createdAt: string } | null; allowedActions: string[];
};
export type Job = TaskRow & {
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

export type Position = { key: string; slot: number };
// Slots are visual coordinates only. No relationship or recipient is inferred from the left side.
export function placeDrafts(left: Lane[], drafts: Position[]) {
  const occupied = new Set<number>();
  left.forEach(({ question, ask }, i) => { if (question || ask) occupied.add(i); });
  const positions = new Map<string, number>();
  let last = -1;
  for (const { key, slot } of [...drafts].sort((a, b) => a.slot - b.slot)) {
    let index = Math.max(last + 1, slot);
    while (occupied.has(index)) index++;
    occupied.add(index);
    positions.set(key, index);
    last = index;
  }
  const count = Math.max(3, left.length, last + 2);
  const blanks = Array.from({ length: count }, (_, i) => i).filter(i => !occupied.has(i));
  if (!blanks.length) blanks.push(count);
  return { positions, blanks };
}

export function groupTasks(tasks: Job[], mode: Visibility) {
  const groups = new Map<string, { own: Job[]; agents: Job[]; drafts: Job[] }>();
  for (const task of tasks) {
    const project = task.project || "";
    if (!groups.has(project)) groups.set(project, { own: [], agents: [], drafts: [] });
    if (!visible(task, mode)) continue;
    const group = groups.get(project)!;
    if (isAgent(task)) group.agents.push(task);
    else if (task.status === "draft" && task.type === "ordinary") group.drafts.push(task);
    else group.own.push(task);
  }
  return groups;
}
