import React, { useEffect, useRef, useState } from "react";
import { Ellipsis, RotateCw, TriangleAlert, Zap } from "lucide-react";
import { Combobox, ComboboxItem, ComboboxPopover, ComboboxProvider, Dialog, DialogDismiss, DialogHeading, Menu, MenuButton, MenuItem, MenuProvider, useDialogStore } from "@ariakit/react";
import type { TaskActor, TaskBoard, TaskDetail, TaskEvent, TaskHistory, TaskInbox, TaskOccupancy, TaskRow } from "../shared/ytasks.js";
import "./ytasks.css";
import { inWork, repeatDuration, useTaskAlerts, type UpdatePage } from "./ytasksAlerts.js";
import { acceptanceControl, acceptanceDelay, acceptActionItems, autoConfirmDelay, BoardOrder, boardStart, byAssignee, canEditTask, doneLabel, draftControls, draftCountdown, duration, editChanges, newerReceipt, nextMode, taskAssignees, type ConsoleTarget, type DoneMode, type TaskEdit } from "./ytasksBoard.js";
import { chatAddress, destinationError, type ChatDestination, type ChatTargets } from "../shared/chatgpt.js";
import { resultItems } from "../shared/ytasksResultActions.js";
import { ResultEntries } from "./YTasksResults.js";
import { sendOnEnter } from "./ytasksSend.js";
import { taskNumber } from "./ytasksTwoModel.js";

type Store = ReturnType<typeof useDialogStore>;
type Payload = Record<string, unknown>;
type DraftVerb = "confirm" | "pause-auto-confirm";
type WriteVerb = "act" | "blocked-by" | DraftVerb;
const boardGroups = [["ordinary", "Codexes"], ["lite", "Symcode Lite"]] as const;
const statuses: Record<string, string> = { draft: "\u270e", queued: "\u25f7", running: "\u25d4", waiting: "?", review: "\u25c7", done: "\u2713", cancelled: "\u00d7", blocked: "!" };
const occupancyLabels: Record<TaskOccupancy, string> = { sleeping: "Спит", free: "Свободен", busy: "Занят", draft: "Draft", unknown: "Занятость неизвестна" };
const actionNames: Record<string, string> = { claim: "Взять задачу", progress: "Обновить прогресс", submit: "Сдать результат", return: "Вернуть на доработку", cancel: "Отменить задачу" };
const blockNames: Record<string, string> = { Question: "Ждать ответа", AnotherTask: "Ждать задачу", Time: "Ждать до даты" };
const historyNames: Record<string, string> = { ...actionNames, message: "Сообщение", resumed: "Работа возобновлена", create: "Создание" };

function historyName(event: TaskEvent) {
  if (event.kind === "submit" && event.data.autoAccepted === true) return "Результат принят автоматически";
  if (event.kind === "edit") return "Задача отредактирована";
  if (event.kind === "acceptScheduled") return "Приёмка запланирована";
  if (event.kind === "cancelAccept") return "Приёмка отменена";
  if (event.kind === "accept") return "Задача принята";
  if (event.kind === "confirm") return event.data.automatic ? "Подтверждено автоматически" : "Подтверждено вручную";
  if (event.kind === "pauseAutoConfirm") return "Автоподтверждение приостановлено";
  if (event.kind === "resetAutoConfirm") return "Отсчёт автоподтверждения начат заново";
  if (event.kind !== "blockedBy") return historyNames[event.kind] ?? event.kind;
  const reason = event.data.reason;
  return reason === "ClearWait" ? "Ожидание снято" : blockNames[String(reason)] ?? "Ожидание";
}
const textActions = new Set(["submit", "cancel", "Question", "progress"]);

export async function invoke<T>(verb: "read" | WriteVerb, body: Payload, signal?: AbortSignal): Promise<T> {
  const response = await fetch(`/api/ytasks/${verb}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal });
  const value = await response.json();
  if (!response.ok) throw new Error(value.error?.message || (typeof value.error === "string" ? value.error : `YTasks: HTTP ${response.status}`));
  return value as T;
}

// A typed number is not an ID. Clear the old target immediately and only
// enable the action again after resolving the current assignment of the number.
export function TaskNumberInput({ taskId, shortId, change }: {
  taskId: number; shortId?: number | null; change: (id: number, number: number) => void;
}) {
  const [error, setError] = useState("");
  const latest = useRef(change);
  latest.current = change;
  useEffect(() => {
    if (taskId || !shortId) return;
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const { task } = await invoke<TaskDetail>("read", { view: "task", shortId }, controller.signal);
        if (controller.signal.aborted) return;
        if (task.shortId !== shortId || !Number.isSafeInteger(task.id) || task.id < 1) throw Error();
        latest.current(task.id, shortId);
      } catch {
        if (!controller.signal.aborted) setError("Не удалось найти задачу №" + shortId);
      }
    }, 220);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [taskId, shortId]);
  return <>
    <input type="text" inputMode="numeric" aria-label="Номер задачи" placeholder={taskId ? "ID " + taskId : "№"}
      value={shortId || ""} onChange={e => {
        const value = e.target.value.trim().replace(/^[#№]\s*/, "");
        if (!/^\d*$/.test(value) || !Number.isSafeInteger(+value)) return;
        setError("");
        change(0, +value);
      }} />
    {error && <span role="alert" className="form-error">{error}</span>}
  </>;
}

const boardPeriod = (page: TaskBoard) => page.tasks.some(task => task.dispatchAt) ? 450 : 1800;
const cardPeriod = (detail: TaskDetail) => detail.task.dispatchAt ? 450 : 1800;

export function useRead<T>(body: Payload | null, version = 0, period: number | ((value: T) => number) = 1800, keepPrevious = false,
  read?: (body: Payload, signal: AbortSignal) => Promise<T>) {
  const key = body ? JSON.stringify(body) : "";
  const [state, setState] = useState<{ key: string; data?: T; error?: string }>({ key: "" });
  useEffect(() => {
    if (!key) {
      if (keepPrevious) setState({ key: "" });
      return;
    }
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      let delay = typeof period === "number" ? period : 1800;
      try {
        const data = await (read ? read(JSON.parse(key), controller.signal) : invoke<T>("read", JSON.parse(key), controller.signal));
        if (typeof period === "function") delay = period(data);
        if (!controller.signal.aborted) setState({ key, data });
      } catch (error) {
        if (!controller.signal.aborted) setState(previous => ({ key, data: previous.key === key ? previous.data : undefined, error: (error as Error).message }));
      } finally { if (!controller.signal.aborted) timer = setTimeout(() => void poll(), delay); }
    };
    void poll();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [key, version, period, keepPrevious, read]);
  return state.key === key || keepPrevious && key ? state : { key };
}

export function useAction() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const inFlight = useRef(false);
  const attempt = useRef<{ payload: string; id: string } | undefined>(undefined);
  async function send<T = TaskDetail>(payload: Payload, verb: WriteVerb = "act"): Promise<T | undefined> {
    if (inFlight.current) return;
    inFlight.current = true; setBusy(true); setError("");
    const key = JSON.stringify([verb, payload]);
    if (attempt.current?.payload !== key) attempt.current = { payload: key, id: crypto.randomUUID() };
    try {
      const result = await invoke<T>(verb, { ...payload, requestId: attempt.current.id });
      attempt.current = undefined;
      return result;
    } catch (reason) { setError((reason as Error).message); }
    finally { inFlight.current = false; setBusy(false); }
  }
  return { send, busy, error, clearError: () => setError("") };
}

const time = (date: string) => new Date(date).toLocaleTimeString("ru", { hour: "2-digit", minute: "2-digit" });
const fullTime = (date: string) => new Date(date).toLocaleString("ru");
const safeUrl = (value: string | null) => {
  if (!value) return undefined;
  try { const url = new URL(value); return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password ? url.href : undefined; }
  catch { return undefined; }
};
function QuickMark() {
  return <Zap className="ytasks-quick" size={15} fill="currentColor" role="img" aria-label="Быстрое поручение"><title>Быстрое поручение</title></Zap>;
}

export const deliveryReasons: Record<string, string> = {
  folder_access: "Нужно проверить доверие к папке",
  starting_without_pid: "Не подтверждён процесс консоли",
  foreign_draft: "В поле ввода есть другой текст",
  signal_in_composer: "Сигнал остался в поле ввода",
  read_timeout: "Агент пока не подтвердил чтение"
};

function Status({ task }: { task: TaskRow }) {
  const failure = task.deliveryFailure;
  if (failure) {
    const reason = deliveryReasons[failure.code] ?? failure.code;
    return <span className="ytasks-status ytasks-delivery-failure" title={task.statusLabel + " · " + reason + " · " + fullTime(failure.at)}>
      <TriangleAlert size={16} aria-hidden="true" />Сбой доставки
    </span>;
  }
  return <span className="ytasks-status" data-status={task.status}><span aria-hidden="true">{task.dispatchAt ? statuses.queued : statuses[task.status] ?? "\u2022"}</span>{task.statusLabel}</span>;
}

export function useConsoleOccupancy() {
  const [states, setStates] = useState<Record<string, TaskOccupancy>>({});
  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const response = await fetch("/api/ytasks/occupancy", { signal: controller.signal });
        if (!response.ok) throw new Error();
        const value = await response.json();
        if (!controller.signal.aborted) setStates(value);
      } catch { if (!controller.signal.aborted) setStates({}); }
      if (!controller.signal.aborted) timer = setTimeout(() => void poll(), 2500);
    };
    void poll(); return () => { controller.abort(); clearTimeout(timer); };
  }, []);
  return states;
}

export function YTasksRecent({ consoleId, occupancy = "unknown", onOpen }: { consoleId: string; occupancy?: TaskOccupancy; onOpen: (id: number) => void }) {
  const { data, error } = useRead<TaskBoard>({ view: "board", consoleId, limit: 3 }, 0, 2500);
  return <section className="ytasks-recent" aria-label="Последние задачи исполнителя">
    <div className="ytasks-occupancy" role="status" data-occupancy={occupancy}><i aria-hidden="true" />{occupancyLabels[occupancy]}</div>
    {data?.tasks.slice(0, 3).map(task => <button key={task.id} type="button" className="ytasks-recent-row" data-status={task.status} data-dispatch-at={task.dispatchAt} onClick={() => onOpen(task.id)}><Status task={task} /><span title={task.title}>{task.quick && <QuickMark />}{taskNumber(task.id, task.shortId)} {task.title}</span></button>)}
    {error ? <small role="status">Нет связи с YTasks</small> : data && !data.tasks.length ? <small>Нет задач</small> : null}
  </section>;
}

export function ChatFields({ value, change }: { value: ChatDestination; change: (target: ChatDestination) => void }) {
  const [targets, setTargets] = useState<ChatTargets>();
  const [error, setError] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    void invoke<ChatTargets>("read", { view: "chatgpt" }, controller.signal)
      .then(setTargets).catch(() => { if (!controller.signal.aborted) setError("Список ChatGPT недоступен. Можно указать адрес вручную."); });
    return () => controller.abort();
  }, []);
  const existing = value.mode === "existing";
  const projectUrl = value.projectUrl;
  return <div className="ytasks-chat-fields">
    <label>Чат ChatGPT<select value={value.mode} onChange={event => change({ mode: event.target.value === "new" ? "new" : "existing", projectUrl })}>
      <option value="new">Новый чат</option><option value="existing">Существующий чат</option>
    </select></label>
    <label>Проект ChatGPT<input type="url" placeholder="Без проекта" list="ytasks-gpt-projects" value={projectUrl ?? ""}
      onChange={event => change({ ...value, projectUrl: event.target.value.trim() || undefined })} /></label>
    <datalist id="ytasks-gpt-projects">{targets?.projects.map(item => <option key={item.url} value={item.url}>{item.title}</option>)}</datalist>
    {existing ? <>
      <label>Адрес чата<input required type="url" placeholder="https://chatgpt.com/c/…" list="ytasks-gpt-chats" value={value.chatUrl ?? ""}
        onChange={event => change({ ...value, chatUrl: event.target.value.trim() })} /></label>
      <datalist id="ytasks-gpt-chats">{targets?.chats.filter(item => !projectUrl || !item.projectUrl || projectUrl === item.projectUrl)
        .map(item => <option key={item.url} value={item.url}>{item.title}</option>)}</datalist>
    </> : null}
    {error ? <small>{error}</small> : null}
  </div>;
}

function ChatLink({ chat }: { chat: NonNullable<TaskRow["chatgpt"]> }) {
  const url = chat.conversationUrl || chat.chatUrl;
  const labels: Record<string, string> = { draft: "Черновик", queued: "В очереди", sending: "Отправка", accepted: "Отправлено", done: "Ответ получен", failed: "Ошибка отправки", unconfirmed: "Не подтверждено", cancelled: "Отменено" };
  return <div className="ytasks-lite">
    <span>ChatGPT: {labels[chat.state] ?? chat.state}</span>
    {chatAddress(url) ? <a href={url} target="_blank" rel="noopener noreferrer">Открыть чат</a> : null}
    {chat.detail ? <span>{chat.detail}</span> : null}
  </div>;
}

type Acceptance = NonNullable<ReturnType<typeof acceptanceControl>>;

function AcceptanceButton({ control, disabled, onAction }: {
  control: Acceptance; disabled: boolean; onAction: (name: Acceptance["action"]) => void;
}) {
  const { action, deadline, label } = control;
  const pending = deadline !== null;
  const cancelLabel = label === "Закрыть" ? "Отменить закрытие" : "Отменить приёмку";
  return <button type="button" className="secondary-button ytasks-quick-accept ytasks-accept"
    data-pending={pending} disabled={disabled} onClick={() => onAction(action)}
    title={pending ? cancelLabel + " до " + new Date(deadline).toLocaleTimeString("ru") : label + " через 15 секунд"}>
    {pending ? <TimedFill key={deadline} period={acceptanceDelay} remaining={deadline - Date.now()} /> : null}
    {pending ? "Отменить" : label}
  </button>;
}

export function AcceptActionMenu({ task, action, refresh }: {
  task: TaskRow; action: ReturnType<typeof useAction>; refresh: () => void;
}) {
  const [created, setCreated] = useState<string>();
  const [openRevision, setOpenRevision] = useState<number>();
  const [closing, setClosing] = useState(false);
  const items = acceptActionItems(task);
  const materials = resultItems(task).length > 0;
  if (!items.length && !materials) return null;
  const title = materials ? "Материалы и действия результата" : "Действия при приёмке";
  async function run(text: string) {
    if (action.busy || closing) return;
    setClosing(true);
    setCreated(undefined);
    // Send immediately, but absorb a second click before exposing the dialog or backdrop underneath.
    const [result] = await Promise.all([
      action.send({ action: "runAcceptAction", taskId: task.id, expectedRevision: task.revision, text }),
      new Promise(resolve => setTimeout(resolve, 400))
    ]);
    setOpenRevision(undefined);
    setClosing(false);
    // Unlike accept, the response describes a new assignment, never the reviewed task.
    if (result) setCreated(taskNumber(result.task.id, result.task.shortId));
    refresh();
  }
  return <>
    <MenuProvider open={openRevision === task.revision} setOpen={open => setOpenRevision(open ? task.revision : undefined)} placement="bottom-end">
      <MenuButton className="icon-button ytasks-more" disabled={action.busy || closing} title={title} aria-label={title}>
        <Ellipsis size={18} />
      </MenuButton>
      <Menu portal gutter={4} className={materials ? "ytasks-accept-menu ytasks-materials" : "ytasks-accept-menu"} unmountOnHide>
        {materials && <ResultEntries task={task} />}
        {materials && items.length > 0 && <div className="ytasks-materials-title">Создать поручение</div>}
        {items.map((text, index) => <MenuItem key={index} hideOnClick={false} disabled={action.busy || closing}
          onClick={() => void run(text)}>{text}</MenuItem>)}
      </Menu>
    </MenuProvider>
    {created != null ? <span role="status" className="ytasks-created">Создано поручение {created}</span> : null}
  </>;
}

function BoardAcceptance({ task, refresh }: { task: TaskRow; refresh: () => void }) {
  const action = useAction();
  // The act response can arrive before the board poll for this revision.
  const [updated, setUpdated] = useState<TaskRow>();
  const current = updated && updated.revision > task.revision ? updated : task;
  const control = acceptanceControl(current);
  async function send(name: Acceptance["action"]) {
    const result = await action.send({ taskId: current.id, expectedRevision: current.revision, action: name });
    if (result) setUpdated(result.task);
    refresh();
  }
  return <>
    {control ? <AcceptanceButton control={control} disabled={action.busy} onAction={send} /> : null}
    <AcceptActionMenu task={current} action={action} refresh={refresh} />
    {action.error ? <div className="form-error" role="alert">{action.error}</div> : null}
  </>;
}

function TimedFill({ remaining, period }: { remaining: number; period: number }) {
  const [delay] = useState(() => Math.min(0, remaining - period));
  return <span aria-hidden="true" className="ytasks-accept-fill" style={{ animationDuration: period + "ms", animationDelay: delay + "ms" }} />;
}

function DraftTime({ task }: { task: TaskRow }) {
  const [now, setNow] = useState(Date.now);
  const deadline = task.autoConfirmAt ? Date.parse(task.autoConfirmAt) : undefined;
  useEffect(() => {
    if (!deadline) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [deadline]);
  if (task.dispatchAt) return <time className="ytasks-draft-time" dateTime={task.dispatchAt}>
    Отправка в <strong>{new Date(task.dispatchAt).toLocaleTimeString("ru")}</strong>
  </time>;
  if (!deadline) return <span className="ytasks-draft-time" title="Правки и сообщения не снимают паузу">Автоподтверждение на паузе</span>;
  return <span className="ytasks-draft-time" title={"Автоподтверждение в " + new Date(deadline).toLocaleTimeString("ru")}>
    Автоподтверждение через <strong>{draftCountdown(deadline, now)}</strong>
  </span>;
}

function DraftActions({ task, action, refresh }: {
  task: TaskRow; action: ReturnType<typeof useAction>; refresh: (result?: TaskDetail) => void;
}) {
  const controls = draftControls(task);
  if (!controls) return null;
  const resetLabel = controls.deadline ? "Начать отсчёт заново (180 с)" : "Возобновить отсчёт (180 с)";
  async function send(verb: DraftVerb | "resetAutoConfirm") {
    if (action.busy) return;
    const target = { taskId: task.id, expectedRevision: task.revision };
    const result = verb === "resetAutoConfirm"
      ? await action.send({ ...target, action: verb })
      : await action.send(target, verb);
    refresh(result);
  }
  return <div className="ytasks-draft-actions">
    {controls.reset ? <button type="button" className="icon-button ytasks-reset-confirm" disabled={action.busy}
      aria-label={resetLabel} title={resetLabel} onClick={() => void send("resetAutoConfirm")}>
      <RotateCw size={17} aria-hidden="true" />
    </button> : null}
    {controls.confirm ? <button type="button" className="secondary-button ytasks-quick-accept ytasks-confirm" disabled={action.busy}
      title="Подтвердить сейчас" onClick={event => {
        // The confirm button disappears; keep keyboard navigation in this row or card.
        const region = event.currentTarget.closest("tr, .ytasks-card");
        region?.querySelector<HTMLElement>(".ytasks-title-link, .dialog-title")?.focus({ preventScroll: true });
        void send("confirm");
      }}>
      {controls.deadline ? <TimedFill key={controls.deadline} period={autoConfirmDelay} remaining={controls.deadline - Date.now()} /> : null}
      Подтвердить
    </button> : null}
    {controls.pause ? <button type="button" className="icon-button ytasks-pause-confirm" disabled={action.busy}
      aria-label="Приостановить автоподтверждение" title="Приостановить автоподтверждение" onClick={() => void send("pause-auto-confirm")}>&times;</button> : null}
  </div>;
}

const readUpdate = (after: number, signal: AbortSignal) => invoke<UpdatePage>("read", { view: "updates", after, timeoutMs: 55000 }, signal);
export const useBoardAlerts = () => useTaskAlerts(readUpdate);
export const alertLabels = {
  off: ["Оповестить", "Без звука. Включить однократное оповещение"],
  once: ["Один раз", "Однократно. Включить повтор каждые 5 минут в течение часа"],
  repeat: ["Каждые 5 мин", "Каждые 5 минут в течение часа. Выключить оповещение"]
};

const boardDate = new Intl.DateTimeFormat("ru", { day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit" });
function BoardTime({ task, now }: { task: TaskRow; now: number }) {
  if (task.status === "draft") return <DraftTime task={task} />;
  if (task.status === "queued") return <>Создана <time dateTime={task.createdAt}>{boardDate.format(Date.parse(task.createdAt))}</time></>;
  if (task.status === "running" && task.startedAt) return <>
    В работе с <time dateTime={task.startedAt} title={fullTime(task.startedAt)}>{boardStart(task.startedAt, now)}</time>{" "}
    <strong className="ytasks-duration">{duration(task.startedAt, now)}</strong>
  </>;
  return <time dateTime={task.updatedAt} title={fullTime(task.updatedAt)}>{time(task.updatedAt)}</time>;
}

type Assignee = ReturnType<typeof taskAssignees>[number];

function AssigneePicker({ choices, selected, select }: {
  choices: Assignee[]; selected?: Assignee; select: (id: string) => void;
}) {
  const [query, setQuery] = useState("");
  const search = selected ? "" : query.trim().toLowerCase();
  const matches = choices.filter(({ name, target }) =>
    [name, target?.name, target?.project].some(field => field?.toLowerCase().includes(search)));
  return <ComboboxProvider value={selected?.name ?? query} selectedValue={selected?.id ?? ""}>
    <label>Исполнитель
      <Combobox required autoSelect placeholder="Поиск консолей" onFocus={event => event.currentTarget.select()}
        onChange={event => { setQuery(event.target.value); select(""); }} />
    </label>
    <ComboboxPopover portal sameWidth gutter={4} className="ytasks-assignees">
      {matches.map(({ id, name, target }) => <ComboboxItem key={id} value={id} setValueOnClick={false}
        onClick={() => { setQuery(""); select(id); }}>
        <span>{name}</span>{target && <small>{target.project}</small>}
      </ComboboxItem>)}
      {!matches.length && <div role="status">Нет совпадений</div>}
    </ComboboxPopover>
  </ComboboxProvider>;
}

export function YTasksBoard({ dialog, consoles, onOpen, onConsole, groupByAssignee = true, alerts }: {
  consoles: ConsoleTarget[];
  alerts: ReturnType<typeof useBoardAlerts>;
  dialog: Store; onOpen: (id: number) => void; onConsole: (id: string) => void; groupByAssignee?: boolean;
}) {
  const columnCount = groupByAssignee ? 5 : 6;
  const open = dialog.useState("open");
  const order = React.useMemo(() => new BoardOrder(), [open]);
  const readBoard = React.useCallback(async (body: Payload, signal: AbortSignal) => {
    const page = await invoke<TaskBoard>("read", { ...body, orderIds: [...order.ids] }, signal);
    if (!signal.aborted) order.remember(page);
    return page;
  }, [order]);
  const [q, setQ] = useState(""); const [debounced, setDebounced] = useState("");
  const [project, setProject] = useState(""); const [status, setStatus] = useState(""); const [assigneeId, setAssignee] = useState("");
  const [offset, setOffset] = useState(0); const [collapsed, setCollapsed] = useState<string[]>([]);
  const [doneMode, setDoneMode] = useState<DoneMode>("hide");
  const [quickFilter, setQuickFilter] = useState("");
  const [creating, setCreating] = useState(false); const [version, setVersion] = useState(0);
  const [showInbox, setShowInbox] = useState(false); const [inboxOffset, setInboxOffset] = useState(0);
  const [title, setTitle] = useState(""); const [description, setDescription] = useState(""); const [assignee, setNewAssignee] = useState("owner");
  const [chat, setChat] = useState<ChatDestination>({ mode: "new" });
  const chatError = assignee === "chatgpt" ? destinationError(chat) : undefined;
  const action = useAction();
  useEffect(() => { const timer = setTimeout(() => { setOffset(0); setDebounced(q.trim()); }, 220); return () => clearTimeout(timer); }, [q]);
  const { data, error } = useRead<TaskBoard>(open && !showInbox ? {
    view: "board", doneMode, offset, limit: 50, ...(debounced ? { q: debounced } : {}), ...(project ? { project } : {}),
    ...(status ? { status } : {}), ...(assigneeId ? { assigneeId } : {}), ...(quickFilter ? { quick: quickFilter === "quick" } : {})
  } : null, version, boardPeriod, true, readBoard);
  const draftAction = useAction();
  const [draftReceipt, setDraftReceipt] = useState<TaskRow>();
  const now = Date.now();
  useEffect(() => {
    if (data && data.offset === offset && offset > 0 && offset >= data.total) setOffset(Math.max(0, offset - data.limit));
  }, [data, offset]);
  const inbox = useRead<TaskInbox>(open && showInbox ? { view: "inbox", limit: 30, offset: inboxOffset } : null, version);
  const [facets, setFacets] = useState<Pick<TaskBoard, "actors" | "projects" | "statuses">>();
  useEffect(() => { if (data) setFacets({ actors: data.actors, projects: data.projects, statuses: data.statuses }); }, [data]);
  const options = data ?? facets;
  const choices = creating && data ? taskAssignees(data.actors, consoles) : [];
  const selected = choices.find(choice => choice.id === assignee);
  const setFilter = (value: string, setter: (value: string) => void) => { setter(value); setOffset(0); };
  return <Dialog store={dialog} className="dialog ytasks-dialog ytasks-board" backdrop={<div className="backdrop" />}>
    <div className="ytasks-title">
      <DialogHeading className="dialog-title">YTasks <span>{showInbox ? "Уведомления" : "Все задачи"}</span></DialogHeading>
      {!showInbox ? <button className="secondary-button ytasks-done-mode" data-mode={doneMode}
        title="Задачи со статусами «Готово» и «Отменена»"
        onClick={() => { setDoneMode(nextMode); setOffset(0); }}>{doneLabel(doneMode)}</button> : null}
      <button className="secondary-button" onClick={() => { setShowInbox(value => !value); action.clearError(); }}>{showInbox ? "Все задачи" : "Уведомления"}</button>
      <DialogDismiss className="icon-button" aria-label="Закрыть доску">&times;</DialogDismiss>
    </div>
    {Object.entries(alerts.watches).map(([id, watch]) => watch.started !== undefined ?
      <div key={id} className="ytasks-ringing">
        <button className="ytasks-text-button" onClick={() => onOpen(+id)}>Задача {taskNumber(+id, watch.shortId)}</button>
        <span>{watch.mode === "repeat" ? "Оповещения до " + time(new Date(watch.started + repeatDuration).toISOString()) : "Оповещение"}</span>
        <button className="secondary-button" onClick={() => alerts.stop(+id)}>Выключить</button>
      </div> : null)}
    {showInbox ? <>
      {inbox.error || action.error ? <p role="alert" className="form-error">{inbox.error || action.error}</p> : !inbox.data ? <p role="status">Загрузка...</p> : null}
      <ol className="ytasks-notifications">{inbox.data?.items.map(item => <li key={item.id}><button className="ytasks-title-link" onClick={() => onOpen(item.taskId)}><span>{taskNumber(item.taskId, item.shortId)}</span>{item.text}</button>
        {item.contextId && item.contextId !== item.taskId && <button className="ytasks-text-button" onClick={() => onOpen(item.contextId!)}>из {taskNumber(item.contextId, item.contextShortId)}</button>}
        <time dateTime={item.createdAt} title={fullTime(item.createdAt)}>{time(item.createdAt)}</time>{item.readAt ? <small>Прочитано</small> : <button className="secondary-button" disabled={action.busy} onClick={() => void action.send<{ ok: true }>({ action: "ack", notificationId: item.id }).then(result => { if (result) setVersion(value => value + 1); })}>Отметить прочитанным</button>}</li>)}</ol>
      {inbox.data && !inbox.data.items.length ? <p>Нет уведомлений</p> : null}
      {inbox.data && inbox.data.total > inbox.data.limit ? <div className="ytasks-footer"><button disabled={!inboxOffset} onClick={() => setInboxOffset(Math.max(0, inboxOffset - 30))}>Новее</button><button disabled={inboxOffset + 30 >= inbox.data.total} onClick={() => setInboxOffset(inboxOffset + 30)}>Старее</button></div> : null}
    </> : <>
    <div className="ytasks-filters">
      <input type="search" aria-label="Поиск задач" placeholder="Поиск задач" value={q} onChange={event => setQ(event.target.value)} />
      <select aria-label="Проект" value={project} onChange={event => setFilter(event.target.value, setProject)}>
        <option value="">Все проекты</option>
        {project && !options?.projects.includes(project) ? <option value={project}>{project}</option> : null}
        {options?.projects.map(item => <option key={item}>{item}</option>)}
      </select>
      <select aria-label="Статус" value={status} onChange={event => setFilter(event.target.value, setStatus)}><option value="">Все статусы</option>{options?.statuses.map(item => <option value={item.id} key={item.id}>{item.label}</option>)}</select>
      <select aria-label="Исполнитель" value={assigneeId} onChange={event => setFilter(event.target.value, setAssignee)}><option value="">Все исполнители</option>{options?.actors.map(actor => <option key={actor.id} value={actor.id}>{actor.name}</option>)}</select>
      <select aria-label="Режим поручения" value={quickFilter} onChange={event => setFilter(event.target.value, setQuickFilter)}>
        <option value="">Все режимы</option><option value="quick">Быстрые поручения</option><option value="regular">Остальные задачи</option>
      </select>
      {data?.allowedActions.includes("create") ? <button className="secondary-button ytasks-accent" onClick={() => { action.clearError(); setCreating(value => !value); }}>+ Новая задача</button> : null}
    </div>
    {creating && data?.allowedActions.includes("create") ? <form className="ytasks-create" aria-label="Новая задача" onSubmit={event => {
      event.preventDefault(); if (!title.trim() || !selected || chatError) return;
      const quick = new FormData(event.currentTarget).has("quick");
      void action.send({ action: "create", quick, title: title.trim(), description, project: selected.target?.project, assigneeId: selected.id, ...(assignee === "chatgpt" ? { chatgpt: chat } : {}) }).then(result => {
        if (!result) return;
        setChat({ mode: "new" });
        if (assignee === "chatgpt") setNewAssignee("owner");
        setCreating(false); setTitle(""); setDescription(""); setVersion(value => value + 1); onOpen(result.task.id);
      });
    }}>
      <label>Название<input value={title} onChange={event => setTitle(event.target.value)} required /></label>
      <AssigneePicker choices={choices} selected={selected} select={setNewAssignee} />
      {open && assignee === "chatgpt" ? <ChatFields value={chat} change={setChat} /> : null}
      <label className="ytasks-create-description">Описание<textarea rows={2} value={description} onChange={event => setDescription(event.target.value)} /></label>
      {chatError ? <p className="form-error">{chatError}</p> : null}
      <div className="dialog-actions">
        <label className="checkbox-label" title="Результат будет принят автоматически при сдаче">
          <input type="checkbox" name="quick" aria-label="Быстрое поручение" /><QuickMark />Быстрое поручение
        </label>
        <button className="secondary-button" type="button" onClick={() => setCreating(false)}>Отмена</button><button className="primary-button" disabled={action.busy || !selected || !!chatError}>Создать</button>
      </div>
      {action.error ? <p role="alert" className="form-error">{action.error}</p> : null}
    </form> : null}
    {error ? <p className="form-error" role="alert">{error}</p> : !data ? <p role="status">Загрузка...</p> : null}
    {data ? <>
      {draftAction.error ? <p className="form-error" role="alert">{draftAction.error}</p> : null}
      <div className="ytasks-table-scroll"><table className="ytasks-table"><thead><tr>
        <th>Задача</th><th>Постановщик</th>
        {!groupByAssignee ? <th className="ytasks-assignee-column">Исполнитель</th> : null}
        <th>Статус</th><th>Время</th><th>Действия</th>
      </tr></thead>
        {boardGroups.map(([type, label]) => {
          const rows = data.tasks.filter(row => row.type === type);
          const hidden = collapsed.includes(type);
          const groups = groupByAssignee ? byAssignee(rows, order) : new Map([["all", rows]]);
          return <tbody key={type}><tr className="ytasks-group"><th colSpan={columnCount} scope="rowgroup"><button aria-expanded={!hidden} onClick={() => setCollapsed(current => hidden ? current.filter(value => value !== type) : [...current, type])}>{hidden ? "›" : "⌄"} {label} <small>({rows.length})</small></button></th></tr>
            {!hidden ? Array.from(groups, ([key, group]) => <React.Fragment key={key}>
              {groupByAssignee ? <tr className="ytasks-assignee"><th colSpan={columnCount}>
                <ActorLink actor={group[0].assignee} onConsole={onConsole} /> <small>({group.length})</small>
              </th></tr> : null}
              {group.map(row => {
                const task = draftReceipt && newerReceipt(draftReceipt, row) ? draftReceipt : row;
                const mode = alerts.watches[task.id]?.mode ?? "off";
                return <tr key={task.id} data-task-id={task.id} data-status={task.status} data-dispatch-at={task.dispatchAt}>
                  <td><button className="ytasks-title-link" onClick={() => onOpen(task.id)}><span>{taskNumber(task.id, task.shortId)}</span>{task.quick && <QuickMark />}{task.title}</button></td>
                  <td><ActorLink actor={task.reporter} onConsole={onConsole} /></td>
                  {!groupByAssignee ? <td><ActorLink actor={task.assignee} onConsole={onConsole} /></td> : null}
                  <td><Status task={task} /></td><td><BoardTime task={task} now={now} /></td>
                  <td><div className="ytasks-row-actions">
                    {!error && (acceptanceControl(task) || acceptActionItems(task).length > 0 || resultItems(task).length > 0) ? <BoardAcceptance task={task} refresh={() => setVersion(v => v + 1)} /> : null}
                    {!error && task.status === "draft" ? <DraftActions task={task} action={draftAction} refresh={result => {
                      if (result) setDraftReceipt(result.task);
                      setVersion(v => v + 1);
                    }} /> : null}
                    {inWork(task.status) && Number.isSafeInteger(data.cursor) ?
                      <button className="secondary-button ytasks-alert" data-mode={mode} title={alertLabels[mode][1]}
                        onClick={() => alerts.cycle(task.id, data.cursor)}>{alertLabels[mode][0]}</button> : null}
                  </div></td>
                </tr>;
              })}
            </React.Fragment>) : null}
          </tbody>;
        })}
      </table></div>
      <footer className="ytasks-footer"><span>Всего задач&nbsp; {data.total}</span>{data.total > data.limit ? <div><button disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - data.limit))}>Назад</button><button disabled={offset + data.limit >= data.total} onClick={() => setOffset(offset + data.limit)}>Дальше</button></div> : null}<button className="ytasks-text-button" onClick={() => setCollapsed(collapsed.length === 2 ? [] : boardGroups.map(([type]) => type))}>{collapsed.length === 2 ? "Развернуть всё" : "Свернуть всё"}</button></footer>
    </> : null}
    </>}
  </Dialog>;
}

function ActorLink({ actor, onConsole }: { actor: TaskActor; onConsole: (id: string) => void }) {
  return actor.consoleId ? <button type="button" className="ytasks-text-button" onClick={() => onConsole(actor.consoleId!)}>{actor.name}</button> : <span>{actor.name}</span>;
}

export function YTasksCard({ dialog, taskId, onOpen, onConsole, onBack }: { dialog: Store; onOpen: (id: number) => void; taskId: number; onConsole: (id: string) => void; onBack?: () => void }) {
  const open = dialog.useState("open");
  const [version, setVersion] = useState(0); const [updated, setUpdated] = useState<TaskDetail>();
  const [mode, setMode] = useState(""); const [text, setText] = useState("");
  const [draft, setDraft] = useState("");
  const [dependency, setDependency] = useState({ id: 0, shortId: 0 });
  const [edit, setEdit] = useState<TaskEdit>();
  const [returnAt, setReturnAt] = useState<"top" | "bottom">();
  const [comment, setComment] = useState("");
  const messages = useRef<HTMLOListElement>(null);
  const [done, setDone] = useState(""); const [total, setTotal] = useState("");
  const [history, setHistory] = useState(false); const [historyOffset, setHistoryOffset] = useState(0);
  const read = useRead<TaskDetail>(open ? { view: "task", taskId } : null, version, cardPeriod);
  const events = useRead<TaskHistory>(open && history ? { view: "history", taskId, limit: 30, offset: historyOffset } : null, version);
  const detail = updated && (!read.data || newerReceipt(updated.task, read.data.task)) ? updated : read.data;
  const action = useAction();
  const task = detail?.task;
  const enabled = task?.type === "ordinary" && !read.error;
  const editable = enabled && canEditTask(task);
  const changes = edit && task && editChanges(edit, task);
  const changedSinceOpen = edit && task && task.revision !== edit.original.revision;
  const chat = enabled && task.allowedActions.includes("message");
  const review = enabled && task.status === "review";
  const allowed = enabled && !review ? task.allowedActions.filter(value => Object.hasOwn(actionNames, value)) : [];
  const reasons = enabled ? task.allowedBlockReasons ?? [] : [];
  const blocks = reasons.filter(value => Object.hasOwn(blockNames, value));
  const selected = [...allowed, ...blocks].includes(mode) ? mode : "";
  const wait = task?.blockedBy;
  const afterTask = task?.startCondition?.kind === "submitted" ? task.startCondition.taskId : null;
  const last = detail?.messages.at(-1);
  const pendingQuestion = wait?.reason === "Question" && last?.text === wait.text;
  useEffect(() => {
    if (task && task.status !== "review") { setReturnAt(undefined); setComment(""); }
  }, [task?.status]);
  useEffect(() => {
    if (open && messages.current) messages.current.scrollTop = messages.current.scrollHeight;
  }, [open, last?.id]);
  const link = task?.type === "lite" ? safeUrl(task.url) : undefined;
  async function saveEdit() {
    if (!task || !editable || !changes || action.busy) return;
    const result = await action.send({ action: "edit", taskId, expectedRevision: task.revision, ...changes });
    setVersion(value => value + 1);
    if (!result) return;
    setUpdated(result);
    setEdit(undefined);
  }
  async function submit(name: string) {
    if (!task || !name || action.busy) return;
    const block = name === "ClearWait" || Object.hasOwn(blockNames, name);
    const fields: Payload = block ? { reason: name } : { action: name };
    if (name === "message") {
      if (!chat || !draft.trim()) return;
      fields.text = draft.trim();
    } else if (name === "return") {
      if (!comment.trim()) return;
      fields.text = comment.trim();
    } else if (name === "AnotherTask") {
      if (!dependency.id) return;
      fields.dependsOn = dependency.id;
    }
    else if (name === "Time") fields.until = new Date(text).toISOString();
    else if (textActions.has(name)) {
      if (!text.trim()) return;
      if (name === "progress") fields.progress = { summary: text.trim(), ...(done !== "" && total !== "" ? { done: Number(done), total: Number(total) } : {}) };
      else fields.text = text.trim();
    }
    const result = await action.send({ ...fields, taskId, expectedRevision: task.revision }, block ? "blocked-by" : "act");
    setVersion(value => value + 1);
    if (!result) return;
    setUpdated(result);
    if (name === "message") setDraft("");
    else { setText(""); setMode(""); setDone(""); setTotal(""); }
  }
  function completionActions(position: "top" | "bottom") {
    if (!enabled) return null;
    const accept = acceptanceControl(task);
    const sendBack = review && task.allowedActions.includes("return");
    if (!accept && !sendBack && !acceptActionItems(task).length && !resultItems(task).length) return null;
    if (sendBack && returnAt === position) return <form className="ytasks-review" onSubmit={event => { event.preventDefault(); void submit("return"); }}>
      <textarea autoFocus required aria-label="Что доработать" placeholder="Что нужно доработать?" rows={2} readOnly={action.busy} value={comment} onChange={event => setComment(event.target.value)}
        onKeyDown={event => sendOnEnter(event, () => event.currentTarget.form?.requestSubmit())} />
      <button type="submit" className="secondary-button ytasks-return" disabled={action.busy || !comment.trim()}>Вернуть на доработку</button>
      <button type="button" className="secondary-button" disabled={action.busy} onClick={() => setReturnAt(undefined)}>Назад</button>
    </form>;
    return <div className="ytasks-review">
      {accept ? <AcceptanceButton control={accept} disabled={action.busy} onAction={submit} /> : null}
      <AcceptActionMenu task={task} action={action} refresh={() => setVersion(v => v + 1)} />
      {sendBack ? <button type="button" className="secondary-button ytasks-return" disabled={action.busy} onClick={() => { action.clearError(); setReturnAt(position); }}>Вернуть на доработку</button> : null}
    </div>;
  }
  // A hidden portal would be marked inert when the board opens again.
  return <Dialog store={dialog} unmountOnHide className="dialog ytasks-dialog ytasks-card" data-dispatch-at={task?.dispatchAt} backdrop={<div className="backdrop ytasks-card-backdrop" />}>
    <div className="ytasks-title"><DialogHeading className="dialog-title" tabIndex={-1}>{task && <span>{taskNumber(task.id, task.shortId)}</span>}{task?.quick && <QuickMark />}{task?.title ?? "Задача"}</DialogHeading>{task ? <Status task={task} /> : null}<DialogDismiss className="icon-button" aria-label="Закрыть задачу">&times;</DialogDismiss></div>
    {read.error ? <p role="alert" className="form-error">{read.error}</p> : !task ? <p role="status">Загрузка...</p> : null}
    {task && detail ? <>
      {task.deliveryFailure && <div className="ytasks-delivery-failure" role="status">
        {task.statusLabel} · {deliveryReasons[task.deliveryFailure.code] ?? task.deliveryFailure.code} · {fullTime(task.deliveryFailure.at)}
      </div>}
      {completionActions("top")}
      {task.status === "draft" ? <div className="ytasks-draft-bar">
        <DraftTime task={task} />
        {enabled ? <DraftActions task={task} action={action} refresh={result => {
          if (result) setUpdated(result);
          setVersion(v => v + 1);
        }} /> : null}
      </div> : null}
      {task.chatgpt ? <ChatLink chat={task.chatgpt} /> : null}
      <dl className="ytasks-facts"><div><dt>Проект</dt><dd>{task.project || "—"}</dd></div><div><dt>Постановщик</dt><dd><ActorLink actor={task.reporter} onConsole={onConsole} /></dd></div><div><dt>Исполнитель</dt><dd><ActorLink actor={task.assignee} onConsole={onConsole} /></dd></div>
        {task.parentId && <div><dt>Родитель</dt><dd><button className="ytasks-text-button" onClick={() => onOpen(task.parentId!)}>{taskNumber(task.parentId, task.parentShortId)}</button></dd></div>}
        {afterTask && <div><dt>После сдачи</dt><dd><button className="ytasks-text-button" onClick={() => onOpen(afterTask)}>{taskNumber(afterTask, task.startConditionShortId)}</button></dd></div>}
      </dl>
      {task.phase || link ? <div className="ytasks-lite">{task.phase ? <span>{task.phase}</span> : null}{link ? <a href={link} target="_blank" rel="noopener noreferrer">Открыть в Symcode Lite</a> : null}</div> : null}
      <section className="ytasks-section">
        {edit ? <form className="ytasks-edit" onSubmit={event => { event.preventDefault(); void saveEdit(); }}>
          <label>Название<input autoFocus required maxLength={250} readOnly={action.busy} value={edit.title}
            onChange={event => setEdit({ ...edit, title: event.target.value })} /></label>
          <label>Описание<textarea rows={6} maxLength={16384} readOnly={action.busy} value={edit.description}
            onChange={event => setEdit({ ...edit, description: event.target.value })} /></label>
          {changedSinceOpen || !editable ? <div className="ytasks-edit-conflict" role="status">
            <strong>{editable ? "Задача изменилась. Сверьте правки с текущей версией." : "Редактирование недоступно. Ваш текст сохранён в форме."}</strong>
            <p>{task.title}</p><p>{task.description || "—"}</p>
          </div> : null}
          {action.error ? <p role="alert" className="form-error">{action.error}</p> : null}
          <div className="dialog-actions">
            <button type="button" className="secondary-button" disabled={action.busy} onClick={() => { setEdit(undefined); action.clearError(); }}>Отмена</button>
            {editable ? <button className="primary-button ytasks-accent" disabled={!changes || action.busy}>
              {changedSinceOpen ? "Применить к версии " + task.revision : "Сохранить"}
            </button> : null}
          </div>
        </form> : <>
          <div className="ytasks-edit-heading"><h3>Описание</h3>
            {editable ? <button type="button" className="secondary-button" disabled={action.busy}
              onClick={() => { action.clearError(); setEdit({ original: task, title: task.title, description: task.description }); }}>Редактировать</button> : null}
          </div>
          <p>{task.description || "—"}</p>
        </>}
      </section>
      <section className="ytasks-section"><h3>Прогресс {task.progress?.done != null && task.progress.total != null ? <small>{task.progress.done} из {task.progress.total}</small> : null}</h3>
        {task.progress ? <>{task.progress.done != null && task.progress.total && task.progress.total > 0 ? <progress aria-label="Прогресс задачи" value={task.progress.done} max={task.progress.total} /> : null}<p>{task.progress.summary}</p>
          {task.progress.steps?.length ? <ul className="ytasks-steps">{task.progress.steps.map((step, index) => <li key={index} data-done={step.done}><span aria-label={step.done ? "Выполнено" : "Не выполнено"}>{step.done ? "✓" : "○"}</span>{step.title}</li>)}</ul> : null}</> : <p>Нет отчёта</p>}
        {task.result ? <><h4>Результат</h4><p>{task.result}</p></> : null}
      </section>
      <section className="ytasks-section"><h3>Чат</h3>
        {detail.messages.length ? <ol ref={messages} className="ytasks-messages" role="log">{detail.messages.map(message => <li key={message.id} data-own={message.author.id === "owner"} data-question={pendingQuestion && message === last}><div><strong>{message.author.name}</strong> <time dateTime={message.createdAt} title={fullTime(message.createdAt)}>{time(message.createdAt)}</time>{pendingQuestion && message === last ? <small>Ждёт ответа</small> : null}</div><p>{message.text}</p></li>)}</ol> : <p>Нет сообщений</p>}
        {wait ? <div className="ytasks-wait">
          {wait.reason === "Question" ? pendingQuestion ? null : <strong>Ждёт ответа: {wait.text}</strong>
            : <strong>{wait.reason === "AnotherTask" ? <button className="ytasks-text-button" onClick={() => onOpen(wait.dependsOn)}>Ожидание задачи {taskNumber(wait.dependsOn, task.dependsOnShortId)}</button> : "Ожидание до " + fullTime(wait.until)}</strong>}
          {reasons.includes("ClearWait") ? <button className="secondary-button" disabled={action.busy} onClick={() => void submit("ClearWait")}>Снять ожидание</button> : null}
        </div> : null}
        {chat ? <form className="ytasks-chat" onSubmit={event => { event.preventDefault(); void submit("message"); }}>
          <textarea aria-label="Текст сообщения" placeholder="Написать сообщение..." rows={2} value={draft} readOnly={action.busy} onChange={event => setDraft(event.target.value)}
            onKeyDown={event => sendOnEnter(event, () => submit("message"), true)} />
          <button className="primary-button ytasks-accent" disabled={action.busy || !draft.trim()}>Отправить</button>
        </form> : null}
      </section>
      <details className="ytasks-section" onToggle={event => setHistory(event.currentTarget.open)}><summary>История ({detail.events.length})</summary>
        {events.error ? <p role="alert" className="form-error">{events.error}</p> : null}
        <History events={events.data?.events ?? [...detail.events].reverse()} />
        {events.data && events.data.total > events.data.limit ? <div className="ytasks-footer"><button disabled={!historyOffset} onClick={() => setHistoryOffset(Math.max(0, historyOffset - 30))}>Новее</button><button disabled={historyOffset + 30 >= events.data.total} onClick={() => setHistoryOffset(historyOffset + 30)}>Старее</button></div> : null}
      </details>
      {completionActions("bottom")}
      {!review && (allowed.length || blocks.length) ? <form className="ytasks-action" onSubmit={event => { event.preventDefault(); void submit(selected); }}>
        <label>Действие<select value={selected} disabled={action.busy} onChange={event => { setMode(event.target.value); setText(""); setDependency({ id: 0, shortId: 0 }); action.clearError(); }}><option value="">Выбрать</option>{allowed.map(value => <option key={value} value={value}>{actionNames[value]}</option>)}{blocks.length ? <optgroup label="Ожидание">{blocks.map(value => <option key={value} value={value}>{blockNames[value]}</option>)}</optgroup> : null}</select></label>
        {selected === "AnotherTask" ? <label>Номер задачи<TaskNumberInput taskId={dependency.id} shortId={dependency.shortId} change={(id, shortId) => setDependency({ id, shortId })} /></label> : null}
        {selected === "Time" ? <label>Местное время<input required type="datetime-local" value={text} onChange={event => setText(event.target.value)} /></label> : null}
        {selected === "progress" ? <div className="ytasks-progress-fields"><label>Сделано<input type="number" min={0} step={1} value={done} required={total !== ""} onChange={event => setDone(event.target.value)} /></label><label>Всего<input type="number" min={done === "" ? 1 : Math.max(1, Number(done))} step={1} value={total} required={done !== ""} onChange={event => setTotal(event.target.value)} /></label></div> : null}
        {textActions.has(selected) ? <textarea aria-label={selected === "Question" ? "Вопрос" : actionNames[selected]} placeholder={selected === "Question" ? "Ваш вопрос" : actionNames[selected]} required rows={2} value={text} onChange={event => setText(event.target.value)}
          onKeyDown={event => sendOnEnter(event, selected === "cancel" ? undefined : () => event.currentTarget.form?.requestSubmit())} /> : null}
        {selected ? <button className="primary-button ytasks-accent" disabled={action.busy || selected === "AnotherTask" && !dependency.id}>{actionNames[selected] || blockNames[selected]}</button> : null}
      </form> : null}
      {!edit && action.error ? <p role="alert" className="form-error">{action.error}</p> : null}
    </> : null}
    {onBack ? <button className="ytasks-text-button" type="button" onClick={onBack}>К списку задач</button> : null}
  </Dialog>;
}

function History({ events }: { events: TaskEvent[] }) {
  return events.length ? <ol className="ytasks-history">{events.map(event => <li key={event.id}><time dateTime={event.createdAt} title={fullTime(event.createdAt)}>{time(event.createdAt)}</time><span>{event.actor?.name}</span><strong>{historyName(event)}</strong></li>)}</ol> : <p>Нет событий</p>;
}
