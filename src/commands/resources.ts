import chalk from "chalk";
import { ApiClient, ApiError, ProjectSummary, SleepTierId } from "../api.js";
import { loadConfig } from "../config.js";
import { loadProjectConfig } from "../project-config.js";
import { LayeroError, detectMode, emit } from "../agent.js";
import { dashboardOrigin } from "../urls.js";
import { SLEEP_TIERS, appSpecText } from "../ladder.js";

/**
 * `layero resources [set free|pro]` (T-20261210-3): ресурсы приложения, которое
 * засыпает при простое.
 *
 * Новый проект всегда начинает с Free — 0,25 vCPU · 256 МБ (владелец 11.12:
 * «по умолчанию минимально возможная»). Pro — 0,5 vCPU · 1 ГБ — входит в
 * тариф Pro и денег отдельно не стоит, поэтому `--confirm-price` здесь нет.
 * До этой команды поднять приложение до 1 ГБ можно было только в панели:
 * Java и .NET на 256 МБ не стартуют, и агент упирался в тупик.
 *
 * Сервер применяет конфигурацию со СЛЕДУЮЩЕГО деплоя — работающий контейнер
 * её не меняет. Поэтому `deploy --resources pro` выставляет её до сборки, а
 * `resources set` подсказывает передеплоить. Режим «Всегда включено» —
 * отдельный платный: `layero always-on`.
 */

interface ResourcesOptions {
  project?: string;
  json?: boolean;
}

async function projectOf(api: ApiClient, opts: ResourcesOptions): Promise<ProjectSummary> {
  const linked = await loadProjectConfig(process.cwd());
  const ref = opts.project ?? linked?.project_id;
  if (!ref) {
    throw new LayeroError(
      "project_unknown",
      "не понятно, для какого проекта ресурсы",
      "запустите из каталога проекта или передайте --project <id|slug>",
    );
  }
  try {
    return await api.getProject(ref);
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) {
      throw new LayeroError("project_not_found", `нет проекта с id/slug "${ref}"`, "посмотрите список: layero projects list");
    }
    throw err;
  }
}

export function sleepTierOf(name: string): SleepTierId {
  const id = name.trim().toLowerCase();
  if (id === "free" || id === "pro") return id;
  throw new LayeroError("tier_unknown", `нет конфигурации «${name}»`, "конфигурации: free, pro");
}

function currentTier(project: ProjectSummary): SleepTierId {
  return project.runtime_instance_tier === "pro" ? "pro" : "free";
}

function isStatic(project: ProjectSummary): boolean {
  return !project.project_type || project.project_type === "spa";
}

function settingsUrl(apiUrl: string, projectId: string): string {
  return `${dashboardOrigin(apiUrl)}/projects/${projectId}/settings/build`;
}

/** Always-on, если включён: подпись и железо. Ошибку чтения не роняем. */
async function alwaysOnActive(api: ApiClient, projectId: string) {
  try {
    const view = await api.getAlwaysOn(projectId);
    return view.active ?? null;
  } catch {
    return null;
  }
}

export async function resourcesShowCmd(opts: ResourcesOptions): Promise<void> {
  const config = await loadConfig();
  const api = new ApiClient(config);
  const project = await projectOf(api, opts);
  const tier = currentTier(project);
  const active = isStatic(project) ? null : await alwaysOnActive(api, project.id);
  if (detectMode().json || opts.json) {
    emit({
      event: "resources",
      project: project.slug,
      static: isStatic(project),
      mode: active ? "always_on" : "sleeps",
      instance_tier: tier,
      tiers: SLEEP_TIERS.map((t) => ({ tier: t.id, memory_mb: t.memoryMb, cpus: t.cpus, current: t.id === tier })),
      always_on: active ? { tier: active.label.toLowerCase(), memory_mb: active.memory_mb, cpus: active.cpus } : null,
      settings_url: settingsUrl(config.apiUrl, project.id),
    });
    return;
  }
  if (isStatic(project)) {
    console.log(`${chalk.bold(project.slug)}: статический сайт — его раздаёт платформа, ресурсы приложения не нужны`);
    return;
  }
  const t = SLEEP_TIERS.find((x) => x.id === tier)!;
  console.log(
    active
      ? `${chalk.bold(project.slug)}: ${chalk.green("всегда включено")} · ${active.label} · ${appSpecText(active.memory_mb, active.cpus)}`
      : `${chalk.bold(project.slug)}: засыпает при простое · ${t.label} · ${appSpecText(t.memoryMb, t.cpus)}`,
  );
  if (active) {
    console.log(chalk.dim("  Пока включено «Всегда включено», приложение работает на его конфигурации."));
    console.log(chalk.dim("  Если выключить, будет засыпать при простое с такими ресурсами:"));
  }
  for (const x of SLEEP_TIERS) {
    const mark = x.id === tier ? chalk.green(" ← сейчас") : "";
    console.log(`  ${x.label.padEnd(5)} ${appSpecText(x.memoryMb, x.cpus).padEnd(16)} ${chalk.dim(x.note)}${mark}`);
  }
  const p = opts.project ? ` --project ${opts.project}` : "";
  const other = tier === "free" ? "pro" : "free";
  console.log(chalk.dim(`\n  Сменить: layero resources set ${other}${p} — применится со следующего деплоя`));
  if (!active) console.log(chalk.dim(`  Без сна: layero always-on${p}`));
}

/**
 * Выставить конфигурацию. Общая часть `resources set` и `deploy --resources`:
 * отказ на Free (402 → `plan_limit` с текстом сервера) переводит общий
 * обработчик ошибок аккаунта.
 */
export async function applySleepTier(api: ApiClient, project: ProjectSummary, tier: SleepTierId): Promise<boolean> {
  if (isStatic(project)) {
    throw new LayeroError(
      "resources_unavailable",
      `${project.slug} — статический сайт: ресурсы приложения есть только у приложений с сервером`,
      "задайте тип приложения: layero deploy --type node_web | python_web | docker",
    );
  }
  if (currentTier(project) === tier) return false;
  await api.setInstanceTier(project.id, tier);
  return true;
}

export async function resourcesSetCmd(name: string, opts: ResourcesOptions): Promise<void> {
  const tier = sleepTierOf(name);
  const config = await loadConfig();
  const api = new ApiClient(config);
  const project = await projectOf(api, opts);
  const changed = await applySleepTier(api, project, tier);
  const t = SLEEP_TIERS.find((x) => x.id === tier)!;
  const active = await alwaysOnActive(api, project.id);
  if (detectMode().json || opts.json) {
    emit({ event: "resources_set", project: project.slug, instance_tier: tier, changed,
           applies: "next_deploy", always_on: active ? active.label.toLowerCase() : null });
    return;
  }
  const p = opts.project ? ` --project ${opts.project}` : "";
  console.log(changed
    ? `${chalk.green("✓")} ${project.slug}: ${t.label} · ${appSpecText(t.memoryMb, t.cpus)} — со следующего деплоя`
    : `${project.slug}: уже ${t.label} · ${appSpecText(t.memoryMb, t.cpus)}`);
  if (changed) console.log(chalk.dim(`  Применить сейчас: layero deploy${p}`));
  if (active) {
    console.log(chalk.dim(`  Сейчас включено «Всегда включено» (${active.label}): пока оно включено, приложение работает на его конфигурации.`));
  }
}
