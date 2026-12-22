import { describe, it, expect } from "vitest";
import { makeCodexModelsProvider } from "../../src/core/codex-models-provider.js";
import { fakeCodexSpawn } from "../helpers/fake-codex.js";
import type { CodexSpawn, CodexTransport } from "../../src/core/codex/codex-transport.js";

// A transport that never answers ANY request and fires onExit shortly after construction — simulates a
// spawn/handshake-level failure (codex binary missing / crashed before it could answer `initialize`).
function erroringTransport(): CodexTransport {
  let exitCb: (info: { code: number | null; message?: string }) => void = () => {};
  queueMicrotask(() => exitCb({ code: 1, message: "spawn failed" }));
  return {
    write: () => {},
    onLine: () => {},
    onExit: (cb) => { exitCb = cb; },
    kill: () => {},
  };
}
const erroringSpawn: CodexSpawn = () => erroringTransport();

// Raw `model/list` data[] rows, camelCase (ts-rs), as observed live against codex 0.142.5.
const GPT_5_5 = {
  id: "gpt-5.5",
  displayName: "GPT-5.5",
  isDefault: true,
  defaultReasoningEffort: "xhigh",
  supportedReasoningEfforts: [
    { reasoningEffort: "xhigh", description: "..." },
    { reasoningEffort: "low", description: "..." },
    { reasoningEffort: "medium", description: "..." },
    { reasoningEffort: "high", description: "..." },
  ],
};
const HIDDEN_ROW = {
  id: "codex-auto-review",
  displayName: "Codex Auto Review",
  hidden: true,
  isDefault: false,
  defaultReasoningEffort: "medium",
  supportedReasoningEfforts: [{ reasoningEffort: "medium", description: "..." }],
};

describe("makeCodexModelsProvider", () => {
  it("maps a scripted model/list catalog: efforts extracted, defaultEffort/isDefault mapped, hidden row excluded (includeHidden:false)", async () => {
    const fake = fakeCodexSpawn(() => [], { modelList: [GPT_5_5, HIDDEN_ROW] });
    const provider = makeCodexModelsProvider({ spawn: fake.spawn });
    const models = await provider.list();
    expect(models).toEqual([
      { id: "gpt-5.5", displayName: "GPT-5.5", defaultEffort: "xhigh", supportedEfforts: ["xhigh", "low", "medium", "high"], isDefault: true },
    ]);
    // The hidden row's absence comes primarily from the server honoring includeHidden:false (mapModel
    // also drops hidden:true as defense-in-depth) — assert the provider actually requests that flag.
    const req = fake.requests.find((r) => r.method === "model/list");
    expect(req?.params).toEqual({ includeHidden: false });
  });

  it("hides reasoning efforts rookery cannot send (CLI 0.179.0 `persistent`) and keeps the rest in order", async () => {
    const row = { ...GPT_5_5, supportedReasoningEfforts: ["low", "max", "ultra", "persistent"].map((reasoningEffort) => ({ reasoningEffort, description: "..." })) };
    const provider = makeCodexModelsProvider({ spawn: fakeCodexSpawn(() => [], { modelList: [row] }).spawn });
    expect((await provider.list())?.[0]?.supportedEfforts).toEqual(["low", "max", "ultra"]);
  });

  it("spawns the catalog child with the same CODEX_HOME/env the turn children use (findings [25]/[26])", async () => {
    const fake = fakeCodexSpawn(() => [], { modelList: [GPT_5_5] });
    const provider = makeCodexModelsProvider({ spawn: fake.spawn, env: () => ({ CODEX_HOME: "/redir" }) });
    await provider.list();
    expect(fake.spawns[0]?.env).toMatchObject({ CODEX_HOME: "/redir" });
  });

  it("provisions the in-app codexApiKey (account/login/start) before model/list so an api-key-only deploy authenticates (finding [25])", async () => {
    const fake = fakeCodexSpawn(() => [], { modelList: [GPT_5_5], requiresOpenaiAuth: true });
    const provider = makeCodexModelsProvider({ spawn: fake.spawn, env: () => ({ CODEX_HOME: "/redir" }), apiKey: () => "sk-test" });
    const models = await provider.list();
    expect(models).not.toBeNull();
    expect(fake.requests.some((r) => r.method === "account/login/start")).toBe(true);
  });

  it("does not attempt apiKey provisioning when no in-app key is configured (uses ambient ~/.codex auth)", async () => {
    const fake = fakeCodexSpawn(() => [], { modelList: [GPT_5_5], requiresOpenaiAuth: true });
    await makeCodexModelsProvider({ spawn: fake.spawn }).list();
    expect(fake.requests.some((r) => r.method === "account/login/start")).toBe(false);
    expect(fake.requests.some((r) => r.method === "account/read")).toBe(false);
  });

  it("drops data[] rows without an id", async () => {
    const fake = fakeCodexSpawn(() => [], { modelList: [GPT_5_5, { displayName: "no id" }] });
    const provider = makeCodexModelsProvider({ spawn: fake.spawn });
    const models = await provider.list();
    expect(models).toHaveLength(1);
    expect(models![0]!.id).toBe("gpt-5.5");
  });

  it("an empty catalog is treated as a failed fetch (null), not an empty array", async () => {
    const fake = fakeCodexSpawn(() => [], { modelList: [] });
    const provider = makeCodexModelsProvider({ spawn: fake.spawn });
    expect(await provider.list()).toBeNull();
  });

  it("a spawn/handshake-level failure (child dies before answering initialize) returns null", async () => {
    const provider = makeCodexModelsProvider({ spawn: erroringSpawn });
    expect(await provider.list()).toBeNull();
  });

  it("a hung handshake (initialize never responds) times out to null", async () => {
    const fake = fakeCodexSpawn(() => [], { silentInitialize: true });
    const provider = makeCodexModelsProvider({ spawn: fake.spawn, timeoutMs: 20 });
    expect(await provider.list()).toBeNull();
  });

  it("caches a successful fetch — a second list() call reuses it without re-spawning", async () => {
    const fake = fakeCodexSpawn(() => [], { modelList: [GPT_5_5] });
    const provider = makeCodexModelsProvider({ spawn: fake.spawn });
    const first = await provider.list();
    const second = await provider.list();
    expect(first).toEqual(second);
    expect(fake.spawns.length).toBe(1); // only spawned once — the second call served from cache
  });

  it("a failing call does NOT cache — the next call re-spawns and can succeed", async () => {
    const good = fakeCodexSpawn(() => [], { modelList: [GPT_5_5] });
    let calls = 0;
    const spawn: CodexSpawn = (o) => {
      calls++;
      return calls === 1 ? erroringTransport() : good.spawn(o);
    };
    const provider = makeCodexModelsProvider({ spawn });
    expect(await provider.list()).toBeNull(); // first attempt fails, not cached
    const second = await provider.list();
    expect(second).not.toBeNull();
    expect(second![0]!.id).toBe("gpt-5.5");
    expect(calls).toBe(2); // re-spawned after the failure
  });
});

it("preserves authoritative service tiers and distinguishes absent from excluded Fast", async () => {
  const tiers = [{id: "default", name: "Standard", description: "regular"}, {id: "fast", name: "Fast", description: "faster"}];
  const fake = fakeCodexSpawn(() => [], {modelList: [{...GPT_5_5, serviceTiers: tiers}, {id: "excluded", serviceTiers: []}, {id: "unknown"}]});
  const rows = await makeCodexModelsProvider({spawn: fake.spawn}).list();
  expect(rows?.[0]?.serviceTiers).toEqual(tiers);
  expect(rows?.[1]?.serviceTiers).toEqual([]);
  expect(rows?.[2]).not.toHaveProperty("serviceTiers");
});

it("preserves CLI 0.169.0 priority/Fast capability metadata without renaming its id", async () => {
  const tier = { id: "priority", name: "Fast", description: "" };
  const fake = fakeCodexSpawn(() => [], { modelList: [{ ...GPT_5_5, id: "gpt-6.1-sol", serviceTiers: [tier] }] });
  const rows = await makeCodexModelsProvider({ spawn: fake.spawn }).list();
  expect(rows?.[0]?.serviceTiers).toEqual([tier]);
});
