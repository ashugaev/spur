import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { distinctHostIdentity } from "../../src/host-identity.js";

describe("distinct native login identity", () => {
  let home: string;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "spur-native-identity-"));
  });

  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  it("prefers a Spur profile when the provider, normalized email and organization match", async () => {
    await writeFile(
      join(home, ".claude.json"),
      JSON.stringify({
        oauthAccount: { emailAddress: " team@example.test ", organizationUuid: "org" },
      }),
    );
    const profile = {
      provider: "claude",
      identity: { email: "TEAM@example.test ", organizationId: "org" },
      authenticated: true,
    } as const;
    expect(await distinctHostIdentity("claude", home, [profile])).toBeUndefined();
    expect(
      await distinctHostIdentity("claude", home, [
        { ...profile, identity: { ...profile.identity, organizationId: "other" } },
      ]),
    ).toEqual({ email: "team@example.test", organizationId: "org" });
    expect(
      await distinctHostIdentity("claude", home, [
        { ...profile, identity: { email: "other@example.test" } },
      ]),
    ).toEqual({ email: "team@example.test", organizationId: "org" });
    expect(
      await distinctHostIdentity("claude", home, [
        { ...profile, identity: { email: "team@example.test" } },
      ]),
    ).toBeUndefined();
    expect(
      await distinctHostIdentity("claude", home, [{ ...profile, authenticated: false }]),
    ).toEqual({ email: "team@example.test", organizationId: "org" });
  });

  it("reads only native Codex identity and keeps distinct providers and API-key profiles separate", async () => {
    await mkdir(join(home, ".codex"));
    const claims = Buffer.from(
      JSON.stringify({
        email: "native@example.test",
        "https://api.openai.com/auth": { chatgpt_account_id: "account" },
        unrelated: "private",
      }),
    ).toString("base64url");
    await writeFile(
      join(home, ".codex", "auth.json"),
      JSON.stringify({
        tokens: { id_token: `header.${claims}.signature`, access_token: "fixture" },
      }),
    );
    const identity = { email: "native@example.test", organizationId: "account" };
    expect(
      await distinctHostIdentity("codex", home, [
        { provider: "claude", identity, authenticated: true },
        {
          provider: "codex",
          identity: { ...identity, keyHint: "1234" },
          authenticated: true,
        },
        { provider: "codex", identity, authenticated: true, credential: "api_key" },
      ]),
    ).toEqual(identity);
    expect(
      await distinctHostIdentity("codex", home, [
        { provider: "codex", identity, authenticated: true },
      ]),
    ).toBeUndefined();
  });

  it("uses the configured Claude root and omits missing or malformed identity", async () => {
    const config = join(home, "claude-config");
    await mkdir(config);
    expect(await distinctHostIdentity("claude", home, [], config)).toBeUndefined();
    await writeFile(join(config, ".claude.json"), "{");
    expect(await distinctHostIdentity("claude", home, [], config)).toBeUndefined();
    await writeFile(
      join(config, ".claude.json"),
      JSON.stringify({ oauthAccount: { emailAddress: "configured@example.test" } }),
    );
    expect(await distinctHostIdentity("claude", home, [], config)).toEqual({
      email: "configured@example.test",
    });
  });
});
