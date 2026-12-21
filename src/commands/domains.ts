import chalk from "chalk";
import { ApiClient, ApiError } from "../api.js";
import { loadConfig } from "../config.js";
import { loadProjectConfig } from "../project-config.js";
import { LayeroError, detectMode, emit } from "../agent.js";

/**
 * `layero domains …` (AGENT-09).
 *
 * Доменное API готово давно и работает в панели, но в CLI не было ни одной
 * команды — привязать домен из терминала было нельзя вовсе.
 *
 * Главная особенность сценария: ПОСЕРЕДИНЕ СТОИТ ЧЕЛОВЕК. Между «добавили
 * домен» и «домен работает» пользователь идёт к регистратору и правит DNS,
 * а распространение записей занимает от минут до часов. Поэтому `add` не
 * ждёт готовности: он показывает, что именно вписать, и заканчивается.
 * Проверку делает `verify` — и она тоже не крутится в ожидании, потому что
 * у платформы есть свой sweeper, перепроверяющий раз в 15 минут.
 */

interface DomainOptions {
  project?: string;
  json?: boolean;
  yes?: boolean;
  /** `--no-www` у `add`: commander кладёт сюда false. */
  www?: boolean;
}

type DnsRecord = { type: string; name: string; values: string[]; optional?: boolean };

/** Сертификат выпущен, домен обслуживается. */
function isLive(d: { verified: boolean; ssl_status: string }): boolean {
  return d.verified && (d.ssl_status === "issued" || d.ssl_status === "bring-your-own");
}

/** Записи адреса с www, если он подключён рядом с доменом (поле появилось
 *  в API вместе с www по умолчанию; у старого сервера его нет). */
function companionRecords(instr: unknown): DnsRecord[] {
  const recs = (instr as { companion_records?: DnsRecord[] } | null)?.companion_records;
  return Array.isArray(recs) ? recs : [];
}

function printRecords(records: DnsRecord[]): void {
  for (const r of records) {
    const opt = r.optional ? chalk.dim(" (необязательно)") : "";
    console.log(`  ${chalk.bold(r.type)}  ${r.name}${opt}`);
    for (const v of r.values) console.log(`       → ${v}`);
  }
}

async function resolveProjectId(
  api: ApiClient,
  opts: DomainOptions,
  cwd: string,
): Promise<{ id: string; slug: string }> {
  const linked = await loadProjectConfig(cwd);
  const ref = opts.project ?? linked?.project_id;
  if (!ref) {
    throw new LayeroError(
      "project_unknown",
      "не понятно, к какому проекту привязывать домен",
      "запусти из каталога проекта или передай --project <id|slug>",
    );
  }
  try {
    const p = await api.getProject(ref);
    return { id: p.id, slug: p.slug };
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) {
      throw new LayeroError(
        "project_not_found",
        `нет проекта с id/slug "${ref}"`,
        "посмотри список: layero projects list",
      );
    }
    throw err;
  }
}

function stateOf(d: { verified: boolean; ssl_status: string }): string {
  if (isLive(d)) return chalk.green("работает");
  if (d.ssl_status === "dns_pending") return chalk.yellow("ждёт DNS у регистратора");
  if (d.ssl_status === "cert_requested") return chalk.yellow("выпускается сертификат");
  if (d.ssl_status === "failed") return chalk.red("ошибка");
  return d.ssl_status;
}

export async function domainsListCmd(opts: DomainOptions): Promise<void> {
  const mode = detectMode();
  const api = new ApiClient(await loadConfig());
  const project = await resolveProjectId(api, opts, process.cwd());
  const rows = await api.listDomains(project.id);

  if (mode.json) {
    emit({ event: "domains", project: project.slug, domains: rows });
    return;
  }
  if (!rows.length) {
    console.log(chalk.dim(`у проекта "${project.slug}" нет своих доменов`));
    console.log(chalk.dim("добавить: layero domains add example.com"));
    return;
  }
  for (const d of rows) {
    const primary = d.is_primary ? chalk.cyan(" [основной]") : "";
    const target = d.redirect_to_domain_id
      ? rows.find((x) => x.id === d.redirect_to_domain_id)?.domain
      : undefined;
    const redirect = target ? chalk.dim(` → 301 на ${target}`) : "";
    console.log(`${d.domain}${primary}${redirect}  ${stateOf(d)}`);
    if (d.last_verification_error) {
      console.log(chalk.dim(`    ${d.last_verification_error}`));
    }
  }
}

export async function domainsAddCmd(domain: string, opts: DomainOptions): Promise<void> {
  const mode = detectMode();
  const api = new ApiClient(await loadConfig());
  const project = await resolveProjectId(api, opts, process.cwd());

  let created;
  try {
    // Без `--no-www` поле не шлём: сервер сам подключает www как
    // перенаправление. Вторая команда `add www.…` для этого не нужна — раньше
    // она заводила отдельный домен с копией сайта.
    created = opts.www === false
      ? await api.addDomain(project.id, domain, false)
      : await api.addDomain(project.id, domain);
  } catch (err) {
    // Отказы здесь — почти всегда про сам домен, и сырое «API POST … → 400»
    // не говорит пользователю ничего. Разворачиваем в объяснение.
    if (err instanceof ApiError && (err.status === 400 || err.status === 409 || err.status === 422)) {
      let detail = err.body;
      try {
        detail = JSON.parse(err.body)?.detail ?? err.body;
      } catch {
        /* тело не JSON — покажем как есть */
      }
      throw new LayeroError(
        "domain_rejected",
        `домен не принят: ${String(detail).slice(0, 300)}`,
        err.status === 409
          ? "домен уже привязан — к этому или другому проекту"
          : "проверь написание; платформенные адреса (*.layero.ru, *.layero.app) привязать нельзя — они и так твои",
      );
    }
    throw err;
  }
  const instr = await api.getDomainInstructions(project.id, created.id);
  const wwwRecords = companionRecords(instr);
  const wwwHost = `www.${created.domain}`;

  if (mode.json) {
    emit({
      event: "domain_added",
      domain: created.domain,
      domain_id: created.id,
      ssl_status: created.ssl_status,
      records: instr.records,
      ...(wwwRecords.length
        ? { www: { domain: wwwHost, redirects_to: created.domain, records: wwwRecords } }
        : {}),
      ...(created.agent_hint ? { agent_hint: created.agent_hint } : {}),
      ...(!created.is_suspended && created.notice ? { notice: created.notice } : {}),
      // Free: домен сохранён на паузе и включится сам после оформления Pro
      // (мягкий пейвол сервера, T-20261104-5) — фраза и что делать агенту.
      ...(created.is_suspended ? { notice: created.notice ?? undefined, upgrade_url: created.upgrade_url ?? undefined } : {}),
      // Ждать готовности здесь бессмысленно: DNS распространяется минутами,
      // а платформа сама перепроверяет фоном.
      next_action: (created.is_suspended && created.next_action) || "ask_user_to_add_dns_then_verify",
    });
    return;
  }

  console.log(chalk.green(`домен ${created.domain} добавлен к проекту "${project.slug}"`));
  if (created.notice) console.log(chalk.yellow(created.notice));
  console.log(`\n${chalk.bold("впиши эти записи у своего регистратора:")}\n`);
  printRecords(instr.records as DnsRecord[]);
  if (wwwRecords.length) {
    console.log(chalk.dim(`\n  и для ${wwwHost} — он перенаправляет на ${created.domain}:`));
    printRecords(wwwRecords);
  }
  if (created.is_suspended) {
    // На паузе проверка недоступна: домен включится сам после оформления Pro.
    console.log(chalk.dim("\nDNS расходится от нескольких минут до часа — записи можно добавить уже сейчас."));
    return;
  }
  console.log(
    chalk.dim(
      "\nDNS расходится от нескольких минут до часа. Проверить: layero domains verify " +
        created.domain +
        "\nМожно и не проверять вручную — платформа перепроверяет сама.",
    ),
  );
}

export async function domainsVerifyCmd(domain: string, opts: DomainOptions): Promise<void> {
  const mode = detectMode();
  const api = new ApiClient(await loadConfig());
  const project = await resolveProjectId(api, opts, process.cwd());
  const rows = await api.listDomains(project.id);
  const found = rows.find((d) => d.domain === domain.toLowerCase().replace(/^https?:\/\//, ""));
  if (!found) {
    throw new LayeroError(
      "domain_not_found",
      `домен "${domain}" не привязан к проекту "${project.slug}"`,
      "список: layero domains list",
    );
  }

  // Неразошедшийся DNS — ОЖИДАЕМОЕ промежуточное состояние, а не сбой:
  // между привязкой и работающим доменом стоит человек, правящий записи у
  // регистратора. API отвечает на это 400 (для него «подтвердить не
  // удалось» — отказ), но показывать пользователю ошибку там, где всё идёт
  // по плану, — значит пугать его на ровном месте. Разворачиваем в отчёт
  // о состоянии.
  let after;
  try {
    after = await api.verifyDomain(project.id, found.id);
  } catch (err) {
    if (err instanceof ApiError && err.status === 400) {
      const fresh = (await api.listDomains(project.id)).find((d) => d.id === found.id);
      after = fresh ?? found;
    } else {
      throw err;
    }
  }
  const instr = await api.getDomainInstructions(project.id, found.id);

  if (mode.json) {
    emit({
      event: "domain_verified",
      domain: after.domain,
      verified: after.verified,
      ssl_status: after.ssl_status,
      checks: instr.checks,
      next_check_at: after.next_check_at ?? undefined,
      error: after.last_verification_error ?? undefined,
    });
    return;
  }

  if (isLive(after)) {
    console.log(chalk.green(`${after.domain} — работает`));
    return;
  }
  console.log(`${after.domain} — ${stateOf(after)}`);
  const c = instr.checks;
  const mark = (v: boolean | null | undefined) =>
    v === true ? chalk.green("✓") : v === false ? chalk.red("✗") : chalk.dim("—");
  console.log(
    `  A ${mark(c.a_ok)}   CNAME ${mark(c.cname_ok)}   TXT ${mark(c.txt_ok)}   владение ${mark(c.ownership_ok)}`,
  );
  if (after.last_verification_error) {
    console.log(chalk.dim(`  ${after.last_verification_error}`));
  }
  if (after.next_check_at) {
    console.log(chalk.dim(`  платформа перепроверит сама: ${after.next_check_at}`));
  }
}

export async function domainsPrimaryCmd(domain: string, opts: DomainOptions): Promise<void> {
  const api = new ApiClient(await loadConfig());
  const project = await resolveProjectId(api, opts, process.cwd());
  const rows = await api.listDomains(project.id);
  const found = rows.find((d) => d.domain === domain.toLowerCase());
  if (!found) {
    throw new LayeroError("domain_not_found", `домен "${domain}" не привязан`, "layero domains list");
  }
  const out = await api.makeDomainPrimary(project.id, found.id);
  if (detectMode().json) {
    emit({ event: "domain_primary", domain: out.domain });
    return;
  }
  console.log(chalk.green(`${out.domain} — теперь основной домен проекта`));
  console.log(chalk.dim("платформенный адрес будет 301-редиректить на него"));
}

/**
 * `layero domains www <домен> on|off` — адрес с www рядом с доменом.
 *
 * `on` подключает `www.<домен>` как перенаправление (301) на сам домен; если
 * www уже был заведён отдельным доменом в этом проекте, сервер сшивает пару,
 * и копия сайта на втором адресе исчезает. `off` отключает адрес с www.
 */
export async function domainsWwwCmd(domain: string, state: string, opts: DomainOptions): Promise<void> {
  const mode = detectMode();
  const wanted = state.trim().toLowerCase();
  if (wanted !== "on" && wanted !== "off") {
    throw new LayeroError(
      "invalid_choice",
      `ожидалось on или off, а пришло "${state}"`,
      "layero domains www example.com on",
    );
  }
  const enabled = wanted === "on";
  const api = new ApiClient(await loadConfig());
  const project = await resolveProjectId(api, opts, process.cwd());
  const rows = await api.listDomains(project.id);
  const bare = domain.toLowerCase().replace(/^https?:\/\//, "").replace(/^www\./, "");
  const found = rows.find((d) => d.domain === bare);
  if (!found) {
    throw new LayeroError(
      "domain_not_found",
      `домен "${bare}" не привязан к проекту "${project.slug}"`,
      "сначала привяжи сам домен: layero domains add " + bare,
    );
  }

  try {
    await api.setDomainWww(project.id, found.id, enabled);
  } catch (err) {
    if (err instanceof ApiError && (err.status === 400 || err.status === 409)) {
      let detail = err.body;
      try {
        detail = JSON.parse(err.body)?.detail ?? err.body;
      } catch {
        /* тело не JSON — покажем как есть */
      }
      throw new LayeroError(
        "domain_rejected",
        `адрес с www не изменён: ${String(detail).slice(0, 300)}`,
        "адрес с www бывает только у самого домена (example.com), не у поддомена",
      );
    }
    throw err;
  }
  const wwwHost = `www.${found.domain}`;
  const records = enabled
    ? companionRecords(await api.getDomainInstructions(project.id, found.id))
    : [];

  if (mode.json) {
    emit({
      event: "domain_www",
      domain: found.domain,
      www: wwwHost,
      enabled,
      records,
      next_action: enabled ? "ask_user_to_add_dns_then_verify" : "none",
    });
    return;
  }
  if (!enabled) {
    console.log(chalk.green(`${wwwHost} отключён`));
    console.log(chalk.dim("запись CNAME www у регистратора можно удалить"));
    return;
  }
  console.log(chalk.green(`${wwwHost} подключён и перенаправляет на ${found.domain} (301)`));
  if (records.length) {
    console.log(`\n${chalk.bold("запись у регистратора:")}\n`);
    printRecords(records);
  }
}

export async function domainsRemoveCmd(domain: string, opts: DomainOptions): Promise<void> {
  const mode = detectMode();
  const api = new ApiClient(await loadConfig());
  const project = await resolveProjectId(api, opts, process.cwd());
  const rows = await api.listDomains(project.id);
  const found = rows.find((d) => d.domain === domain.toLowerCase());
  if (!found) {
    throw new LayeroError("domain_not_found", `домен "${domain}" не привязан`, "layero domains list");
  }

  // Снятие домена рвёт живой трафик и требует scope `admin` на стороне API.
  // Спрашиваем подтверждение — но только когда есть кому отвечать.
  if (!opts.yes && mode.interactive) {
    const readline = await import("node:readline/promises");
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    try {
      const a = (await rl.question(`снять ${found.domain} с проекта "${project.slug}"? [y/N]: `))
        .trim()
        .toLowerCase();
      if (a !== "y" && a !== "yes") {
        console.log(chalk.yellow("отменено."));
        return;
      }
    } finally {
      rl.close();
    }
  }

  try {
    await api.removeDomain(project.id, found.id);
  } catch (err) {
    if (err instanceof ApiError && err.status === 403) {
      throw new LayeroError(
        "forbidden",
        "у токена нет прав на удаление домена",
        "удаление необратимо и требует токена со scope `admin` — выпусти такой в настройках",
      );
    }
    throw err;
  }
  if (mode.json) {
    emit({ event: "domain_removed", domain: found.domain });
    return;
  }
  console.log(chalk.green(`${found.domain} снят с проекта`));
}
