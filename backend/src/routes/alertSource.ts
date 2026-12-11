/**
 * Which table + column the alert calculation reads the dosed amount from.
 * Table / column names come from the user, so they are only ever used after
 * being checked against information_schema (never concatenated unchecked).
 */
import type { Pool, RowDataPacket } from 'mysql2/promise';
import { measuredDoseSql, MAX_FLOW_COLS, UNIQUE_DOSE_SQL } from '../lib/castingColumns.ts';

export const DEFAULT_SOURCE = { table: 'innodose_casting_details_v2', column: 'WEIGHT OF INOCULANT' };

/** A usable source table must carry the columns the live-alert query joins on. */
const REQUIRED = ['id', 'datetime', 'COMPONENT ID', 'BOX COUNT'];
const NUMERIC = ['tinyint', 'smallint', 'mediumint', 'int', 'bigint', 'float', 'double', 'decimal'];

export interface SourceOptions { name: string; columns: string[] }

export async function listSourceOptions(p: Pool): Promise<SourceOptions[]> {
  const [rows] = await p.query<RowDataPacket[]>(
    `SELECT table_name AS t, column_name AS c, data_type AS d
       FROM information_schema.columns
      WHERE table_schema = DATABASE()
      ORDER BY table_name, ordinal_position`,
  );
  const byTable = new Map<string, { name: string; type: string }[]>();
  for (const r of rows) {
    const t = String(r.t);
    (byTable.get(t) ?? byTable.set(t, []).get(t)!).push({ name: String(r.c), type: String(r.d).toLowerCase() });
  }
  const out: SourceOptions[] = [];
  for (const [name, cols] of byTable) {
    const has = new Set(cols.map((c) => c.name));
    if (!REQUIRED.every((c) => has.has(c))) continue;
    out.push({ name, columns: cols.filter((c) => NUMERIC.includes(c.type) && c.name !== 'id').map((c) => c.name) });
  }
  return out;
}

/** The saved choice, falling back to the default if it is missing or no longer valid. */
export async function getAlertSource(p: Pool): Promise<{ table: string; column: string }> {
  let saved = DEFAULT_SOURCE;
  try {
    const [rows] = await p.query<RowDataPacket[]>('SELECT table_name, dose_column FROM alert_source WHERE id = 1');
    if (rows[0]) saved = { table: String(rows[0].table_name), column: String(rows[0].dose_column) };
  } catch { /* table not migrated yet → default */ }
  const opts = await listSourceOptions(p);
  const ok = opts.find((o) => o.name === saved.table)?.columns.includes(saved.column);
  return ok ? saved : DEFAULT_SOURCE;
}

/**
 * SQL for the actual dose of a row `c` of the alert source table. When that table has the per-second columns
 * FLOW RATE_1 … FLOW RATE_40 (the machine's innodose_casting_details_v2 does), the dose is MEASURED as their sum,
 * falling back to the chosen column for rows without per-second values. Otherwise just the chosen column.
 */
export async function actualDoseSql(p: Pool, src: { table: string; column: string }): Promise<string> {
  const cols = (await listSourceOptions(p)).find((o) => o.name === src.table)?.columns ?? [];
  // however many FLOW RATE_1, _2, … columns this table has (40, 50, …), read in order
  let flows = 0;
  while (flows < MAX_FLOW_COLS && cols.includes(`FLOW RATE_${flows + 1}`)) flows++;
  return flows ? measuredDoseSql(flows, cols.includes('POURING TIME')) : `c.${q(src.column)}`;
}

/**
 * Alerts are raised for Auto Mode doses only. SQL condition (starting with " AND ") that drops the Manual / Joystick
 * doses of the source table `c`: a row whose CURRENT DAY DOSES has a same-day entry in the PLC logger's
 * total_manual_dosing_time (that table only holds Manual / Joystick doses). '' when either side lacks the columns.
 */
export async function autoModeOnlySql(p: Pool, src: { table: string }): Promise<string> {
  // one alert per dose: the duplicate rows the PLC logger sometimes stores for the same dose are skipped
  const unique = src.table === 'innodose_casting_details_v2' ? UNIQUE_DOSE_SQL : '';
  return unique + await manualFilterSql(p, src);
}
async function manualFilterSql(p: Pool, src: { table: string }): Promise<string> {
  try {
    const [rows] = await p.query<RowDataPacket[]>(
      `SELECT table_name AS t, column_name AS c FROM information_schema.columns
        WHERE table_schema = DATABASE() AND table_name IN (?, 'total_manual_dosing_time')
          AND column_name IN ('CURRENT DAY DOSES', 'start_time')`,
      [src.table],
    );
    const has = (t: string, c: string) => rows.some((r) => String(r.t) === t && String(r.c) === c);
    if (!has(src.table, 'CURRENT DAY DOSES') || !has('total_manual_dosing_time', 'CURRENT DAY DOSES') || !has('total_manual_dosing_time', 'start_time')) return '';
    return ` AND NOT EXISTS (SELECT 1 FROM total_manual_dosing_time md
                 WHERE md.\`CURRENT DAY DOSES\` = c.\`CURRENT DAY DOSES\`
                   AND md.start_time >= DATE(c.datetime) AND md.start_time < DATE(c.datetime) + INTERVAL 1 DAY)`;
  } catch {
    return '';
  }
}

/** Current mode of a machine (machine_state); 'auto' when unknown. */
export async function machineMode(p: Pool, machineId = 1): Promise<string> {
  try {
    const [rows] = await p.query<RowDataPacket[]>('SELECT mode FROM machine_state WHERE machine_id = ? LIMIT 1', [machineId]);
    return String(rows[0]?.mode ?? 'auto');
  } catch {
    return 'auto';
  }
}

/** Validates then stores the choice. Returns an error message, or null when saved. */
export async function saveAlertSource(p: Pool, table: string, column: string): Promise<string | null> {
  const opts = await listSourceOptions(p);
  const t = opts.find((o) => o.name === table);
  if (!t) return `Table "${table}" cannot be used (it needs id, datetime, COMPONENT ID and BOX COUNT columns).`;
  if (!t.columns.includes(column)) return `Column "${column}" is not a numeric column of ${table}.`;
  await p.query(
    'INSERT INTO alert_source (id, table_name, dose_column) VALUES (1, ?, ?) ON DUPLICATE KEY UPDATE table_name = VALUES(table_name), dose_column = VALUES(dose_column)',
    [table, column],
  );
  return null;
}

/** Back-tick quote an identifier that has already been validated. */
export const q = (id: string) => '`' + id.replace(/`/g, '``') + '`';
