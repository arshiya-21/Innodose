/**
 * Step-2 Dashboard endpoints — all backed by the MySQL casting-details-v2
 * table and the components master. Shapes match docs/API.md:
 *
 *   GET /dashboard                        — summary + inoculation + flow + today's boxes
 *   GET /dashboard/cumulative             — per-second grams for the box being dosed
 *   GET /dashboard/across-molds           — today's boxes for one component as bars
 *   GET /dashboard/boxes/:boxId           — full box record for the pop-up (404 if not dosed)
 */
import { Router } from 'express';
import mysql, { type Pool, type RowDataPacket } from 'mysql2/promise';
import type { AdminStore } from '../admin/store.ts';
import { requireAuthV1 } from './authV1.ts';
import { ComponentMap, sameComponent, cleanComponentId } from '../lib/componentKey.ts';
import { tolerateMissingCastingColumns, FLOW_RATES_SQL, ACTUAL_DOSE_SQL, UNIQUE_DOSE_SQL, componentKeySql, exactCumulative, flowSampleCount, MAX_FLOW_COLS } from '../lib/castingColumns.ts';
import { dayLabels, boxLabel, dayOf } from '../lib/daySeq.ts';

/**
 * Manual / Joystick pouring time, from the PLC logger's total_manual_dosing_time (start_time, end_time,
 * total_pouring_time per CURRENT DAY DOSES). A dose row of innodose_casting_details_v2 (component ID + CURRENT DAY
 * DOSES) gets the pouring time of the same day's row with the same CURRENT DAY DOSES. Auto Mode doses are not in
 * that table, so they keep their POURING TIME. Empty map when the table is missing.
 */
type ManualPour = { secs: number; start: Date; end: Date };
async function manualPourMap(p: Pool, day: string): Promise<Map<number, ManualPour>> {
  const out = new Map<number, ManualPour>();
  try {
    const [rows] = await p.query<RowDataPacket[]>(
      `SELECT \`CURRENT DAY DOSES\` AS cdd, start_time, end_time, total_pouring_time
         FROM total_manual_dosing_time
        WHERE start_time >= ? AND start_time < DATE_ADD(?, INTERVAL 1 DAY) AND \`CURRENT DAY DOSES\` IS NOT NULL
        ORDER BY id ASC`,
      [day, day],
    );
    for (const r of rows) out.set(Number(r.cdd), { secs: Number(r.total_pouring_time), start: new Date(r.start_time), end: new Date(r.end_time) });
  } catch { /* table not there */ }
  return out;
}
/** pouring time of a dose row: the manual / joystick dosing time when there is one, else POURING TIME */
const rowPouring = (row: { day_doses?: number | null; pouring_time: number | null }, m: Map<number, ManualPour>) =>
  (row.day_doses != null ? m.get(Number(row.day_doses))?.secs : undefined) ?? (row.pouring_time != null ? Number(row.pouring_time) : null);

/** Manual / Joystick doses logged by the app (manual_dose_log); [] when the table is not there yet. */
interface ManualDose { id: number; component_id: string | null; start_time: Date; stop_time: Date | null; pouring_time_sec: number | null; total_weight_gms: number | null; samples: string | null; mode: string | null }
async function manualDoses(p: Pool, day: string, componentId?: string): Promise<ManualDose[]> {
  try {
    const [rows] = await p.query<RowDataPacket[]>(
      `SELECT id, component_id, start_time, stop_time, pouring_time_sec, total_weight_gms, samples, mode FROM manual_dose_log
        WHERE start_time >= ? AND start_time < DATE_ADD(?, INTERVAL 1 DAY)
        ${componentId != null ? 'AND TRIM(REPLACE(component_id, CHAR(0), \'\')) = TRIM(REPLACE(?, CHAR(0), \'\'))' : ''}
        ORDER BY start_time ASC, id ASC`,
      componentId != null ? [day, day, componentId] : [day, day],
    );
    return rows.map((r) => ({
      ...r, id: Number(r.id),
      pouring_time_sec: r.pouring_time_sec == null ? null : Number(r.pouring_time_sec),
      total_weight_gms: r.total_weight_gms == null ? null : Number(r.total_weight_gms),
    })) as ManualDose[];
  } catch {
    return [];
  }
}
/** seconds of a manual dose: stored pouring time, or (still running) time since start */
const manualSecs = (d: ManualDose) => d.pouring_time_sec ?? Math.max(0, (Date.now() - new Date(d.start_time).getTime()) / 1000);
/** weight of a manual dose: stored total, or (still running) the last weight sample */
function manualGms(d: ManualDose): number | null {
  if (d.total_weight_gms != null) return d.total_weight_gms;
  try {
    const s = JSON.parse(String(d.samples ?? '[]')) as { w: number | null }[];
    return [...s].reverse().find((x) => x.w != null)?.w ?? null;
  } catch { return null; }
}

type MachineStateRow = {
  mode: 'auto' | 'manual' | 'joystick'; applied_component_id: string | null; applied_pouring_time: number | null;
  applied_flow_rate: number | null; current_component_id: string | null;
  /** epoch seconds of the last setting change (component chosen / values applied, in the app or on the HMI) */
  changed_ts?: number | null;
};
/** machine_state of one machine (current_component_id may be missing on an old database: then null) */
async function machineState(p: Pool, machineId: number): Promise<MachineStateRow | undefined> {
  try {
    const [rows] = await p.query<RowDataPacket[]>(
      `SELECT mode, applied_component_id, applied_pouring_time, applied_flow_rate, current_component_id,
              UNIX_TIMESTAMP(GREATEST(COALESCE(current_since, '1970-01-02'), COALESCE(applied_at, '1970-01-02'))) AS changed_ts
         FROM machine_state WHERE machine_id = ? LIMIT 1`,
      [machineId],
    );
    return rows[0] as MachineStateRow | undefined;
  } catch {
    const [rows] = await p.query<RowDataPacket[]>(
      'SELECT mode, applied_component_id, applied_pouring_time, applied_flow_rate, NULL AS current_component_id FROM machine_state WHERE machine_id = ? LIMIT 1',
      [machineId],
    );
    return rows[0] as MachineStateRow | undefined;
  }
}

let pool: Pool | null = null;
function getPool(): Pool | null {
  if (pool) return pool;
  if ((process.env.ADMIN_DRIVER ?? 'memory') !== 'mysql') return null;
  pool = mysql.createPool({
    host: process.env.MYSQL_HOST ?? 'localhost',
    port: Number(process.env.MYSQL_PORT ?? 3306),
    user: process.env.MYSQL_USER ?? 'root',
    password: process.env.MYSQL_PASSWORD ?? '',
    database: process.env.MYSQL_DATABASE ?? 'inodose_test',
    waitForConnections: true, enableKeepAlive: true, keepAliveInitialDelay: 10000, connectionLimit: 5,
    dateStrings: true,
  });
  return tolerateMissingCastingColumns(pool);
}

const pad2 = (n: number) => n.toString().padStart(2, '0');
const hms = (d: Date) => `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
// Local calendar date (not UTC): the DB stores local timestamps, and toISOString() flips the day 5.5 h late in India.
const todayStr = () => {
  const d = new Date();
  const p2 = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`;
};

type BoxState = 'pending' | 'optimal' | 'over' | 'under' | 'miss' | 'not-poured' | 'current';

function classify(actual: number | null, expected: number | null): BoxState {
  if (actual == null || expected == null || expected === 0) return 'miss';
  const r = actual / expected;
  if (r > 1.05) return 'over';
  if (r < 0.95) return 'under';
  return 'optimal';
}

function hopperLevel(countToday: number): 'High' | 'Medium' | 'Low' {
  if (countToday > 200) return 'Low';
  if (countToday > 80)  return 'Medium';
  return 'High';
}

interface CastingRow extends RowDataPacket {
  id: number;
  datetime: string;
  weight_of_casting: number | null;
  content_of_inoculant: number | null;
  pouring_time: number | null;
  weight_of_inoculant: number | null;
  target_inoculant: number | null;
  flow_of_inoculant: number | null;
  component_id: string;
  box_count: number | null;
  /** CURRENT DAY DOSES (PLC N7:20) */
  day_doses: number | null;
  heat_no: string | null;
  pattern_id: string | null;
  ladle: string | null;
  flow_rates: unknown; // read from the `DOSAGE / SEC` column (comma-separated string)
}

interface ComponentRow extends RowDataPacket {
  id: number; component_id: string; name: string;
  pouring_temp_min_c: number; pouring_temp_max_c: number;
  pouring_time_sec: number; flow_rate_gms_sec: number;
  expected_dosage_gms: number; grade: string; bunch_weight_kg: number;
}

async function loadComponents(p: Pool): Promise<Map<string, ComponentRow>> {
  const [rows] = await p.query<ComponentRow[]>('SELECT * FROM components');
  const map = new ComponentMap<ComponentRow>(); // matches 'PQR ', 'pqr' … like the database does
  for (const r of rows) map.set(r.component_id, r);
  return map;
}

/** Common SELECT. Flow rates are already stored as a comma-separated string. */
const CASTING_SELECT = `
  SELECT c.id, c.datetime,
         c.\`WEIGHT OF CASTING\`    AS weight_of_casting,
         c.\`CONTENT OF INOCULANT\` AS content_of_inoculant,
         c.\`POURING TIME\`         AS pouring_time,
         ${ACTUAL_DOSE_SQL}         AS weight_of_inoculant, -- measured: sum of FLOW RATE_n
         c.\`WEIGHT OF INOCULANT\`  AS target_inoculant,    -- the dose's target (fallback for expected dose)
         c.\`FLOW OF INOCULANT\`    AS flow_of_inoculant,
         c.\`COMPONENT ID\`         AS component_id,
         c.\`BOX COUNT\`            AS box_count,
         c.\`CURRENT DAY DOSES\`    AS day_doses,
         c.\`HEAT NO\`              AS heat_no,
         c.\`PATTERN ID\`           AS pattern_id,
         c.\`LADLE\`                AS ladle,
         ${FLOW_RATES_SQL}          AS flow_rates
    FROM innodose_casting_details_v2 c`;

/** Dose in grams to 2 decimals — every screen (Total Actual Dose, live chart, bars, history, box detail) uses this. */
const round2 = (v: number | null | undefined) => Math.round(Number(v ?? 0) * 100) / 100;

/**
 * The Live Dashboard takes its values from the dose rows (innodose_casting_details_v2) only, not the component
 * master. A row's expected dose = its own `WEIGHT OF INOCULANT` (the target the PLC logged for that dose).
 */
const rowExpected = (row: { target_inoculant: number | null } | undefined | null): number | null => {
  const v = Number(row?.target_inoculant);
  return Number.isFinite(v) && v > 0 ? round2(v) : null;
};
/** PLC text without NUL / control characters / replacement glyphs (HEAT NO arrived as "\u0000H123"). */
const cleanText = (v: unknown): string | null => {
  if (v == null) return null;
  const s = String(v).replace(/[\u0000-\u001F\u007F-\u009F�]/g, '').trim();
  return s === '' ? null : s;
};

/** Cumulative grams per second for one row, over EVERY stored sample (trailing zeros trimmed), so the last point
 *  always equals the row's actual dose (sum of FLOW RATE_n) shown on the bar chart / records. It is NOT cut at
 *  POURING TIME: a pour of 14.5 s has 15 samples, and slicing at 14 dropped the last one (40 g instead of 42.88 g). */
function cumulativeFromFlowRates(flowText: unknown): number[] {
  // exact sum of the stored values, each point rounded to 2 decimals: the last point = Total Actual Dose = the bar
  return exactCumulative(flowText);
}

export function v1DashboardRouter(store: AdminStore) {
  const r = Router();
  const auth = requireAuthV1(store);

  // ---------- GET /dashboard ----------
  r.get('/dashboard', auth, async (req, res) => {
    const p = getPool();
    if (!p) return res.status(503).json({ message: 'Dashboard store unavailable' });

    const today = todayStr();
    const comps = await loadComponents(p);
    // Machine state: mode + the component the operator applied in the Control Panel.
    const machineNumericId =
      Number(String(req.query.machineId ?? '').replace(/^m/, '')) || 1;
    const mstate = await machineState(p, machineNumericId);

    // Per-day totals
    const [[{ boxesDosedToday }]] = await p.query<(RowDataPacket & { boxesDosedToday: number })[]>(
      // same query as the Control Panel's "Boxes Dosed Today" (database date), so both always show the same count
      // (each dose once: duplicate rows the logger stored for the same dose are not counted)
      `SELECT COUNT(*) AS boxesDosedToday FROM innodose_casting_details_v2 c WHERE DATE(c.datetime) = CURDATE() AND ? IS NOT NULL${UNIQUE_DOSE_SQL}`,
      [today],
    ) as unknown as [[{ boxesDosedToday: number }]];
    // Today's boxes across ALL components (newest first). Box numbers restart per
    // component, so the id is the unique row id ("R<id>"); the label stays "B-<n>".
    const [boxRows] = await p.query<CastingRow[]>(
      `${CASTING_SELECT} WHERE DATE(c.datetime) = ?${UNIQUE_DOSE_SQL} ORDER BY c.datetime DESC LIMIT 300`,
      [today],
    );
    // The box being poured right now (blue "Dosing"): the newest row, only while it is still receiving its
    // per-second samples. Once the pour is complete it takes its normal state (optimal / over / under).
    const labels = await dayLabels(p, [today]);
    const seq = labels.v2;
    const manualToday = await manualDoses(p, today);
    const manualPours = await manualPourMap(p, today);
    const newest = boxRows[0];
    const pouringNow = (() => {
      if (!newest) return false;
      const secs = Math.min(MAX_FLOW_COLS, Math.ceil(Number(newest.pouring_time ?? 0)));
      const sampled = flowSampleCount(newest.flow_rates);
      const ageMs = Date.now() - new Date(newest.datetime).getTime();
      // keep blinking until the chart has drawn the last second (+2 s), not only until the last sample is stored
      return (sampled < secs || ageMs < (secs + 2) * 1000) && ageMs < (secs + 10) * 1000;
    })();
    const autoBoxes = boxRows.map(row => {
      const expected = rowExpected(row);
      const actual = row.weight_of_inoculant ?? null;
      const state: BoxState = pouringNow && row.id === newest?.id ? 'current' : classify(actual, expected);
      const t = new Date(row.datetime);
      const lo = expected ? Math.round(expected * 0.95) : 0;
      const hi = expected ? Math.round(expected * 1.05) : 0;
      return {
        at: t.getTime(),
        id: `R${row.id}`,
        label: boxLabel(seq, row.id),
        state,
        component: cleanComponentId(row.component_id ?? ''),
        actualGms: round2(actual),
        expectedMinGms: lo,
        expectedMaxGms: hi,
        timestamp: hms(t),
      };
    });
    // Manual / Joystick doses (manual_dose_log): "M<id>"; still running = blue "Dosing"
    const manualBoxes = manualToday.map((d) => {
      const m = d.component_id ? comps.get(d.component_id) : undefined;
      const expected = m?.expected_dosage_gms ?? null;
      const actual = manualGms(d);
      const t = new Date(d.start_time);
      return {
        at: t.getTime(),
        id: `M${d.id}`,
        label: labels.manual.get(d.id) ?? `M-${d.id}`,
        state: (d.stop_time ? classify(actual, expected) : 'current') as BoxState,
        component: m?.name ?? d.component_id ?? '',
        actualGms: round2(actual),
        expectedMinGms: expected ? Math.round(expected * 0.95) : 0,
        expectedMaxGms: expected ? Math.round(expected * 1.05) : 0,
        timestamp: hms(t),
      };
    });
    const boxes = [...autoBoxes, ...manualBoxes].sort((a, b) => b.at - a.at).map(({ at: _at, ...b }) => b);

    // Derive liveConnection from "did we get a row recently?" and mode from
    // machine_state. The frontend's active machine is machineId=m1 (first
    // machine) unless the request names a different one — grab mode for it.
    // Connection = the machine produced a row recently, whatever component it was (the shown
    // component can be a different, previously applied one).
    const [[anyLatest]] = await p.query<CastingRow[]>(`${CASTING_SELECT} ORDER BY c.datetime DESC LIMIT 1`);
    const latestMs = anyLatest ? new Date(anyLatest.datetime).getTime() : 0;
    const liveConnection = latestMs > 0 && Date.now() - latestMs < 120_000;
    // Every card comes from the newest dose row (innodose_casting_details_v2), NOT the component master: the
    // component, bunch weight, pouring time, flow rate, expected dose (WEIGHT OF INOCULANT), actual dose, ladle, heat.
    const curRow = anyLatest;
    // Exception: the setting changed AFTER the newest dose row (component chosen in the Control Panel, or new values
    // on the HMI that match another component, e.g. 40 s × 37.5 = GMC1500). Until the first dose with the new
    // setting is logged, Current Component / Pouring Time / Flow Rate / Total Expected Dose show the new setting
    // (applied values, else that component's master values). The next dose row takes over again.
    const changedMs = Number(mstate?.changed_ts ?? 0) * 1000;
    const setComp = changedMs > 2 * 86_400_000 && changedMs > latestMs
      ? comps.get(mstate?.applied_component_id ?? mstate?.current_component_id ?? '') : undefined;
    const curId = setComp ? cleanComponentId(setComp.component_id) : cleanComponentId(curRow?.component_id ?? '');
    const [[{ boxesCurrent }]] = await p.query<(RowDataPacket & { boxesCurrent: number })[]>(
      // component ids match without the PLC's NUL / space padding (an exact = missed most of the boxes)
      `SELECT COUNT(*) AS boxesCurrent FROM innodose_casting_details_v2 c
        WHERE DATE(c.datetime) = ? AND ${componentKeySql('c.`COMPONENT ID`')} = ${componentKeySql('?')}${UNIQUE_DOSE_SQL}`,
      [today, curId],
    ) as unknown as [[{ boxesCurrent: number }]];

    const doseRow = curRow;
    const pourInfo = curRow;

    // Each card = the newest dose row's value; 0 / empty = no value (NA on screen). 2 decimals (rows hold floats).
    const val = (v: unknown): number | null => (v == null || v === '' || !Number(v) ? null : Math.round(Number(v) * 100) / 100);
    const rowPourT = val(doseRow?.pouring_time);
    const rowExp = rowExpected(doseRow);
    // FLOW OF INOCULANT of the row; when the logger left it empty: WEIGHT OF INOCULANT / POURING TIME
    const rowFlow = val(doseRow?.flow_of_inoculant) ?? (rowExp && rowPourT ? Math.round((rowExp / rowPourT) * 100) / 100 : null);
    const useApplied = !!setComp && !!mstate?.applied_component_id;
    const pourT = setComp ? val(useApplied ? mstate?.applied_pouring_time : null) ?? val(setComp.pouring_time_sec) : rowPourT;
    const flowSet = setComp ? val(useApplied ? mstate?.applied_flow_rate : null) ?? val(setComp.flow_rate_gms_sec) : rowFlow;
    const expected = setComp
      ? (pourT && flowSet ? round2(pourT * flowSet) : val(setComp.expected_dosage_gms))
      : rowExp;
    const actualNow = curRow?.weight_of_inoculant;
    const inoculation = {
      flowRateSetpoint: flowSet,
      totalExpectedDose: expected,
      tolerancePercent: 5,
      totalActualDose: actualNow == null ? null : round2(Number(actualNow)),
      // In progress only while a box is being dosed right now; otherwise (between boxes / disconnected) Stopped
      dosingStatus: (liveConnection && pouringNow ? 'In progress' : 'Stopped') as 'In progress' | 'Stopped',
      mode: (mstate?.mode ?? 'auto') as 'auto' | 'manual' | 'joystick',
      liveConnection,
    };

    const summary = {
      bunchWeight: val(doseRow?.weight_of_casting),
      bunchWeightUnit: 'kg',
      targetPouringTime: pourT,
      targetPouringTimeUnit: 'sec',
      // innodose_casting_details_v2 has no pouring temperature / grade columns: NA
      targetPouringTempMin: null,
      targetPouringTempMax: null,
      targetPouringTempUnit: '°C',
      ladle: cleanText(pourInfo?.ladle),
      heat:  cleanText(pourInfo?.heat_no),
      grade: null,
      currentComponent: setComp ? cleanText(setComp.name ?? setComp.component_id) : cleanText(cleanComponentId(curRow?.component_id ?? '')),
    };

    const pouringTemp = null;
    const flow = {
      pouringLabel: 'Pouring',
      pouringTempC: pouringTemp,
      // pouring time of the newest box (its POURING TIME), else the current target pouring time
      pouringSeconds: curRow?.pouring_time != null && Number(curRow.pouring_time) > 0 ? Math.round(Number(curRow.pouring_time)) : pourT != null ? Math.round(pourT) : null,
      dosingLabel: 'Dosing',
      // Auto Mode: the current pouring time (applied in the Control Panel / component master);
      // Manual / Joystick: how long the newest box actually dosed.
      // (the newest Manual / Joystick dose from manual_dose_log when it is newer than the PLC logger's row)
      dosingSeconds: (mstate?.mode ?? 'auto') === 'auto'
        ? (pourT != null ? Math.round(pourT) : null)
        : (() => {
          const md = manualToday.at(-1);
          if (md && (!curRow || new Date(md.start_time).getTime() >= new Date(curRow.datetime).getTime())) return Math.round(manualSecs(md));
          // newest dose row: its manual / joystick dosing time (total_manual_dosing_time), else POURING TIME
          const secs = curRow ? rowPouring(curRow, manualPours) : null;
          return secs != null ? Math.round(secs) : rowPourT != null ? Math.round(rowPourT) : null;
        })(),
      hopperLevel: hopperLevel(boxesDosedToday ?? 0),
    };

    res.json({
      summary, inoculation, flow,
      boxes,
      boxesDosedToday: Number(boxesDosedToday ?? 0) + manualToday.length,
      boxesDosedForCurrentComponent: Number(boxesCurrent ?? 0) + manualToday.filter((d) => sameComponent(d.component_id, curId)).length,
    });
  });

  // ---------- GET /dashboard/cumulative ----------
  r.get('/dashboard/cumulative', auth, async (_req, res) => {
    const p = getPool();
    if (!p) return res.status(503).json({ message: 'Dashboard store unavailable' });

    const today = todayStr();
    let [[row]] = await p.query<CastingRow[]>(
      `${CASTING_SELECT} WHERE DATE(c.datetime) = ? ORDER BY c.datetime DESC LIMIT 1`,
      [today],
    );
    // Nothing dosed yet today: show the last known pour.
    if (!row) [[row]] = await p.query<CastingRow[]>(`${CASTING_SELECT} ORDER BY c.datetime DESC LIMIT 1`);
    // Tolerance band = ±5 % of the row's own WEIGHT OF INOCULANT. No value ⇒ (0, 0): the UI draws no band.
    const expected = rowExpected(row) ?? 0;
    const tolerance = expected
      ? { min: Math.round(expected * 0.95), max: Math.round(expected * 1.05) }
      : { min: 0, max: 0 };

    if (!row) {
      return res.json({ boxNo: 'B-0', timeAxis: [], points: [], tolerance });
    }

    const flow = { length: flowSampleCount(row.flow_rates) };
    const cumulative = cumulativeFromFlowRates(row.flow_rates);
    const start = new Date(row.datetime);
    const timeAxis: string[] = [];
    const points: { time: string; grams: number; boxNo: string }[] = [];
    const boxNo = boxLabel((await dayLabels(p, [dayOf(row.datetime)])).v2, row.id);

    // The simulator / PLC logger stores a finished pour in one row. Reveal it second by second
    // from the row's start time, so the live chart draws the pour as it "happens".
    const elapsed = Math.max(1, Math.floor((Date.now() - start.getTime()) / 1000) + 1);
    const visible = Math.min(cumulative.length, elapsed);
    for (let i = 0; i < visible; i++) {
      const t = new Date(start.getTime() + i * 1000);
      const stamp = hms(t);
      timeAxis.push(stamp);
      points.push({ time: stamp, grams: cumulative[i], boxNo });
    }

    // complete = every second of this pour has been revealed, so the chart knows the pour is over right away
    // The simulator / PLC appends one sample per second, so "all stored samples shown" is NOT "pour over":
    // the pour is only complete once it has delivered every second of its POURING TIME.
    const expectedSamples = Math.max(1, Math.min(MAX_FLOW_COLS, Math.ceil(Number(row.pouring_time) || flow.length)));
    res.json({ boxNo, timeAxis, points, tolerance, pourSeconds: expectedSamples, complete: flow.length >= expectedSamples && visible >= cumulative.length });
  });

  // ---------- GET /dashboard/across-molds ----------
  r.get('/dashboard/across-molds', auth, async (req, res) => {
    const p = getPool();
    if (!p) return res.status(503).json({ message: 'Dashboard store unavailable' });

    const comps = await loadComponents(p);
    const componentName = req.query.component ? String(req.query.component) : null;
    const match = componentName
      // The dropdown lists component IDs (Auto boxes) as well as names, so match either.
      ? [...comps.values()].find(c => c.name === componentName || sameComponent(c.component_id, componentName)) ?? null
      : null;
    // Manual / Joystick Mode: the bars show how long each box dosed (sec) instead of grams.
    const mstate = await machineState(p, Number(String(req.query.machineId ?? '').replace(/^m/, '')) || 1);
    const bySeconds = !!mstate && mstate.mode !== 'auto';

    // If no component passed: the current component, else the most recent one today.
    // A component that is not in the master yet: still show its own boxes rather than the current component's.
    let targetId: string | null = match?.component_id ?? componentName ?? null;
    if (!targetId && mstate?.current_component_id && comps.has(mstate.current_component_id)) targetId = mstate.current_component_id;
    if (!targetId) {
      const [[latest]] = await p.query<CastingRow[]>(
        `${CASTING_SELECT} WHERE DATE(c.datetime) = ? ORDER BY c.datetime DESC LIMIT 1`,
        [todayStr()],
      );
      targetId = latest?.component_id ?? null;
    }
    if (!targetId) return res.json({ component: '—', bars: [], tolerance: { min: 0, max: 0 } });

    const comp = comps.get(targetId);
    const [rows] = await p.query<CastingRow[]>(
      `${CASTING_SELECT}
        WHERE DATE(c.datetime) = ? AND ${componentKeySql('c.`COMPONENT ID`')} = ${componentKeySql('?')}${UNIQUE_DOSE_SQL}
        ORDER BY c.datetime ASC`,
      [todayStr(), targetId],
    );
    // Band = ±5 % of the newest dose row's WEIGHT OF INOCULANT; each bar is judged against its own row's value.
    const bandExpected = rowExpected(rows.at(-1)) ?? comp?.expected_dosage_gms ?? 0;
    const tolerance = bandExpected ? { min: Math.round(bandExpected * 0.95), max: Math.round(bandExpected * 1.05) } : { min: 0, max: 0 };

    // Every box dosed today, in order. "grams" holds seconds when unit = 'sec' (colour still = dose result).
    // Auto Mode doses (PLC logger) + Manual / Joystick doses (manual_dose_log) of this component, in time order.
    const labels = await dayLabels(p, [todayStr()]);
    const seq = labels.v2;
    const bar = (label: string, secs: number, gms: number, expected: number | null) => ({
      boxNo: label,
      grams: bySeconds ? Math.round(secs) : round2(gms),
      // Manual / Joystick: the dosed weight, shown next to the time in the bar's hover popup
      ...(bySeconds ? { doseGms: Math.round(gms * 100) / 100 } : {}),
      state: classify(gms, expected),
    });
    const pours = await manualPourMap(p, todayStr());
    const bars = [
      // time = the manual / joystick dosing time (total_manual_dosing_time, by CURRENT DAY DOSES), else POURING TIME
      ...rows.map((r) => ({ at: new Date(r.datetime).getTime(), b: bar(boxLabel(seq, r.id), rowPouring(r, pours) ?? 0, Number(r.weight_of_inoculant ?? 0), rowExpected(r)) })),
      ...(await manualDoses(p, todayStr(), targetId)).map((d) => ({
        at: new Date(d.start_time).getTime(),
        b: bar(labels.manual.get(d.id) ?? `M-${d.id}`, manualSecs(d), manualGms(d) ?? 0, comp?.expected_dosage_gms ?? null),
      })),
    ].sort((a, b) => a.at - b.at).map((x) => x.b);
    res.json({
      component: comp?.name ?? targetId, bars,
      unit: bySeconds ? 'sec' : 'gms',
      tolerance: bySeconds ? { min: 0, max: 0 } : tolerance,
    });
  });

  // ---------- GET /dashboard/boxes/:boxId ----------
  r.get('/dashboard/boxes/:boxId', auth, async (req, res) => {
    const p = getPool();
    if (!p) return res.status(503).json({ message: 'Dashboard store unavailable' });

    const comps = await loadComponents(p);
    // "R<rowId>" is the unique id; legacy "B-<n>" still resolves to the latest such box today.
    const boxParam = String(req.params.boxId);
    // Manual / Joystick dose (manual_dose_log): "M<id>"
    const mid = /^M(\d+)$/.exec(boxParam);
    if (mid) {
      const [mr] = await p.query<RowDataPacket[]>(
        'SELECT id, component_id, start_time, stop_time, pouring_time_sec, total_weight_gms, samples, mode FROM manual_dose_log WHERE id = ? LIMIT 1',
        [Number(mid[1])],
      ).catch(() => [[]] as unknown as [RowDataPacket[]]);
      const d0 = mr[0];
      if (!d0) return res.status(404).json({ message: 'Box not found' });
      const d: ManualDose = { ...(d0 as ManualDose), id: Number(d0.id), pouring_time_sec: d0.pouring_time_sec == null ? null : Number(d0.pouring_time_sec), total_weight_gms: d0.total_weight_gms == null ? null : Number(d0.total_weight_gms) };
      const comp = d.component_id ? comps.get(d.component_id) : undefined;
      const expected = comp?.expected_dosage_gms ?? null;
      const gms = manualGms(d) ?? 0;
      const secs = manualSecs(d);
      // cumulative grams per second from the samples (weight tag, else flow × time)
      let samples: { s: number; w: number | null; f: number | null }[] = [];
      try { samples = JSON.parse(String(d.samples ?? '[]')); } catch { /* none */ }
      const points: number[] = [];
      let acc = 0, prevS = 0;
      for (const x of samples) {
        if (x.w != null) acc = x.w; else if (x.f != null) acc += x.f * Math.max(0, Math.min(x.s - prevS, 5));
        prevS = x.s;
        const sec = Math.max(0, Math.floor(x.s));
        points[sec] = Math.round(acc * 10) / 10;
      }
      for (let i = 0; i < points.length; i++) if (points[i] == null) points[i] = i ? points[i - 1] : 0;
      const st = d.stop_time ? classify(gms, expected) : 'current';
      const t = new Date(d.start_time);
      const labels = await dayLabels(p, [dayOf(d.start_time)]);
      return res.json({
        id: `M${d.id}`,
        boxNo: labels.manual.get(d.id) ?? `M-${d.id}`,
        component: comp?.name ?? d.component_id ?? '—',
        status: st === 'optimal' ? 'Optimal Dose' : st === 'over' ? 'Over Dose' : st === 'under' ? 'Under Dose' : st === 'current' ? 'Dosing' : 'Dose Miss',
        bunchWeight: comp?.bunch_weight_kg != null ? `${Math.round(Number(comp.bunch_weight_kg))} kg` : '—',
        pouringTime: `${Math.round(secs)} sec`,
        pouringTarget: comp?.pouring_time_sec ?? 0,
        pouringTemp: comp ? `${Math.round((comp.pouring_temp_min_c + comp.pouring_temp_max_c) / 2)} °C` : '—',
        pouringTempRange: comp ? `${comp.pouring_temp_min_c} - ${comp.pouring_temp_max_c}` : '—',
        ladle: '—', heat: '—',
        grade: comp?.grade ?? '—',
        shiftLabel: `Today (${d.mode === 'joystick' ? 'Joystick' : 'Manual'} Mode)`,
        dosingTime: `${Math.round(secs)} sec`,
        totalActualDose: round2(gms),
        expectedMin: expected ? Math.round(expected * 0.95) : null,
        expectedMax: expected ? Math.round(expected * 1.05) : null,
        flowRate: secs > 0 ? `${(gms / secs).toFixed(1)} gms/sec` : '—',
        inoculantContent: '—',
        startSecond: t.getHours() * 3600 + t.getMinutes() * 60 + t.getSeconds(),
        points,
        prevBoxId: null,
        nextBoxId: null,
      });
    }
    const rid = /^R(\d+)$/.exec(boxParam);
    const n = Number(boxParam.replace(/^B-/, ''));
    if (!rid && !Number.isFinite(n)) return res.status(404).json({ message: 'Box not found' });

    const [rows] = await p.query<CastingRow[]>(
      rid
        ? `${CASTING_SELECT} WHERE c.id = ? LIMIT 1`
        : `${CASTING_SELECT}
        WHERE DATE(c.datetime) = ? AND c.\`BOX COUNT\` = ?
        ORDER BY c.datetime DESC LIMIT 1`,
      rid ? [Number(rid[1])] : [todayStr(), n],
    );
    const row = rows[0];
    if (!row) return res.status(404).json({ message: 'Box not yet dosed' });

    const expected = rowExpected(row);
    const t = new Date(row.datetime);
    const points = cumulativeFromFlowRates(row.flow_rates);
    // Manual / Joystick dose: its dosing time + start / end from total_manual_dosing_time (by CURRENT DAY DOSES)
    const rowPours = await manualPourMap(p, dayOf(row.datetime));
    const manualPour = row.day_doses != null ? rowPours.get(Number(row.day_doses)) : undefined;

    // The first / last box of the day has no previous / next one: that query returns NO row. (Destructuring that
    // empty result used to throw, which crashed the whole backend whenever the newest box was opened.)
    const [[prevRow], [nextRow]] = await Promise.all([
      p.query<(RowDataPacket & { boxId: string })[]>(
        `SELECT CONCAT('R', c.id) AS boxId FROM innodose_casting_details_v2 c
          WHERE DATE(c.datetime) = ? AND c.id < ?${UNIQUE_DOSE_SQL} ORDER BY c.id DESC LIMIT 1`,
        [dayOf(row.datetime), row.id],
      ),
      p.query<(RowDataPacket & { boxId: string })[]>(
        `SELECT CONCAT('R', c.id) AS boxId FROM innodose_casting_details_v2 c
          WHERE DATE(c.datetime) = ? AND c.id > ?${UNIQUE_DOSE_SQL} ORDER BY c.id ASC LIMIT 1`,
        [dayOf(row.datetime), row.id],
      ),
    ]);
    const prevBoxId = prevRow[0]?.boxId ?? null;
    const nextBoxId = nextRow[0]?.boxId ?? null;

    const actual = row.weight_of_inoculant ?? 0;
    const state = classify(actual, expected);
    const status = state === 'optimal' ? 'Optimal Dose'
                 : state === 'over'    ? 'Over Dose'
                 : state === 'under'   ? 'Under Dose'
                 :                       'Dose Miss';

    res.json({
      id: `R${row.id}`,
      boxNo: boxLabel((await dayLabels(p, [dayOf(row.datetime)])).v2, row.id),
      component: cleanComponentId(row.component_id ?? '') || '—',
      status,
      bunchWeight: `${Math.round(row.weight_of_casting ?? 0)} kg`,
      pouringTime: `${Math.round(rowPouring(row, rowPours) ?? 0)} sec`,
      pouringTarget: Number(row.pouring_time ?? 0),
      // not in innodose_casting_details_v2
      pouringTemp: '—',
      pouringTempRange: '—',
      ladle: cleanText(row.ladle) ?? '—',
      heat: cleanText(row.heat_no) ?? '—',
      grade: '—',
      shiftLabel: manualPour ? `Today (Manual / Joystick: ${hms(manualPour.start)} – ${hms(manualPour.end)})` : 'Today',
      dosingTime: `${Math.round(rowPouring(row, rowPours) ?? 0)} sec`,
      totalActualDose: round2(actual),
      expectedMin: expected ? Math.round(expected * 0.95) : null,
      expectedMax: expected ? Math.round(expected * 1.05) : null,
      flowRate: `${Number(row.flow_of_inoculant ?? 0).toFixed(1)} gms/sec`,
      inoculantContent: `${Number(row.content_of_inoculant ?? 0).toFixed(2)} %`,
      startSecond: t.getHours() * 3600 + t.getMinutes() * 60 + t.getSeconds(),
      points,
      prevBoxId,
      nextBoxId,
    });
  });

  return r;
}
