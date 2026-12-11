/**
 * SQL 方言层：把"换一个存储后端就必须改 SQL 文本"的地方收敛到这里。
 *
 * 只收两种真的没有可移植写法的构造：
 *   1. 在 JSON 数组里找元素（现在用于模型别名）—— SQLite 用 `json_each`，
 *      PostgreSQL 用 `jsonb_array_elements_text` + `?`，MySQL 用 `JSON_CONTAINS`；
 *   2. 按小时/天分桶的时间表达式 —— SQLite 用 `strftime`，
 *      PostgreSQL 用 `date_trunc`，MySQL 用 `date_format`。
 *
 * 其余 SQL（`insert ... on conflict`、`coalesce`、窗口函数）刻意没有抽象：
 * 它们要么本来就跨库通用，要么由具体驱动的实现自己决定怎么写。
 * 这也是"框架 + 二次开发"的边界——框架不假装自己懂所有方言。
 *
 * 说明：`on conflict` 目前还有 12 处写在 repo.mjs 里，是接非 SQLite 存储之前
 * 必须收敛的最后一块；清单见 docs/porting.md。
 */

/** @typedef {{name:string, json:boolean, timeBucket:boolean, upsert:boolean}} DialectCapabilities */

const sqliteJsonArrayContains = (column) =>
  `exists (select 1 from json_each(${column}) where json_each.value = ?)`;

const sqliteTimeBucket = (column, unit) =>
  unit === 'day'
    ? `strftime('%Y-%m-%d', ${column})`
    : `strftime('%Y-%m-%dT%H:00:00Z', ${column})`;

export const DIALECTS = Object.freeze({
  sqlite: Object.freeze({
    name: 'sqlite',
    capabilities: Object.freeze({ name: 'sqlite', json: true, timeBucket: true, upsert: true }),
    /** 别名匹配：`where ${dialect.jsonArrayContains('models.aliases')}` */
    jsonArrayContains: sqliteJsonArrayContains,
    /** 时间分桶：`select ${dialect.timeBucket('created_at', 'hour')} as bucket` */
    timeBucket: sqliteTimeBucket,
  }),
});

/** 取方言；未知方言在启动期就报错，而不是等到某条 SQL 执行时才炸 */
export function getDialect(name = 'sqlite') {
  const dialect = DIALECTS[String(name).toLowerCase()];
  if (!dialect) {
    throw new Error(
      `未知的存储方言: ${name}。已实现: ${Object.keys(DIALECTS).join(', ')}；`
      + '接入新的存储后端请参考 docs/porting.md',
    );
  }
  return dialect;
}

/** 当前方言能力，用于 /admin/api/status 与启动自检 */
export function dialectCapabilities(name = 'sqlite') {
  return { ...getDialect(name).capabilities };
}

export const DEFAULT_DIALECT = 'sqlite';
