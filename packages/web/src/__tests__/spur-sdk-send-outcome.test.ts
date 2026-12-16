// @vitest-environment node
import { describe, expect, it } from "vitest";
import { flush, pageRig, portRig } from "./fixtures/spur-sdk-rig";

describe("SDK send outcome", () => {
  it.each(["page", "port"] as const)(
    "%s preserves accepted errors, fences unknown and permits definite retry",
    async (transport) => {
      const page = transport === "page" ? await pageRig("") : null;
      const port = transport === "port" ? await portRig("") : null;
      const rig = page ?? port!;
      async function send(message: string, status: number, body: Record<string, unknown>) {
        page?.respond((method, url) =>
          method === "POST" && url.endsWith("/agent/send") ? [status, body] : undefined,
        );
        const pending = rig.win.spur.agent.send(message);
        port?.reply("agent", { ok: status < 400, status, body });
        return pending;
      }
      expect(await send("accepted", 500, { sendOutcome: { kind: "queued" } })).toMatchObject({
        ok: true,
        sendOutcome: { kind: "queued" },
      });
      expect(
        await send("uncertain", 200, { sessionId: "stable", sendOutcome: { kind: "unknown" } }),
      ).toMatchObject({
        ok: false,
        sendOutcome: { kind: "unknown" },
      });
      const before = page ? page.requests.length : port!.ofType("agent").length;
      expect(await rig.win.spur.agent.send("uncertain")).toMatchObject({
        sendOutcome: { kind: "unknown" },
      });
      expect(page ? page.requests.length : port!.ofType("agent").length).toBe(before);
      expect(await send("rejected", 409, { error: "quota held" })).toMatchObject({
        ok: false,
        error: "quota held",
      });
      expect(await send("rejected", 200, { sessionId: "new" })).toMatchObject({ ok: true });
    },
  );

  it("chat derives uncertainty from the current draft and retains multiple fences", async () => {
    const r = await pageRig("<spur-chat></spur-chat>");
    r.respond((method, url) =>
      method === "POST" && url.endsWith("/agent/send")
        ? [200, { sessionId: "stable", sendOutcome: { kind: "unknown" } }]
        : undefined,
    );
    await flush();
    const input = r.doc.querySelector("textarea")!;
    const send = r.doc.querySelector(".spur-chat-form button") as HTMLButtonElement;
    const status = r.doc.querySelector(".spur-chat-status")!;
    const edit = (value: string) => {
      input.value = value;
      input.dispatchEvent(new r.win.Event("input"));
    };
    edit("A");
    send.click();
    await flush();
    expect(send.disabled).toBe(true);
    expect(input.value).toBe("A");
    edit("B");
    expect(send.disabled).toBe(false);
    expect(status.textContent).not.toContain("Delivery unconfirmed");
    send.click();
    await flush();
    edit("A");
    expect(send.disabled).toBe(true);
    expect(status.textContent).toContain("Delivery unconfirmed");
    edit("B");
    expect(send.disabled).toBe(true);
    expect(status.textContent).toContain("Delivery unconfirmed");
  });

  it("chat reconnect restores editing while an old response cannot consume its draft", async () => {
    const r = await portRig("<spur-chat></spur-chat>");
    await flush();
    const chat = r.doc.querySelector("spur-chat")!;
    const input = chat.querySelector("textarea")!;
    const send = chat.querySelector(".spur-chat-form button") as HTMLButtonElement;
    input.value = "old";
    send.click();
    const request = r.ofType("agent").find((entry) => entry.op === "send")!;
    expect(input.disabled).toBe(true);
    chat.remove();
    r.doc.body.appendChild(chat);
    await flush();
    expect(input.disabled).toBe(false);
    expect(send.disabled).toBe(true);
    input.value = "fresh";
    input.dispatchEvent(new r.win.Event("input"));
    expect(send.disabled).toBe(false);
    r.fromHost({
      type: "agent",
      callId: request.callId,
      ok: true,
      status: 200,
      body: { sessionId: "first" },
    });
    await flush();
    expect(input.value).toBe("fresh");
    expect(input.disabled).toBe(false);
  });

  it("chat reconnect keeps its unchanged draft fenced after a late accepted response and status poll", async () => {
    const r = await portRig("<spur-chat></spur-chat>", { booted: false });
    r.connect({ agentStatus: { state: "idle", sessionId: "same-owner" } });
    await flush();
    const chat = r.doc.querySelector("spur-chat")!;
    const input = chat.querySelector("textarea")!;
    const send = chat.querySelector(".spur-chat-form button") as HTMLButtonElement;
    input.value = "once";
    send.click();
    const request = r.ofType("agent").find((entry) => entry.op === "send")!;
    chat.remove();
    r.doc.body.appendChild(chat);
    await flush();
    r.fromHost({
      type: "agent",
      callId: request.callId,
      ok: true,
      status: 200,
      body: { sessionId: "same-owner", sendOutcome: { kind: "queued" } },
    });
    await flush();
    r.fromHost({ type: "agent-event", status: { state: "idle", sessionId: "same-owner" } });
    expect(input.value).toBe("once");
    expect(input.disabled).toBe(false);
    expect(send.disabled).toBe(true);
    expect(chat.querySelector(".spur-chat-status")?.textContent).toContain("Delivery unconfirmed");
    send.click();
    expect(r.ofType("agent").filter((entry) => entry.op === "send")).toHaveLength(1);
  });

  it("chat ignores an old-owner result and permits the successor's draft", async () => {
    const r = await portRig("<spur-chat></spur-chat>", { booted: false });
    r.connect({ agentStatus: { state: "idle", sessionId: "old-owner" } });
    await flush();
    const input = r.doc.querySelector("textarea")!;
    const send = r.doc.querySelector(".spur-chat-form button") as HTMLButtonElement;
    input.value = "old";
    send.click();
    const request = r.ofType("agent").find((entry) => entry.op === "send")!;
    r.fromHost({ type: "agent-event", status: { state: "idle", sessionId: "successor" } });
    expect(input.disabled).toBe(false);
    input.value = "fresh";
    input.dispatchEvent(new r.win.Event("input"));
    r.fromHost({
      type: "agent",
      callId: request.callId,
      ok: true,
      status: 200,
      body: { sessionId: "old-owner" },
    });
    await flush();
    expect(input.value).toBe("fresh");
    expect(send.disabled).toBe(false);
  });
});
