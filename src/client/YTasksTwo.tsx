import React, { useEffect, useMemo, useState } from "react";
import { Dialog, DialogDismiss, DialogHeading, useDialogStore } from "@ariakit/react";
import {
  ArrowLeftRight, Bell, BellRing, Bot, Check, ChevronDown, ChevronRight, CircleCheck, CircleHelp,
  CirclePause, Clock3, FileText, Folder, GitBranch, History, List, LoaderCircle, MessageCircleQuestion,
  OctagonAlert, Pause, Play, Plus, Search, Send, Terminal, Undo2, UserRound, X, Zap
} from "lucide-react";
import { AcceptActionMenu, alertLabels, deliveryReasons, invoke, useAction, useBoardAlerts, useRead } from "./YTasks.js";
import { acceptanceControl, boardStart, BoardOrder, duration } from "./ytasksBoard.js";
import { inWork } from "./ytasksAlerts.js";
import { conditionText, displayState, groupTasks, isAgent, lanes, placeDrafts, visibilityLabels,
  type Job, type Lane, type Page, type Visibility } from "./ytasksTwoModel.js";
import { DraftEditor, Schedule, validCondition, type LocalDraft } from "./YTasksTwoDraft.js";
import "./ytasksTwo.css";

type BoardProps = {
  dialog: ReturnType<typeof useDialogStore>; alerts: ReturnType<typeof useBoardAlerts>; onOpen: (id: number) => void;
};
type Context = Pick<BoardProps, "onOpen" | "alerts"> & {
  page: Page; now: number; refresh: () => void;
  local: LocalDraft[]; setLocal: React.Dispatch<React.SetStateAction<LocalDraft[]>>;
};

const states: Record<string, [string, typeof Check]> = {
  running: ["В работе", Play], review: ["Готово", CircleCheck], done: ["Принято", Check],
  waiting: ["Ждёт ответа", Pause], failure: ["Заблокировано", OctagonAlert], blocked: ["Заблокировано", OctagonAlert],
  queued: ["В очереди", List], sending: ["Передача", LoaderCircle], condition: ["Ждёт условия", Clock3],
  draft: ["Черновик", CirclePause], cancelled: ["Отменено", X]
};

function Left({ lane, ctx, toggleAsk }: { lane: Lane; ctx: Context; toggleAsk: () => void }) {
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
  const until = job.acceptAt ? Math.max(0, Math.ceil((Date.parse(job.acceptAt) - now) / 1000)) : null;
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
  return <article className="two-card two-job" data-task={job.id} data-state={state}>
    <div className="two-line two-meta">
      <button className="two-id" onClick={() => ctx.onOpen(job.id)}>№{job.id}</button>
      {job.quick && <Zap size={14} aria-label="Быстрое поручение" />}
      <span className="two-actor">{isAgent(job) ? job.reporter.name + " → " : ""}{job.assignee.name}</span>
      <time title={new Date(since).toLocaleString("ru")}>с {boardStart(since, now)} · {duration(since, job.completedAt ? Date.parse(job.completedAt) : now)}</time>
      <span className="two-status">{label} <Icon size={16} /></span>
    </div>
    <div className="two-line">
      <button className="two-title" onClick={() => ctx.onOpen(job.id)}>{job.title}</button>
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
        {accept && <button className="two-icon two-good" aria-label={accept.deadline ? "Отменить приёмку" : accept.label}
          title={accept.deadline ? "Отменить приёмку" : accept.label} disabled={action.busy || until === 0}
          onClick={acceptJob}>{accept.deadline ? <Undo2 /> : <Check />}</button>}
        {canAsk && <button className="two-icon" aria-label="Задать вопрос" title="Задать вопрос" aria-pressed={!!ask} onClick={toggleAsk}><CircleHelp /></button>}
        <AcceptActionMenu task={job} action={action} refresh={refresh} />
      </div>
    </div>}
    {question && <div className="two-question"><MessageCircleQuestion size={17} />{question.text}</div>}
    {!question && answer?.answer && <div className="two-reply"><b>{answer.answer.author.name}:</b> {answer.answer.text}</div>}
    {action.error && <div className="two-error" role="alert">{action.error}</div>}
  </article>;
}

function Correspondence({ lane, finish }: { lane: Lane; finish: () => void }) {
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
    <span className="two-bridge" aria-hidden="true" />
    <div className="two-line"><MessageCircleQuestion size={17} /><b>{incoming ? "Ответ" : "Вопрос"} · {who.name} · №{job.id}</b>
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

const blank = { own: [], agents: [], drafts: [] };
type Group = ReturnType<typeof groupTasks> extends Map<string, infer G> ? G : never;
function Project({ project, group, ctx, matches }: {
  project: string; group: Group; ctx: Context; matches: (job: Job) => boolean;
}) {
  const [collapsed, collapse] = useState(false);
  const [asking, setAsking] = useState(new Set<number>());
  const local = ctx.local.filter(d => d.project === project);
  const [slots, setSlots] = useState(new Map<number, number>());
  const own = lanes(group.own.filter(matches), asking);
  const agents = lanes(group.agents.filter(matches), asking);
  const left = [...own, ...agents];
  const fixed = local.map(d => ({ ...d, job: undefined as Job | undefined }));
  const drafts = group.drafts.filter(matches).sort((a, b) => a.id - b.id);
  const end = Math.max(left.length, ...local.map(d => d.slot + 1));
  const remote = drafts.map((job, i) => ({
    key: "draft:" + job.id, slot: slots.get(job.id) ?? end + i, job
  }));
  const positions = placeDrafts(left, [...fixed, ...remote]);
  const canCreate = ctx.page.allowedActions.includes("create");
  function toggle(id: number, open: boolean) {
    const next = new Set(asking);
    if (open) next.add(id); else next.delete(id);
    setAsking(next);
  }
  function add(slot: number) {
    ctx.setLocal(prev => [...prev, { project, slot, key: "ytasks2.manual." + crypto.randomUUID() }]);
  }
  function remove(key: string) {
    sessionStorage.removeItem(key);
    ctx.setLocal(rows => rows.filter(d => d.key !== key));
  }
  function position(i: number) {
    const gridRow = i + 1 + Number(agents.length > 0 && i >= own.length);
    return { gridRow, order: gridRow };
  }
  return <section className="two-project" data-project={project}>
    <button className="two-fold" aria-expanded={!collapsed} onClick={() => collapse(!collapsed)}>
      {collapsed ? <ChevronRight size={17} /> : <ChevronDown size={17} />}<Folder size={16} />{project || "Без проекта"}
      <small>{left.length + drafts.length + local.length}</small>
    </button>
    <div className="two-grid" hidden={collapsed}>
      {agents.length > 0 && <div className="two-agents" style={{ gridRow: own.length + 1, order: own.length + 1 }}><Bot size={17} /> Задачи агентов <small>{agents.length}</small></div>}
      {left.map((lane, i) => {
        const { job, question, ask } = lane;
        const link = question?.blocking ? "blocking" : question || ask ? "question" : undefined;
        return <div className="two-pair" data-link={link} key={job.id + ":" + (question?.id ?? "main")} style={position(i)}>
          <Left lane={lane} ctx={ctx} toggleAsk={() => toggle(job.id, !asking.has(job.id))} />
          {link && <Correspondence lane={lane} finish={() => { if (ask) toggle(job.id, false); ctx.refresh(); }} />}
        </div>;
      })}
      {[...fixed, ...remote].map(({ key, job, slot }) =>
        <div className="two-right" key={key} style={position(positions.positions.get(key)!)}>
          <DraftEditor job={job} localKey={job ? undefined : key} project={project} actors={ctx.page.actors} now={ctx.now} refresh={ctx.refresh}
            remove={() => remove(key)}
            created={id => {
              setSlots(prev => new Map(prev).set(id, slot));
              remove(key);
              ctx.refresh();
            }} />
        </div>)}
      {canCreate && positions.blanks.map(i => <button key={"blank:" + i} className="two-blank" style={position(i)}
        onClick={() => add(i)}><Plus size={18} />Новая задача</button>)}
    </div>
  </section>;
}

const poll = (page: Page) => page.tasks.some(job => job.dispatchAt || job.acceptAt) ? 650 : 2000;
export function YTasksTwo({ dialog, alerts, onOpen }: BoardProps) {
  const open = dialog.useState("open");
  const [version, bump] = useState(0);
  const [mode, setMode] = useState<Visibility>("issues");
  const [local, setLocal] = useState<LocalDraft[]>(() => JSON.parse(sessionStorage.getItem("ytasks2.slots") ?? "[]"));
  useEffect(() => sessionStorage.setItem("ytasks2.slots", JSON.stringify(local)), [local]);
  const [history, setHistory] = useState(false);
  const [project, select] = useState<string | null>(null);
  const [created, create] = useState<string[]>([]);
  const [newName, name] = useState<string>();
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
  const groups = groupTasks(data?.tasks ?? [], mode);
  const names = new Set([...groups.keys(), ...created, ...local.map(d => d.project), ...(project === null ? [] : [project])]);
  if (!names.size) names.add("");
  const query = search?.trim().toLowerCase();
  const matches = (task: Job) => !query || [task.title, task.description, task.assignee.name, task.reporter.name, "№" + task.id,
    ...(task.questions ?? []).map(q => q.text)].some(s => s?.toLowerCase().includes(query));
  const ctx = data && { page: data, alerts, onOpen, now, local, setLocal, refresh: () => bump(v => v + 1) };
  return <Dialog store={dialog} className="ytasks-two" backdrop={<div className="backdrop two-backdrop" />}>
    <header className="two-head">
      <DialogHeading render={<h2 />}><span>Y</span> YTasks 2</DialogHeading>
      <div className="two-filter"><Folder size={18} />
        <select aria-label="Проект" value={project ?? "*"} onChange={e => select(e.target.value === "*" ? null : e.target.value)}>
          <option value="*">Все проекты</option>
          {[...new Set([...names, ...data?.projects ?? []])].map(p => <option key={p} value={p}>{p || "Без проекта"}</option>)}
        </select>
        <button className="two-icon" title="Новый проект" aria-label="Новый проект" onClick={() => name(newName === undefined ? "" : undefined)}><Plus /></button>
      </div>
      {newName !== undefined && <div className="two-line"><input placeholder="Название проекта" autoFocus value={newName} onChange={e => name(e.target.value)} />
        <button className="two-icon" aria-label="Добавить проект" title="Добавить проект" disabled={!newName.trim()} onClick={() => {
          create([...created, newName.trim()]); select(newName.trim()); name(undefined);
        }}><Check /></button></div>}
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
      <div className="two-columns"><div><Terminal />Исполнитель</div><div><UserRound />Постановщик <small>Я</small></div></div>
      {ctx && [...names].map(p => <div key={p} hidden={project !== null && project !== p}>
        <Project project={p} group={groups.get(p) ?? blank} ctx={ctx} matches={matches} />
      </div>)}
    </div>
  </Dialog>;
}
