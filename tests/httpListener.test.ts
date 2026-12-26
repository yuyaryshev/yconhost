import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { expect, it } from "vitest";
import { bindHttp } from "../src/server/httpListener.js";

it("waits for exclusive ownership before a managed HTTP handover but fails fast for a standalone address conflict", async () => {
  const host = "127.0.0.1";
  const first = await bindHttp(host, 0, false);
  const { port } = first.address() as AddressInfo;
  first.on("request", (_, res) => res.end("first"));
  try {
    await expect(bindHttp(host, port, false)).rejects.toMatchObject({ code: "EADDRINUSE" });
    let acquired = false;
    const waiting = bindHttp(host, port, true).then(server => { acquired = true; return server; });
    const url = "http://" + host + ":" + port;
    await delay(100);
    expect(acquired).toBe(false);
    expect(await (await fetch(url)).text()).toBe("first");
    first.close();
    await once(first, "close");
    const second = await waiting;
    try {
      second.on("request", (_, res) => res.end("second"));
      expect(await (await fetch(url)).text()).toBe("second");
    } finally { second.close(); }
  } finally { if (first.listening) first.close(); }
});
