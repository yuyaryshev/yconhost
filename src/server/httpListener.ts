import { once } from "node:events";
import http from "node:http";
import { setTimeout as delay } from "node:timers/promises";

// Claim the port before attaching to the broker or writing any console metadata.
// PM2 on Windows can start a replacement before the previous listener has exited.
export async function bindHttp(host: string, port: number, managed: boolean) {
  const server = http.createServer();
  let warned = false;
  for (;;) {
    try {
      server.listen(port, host);
      await once(server, "listening");
      return server;
    } catch (error) {
      if (!managed || (error as NodeJS.ErrnoException).code !== "EADDRINUSE") throw error;
      if (!warned) console.warn(`[yconhost] Waiting for occupied ${host}:${port}; runtime not attached`);
      warned = true;
      await delay(1000);
    }
  }
}
