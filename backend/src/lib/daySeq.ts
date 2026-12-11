/**
 * Box labels "B-<n>", n = the current day dose number (PLC N7:20, `CURRENT DAY DOSES`), for Auto Mode doses
 * (innodose_casting_details_v2) and Manual / Joystick doses (manual_dose_log). The BOX COUNT column is not used.
 */
import type { Pool, RowDataPacket } from 'mysql2/promise';

const pad = (n: number) => String(n).padStart(2, '0');
/** local calendar day of a DB datetime, "YYYY-MM-DD" */
export function dayOf(d: Date | string): string {
  const t = d instanceof Date ? d : new Date(String(d).replace(' ', 'T'));
  return `${t.getFullYear()}-${pad(t.getMonth() + 1)}-${pad(t.getDate())}`;
}

export interface DayLabels {
  /** innodose_casting_details_v2 row id -> label */
  v2: Map<number, string>;
  /** manual_dose_log id -> label */
  manual: Map<number, string>;
}

/**
 * Labels of every dose on the given days: "B-<current day dose>".
 *   Auto Mode rows: the row's `CURRENT DAY DOSES` (PLC N7:20, saved by the PLC logger)
 *   Manual / Joystick doses: N7:20 read by the app when the dose stopped (manual_dose_log.day_dose_no)
 * Without that number (old rows / column missing / read failed) the dose's position in the day is used.
 */
export async function dayLabels(p: Pool, days: string[]): Promise<DayLabels> {
  const out: DayLabels = { v2: new Map(), manual: new Map() };
  for (const d of [...new Set(days)].filter(Boolean)) {
    let v2: RowDataPacket[];
    try {
      [v2] = await p.query<RowDataPacket[]>(
        `SELECT id, datetime AS t, \`CURRENT DAY DOSES\` AS dd FROM innodose_casting_details_v2
          WHERE datetime >= ? AND datetime < DATE_ADD(?, INTERVAL 1 DAY)`,
        [d, d],
      );
    } catch {
      [v2] = await p.query<RowDataPacket[]>(
        `SELECT id, datetime AS t, NULL AS dd FROM innodose_casting_details_v2
          WHERE datetime >= ? AND datetime < DATE_ADD(?, INTERVAL 1 DAY)`,
        [d, d],
      );
    }
    let man: RowDataPacket[] = [];
    try {
      [man] = await p.query<RowDataPacket[]>(
        `SELECT id, start_time AS t, day_dose_no AS dd FROM manual_dose_log
          WHERE start_time >= ? AND start_time < DATE_ADD(?, INTERVAL 1 DAY)`,
        [d, d],
      );
    } catch { /* table / column not there yet */ }
    const all = [
      ...v2.map((r) => ({ src: 'v2' as const, id: Number(r.id), t: new Date(r.t).getTime(), dd: r.dd })),
      ...man.map((r) => ({ src: 'manual' as const, id: Number(r.id), t: new Date(r.t).getTime(), dd: r.dd })),
    ].sort((a, b) => a.t - b.t || a.id - b.id);
    // One numbering for the whole day, never a mix: the PLC's day dose number when every dose of the day has a
    // believable one (a whole number 1 – 5000; one dose every ~20 s all day is ~4300), otherwise every box gets its
    // position in the day (1, 2, 3, …). Old rows / bad PLC reads hold values like 16231 or 2.4e-41.
    const ok = (v: unknown) => { const n = Number(v); return v != null && Number.isInteger(n) && n >= 1 && n <= 5000; };
    const usePlc = all.length > 0 && all.every((x) => ok(x.dd));
    all.forEach((x, i) => out[x.src].set(x.id, `B-${usePlc ? Number(x.dd) : i + 1}`));
  }
  return out;
}

/** v2 row id -> label, for the given days (kept for callers that only show Auto Mode rows) */
export async function daySeqMap(p: Pool, days: string[]): Promise<Map<number, string>> {
  return (await dayLabels(p, days)).v2;
}

/** label of a v2 row (falls back to the row id) */
export const boxLabel = (seq: Map<number, string>, id: number) => seq.get(Number(id)) ?? `B-${id}`;
