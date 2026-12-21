// Домены в CLI (AGENT-09).
import { describe, expect, it, vi, beforeEach } from "vitest";

const { getProject, listDomains, addDomain, getDomainInstructions, verifyDomain, removeDomain, setDomainWww, loadProjectConfig } =
  vi.hoisted(() => ({
    getProject: vi.fn(), listDomains: vi.fn(), addDomain: vi.fn(), setDomainWww: vi.fn(),
    getDomainInstructions: vi.fn(), verifyDomain: vi.fn(), removeDomain: vi.fn(),
    loadProjectConfig: vi.fn(),
  }));

vi.mock("../src/api.js", () => {
  class ApiError extends Error {
    constructor(message: string, public status: number, public body: string) { super(message); }
  }
  class ApiClient {
    getProject = getProject; listDomains = listDomains; addDomain = addDomain;
    getDomainInstructions = getDomainInstructions; verifyDomain = verifyDomain;
    removeDomain = removeDomain; setDomainWww = setDomainWww;
  }
  return { ApiClient, ApiError };
});
vi.mock("../src/config.js", () => ({ loadConfig: vi.fn(async () => ({ apiUrl: "x", token: "t" })) }));
vi.mock("../src/project-config.js", () => ({ loadProjectConfig }));

import { domainsAddCmd, domainsRemoveCmd, domainsVerifyCmd, domainsWwwCmd } from "../src/commands/domains.js";
import { setMode } from "../src/agent.js";

beforeEach(() => {
  vi.clearAllMocks();
  setMode({ agent: true, json: true, interactive: false, reason: "test" });
  loadProjectConfig.mockResolvedValue({ project_id: "p1" });
  getProject.mockResolvedValue({ id: "p1", slug: "site" });
  getDomainInstructions.mockResolvedValue({ checks: {}, records: [{ type: "A", name: "@", values: ["1.2.3.4"] }] });
});

describe("add", () => {
  it("не ждёт готовности — DNS расходится минутами, посередине человек", async () => {
    addDomain.mockResolvedValue({ id: "d1", domain: "example.com", ssl_status: "dns_pending", verified: false });
    await domainsAddCmd("example.com", { json: true });
    // Ключевое: verify НЕ вызывается. Крутиться в ожидании тут — сжигать
    // время впустую, у платформы есть фоновая перепроверка.
    expect(verifyDomain).not.toHaveBeenCalled();
    expect(addDomain).toHaveBeenCalledWith("p1", "example.com");
  });

  it("URL из адресной строки передаётся как есть — нормализует бэкенд", async () => {
    addDomain.mockResolvedValue({ id: "d1", domain: "shop.example.com", ssl_status: "dns_pending", verified: false });
    await domainsAddCmd("https://shop.example.com/page?x=1", { json: true });
    expect(addDomain).toHaveBeenCalledWith("p1", "https://shop.example.com/page?x=1");
  });

  it("на Free домен сохранён на паузе: агенту — пометка сервера и что делать", async () => {
    addDomain.mockResolvedValue({
      id: "d1", domain: "example.com", ssl_status: "dns_pending", verified: false, is_suspended: true,
      notice: "Домен example.com добавлен и заработает после оформления Pro.",
      next_action: "Расскажите пользователю: домен сохранён и включится сам после оформления Pro.",
      upgrade_url: "https://app.layero.ru/orgs/acme/billing?subscribe=month",
    });
    const out: string[] = [];
    const spy = vi.spyOn(process.stdout, "write").mockImplementation((s: string | Uint8Array) => {
      out.push(String(s));
      return true;
    });
    await domainsAddCmd("example.com", { json: true });
    spy.mockRestore();
    const ev = JSON.parse(out.find((l) => l.includes("domain_added")) ?? "{}");
    expect(ev.notice).toContain("заработает после оформления Pro");
    expect(ev.next_action).toContain("включится сам");
    expect(ev.upgrade_url).toContain("subscribe=month");
  });
});

describe("verify", () => {
  it("находит домен, даже если передали со схемой", async () => {
    listDomains.mockResolvedValue([{ id: "d1", domain: "example.com", verified: false, ssl_status: "dns_pending" }]);
    verifyDomain.mockResolvedValue({ id: "d1", domain: "example.com", verified: true, ssl_status: "active" });
    await domainsVerifyCmd("https://example.com", { json: true });
    expect(verifyDomain).toHaveBeenCalledWith("p1", "d1");
  });

  it("непривязанный домен — понятная ошибка", async () => {
    listDomains.mockResolvedValue([]);
    await expect(domainsVerifyCmd("nope.com", { json: true })).rejects.toThrow(/не привязан/);
  });
});

describe("remove", () => {
  it("403 объясняется через scope, а не сырым HTTP", async () => {
    const { ApiError } = await import("../src/api.js");
    listDomains.mockResolvedValue([{ id: "d1", domain: "example.com", verified: true, ssl_status: "active" }]);
    removeDomain.mockRejectedValue(new (ApiError as any)("forbidden", 403, "{}"));
    // Подсказка живёт в next_action, а не в message: агент читает именно её.
    const err = await domainsRemoveCmd("example.com", { json: true, yes: true }).catch((e) => e);
    expect(err.code).toBe("forbidden");
    expect(err.next_action).toMatch(/admin/);
    expect(err.message).toMatch(/нет прав/);
  });
});

/** Собрать JSON-событие, которое команда написала в stdout. */
async function capture(event: string, run: () => Promise<void>): Promise<any> {
  const out: string[] = [];
  const spy = vi.spyOn(process.stdout, "write").mockImplementation((s: string | Uint8Array) => {
    out.push(String(s));
    return true;
  });
  try {
    await run();
  } finally {
    spy.mockRestore();
  }
  return JSON.parse(out.find((l) => l.includes(`"${event}"`)) ?? "{}");
}

// До T-20261221-12 единственным способом получить www из CLI была вторая
// команда `add www.…` — она заводила отдельный домен с копией сайта без 301.
describe("www", () => {
  const WWW = { type: "CNAME", name: "www", values: ["cname.layero.ru"] };

  it("add не шлёт with_www — решает сервер; запись для www отдаётся агенту", async () => {
    addDomain.mockResolvedValue({
      id: "d1", domain: "example.com", ssl_status: "dns_pending", verified: false,
      agent_hint: "www.example.com is attached as a redirect companion of example.com",
    });
    getDomainInstructions.mockResolvedValue({
      checks: {}, records: [{ type: "A", name: "@", values: ["1.2.3.4"] }], companion_records: [WWW],
    });
    const ev = await capture("domain_added", () => domainsAddCmd("example.com", { json: true }));
    expect(addDomain).toHaveBeenCalledWith("p1", "example.com");
    expect(ev.www).toEqual({ domain: "www.example.com", redirects_to: "example.com", records: [WWW] });
    expect(ev.agent_hint).toContain("redirect companion");
  });

  it("--no-www — явный отказ, и поля www в событии нет", async () => {
    addDomain.mockResolvedValue({ id: "d1", domain: "example.com", ssl_status: "dns_pending", verified: false });
    const ev = await capture("domain_added", () => domainsAddCmd("example.com", { json: true, www: false }));
    expect(addDomain).toHaveBeenCalledWith("p1", "example.com", false);
    expect(ev.www).toBeUndefined();
  });

  it("domains www on включает спутника у самого домена, даже если передали www.…", async () => {
    listDomains.mockResolvedValue([{ id: "d1", domain: "example.com", verified: true, ssl_status: "issued" }]);
    setDomainWww.mockResolvedValue({ id: "d1", domain: "example.com" });
    getDomainInstructions.mockResolvedValue({ checks: {}, records: [], companion_records: [WWW] });
    const ev = await capture("domain_www", () => domainsWwwCmd("www.example.com", "on", { json: true }));
    expect(setDomainWww).toHaveBeenCalledWith("p1", "d1", true);
    expect(ev).toMatchObject({ domain: "example.com", www: "www.example.com", enabled: true, records: [WWW] });
  });

  it("domains www off отключает и записей не просит", async () => {
    listDomains.mockResolvedValue([{ id: "d1", domain: "example.com", verified: true, ssl_status: "issued" }]);
    setDomainWww.mockResolvedValue({ id: "d1", domain: "example.com" });
    const ev = await capture("domain_www", () => domainsWwwCmd("example.com", "off", { json: true }));
    expect(setDomainWww).toHaveBeenCalledWith("p1", "d1", false);
    expect(ev.records).toEqual([]);
    expect(getDomainInstructions).not.toHaveBeenCalled();
  });

  it("опечатка в on/off — отказ до запросов", async () => {
    const err = await domainsWwwCmd("example.com", "yes", { json: true }).catch((e) => e);
    expect(err.code).toBe("invalid_choice");
    expect(listDomains).not.toHaveBeenCalled();
  });

  it("отказ сервера (поддомен, чужая ветка) разворачивается в объяснение", async () => {
    const { ApiError } = await import("../src/api.js");
    listDomains.mockResolvedValue([{ id: "d1", domain: "example.com", verified: true, ssl_status: "issued" }]);
    setDomainWww.mockRejectedValue(new (ApiError as any)("conflict", 409, JSON.stringify({ detail: "www.example.com закреплён за другой веткой проекта" })));
    const err = await domainsWwwCmd("example.com", "on", { json: true }).catch((e) => e);
    expect(err.code).toBe("domain_rejected");
    expect(err.message).toContain("другой веткой");
  });
});
