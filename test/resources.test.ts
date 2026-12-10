import { describe, expect, it } from "vitest";
import { applySleepTier, sleepTierOf } from "../src/commands/resources.js";
import { LayeroError } from "../src/agent.js";
import { SLEEP_TIERS } from "../src/ladder.js";

/** Поддельный клиент: помнит, что выставили. */
function fakeApi() {
  const calls: Array<[string, string]> = [];
  return {
    calls,
    api: { setInstanceTier: async (id: string, tier: string) => { calls.push([id, tier]); return {}; } } as any,
  };
}

const project = (over: Record<string, unknown> = {}) =>
  ({ id: "p1", slug: "app", project_type: "docker", runtime_instance_tier: null, ...over }) as any;

describe("resources (T-20261210-3)", () => {
  it("knows only free and pro, case-insensitive", () => {
    expect(sleepTierOf("PRO")).toBe("pro");
    expect(sleepTierOf(" free ")).toBe("free");
    expect(() => sleepTierOf("basic")).toThrow(LayeroError);
  });

  it("a new project is free: setting free changes nothing", async () => {
    const { api, calls } = fakeApi();
    expect(await applySleepTier(api, project(), "free")).toBe(false);
    expect(calls).toEqual([]);
  });

  it("free → pro calls the server once", async () => {
    const { api, calls } = fakeApi();
    expect(await applySleepTier(api, project(), "pro")).toBe(true);
    expect(calls).toEqual([["p1", "pro"]]);
    expect(await applySleepTier(api, project({ runtime_instance_tier: "pro" }), "pro")).toBe(false);
  });

  it("a static site gets a clear refusal, not a server call", async () => {
    const { api, calls } = fakeApi();
    await expect(applySleepTier(api, project({ project_type: "spa" }), "pro")).rejects.toMatchObject({
      code: "resources_unavailable",
    });
    expect(calls).toEqual([]);
  });

  it("mirrors core runtime_tiers: free 256 MB · 0.25, pro 1 GB · 0.5", () => {
    expect(SLEEP_TIERS.map((t) => [t.id, t.memoryMb, t.cpus])).toEqual([
      ["free", 256, 0.25],
      ["pro", 1024, 0.5],
    ]);
  });
});
