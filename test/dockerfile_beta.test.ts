// Сборка по своему Dockerfile (бета, T-20261202): что говорит CLI.
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { detectProject } from "../src/detect.js";
import { dockerfilePlan } from "../src/commands/deploy.js";

const ROOT = mkdtempSync(path.join(os.tmpdir(), "layero-dfb-"));
afterAll(() => rmSync(ROOT, { recursive: true, force: true }));

function tree(name: string, files: Record<string, string | object>): string {
  const base = path.join(ROOT, name);
  for (const [rel, content] of Object.entries(files)) {
    const p = path.join(base, rel);
    mkdirSync(path.dirname(p), { recursive: true });
    writeFileSync(p, typeof content === "string" ? content : JSON.stringify(content));
  }
  return base;
}

describe("A9: layero.json {runtime: docker}", () => {
  it("детект называет тип docker, а не фреймворк по зависимостям", async () => {
    const cwd = tree("lj", {
      "package.json": { name: "x", scripts: { start: "node server.js" }, dependencies: { express: "^4" } },
      "server.js": "require('express')().listen(process.env.PORT)\n",
      "layero.json": { runtime: "docker" },
      Dockerfile: "FROM node:22-alpine\n",
    });
    const d = await detectProject(cwd);
    expect(d.runtime_kind).toBe("docker");
  });
});

describe("A8a: dry-run и Dockerfile", () => {
  const base = { runtimeKind: null, framework: "generic" };

  it("бета открыта — план «соберём по Dockerfile»", () => {
    const p = dockerfilePlan({ ...base, candidate: true, betaEnabled: true });
    expect(p).toMatchObject({ runtimeKind: "docker", framework: "docker", replaceHint: true });
  });

  it("бета закрыта — план прежний, подсказка про бету", () => {
    const p = dockerfilePlan({ ...base, candidate: true, betaEnabled: false });
    expect(p.runtimeKind).toBeNull();
    expect(p.note).toMatch(/not enabled for this organization/);
    expect(p.replaceHint).toBe(false);
  });

  it("не удалось спросить API — честное «не знаем»", () => {
    expect(dockerfilePlan({ ...base, candidate: true, betaEnabled: null }).note).toMatch(/log in/);
  });

  it("не кандидат (опознан фреймворк, есть index.html…) — ничего не меняется", () => {
    expect(dockerfilePlan({ runtimeKind: null, framework: "vite", candidate: false, betaEnabled: true }))
      .toEqual({ runtimeKind: null, framework: "vite", note: "", replaceHint: false });
  });

  it("проект уже docker — не «Nothing to build»", () => {
    const p = dockerfilePlan({ runtimeKind: "docker", framework: "generic", candidate: false, betaEnabled: null });
    expect(p).toMatchObject({ framework: "docker", replaceHint: true });
  });
});

describe("A12: deploy -t docker", () => {
  it("тип docker и синоним dockerfile принимаются", async () => {
    const { runtimeTypeOf } = await import("../src/commands/deploy.js");
    expect(runtimeTypeOf("docker")).toBe("docker");
    expect(runtimeTypeOf("Dockerfile")).toBe("docker");
  });
});
