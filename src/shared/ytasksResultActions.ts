import type { TaskRow } from "./ytasks.js";

export type ResultAction = { label: string; persistent?: boolean } & (
  | { kind: "file"; path: string }
  | { kind: "url"; url: string }
  | { kind: "command"; command: string; args?: string[]; cwd?: string }
);
export type ProjectAction = ResultAction & { id: string };
export type ProjectActions = { items: ProjectAction[] };

export function resultItems(task: TaskRow & { resultActions?: ResultAction[] }): ResultAction[] {
  return task.type === "ordinary" && (task.status === "review" || task.status === "done")
    && Array.isArray(task.resultActions) ? task.resultActions : [];
}
