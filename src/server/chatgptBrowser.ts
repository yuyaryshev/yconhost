import WebSocket from "ws";
import { chatAddress, chatOrigin, validProject, type ChatDestination, type ChatTargets } from "../shared/chatgpt.js";

type Tab = { id: string; url: string; title: string; type: string };
export type ChatPage = { tab: string; url: string; previous: string };
export type Observation = { url: string; messageId?: string; answer?: string; conflict?: boolean };
export class BrowserRefusal extends Error {}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const unavailable = () => new Error("CDP unavailable");

async function call<T>(url: string, method: string, params: object, timeout = 3000): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const socket = new WebSocket(url, { maxPayload: 2_000_000, handshakeTimeout: timeout });
    const timer = setTimeout(fail, timeout);
    function fail() { clearTimeout(timer); reject(unavailable()); socket.terminate(); }
    socket.on("error", fail);
    socket.once("close", () => { clearTimeout(timer); reject(unavailable()); });
    socket.once("open", () => socket.send(JSON.stringify({ id: 1, method, params })));
    socket.on("message", raw => {
      try {
        const data = JSON.parse(raw.toString());
        if (data.id !== 1) return;
        if (data.error || data.result?.exceptionDetails) return fail();
        clearTimeout(timer);
        resolve(data.result);
        socket.close();
      } catch { fail(); }
    });
  });
}

// These functions execute inside a page via CDP. Do not read chat contents
// during discovery, or treat links in assistant replies as navigation.
function navigation() {
  if (location.origin !== "https://chatgpt.com") return [];
  return Array.from(document.querySelectorAll<HTMLAnchorElement>("nav a[href],aside a[href],#stage-slideover-sidebar a[href]"))
    .filter(link => !link.closest("article,[data-message-author-role]"))
    .map(link => ({ url: link.href, title: (link.innerText || link.title || "").trim().slice(0, 200) }));
}

async function composer(expected: string, existing: boolean, previous?: string, input?: string): Promise<{ previous: string; reason?: string; loading?: boolean }> {
  const refused = (reason: string, loading = false) => ({ reason, previous: "", loading });
  const last = () => Array.from(document.querySelectorAll<HTMLElement>('main [data-message-author-role="user"]')).at(-1);
  const editors = () => document.querySelectorAll<HTMLElement>('#prompt-textarea[contenteditable=true],form .ProseMirror[contenteditable=true]');
  const blocked = () => document.querySelector('[data-testid="stop-button"],#stop-button,.result-streaming,[role="dialog"],[data-testid="voice-commentary-message"],[data-testid="login-button"]');
  if (location.href !== expected || blocked()) return refused("Вкладка занята, требуется вход или адрес изменился");
  const editor = editors()[0];
  if (!editor || !editor.getClientRects().length || editors().length !== 1) return refused("Поле ввода не найдено", true);
  const current = last()?.dataset.messageId ?? "";
  if (existing !== !!current || previous !== undefined && previous !== current) return refused("Не подтверждена история чата", existing && !current);
  const form = editor.closest("form") ?? editor.closest('[data-testid="composer"]');
  if (!form) return refused("Не найдена форма отправки", true);
  const attachments = () => form.querySelector('[data-testid*="attachment"],[data-testid*="file-thumbnail"]') ||
    Array.from(form.querySelectorAll<HTMLInputElement>('input[type=file]')).some(file => file.files?.length);
  if (attachments()) return refused("В чате есть вложения");
  if (editor.innerText.trim() || editor.querySelector('img,[contenteditable=false]')) return refused("В чате есть черновик");
  if (input === undefined) return { previous: current };
  editor.focus({ preventScroll: true });
  if (document.activeElement !== editor || editor.innerText.trim() || blocked() || location.href !== expected) return refused("Поле ввода изменилось");
  if (!document.execCommand("insertText", false, input)) return refused("Не удалось вставить текст");
  const normalize = (value: string) => value.replace(/\r\n?/g, "\n").replace(/\u00a0/g, " ").trim();
  // Chromium inserts DIVs, ProseMirror uses paragraphs. innerText on the
  // whole editor adds extra line breaks around empty paragraphs.
  const content = () => Array.from(editor.childNodes).map((node, i) => {
    if (!(node instanceof HTMLElement)) return node.textContent || "";
    if (node.tagName === "BR") return "\n";
    const separator = i && /^(P|DIV)$/.test(node.tagName) ? "\n" : "";
    return separator + (node.childNodes.length === 1 && node.firstChild?.nodeName === "BR" ? "" : node.innerText);
  }).join("");
  for (let i = 0; i < 20; i++) {
    await new Promise(resolve => setTimeout(resolve, 75));
    if (!editor.isConnected || editors()[0] !== editor || blocked() || attachments() || location.href !== expected ||
        (last()?.dataset.messageId ?? "") !== current || normalize(content()) !== normalize(input))
      return refused("Содержимое или адрес изменились перед отправкой");
    const send = form.querySelectorAll<HTMLButtonElement>('button[data-testid="send-button"]');
    if (send.length === 1 && !send[0].disabled && send[0].getAttribute("aria-disabled") !== "true" && send[0].getClientRects().length) {
      send[0].click();
      return { previous: current };
    }
  }
  return refused("Кнопка отправки недоступна");
}

function observe(previous: string, input: string, confirmed?: string): Observation {
  const url = location.href;
  if (location.origin !== "https://chatgpt.com") return { url, conflict: true };
  const messages = Array.from(document.querySelectorAll<HTMLElement>("main [data-message-author-role]"));
  const user = messages.filter(m => m.dataset.messageAuthorRole === "user").at(-1);
  const id = user?.dataset.messageId;
  if (!id || !user || id === previous) return { url };
  const normalize = (s: string) => s.replace(/\r\n?/g, "\n").trim();
  if (confirmed && id !== confirmed || normalize(user.innerText) !== normalize(input)) return { url, conflict: true };
  const assistant = messages.at(-1);
  const turn = assistant?.closest('article,[data-testid^="conversation-turn-"]');
  const result = { url, messageId: id };
  if (!assistant || assistant.dataset.messageAuthorRole !== "assistant" || assistant === user ||
      document.querySelector('[data-testid="stop-button"],#stop-button,.result-streaming') ||
      !turn?.querySelector('[data-testid="copy-turn-action-button"]')) return result;
  const answer = Array.from(assistant.querySelectorAll<HTMLElement>(".markdown"))
    .filter(el => el.getClientRects().length > 0 && !el.closest('[aria-hidden="true"],details,[data-testid*="thinking"]'))
    .map(el => el.innerText.trim()).join("\n\n");
  return answer ? { ...result, answer } : result;
}

export class ChatBrowser {
  constructor(private port = 9222) {}

  private async get<T>(path: string): Promise<T> {
    const result = await fetch("http://127.0.0.1:" + this.port + "/json/" + path, { redirect: "error", signal: AbortSignal.timeout(1300) });
    if (!result.ok) throw unavailable();
    return result.json() as Promise<T>;
  }

  private async tabs() {
    return (await this.get<Tab[]>("list")).filter(t => t.type === "page" && t.url.startsWith(chatOrigin + "/"));
  }

  private async evaluate<T>(id: string, fn: Function, args: unknown[], timeout?: number): Promise<T> {
    if (!/^[\w-]+$/.test(id)) throw unavailable();
    const response = await call<{ result: { value: T } }>("ws://127.0.0.1:" + this.port + "/devtools/page/" + id, "Runtime.evaluate", {
      expression: "(" + fn.toString() + ")(..." + JSON.stringify(args) + ")", returnByValue: true, awaitPromise: true
    }, timeout);
    return response.result.value;
  }

  async targets(): Promise<ChatTargets> {
    const tabs = await this.tabs();
    const chats = new Map<string, ChatTargets["chats"][number]>();
    const projects = new Map<string, string>();
    function add({ url, title }: { url: string; title: string }) {
      const address = chatAddress(url);
      if (validProject(url)) projects.set(url, title || url);
      if (!address) return;
      const projectUrl = address.projectUrl;
      if (projectUrl && !projects.has(projectUrl)) projects.set(projectUrl, projectUrl.split("/")[4]);
      if (!chats.has(url)) chats.set(url, { url, title: title || url, projectUrl });
    }
    tabs.forEach(add);
    const lists = await Promise.all(tabs.map(t => this.evaluate<ReturnType<typeof navigation>>(t.id, navigation, [], 1800).catch(() => [])));
    lists.flat().forEach(add);
    return { chats: [...chats.values()], projects: Array.from(projects, ([url, title]) => ({ url, title })) };
  }

  async prepare(target: ChatDestination): Promise<ChatPage> {
    const requested = chatAddress(target.chatUrl);
    const existing = (await this.tabs()).filter(t => requested && chatAddress(t.url.split(/[?#]/)[0])?.id === requested.id);
    if (existing.length > 1) throw new BrowserRefusal("Чат открыт в нескольких вкладках");
    let tab = existing[0]?.id;
    if (!tab) {
      const { webSocketDebuggerUrl } = await this.get<{ webSocketDebuggerUrl: string }>("version");
      const path = new URL(webSocketDebuggerUrl).pathname;
      if (!/^\/devtools\/browser\/[\w-]+$/.test(path)) throw unavailable();
      const result = await call<{ targetId: string }>("ws://127.0.0.1:" + this.port + path, "Target.createTarget",
        { url: "about:blank", background: true });
      tab = result.targetId;
      await sleep(150);
      const opened = await this.evaluate<boolean>(tab, (destination: string) => {
        if (location.href !== "about:blank" || document.body?.childElementCount) return false;
        location.replace(destination);
        return true;
      }, [target.chatUrl ?? target.projectUrl ?? chatOrigin + "/"]);
      if (!opened) throw new BrowserRefusal("Новая вкладка занята");
    }
    const until = Date.now() + (existing.length ? 1000 : 20000);
    let reason = "Не подтверждён адрес чата или проекта";
    do {
      if (!existing.length) await sleep(500);
      const url = (await this.tabs()).find(t => t.id === tab)?.url;
      const matches = requested ? url && matchesConversation(target, url) : url === (target.projectUrl ?? chatOrigin + "/");
      if (!url || !matches) continue;
      const check = await this.evaluate<Awaited<ReturnType<typeof composer>>>(tab, composer, [url, !!requested]);
      if (!check.reason) return { tab, url, previous: check.previous };
      if (!check.loading) throw new BrowserRefusal(check.reason);
      reason = check.reason;
    } while (!existing.length && Date.now() < until);
    throw new BrowserRefusal(reason);
  }

  async send(page: ChatPage, text: string) {
    const chat = chatAddress(page.url);
    if (chat && (await this.tabs()).some(t => t.id !== page.tab && chatAddress(t.url.split(/[?#]/)[0])?.id === chat.id))
      throw new BrowserRefusal("Чат открыт в нескольких вкладках");
    const result = await this.evaluate<Awaited<ReturnType<typeof composer>>>(page.tab, composer, [page.url, !!page.previous, page.previous, text], 6000);
    if (result.reason) throw new BrowserRefusal(result.reason);
  }

  inspect(page: ChatPage, text: string, confirmed?: string) {
    return this.evaluate<Observation>(page.tab, observe, [page.previous, text, confirmed]);
  }
}

export function matchesConversation(target: ChatDestination, url: string) {
  const chat = chatAddress(url);
  const requested = chatAddress(target.chatUrl);
  const project = target.projectUrl || requested?.projectUrl;
  return !!chat && (!requested || chat.id === requested.id) && (project ? chat.projectUrl === project : !!requested || !chat.projectUrl);
}
