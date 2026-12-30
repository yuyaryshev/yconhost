import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Clock3, GitBranch, Mic, Pause, RotateCw, Send, X, Zap } from "lucide-react";
import type { TaskActor, TaskDetail } from "../shared/ytasks.js";
import { destinationError, type ChatDestination } from "../shared/chatgpt.js";
import { ChatFields, invoke, TaskNumberInput } from "./YTasks.js";
import { sendOnEnter } from "./ytasksSend.js";
import { autoConfirmDelay, draftCountdown, newerReceipt } from "./ytasksBoard.js";
import { conditionText, editorCondition, taskNumber, wireCondition, type Condition, type Job } from "./ytasksTwoModel.js";

type Fields = { description: string; startCondition: Condition | null };
type Props = {
  job?: Job; localKey?: string; review?: number; assigneeId: string; actors: TaskActor[]; now: number;
  reviewTitle?: string; onDispatch: (job: Job) => void;
  refresh: () => void; onOpen: (id: number) => void; keep: () => void; clear: () => void;
};
function fields(job?: Job): Fields {
  return { description: job?.description ?? "", startCondition: editorCondition(job) };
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
    {value?.kind === "submitted" && <TaskNumberInput taskId={value.taskId} shortId={value.shortId}
      change={(taskId, shortId) => change({ kind: "submitted", taskId, shortId })} />}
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

const descriptionLimit = 16384;

// Chromium represents pasted lines as divs and uses a final BR or newline
// as a caret placeholder. innerText would count the blank lines twice.
function descriptionText(block: Element): string {
  let text = "";
  for (const node of Array.from(block.childNodes)) {
    if (node instanceof HTMLDivElement) {
      if (node.previousSibling) text += "\n";
      text += descriptionText(node);
    } else if (node instanceof HTMLBRElement) {
      if (node.nextSibling && !(node.nextSibling instanceof HTMLDivElement)) text += "\n";
    } else {
      text += node.textContent;
    }
  }
  return block.lastChild instanceof Text && text.endsWith("\n") ? text.slice(0, -1) : text;
}

// A textarea cannot wrap its lines around a floating toolbar. Keep the browser's
// selection and undo stack intact while the board polls and the timer ticks.
function Description({ value, editable, focus, change, send }: {
  value: string; editable: boolean; focus: boolean; change: (text: string) => void; send?: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const field = ref.current!;
    if (descriptionText(field) !== value) field.textContent = value.endsWith("\n") ? value + "\n" : value;
  }, [value]);
  useLayoutEffect(() => {
    if (!focus) return;
    ref.current?.scrollIntoView({ block: "nearest" });
    ref.current?.focus({ preventScroll: true });
  }, [focus]);
  return <div ref={ref} className="two-description" role="textbox" aria-multiline="true" aria-label="Описание"
    aria-readonly={!editable} contentEditable={editable ? "plaintext-only" : false}
    onKeyDown={event => sendOnEnter(event, send)}
    onInput={e => change(descriptionText(e.currentTarget))} />;
}

export function DraftEditor({ job, localKey, review, reviewTitle, assigneeId, actors, now, refresh, onOpen, onDispatch, keep, clear }: Props) {
  const [saved] = useState<{ value: Fields; chat: ChatDestination; quick: boolean; reviewTitle?: string } | null>(() =>
    localKey ? JSON.parse(sessionStorage.getItem(localKey) ?? "null") : null);
  const lastTitle = useRef(saved?.reviewTitle);
  if (reviewTitle) lastTitle.current = reviewTitle;
  const sourceTitle = lastTitle.current;
  const [receipt, update] = useState<Job>();
  const task = receipt && (!job || newerReceipt(receipt, job)) ? receipt : job;
  const [edit, setEdit] = useState<Fields | undefined>(saved?.value);
  const [schedule, configure] = useState(saved?.value.startCondition?.kind === "submitted" && !saved.value.startCondition.taskId);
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
    if (localKey && edit && !task)
      sessionStorage.setItem(localKey, JSON.stringify({ value: edit, chat, quick, reviewTitle: sourceTitle }));
  }, [localKey, edit, chat, quick, task, sourceTitle, review]);
  const condition = value.startCondition;
  const allowed = (key: string) => !task || task.allowedActions.includes(key);
  const active = !!task?.autoConfirmAt;
  const deadline = Date.parse(task?.autoConfirmAt || "");
  const timed = Number.isFinite(deadline);
  const paused = task?.status === "draft" && !timed;
  const editable = allowed("edit") && !task?.dispatchAt && !busy;
  const chatError = assigneeId === "chatgpt" && !task ? destinationError(chat) : undefined;
  const tooLong = value.description.length > descriptionLimit;
  const valid = !tooLong && (!!value.description.trim() || !!task?.title && !task.titlePending) && !!assigneeId && !chatError && validCondition(condition);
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
    if (result.task.dispatchAt) onDispatch(result.task);
    else update(result.task);
    setError("");
    refresh();
  }

  // Serialize edits with the server revision returned by the preceding write.
  // The first key pauses immediately, even if the description is temporarily empty.
  async function flush() {
    clearTimeout(timer.current);
    while (pending.current) await pending.current;
    const current = latest.current;
    const next = draft.current;
    if (!current || !next) return;
    const initial = fields(current);
    const patch: Record<string, unknown> = {};
    const validText = next.description.length <= descriptionLimit && (!!next.description.trim() || !current.titlePending);
    if (validText && initial.description !== next.description) patch.description = next.description;
    if (validCondition(next.startCondition) && JSON.stringify(wireCondition(initial.startCondition)) !== JSON.stringify(wireCondition(next.startCondition)))
      patch.startCondition = wireCondition(next.startCondition);
    if (current.autoConfirmAt || Object.keys(patch).length) {
      pending.current = write({ action: "edit", ...patch, pauseAutoConfirm: true });
      try { await pending.current; } finally { pending.current = null; }
    }
    if (draft.current === next && validText && validCondition(next.startCondition)) {
      draft.current = undefined;
      setEdit(undefined);
    }
  }
  const failed = (e: Error) => { setError(e.message); refresh(); };
  function change(patch: Partial<Fields>) {
    const next = { ...value, ...patch };
    draft.current = next;
    setEdit(next);
    if (!task) {
      keep();
      return;
    }
    clearTimeout(timer.current);
    if (active && !pending.current) void flush().catch(failed);
    else timer.current = setTimeout(() => void flush().catch(failed), 350);
  }
  useEffect(() => () => { if (timer.current && draft.current) void flush().catch(failed); }, []);

  function resetEditor() {
    clear();
    update(undefined);
    latest.current = undefined;
    draft.current = undefined;
    setEdit(undefined);
    setQuick(false);
    changeChat({ mode: "new" });
    configure(false);
    setError("");
  }

  async function submit(kind: "confirm" | "reset" | "pause" | "cancel") {
    if (sending.current || task?.dispatchAt) return;
    if (kind === "cancel" && !task) { resetEditor(); return; }
    sending.current = true;
    setBusy(true);
    try {
      if (!latest.current) {
        await write({ action: "create", description: value.description, assigneeId,
          autoConfirm: true, ...(quick && { quick }),
          ...(condition && { startCondition: wireCondition(condition) }), ...(assigneeId === "chatgpt" && { chatgpt: chat }) });
        draft.current = undefined;
        setEdit(undefined);
        return;
      }
      await flush();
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
      if (!job && latest.current) resetEditor();
      sending.current = false;
      setBusy(false);
    }
  }
  const canConfirm = allowed("confirm") && !task?.dispatchAt;
  const sendNew = task ? undefined : () => {
    if (valid && !busy) void submit("reset");
  };
  const timerTitle = active ? "Сбросить таймер на 3 минуты" : paused ? "Возобновить таймер на 3 минуты" : "Запустить таймер на 3 минуты";
  return <article className="two-card two-draft" tabIndex={-1} data-draft={task?.id ?? "new"} data-review={review} data-timed={timed}>
    {paused && <span className="two-arrow two-paused" role="img" aria-label="Автоподтверждение на паузе" title="Автоподтверждение на паузе"><Pause fill="currentColor" /></span>}
    {timed && task && <button type="button" className="two-arrow" aria-label={"Подтвердить задачу " + taskNumber(task.id, task.shortId)}
      title="Подтвердить сейчас" disabled={!canConfirm || busy || !valid} onClick={event => {
        event.currentTarget.closest("article")?.focus({ preventScroll: true });
        void submit("confirm");
      }}>
      <span style={{ "--progress": progress + "%" } as React.CSSProperties} />
    </button>}
    {review && sourceTitle && <button className="two-continuation" onClick={() => onOpen(review)}>Новые задачи в продолжение к {sourceTitle}</button>}
    <div className="two-draft-flow">
      <div className="two-tools">
        {!task && <button className="two-icon" title="Быстрое поручение" aria-label="Быстрое поручение" aria-pressed={quick} disabled={busy} onClick={() => setQuick(!quick)}><Zap /></button>}
        {editable && <button className="two-icon" title="Условие запуска" aria-label="Условие запуска" aria-pressed={schedule || !!condition} onClick={() => configure(!schedule)}><GitBranch /></button>}
        {active && allowed("pauseAutoConfirm") && <button className="two-icon" disabled={busy} aria-label="Приостановить таймер" title="Приостановить таймер" onClick={() => submit("pause")}><Pause /></button>}
        {task && allowed("resetAutoConfirm") && <button className="two-icon" disabled={busy || !valid} aria-label={timerTitle} title={timerTitle} onClick={() => submit("reset")}><RotateCw /></button>}
        {allowed("cancel") && <button className="two-icon" title="Удалить черновик" aria-label="Удалить черновик" disabled={busy} onClick={() => submit("cancel")}><X /></button>}
        {sendNew && <button className="two-icon two-send" disabled={busy || !valid} title={timerTitle + " (Ctrl+Enter)"} aria-label="Отправить задачу" aria-keyshortcuts="Control+Enter" onClick={sendNew}><Send /></button>}
      </div>
      {task?.title && !task.titlePending && <strong>{task.title}</strong>}
      <Description value={value.description} editable={editable} focus={!!localKey && !localKey.endsWith(".0") && !saved} change={description => change({ description })} send={sendNew} />
    </div>
    {task && <div className="two-line two-meta">
      {voice && <Mic size={16} />}
      {task.quick && <Zap size={15} aria-label="Быстрое поручение" />}
      <button className="two-id" onClick={() => onOpen(task.id)}>{taskNumber(task.id, task.shortId)}</button>
      {task.parentId && <button className="two-id" onClick={() => onOpen(task.parentId!)}>из {taskNumber(task.parentId, task.parentShortId)}</button>}
      {timed && <time className="two-deadline" title={new Date(deadline).toLocaleString("ru")}><Clock3 size={15} /> Отправка через {clock}</time>}
    </div>}
    {tooLong && <div className="two-error" role="alert">Описание превышает лимит {descriptionLimit} символов.</div>}
    {!task && assigneeId === "chatgpt" && <ChatFields value={chat} change={changeChat} />}
    {schedule && editable && <Schedule value={condition} actors={actors} change={startCondition => change({ startCondition })} />}
    {!schedule && condition && validCondition(condition) && <span className="two-condition">{conditionText(condition, actors)}</span>}
    {(error || chatError) && <div className="two-error" role="alert">{error || chatError}</div>}
  </article>;
}
