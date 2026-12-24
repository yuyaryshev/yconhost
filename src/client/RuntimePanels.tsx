import React, { useEffect, useRef, useState } from "react";
import { Button, Dialog, DialogDismiss, DialogHeading, useDialogStore } from "@ariakit/react";
import { providerIds, type AgentConfiguration, type AgentRun, type ControlActionRequest, type ControlBinding, type ControlView, type PanelAction, type ProviderId } from "../shared/agentRuntime.js";
import { isTempProject, TEMP_PROJECT } from "../shared/consoleProjects.js";
import { requestJson } from "./FolderDialogs.js";

type DialogStore = ReturnType<typeof useDialogStore>;
function requestIdFor(ref: React.MutableRefObject<{ key: string; id: string } | undefined>, payload: unknown): string {
  const key = JSON.stringify(payload);
  if (ref.current?.key !== key) ref.current = { key, id: crypto.randomUUID() };
  return ref.current.id;
}

export function ExternalControlPanel({ consoleId }: { consoleId: string }) {
  const [view, setView] = useState<ControlView>();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [selected, setSelected] = useState<{ binding: ControlBinding; action: PanelAction; requestId: string }>();
  const [text, setText] = useState("");
  const [lastRequest, setLastRequest] = useState<string>();
  const [now, setNow] = useState(Date.now());
  const attempts = useRef(new Map<string, { requestId: string; clickedAt?: string }>());
  const busy = useRef(false);
  const ownerRevision = useRef(0);
  const dialog = useDialogStore();
  const path = `/api/consoles/${encodeURIComponent(consoleId)}/control`;
  const refresh = () => requestJson<ControlView>(path);
  useEffect(() => {
    let stopped = false; let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      const revision = ownerRevision.current;
      try { const value = await refresh(); if (!stopped && !busy.current && revision === ownerRevision.current) setView(value); } catch { /* Existing terminals remain usable during an API outage. */ }
      if (!stopped) setNow(Date.now());
      if (!stopped) timer = setTimeout(() => void poll(), 500);
    }
    void poll(); return () => { stopped = true; clearTimeout(timer); };
  }, [consoleId]);
  const binding = view?.binding;
  const visible = Boolean(binding && Date.parse(binding.expiresAt) > now);
  const current = selected && visible && binding?.panel && binding.id === selected.binding.id && binding.runId === selected.binding.runId && binding.revision === selected.binding.revision;
  const latest = view?.requests.find(request => request.id === lastRequest);
  async function submit(target: ControlBinding, action: PanelAction, requestId: string, input?: string) {
    if (busy.current) return;
    busy.current = true; setPending(true); setError("");
    try {
      const key = `${target.id}:${target.revision}:${action.id}`;
      const attempt = attempts.current.get(key) ?? { requestId };
      attempt.clickedAt ??= new Date().toISOString(); attempts.current.set(key, attempt);
      const result = await requestJson<ControlActionRequest>(`${path}/actions`, "POST", { runId: target.runId, controlId: target.id, revision: target.revision, actionId: action.id, requestId, clickedAt: attempt.clickedAt, ...(action.dialog ? { text: input ?? "" } : {}) });
      setLastRequest(result.id); attempts.current.delete(`${target.id}:${target.revision}:${action.id}`); setView(await refresh()); dialog.hide(); setSelected(undefined);
    } catch (reason) { setError((reason as Error).message); }
    finally { busy.current = false; setPending(false); }
  }
  async function changeConnection(action: "disconnect" | "allow-reconnect", body: { controlId: string; runId?: string }) {
    if (busy.current) return;
    busy.current = true; setPending(true); setError(""); ownerRevision.current++;
    try {
      setView(await requestJson<ControlView>(`${path}/${action}`, "POST", body));
      setSelected(undefined); dialog.hide();
    } catch (reason) { setError((reason as Error).message); }
    finally { ownerRevision.current++; busy.current = false; setPending(false); }
  }
  const disconnected = view?.disconnected;
  return <>
    {visible && binding ? <section className="external-control" aria-label="Внешнее управление">
      <div className="external-control-text"><strong>Управляет: {binding.serviceId}</strong>{binding.panel?.text ? <span>{binding.panel.text}</span> : null}</div>
      <div className="external-control-actions">{binding.panel?.actions.map(action => <button key={action.id} disabled={pending} onClick={() => {
        const key = `${binding.id}:${binding.revision}:${action.id}`;
        const requestId = attempts.current.get(key)?.requestId || crypto.randomUUID();
        if (!attempts.current.has(key)) attempts.current.set(key, { requestId }); setError("");
        if (action.dialog) { setSelected({ binding, action, requestId }); setText(action.dialog.text ?? ""); dialog.show(); }
        else void submit(binding, action, requestId);
      }}>{action.label}</button>)}<button type="button" disabled={pending} onClick={() => void changeConnection("disconnect", { controlId: binding.id, runId: binding.runId })}>Отключить</button></div>
    </section> : null}
    {disconnected ? <div className="external-control-disconnected"><span role="status">Подключение отключено: {disconnected.serviceId}</span><button type="button" className="secondary-button" disabled={pending} onClick={() => void changeConnection("allow-reconnect", { controlId: disconnected.controlId })}>Разрешить подключение</button></div> : null}
    {lastRequest ? <div className="runtime-action-status" role="status">{latest ? latest.message || ({ pending: "Ожидает доставки", accepted: "Принято сервисом", completed: "Выполнено", rejected: "Отклонено" }[latest.status]) : "Окно доставки завершено"}</div> : null}
    {error && !selected ? <div className="runtime-error" role="alert">{error}</div> : null}
    <Dialog store={dialog} className="dialog runtime-dialog" backdrop={<div className="backdrop" />}>
      <DialogHeading className="dialog-title">{selected?.action.dialog?.title}</DialogHeading>
      <form onSubmit={event => { event.preventDefault(); if (selected && current) void submit(selected.binding, selected.action, selected.requestId, text); }}>
        <textarea aria-label="Текст действия" rows={5} maxLength={8192} required={selected?.action.dialog?.required} value={text} onChange={event => setText(event.target.value)} />
        {!current ? <p className="form-error" role="alert">Панель изменилась или истекла</p> : null}
        {error ? <p className="form-error" role="alert">{error}</p> : null}
        <div className="dialog-actions"><DialogDismiss type="button" className="secondary-button" disabled={pending}>Cancel</DialogDismiss><Button type="submit" className="primary-button" disabled={pending || !current}>OK</Button></div>
      </form>
    </Dialog>
  </>;
}

export function AgentCreateDialog({ dialog, onCreated }: { dialog: DialogStore; onCreated: (id: string) => Promise<void> }) {
  const [name, setName] = useState(""); const [cwd, setCwd] = useState(""); const [project, setProject] = useState("");
  const [tags, setTags] = useState("");
  const [persistent, setPersistent] = useState(false); const [error, setError] = useState(""); const [busy, setBusy] = useState(false);
  const temporary = isTempProject(project.trim() || TEMP_PROJECT);
  const attempt = useRef<{ key: string; id: string } | undefined>(undefined);
  return <Dialog store={dialog} className="dialog runtime-dialog" backdrop={<div className="backdrop" />}>
    <DialogHeading className="dialog-title">New LLM console</DialogHeading>
    <form onSubmit={event => { event.preventDefault(); setBusy(true); setError("");
      const payload = { name, cwd, project, persistent: !temporary && persistent, tags: tags.split("\n") };
      void requestJson<{ id: string }>("/api/runtime/consoles", "POST", { ...payload, requestId: requestIdFor(attempt, payload) })
        .then(async result => { await onCreated(result.id); attempt.current = undefined; dialog.hide(); }).catch(reason => setError(reason.message)).finally(() => setBusy(false)); }}>
      <fieldset disabled={busy} className="runtime-form"><label>Name<input required value={name} onChange={event => setName(event.target.value)} /></label>
        <label>Working directory<input required value={cwd} onChange={event => setCwd(event.target.value)} /></label>
        <label>Project<input placeholder={TEMP_PROJECT} value={project} onChange={event => setProject(event.target.value)} /></label>
        <label>Tags (one per line)<textarea rows={2} value={tags} onChange={event => setTags(event.target.value)} /></label>
        <label className="checkbox-label"><input type="checkbox" disabled={temporary} checked={!temporary && persistent} onChange={event => setPersistent(event.target.checked)} />Persistent</label></fieldset>
      {error ? <p className="form-error" role="alert">{error}</p> : null}
      <div className="dialog-actions"><DialogDismiss type="button" className="secondary-button">Cancel</DialogDismiss><Button type="submit" className="primary-button" disabled={busy}>Create</Button></div>
    </form>
  </Dialog>;
}

export function AgentConsoleControls({ consoleId, onChanged, processActive }: { consoleId: string; onChanged: () => Promise<void>; processActive: boolean }) {
  const [run, setRun] = useState<AgentRun>(); const [config, setConfig] = useState<AgentConfiguration>();
  const [provider, setProvider] = useState<ProviderId | "">(""); const [model, setModel] = useState(""); const [account, setAccount] = useState("");
  const [input, setInput] = useState(""); const [resume, setResume] = useState(true); const [busy, setBusy] = useState(false); const [error, setError] = useState("");
  const attempt = useRef<{ key: string; id: string } | undefined>(undefined);
  useEffect(() => { let stopped = false; requestJson<AgentConfiguration>("/api/runtime/catalog").then(value => { if (!stopped) setConfig(value); }).catch(reason => { if (!stopped) setError(reason.message); }); return () => { stopped = true; }; }, []);
  useEffect(() => {
    let stopped = false; let timer: ReturnType<typeof setTimeout>;
    async function poll() { try { const result = await requestJson<{ console?: { run?: AgentRun } }>(`/api/runtime/consoles/${consoleId}`); if (!stopped) setRun(result.console?.run); } catch (reason) { if (!stopped) setError((reason as Error).message); } if (!stopped) timer = setTimeout(() => void poll(), 700); }
    void poll(); return () => { stopped = true; clearTimeout(timer); };
  }, [consoleId]);
  const selected = provider || config?.principal.provider;
  const defaults = provider ? config?.defaults[provider] : config?.principal;
  const active = run && ["starting", "running", "unknown"].includes(run.status);
  async function start() {
    setBusy(true); setError("");
    try {
      const launch = {
        ...(provider ? { provider } : {}), ...(model ? { model } : {}), ...(account ? { account } : {}), input: selected === "jev" ? JSON.parse(input) : input,
        ...(resume && run && run.selection.provider === selected && ["codex", "claude"].includes(selected || "") && (!account || account === run.selection.account) ? { sessionRef: run.sessionRef } : {}) };
      const result = await requestJson<AgentRun>(`/api/runtime/consoles/${consoleId}/runs`, "POST", { requestId: requestIdFor(attempt, launch), launch });
      setRun(result); setInput(""); attempt.current = undefined; await onChanged();
    } catch (reason) { setError((reason as Error).message); } finally { setBusy(false); }
  }
  return <section className="agent-console-controls" aria-label="LLM execution">
    <form onSubmit={event => { event.preventDefault(); void start(); }}>
      <div className="runtime-selection"><label>Provider<select disabled={busy || Boolean(active)} value={provider} onChange={event => { setProvider(event.target.value as ProviderId | ""); setModel(""); setAccount(""); }}><option value="">Principal default</option>{providerIds.map(id => <option key={id}>{id}</option>)}</select></label>
        <label>Model<input disabled={busy || Boolean(active)} value={model} placeholder={defaults?.model || "Model required"} onChange={event => setModel(event.target.value)} /></label>
        <label>Account<select disabled={busy || Boolean(active)} value={account} onChange={event => setAccount(event.target.value)}><option value="">{defaults?.account || "Default"}</option>{config?.accounts.filter(item => item.provider === selected).map(item => <option key={item.id}>{item.id}</option>)}</select></label></div>
      <textarea aria-label="LLM input" rows={4} required value={input} onChange={event => setInput(event.target.value)} disabled={busy} />
      <div className="runtime-run-actions"><label className="checkbox-label"><input type="checkbox" checked={resume} onChange={event => setResume(event.target.checked)} disabled={busy || Boolean(active)} />Resume session</label>
        <span role="status">{run?.status || "idle"}{active ? " · live input unavailable" : ""}</span>
        <button type="submit" disabled={busy || Boolean(active) || !config}>Run</button>
        {active ? <button type="button" disabled={busy} onClick={() => { setBusy(true); void requestJson(`/api/runtime/runs/${run!.id}/stop`, "POST", { requestId: crypto.randomUUID() }).then(onChanged).catch(reason => setError(reason.message)).finally(() => setBusy(false)); }}>Stop</button> : null}
      </div>
      {error || run?.error ? <p className="form-error" role="alert">{error || run?.error}</p> : null}
    </form>
    {!processActive && run?.result !== undefined ? <pre className="runtime-final-output" aria-label="LLM result">{run.result}</pre> : null}
  </section>;
}

export function RuntimeSettingsDialog({ dialog }: { dialog: DialogStore }) {
  const [draft, setDraft] = useState<AgentConfiguration>(); const [busy, setBusy] = useState(false); const [error, setError] = useState("");
  useEffect(() => { let disposed = false; requestJson<AgentConfiguration>("/api/runtime/catalog").then(value => { if (!disposed) setDraft({ defaults: value.defaults, principal: value.principal, accounts: value.accounts }); }).catch(reason => { if (!disposed) setError(reason.message); }); return () => { disposed = true; }; }, []);
  const update = (change: (value: AgentConfiguration) => void) => setDraft(value => { if (!value) return value; const next = structuredClone(value); change(next); return next; });
  return <Dialog store={dialog} className="dialog preferences-dialog runtime-settings runtime-dialog" backdrop={<div className="backdrop" />}>
    <DialogHeading className="dialog-title">LLM runtime settings</DialogHeading>
    <form onSubmit={event => { event.preventDefault(); if (!draft) return; setBusy(true); setError(""); void requestJson("/api/runtime/configuration", "PUT", draft).then(() => dialog.hide()).catch(reason => setError(reason.message)).finally(() => setBusy(false)); }}>
      {draft ? <fieldset disabled={busy} className="runtime-form"><h3>Principal default</h3><div className="runtime-selection">
        <label>Provider<select value={draft.principal.provider} onChange={event => update(next => { const provider = event.target.value as ProviderId; next.principal = { provider, ...next.defaults[provider] }; })}>{providerIds.map(id => <option key={id}>{id}</option>)}</select></label>
        <label>Model<input required value={draft.principal.model} onChange={event => update(next => { next.principal.model = event.target.value; })} /></label>
        <label>Account<select value={draft.principal.account} onChange={event => update(next => { next.principal.account = event.target.value; })}>{draft.accounts.filter(account => account.provider === draft.principal.provider).map(account => <option key={account.id}>{account.id}</option>)}</select></label>
        <label>Effort<select value={draft.principal.reasoningEffort ?? ""} onChange={event => update(next => { next.principal.reasoningEffort = event.target.value || undefined; })}><option value="">Default</option>{["minimal", "low", "medium", "high", "xhigh"].map(id => <option key={id}>{id}</option>)}</select></label></div>
        <h3>Category defaults</h3>{providerIds.map(provider => <div key={provider} className="runtime-selection"><label>{provider}<input aria-label={`${provider} default model`} value={draft.defaults[provider].model} onChange={event => update(next => { next.defaults[provider].model = event.target.value; })} /></label>
          <label>Account<select aria-label={`${provider} default account`} value={draft.defaults[provider].account} onChange={event => update(next => { next.defaults[provider].account = event.target.value; })}>{draft.accounts.filter(account => account.provider === provider).map(account => <option key={account.id}>{account.id}</option>)}</select></label>
          <label>Effort<select aria-label={`${provider} default effort`} value={draft.defaults[provider].reasoningEffort ?? ""} onChange={event => update(next => { next.defaults[provider].reasoningEffort = event.target.value || undefined; })}><option value="">Default</option>{["minimal", "low", "medium", "high", "xhigh"].map(id => <option key={id}>{id}</option>)}</select></label></div>)}
        <h3>Accounts</h3>{draft.accounts.map((account, index) => <div className="runtime-account" key={index}>
          <div className="runtime-selection"><label>Provider<select value={account.provider} onChange={event => update(next => { next.accounts[index].provider = event.target.value as ProviderId; })}>{providerIds.map(id => <option key={id}>{id}</option>)}</select></label>
            <label>Profile<input required value={account.id} onChange={event => update(next => { next.accounts[index].id = event.target.value; })} /></label></div>
          {(account.provider === "claude" ? ["home", "executable", "mcpConfigFile"] as const : account.provider === "codex" ? ["home", "executable"] as const : account.provider === "ollama" ? ["endpoint"] as const : ["credentialFile", "endpoint"] as const).map(field => <label key={field}>{field}<input value={account[field] ?? ""} onChange={event => update(next => { next.accounts[index][field] = event.target.value || undefined; })} /></label>)}
          <button type="button" onClick={() => update(next => { next.accounts.splice(index, 1); })}>Remove account</button>
        </div>)}<button type="button" onClick={() => update(next => { next.accounts.push({ provider: "codex", id: `profile-${next.accounts.length + 1}` }); })}>Add account</button>
      </fieldset> : null}
      {error ? <p className="form-error" role="alert">{error}</p> : null}
      <div className="dialog-actions"><DialogDismiss type="button" className="secondary-button">Cancel</DialogDismiss><Button type="submit" className="primary-button" disabled={!draft || busy}>Save</Button></div>
    </form>
  </Dialog>;
}
