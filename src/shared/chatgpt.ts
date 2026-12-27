export type ChatDestination = { mode: "new" | "existing"; chatUrl?: string; projectUrl?: string };
export type ChatTargets = {
  chats: { title: string; url: string; projectUrl?: string }[];
  projects: { title: string; url: string }[];
};

export const chatOrigin = "https://chatgpt.com";
const conversation = /^https:\/\/chatgpt\.com(?:\/g\/(g-p-[\w-]{1,512}))?\/c\/([\w-]{1,128})$/;
const project = /^https:\/\/chatgpt\.com\/g\/g-p-[\w-]{1,512}\/project$/;

export function chatAddress(url?: string) {
  const match = url && conversation.exec(url);
  return match ? { id: match[2], projectUrl: match[1] ? chatOrigin + "/g/" + match[1] + "/project" : undefined } : undefined;
}

export function validProject(url: string) {
  return project.test(url);
}

export function destinationError(target: ChatDestination): string | undefined {
  if (target.projectUrl !== undefined && (typeof target.projectUrl !== "string" || !validProject(target.projectUrl))) return "Неверный адрес проекта ChatGPT";
  if (target.mode === "new" && target.chatUrl === undefined) return;
  const chat = typeof target.chatUrl === "string" && chatAddress(target.chatUrl);
  if (target.mode !== "existing" || !chat) return "Укажите адрес существующего чата ChatGPT";
  if (chat.projectUrl && target.projectUrl && chat.projectUrl !== target.projectUrl) return "Чат относится к другому проекту ChatGPT";
}
