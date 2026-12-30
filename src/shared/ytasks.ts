import type { ChatDestination } from "./chatgpt.js";

export type TaskActor = { id: string; name: string; consoleId: string | null };
export type TaskStep = { title: string; done: boolean };
export type TaskBlock = { reason: "Question"; text: string } | { reason: "AnotherTask"; dependsOn: number } | { reason: "Time"; until: string };
export type BlockReason = TaskBlock["reason"] | "ClearWait";
export type TaskProgress = { done?: number | null; total?: number | null; summary: string; steps?: TaskStep[] };
export type TaskRow = {
  id: number; type: "ordinary" | "lite"; quick: boolean; title: string; description: string; project: string;
  reporter: TaskActor; assignee: TaskActor; status: string; statusLabel: string; revision: number;
  createdAt: string; updatedAt: string; progress: TaskProgress | null; result: string | null;
  startedAt: string | null; completedAt: string | null; classLikeId?: string;
  autoConfirmAt?: string | null;
  shortId?: number | null; generation?: number | null;
  parentId?: number | null; parentShortId?: number | null;
  dependsOnShortId?: number | null; startConditionShortId?: number | null;
  startCondition?: TaskCondition | null;
  dispatchAt?: string | null;
  deliveryFailure?: { code: string; at: string } | null;
  acceptAt?: string | null;
  acceptActions?: string[];
  phase: string | null; url: string | null; allowedActions: string[];
  blockedBy: TaskBlock | null; allowedBlockReasons: BlockReason[];
  chatgpt?: ChatDestination & { state: string; conversationUrl?: string; detail?: string };
};
export type TaskMessage = { id: number; author: TaskActor; kind: string; text: string; createdAt: string };
export type TaskEvent = { id: number; kind: string; actor: TaskActor; taskId: number; requestId: string; createdAt: string; data: Record<string, unknown> };
export type TaskDetail = { task: TaskRow; messages: TaskMessage[]; events: TaskEvent[] };
export type TaskHistory = { events: TaskEvent[]; calls: { callId: string; method: string; requestId: string; createdAt: string }[]; total: number; limit: number; offset: number };
export type TaskBoard = { cursor: number; tasks: TaskRow[]; orderIds?: number[]; total: number; limit: number; offset: number; actors: TaskActor[]; projects: string[]; statuses: { id: string; label: string }[]; allowedActions: string[] };
export type TaskCondition = { kind: "time"; until: string } | { kind: "submitted"; taskId: number } | { kind: "free"; consoleId: string };
export type TaskInbox = { items: {
  id: number; taskId: number; shortId?: number | null; contextId?: number | null; contextShortId?: number | null;
  kind: string; text: string; createdAt: string; readAt: string | null;
}[]; total: number; limit: number; offset: number };
export type TaskOccupancy = "sleeping" | "free" | "busy" | "draft" | "unknown";
export type TaskDeliveryState = {
  consoleId: string; occupancy: TaskOccupancy; sessionId: string | null; generation: string | null;
  observedAt: string; canAccept: boolean; canWake: boolean; reason?: string; turnId?: string; correlation?: string;
};
