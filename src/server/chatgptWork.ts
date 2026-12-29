import path from "node:path";
import { createHash } from "node:crypto";
import { chatAddress, destinationError, type ChatDestination } from "../shared/chatgpt.js";
import { readAgentJson, writeAgentJson } from "./agentFiles.js";
import { BrowserRefusal, ChatBrowser, matchesConversation, type ChatPage } from "./chatgptBrowser.js";
import { ytasksRequest, type YTasksProxyConfig } from "./ytasksProxy.js";

const route = "/internal/yconsole/chatgpt/work";
type Job = {
  deliveryId: string; taskId: number; state: "queued" | "accepted"; text: string;
  chatgpt: ChatDestination; conversationUrl?: string;
};
type Receipt = { state: "accepted" | "done" | "failed" | "unconfirmed"; detail?: string; conversationUrl?: string; text?: string };
type Entry = {
  signature: string; started: number; page?: ChatPage; awaitingPermit?: boolean; messageId?: string;
  conversationUrl?: string; terminal?: Omit<Receipt, "text">;
};
type Driver = Pick<ChatBrowser, "prepare" | "send" | "inspect">;

function signature(job: Job) {
  return createHash("sha256").update(JSON.stringify([job.taskId, job.chatgpt.mode, job.chatgpt.chatUrl, job.chatgpt.projectUrl, job.text])).digest("hex");
}

export class ChatWork {
  private readonly journal: Record<string, Entry>;
  private readonly file: string;
  private timer?: ReturnType<typeof setInterval>;
  private stopped = false;
  private polling = false;
  private offline = false;
  constructor(dataDir: string, private config: YTasksProxyConfig, private browser: Driver, private now = Date.now) {
    this.file = path.join(dataDir, "ytasks-chatgpt.json");
    this.journal = readAgentJson(this.file, {});
  }

  private async jobs(): Promise<Job[]> {
    const res = await ytasksRequest(this.config, route);
    if (!res.ok) throw Error("ChatGPT work unavailable");
    const data = await res.json();
    if (!Array.isArray(data.items)) throw Error("Invalid ChatGPT work");
    return data.items.filter((item: Job) => item && Number.isSafeInteger(item.taskId) && item.taskId > 0 &&
      typeof item.deliveryId === "string" && /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(item.deliveryId) &&
      (item.state === "accepted" || item.state === "queued") && typeof item.text === "string" && item.chatgpt);
  }

  private async process(job: Job) {
    const { deliveryId, taskId, text, chatgpt } = job;
    const digest = signature(job);
    const entry = this.journal[deliveryId] ?? { signature: digest, started: this.now() };
    const save = () => {
      this.journal[deliveryId] = entry;
      writeAgentJson(this.file, this.journal);
    };
    const report = async (receipt: Receipt | { state: "sending" }) => {
      if (this.stopped) return;
      const result = await ytasksRequest(this.config, route, { deliveryId, taskId, ...receipt });
      if (result.status !== 200 || (await result.json()).ok !== true) throw Error("Receipt not acknowledged");
    };
    const stop = (state: "failed" | "unconfirmed", detail: string) => {
      entry.terminal = { state, detail, conversationUrl: entry.conversationUrl };
      save();
      return report(entry.terminal);
    };
    if (entry.terminal) {
      if (entry.terminal.state !== "done") await report(entry.terminal);
      return;
    }
    if (entry.signature !== digest) return stop("unconfirmed", "Назначение изменилось. Повтор отключён.");
    if (!entry.page) {
      if (job.state !== "queued") return stop("unconfirmed", "Нет локальной записи отправки. Повтор отключён.");
      const error = destinationError(chatgpt);
      if (error || !text.trim() || job.conversationUrl && (!matchesConversation(chatgpt, job.conversationUrl) ||
          chatAddress(job.conversationUrl)?.id !== chatAddress(chatgpt.chatUrl)?.id))
        return stop("failed", error || "Не подтверждены адрес продолжения или текст");
      let page: ChatPage;
      try { page = await this.browser.prepare(chatgpt); }
      catch (e) { return stop("failed", e instanceof BrowserRefusal ? e.message : "Браузер ChatGPT недоступен"); }
      let fresh: Job | undefined;
      try { fresh = (await this.jobs()).find(item => item.deliveryId === deliveryId); }
      catch { return stop("failed", "Не удалось проверить назначение перед отправкой"); }
      if (this.stopped || !fresh || fresh.state !== "queued" || signature(fresh) !== digest || fresh.conversationUrl !== job.conversationUrl) return;
      entry.page = page;
      entry.awaitingPermit = true;
      save();
    }
    if (entry.awaitingPermit) {
      // YTasks atomically chooses between edit and send. Only this pre-input
      // handshake is retryable; a restart after the next save is observe-only.
      if (job.state !== "queued" || this.stopped) return;
      await report({ state: "sending" });
      if (this.stopped) return;
      delete entry.awaitingPermit;
      entry.started = this.now();
      save();
      try { await this.browser.send(entry.page, text); }
      catch (e) {
        if (e instanceof BrowserRefusal) return stop("failed", e.message);
        // CDP may have disconnected just after the click. Observe only.
      }
    }
    const elapsed = this.now() - entry.started;
    if (elapsed > 30 * 60_000 || !entry.messageId && elapsed > 60_000)
      return stop("unconfirmed", "Не удалось подтвердить отправку или завершение ответа вовремя. Повтор отключён.");
    const seen = await this.browser.inspect(entry.page, text, entry.messageId);
    if (seen.conflict || seen.url !== entry.page.url && !matchesConversation(chatgpt, seen.url))
      return stop("unconfirmed", "Изменился чат или последнее сообщение. Повтор отключён.");
    if (!seen.messageId || !matchesConversation(chatgpt, seen.url)) return;
    if (entry.conversationUrl && entry.conversationUrl !== seen.url || job.conversationUrl && chatAddress(job.conversationUrl)?.id !== chatAddress(seen.url)?.id)
      return stop("unconfirmed", "Адрес ответа отличается от подтверждённого");
    if (!entry.messageId) {
      entry.messageId = seen.messageId;
      entry.conversationUrl = seen.url;
      save();
    }
    if (job.state === "queued") return report({ state: "accepted", conversationUrl: seen.url });
    if (!seen.answer) return;
    if (seen.answer.length > 100_000) return stop("unconfirmed", "Ответ превышает 100000 символов");
    await report({ state: "done", conversationUrl: seen.url, text: seen.answer });
    entry.terminal = { state: "done" };
    save();
  }

  async poll() {
    if (this.polling || this.stopped) return;
    this.polling = true;
    try {
      for (const job of await this.jobs()) {
        if (this.stopped) return;
        try { await this.process(job); }
        catch {
          // Neither provider errors nor requests may put chat text in logs.
          console.warn("[ytasks] ChatGPT observation or receipt pending", job.taskId);
        }
      }
      this.offline = false;
    } catch {
      if (!this.offline) console.warn("[ytasks] ChatGPT queue unavailable");
      this.offline = true;
    } finally { this.polling = false; }
  }

  start() {
    this.timer = setInterval(() => void this.poll(), 3000);
    this.timer.unref();
  }

  dispose() { this.stopped = true; clearInterval(this.timer); }
}
