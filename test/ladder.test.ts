// Имена линейки 07.12 (T-20261208-6) — зеркало core `db_ladder.py`.
import { describe, expect, it } from "vitest";
import { appSpecText, dbSpecText, dbTierName, rub } from "../src/ladder.js";

describe("ladder names", () => {
  it("dedicated databases are named by hardware; Small shows 0,5 vCPU", () => {
    expect(dbSpecText({ cpu: 1, ram_mb: 1024, disk_gb: 8 })).toBe("Small · 0,5 vCPU · 1 ГБ · диск 8 ГБ");
    expect(dbSpecText({ cpu: 1, ram_mb: 2048, disk_gb: 20 })).toBe("Medium · 1 vCPU · 2 ГБ · диск 20 ГБ");
    expect(dbSpecText({ cpu: 2, ram_mb: 4096, disk_gb: 40 })).toBe("Large · 2 vCPU · 4 ГБ · диск 40 ГБ");
    expect(dbTierName(4, 8192)).toBeNull();
    expect(dbSpecText({ cpu: 4, ram_mb: 8192, disk_gb: 80 })).toBe("4 vCPU · 8 ГБ · диск 80 ГБ");
  });

  it("always-on tiles and prices", () => {
    expect(appSpecText(512, 0.25)).toBe("512 МБ · 0,25 vCPU");
    expect(appSpecText(1024, 0.5)).toBe("1 ГБ · 0,5 vCPU");
    expect(rub(129_000).replace(/\s/g, " ")).toBe("1 290 ₽");
  });
});
