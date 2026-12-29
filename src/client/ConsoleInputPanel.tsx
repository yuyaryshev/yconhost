import React, { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ChevronDown, ChevronUp, LockKeyhole, LockKeyholeOpen, Send } from "lucide-react";
import type { ConsoleWriteResult } from "../server/consoleInput.js";
import { requestJson } from "./FolderDialogs.js";
import { blocksDirectInput, panelPaste, unlockDuration } from "./terminalInput.js";

type Panel = { open?: boolean; until: number; startedAt?: string };

export function useInputPanel(id: string, folderOpen: boolean, startedAt?: string) {
  const key = "yconhost-input-panel:" + id;
  const [panels, setPanels] = useState<Record<string, Panel>>({});
  const current = panels[id];
  const saved = localStorage.getItem(key);
  const open = current?.open ?? (saved === null ? folderOpen : saved === "true");
  const until = current && current.startedAt === startedAt ? current.until : 0;
  const unlocked = until > Date.now();
  // xterm's listener lives for the whole run, independent of panel changes.
  const gate = useRef({ open, until });
  gate.current = { open, until };
  function update(open: boolean | undefined, until = 0) {
    setPanels(previous => ({ ...previous, [id]: { open, until, startedAt } }));
  }
  useEffect(() => {
    if (!unlocked) return;
    if (!open) { update(current?.open); return; }
    const timer = window.setTimeout(() => update(current?.open), Math.max(0, until - Date.now()));
    return () => window.clearTimeout(timer);
  }, [id, until, unlocked, open]);
  return {
    open, until, unlocked,
    blocks: (data: string) => blocksDirectInput(gate.current.open, gate.current.until, data),
    toggle() {
      update(!open);
      localStorage.setItem(key, String(!open));
    },
    toggleLock: () => update(current?.open, unlocked ? 0 : Date.now() + unlockDuration)
  };
}

type Draft = { text: string; busy?: boolean; error?: string };

function UnlockTimer({ until }: { until: number }) {
  const [elapsed] = useState(() => Date.now() + unlockDuration - until);
  return <span style={{ animationDuration: unlockDuration + "ms", animationDelay: -elapsed + "ms" }} />;
}

export function ConsoleInputPanel({ id, panel, visible, ready, codex, bracketed, onToggle, dock, background }: {
  dock: HTMLDivElement | null; background: string;
  id: string; panel: ReturnType<typeof useInputPanel>; visible: boolean; ready: boolean;
  codex: boolean; bracketed: () => boolean; onToggle: () => void;
}) {
  // Drafts stay in this page only. A late response belongs to its original tab.
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const pending = useRef(new Set<string>());
  const { text = "", busy, error } = drafts[id] ?? {};
  const save = (draft: Draft) => setDrafts(previous => ({ ...previous, [id]: draft }));
  if (!visible) return null;
  if (!panel.open) return dock && createPortal(
    <div style={{ background }}>
      <button className="input-panel-tab" aria-expanded="false" onClick={onToggle}>
        Поле ввода <ChevronUp size={13} />
      </button>
    </div>, dock);

  const canSend = ready && !busy && !!text.trim();
  async function send() {
    if (!canSend || pending.current.has(id)) return;
    pending.current.add(id);
    save({ text, busy: true });
    const path = "/api/consoles/" + encodeURIComponent(id);
    try {
      if (codex && !/^[!/]/.test(text.trimStart())) {
        const result = await requestJson<ConsoleWriteResult>(path + "/input", "POST", { data: text, waitForUserConfirmation: false });
        if (result.status !== "submitted" && result.status !== "queued") throw new Error(result.message);
        if (result.draftRestored === false) {
          save({ text: "", error: result.message });
          return;
        }
      } else {
        await requestJson(path + "/raw-input", "POST", { data: panelPaste(text, bracketed()) });
      }
      save({ text: "" });
    } catch (reason) {
      save({ text, error: (reason as Error).message });
    } finally {
      pending.current.delete(id);
    }
  }

  const lockTitle = panel.unlocked ? "Двойной щелчок: заблокировать прямой ввод" : "Двойной щелчок: разрешить прямой ввод на 5 минут";
  return <section className="input-panel" aria-label="Поле ввода">
    <div className="input-panel-bar">
      <button className="input-panel-lock" aria-pressed={panel.unlocked} aria-label={lockTitle} title={lockTitle}
        onDoubleClick={panel.toggleLock}>
        {panel.unlocked ? <><LockKeyholeOpen size={15} />
          <UnlockTimer key={panel.until} until={panel.until} />
        </> : <LockKeyhole size={15} />}
      </button>
      <button aria-label="Свернуть поле ввода" aria-expanded="true" title="Свернуть поле ввода" onClick={onToggle}><ChevronDown size={16} /></button>
      <button disabled={!canSend} aria-label="Отправить" title="Отправить (Ctrl+Enter)" onClick={() => void send()}><Send size={15} /></button>
    </div>
    <textarea key={id} aria-label="Текст для консоли" spellCheck={false} value={text} readOnly={busy}
      onChange={event => save({ text: event.target.value })}
      onKeyDown={event => {
        if (event.key !== "Enter" || !event.ctrlKey || event.nativeEvent.isComposing) return;
        event.preventDefault();
        if (!event.repeat) void send();
      }} />
    {error && <div role="alert">{error}</div>}
  </section>;
}
