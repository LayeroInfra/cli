import chalk from "chalk";
import { ApiClient, ApiError, AlwaysOnTier, AlwaysOnView } from "../api.js";
import { loadConfig } from "../config.js";
import { loadProjectConfig } from "../project-config.js";
import { LayeroError, detectMode, emit } from "../agent.js";
import { dashboardOrigin } from "../urls.js";
import { appSpecText, rub } from "../ladder.js";

/**
 * `layero always-on …` (T-20261208-6): приложение без сна — ступени Basic /
 * Plus / Max, оплата по часам с баланса организации.
 *
 * 🚨 ДЕНЬГИ — ТОЛЬКО С ПОДТВЕРЖДЁННОЙ ЦЕНОЙ. Включение и смена ступени
 * списывают с баланса, поэтому без `--confirm-price <₽>` команда ничего не
 * заказывает: показывает цену для ЭТОЙ организации (с Pro или без) и готовую
 * команду. Сервер сверяет подтверждённую цену со своей (409
 * `always_on_price_changed`) — цена, которую человек видел, и есть та, что
 * спишут.
 */

interface AlwaysOnOptions {
  project?: string;
  json?: boolean;
  confirmPrice?: number;
}

/** Ступень по имени: basic / plus / max (и прежние s / m / l). */
const TIER_IDS: Record<string, string> = { basic: "s", plus: "m", max: "l", s: "s", m: "m", l: "l" };

async function projectOf(api: ApiClient, opts: AlwaysOnOptions): Promise<{ id: string; slug: string }> {
  const linked = await loadProjectConfig(process.cwd());
  const ref = opts.project ?? linked?.project_id;
  if (!ref) {
    throw new LayeroError(
      "project_unknown",
      "не понятно, для какого проекта always-on",
      "запустите из каталога проекта или передайте --project <id|slug>",
    );
  }
  try {
    const p = await api.getProject(ref);
    return { id: p.id, slug: p.slug };
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) {
      throw new LayeroError("project_not_found", `нет проекта с id/slug "${ref}"`, "посмотрите список: layero projects list");
    }
    throw err;
  }
}

/** `--project x` в подсказке — если проект назван флагом, а не папкой. */
function projectFlag(opts: AlwaysOnOptions): string {
  return opts.project ? ` --project ${opts.project}` : "";
}

function orgPrice(t: AlwaysOnTier): number {
  return t.price_month_kopecks_org ?? t.price_month_kopecks;
}

function tierOf(view: AlwaysOnView, name: string): AlwaysOnTier {
  const id = TIER_IDS[name.trim().toLowerCase()];
  const t = id ? view.tiers?.find((x) => x.id === id) : undefined;
  if (!t) {
    throw new LayeroError(
      "tier_unknown",
      `нет ступени «${name}»`,
      `ступени: ${(view.tiers ?? []).map((x) => x.label.toLowerCase()).join(", ") || "basic, plus, max"}`,
    );
  }
  return t;
}

function settingsUrl(apiUrl: string, projectId: string): string {
  return `${dashboardOrigin(apiUrl)}/projects/${projectId}/settings#instance`;
}

/** Сервер отказал словами (`{code, message}`) или деньгами (402). */
function refusal(err: unknown): never {
  if (err instanceof ApiError) {
    let detail: any = null;
    try { detail = JSON.parse(err.body)?.detail; } catch { /* не JSON */ }
    if (err.status === 402 && detail?.code === "balance_short") {
      const topup = Number(detail.topup_kopecks ?? detail.shortfall_kopecks ?? 0);
      throw new LayeroError(
        "balance_short",
        detail.message ?? "на балансе не хватает денег",
        `пополните баланс${topup ? ` на ${rub(topup)}` : ""} в панели: «Оплата» организации`,
      );
    }
    if (detail && typeof detail === "object" && detail.message) {
      throw new LayeroError("always_on_refused", String(detail.message),
        detail.code ? `код платформы: ${detail.code}` : "");
    }
  }
  throw err;
}

function printView(view: AlwaysOnView, slug: string): void {
  const active = view.active;
  console.log(
    active
      ? `${chalk.bold(slug)}: ${chalk.green("всегда включено")} · ${active.label} · ${appSpecText(active.memory_mb, active.cpus)}`
      : `${chalk.bold(slug)}: засыпает при простое`,
  );
  if (view.ineligible_text) {
    console.log(chalk.yellow(`  ${view.ineligible_text}`));
    return;
  }
  for (const t of view.tiers ?? []) {
    const mark = active?.tier === t.id ? chalk.green(" ← сейчас") : "";
    const state = !t.available ? chalk.dim("  скоро") : !t.fits && active?.tier !== t.id ? chalk.dim("  нет мест") : "";
    console.log(`  ${t.label.padEnd(6)} ${rub(orgPrice(t)).padStart(8)}/мес  ${appSpecText(t.memory_mb, t.cpus)}${state}${mark}`);
  }
  console.log(chalk.dim("  Оплата по часам с баланса организации; цены — для этой организации."));
}

export async function alwaysOnShowCmd(opts: AlwaysOnOptions): Promise<void> {
  const config = await loadConfig();
  const api = new ApiClient(config);
  const project = await projectOf(api, opts);
  const view = await api.getAlwaysOn(project.id);
  if (detectMode().json || opts.json) {
    emit({ event: "always_on", project: project.slug, enabled: view.enabled,
           active: view.active ?? null, ineligible: view.ineligible ?? null,
           tiers: (view.tiers ?? []).map((t) => ({ tier: t.label.toLowerCase(), price_month: orgPrice(t) / 100,
             memory_mb: t.memory_mb, cpus: t.cpus, available: t.available, fits: t.fits })),
           settings_url: settingsUrl(config.apiUrl, project.id) });
    return;
  }
  if (!view.enabled) {
    console.log(chalk.dim("always-on этой организации недоступен"));
    return;
  }
  printView(view, project.slug);
  if (!view.ineligible) {
    const p = projectFlag(opts);
    const other = (view.tiers ?? []).find((t) => t.available && t.id !== view.active?.tier);
    console.log(chalk.dim(view.active
      ? (other ? `\n  Сменить: layero always-on set ${other.label.toLowerCase()}${p} --confirm-price ${orgPrice(other) / 100}` : "") +
        `\n  Выключить: layero always-on off${p}`
      : `\n  Включить: layero always-on on ${(other?.label ?? "basic").toLowerCase()}${p} --confirm-price ${other ? orgPrice(other) / 100 : ""}`));
  }
}

export async function alwaysOnSetCmd(name: string, opts: AlwaysOnOptions): Promise<void> {
  const config = await loadConfig();
  const api = new ApiClient(config);
  const project = await projectOf(api, opts);
  const view = await api.getAlwaysOn(project.id);
  if (!view.enabled || view.ineligible) {
    throw new LayeroError("always_on_unavailable",
      view.ineligible_text ?? "always-on этой организации недоступен", settingsUrl(config.apiUrl, project.id));
  }
  const t = tierOf(view, name);
  const price = orgPrice(t) / 100;
  const change = !!view.active;
  if (view.active?.tier === t.id) {
    throw new LayeroError("always_on_refused", `уже включена ступень ${t.label}`, "");
  }
  if (opts.confirmPrice == null) {
    throw new LayeroError(
      "price_not_confirmed",
      `${t.label} — ${rub(orgPrice(t))} в месяц, по часам с баланса организации`,
      `подтвердите цену: layero always-on ${change ? "set" : "on"} ${t.label.toLowerCase()}${projectFlag(opts)} --confirm-price ${price}` +
        ` — или включите в панели: ${settingsUrl(config.apiUrl, project.id)}`,
    );
  }
  const updated = await api.setAlwaysOn(project.id, t.id, opts.confirmPrice, change).catch(refusal);
  if (detectMode().json || opts.json) {
    emit({ event: "always_on_set", project: project.slug, tier: t.label.toLowerCase(), price_month: price,
           active: updated.active ?? null });
    return;
  }
  console.log(`${chalk.green("✓")} ${project.slug}: всегда включено · ${t.label} · ${rub(orgPrice(t))}/мес` +
    (change ? " — приложение перезапустится с новыми ресурсами" : ""));
}

export async function alwaysOnOffCmd(opts: AlwaysOnOptions): Promise<void> {
  const config = await loadConfig();
  const api = new ApiClient(config);
  const project = await projectOf(api, opts);
  await api.turnOffAlwaysOn(project.id).catch(refusal);
  if (detectMode().json || opts.json) {
    emit({ event: "always_on_off", project: project.slug });
    return;
  }
  console.log(`${chalk.green("✓")} ${project.slug}: снова засыпает при простое, списания остановлены`);
}
