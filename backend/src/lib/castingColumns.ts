/**
 * The dosing table innodose_casting_details_v2 belongs to the machine's data logger (on the gateway it already
 * exists). Inodose only READS it and never changes it. Some columns the screens use may not exist in the machine's
 * table (e.g. LADLE). For those, the query reads NULL instead of failing, so the field just shows empty.
 */
import type { Pool, RowDataPacket } from 'mysql2/promise';

/**
 * The logger stores one FLOW RATE_n column per second of the pour. How many depends on the machine's table
 * (40 on older loggers, 50 on the gateway): up to MAX_FLOW_COLS are read; the ones a table lacks read as NULL.
 */
export const MAX_FLOW_COLS = 120;
const flowCol = (i: number) => `FLOW RATE_${i}`;
const FLOW_COLS = Array.from({ length: MAX_FLOW_COLS }, (_, i) => flowCol(i + 1));

/**
 * The seconds of a pour that count: FLOW RATE_1 … FLOW RATE_<POURING TIME> (a 14.5 s pour keeps its 15th second).
 * A row without a pouring time keeps every stored second.
 */
const LAST_SECOND_SQL = `COALESCE(NULLIF(CEIL(c.\`POURING TIME\`), 0), ${MAX_FLOW_COLS})`;

/** Columns Inodose can live without: shown empty when the machine's table does not have them. */
const OPTIONAL = ['LADLE', 'DOSAGE / SEC', 'PATTERN ID', 'WEIGHT OF CASTING', 'FLOW OF INOCULANT', 'HEAT NO', 'CONTENT OF INOCULANT', 'CURRENT DAY DOSES', ...FLOW_COLS];

/**
 * Per-second dose values as one comma-separated string. Uses `DOSAGE / SEC` when it holds real values; when it is
 * empty or 0 (as on the gateway) the values are taken from the FLOW RATE_1 … FLOW RATE_40 columns.
 */
/**
 * Actual (measured) dose of one row, in grams: ONLY the total of its per-second flow values
 * FLOW RATE_1 + … + FLOW RATE_40 (g/s × 1 s each). WEIGHT OF INOCULANT is not used. A row without flow values = 0.
 */
/**
 * Each value is taken exactly as the database shows it (its text, e.g. 49.5123), added up as an exact DECIMAL and
 * rounded ONCE to 2 decimals (half up). Nothing is changed in the table; no float error creeps into the total.
 */
const exactCol = (i: number, cut: boolean) => {
  const v = `CAST(COALESCE(CONCAT(c.\`${flowCol(i)}\`), '0') AS DECIMAL(30,6))`;
  return cut ? `(CASE WHEN ${i} <= ${LAST_SECOND_SQL} THEN ${v} ELSE 0 END)` : v;
};
/**
 * Actual dose = FLOW RATE_1 + … + FLOW RATE_<pouring time>.
 * count: how many FLOW RATE_n columns to read (default all up to MAX_FLOW_COLS — for pools wrapped by
 * tolerateMissingCastingColumns, which turns the missing ones into NULL); cutAtPouringTime: false when the table
 * has no POURING TIME column.
 */
export function measuredDoseSql(count = MAX_FLOW_COLS, cutAtPouringTime = true): string {
  const n = Math.max(1, Math.min(MAX_FLOW_COLS, count));
  return `ROUND(${Array.from({ length: n }, (_, i) => exactCol(i + 1, cutAtPouringTime)).join(' + ')}, 2)`;
}
export const ACTUAL_DOSE_SQL = measuredDoseSql();

// The same FLOW RATE_n values ACTUAL_DOSE_SQL adds up, as the database shows them (text), so the chart's last point
// is always exactly the actual dose. A second not written yet (NULL) and a second after the pouring time stay
// empty entries, so the number of seconds that count can be read from it.
export const FLOW_RATES_SQL =
  `CONCAT_WS(',', ${FLOW_COLS.map((n, i) => `CASE WHEN ${i + 1} <= ${LAST_SECOND_SQL} THEN COALESCE(CONCAT(c.\`${n}\`), '') ELSE '' END`).join(', ')})`;

/** the per-second values of FLOW_RATES_SQL, exactly as stored (text; a second not written yet = '0') */
export const flowTexts = (f: unknown): string[] =>
  typeof f === 'string' && f.length ? f.split(',').map((x) => x.trim() || '0') : [];

/** how many seconds the logger has written so far (up to the last non-empty FLOW RATE_n) */
export function flowSampleCount(f: unknown): number {
  if (typeof f !== 'string' || !f.length) return 0;
  const parts = f.split(',');
  let n = parts.length;
  while (n > 0 && parts[n - 1].trim() === '') n--;
  return n;
}

/**
 * Running total of the stored per-second values, each point rounded to 2 decimals (half up). Added in exact
 * millionths (integers), so the last point is the same number as ACTUAL_DOSE_SQL — no float drift.
 * Trailing zero samples (after the pour) are not drawn; they add nothing to the total.
 */
export function exactCumulative(f: unknown): number[] {
  const all = flowTexts(f).slice(0, MAX_FLOW_COLS).map((x) => Math.round((Number(x) || 0) * 1e6));
  let end = all.length;
  while (end > 1 && !all[end - 1]) end--;
  let acc = 0;
  return all.slice(0, Math.max(1, end)).map((v) => {
    acc += v;
    return Math.sign(acc) * Math.round(Math.abs(acc) / 1e4) / 100;
  });
}
/**
 * " AND …" condition for a query on innodose_casting_details_v2 aliased `c`: keeps ONE row per dose. The PLC logger
 * sometimes stores the same dose twice (same second, same component); the later copy (higher id) is skipped, so
 * box counts, the dosage history, the bar chart and alerts count / show each box once.
 */
export const UNIQUE_DOSE_SQL = ` AND NOT EXISTS (SELECT 1 FROM innodose_casting_details_v2 dup
    WHERE dup.datetime = c.datetime AND dup.\`COMPONENT ID\` <=> c.\`COMPONENT ID\` AND dup.id < c.id)`;

/** A component id column without the PLC's NUL / space padding, e.g. componentKeySql('c.`COMPONENT ID`'). */
export const componentKeySql = (col: string) => `TRIM(REPLACE(${col}, CHAR(0), ''))`;

const RECHECK_MS = 60_000;

/**
 * Wraps pool.query so `c.\`<optional column>\`` becomes NULL when that column is missing from the table.
 * The table's column list is re-read once a minute (so a column added later is picked up without a restart).
 */
export function tolerateMissingCastingColumns(pool: Pool): Pool {
  let cols: Set<string> | null = null;
  let checkedAt = 0;
  const original = pool.query.bind(pool) as (sql: string, values?: unknown) => Promise<unknown>;
  async function columns(): Promise<Set<string>> {
    if (cols && Date.now() - checkedAt < RECHECK_MS) return cols;
    const [rows] = (await original(
      `SELECT column_name AS name FROM information_schema.columns
        WHERE table_schema = DATABASE() AND table_name = 'innodose_casting_details_v2'`,
    )) as [RowDataPacket[]];
    cols = new Set(rows.map((r) => String(r.name ?? r.NAME ?? r.COLUMN_NAME)));
    checkedAt = Date.now();
    return cols;
  }
  (pool as unknown as { query: unknown }).query = async (sql: unknown, values?: unknown) => {
    if (typeof sql === 'string' && sql.includes('innodose_casting_details_v2')) {
      const have = await columns();
      // Table missing entirely: leave the query alone (it reports the real error).
      if (have.size) {
        for (const c of OPTIONAL) {
          if (!have.has(c)) sql = (sql as string).split(`c.\`${c}\``).join('NULL');
        }
      }
    }
    return original(sql as string, values);
  };
  return pool;
}
