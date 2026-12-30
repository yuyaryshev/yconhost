import React, { useEffect, useRef, useState } from "react";
import { Menu, MenuButton, MenuItem, MenuProvider } from "@ariakit/react";
import { ChevronDown, File, FolderOpen, Globe, Terminal, Trash2 } from "lucide-react";
import type { TaskRow } from "../shared/ytasks.js";
import { resultItems, type ProjectActions, type ResultAction } from "../shared/ytasksResultActions.js";

type Source = { taskId: number; expectedRevision: number; index: number }
  | { consoleId: string; id?: string; removeId?: string };

async function request<T>(source: Source, signal?: AbortSignal): Promise<T> {
  const response = await fetch("/api/ytasks/result-actions", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(source), signal
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error?.message || "Действие недоступно");
  return data;
}

function Target({ item }: { item: ResultAction }) {
  const Icon = item.kind === "command" ? Terminal : item.kind === "url" ? Globe : File;
  const value = item.kind === "command" ? [item.command, ...(item.args ?? []).map(arg => JSON.stringify(arg))].join(" ")
    : item.kind === "url" ? item.url : item.path;
  return <>
    <Icon size={17} />
    <span><bdi>{item.label}</bdi>
      <code dir="ltr">{value}</code>
      {item.kind === "command" && item.cwd && <code dir="ltr">cwd: {item.cwd}</code>}
    </span>
  </>;
}

type EntriesProps = { task: TaskRow } | { consoleId: string; registry: ProjectActions; update: (r: ProjectActions) => void };

export function ResultEntries(props: EntriesProps) {
  const [message, setMessage] = useState("");
  const [failed, setFailed] = useState(false);
  const busy = useRef(false);
  const items = "task" in props ? resultItems(props.task) : props.registry.items;
  async function run(source: Source, item: ResultAction) {
    if (busy.current) return;
    const remove = "removeId" in source;
    if (remove && !window.confirm("Убрать «" + item.label + "» из меню проекта? В задаче материал останется.")) return;
    busy.current = true;
    setFailed(false);
    setMessage(remove ? "Удаление…" : "Открытие…");
    try {
      if (remove && "update" in props) props.update(await request<ProjectActions>(source));
      else await request(source);
      setMessage(remove ? "Удалено из меню" : (item.kind === "command" ? "Запущено: " : "Открытие запрошено: ") + item.label);
    } catch (e) {
      setFailed(true);
      setMessage((e as Error).message);
    } finally {
      // Absorb the second click of a double click without retrying a launch.
      setTimeout(() => { busy.current = false; }, 400);
    }
  }
  return <>
    <div className="ytasks-materials-title">{"task" in props ? "Материалы результата" : "Действия проекта"}</div>
    {items.map((item, index) => {
      const source = "task" in props
        ? { taskId: props.task.id, expectedRevision: props.task.revision, index }
        : { consoleId: props.consoleId, id: props.registry.items[index].id };
      return <div className="ytasks-material" key={"id" in source ? source.id : index}>
        <MenuItem hideOnClick={false} onClick={() => void run(source, item)}><Target item={item} /></MenuItem>
        {"consoleId" in props && <MenuItem hideOnClick={false} className="ytasks-remove-material"
          title="Удалить из меню проекта" aria-label={"Удалить из меню: " + item.label}
          onClick={() => void run({ consoleId: props.consoleId, removeId: props.registry.items[index].id }, item)}>
          <Trash2 size={16} />
        </MenuItem>}
      </div>;
    })}
    {!items.length && <div className="ytasks-material-status">Нет сохранённых действий</div>}
    {message && <div className="ytasks-material-status" role={failed ? "alert" : "status"}>{message}</div>}
  </>;
}

export function ProjectActionsMenu({ consoleId }: { consoleId: string }) {
  const [open, setOpen] = useState(false);
  const [data, setData] = useState<ProjectActions>();
  const [error, setError] = useState("");
  useEffect(() => {
    if (!open) return;
    const ctrl = new AbortController();
    request<ProjectActions>({ consoleId }, ctrl.signal).then(result => {
      if (!ctrl.signal.aborted) setData(result);
    }).catch(e => { if (!ctrl.signal.aborted) setError(e.message); });
    return () => ctrl.abort();
  }, [open, consoleId]);
  return <MenuProvider open={open} setOpen={value => { setOpen(value); setData(undefined); setError(""); }} placement="bottom-start">
    <MenuButton className="ytasks-project-actions" title="Действия проекта">
      <FolderOpen size={15} />Действия проекта<ChevronDown size={14} />
    </MenuButton>
    <Menu portal gutter={4} className="ytasks-accept-menu ytasks-materials" unmountOnHide>
      {data ? <ResultEntries consoleId={consoleId} registry={data} update={setData} />
        : <div className="ytasks-material-status" role={error ? "alert" : "status"}>{error || "Загрузка…"}</div>}
    </Menu>
  </MenuProvider>;
}
