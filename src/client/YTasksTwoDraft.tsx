import React, { useEffect, useRef, useState } from "react";
import { Clock3, FileText, GitBranch, Mic, Pause, Pencil, RotateCw, Send, X, Zap } from "lucide-react";
import type { TaskActor, TaskDetail } from "../shared/ytasks.js";
import { destinationError, type ChatDestination } from "../shared/chatgpt.js";
import { ChatFields, invoke } from "./YTasks.js";
import { autoConfirmDelay, draftCountdown, newerReceipt } from "./ytasksBoard.js";
import { conditionText, type Condition, type Job } from "./ytasksTwoModel.js";

export type LocalDraft = { key: string; slot: number; project: string };
type Fields = { title: string; description: string; assigneeId: string; startCondition: Condition | null };
type Props = {
  job?: Job; localKey?: string; project: string; actors: TaskActor[]; now: number;
  refresh: () => void; remove: () => void; created: (id: number) => void;
};
function fields(job?: Job): Fields {
  return { title: job?.title ?? "", description: job?.description ?? "", assigneeId: job?.assignee.id ?? "",
    startCondition: job?.startCondition ?? null };
}

export function Schedule({ value, actors, change }: { value: Condition | null; actors: TaskActor[]; change: (v: Condition | null) => void }) {
  return <div className="two-line two-schedule">
    <select aria-label="Условие запуска" value={value?.kind ?? ""} onChange={e => {
      const kind = e.target.value;
      if (kind === "time") change({ kind, until: "" });
      else if (kind === "submitted") change({ kind, taskId: 0 });
      else if (kind === "free") change({ kind, consoleId: "" });
      else change(null);
    }}>
      <option value="">Без условия</option><option value="time">Время</option>
      <option value="submitted">После сдачи</option><option value="free">Освобождение агента</option>
    </select>
    {value?.kind === "submitted" && <input type="number" min="1" aria-label="Номер задачи" placeholder="№" value={value.taskId || ""}
      onChange={e => change({ ...value, taskId: +e.target.value })} />}
    {value?.kind === "free" && <select aria-label="Свободный агент" value={value.consoleId} onChange={e => change({ ...value, consoleId: e.target.value })}>
      <option value="">Выберите агента</option>{actors.filter(a => a.consoleId).map(a => <option key={a.id} value={a.consoleId!}>{a.name}</option>)}
    </select>}
    {value?.kind === "time" && <input aria-label="Время запуска" type="datetime-local"
      value={value.until ? new Date(Date.parse(value.until) - new Date(value.until).getTimezoneOffset() * 60000).toISOString().slice(0, 16) : ""}
      onChange={e => change({ ...value, until: e.target.value ? new Date(e.target.value).toISOString() : "" })} />}
  </div>;
}

export function validCondition(value: Condition | null) {
  if (!value) return true;
  if (value.kind === "time") return !!value.until;
  if (value.kind === "submitted") return Number.isSafeInteger(value.taskId) && value.taskId > 0;
  return !!value.consoleId;
}

export function DraftEditor({ job, localKey, project, actors, now, refresh, remove, created }: Props) {
  const [saved] = useState<{ value: Fields; chat: ChatDestination; quick: boolean } | null>(() =>
    localKey ? JSON.parse(sessionStorage.getItem(localKey) ?? "null") : null);
  const [receipt, update] = useState<Job>();
  const task = receipt && (!job || newerReceipt(receipt, job)) ? receipt : job;
  const [edit, setEdit] = useState<Fields | undefined>(saved?.value);
  const [description, describe] = useState(!!job?.description);
  const [schedule, configure] = useState(false);
  const [quick, setQuick] = useState(saved?.quick ?? false);
  const [chat, changeChat] = useState<ChatDestination>(saved?.chat ?? { mode: "new" });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const latest = useRef(task);
  const pending = useRef<Promise<void> | null>(null);
  const draft = useRef<Fields | undefined>(undefined);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const sending = useRef(false);
  const attempt = useRef<{ key: string; requestId: string } | undefined>(undefined);
  if (!draft.current && !pending.current && !sending.current) latest.current = task;
  const value = edit ?? fields(task);
  useEffect(() => {
    if (localKey && edit && !task) sessionStorage.setItem(localKey, JSON.stringify({ value: edit, chat, quick }));
  }, [localKey, edit, chat, quick, task]);
  const condition = value.startCondition;
  const allowed = (key: string) => !task || task.allowedActions.includes(key);
  const active = !!task?.autoConfirmAt && !task.dispatchAt;
  const deadline = Date.parse(task?.dispatchAt || task?.autoConfirmAt || "");
  const timed = Number.isFinite(deadline);
  const editable = allowed("edit") && !task?.dispatchAt && !busy;
  const chatError = value.assigneeId === "chatgpt" && !task ? destinationError(chat) : undefined;
  const valid = !!value.title.trim() && !!value.assigneeId && !chatError && validCondition(condition);
  const voice = task?.origin === "voice" && active;
  const clock = timed ? draftCountdown(deadline, now).padStart(5, "0") : "";
  const progress = Math.max(0, Math.min(100, (1 - (deadline - now) / autoConfirmDelay) * 100));

  async function write(body: Record<string, unknown>, verb: "act" | "confirm" | "pause-auto-confirm" = "act") {
    const current = latest.current;
    const payload = current ? { taskId: current.id, expectedRevision: current.revision, ...body } : body;
    const key = JSON.stringify([verb, payload]);
    if (attempt.current?.key !== key) attempt.current = { key, requestId: crypto.randomUUID() };
    const result = await invoke<TaskDetail>(verb, { ...payload, requestId: attempt.current.requestId });
    attempt.current = undefined;
    latest.current = result.task;
    update(result.task);
    setError("");
    refresh();
  }

  // Serialize edits with the server revision returned by the preceding write.
  // The first key pauses immediately, even if the new title is temporarily empty.
  async function flush() {
    clearTimeout(timer.current);
    while (pending.current) await pending.current;
    const current = latest.current;
    const next = draft.current;
    if (!current || !next) return;
    const initial = fields(current);
    const patch: Record<string, unknown> = {};
    for (const key of Object.keys(initial) as (keyof Fields)[]) {
      if (key === "title" && !next.title.trim() || key === "startCondition" && !validCondition(next.startCondition)) continue;
      const field = key === "title" ? next.title.trim() : next[key];
      if (JSON.stringify(initial[key]) !== JSON.stringify(field)) patch[key] = field;
    }
    if (current.autoConfirmAt || Object.keys(patch).length) {
      pending.current = write({ action: "edit", ...patch, pauseAutoConfirm: true });
      try { await pending.current; } finally { pending.current = null; }
    }
    // The server trims titles. Keep the user's trailing space until the next word.
    if (draft.current === next && next.title && next.title === next.title.trim() && validCondition(next.startCondition)) {
      draft.current = undefined;
      setEdit(undefined);
    }
  }
  const failed = (e: Error) => { setError(e.message); refresh(); };
  function change(patch: Partial<Fields>) {
    const next = { ...value, ...patch };
    draft.current = next;
    setEdit(next);
    if (!task) return;
    clearTimeout(timer.current);
    if (active && !pending.current) void flush().catch(failed);
    else timer.current = setTimeout(() => void flush().catch(failed), 350);
  }
  useEffect(() => () => { if (timer.current && draft.current) void flush().catch(failed); }, []);

  async function submit(kind: "confirm" | "reset" | "pause" | "cancel") {
    if (sending.current || task?.dispatchAt) return;
    if (kind === "cancel" && !task) { remove(); return; }
    sending.current = true;
    setBusy(true);
    try {
      if (!latest.current) {
        await write({ action: "create", title: value.title.trim(), description: value.description, assigneeId: value.assigneeId,
          autoConfirm: false, ...(quick && { quick }), ...(project && { project }),
          ...(condition && { startCondition: condition }), ...(value.assigneeId === "chatgpt" && { chatgpt: chat }) });
        draft.current = undefined;
        setEdit(undefined);
      } else await flush();
      if (kind === "cancel") await write({ action: "cancel", text: "Черновик удалён" });
      if (kind === "confirm") await write({}, "confirm");
      if (kind === "reset") {
        await write({ action: "resetAutoConfirm" });
        draft.current = undefined;
        setEdit(undefined);
      }
      if (kind === "pause") await write({}, "pause-auto-confirm");
    } catch (e) { failed(e as Error); }
    finally {
      if (!job && latest.current) created(latest.current.id);
      sending.current = false;
      setBusy(false);
    }
  }
  return <article className="two-card two-draft" data-draft={task?.id ?? "new"} data-timed={timed}>
    {timed && <div className="two-arrow" style={{ "--progress": (task?.dispatchAt ? 100 : progress) + "%" } as React.CSSProperties} />}
    <div className="two-line two-meta">
      {voice ? <Mic size={16} /> : <Pencil size={16} />}
      <span>{voice ? "Голосовая задача" : task ? "Черновик" : "Новая задача"}{task && " №" + task.id}</span>
      <select aria-label="Исполнитель" value={value.assigneeId} disabled={!editable || task?.assignee.id === "chatgpt"}
        onChange={e => change({ assigneeId: e.target.value })}>
        <option value="" disabled>Исполнитель</option>
        {actors.filter(a => a.id !== "symcode_lite" && (!task || a.id === task.assignee.id || a.id === "owner" || a.id.startsWith("codexes:")))
          .map(a => <option key={a.id} value={a.id}>{a.name}</option>)}
      </select>
      <div className="two-tools">
        {active && allowed("pauseAutoConfirm") && <button className="two-icon" disabled={busy} aria-label="Приостановить таймер" title="Приостановить таймер" onClick={() => submit("pause")}><Pause /></button>}
        {allowed("resetAutoConfirm") && <button className="two-icon" disabled={busy || !valid} aria-label="Запустить таймер" title="Запустить таймер на 3 минуты" onClick={() => submit("reset")}><RotateCw /></button>}
        {allowed("cancel") && <button className="two-icon" title="Удалить черновик" aria-label="Удалить черновик" disabled={busy} onClick={() => submit("cancel")}><X /></button>}
      </div>
    </div>
    <textarea autoFocus={!job && !saved} rows={1} aria-label="Название" disabled={!editable} placeholder="Название задачи" value={value.title} maxLength={250}
      onChange={e => change({ title: e.target.value })} />
    {(description || value.description) && <textarea aria-label="Описание" disabled={!editable} placeholder="Описание" rows={2}
      maxLength={16384} value={value.description} onChange={e => change({ description: e.target.value })} />}
    {!task && value.assigneeId === "chatgpt" && <ChatFields value={chat} change={changeChat} />}
    {schedule && editable && <Schedule value={condition} actors={actors} change={startCondition => change({ startCondition })} />}
    <div className="two-line two-actions">
      {timed && <span className="two-good"><Clock3 size={15} /> {task?.dispatchAt ? "Отправляется" : "Отправка через"} {clock}</span>}
      {!schedule && condition && validCondition(condition) && <span className="two-condition">{conditionText(condition, actors)}</span>}
      <div className="two-tools">
        {editable && !value.description && <button className="two-icon" title="Описание" aria-label="Описание" aria-pressed={description} onClick={() => describe(!description)}><FileText /></button>}
        {!task && <button className="two-icon" title="Быстрое поручение" aria-label="Быстрое поручение" aria-pressed={quick} onClick={() => setQuick(!quick)}><Zap /></button>}
        {editable && <button className="two-icon" title="Условие запуска" aria-label="Условие запуска" aria-pressed={schedule || !!condition} onClick={() => configure(!schedule)}><GitBranch /></button>}
        {allowed("confirm") && !task?.dispatchAt && <button className="two-icon two-send" disabled={busy || !valid} title="Отправить" aria-label="Отправить задачу" onClick={() => submit("confirm")}><Send /></button>}
      </div>
    </div>
    {(error || chatError) && <div className="two-error" role="alert">{error || chatError}</div>}
  </article>;
}
