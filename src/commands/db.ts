// `layero db` — базы организации из терминала (DX-03).
//
// 🚨 Зачем команда вообще. Продукт обещает «весь бэкенд — это база», но завести
// базу можно было только в панели или сырой ручкой `POST /organizations/<org>/
// databases`: у CLI существовала одна команда `data env`, показывающая ключ УЖЕ
// существующей базы. Сборка приложения из терминала упиралась в переход в
// браузер, а агент в CI — в чтение исходников платформы ради адреса ручки.
//
// ⚠️ Организация выбирается явно (`--org`) или единственная доступная. Угадывать
// «первую попавшуюся» из нескольких нельзя: базы стоят денег и живут в разных
// командах.
import { readFile } from "node:fs/promises";
import readline from "node:readline/promises";
import chalk from "chalk";
import { ApiClient, DatabaseSummary } from "../api.js";
import { dashboardOrigin } from "../urls.js";
import { loadConfig } from "../config.js";
import { loadProjectConfig } from "../project-config.js";
import { LayeroError, detectMode, emit } from "../agent.js";
import { dbSpecText } from "../ladder.js";

interface DbOptions {
  org?: string;
  json?: boolean;
  project?: string;
  gb?: number;
  command?: string;
  /** Файл со скриптом; `-` — stdin (R2-05). */
  file?: string;
  yes?: boolean;
  /** Флаги платного заказа. Существуют РАДИ ОТКАЗА, а не ради работы — см.
   *  `dbCreateCmd`. */
  cpu?: number;
  ram?: number;
  dedicated?: boolean;
  /** Подтверждённая цена доп. Nano, ₽ в месяц (T-20261208-6). */
  confirmPrice?: number;
}

export async function orgOf(api: ApiClient, opts: DbOptions): Promise<string> {
  if (opts.org) return opts.org;
  const orgs = await api.listOrganizations();
  if (orgs.length === 1) return orgs[0]!.slug;
  const own = orgs.filter((o) => o.kind === "personal");
  if (own.length === 1) return own[0]!.slug;
  throw new LayeroError(
    "org_unknown",
    `у вас несколько организаций: ${orgs.map((o) => o.slug).join(", ")}`,
    "укажите нужную: --org <slug>",
  );
}

/** База по имени, слагу или id — как её назвал человек. */
export async function pick(api: ApiClient, org: string, ref: string): Promise<DatabaseSummary> {
  const list = await api.listDatabases(org);
  const needle = ref.trim().toLowerCase();
  const found = list.find(
    (d) =>
      d.id === ref ||
      (d.name_slug ?? "").toLowerCase() === needle ||
      d.name.toLowerCase() === needle,
  );
  if (!found) {
    throw new LayeroError(
      "database_unknown",
      `в организации «${org}» нет базы «${ref}»`,
      list.length
        ? `есть: ${list.map((d) => d.name_slug ?? d.name).join(", ")}`
        : "заведите базу: layero db create <имя>",
    );
  }
  return found;
}

function gb(bytes: number | null | undefined): string {
  if (!bytes) return "—";
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} ГБ`;
}

/**
 * Что сказать про деньги у этой базы. Пусто — платить не за что.
 *
 * 🚨 КАЖДОМУ СОСТОЯНИЮ СВОЯ ФРАЗА, И ЭТО НЕ УКРАШЕНИЕ. У базы с закрытым
 * доступом обещать списание — неправда: списывать уже пробовали и не вышло.
 * Одна строка на все состояния была бы верной ровно в одном из них.
 *
 * Даты приходят от сервера уже посчитанными: правила лестницы живут там, и
 * вторая их реализация в CLI разошлась бы с панелью молча.
 */
export function billingLine(d: DatabaseSummary): string | null {
  const b = d.billing;
  if (!b) return null;
  const rub = (b.price_month_kopecks / 100).toLocaleString("ru-RU");
  const when = (iso?: string | null) =>
    iso ? new Date(iso).toLocaleDateString("ru-RU", { day: "numeric", month: "long" }) : null;

  if (b.status === "suspended") {
    const gone = when(b.terminate_at);
    return chalk.red(
      gone
        ? `${rub} ₽/мес · доступ закрыт за неоплату, удалим ${gone}`
        : `${rub} ₽/мес · доступ закрыт за неоплату`,
    );
  }
  if (b.status === "past_due") {
    const till = when(b.paid_until);
    return chalk.yellow(
      till
        ? `${rub} ₽/мес · оплата не прошла, работает по ${till}`
        : `${rub} ₽/мес · оплата не прошла`,
    );
  }
  // С 15.11 база оплачивается с баланса организации по часам, пока работает:
  // ни предоплаты, ни даты списания нет. `next_charge_at` и `paid_until` —
  // след карточной модели, и строка с датой списания обещала бы списание, которого
  // не будет. Фраза та же, что в панели (окно заказа базы).
  return chalk.dim(`${rub} ₽/мес · списывается с баланса каждый час, пока база работает`);
}


export async function dbListCmd(opts: DbOptions): Promise<void> {
  const mode = detectMode();
  const api = new ApiClient(await loadConfig());
  const org = await orgOf(api, opts);
  const list = await api.listDatabases(org);

  if (mode.json || opts.json) {
    emit({ event: "databases", org, databases: list });
    return;
  }
  if (!list.length) {
    console.log(chalk.dim(`в организации «${org}» баз нет — layero db create <имя>`));
    return;
  }
  for (const d of list) {
    const api_on = d.api_enabled ? chalk.green("API") : chalk.dim("без API");
    // 🚨 РАЗМЕЩЕНИЕ И ВЕРСИЯ — В СТРОКЕ, А НЕ ТОЛЬКО В `--json`. Их не было
    // вовсе: по выводу нельзя было отличить базу из тарифа от выделенного
    // инстанса за 7750 ₽ в месяц и узнать, какой там Postgres. Панель обе
    // вещи показывает, а приёмка (C2) спрашивает именно их.
    // Имена линейки 07.12 (T-20261208-6): «Nano», «Nano · платная» (доп. Nano
    // сверх первой) и «Small · 0,5 vCPU · 1 ГБ · диск 8 ГБ» — как в панели.
    const place =
      d.placement === "dedicated"
        ? d.spec ? dbSpecText(d.spec) : "выделенная"
        : d.placement === "external"
          ? "свой сервер"
          : d.billable ? "Nano · платная" : "Nano";
    const version = d.pg_version ? `PG${d.pg_version}` : chalk.dim("PG—");
    console.log(
      `${chalk.bold(d.name)}  ${chalk.dim(d.name_slug ?? "")}  ${d.status}  ` +
        `${place}  ${version}  ` +
        `${api_on}  проектов: ${d.projects_count}  ${gb(d.size_bytes)} из ${gb(d.quota_bytes)}`,
    );
    // 🚨 СРОК ОПЛАТЫ — ОТДЕЛЬНОЙ СТРОКОЙ, А НЕ ХВОСТОМ ПЕРВОЙ. Строка и так
    // на пределе ширины терминала, а это единственное, что решает, будет база
    // работать через неделю. Хвост, уезжающий за край, — то же молчание.
    const money = billingLine(d);
    if (money) console.log(`  ${money}`);
  }
}

/** Ждёт, пока база станет рабочей. `false` — не дождались за отведённое время.
 *
 * Опрос, а не подписка: ручки событий у нас нет, а держать соединение ради
 * одной строки состояния незачем. Потолок ожидания — своё число, а не «пока
 * не надоест»: выделенный кластер поднимается 7–13 минут, и повесить терминал
 * на всё это время нельзя. Не дождались — говорим об этом прямо.
 */
export async function waitUntilReady(
  api: ApiClient,
  org: string,
  name: string,
  timeoutMs = 90_000,
  pollMs = 2000,
): Promise<"active" | "creating" | "failed"> {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    try {
      const all = await api.listDatabases(org);
      const mine = all.find((d) => d.name === name);
      if (mine && mine.status === "active") return "active";
      if (mine && mine.status === "failed") return "failed";
    } catch {
      // Сеть моргнула — это не повод объявлять базу несозданной.
    }
    await new Promise((r) => setTimeout(r, pollMs));
  }
  return "creating";
}


export async function dbCreateCmd(name: string, opts: DbOptions): Promise<void> {
  const mode = detectMode();
  // 🚨 `--gb` НЕ ДЕЛАЛ НИЧЕГО, И МОЛЧАНИЕ БЫЛО ХУЖЕ ОТКАЗА. Поле уезжало на
  // сервер, а тот его не читает ни одним путём создания: у Shared объём задаёт
  // тариф, у выделенного — диск ступени. Человек называл число, получал базу
  // другого размера и не знал почему (приёмка C9).
  if (opts.gb != null) {
    throw new LayeroError(
      "gb_not_supported",
      "объём базы так не выбирается",
      "у базы из тарифа объём задан тарифом, у выделенного инстанса — диском " +
        "ступени: закажите нужную ступень в панели",
    );
  }
  // 🚨 ПЛАТНЫЙ ЗАКАЗ ИЗ ТЕРМИНАЛА НЕВОЗМОЖЕН, И СКАЗАТЬ ОБ ЭТОМ НАДО СЛОВАМИ.
  // Дело не в лени: у заказа выделенного инстанса есть цена и заморозка денег
  // на карте. Карту в терминале не привяжешь, сумму подтвердить негде, а
  // «списали, потому что вы набрали команду» — не тот способ брать деньги.
  //
  // Отказ называет причину и ведёт туда, где заказ возможен. Молчаливое
  // создание Shared вместо выделенного было бы хуже отказа: человек получил бы
  // не то, что просил, и узнал бы об этом по нехватке мощности.
  const config = await loadConfig();
  if (opts.dedicated || opts.cpu != null || opts.ram != null) {
    throw new LayeroError(
      "dedicated_needs_panel",
      "выделенная база из терминала не заказывается",
      "Small, Medium и Large заказываются в панели — там видны цена с Pro и без и " +
        "что спишем с баланса: " + `${dashboardOrigin(config.apiUrl)}/databases?new=1`,
    );
  }
  const api = new ApiClient(config);
  const org = await orgOf(api, opts);
  // 🚨 ФЛАГА «БЕЗ НАПОЛНЕНИЯ» БОЛЬШЕ НЕТ. Он существовал, пока пресет
  // заводил три таблицы с примерами: человек со своей схемой получал чужие
  // таблицы молча, и отказаться было нечем. Тестовых таблиц в пресете не
  // осталось — он настраивает роли, функцию состояния и умолчания прав,
  // и вычищать после него нечего. Значит и отказываться не от чего.
  const created = await api.createDatabase(org, { name, expected_price_month: opts.confirmPrice })
    .catch((err: unknown) => {
    // Вторая общая база — дополнительная Nano, платная (линейка 07.12): сервер
    // отвечает 409 с ценой ЭТОЙ организации; без подтверждения не заказываем.
    const detail = detailOf(err);
    if (detail?.code === "extra_nano_needs_confirmation") {
      const price = Number(detail.price_month);
      throw new LayeroError(
        "price_not_confirmed",
        `общая база у организации уже есть; следующая — дополнительная Nano, ${price.toLocaleString("ru-RU")} ₽ в месяц, по часам с баланса`,
        `подтвердите цену: layero db create ${name}${opts.org ? ` --org ${opts.org}` : ""} --confirm-price ${price}` +
          ` — или закажите в панели: ${dashboardOrigin(config.apiUrl)}/databases?new=1`,
      );
    }
    if (detail?.code === "balance_short") {
      throw new LayeroError("balance_short", String(detail.message ?? "на балансе не хватает денег"),
        "пополните баланс в панели: «Оплата» организации");
    }
    // 409 — место бесплатной базы занято или лимит тарифа (T-20261025-9):
    // общий совет «исправьте запрос» здесь ничего не говорил.
    if (err instanceof LayeroError && err.code === "http_409") {
      throw new LayeroError(err.code, err.message,
        "удалите ненужную базу (layero db list; удаление — в панели: Базы данных → база → Настройки) " +
          "или закажите выделенную базу (Small, Medium, Large) в панели");
    }
    throw err;
  });

  // 🚨 ЖДЁМ ГОТОВНОСТИ И В JSON (T-20261025-33, п. 1). Раньше событие уходило
  // сразу, пока база `creating`, и следующая команда агента (`data enable`,
  // `db sql`) получала 404 «база не найдена или не активна» — агент искал
  // ошибку в имени. Теперь событие несёт `status`, а `creating` после 90 с —
  // с подсказкой, что делать.
  const json = mode.json || opts.json;
  if (!json) process.stdout.write(`${chalk.dim("…")} готовим базу «${name}» в организации ${org}`);
  const state = await waitUntilReady(api, org, name);
  if (!json) process.stdout.write("\r\u001b[2K");

  // Пароль отдаётся ОДИН РАЗ — второй раз его не покажет никто, только
  // ротация. Поэтому он и в JSON-режиме, и в терминале.
  if (json) {
    // 🚨 Пароль — в ОДНОМ поле (T-20261025-12). Раньше он шёл ещё и отдельным
    // `password`: агент маскировал строку подключения и не замечал второе
    // поле, и пароль уезжал в вывод инструмента. `secrets` называет, что
    // маскировать.
    emit({ event: "database_created", org, name, connection_string: created.connection_string,
           secrets: ["connection_string"], status: state,
           ...(state === "creating"
             ? { next_action: `база ещё готовится — дождитесь status active в layero db list --org ${org} ` +
                 "(обычно до 2 минут), затем data enable / db sql" }
             : state === "failed"
               ? { next_action: "подготовка базы не удалась — удалите её в панели и создайте заново; " +
                   "повторится — напишите в поддержку" }
               : {}) });
    return;
  }
  // 🚨 БАЗА ЕЩЁ НЕ ГОТОВА В ЭТОТ МОМЕНТ. Ручка стала асинхронной: она пишет
  // намерение и возвращается, подготовка идёт минуты. Печатать «заведена» и
  // строку подключения сразу значит отправить человека к `psql`, который
  // ответит «database does not exist», — и он пойдёт искать причину в пароле.
  if (state === "active") {
    console.log(`${chalk.green("✓")} база «${name}» готова в организации ${org}`);
  } else {
    console.log(
      `${chalk.yellow("!")} база «${name}» ещё готовится — строка подключения ниже ` +
        "заработает, как только она поднимется",
    );
  }
  console.log(`\n  ${created.connection_string}`);
  console.log(
    chalk.dim(
      "\n  Пароль показывается один раз — сохраните строку подключения.\n" +
        "  Ключи Data API для фронтенда: layero data env",
    ),
  );
}

export async function dbConnectCmd(ref: string, opts: DbOptions): Promise<void> {
  const mode = detectMode();
  const api = new ApiClient(await loadConfig());
  const org = await orgOf(api, opts);
  const linked = await loadProjectConfig(process.cwd());
  const projectRef = opts.project ?? linked?.project_id;
  if (!projectRef) {
    throw new LayeroError(
      "project_unknown",
      "не понятно, какой проект подключать к базе",
      "запустите из каталога проекта или передайте --project <id|slug>",
    );
  }
  const project = await api.getProject(projectRef);
  const db = await pick(api, org, ref);
  await api.connectDatabaseToProject(org, db.id, project.id);

  if (mode.json || opts.json) {
    emit({ event: "database_connected", org, database: db.name, project: project.slug });
    return;
  }
  // 🚨 СЛЕДСТВИЙ У СВЯЗИ ДВА, и второе стоило отдельного разбора 09.09.2026.
  // Кроме строки подключения, связь проект↔база — ЕДИНСТВЕННЫЙ источник списка
  // разрешённых доменов Data API: представление `data_api_origins` собирает их
  // из `userdb_roles`. Пока здесь говорилось только про переменные, человек,
  // у которого сайт отбивался по CORS, не имел ни одной причины связать это со
  // своей ненажатой командой — а отказ шлюза именно её и советует.
  // 🚨 Что именно приедет и куда (G-11, 26.10). Клиент со статическим сайтом
  // увидел в переменных строку с паролем, не увидел ключей Data API и положил
  // их руками. А строка подключения в сборку не попадает вовсе — только в
  // контейнер серверного приложения, — адрес и ключ платформа кладёт в сборку сама.
  console.log(
    `${chalk.green("✓")} проект «${project.slug}» подключён к базе «${db.name}»\n` +
      chalk.dim(`  домены проекта разрешены для Data API базы «${db.name}»\n`) +
      chalk.dim("  в сборку сайта платформа сама положит адрес и публичный ключ Data API:\n") +
      chalk.dim("    VITE_LAYERO_DATA_URL / VITE_LAYERO_DATA_KEY (для Next.js — NEXT_PUBLIC_LAYERO_DATA_…);\n") +
      chalk.dim("    у сайта без сборки — файл /layero-data.js. Класть их через env set не нужно\n") +
      chalk.dim("  строка подключения с паролем — только серверному коду, в сборку и в браузер не попадает"),
  );
}

export async function dbDisconnectCmd(ref: string, opts: DbOptions): Promise<void> {
  // 🚨 ОБРАТНОГО ДЕЙСТВИЯ НЕ БЫЛО ВОВСЕ. `db connect` существовал с самого
  // начала, а отвязать проект от базы можно было только в панели — при том
  // что подсказка `env list` прямо звала сделать это командой. Приёмка (A7.6)
  // спрашивает именно её.
  const mode = detectMode();
  const api = new ApiClient(await loadConfig());
  const org = await orgOf(api, opts);
  const linked = await loadProjectConfig(process.cwd());
  const projectRef = opts.project ?? linked?.project_id;
  if (!projectRef) {
    throw new LayeroError(
      "project_unknown",
      "не понятно, какой проект отвязывать от базы",
      "запустите из каталога проекта или передайте --project <id|slug>",
    );
  }
  const project = await api.getProject(projectRef);
  const db = await pick(api, org, ref);
  await api.disconnectDatabaseFromProject(org, db.id, project.id);

  if (mode.json || opts.json) {
    emit({ event: "database_disconnected", org, database: db.name, project: project.slug });
    return;
  }
  // Обратная сторона той же связи: домены проекта перестают быть разрешёнными.
  // Молчать об этом — значит отдать человеку сайт, который перестанет отвечать
  // по причине, названной в другой команде.
  console.log(
    `${chalk.green("✓")} проект «${project.slug}» отвязан от базы «${db.name}»\n` +
      chalk.dim("  переменная уйдёт из окружения следующим деплоем, роль проекта удалена\n") +
      chalk.dim("  домены проекта больше не разрешены для Data API этой базы"),
  );
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

/** Текст запроса: `-c`/аргумент, `--file <путь>` или stdin (R2-05, 27.10).
 *  Миграции передавали как `-c "$(cat файл)"` — неудобно и упиралось в предел. */
async function sqlText(opts: DbOptions): Promise<string> {
  if (opts.file && opts.command) {
    throw new LayeroError("bad_format", "запрос задан дважды", "оставьте либо --file, либо текст запроса");
  }
  if (opts.file === "-") return readStdin();
  if (opts.file) {
    try {
      return await readFile(opts.file, "utf8");
    } catch {
      throw new LayeroError("bad_format", `не прочитать файл ${opts.file}`, "проверьте путь");
    }
  }
  if (opts.command === undefined && !process.stdin.isTTY) return readStdin();
  return opts.command ?? "";
}

export async function dbSqlCmd(ref: string, opts: DbOptions): Promise<void> {
  const mode = detectMode();
  const sql = (await sqlText(opts)).trim();
  if (!sql) {
    throw new LayeroError(
      "sql_missing",
      "нечего выполнять",
      'передайте запрос следом за именем базы: layero db sql моя-база "select 1", или файл: --file migrations/0001.sql',
    );
  }
  const api = new ApiClient(await loadConfig());
  const org = await orgOf(api, opts);
  const db = await pick(api, org, ref);
  const result = await api.queryDatabase(org, db.id, sql);

  if (mode.json || opts.json) {
    emit({ event: "query_result", database: db.name, ...result });
    return;
  }
  // Скрипт из нескольких операторов отвечает по каждому — показываем все,
  // иначе миграция из десяти команд выглядит как «ничего не выполнилось».
  if (result.statements?.length) {
    for (const [i, one] of result.statements.entries()) {
      console.log(chalk.dim(`${i + 1}. ${one.sql.split("\n")[0]}`) + `  ${one.status ?? ""}`);
    }
  }
  if (result.columns.length) {
    console.log(chalk.bold(result.columns.join("\t")));
    for (const row of result.rows) console.log(row.map((c) => String(c ?? "")).join("\t"));
    console.log(chalk.dim(`\n${result.row_count} строк${result.truncated ? " (усечено)" : ""}`));
  } else if (!result.statements?.length) {
    console.log(result.status ?? "выполнено");
  }
}

/** `layero db delete <база> --yes` — как у проектов (R2-03, 27.10). Снос сразу:
 *  окна хранения нет, имя и адрес API освобождаются. */
export async function dbDeleteCmd(ref: string, opts: DbOptions): Promise<void> {
  const mode = detectMode();
  const api = new ApiClient(await loadConfig());
  const org = await orgOf(api, opts);
  const db = await pick(api, org, ref);
  if (!opts.yes) {
    if (!mode.interactive || mode.json || opts.json) {
      throw new LayeroError(
        "confirmation_required",
        `удаление базы «${db.name}» не подтверждено`,
        `повторите с --yes: layero db delete ${ref} --yes`,
      );
    }
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    try {
      const typed = (await rl.question(
        `База «${db.name}» и все её данные будут удалены безвозвратно, копии тоже.\n` +
          `Наберите имя базы, чтобы подтвердить: `,
      )).trim();
      if (typed !== db.name) {
        console.log(chalk.yellow("имя не совпало — отменено."));
        return;
      }
    } finally {
      rl.close();
    }
  }
  await api.deleteDatabase(org, db.id);
  if (mode.json || opts.json) {
    emit({ event: "database_deleted", org, database: db.name });
    return;
  }
  console.log(`${chalk.green("✓")} база «${db.name}» удалена; имя и адрес API снова свободны`);
}

/** Тело отказа сервера `{detail: {code, …}}` — из ApiError или из LayeroError
 *  с сырым ответом; `null`, если отказ не такой. */
function detailOf(err: unknown): any {
  const body = (err as { body?: string })?.body;
  if (typeof body !== "string") return null;
  try {
    const d = JSON.parse(body)?.detail;
    return d && typeof d === "object" ? d : null;
  } catch {
    return null;
  }
}
