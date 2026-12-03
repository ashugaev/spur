import { expect, it } from "vitest";
import { readCodexQuestionFrame } from "@/lib/codex-question-offer";

it("reads real rendered cells after partial writes, ANSI erase, scrolling, resize and buffer changes", async () => {
  const { Terminal } = await import("xterm");
  const terminal = new Terminal({ cols: 80, rows: 8, scrollback: 50, allowProposedApi: true });
  const write = (text: string) => new Promise<void>((resolve) => terminal.write(text, resolve));
  try {
    await write("\x1b[2J\x1b[H• Queued follow-up inputs\r\n  ? 2 questions\r\n    shift+");
    expect(readCodexQuestionFrame(terminal).offer).toBeNull();
    await write("← to answer\r\n\r\n› Ask Codex to do anything");
    expect(readCodexQuestionFrame(terminal).offer?.count).toBe(2);
    terminal.resize(50, 8);
    expect(readCodexQuestionFrame(terminal).offer?.key).toBe("\x1b[1;2D");
    await write("\x1b[3;1H\x1b[2K");
    expect(readCodexQuestionFrame(terminal).offer).toBeNull();
    await write("    shift+← to answer\r\n" + "progress\r\n".repeat(20));
    terminal.scrollToTop();
    expect(readCodexQuestionFrame(terminal).offer).toBeNull();
    await write(
      "\x1b[?1049h\x1b[2J\x1b[H• Queued follow-up inputs\r\n  ? 1 question\r\n    shift+→ to answer\r\n\r\n› Ask Codex to do anything",
    );
    expect(readCodexQuestionFrame(terminal).offer?.key).toBe("\x1b[1;2C");
    await write("\x1b[?1049l");
    expect(readCodexQuestionFrame(terminal).offer).toBeNull();
  } finally {
    terminal.dispose();
  }
});
