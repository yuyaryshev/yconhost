import { useEffect, useState } from "react";

export type TaskUpdate = { id: number; taskId: number; shortId?: number | null; status: string; createdAt: string };
export type UpdatePage = { cursor: number; update?: TaskUpdate };
type Watch = { mode: "once" | "repeat"; after: number; started?: number; next?: number; shortId?: number | null };
type Watches = Record<number, Watch>;

const key = "yconsole.ytasks.alerts.v1";
const interval = 5 * 60_000;
export const repeatDuration = 60 * 60_000;
export const inWork = (status: string) => status === "queued" || status === "running";

export function cycleAlert(watches: Watches, id: number, cursor: number) {
  const watch = watches[id];
  if (!watch) watches[id] = { mode: "once", after: cursor };
  else if (watch.mode === "once" && watch.started === undefined) watch.mode = "repeat";
  else delete watches[id];
}

function cursorOf(watches: Watches) {
  return Math.min(...Object.values(watches).filter(w => w.started === undefined).map(w => w.after));
}

// Each subscription starts at the cursor of the displayed row, not the next board refresh.
export function consumeUpdate(watches: Watches, event: TaskUpdate) {
  for (const [id, watch] of Object.entries(watches)) {
    if (watch.started !== undefined || event.id <= watch.after) continue;
    watch.after = event.id;
    if (+id !== event.taskId || !event.status || inWork(event.status)) continue;
    watch.started = Date.parse(event.createdAt);
    watch.shortId = event.shortId;
    watch.next = 0;
  }
}

export function playDue(watches: Watches, now: number, ding: () => boolean) {
  for (const [id, watch] of Object.entries(watches)) {
    if (watch.started === undefined || watch.next === undefined || watch.next > now) continue;
    const age = Math.max(0, now - watch.started);
    if (watch.mode === "repeat" && age >= repeatDuration) {
      delete watches[+id];
    } else if (ding()) {
      if (watch.mode === "once") delete watches[+id];
      // Missed ticks after a suspended tab never turn into a burst of sounds.
      else watch.next = watch.started + (Math.floor(age / interval) + 1) * interval;
    }
  }
}

function load(): Watches {
  try {
    const data: Watches = JSON.parse(localStorage.getItem(key) ?? "{}");
    return Object.fromEntries(Object.entries(data).filter(([id, w]) =>
      Number.isSafeInteger(+id) && Number.isSafeInteger(w?.after) && (w.mode === "once" || w.mode === "repeat")));
  } catch { return {}; }
}

// A short struck bell, with upper partials decaying faster than the fundamental.
function bell(audio: AudioContext) {
  const start = audio.currentTime;
  for (const [frequency, level, length] of [[1100, .21, 1.15], [2790, .08, .58], [4030, .035, .27]]) {
    const tone = audio.createOscillator();
    const gain = audio.createGain();
    tone.frequency.value = frequency;
    gain.gain.setValueAtTime(0, start);
    gain.gain.linearRampToValueAtTime(level, start + .004);
    gain.gain.exponentialRampToValueAtTime(.0001, start + length);
    tone.connect(gain).connect(audio.destination);
    tone.start(start);
    tone.stop(start + length);
  }
}

export function useTaskAlerts(read: (after: number, signal: AbortSignal) => Promise<UpdatePage>) {
  const [watches, setWatches] = useState(load);
  const [audio, setAudio] = useState<AudioContext>();
  const cursor = cursorOf(watches);
  const active = Object.keys(watches).length > 0;

  // Always reread inside the lock, including when multiple tabs wake for the same tick.
  function change(edit: (state: Watches) => void) {
    return navigator.locks.request(key, () => {
      const state = load();
      const before = JSON.stringify(state);
      edit(state);
      const after = JSON.stringify(state);
      if (before !== after) {
        localStorage.setItem(key, after);
        setWatches(state);
      }
    });
  }

  function unlock() {
    const context = audio ?? new AudioContext();
    if (!audio) setAudio(context);
    if (context.state === "suspended") void context.resume();
  }

  useEffect(() => {
    const sync = (event: StorageEvent) => {
      if (event.key === key || !event.key) setWatches(load());
    };
    window.addEventListener("storage", sync);
    return () => window.removeEventListener("storage", sync);
  }, []);

  useEffect(() => {
    if (!active) return;
    if (!audio) unlock();
    window.addEventListener("click", unlock);
    window.addEventListener("keydown", unlock);
    return () => {
      window.removeEventListener("click", unlock);
      window.removeEventListener("keydown", unlock);
    };
  }, [active, audio]);

  useEffect(() => {
    if (!Number.isFinite(cursor)) return;
    const controller = new AbortController();
    const { signal } = controller;
    let retry: ReturnType<typeof setTimeout>;
    async function poll() {
      try {
        // One long poll per origin, separate from the short state/audio lock.
        await navigator.locks.request(key + ".poll", { signal }, async () => {
          if (cursorOf(load()) !== cursor) return;
          const { update } = await read(cursor, signal);
          if (update && !signal.aborted) await change(state => {
            if (cursorOf(state) === cursor) consumeUpdate(state, update);
          });
        });
        if (!signal.aborted && cursorOf(load()) === cursor) retry = setTimeout(poll, 0);
      } catch {
        if (!signal.aborted) retry = setTimeout(poll, 3000);
      }
    }
    void poll();
    return () => { controller.abort(); clearTimeout(retry); };
  }, [cursor, read]);

  useEffect(() => {
    const deadlines = new Set<number>();
    for (const watch of Object.values(watches)) {
      if (watch.next !== undefined) deadlines.add(watch.next);
      if (watch.mode === "repeat" && watch.started !== undefined) deadlines.add(watch.started + repeatDuration);
    }
    if (!deadlines.size) return;
    const tick = () => void change(state => playDue(state, Date.now(), () => {
      if (audio?.state !== "running") return false;
      bell(audio);
      return true;
    }));
    // Background tabs throttle timers. Play a new event directly, and keep the
    // expiry timer even when the browser requires another gesture to play.
    const now = Date.now();
    if (Math.min(...deadlines) <= now) tick();
    const timers = [...deadlines].filter(t => t > now).map(t => setTimeout(tick, t - now));
    audio?.addEventListener("statechange", tick);
    document.addEventListener("visibilitychange", tick);
    return () => {
      timers.forEach(clearTimeout);
      audio?.removeEventListener("statechange", tick);
      document.removeEventListener("visibilitychange", tick);
    };
  }, [watches, audio]);

  return {
    watches,
    cycle(id: number, after: number) {
      unlock();
      void change(state => cycleAlert(state, id, after));
    },
    stop(id: number) { void change(state => { delete state[id]; }); }
  };
}
