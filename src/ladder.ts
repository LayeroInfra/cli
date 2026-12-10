/**
 * Имена конфигураций — линейка 07.12 (T-20261207-1), как в панели и Telegram.
 *
 * 🚨 ЗЕРКАЛО: core `backend/app/core/db_ladder.py` (`DB_LADDER`, `spec_text`)
 * и панель `frontend/control-plane/src/lib/configLadder.ts`. Имя выводится из
 * железа: у Small пресет партнёра 1 · 1 ГБ, а обещаем 0,5 vCPU — так и пишем.
 * Железо вне шкалы (старые заказы из конфигуратора) имени не получает.
 */

/** (имя, cpu партнёра, память МБ, показываемый cpu) */
const DB_LADDER: ReadonlyArray<readonly [string, number, number, number]> = [
  ["Small", 1, 1024, 0.5],
  ["Medium", 1, 2048, 1],
  ["Large", 2, 4096, 2],
];

function num(v: number): string {
  return String(v).replace(".", ",");
}

export function dbTierName(cpu?: number | null, ramMb?: number | null): string | null {
  const row = DB_LADDER.find(([, c, r]) => c === cpu && r === ramMb);
  return row ? row[0] : null;
}

/** «Small · 0,5 vCPU · 1 ГБ · диск 8 ГБ» — тем же порядком, что сервер. */
export function dbSpecText(spec: { cpu?: number | null; ram_mb?: number | null; disk_gb?: number | null }): string {
  const row = DB_LADDER.find(([, c, r]) => c === spec.cpu && r === spec.ram_mb);
  const cpu = row ? row[3] : Number(spec.cpu ?? 0);
  const ram = Number(spec.ram_mb ?? 0);
  const ramText = ram >= 1024 ? `${num(ram / 1024)} ГБ` : `${ram} МБ`;
  const parts = [row ? row[0] : null, `${num(cpu)} vCPU`, ramText, spec.disk_gb ? `диск ${spec.disk_gb} ГБ` : null];
  return parts.filter(Boolean).join(" · ");
}

/** Память и процессор always-on: «512 МБ · 0,25 vCPU», как плитка панели. */
export function appSpecText(memoryMb: number, cpus: number): string {
  const ram = memoryMb >= 1024 ? `${num(memoryMb / 1024)} ГБ` : `${memoryMb} МБ`;
  return `${ram} · ${num(cpus)} vCPU`;
}

/** «1 290 ₽» — рубли без копеек, с неразрывным пробелом в разрядах. */
export function rub(kopecks: number): string {
  return `${Math.round(kopecks / 100).toLocaleString("ru-RU")} ₽`;
}

/**
 * Конфигурации приложения, которое засыпает при простое (T-20261210-3).
 *
 * 🚨 ЗЕРКАЛО: core `backend/app/core/runtime_tiers.py` (`RUNTIME_TIERS`). Новый
 * проект — всегда `free` (решение владельца 11.12: по умолчанию минимальная),
 * `pro` выбирают явно. Pro оформленный до 8 декабря 2026 года даёт 1 vCPU —
 * это решает сервер, здесь показываем текущую сетку.
 */
export const SLEEP_TIERS: ReadonlyArray<{ id: "free" | "pro"; label: string; memoryMb: number; cpus: number; note: string }> = [
  { id: "free", label: "Free", memoryMb: 256, cpus: 0.25, note: "на любом тарифе" },
  { id: "pro", label: "Pro", memoryMb: 1024, cpus: 0.5, note: "входит в тариф Pro" },
];
