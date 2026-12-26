import { expect, it } from "vitest";
import { claudeOccupancy } from "../src/server/claudeOccupancy.js";

const rule = "─".repeat(80);
const observe = (output: string) => claudeOccupancy({ cols: 100, rows: 12, output });
function screen(input = "", footer = "", activity = "✻ Worked for 1m 16s · done 1:54 PM") {
  return "\x1bc\x1b[?2004h❯ earlier message: esc to interrupt\r\n✽ Old work…\x1b[6;1H" +
    activity + "\r\n   ● high · /effort\r\n" + rule + " project ─\r\n❯ " + input + "\r\n" +
    rule + "\r\n" + footer + "\x1b[9;3H";
}

it("ignores past turns, completion summaries and dim suggestions", async () => {
  expect(await observe(screen())).toBe("free");
  expect(await observe(screen("\x1b[2mTry this\x1b[22m"))).toBe("free");
  expect(await observe(screen("", "Sonnet · 50%\r\n⏵⏵ auto mode on · esc to interrupt"))).toBe("busy");
  expect(await observe(screen("", "", "✽ Harmonizing…"))).toBe("busy");
});

it("prefers drafts to an active spinner, even at Home and on wrapped input", async () => {
  expect(await observe(screen("draft", "esc to interrupt"))).toBe("draft");
  expect(await observe(screen("\r\n  second line"))).toBe("draft");
  expect(await observe(screen("   ") + "\x1b[9;6H")).toBe("draft");
});

it("does not mistake menus, stale input boxes or a shell for the live Claude composer", async () => {
  expect(await observe("\x1b[?2004h" + rule + "\r\nTrust this folder?\r\n ❯ No, exit")).toBe("unknown");
  expect(await observe(screen() + "\x1b[12;1Hcmd>")).toBe("unknown");
  expect(await observe(screen() + "\x1b[?2004l")).toBe("unknown");
});
