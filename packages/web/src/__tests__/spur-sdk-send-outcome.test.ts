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

  it.each([
    { status: 409, error: "declined", explicitUnknown: false, retry: true },
    { status: 409, error: "busy", explicitUnknown: false, retry: true },
    { status: 0, error: "network error", explicitUnknown: false, retry: false },
    { status: 409, error: "busy", explicitUnknown: true, retry: false },
  ])(
    "keeps the embedded draft and allows retry ($retry) for $error, explicit unknown $explicitUnknown",
    async ({ error, status, explicitUnknown, retry }) => {
      const r = await portRig("<spur-chat></spur-chat>");
      const input = r.doc.querySelector("textarea")!;
      const send = r.doc.querySelector(".spur-chat-form button") as HTMLButtonElement;
      const sends = () => r.ofType("agent").filter((entry) => entry.op === "send");
      input.value = "once";
      send.click();
      r.reply("agent", {
        ok: false,
        status,
        ...(status === 409 ? { beforeDispatch: true } : {}),
        body: { error, ...(explicitUnknown ? { sendOutcome: { kind: "unknown" } } : {}) },
      });
      await flush();
      expect(input.value).toBe("once");
      expect(send.disabled).toBe(!retry);
      send.click();
      if (retry) {
        expect(sends().map((request) => request.message)).toEqual(["once", "once"]);
        r.reply("agent", { ok: true, status: 200, body: { sessionId: "stable" } });
        await flush();
        expect(input.value).toBe("");
      } else {
        expect(sends()).toHaveLength(1);
      }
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

  it.each(["detached", "reattached"] as const)(
    "chat reconnect keeps its unchanged draft fenced when acceptance arrives while %s",
    async (connection) => {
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
      if (connection === "reattached") r.doc.body.appendChild(chat);
      await flush();
      r.fromHost({
        type: "agent",
        callId: request.callId,
        ok: true,
        status: 200,
        body: { sessionId: "same-owner", sendOutcome: { kind: "queued" } },
      });
      await flush();
      if (connection === "detached") r.doc.body.appendChild(chat);
      await flush();
      r.fromHost({ type: "agent-event", status: { state: "idle", sessionId: "same-owner" } });
      expect(input.value).toBe("once");
      expect(input.disabled).toBe(false);
      expect(send.disabled).toBe(true);
      expect(chat.querySelector(".spur-chat-status")?.textContent).toContain(
        "Delivery unconfirmed",
      );
      send.click();
      expect(r.ofType("agent").filter((entry) => entry.op === "send")).toHaveLength(1);
    },
  );

  it.each([false, true])(
    "releases a provisional reconnect hold only with pre-dispatch proof (%s)",
    async (beforeDispatch) => {
      const r = await portRig("<spur-chat></spur-chat>", { booted: false });
      r.connect({ agentStatus: { state: "idle", sessionId: "same-owner" } });
      await flush();
      const chat = r.doc.querySelector("spur-chat")!;
      const input = chat.querySelector("textarea")!;
      const send = chat.querySelector(".spur-chat-form button") as HTMLButtonElement;
      const sends = () => r.ofType("agent").filter((entry) => entry.op === "send");
      input.value = "once";
      send.click();
      chat.remove();
      r.doc.body.appendChild(chat);
      await flush();
      expect(send.disabled).toBe(true);
      expect(await r.win.spur.agent.send("once")).toMatchObject({
        ok: false,
        sendOutcome: { kind: "unknown" },
      });
      expect(sends()).toHaveLength(1);
      r.reply("agent", {
        ok: false,
        status: 409,
        ...(beforeDispatch ? { beforeDispatch: true } : {}),
        body: { error: "busy" },
      });
      await flush();

      expect(input.value).toBe("once");
      expect(send.disabled).toBe(!beforeDispatch);
      expect(chat.querySelector(".spur-chat-status")?.textContent).toBe(
        beforeDispatch
          ? "Agent idle"
          : "Delivery unconfirmed. Check the agent before sending this message again.",
      );
      send.click();
      send.click();
      expect(sends()).toHaveLength(beforeDispatch ? 2 : 1);
      if (beforeDispatch) {
        r.reply("agent", { ok: true, status: 200, body: { sessionId: "same-owner" } });
        await flush();
        expect(input.value).toBe("");
        expect(r.doc.activeElement).toBe(input);
      }
    },
  );

  it("a late refusal leaves a newer active draft locked until its own reply", async () => {
    const r = await portRig("<spur-chat></spur-chat>");
    const chat = r.doc.querySelector("spur-chat")!;
    const input = chat.querySelector("textarea")!;
    const send = chat.querySelector(".spur-chat-form button") as HTMLButtonElement;
    const sends = () => r.ofType("agent").filter((entry) => entry.op === "send");
    input.value = "old";
    send.click();
    const old = sends()[0]!;
    chat.remove();
    r.doc.body.appendChild(chat);
    await flush();
    input.value = "new";
    input.dispatchEvent(new r.win.Event("input"));
    send.click();
    expect(sends()).toHaveLength(2);

    r.fromHost({
      type: "agent",
      callId: old.callId,
      ok: false,
      status: 409,
      beforeDispatch: true,
      body: { error: "busy" },
    });
    await flush();
    expect(input.value).toBe("new");
    expect(input.disabled).toBe(true);
    expect(send.disabled).toBe(true);
    expect(chat.querySelector(".spur-chat-status")?.textContent).toBe("Sending…");
    send.click();
    expect(sends()).toHaveLength(2);
    r.reply("agent", { ok: true, status: 200, body: { sessionId: "same-owner" } });
    await flush();
    expect(input.value).toBe("");
    expect(input.disabled).toBe(false);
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

  it.each([
    ["status", "event"],
    ["messages", "event"],
    ["status", "status"],
  ] as const)(
    "keeps the successor's unknown draft fenced after a stale %s reply and a current %s",
    async (operation, source) => {
      const r = await portRig("<spur-chat></spur-chat>", { booted: false });
      const oldOwner = { state: "idle", sessionId: "old-owner" };
      const successor = { state: "idle", sessionId: "successor" };
      r.connect({ agentStatus: oldOwner });
      const status = operation === "status" ? r.win.spur.agent.status() : undefined;
      await flush();
      const stale = r.ofType("agent").find((entry) => entry.op === operation)!;
      expect(stale.callId).toBeDefined();

      if (source === "event") {
        r.fromHost({ type: "agent-event", status: successor });
      } else {
        const currentStatus = r.win.spur.agent.status();
        await flush();
        r.reply("agent", { ok: true, status: 200, body: successor });
        expect(await currentStatus).toEqual(successor);
      }
      const input = r.doc.querySelector("textarea")!;
      const send = r.doc.querySelector(".spur-chat-form button") as HTMLButtonElement;
      input.value = "once";
      send.click();
      r.reply("agent", {
        ok: true,
        status: 200,
        body: { sessionId: successor.sessionId, sendOutcome: { kind: "unknown" } },
      });
      await flush();
      expect(send.disabled).toBe(true);

      r.fromHost({
        type: "agent",
        callId: stale.callId,
        ok: true,
        status: 200,
        body:
          operation === "status"
            ? oldOwner
            : {
                sessionId: oldOwner.sessionId,
                status: oldOwner,
                messages: [{ index: 0, role: "user", text: "stale conversation" }],
              },
      });
      await flush();
      if (status) expect(await status).toEqual(successor);
      expect(send.disabled).toBe(true);
      expect(input.value).toBe("once");
      expect(r.doc.querySelector(".spur-chat-msg")).toBeNull();
      send.click();
      const duplicate = r.win.spur.agent.send("once");
      expect(r.ofType("agent").filter((entry) => entry.op === "send")).toHaveLength(1);
      expect(await duplicate).toMatchObject({ sendOutcome: { kind: "unknown" } });
    },
  );
});
