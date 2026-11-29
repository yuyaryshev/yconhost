import React, { useRef, useState } from "react";
import { expandPinnedText, pinnedDisplayParts } from "./pinnedText.js";
import { pinnedActionRevision, type PinnedAction } from "../shared/pinnedActions.js";

export function PinnedText({ consoleId, cwd, text, variables }: { consoleId: string; cwd: string; text?: string; variables?: Record<string, string> }) {
  const [status, setStatus] = useState("");
  const [failed, setFailed] = useState(false);
  const [launching, setLaunching] = useState(false);
  const [actionStatus, setActionStatus] = useState<{ index: number; message: string; failed: boolean }>();
  const busy = useRef(false);
  if (!text?.trim()) return null;
  async function copy(path: string) {
    try {
      await navigator.clipboard.writeText(path);
      setFailed(false); setStatus("Скопировано");
    } catch { setFailed(true); setStatus("Нет доступа к буферу обмена."); }
  }
  async function launch(action: PinnedAction) {
    if (busy.current) return;
    busy.current = true;
    setLaunching(true);
    setActionStatus({ index: action.index, message: "Запуск…", failed: false });
    try {
      const revision = await pinnedActionRevision(text!, variables, cwd);
      const response = await fetch(`/api/consoles/${encodeURIComponent(consoleId)}/pinned-actions`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ index: action.index, revision })
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error ?? "Не удалось запустить программу");
      setActionStatus({ index: action.index, message: "Запущено", failed: false });
    } catch (error) {
      setActionStatus({ index: action.index, message: error instanceof Error ? error.message : String(error), failed: true });
    } finally { busy.current = false; setLaunching(false); }
  }
  return <section className="pinned-text" aria-label="Закреплённый текст">
    <div className="pinned-text-content">{pinnedDisplayParts(text, variables).map((part, index) => part.kind === "text" ? <React.Fragment key={index}>{part.text}</React.Fragment> :
      part.kind === "exec" ? <React.Fragment key={index}><button type="button" className="pinned-path" title={expandPinnedText(part.action.command, variables)} disabled={launching} onClick={() => void launch(part.action)}>{part.text}</button>{actionStatus?.index === part.action.index && <span className={`pinned-action-status${actionStatus.failed ? " failed" : ""}`} role="status">{actionStatus.message}</span>}</React.Fragment> :
      part.kind === "url" ? <a key={index} href={part.text} target="_blank" rel="noopener noreferrer">{part.text}</a> :
        <button key={index} type="button" className="pinned-path" title="Копировать путь" onClick={() => void copy(part.text)}>{part.text}</button>)}</div>
    <div className={`pinned-text-status${failed ? " failed" : ""}`} role="status" aria-live="polite">{status}</div>
  </section>;
}
