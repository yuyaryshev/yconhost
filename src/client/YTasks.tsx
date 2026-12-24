import React, { useEffect, useRef, useState } from "react";
import { Dialog, DialogDismiss, DialogHeading, useDialogStore } from "@ariakit/react";
import type { TaskActor, TaskBoard, TaskDetail, TaskEvent, TaskHistory, TaskInbox, TaskOccupancy, TaskRow } from "../shared/ytasks.js";
import "./ytasks.css";

type Store = ReturnType<typeof useDialogStore>;
type Payload = Record<string, unknown>;
const boardGroups = [["ordinary", "Codexes"], ["lite", "Symcode Lite"]] as const;
const statuses: Record<string, string> = { queued: "\u25f7", running: "\u25d4", waiting: "?", review: "\u25c7", done: "\u2713", cancelled: "\u00d7", blocked: "!" };
const occupancyLabels: Record<TaskOccupancy, string> = { sleeping: "Спит", free: "Свободен", busy: "Занят", unknown: "Занятость неизвестна" };
const actionNames: Record<string, string> = { claim: "Взять задачу", progress: "Обновить прогресс", message: "Сообщение", question: "Задать вопрос", answer: "Ответить", correct: "Уточнить задачу", submit: "Сдать результат", accept: "Принять", return: "Вернуть на доработку", cancel: "Отменить задачу" };
const textActions = new Set(["message", "question", "answer", "correct", "submit", "return", "cancel"]);

async function invoke<T>(verb: "read" | "act", body: Payload, signal?: AbortSignal): Promise<T> {
  const response = await fetch(`/api/ytasks/${verb}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal });
  const value = await response.json();
  if (!response.ok) throw new Error(value.error?.message || (typeof value.error === "string" ? value.error : `YTasks: HTTP ${response.status}`));
  return value as T;
}

function useRead<T>(body: Payload | null, version = 0, period = 1800) {
  const key = body ? JSON.stringify(body) : "";
  const [state, setState] = useState<{ key: string; data?: T; error?: string }>({ key: "" });
  useEffect(() => {
    if (!key) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const data = await invoke<T>("read", JSON.parse(key), controller.signal);
        if (!controller.signal.aborted) setState({ key, data });
      } catch (error) {
        if (!controller.signal.aborted) setState(previous => ({ key, data: previous.key === key ? previous.data : undefined, error: (error as Error).message }));
      } finally { if (!controller.signal.aborted) timer = setTimeout(() => void poll(), period); }
    };
    void poll();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [key, version, period]);
  return state.key === key ? state : { key };
}

function useAction() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const inFlight = useRef(false);
  const attempt = useRef<{ payload: string; id: string } | undefined>(undefined);
  async function send<T = TaskDetail>(payload: Payload): Promise<T | undefined> {
    if (inFlight.current) return;
    inFlight.current = true; setBusy(true); setError("");
    const key = JSON.stringify(payload);
    if (attempt.current?.payload !== key) attempt.current = { payload: key, id: crypto.randomUUID() };
    try {
      const result = await invoke<T>("act", { ...payload, requestId: attempt.current.id });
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
function Status({ task }: { task: TaskRow }) {
  return <span className="ytasks-status" data-status={task.status}><span aria-hidden="true">{statuses[task.status] ?? "\u2022"}</span>{task.statusLabel}</span>;
}

export function YTasksRecent({ consoleId, onOpen }: { consoleId: string; onOpen: (id: number) => void }) {
  const { data, error } = useRead<TaskBoard>({ view: "board", consoleId, limit: 3 }, 0, 2500);
  const [occupancy, setOccupancy] = useState<TaskOccupancy>("unknown");
  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    setOccupancy("unknown");
    const poll = async () => {
      try {
        const response = await fetch(`/api/ytasks/consoles/${encodeURIComponent(consoleId)}/occupancy`, { signal: controller.signal });
        if (!response.ok) throw new Error();
        const value = await response.json();
        if (!controller.signal.aborted) setOccupancy(Object.hasOwn(occupancyLabels, value.occupancy) ? value.occupancy : "unknown");
      } catch { if (!controller.signal.aborted) setOccupancy("unknown"); }
      if (!controller.signal.aborted) timer = setTimeout(() => void poll(), 2500);
    };
    void poll(); return () => { controller.abort(); clearTimeout(timer); };
  }, [consoleId]);
  return <section className="ytasks-recent" aria-label="Последние задачи исполнителя">
    <div className="ytasks-occupancy" role="status" data-occupancy={occupancy}><i aria-hidden="true" />{occupancyLabels[occupancy]}</div>
    {data?.tasks.slice(0, 3).map(task => <button key={task.id} type="button" className="ytasks-recent-row" data-status={task.status} onClick={() => onOpen(task.id)}><Status task={task} /><span title={task.title}>{task.title}</span></button>)}
    {error ? <small role="status">Нет связи с YTasks</small> : data && !data.tasks.length ? <small>Нет задач</small> : null}
  </section>;
}

export function YTasksBoard({ dialog, onOpen, onConsole }: { dialog: Store; onOpen: (id: number) => void; onConsole: (id: string) => void }) {
  const open = dialog.useState("open");
  const [q, setQ] = useState(""); const [debounced, setDebounced] = useState("");
  const [project, setProject] = useState(""); const [status, setStatus] = useState(""); const [assigneeId, setAssignee] = useState("");
  const [offset, setOffset] = useState(0); const [collapsed, setCollapsed] = useState<string[]>([]);
  const [creating, setCreating] = useState(false); const [version, setVersion] = useState(0);
  const [showInbox, setShowInbox] = useState(false); const [inboxOffset, setInboxOffset] = useState(0);
  const [title, setTitle] = useState(""); const [description, setDescription] = useState(""); const [newProject, setNewProject] = useState(""); const [assignee, setNewAssignee] = useState("owner");
  const action = useAction();
  useEffect(() => { const timer = setTimeout(() => { setOffset(0); setDebounced(q.trim()); }, 220); return () => clearTimeout(timer); }, [q]);
  const { data, error } = useRead<TaskBoard>(open && !showInbox ? { view: "board", offset, limit: 50, ...(debounced ? { q: debounced } : {}), ...(project ? { project } : {}), ...(status ? { status } : {}), ...(assigneeId ? { assigneeId } : {}) } : null, version);
  const inbox = useRead<TaskInbox>(open && showInbox ? { view: "inbox", limit: 30, offset: inboxOffset } : null, version);
  const [facets, setFacets] = useState<Pick<TaskBoard, "actors" | "projects" | "statuses">>();
  useEffect(() => { if (data) setFacets({ actors: data.actors, projects: data.projects, statuses: data.statuses }); }, [data]);
  const options = data ?? facets;
  const setFilter = (value: string, setter: (value: string) => void) => { setter(value); setOffset(0); };
  return <Dialog store={dialog} className="dialog ytasks-dialog ytasks-board" backdrop={<div className="backdrop" />}>
    <div className="ytasks-title"><DialogHeading className="dialog-title">YTasks <span>{showInbox ? "Уведомления" : "Все задачи"}</span></DialogHeading><button className="secondary-button" onClick={() => { setShowInbox(value => !value); action.clearError(); }}>{showInbox ? "Все задачи" : "Уведомления"}</button><DialogDismiss className="icon-button" aria-label="Закрыть доску">&times;</DialogDismiss></div>
    {showInbox ? <>
      {inbox.error || action.error ? <p role="alert" className="form-error">{inbox.error || action.error}</p> : !inbox.data ? <p role="status">Загрузка...</p> : null}
      <ol className="ytasks-notifications">{inbox.data?.items.map(item => <li key={item.id}><button className="ytasks-title-link" onClick={() => onOpen(item.taskId)}><span>#{item.taskId}</span>{item.text}</button><time dateTime={item.createdAt} title={fullTime(item.createdAt)}>{time(item.createdAt)}</time>{item.readAt ? <small>Прочитано</small> : <button className="secondary-button" disabled={action.busy} onClick={() => void action.send<{ ok: true }>({ action: "ack", notificationId: item.id }).then(result => { if (result) setVersion(value => value + 1); })}>Отметить прочитанным</button>}</li>)}</ol>
      {inbox.data && !inbox.data.items.length ? <p>Нет уведомлений</p> : null}
      {inbox.data && inbox.data.total > inbox.data.limit ? <div className="ytasks-footer"><button disabled={!inboxOffset} onClick={() => setInboxOffset(Math.max(0, inboxOffset - 30))}>Новее</button><button disabled={inboxOffset + 30 >= inbox.data.total} onClick={() => setInboxOffset(inboxOffset + 30)}>Старее</button></div> : null}
    </> : <>
    <div className="ytasks-filters">
      <input type="search" aria-label="Поиск задач" placeholder="Поиск задач" value={q} onChange={event => setQ(event.target.value)} />
      <select aria-label="Проект" value={project} onChange={event => setFilter(event.target.value, setProject)}><option value="">Все проекты</option>{options?.projects.map(item => <option key={item}>{item}</option>)}</select>
      <select aria-label="Статус" value={status} onChange={event => setFilter(event.target.value, setStatus)}><option value="">Все статусы</option>{options?.statuses.map(item => <option value={item.id} key={item.id}>{item.label}</option>)}</select>
      <select aria-label="Исполнитель" value={assigneeId} onChange={event => setFilter(event.target.value, setAssignee)}><option value="">Все исполнители</option>{options?.actors.map(actor => <option key={actor.id} value={actor.id}>{actor.name}</option>)}</select>
      {data?.allowedActions.includes("create") ? <button className="secondary-button ytasks-accent" onClick={() => { action.clearError(); setCreating(value => !value); }}>+ Новая задача</button> : null}
    </div>
    {creating && data?.allowedActions.includes("create") ? <form className="ytasks-create" aria-label="Новая задача" onSubmit={event => {
      event.preventDefault(); if (!title.trim() || !assignee) return;
      void action.send({ action: "create", title: title.trim(), description, ...(newProject.trim() ? { project: newProject.trim() } : {}), assigneeId: assignee }).then(result => {
        if (!result) return;
        setCreating(false); setTitle(""); setDescription(""); setNewProject(""); setVersion(value => value + 1); onOpen(result.task.id);
      });
    }}>
      <label>Название<input value={title} onChange={event => setTitle(event.target.value)} required /></label>
      <label>Проект<input value={newProject} onChange={event => setNewProject(event.target.value)} /></label>
      <label>Исполнитель<select value={assignee} onChange={event => setNewAssignee(event.target.value)} required>{data.actors.filter(actor => actor.id !== "symcode_lite").map(actor => <option key={actor.id} value={actor.id}>{actor.name}</option>)}</select></label>
      <label className="ytasks-create-description">Описание<textarea rows={2} value={description} onChange={event => setDescription(event.target.value)} /></label>
      <div className="dialog-actions"><button className="secondary-button" type="button" onClick={() => setCreating(false)}>Отмена</button><button className="primary-button" disabled={action.busy}>Создать</button></div>
      {action.error ? <p role="alert" className="form-error">{action.error}</p> : null}
    </form> : null}
    {error ? <p className="form-error" role="alert">{error}</p> : !data ? <p role="status">Загрузка...</p> : null}
    {data ? <>
      <div className="ytasks-table-scroll"><table className="ytasks-table"><thead><tr><th>Задача</th><th>Проект</th><th>Постановщик</th><th>Исполнитель</th><th>Статус</th><th aria-sort="descending">Обновлено ↓</th></tr></thead>
        {boardGroups.map(([type, label]) => {
          const rows = data.tasks.filter(row => row.type === type);
          const hidden = collapsed.includes(type);
          return <tbody key={type}><tr className="ytasks-group"><th colSpan={6} scope="rowgroup"><button aria-expanded={!hidden} onClick={() => setCollapsed(current => hidden ? current.filter(value => value !== type) : [...current, type])}>{hidden ? "›" : "⌄"} {label} <small>({rows.length})</small></button></th></tr>
            {!hidden ? rows.map(task => <tr key={task.id} data-status={task.status}><td><button className="ytasks-title-link" onClick={() => onOpen(task.id)}><span>#{task.id}</span>{task.title}</button></td><td>{task.project || "—"}</td><td>{task.reporter.name}</td><td><ActorLink actor={task.assignee} onConsole={onConsole} /></td><td><Status task={task} /></td><td><time dateTime={task.updatedAt} title={fullTime(task.updatedAt)}>{time(task.updatedAt)}</time></td></tr>) : null}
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

export function YTasksCard({ dialog, taskId, onConsole, onBack }: { dialog: Store; taskId: number; onConsole: (id: string) => void; onBack?: () => void }) {
  const open = dialog.useState("open");
  const [version, setVersion] = useState(0); const [updated, setUpdated] = useState<TaskDetail>();
  const [mode, setMode] = useState(""); const [text, setText] = useState("");
  const [replyTo, setReply] = useState(0); const [blocking, setBlocking] = useState(true);
  const [done, setDone] = useState(""); const [total, setTotal] = useState("");
  const [history, setHistory] = useState(false); const [historyOffset, setHistoryOffset] = useState(0);
  const read = useRead<TaskDetail>(open ? { view: "task", taskId } : null, version);
  const events = useRead<TaskHistory>(open && history ? { view: "history", taskId, limit: 30, offset: historyOffset } : null, version);
  const detail = updated && (!read.data || updated.task.revision > read.data.task.revision) ? updated : read.data;
  const action = useAction();
  const task = detail?.task;
  const allowed = task?.type === "ordinary" && !read.error ? task.allowedActions.filter(value => Object.hasOwn(actionNames, value)) : [];
  const selected = allowed.includes(mode) ? mode : allowed.includes("message") ? "message" : "";
  const questions = detail?.messages.filter(item => item.kind === "question" && !item.answered && item.author.id !== "owner") ?? [];
  const link = task?.type === "lite" ? safeUrl(task.url) : undefined;
  function submit() {
    if (!task || !selected || textActions.has(selected) && !text.trim() || selected === "answer" && !replyTo || selected === "progress" && !text.trim()) return;
    const fields: Payload = textActions.has(selected) ? { text: text.trim() } : {};
    if (selected === "answer") fields.replyTo = replyTo;
    if (selected === "question") fields.blocking = blocking;
    if (selected === "progress") fields.progress = { summary: text.trim(), ...(done !== "" && total !== "" ? { done: Number(done), total: Number(total) } : {}) };
    void action.send({ ...fields, action: selected, taskId, expectedRevision: task.revision }).then(result => {
      setVersion(value => value + 1);
      if (result) { setUpdated(result); setText(""); setMode(""); setReply(0); setDone(""); setTotal(""); }
    });
  }
  return <Dialog store={dialog} className="dialog ytasks-dialog ytasks-card" backdrop={<div className="backdrop" />}>
    <div className="ytasks-title"><DialogHeading className="dialog-title"><span>#{taskId}</span>{task?.title ?? "Задача"}</DialogHeading>{task ? <Status task={task} /> : null}<DialogDismiss className="icon-button" aria-label="Закрыть задачу">&times;</DialogDismiss></div>
    {read.error ? <p role="alert" className="form-error">{read.error}</p> : !task ? <p role="status">Загрузка...</p> : null}
    {task && detail ? <>
      <dl className="ytasks-facts"><div><dt>Проект</dt><dd>{task.project || "—"}</dd></div><div><dt>Постановщик</dt><dd>{task.reporter.name}</dd></div><div><dt>Исполнитель</dt><dd><ActorLink actor={task.assignee} onConsole={onConsole} /></dd></div></dl>
      {task.phase || link ? <div className="ytasks-lite">{task.phase ? <span>{task.phase}</span> : null}{link ? <a href={link} target="_blank" rel="noopener noreferrer">Открыть в Symcode Lite</a> : null}</div> : null}
      <section className="ytasks-section"><h3>Описание</h3><p>{task.description || "—"}</p></section>
      <section className="ytasks-section"><h3>Прогресс {task.progress?.done != null && task.progress.total != null ? <small>{task.progress.done} из {task.progress.total}</small> : null}</h3>
        {task.progress ? <>{task.progress.done != null && task.progress.total && task.progress.total > 0 ? <progress aria-label="Прогресс задачи" value={task.progress.done} max={task.progress.total} /> : null}<p>{task.progress.summary}</p>
          {task.progress.steps?.length ? <ul className="ytasks-steps">{task.progress.steps.map((step, index) => <li key={index} data-done={step.done}><span aria-label={step.done ? "Выполнено" : "Не выполнено"}>{step.done ? "✓" : "○"}</span>{step.title}</li>)}</ul> : null}</> : <p>Нет отчёта</p>}
        {task.result ? <><h4>Результат</h4><p>{task.result}</p></> : null}
      </section>
      <section className="ytasks-section"><h3>Переписка</h3>{detail.messages.length ? <ol className="ytasks-messages">{detail.messages.map(message => <li key={message.id}><div><strong>{message.author.name}</strong> <time dateTime={message.createdAt} title={fullTime(message.createdAt)}>{time(message.createdAt)}</time>{message.blocking && !message.answered ? <small>Ждёт ответа</small> : null}</div><p>{message.text}</p></li>)}</ol> : <p>Нет сообщений</p>}</section>
      <details className="ytasks-section" onToggle={event => setHistory(event.currentTarget.open)}><summary>История ({detail.events.length})</summary>
        {events.error ? <p role="alert" className="form-error">{events.error}</p> : null}
        <History events={events.data?.events ?? [...detail.events].reverse()} />
        {events.data && events.data.total > events.data.limit ? <div className="ytasks-footer"><button disabled={!historyOffset} onClick={() => setHistoryOffset(Math.max(0, historyOffset - 30))}>Новее</button><button disabled={historyOffset + 30 >= events.data.total} onClick={() => setHistoryOffset(historyOffset + 30)}>Старее</button></div> : null}
      </details>
      {allowed.length ? <form className="ytasks-action" onSubmit={event => { event.preventDefault(); submit(); }}>
        <label>Действие<select value={selected} onChange={event => { setMode(event.target.value); action.clearError(); }}><option value="" disabled>Выбрать</option>{allowed.map(value => <option key={value} value={value}>{actionNames[value]}</option>)}</select></label>
        {selected === "answer" ? <label>Вопрос<select required value={replyTo} onChange={event => setReply(Number(event.target.value))}><option value={0}>Выбрать вопрос</option>{questions.map(question => <option value={question.id} key={question.id}>{question.text}</option>)}</select></label> : null}
        {selected === "question" ? <label className="checkbox-label"><input type="checkbox" checked={blocking} onChange={event => setBlocking(event.target.checked)} />Блокирует работу</label> : null}
        {selected === "progress" ? <div className="ytasks-progress-fields"><label>Сделано<input type="number" min={0} step={1} value={done} required={total !== ""} onChange={event => setDone(event.target.value)} /></label><label>Всего<input type="number" min={done === "" ? 1 : Math.max(1, Number(done))} step={1} value={total} required={done !== ""} onChange={event => setTotal(event.target.value)} /></label></div> : null}
        {textActions.has(selected) || selected === "progress" ? <textarea aria-label={selected === "progress" ? "Отчёт о прогрессе" : "Текст сообщения"} placeholder={selected === "progress" ? "Отчёт о прогрессе" : "Написать сообщение..."} required rows={2} value={text} onChange={event => setText(event.target.value)} /> : null}
        <button className="primary-button ytasks-accent" disabled={!selected || action.busy}>{selected === "message" ? "Отправить" : actionNames[selected] || "Применить"}</button>
      </form> : null}
      {action.error ? <p role="alert" className="form-error">{action.error}</p> : null}
    </> : null}
    {onBack ? <button className="ytasks-text-button" type="button" onClick={onBack}>К списку задач</button> : null}
  </Dialog>;
}

function History({ events }: { events: TaskEvent[] }) {
  return events.length ? <ol className="ytasks-history">{events.map(event => <li key={event.id}><time dateTime={event.createdAt} title={fullTime(event.createdAt)}>{time(event.createdAt)}</time><span>{event.actor?.name}</span><strong>{actionNames[event.kind] ?? event.kind}</strong></li>)}</ol> : <p>Нет событий</p>;
}
