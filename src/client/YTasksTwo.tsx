import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Dialog, DialogDismiss, DialogHeading, useDialogStore } from "@ariakit/react";
import {
  ArrowLeftRight, Bell, BellRing, Bot, Check, ChevronDown, ChevronRight, CircleCheck, CircleHelp,
  CirclePause, Clock3, FileText, Folder, GitBranch, History, List, LoaderCircle, MessageCircleQuestion,
  OctagonAlert, Pause, Play, Search, Send, Undo2, X, Zap
} from "lucide-react";
import { AcceptActionMenu, alertLabels, deliveryReasons, invoke, useAction, useBoardAlerts, useRead } from "./YTasks.js";
import { acceptanceControl, boardStart, BoardOrder, duration } from "./ytasksBoard.js";
import { inWork } from "./ytasksAlerts.js";
import { stackLayout, conditionText, displayState, groupTasks, lanes, visibilityLabels,
  type Job, type Lane, type Page, type Visibility } from "./ytasksTwoModel.js";
import { DraftEditor, Schedule, validCondition } from "./YTasksTwoDraft.js";
import "./ytasksTwo.css";

type BoardProps = {
  dialog: ReturnType<typeof useDialogStore>; alerts: ReturnType<typeof useBoardAlerts>; onOpen: (id: number) => void;
};
type Context = Pick<BoardProps, "onOpen" | "alerts"> & {
  page: Page; now: number; refresh: () => void;
  rememberCategory: (id: string, active: boolean) => void;
};

const states: Record<string, [string, typeof Check]> = {
  running: ["В работе", Play], review: ["Готово", CircleCheck], done: ["Принято", Check],
  waiting: ["Ждёт ответа", Pause], failure: ["Заблокировано", OctagonAlert], blocked: ["Заблокировано", OctagonAlert],
  queued: ["В очереди", List], sending: ["Передача", LoaderCircle], condition: ["Ждёт условия", Clock3],
  draft: ["Черновик", CirclePause], cancelled: ["Отменено", X]
};

function Left({ lane, ctx, toggleAsk, follow }: { lane: Lane; ctx: Context; toggleAsk: () => void; follow?: () => void }) {
  const { job, question, ask } = lane;
  const { now, alerts, page, refresh } = ctx;
  const action = useAction();
  const state = displayState(job);
  const [label, Icon] = states[state] ?? [job.statusLabel, Clock3];
  const since = job.startedAt || job.createdAt;
  const accept = acceptanceControl(job);
  const watch = alerts.watches[job.id];
  const mode = watch?.mode ?? "off";
  const canAsk = job.allowedActions.includes("ask") && !job.acceptAt;
  const until = job.acceptAt ? Math.max(0, Math.ceil((Date.parse(job.acceptAt) - Date.now()) / 1000)) : null;
  const reason = job.deliveryReason || (job.deliveryFailure && (deliveryReasons[job.deliveryFailure.code] || job.deliveryFailure.code))
    || job.chatgpt?.detail;
  const wait = job.blockedBy;
  const note = job.startPending && job.startCondition ? conditionText(job.startCondition, page.actors)
    : wait?.reason === "Time" ? conditionText({ kind: "time", until: wait.until }, page.actors)
    : wait?.reason === "AnotherTask" ? "Зависит от №" + wait.dependsOn : undefined;
  const answer = job.questions?.filter(q => q.author.id === "owner" && q.answer).at(-1);
  const review = job.status === "review";
  const [schedule, configure] = useState<Job["startCondition"]>();
  const canSchedule = job.status === "queued" && job.allowedActions.includes("setStartCondition");
  async function acceptJob() {
    if (!accept) return;
    await action.send({ action: accept.action, taskId: job.id, expectedRevision: job.revision });
    refresh();
  }
  const check = accept && <button className="two-icon two-good" aria-label={accept.deadline ? "Отменить приёмку" : accept.label}
    title={accept.deadline ? "Отменить приёмку" : accept.label} disabled={action.busy || until === 0}
    onClick={acceptJob}>{accept.deadline ? <Undo2 /> : <Check />}</button>;
  return <article className="two-card two-job" data-task={job.id} data-state={state}>
    <div className="two-line two-meta">
      <button className="two-id" onClick={() => ctx.onOpen(job.id)}>№{job.id}</button>
      {job.quick && <Zap size={14} aria-label="Быстрое поручение" />}
      <span className="two-actor"><span>от:</span> {job.reporter.name}</span>
      <time title={new Date(since).toLocaleString("ru")}>с {boardStart(since, now)} · {duration(since, job.completedAt ? Date.parse(job.completedAt) : now)}</time>
      <span className="two-status">{label} <Icon size={16} /></span>
    </div>
    <div className="two-line">
      <button className="two-title" onClick={() => ctx.onOpen(job.id)}>{job.title || job.description?.slice(0, 120) || "Задача №" + job.id}</button>
      {canSchedule && <button className="two-icon" aria-label="Изменить условие запуска" title="Изменить условие запуска"
        onClick={() => configure(schedule === undefined ? job.startCondition ?? null : undefined)}><GitBranch /></button>}
      {(inWork(job.status) || watch) && <button className="two-icon two-bell" data-mode={mode} aria-label={alertLabels[mode][0]} title={alertLabels[mode][1]}
        onClick={() => alerts.cycle(job.id, page.cursor)}>{watch ? <BellRing /> : <Bell />}</button>}
    </div>
    {canSchedule && schedule !== undefined && <div className="two-line">
      <Schedule value={schedule} actors={page.actors} change={configure} />
      <button className="two-icon" title="Сохранить условие" aria-label="Сохранить условие" disabled={action.busy || !validCondition(schedule)}
        onClick={async () => {
          if (await action.send({ action: "setStartCondition", taskId: job.id, expectedRevision: job.revision, startCondition: schedule })) configure(undefined);
          refresh();
        }}><Check /></button>
    </div>}
    {note && <div className="two-condition">{note}</div>}
    {reason && <div className={state === "failure" ? "two-error" : "two-muted"}>{reason}</div>}
    {!question && wait?.reason === "Question" && <div className="two-error">{wait.text}</div>}
    {(review || accept || canAsk || job.acceptAt) && <div className="two-line two-actions">
      {until !== null ? <span className="two-good"><Clock3 size={15} /> Принятие через {until} с</span>
        : review && job.result ? <button className="two-result" onClick={() => ctx.onOpen(job.id)} title={job.result}><FileText size={15} /><span>{job.result}</span></button> : null}
      <div className="two-tools">
        {!review && check}
        {canAsk && <button className="two-icon" aria-label="Задать вопрос" title="Задать вопрос" aria-pressed={!!ask} onClick={toggleAsk}><CircleHelp /></button>}
        <AcceptActionMenu task={job} action={action} refresh={refresh} />
      </div>
    </div>}
    {review && (check || follow) && <div className="two-review-tools">
      {check}
      {follow && <button type="button" className="two-follow" title="Новое поручение в продолжение"
        aria-label={"Продолжить: " + job.title} onClick={follow}><span /></button>}
    </div>}
    {question && <div className="two-question"><MessageCircleQuestion size={17} />{question.text}</div>}
    {!question && answer?.answer && <div className="two-reply"><b>{answer.answer.author.name}:</b> {answer.answer.text}</div>}
    {action.error && <div className="two-error" role="alert">{action.error}</div>}
  </article>;
}

function Correspondence({ lane, finish, onOpen }: { lane: Lane; finish: () => void; onOpen: (id: number) => void }) {
  const { job, question } = lane;
  const key = "ytasks2.reply." + job.id + "." + (question?.id ?? "ask");
  const [text, setText] = useState(() => sessionStorage.getItem(key) ?? "");
  const action = useAction();
  const incoming = question?.allowedActions.includes("answerQuestion");
  const editable = !question || incoming;
  const who = incoming && question ? question.author : question?.recipient ?? job.assignee;
  async function send() {
    if (!editable || !text.trim()) return;
    const result = await action.send({ taskId: job.id, expectedRevision: job.revision, text,
      ...(question ? { action: "answerQuestion", questionId: question.id } : { action: "ask" }) });
    if (result) { sessionStorage.removeItem(key); setText(""); finish(); }
  }
  return <section className="two-card two-linked" data-for={job.id} data-question={question?.id}>
    <div className="two-line"><MessageCircleQuestion size={17} /><b>{incoming ? "Ответ" : "Вопрос"} · {who.name} · <button className="two-id" onClick={() => onOpen(job.id)}>№{job.id}</button></b>
      {!question && <button className="two-icon two-push" title="Закрыть вопрос" aria-label="Закрыть вопрос" onClick={() => { sessionStorage.removeItem(key); finish(); }}><X /></button>}</div>
    {editable ? <>
      <textarea autoFocus={!question} value={text} disabled={action.busy} aria-label={incoming ? "Ответ" : "Вопрос"} maxLength={16384}
        placeholder={incoming ? "Написать ответ…" : "Задать вопрос…"} onChange={e => { setText(e.target.value); sessionStorage.setItem(key, e.target.value); }} />
      <button className="two-icon two-push" title="Отправить" aria-label={incoming ? "Отправить ответ" : "Отправить вопрос"}
        disabled={!text.trim() || action.busy} onClick={send}><Send /></button>
    </> : <span className="two-muted">Ожидается ответ · {question.recipient.name}</span>}
    {action.error && <span className="two-error" role="alert">{action.error}</span>}
  </section>;
}

// Measure actual card heights: resizing the window or typing in an editor can
// change the alignment without any board data changing. Keep editors mounted.
function useStackAlignment(signature: string, collapsed: boolean) {
  const grid = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const root = grid.current;
    if (!root || collapsed) return;
    const [leftStack, rightStack] = Array.from(root.children);
    const left = Array.from(leftStack.children) as HTMLElement[];
    const right = Array.from(rightStack.children) as HTMLElement[];
    const measure = (el: HTMLElement) => ({ el, link: el.dataset.anchor, height: el.getBoundingClientRect().height });
    function align() {
      const tasks = left.map(measure), drafts = right.map(measure);
      const layout = stackLayout(tasks, drafts, parseFloat(getComputedStyle(leftStack).rowGap));
      for (const item of [...tasks, ...drafts]) {
        const pos = layout.get(item);
        item.el.style.setProperty("--offset", (pos?.margin ?? 0) + "px");
        item.el.style.setProperty("--stack-order", String(pos?.order ?? 0));
      }
    }
    align();
    const observer = new ResizeObserver(align);
    for (const card of [...left, ...right]) observer.observe(card);
    return () => observer.disconnect();
  }, [signature, collapsed]);
  return grid;
}

function Category({ id, name, jobs, ctx, canCreate }: {
  id: string; name: string; jobs: Job[]; ctx: Context; canCreate: boolean;
}) {
  const [collapsed, collapse] = useState(false);
  const [asking, setAsking] = useState(new Set<number>());
  const drafts = jobs.filter(job => job.status === "draft" && job.type === "ordinary");
  const left = lanes(jobs.filter(job => !drafts.includes(job)), asking);
  const prefix = "ytasks2.compose." + id + ".";
  // Storage enumeration order is unspecified. The original single-editor
  // keys end in the task ID; additional editors have a sequence suffix.
  const sequence = (key: string) => Number(key.slice(prefix.length).split(":")[1] ?? 0);
  const [continuations, setContinuations] = useState(() => new Map(Object.keys(sessionStorage)
    .filter(key => key.startsWith(prefix) && key !== prefix + "0")
    .sort((a, b) => sequence(a) - sequence(b))
    .map(key => [key, Number(key.slice(prefix.length).split(":")[0])])));
  function follow(review: number) {
    setContinuations(prev => {
      const next = 1 + Math.max(0, ...Array.from(prev.keys(), sequence));
      return new Map(prev).set(prefix + review + ":" + next, review);
    });
    ctx.rememberCategory(id, true);
  }
  function toggle(jobId: number, open: boolean) {
    const next = new Set(asking);
    if (open) next.add(jobId); else next.delete(jobId);
    setAsking(next);
  }
  function editor(localKey?: string, review?: number, job?: Job) {
    return <DraftEditor key={localKey ?? "draft:" + job!.id} job={job} localKey={localKey} review={review} assigneeId={id}
      reviewTitle={review ? jobs.find(task => task.id === review)?.title : undefined}
      actors={ctx.page.actors} now={ctx.now} refresh={ctx.refresh} onOpen={ctx.onOpen}
      keep={() => ctx.rememberCategory(id, true)}
      clear={() => {
        if (localKey) sessionStorage.removeItem(localKey);
        if (!Object.keys(sessionStorage).some(key => key.startsWith(prefix))) ctx.rememberCategory(id, false);
        if (review && localKey) setContinuations(prev => { const next = new Map(prev); next.delete(localKey); return next; });
      }} />;
  }
  const pending = new Map(continuations);
  const pairs = left.map((lane, i) => {
    const { job, question, ask } = lane;
    const key = job.id + ":" + (question?.id ?? "main");
    const children: React.ReactNode[] = [];
    if (question || ask) children.push(<Correspondence key="reply" lane={lane} onOpen={ctx.onOpen}
      finish={() => { if (ask) toggle(job.id, false); ctx.refresh(); }} />);
    for (const [localKey, review] of pending) if (review === job.id) {
      children.push(editor(localKey, review));
      pending.delete(localKey);
    }
    const link = question?.blocking ? "blocking" : question || ask ? "question" : children.length ? "follow" : undefined;
    return { key, lane, link, children, order: i * 2 };
  });
  const grid = useStackAlignment(JSON.stringify([pairs.map(p => [p.key, p.link]), drafts.map(t => t.id), [...pending.keys()], canCreate]), collapsed);
  return <section className="two-project" data-category={id}>
    <button className="two-fold" aria-expanded={!collapsed} onClick={() => collapse(!collapsed)}>
      {collapsed ? <ChevronRight size={17} /> : <ChevronDown size={17} />}<Folder size={16} />{name}
      <small>{jobs.length}</small>
    </button>
    <div className="two-grid" ref={grid} hidden={collapsed}>
      <div className="two-stack">
        {pairs.map(({ key, lane, link, order }) =>
          <div className="two-pair" key={key} data-link={link} data-anchor={link && key} style={{ "--mobile": order } as React.CSSProperties}>
            <Left lane={lane} ctx={ctx} toggleAsk={() => toggle(lane.job.id, !asking.has(lane.job.id))}
              follow={canCreate ? () => follow(lane.job.id) : undefined} />
          </div>)}
      </div>
      <div className="two-stack">
        {canCreate && <div className="two-right" key="new">{editor(prefix + "0")}</div>}
        {drafts.map(job => <div className="two-right" key={"draft:" + job.id}>{editor(undefined, undefined, job)}</div>)}
        {pairs.map(({ key, link, children, order }) => link &&
          <div className="two-right two-related" key={key} data-anchor={key} data-link={link} style={{ "--mobile": order + 1 } as React.CSSProperties}>
            <span className="two-bridge" aria-hidden="true" />{children}
          </div>)}
        {Array.from(pending, ([key, review]) => <div className="two-right" key={key}>{editor(key, review)}</div>)}
      </div>
    </div>
  </section>;
}

const poll = (page: Page) => page.tasks.some(job => job.dispatchAt || job.acceptAt) ? 650 : 2000;
export function YTasksTwo({ dialog, alerts, onOpen }: BoardProps) {
  const open = dialog.useState("open");
  const [version, bump] = useState(0);
  const [mode, setMode] = useState<Visibility>("all");
  const [history, setHistory] = useState(false);
  const [category, select] = useState("");
  const [expanded, expand] = useState(() => new Set(["ordinary", "lite"]));
  const [kept, keep] = useState(() => new Set(Object.keys(sessionStorage)
    .filter(key => key.startsWith("ytasks2.compose.")).map(key => key.slice("ytasks2.compose.".length, key.lastIndexOf(".")))));
  const [search, searchFor] = useState<string>();
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!open) return;
    const ticker = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(ticker);
  }, [open]);
  const order = useMemo(() => new BoardOrder(), [open]);
  const read = React.useCallback(async (body: Record<string, unknown>, signal: AbortSignal) => {
    const ids = [...order.ids];
    const part = (offset: number) => invoke<Page>("read", { ...body, orderIds: ids, offset, limit: 200 }, signal);
    const page = await part(0);
    for (let offset = page.limit; offset < page.total; offset += page.limit) {
      const next = await part(offset);
      page.tasks.push(...next.tasks);
    }
    page.tasks = [...new Map(page.tasks.map(t => [t.id, t])).values()];
    if (!signal.aborted) order.remember(page);
    return page;
  }, [order]);
  const { data, error } = useRead<Page>(open ? { view: "board", doneMode: history ? "all" : "hide" } : null, version, poll, true, read);
  const query = search?.trim().toLowerCase();
  const matches = (task: Job) => !query || [task.title, task.description, task.project, task.assignee.name, task.reporter.name, "№" + task.id,
    ...(task.questions ?? []).map(q => q.text)].some(s => s?.toLowerCase().includes(query));
  const groups = groupTasks(data?.tasks.filter(matches) ?? [], mode, order);
  const choices = new Map(data?.actors.filter(a => a.id !== "symcode_lite").map(a => [a.id, a.name]));
  const names = new Map(choices);
  for (const type of ["ordinary", "lite"] as const) {
    for (const [key, rows] of groups[type]) names.set(key, rows[0].assignee.name);
  }
  for (const key of [...kept, category]) {
    if (choices.has(key) && !groups.ordinary.has(key) && !query) groups.ordinary.set(key, []);
  }
  const ctx = data && { page: data, alerts, onOpen, now, refresh: () => bump(v => v + 1),
    rememberCategory: (id: string, active: boolean) => keep(prev => {
      if (prev.has(id) === active) return prev;
      const next = new Set(prev);
      if (active) next.add(id); else next.delete(id);
      return next;
    }) };
  return <Dialog store={dialog} className="ytasks-two" backdrop={<div className="backdrop two-backdrop" />}>
    <header className="two-head">
      <DialogHeading render={<h2 />}><span>Y</span> YTasks 2</DialogHeading>
      <div className="two-filter"><Folder size={18} />
        <select aria-label="Категория" value={category} onChange={e => select(e.target.value)}>
          <option value="">Все категории</option>
          {Array.from(names, ([key, label]) => <option key={key} value={key}>{label}</option>)}
        </select>
      </div>
      <button className="two-mode" onClick={() => setMode(mode === "issues" ? "all" : mode === "all" ? "none" : "issues")}>
        <Bot size={18} />Задачи агентов <span>{visibilityLabels[mode]}</span><ArrowLeftRight size={15} /></button>
      {search !== undefined && <input type="search" autoFocus value={search} aria-label="Поиск" placeholder="Поиск" onChange={e => searchFor(e.target.value)} />}
      <button className="two-icon" title="Поиск задач" aria-label="Поиск задач" aria-pressed={search !== undefined}
        onClick={() => searchFor(search === undefined ? "" : undefined)}><Search /></button>
      <button className="two-icon" title="Показать завершённые" aria-label="Показать завершённые" aria-pressed={history}
        onClick={() => setHistory(!history)}><History /></button>
      <DialogDismiss className="two-icon" aria-label="Закрыть доску" title="Закрыть доску"><X /></DialogDismiss>
    </header>
    {error && <div className="two-error" role="alert">{error}</div>}
    <div className="two-content">
      {ctx && (["ordinary", "lite"] as const).map(type => {
        const rows = Array.from(groups[type]).filter(([key]) => !category || key === category);
        const shown = expanded.has(type);
        return <section key={type} data-section={type}>
          <button className="two-fold two-section" aria-expanded={shown} onClick={() => {
            const next = new Set(expanded);
            if (shown) next.delete(type); else next.add(type);
            expand(next);
          }}>
            {shown ? <ChevronDown size={18} /> : <ChevronRight size={18} />}
            {type === "ordinary" ? "Codexes" : "Symcode Lite"}
            <small>{rows.reduce((n, [, tasks]) => n + tasks.length, 0)}</small>
          </button>
          <div hidden={!shown}>{rows.map(([key, jobs]) =>
            <Category key={key} id={key} name={names.get(key)!} jobs={jobs} ctx={ctx}
              canCreate={type === "ordinary" && choices.has(key) && ctx.page.allowedActions.includes("create")} />
          )}</div>
        </section>;
      })}
    </div>
  </Dialog>;
}
