/**
 * PLC (Allen-Bradley SLC) settings + writes.
 *
 *   GET  /administration/plc-config           ip + tag table
 *   PUT  /administration/plc-config
 *   POST /administration/plc-config/test      write ONE tag/value (Test button)
 *   POST /administration/plc-config/read      read ONE tag from the PLC (Read button)
 *   POST /machines/:id/manual-operations/:key {action:'start'|'stop'} -> writes the open/close tag
 *   POST /machines/:id/settings               Control Panel Apply (Auto Mode writes pouring time + flow rate tags)
 *   POST /machines/:id/confirm-inoculant      Confirm Inoculant button: write its tag, read its read tag back
 *   GET  /plc-logs[?machineId=m1]              change log of every Apply (new + previous values, PLC result)
 *
 * Mode tags, Auto Mode values and the two chamber buttons each have a Time (PLC Details, default 2 s):
 * chamber buttons and the chosen mode pulse (value, wait Time, 0); Auto Mode values wait Time after each write;
 * Vibrator and Purging are hold-to-run (Start value while held, Stop value on release).
 *
 * Writes go through tools/plc_write.py (pycomm3 SLCDriver), the same call used in bench testing.
 */
import { Router } from 'express';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import mysql, { type Pool, type ResultSetHeader, type RowDataPacket } from 'mysql2/promise';
import type { AdminStore } from '../admin/store.ts';
import type { User } from '../admin/types.ts';
import { log } from '../lib/logger.ts';

const plcLog = log.child('plc');
import { requireAuthV1, requirePerm } from './authV1.ts';
import { ComponentMap, sameComponent } from '../lib/componentKey.ts';
import { UNIQUE_DOSE_SQL } from '../lib/castingColumns.ts';

const SCRIPT = process.env.INODOSE_HOME ? path.join(process.env.INODOSE_HOME, 'tools', 'plc_write.py') : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../tools/plc_write.py');
const PYTHON = process.env.PYTHON_BIN ?? 'python';

type DataType = 'boolean' | 'integer' | 'float';
const DATA_TYPES: DataType[] = ['boolean', 'integer', 'float'];
/** boolean is the default (editable per tag in Administration → PLC Details) */
const asType = (t: unknown): DataType => (DATA_TYPES.includes(t as DataType) ? (t as DataType) : 'boolean');
/** Manual operation: write openValue to openTag (Open/Start), closeValue to closeTag (Close/Stop); readTag = status feedback. */
/** openIntervalSec / closeIntervalSec: chambers pulse — value, wait this long, then 0 (default 2 s). */
interface Tag { key: string; label: string; dataType?: DataType; openTag: string; openValue: number; openIntervalSec?: number; closeTag: string; closeValue: number; closeIntervalSec?: number; readTag?: string }
/** Auto Mode setpoint: the applied value is written to `tag` on Apply; `readTag` is where the PLC reports it back.
 *  intervalSec: wait after this write before the next one (default 2 s). */
interface SetpointTag {
  tag: string; readTag: string; dataType: DataType; intervalSec: number;
  /** allowed range in the Control Panel (Administration → PLC Details), default 0 – 100 */
  min: number; max: number;
}
/** Operating mode: on Apply the chosen mode's tag gets onValue, then after intervalSec (default 2 s) offValue (0) again. */
interface ModeTag { tag: string; readTag: string; dataType: DataType; onValue: number; offValue: number; intervalSec: number }
type ModeKey = 'auto' | 'manual' | 'joystick';
const MODE_KEYS: ModeKey[] = ['auto', 'manual', 'joystick'];
/** Confirm Inoculant button (Control Panel): writes `value` to `tag`, then reads `readTag` back. */
interface ConfirmTag { tag: string; readTag: string; dataType: DataType; value: number }
/**
 * Manual / Joystick dose logging: while `triggerTag` (default B3:75/15) is TRUE a dose is running; the app samples
 * `weightTag` (current dose weight) and `flowTag` (flow rate) every second and, when the bit turns FALSE, stores the
 * stop time, pouring time and total weight in manual_dose_log.
 */
interface DoseLogTags { triggerTag: string; weightTag: string; weightType: DataType; flowTag: string; flowType: DataType; /** current day dose number (N7:20), integer: box label B-<n> */ dayDoseTag: string }
interface Setpoints { pouringTime: SetpointTag; flowRate: SetpointTag; modes: Record<ModeKey, ModeTag>; confirmInoculant: ConfirmTag; doseLog: DoseLogTags }
interface Row extends RowDataPacket { ip_address: string; tags: Tag[] | string; setpoint_tags: Setpoints | string | null }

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
    waitForConnections: true, enableKeepAlive: true, keepAliveInitialDelay: 10000, connectionLimit: 3,
  });
  return pool;
}

type WriteResult = { ok: boolean; results: unknown[]; error: string | null };
type Write = [string, number, DataType];

/** PLC calls run one at a time, in order (so a Vibrator "stop" can never overtake its "start"). */
let plcQueue: Promise<unknown> = Promise.resolve();
function serial<T>(fn: () => Promise<T>): Promise<T> {
  const run = plcQueue.then(fn, fn);
  plcQueue = run.catch(() => undefined);
  return run;
}

/** Bumped after every PLC write; a feedback read that started before a write finished is thrown away (stale). */
/**
 * Latest pouring time / flow rate read from the PLC's read tags (Administration → PLC Details), every 5 s.
 * The Live Dashboard shows these directly while they are fresh (see plcSetpointsNow).
 */
let plcSetpointRead: { pt: number | null; fr: number | null; at: number } | null = null;
/** The PLC's current pouring time (sec) / flow rate (gms/sec) from its read tags; null when not read in the last 30 s. */
export function plcSetpointsNow(): { pouringTimeSec: number | null; flowRate: number | null } | null {
  if (!plcSetpointRead || Date.now() - plcSetpointRead.at > 30_000) return null;
  if (plcSetpointRead.pt == null && plcSetpointRead.fr == null) return null;
  return { pouringTimeSec: plcSetpointRead.pt, flowRate: plcSetpointRead.fr };
}
let writeGen = 0;
/** when the last PLC write finished: the PLC's read-back tags may still show the old value for a few seconds */
let lastWriteAt = 0;
// After a write the last PLC reading is out of date: drop it so the dashboard does not show the old values
// (it shows the applied / master values until the next read, ~20 s later).
const afterWrite = <T>(p: Promise<T>) => p.finally(() => { writeGen++; lastWriteAt = Date.now(); plcSetpointRead = null; });
const plcWrite = (ip: string, writes: Write[]) => afterWrite(serial(() => rawWrite(ip, writes)));

/** One step of writes, then wait `waitSec` before the next step (the tag's Time in PLC Details). */
interface Step { writes: Write[]; waitSec: number }

/**
 * Write the steps in order over ONE PLC connection (plc_write.py sleeps between steps), so there is no new
 * connection per step. Stops at the first failure.
 */
function plcSteps(ip: string, steps: Step[]): Promise<WriteResult> {
  const total = steps.reduce((a, s) => a + s.waitSec, 0);
  return afterWrite(serial(() => runWriter({ ip, steps: steps.map((s) => ({ writes: s.writes, wait: s.waitSec })) }, 15000 + total * 1000)));
}
/** Pulse: write the value, wait `sec`, write 0. A value of 0 needs no release. */
const pulse = (tag: string, value: number, type: DataType, sec: number): Step[] =>
  value === 0 ? [{ writes: [[tag, value, type]], waitSec: 0 }] : [{ writes: [[tag, value, type]], waitSec: sec }, { writes: [[tag, 0, type]], waitSec: 0 }];
const describe = (steps: Step[]) =>
  steps.map((s, i) => `${s.writes.map(([t, v]) => `${v} to ${t}`).join(', ')}${i < steps.length - 1 && s.waitSec ? ` → ${s.waitSec}s →` : i < steps.length - 1 ? ' →' : ''}`).join(' ');

const rawWrite = (ip: string, writes: Write[]) => runWriter({ ip, writes }, 15000);
function runWriter(req: object, timeout: number): Promise<WriteResult> {
  return new Promise((resolve) => {
    execFile(PYTHON, [SCRIPT, JSON.stringify(req)], { timeout }, (err, stdout) => {
      try { return resolve(JSON.parse(stdout.trim().split('\n').pop() ?? '')); } catch { /* fall through */ }
      resolve({ ok: false, results: [], error: err ? err.message : 'No response from PLC writer' });
    });
  });
}

const READ_SCRIPT = path.join(path.dirname(SCRIPT), 'plc_read.py');
type ReadResult = { ok: boolean; results: { tag: string; value: number | null; ok: boolean; error: string | null }[]; error: string | null };
/** Reads do not wait in the write queue: a slow / unreachable PLC read must never hold up Apply. */
const plcRead = (ip: string, reads: [string, DataType][]) => rawRead(ip, reads);
function rawRead(ip: string, reads: [string, DataType][]): Promise<ReadResult> {
  return new Promise((resolve) => {
    execFile(PYTHON, [READ_SCRIPT, JSON.stringify({ ip, reads })], { timeout: 15000 }, (err, stdout) => {
      try { return resolve(JSON.parse(stdout.trim().split(/\r?\n/).pop() ?? '')); } catch { /* fall through */ }
      resolve({ ok: false, results: [], error: err ? err.message : 'No response from PLC reader' });
    });
  });
}

/** Vibrator and Purging run only while their single Start button is held down (hold-to-run). */
const HOLD_RE = /vibrat|purg/i;
const isHold = (t: { key: string; label?: string }) => HOLD_RE.test(t.key) || HOLD_RE.test(t.label ?? '');
const parseTags = (t: Tag[] | string): Tag[] => (typeof t === 'string' ? JSON.parse(t) : t).map((x: Tag) => ({
  ...x, dataType: asType(x.dataType), openIntervalSec: intervalSec(x.openIntervalSec), closeIntervalSec: intervalSec(x.closeIntervalSec),
}));
const TAG_RE = /^[A-Za-z]\d+:\d+(\/\d+)?$/; // e.g. F8:27, N7:3, B3:0/1

/** Pouring time is a whole number of seconds (N file), flow rate a decimal (F file) unless changed in PLC Details. */
function parseSetpoints(v: unknown): Setpoints {
  let o: {
    pouringTime?: Partial<SetpointTag>; flowRate?: Partial<SetpointTag>; modes?: Partial<Record<ModeKey, Partial<ModeTag>>>;
    confirmInoculant?: Partial<ConfirmTag>; doseLog?: Partial<DoseLogTags>;
  } = {};
  try { o = (typeof v === 'string' ? JSON.parse(v) : v) ?? {}; } catch { /* keep defaults */ }
  const dt = (x: unknown, def: DataType) => (DATA_TYPES.includes(x as DataType) ? (x as DataType) : def);
  const lim = (v: unknown, def: number) => {
    const n = Number(v);
    return v === undefined || v === null || v === '' || !Number.isFinite(n) ? def : Math.max(0, Math.round(n * 100) / 100);
  };
  const one = (x: Partial<SetpointTag> | undefined, def: DataType): SetpointTag => {
    const min = lim(x?.min, 0);
    const max = Math.max(min, lim(x?.max, 100));
    return {
      tag: String(x?.tag ?? '').trim(), readTag: String(x?.readTag ?? '').trim(), dataType: dt(x?.dataType, def), intervalSec: intervalSec(x?.intervalSec),
      min, max,
    };
  };
  const mode = (x: Partial<ModeTag> | undefined): ModeTag => ({
    tag: String(x?.tag ?? '').trim(), readTag: String(x?.readTag ?? '').trim(), dataType: dt(x?.dataType, 'boolean'),
    onValue: Number.isFinite(Number(x?.onValue)) && x?.onValue !== undefined ? Number(x.onValue) : 1,
    offValue: 0,
    intervalSec: intervalSec(x?.intervalSec),
  });
  const ci = one(o.confirmInoculant, 'boolean');
  return {
    pouringTime: one(o.pouringTime, 'integer'), flowRate: one(o.flowRate, 'float'),
    modes: { auto: mode(o.modes?.auto), manual: mode(o.modes?.manual), joystick: mode(o.modes?.joystick) },
    confirmInoculant: {
      tag: ci.tag, readTag: ci.readTag, dataType: ci.dataType,
      value: o.confirmInoculant?.value !== undefined && Number.isFinite(Number(o.confirmInoculant.value)) ? Number(o.confirmInoculant.value) : 1,
    },
    doseLog: {
      triggerTag: o.doseLog?.triggerTag === undefined ? 'B3:75/15' : String(o.doseLog.triggerTag).trim(),
      weightTag: String(o.doseLog?.weightTag ?? '').trim(), weightType: dt(o.doseLog?.weightType, 'float'),
      flowTag: String(o.doseLog?.flowTag ?? '').trim(), flowType: dt(o.doseLog?.flowType, 'float'),
      dayDoseTag: o.doseLog?.dayDoseTag === undefined ? 'N7:20' : String(o.doseLog.dayDoseTag).trim(),
    },
  };
}
/** 0 – 30 s, default 2 s */
function intervalSec(v: unknown): number {
  const n = Number(v);
  return v === undefined || v === null || v === '' || !Number.isFinite(n) ? 2 : Math.min(30, Math.max(0, Math.round(n * 10) / 10));
}

const PLANT_TZ = process.env.PLANT_TZ || 'Asia/Kolkata';
function plantParts(d: Date) {
  return Object.fromEntries(
    new Intl.DateTimeFormat('en-GB', { timeZone: PLANT_TZ, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })
      .formatToParts(d).map((x) => [x.type, x.value]),
  ) as Record<string, string>;
}
/** "13-11-2026 10:30:15" in the plant timezone (same zone the alerts use). */
function plantDateTime(d: Date): string {
  const p = plantParts(d);
  return `${p.day}-${p.month}-${p.year} ${p.hour}:${p.minute}:${p.second}`;
}

/** Control Panel values are temporary: they end 3 hours after Apply, or at plant midnight, whichever comes first. */
const OVERRIDE_MS = 3 * 60 * 60 * 1000;
function overrideEndsAt(appliedAt: Date): Date {
  const p = plantParts(appliedAt);
  const [y, mo, d] = [Number(p.year), Number(p.month) - 1, Number(p.day)];
  const offset = Date.UTC(y, mo, d, Number(p.hour), Number(p.minute), Number(p.second)) - Math.floor(appliedAt.getTime() / 1000) * 1000;
  const nextMidnight = Date.UTC(y, mo, d + 1) - offset;
  return new Date(Math.min(appliedAt.getTime() + OVERRIDE_MS, nextMidnight));
}

const machineNum = (param: string) => Number(String(param).replace(/^m/, '')) || 1;
const num = (v: unknown): number | null => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));

interface LogRow {
  machineId: number; username: string; fullName: string | null; mode: string; prevMode: string | null;
  componentId: string | null; componentName: string | null; prevComponentName: string | null;
  pouringTime: number | null; prevPouringTime: number | null; flowRate: number | null; prevFlowRate: number | null;
  status: 'ok' | 'failed' | 'skipped'; message: string | null;
}
async function insertLog(p: Pool, l: LogRow) {
  try {
    await p.query(
      `INSERT INTO plc_change_log (machine_id, username, full_name, mode, prev_mode, component_id, component_name, prev_component_name,
         pouring_time, prev_pouring_time, flow_rate, prev_flow_rate, plc_status, plc_message)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [l.machineId, l.username, l.fullName, l.mode, l.prevMode, l.componentId, l.componentName, l.prevComponentName,
        l.pouringTime, l.prevPouringTime, l.flowRate, l.prevFlowRate, l.status, l.message?.slice(0, 500) ?? null],
    );
  } catch (e) {
    plcLog.error(`plc_change_log insert failed: ${(e as Error).message}`);
  }
}

export function v1PlcRouter(store: AdminStore) {
  const r = Router();
  /** Manual operations running now, per machine: key -> started at (ISO). Cleared when the mode changes. */
  const activeOps = new Map<number, Map<string, string>>();
  /** last differing pouring time / flow rate read from the PLC per machine (a change counts once it is read twice) */
  const setpointSeen = new Map<number, { pt: number | null; fr: number | null }>();
  const auth = requireAuthV1(store);

  /**
   * Manual operation feedback: every 2 s, while someone has the Control Panel open, all manual read tags are
   * read from the PLC in one call and kept here; the Control Panel state shows them on the cards.
   */
  const feedback = new Map<string, { value: number | null; error: string | null; at: string }>();
  let panelViewedAt = 0;
  let feedbackRun: Promise<void> | null = null;
  /** Read all feedback tags now (a read already running is reused). */
  function refreshFeedback(): Promise<void> {
    if (Date.now() - panelViewedAt > 30_000) return Promise.resolve();
    if (!feedbackRun) feedbackRun = readFeedback().finally(() => { feedbackRun = null; });
    return feedbackRun;
  }
  async function readFeedback() {
    try {
      const cfg = await load();
      // manual operation read tags (key = tag key) + operating mode read tags (key = "mode:auto" …)
      const items: { key: string; tag: string; type: DataType }[] = [
        ...(cfg?.tags ?? []).filter((t) => t.readTag && TAG_RE.test(t.readTag)).map((t) => ({ key: t.key, tag: t.readTag as string, type: asType(t.dataType) })),
        ...MODE_KEYS.map((k) => ({ k, m: cfg?.setpoints.modes[k] }))
          .filter(({ m }) => m?.readTag && TAG_RE.test(m.readTag))
          .map(({ k, m }) => ({ key: `mode:${k}`, tag: m!.readTag, type: m!.dataType })),
      ];
      if (!cfg || !items.length) { feedback.clear(); return; }
      const gen = writeGen;
      const out = await plcRead(cfg.ip, items.map((x) => [x.tag, x.type] as [string, DataType]));
      if (gen !== writeGen) return; // a write finished meanwhile: these values may be old, read again next time
      const at = new Date().toISOString();
      feedback.clear();
      items.forEach((x, i) => {
        const r = out.results[i];
        feedback.set(x.key, r && r.ok ? { value: r.value, error: null, at } : { value: null, error: r?.error ?? out.error ?? 'PLC read failed', at });
      });
    } catch (e) {
      plcLog.warn(`feedback read failed: ${(e as Error).message}`);
    }
  }

  /**
   * The mode running on the PLC, from the mode read tags: the one mode whose read tag is non-zero.
   * null when the mode read tags are not set, not read yet, failed, or more than one / none is on.
   */
  function plcRunningMode(cfg: Awaited<ReturnType<typeof load>>): ModeKey | null {
    const on = MODE_KEYS.filter((k) => {
      if (!cfg?.setpoints.modes[k].readTag) return false;
      const fb = feedback.get(`mode:${k}`);
      return !!fb && !fb.error && fb.value != null && Number(fb.value) !== 0;
    });
    return on.length === 1 ? on[0] : null;
  }
  setInterval(() => void refreshFeedback(), 2000).unref(); // a read still running is reused, never stacked

  async function load() {
    const p = getPool();
    if (!p) return null;
    const [rows] = await p.query<Row[]>('SELECT ip_address, tags, setpoint_tags FROM plc_config WHERE id = 1 LIMIT 1');
    return rows[0] ? { ip: rows[0].ip_address, tags: parseTags(rows[0].tags), setpoints: parseSetpoints(rows[0].setpoint_tags) } : null;
  }

  /**
   * Control Panel state. While Control Panel values are applied (until resetExpiredOverrides clears them — 3 hours
   * or the next plant day) it shows the applied component and values. Otherwise the running / last dosed
   * component with its component master values.
   */
  async function controlPanelState(machineParam: string) {
    const p = getPool();
    if (!p) return null;
    const mid = Number(String(machineParam).replace(/^m/, '')) || 1;
    const [ms] = await p.query<RowDataPacket[]>('SELECT mode, applied_component_id, applied_pouring_time, applied_flow_rate, current_component_id, UNIX_TIMESTAMP(applied_at) AS applied_ts FROM machine_state WHERE machine_id = ? LIMIT 1', [mid]);
    const [comps] = await p.query<RowDataPacket[]>('SELECT * FROM components ORDER BY id ASC');
    const [latest] = await p.query<RowDataPacket[]>('SELECT `COMPONENT ID` AS cid, datetime FROM innodose_casting_details_v2 ORDER BY datetime DESC LIMIT 1');
    // each dose once (duplicate rows of the same dose are not counted) — same count as the Live Dashboard
    const [cnt] = await p.query<RowDataPacket[]>(`SELECT COUNT(*) AS n FROM innodose_casting_details_v2 c WHERE DATE(c.datetime) = CURDATE()${UNIQUE_DOSE_SQL}`);
    const byId = new ComponentMap(comps.map((c) => [c.component_id as string, c] as [string, RowDataPacket]));
    const applied = ms[0]?.applied_component_id ? byId.get(ms[0].applied_component_id) : undefined;
    const current = ms[0]?.current_component_id ? byId.get(ms[0].current_component_id) : undefined;
    const pick = applied || current || (latest[0]?.cid && byId.get(latest[0].cid)) || comps[0];
    const appliedTs = num(ms[0]?.applied_ts);
    // values set on the HMI / PLC are not temporary (no "back to master at …")
    const [src] = await p.query<RowDataPacket[]>('SELECT applied_source FROM machine_state WHERE machine_id = ? LIMIT 1', [mid])
      .catch(() => [[]] as unknown as [RowDataPacket[]]);
    const fromPlc = !!applied && src[0]?.applied_source === 'plc';
    const overrideUntil = applied && appliedTs && !fromPlc ? overrideEndsAt(new Date(appliedTs * 1000)) : null;
    const lastMs = latest[0] ? new Date(latest[0].datetime instanceof Date ? latest[0].datetime : String(latest[0].datetime).replace(' ', 'T')).getTime() : 0;
    const connected = lastMs > 0 && Date.now() - lastMs < 120_000;
    // + Manual / Joystick doses logged by the app today
    const [mcnt] = await p.query<RowDataPacket[]>('SELECT COUNT(*) AS n FROM manual_dose_log WHERE DATE(start_time) = CURDATE()')
      .catch(() => [[{ n: 0 }]] as unknown as [RowDataPacket[]]);
    const n = Number(cnt[0]?.n ?? 0) + Number(mcnt[0]?.n ?? 0);
    const level = n > 200 ? 'Low' : n > 80 ? 'Medium' : 'High';
    const cfg = await load();
    // Mode changed on the HMI: the PLC mode read tags win — remember it (so Manual operations follow) and log it.
    let currentMode = (ms[0]?.mode as string) ?? 'auto';
    const plcMode = plcRunningMode(cfg);
    if (plcMode && plcMode !== currentMode) {
      const [m] = await p.query<RowDataPacket[]>('SELECT id FROM machines WHERE id = ? LIMIT 1', [mid]);
      if (m[0]) {
        await p.query(
          'INSERT INTO machine_state (machine_id, mode) VALUES (?, ?) ON DUPLICATE KEY UPDATE mode = VALUES(mode)',
          [mid, plcMode],
        );
        if (plcMode !== 'manual') activeOps.delete(mid);
        const pt = num(ms[0]?.applied_pouring_time ?? pick?.pouring_time_sec);
        const fr = num(ms[0]?.applied_flow_rate ?? pick?.flow_rate_gms_sec);
        await insertLog(p, {
          machineId: mid, username: 'hmi', fullName: 'HMI / PLC', mode: plcMode, prevMode: currentMode,
          componentId: pick?.component_id ?? null, componentName: pick?.name ?? null, prevComponentName: pick?.name ?? null,
          pouringTime: pt, prevPouringTime: pt, flowRate: fr, prevFlowRate: fr,
          status: 'skipped', message: `Mode changed on the HMI / PLC (read tag ${cfg?.setpoints.modes[plcMode].readTag}); nothing written.`,
        });
        plcLog.info(`machine ${mid}: mode ${currentMode} -> ${plcMode} (from PLC read tags)`);
        currentMode = plcMode;
      }
    }
    return {
      machineId: machineParam,
      connected,
      appliedMode: currentMode,
      params: {
        componentName: pick?.name ?? '',
        pouringTimeSec: Number((applied && ms[0]?.applied_pouring_time ? ms[0].applied_pouring_time : pick?.pouring_time_sec) ?? 0),
        flowRateGmsPerSec: Number((applied && ms[0]?.applied_flow_rate ? ms[0].applied_flow_rate : pick?.flow_rate_gms_sec) ?? 0),
      },
      /** applied (temporary) values: when they go back to the component master; null = master values shown */
      overrideUntil: overrideUntil ? overrideUntil.toISOString() : null,
      overrideUntilText: overrideUntil ? plantDateTime(overrideUntil).slice(0, 16) : null,
      /** true = the pouring time / flow rate shown were changed on the HMI / PLC (read from its read tags) */
      setOnPlc: fromPlc,
      /** allowed ranges for the Control Panel inputs (Administration → PLC Details) */
      limits: {
        pouringTime: { min: (cfg?.setpoints ?? parseSetpoints(null)).pouringTime.min, max: (cfg?.setpoints ?? parseSetpoints(null)).pouringTime.max },
        flowRate: { min: (cfg?.setpoints ?? parseSetpoints(null)).flowRate.min, max: (cfg?.setpoints ?? parseSetpoints(null)).flowRate.max },
      },
      operation: { machineStatus: connected ? 'Running' : 'Idle', boxesDosedToday: n },
      storage: { mainHopperLevel: level, storageHopperLevel: level, intermediateChamberLevel: level },
      manualOps: (cfg?.tags ?? []).map((t) => {
        const startedAt = activeOps.get(mid)?.get(t.key) ?? null;
        const fb = t.readTag ? feedback.get(t.key) : undefined;
        return {
          key: t.key, label: t.label, kind: /chamber/i.test(t.key) ? 'chamber' : 'motor', hold: isHold(t), active: !!startedAt, elapsedSeconds: null, startedAt,
          /** value read from the read tag (null = not read yet / failed); undefined when no read tag is set */
          feedback: t.readTag ? { tag: t.readTag, value: fb?.value ?? null, error: fb?.error ?? null } : null,
        };
      }),
      inoculantDosedGms: null,
      /** operating mode feedback from the mode read tags (null when that mode has no read tag) */
      plcModes: Object.fromEntries(MODE_KEYS.map((k) => {
        const m = cfg?.setpoints.modes[k];
        const fb = feedback.get(`mode:${k}`);
        return [k, m?.readTag ? { tag: m.readTag, value: fb?.value ?? null, error: fb?.error ?? null } : null];
      })),
    };
  }

  r.get('/machines/:id/control-panel', auth, async (req, res) => {
    const idle = Date.now() - panelViewedAt > 30_000;
    panelViewedAt = Date.now();
    // Refresh button (?refresh=1): read the PLC now and answer with the fresh values
    if (req.query.refresh) await refreshFeedback();
    else if (idle) void refreshFeedback();
    const st = await controlPanelState(String(req.params.id));
    if (!st) return res.status(503).json({ message: 'State store unavailable' });
    res.json(st);
  });

  r.get('/administration/plc-config', auth, requirePerm(store, 'administration', 'view'), async (_req, res) => {
    const cfg = await load();
    if (!cfg) return res.status(503).json({ message: 'PLC config store unavailable — did migration 011 run?' });
    res.json(cfg);
  });

  r.put('/administration/plc-config', auth, requirePerm(store, 'administration', 'edit'), async (req, res) => {
    const p = getPool();
    if (!p) return res.status(503).json({ message: 'PLC config store unavailable' });
    const ip = String(req.body?.ip ?? '').trim();
    const tags: Tag[] = Array.isArray(req.body?.tags) ? req.body.tags : [];
    if (!ip) return res.status(400).json({ message: 'PLC IP address is required' });
    for (const t of tags) {
      for (const a of [t.openTag, t.closeTag, t.readTag]) {
        if (a && !TAG_RE.test(a)) return res.status(400).json({ message: `${t.label}: "${a}" is not a valid tag address (e.g. F8:27)` });
      }
    }
    const setpoints = parseSetpoints(req.body?.setpoints);
    const named: [string, { tag: string; readTag: string }][] = [
      ['Pouring Time', setpoints.pouringTime], ['Flow Rate', setpoints.flowRate],
      ['Auto Mode', setpoints.modes.auto], ['Manual Mode', setpoints.modes.manual], ['Joystick Mode', setpoints.modes.joystick],
      ['Confirm Inoculant', setpoints.confirmInoculant],
      ['Dose logging', { tag: setpoints.doseLog.triggerTag, readTag: setpoints.doseLog.weightTag }],
      ['Dose logging', { tag: setpoints.doseLog.flowTag, readTag: setpoints.doseLog.dayDoseTag }],
    ];
    for (const [label, s] of named) {
      for (const a of [s.tag, s.readTag]) {
        if (a && !TAG_RE.test(a)) return res.status(400).json({ message: `${label}: "${a}" is not a valid tag address (e.g. N7:10)` });
      }
    }
    const clean = tags.map((t) => ({
      key: String(t.key), label: String(t.label), dataType: asType(t.dataType),
      openTag: String(t.openTag ?? '').trim(), openValue: Number(t.openValue), openIntervalSec: intervalSec(t.openIntervalSec),
      closeTag: String(t.closeTag ?? '').trim(), closeValue: Number(t.closeValue), closeIntervalSec: intervalSec(t.closeIntervalSec),
      readTag: String(t.readTag ?? '').trim(),
    }));
    await p.query('UPDATE plc_config SET ip_address = ?, tags = ?, setpoint_tags = ? WHERE id = 1', [ip, JSON.stringify(clean), JSON.stringify(setpoints)]);
    res.json({ ip, tags: clean, setpoints });
  });

  r.post('/administration/plc-config/test', auth, requirePerm(store, 'administration', 'edit'), async (req, res) => {
    const ip = String(req.body?.ip ?? '').trim();
    const tag = String(req.body?.tag ?? '').trim();
    const value = Number(req.body?.value);
    if (!ip || !TAG_RE.test(tag) || !Number.isFinite(value)) return res.status(400).json({ message: 'Enter a valid IP, tag address and numeric value' });
    const type = asType(req.body?.dataType);
    const out = await plcWrite(ip, [[tag, value, type]]);
    res.status(out.ok ? 200 : 502).json({ ok: out.ok, message: out.ok ? `Wrote ${value} to ${tag}` : out.error ?? 'PLC write failed' });
  });

  // Read button: read ONE tag from the PLC now and return its value.
  r.post('/administration/plc-config/read', auth, requirePerm(store, 'administration', 'view'), async (req, res) => {
    const ip = String(req.body?.ip ?? '').trim();
    const tag = String(req.body?.tag ?? '').trim();
    if (!ip || !TAG_RE.test(tag)) return res.status(400).json({ message: 'Enter a valid IP and tag address' });
    const out = await plcRead(ip, [[tag, asType(req.body?.dataType)]]);
    const r0 = out.results[0];
    if (!out.ok || !r0) return res.status(502).json({ ok: false, message: r0?.error ?? out.error ?? 'PLC read failed' });
    res.json({ ok: true, tag, value: r0.value, message: `${tag} = ${r0.value}` });
  });

  // Control Panel "Apply": in Auto Mode write pouring time + flow rate to the PLC first; only when that works,
  // remember mode + component + values so the Live Dashboard switches to them (temporary — the component
  // master is not changed). Every attempt, including a failed PLC write, goes to plc_change_log.
  r.post('/machines/:id/settings', auth, requirePerm(store, 'control-panel', 'edit', (req) => (['auto', 'joystick', 'manual'].includes(req.body?.mode) ? req.body.mode : undefined)), async (req, res) => {
    const p = getPool();
    if (!p) return res.status(503).json({ message: 'State store unavailable' });
    const mode = String(req.body?.mode ?? '');
    if (!['auto', 'joystick', 'manual'].includes(mode)) return res.status(400).json({ message: 'Unknown operating mode' });
    const prm = req.body?.params ?? {};
    const [c] = await p.query<RowDataPacket[]>('SELECT component_id, name FROM components WHERE name = ? LIMIT 1', [String(prm.componentName ?? '')]);
    if (!c[0]) return res.status(400).json({ message: 'Unknown component' });
    const pouringTime = Number(prm.pouringTimeSec);
    const flowRate = Number(prm.flowRateGmsPerSec);
    // limits from Administration → PLC Details (default 0 – 100 for both)
    const lims = (await load())?.setpoints ?? parseSetpoints(null);
    const { min: ptMin, max: ptMax } = lims.pouringTime;
    const { min: frMin, max: frMax } = lims.flowRate;
    if (!Number.isFinite(pouringTime) || pouringTime < ptMin || pouringTime > ptMax) return res.status(400).json({ message: `Pouring time must be ${ptMin} – ${ptMax} sec` });
    if (!Number.isFinite(flowRate) || flowRate < frMin || flowRate > frMax) return res.status(400).json({ message: `Flow rate must be ${frMin} – ${frMax} gms/sec` });
    const mid = machineNum(String(req.params.id));
    // machine_state belongs to a machine: without one the save fails (it used to show only "Server error").
    const [mrow] = await p.query<RowDataPacket[]>('SELECT id FROM machines WHERE id = ? LIMIT 1', [mid]);
    if (!mrow[0]) return res.status(409).json({ message: 'No machine is set up yet. Add the machine in Configurations → Machines, then press Apply again.' });
    const prev = await controlPanelState(String(req.params.id));
    const user = (req as typeof req & { user: User }).user;

    const writeLog = (status: 'ok' | 'failed' | 'skipped', message: string | null) =>
      insertLog(p, {
        machineId: mid, username: user.username, fullName: user.fullName || null, mode, prevMode: prev?.appliedMode ?? null,
        componentId: c[0].component_id, componentName: c[0].name, prevComponentName: prev?.params.componentName || null,
        pouringTime, prevPouringTime: num(prev?.params.pouringTimeSec), flowRate, prevFlowRate: num(prev?.params.flowRateGmsPerSec),
        status, message,
      });

    // What goes to the PLC on Apply, one step at a time; after each write the tag's Time (default 2 s) is waited:
    //   1. mode tags: the other modes -> 0, the chosen mode -> its on value; wait the chosen mode's Time
    //   2. the chosen mode's tag -> 0 again (a pulse, like pressing a push-button); wait the chosen mode's Time
    //   3. Auto Mode: pouring time; wait its Time   4. flow rate (these tags are required in Auto Mode)
    //   Only modes whose write tag is filled in PLC Details are written.
    let plcStatus: 'ok' | 'skipped' = 'skipped';
    let plcMessage: string | null = 'Not sent to PLC (no mode tags set in PLC Details)';
    const cfg = await load();
    const sp = cfg?.setpoints;
    const steps: Step[] = [];
    const chosen = sp?.modes[mode as ModeKey];
    const modeWait = chosen?.tag ? chosen.intervalSec : 2;
    const modeStep: Write[] = [];
    for (const k of MODE_KEYS) {
      const m = sp?.modes[k];
      if (m?.tag && k !== mode) modeStep.push([m.tag, m.offValue, m.dataType]);
    }
    if (chosen?.tag) modeStep.push([chosen.tag, chosen.onValue, chosen.dataType]);
    if (modeStep.length) steps.push({ writes: modeStep, waitSec: modeWait });
    // the mode release and the pouring time go together (saves one wait), then the flow rate after the pouring Time
    const release: Write[] = chosen?.tag && chosen.onValue !== chosen.offValue ? [[chosen.tag, chosen.offValue, chosen.dataType]] : [];
    // Pouring time + flow rate go to the PLC on Apply in every mode, when the component / pouring time / flow rate
    // changed (see valuesChanged). In Auto Mode the two tags are required.
    if (mode === 'auto' && (!cfg || !sp?.pouringTime.tag || !sp.flowRate.tag)) {
      const msg = 'PLC tags for Pouring Time and Flow Rate are not set. Set them in Administration → PLC Details.';
      await writeLog('failed', msg);
      return res.status(409).json({ message: msg });
    }
    // Only when something changed: the component, the pouring time or the flow rate. The PLC resets its current
    // day dose counter (N7:20) when these tags are written, so a mode-only Apply must not write them again.
    const sameNum = (a: unknown, b: unknown) => num(a) != null && num(b) != null && Math.abs(Number(a) - Number(b)) < 0.005;
    const valuesChanged = !prev
      || (prev.params.componentName ?? '') !== c[0].name
      || !sameNum(prev.params.pouringTimeSec, pouringTime)
      || !sameNum(prev.params.flowRateGmsPerSec, flowRate);
    if (sp?.pouringTime.tag && sp.flowRate.tag && valuesChanged) {
      steps.push(
        { writes: [...release, [sp.pouringTime.tag, pouringTime, sp.pouringTime.dataType]], waitSec: sp.pouringTime.intervalSec },
        { writes: [[sp.flowRate.tag, flowRate, sp.flowRate.dataType]], waitSec: 0 },
      );
    } else if (release.length) {
      steps.push({ writes: release, waitSec: 0 });
    }
    if (cfg && steps.length) {
      const out = await plcSteps(cfg.ip, steps);
      if (!out.ok) {
        const msg = `PLC write failed — settings not applied. ${out.error ?? JSON.stringify(out.results)}`;
        await writeLog('failed', msg);
        return res.status(502).json({ message: msg });
      }
      plcStatus = 'ok';
      plcMessage = `Wrote ${describe(steps)} (${cfg.ip})`;
    }

    // forget the mode read before this Apply, so the old PLC mode does not switch the screen back
    for (const k of MODE_KEYS) feedback.delete(`mode:${k}`);
    void refreshFeedback();
    await p.query(
      `INSERT INTO machine_state (machine_id, mode, applied_component_id, applied_pouring_time, applied_flow_rate, applied_at)
       VALUES (?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
       ON DUPLICATE KEY UPDATE mode = VALUES(mode), applied_component_id = VALUES(applied_component_id),
         applied_pouring_time = VALUES(applied_pouring_time), applied_flow_rate = VALUES(applied_flow_rate),
         applied_at = CURRENT_TIMESTAMP`,
      [mid, mode, c[0].component_id, pouringTime, flowRate],
    );
    // applied in the Control Panel = temporary (back to the component master after 3 hours / new day)
    await p.query("UPDATE machine_state SET applied_source = 'panel' WHERE machine_id = ?", [mid]).catch(() => undefined);
    // the PLC still reports the old values for a moment: do not take those as a change made on the HMI
    setpointSeen.delete(mid);
    // The chosen component becomes the machine's current component (stays after the temporary values end);
    // dose rows from now on are labelled with it (see relabelDoseRows).
    await p.query(
      `UPDATE machine_state
          SET current_since = IF(current_component_id <=> ?, COALESCE(current_since, CURRENT_TIMESTAMP), CURRENT_TIMESTAMP),
              current_component_id = ?
        WHERE machine_id = ?`,
      [c[0].component_id, c[0].component_id, mid],
    );
    void relabelDoseRows();
    if (mode !== 'manual') activeOps.delete(mid); // leaving Manual mode: nothing is running any more
    await writeLog(plcStatus, plcMessage);
    res.json(await controlPanelState(String(req.params.id)));
  });

  /**
   * Applied values are temporary. Every minute: for each machine whose applied values are older than 3 hours or
   * from an earlier plant day, go back to the component master — in Auto Mode the master pouring time / flow rate
   * are written to the PLC first (only when the applied values differ from the master). If that PLC write fails
   * the applied values stay (the PLC still has them) and it is retried next minute.
   */
  const failureLoggedAt = new Map<number, number>();
  let resetting = false;
  async function resetExpiredOverrides() {
    const p = getPool();
    if (!p || resetting) return;
    resetting = true;
    try {
      const [rows] = await p.query<RowDataPacket[]>(
        `SELECT ms.machine_id, ms.mode, ms.applied_component_id, ms.applied_pouring_time, ms.applied_flow_rate,
                UNIX_TIMESTAMP(ms.applied_at) AS applied_ts, c.name, c.pouring_time_sec, c.flow_rate_gms_sec
           FROM machine_state ms LEFT JOIN components c ON c.component_id = ms.applied_component_id
          WHERE ms.applied_component_id IS NOT NULL
            -- values set on the HMI / PLC are what the machine runs: never reset them to the master
            AND NOT (ms.applied_source <=> 'plc')`,
      ).catch(() => p.query<RowDataPacket[]>(
        // applied_source column not there yet (migration 030 not run): every applied value is a panel value
        `SELECT ms.machine_id, ms.mode, ms.applied_component_id, ms.applied_pouring_time, ms.applied_flow_rate,
                UNIX_TIMESTAMP(ms.applied_at) AS applied_ts, c.name, c.pouring_time_sec, c.flow_rate_gms_sec
           FROM machine_state ms LEFT JOIN components c ON c.component_id = ms.applied_component_id
          WHERE ms.applied_component_id IS NOT NULL`,
      ));
      for (const row of rows) {
        const appliedTs = num(row.applied_ts);
        if (appliedTs && Date.now() < overrideEndsAt(new Date(appliedTs * 1000)).getTime()) continue;
        const mid = Number(row.machine_id);
        const masterPt = num(row.pouring_time_sec);
        const masterFlow = num(row.flow_rate_gms_sec);
        const appliedPt = num(row.applied_pouring_time);
        const appliedFlow = num(row.applied_flow_rate);
        const differs = (appliedPt != null && appliedPt !== masterPt) || (appliedFlow != null && appliedFlow !== masterFlow);
        const base = {
          machineId: mid, username: 'system', fullName: 'System (auto reset)', mode: String(row.mode), prevMode: String(row.mode),
          componentId: row.applied_component_id as string, componentName: row.name ?? row.applied_component_id, prevComponentName: row.name ?? row.applied_component_id,
          pouringTime: masterPt, prevPouringTime: appliedPt, flowRate: masterFlow, prevFlowRate: appliedFlow,
        };
        const why = 'Applied values ended (3 hours / new day) — back to component master.';
        let status: LogRow['status'] = 'skipped';
        let message = `${why} ${differs ? 'Not sent to PLC (not Auto Mode).' : 'Values already match the component master; nothing to write.'}`;
        if (row.mode === 'auto' && differs && masterPt && masterFlow) {
          const cfg = await load();
          const sp = cfg?.setpoints;
          if (!cfg || !sp?.pouringTime.tag || !sp.flowRate.tag) {
            message = `${why} PLC tags for Pouring Time / Flow Rate are not set, so master values were not written.`;
          } else {
            const out = await plcSteps(cfg.ip, [
              { writes: [[sp.pouringTime.tag, masterPt, sp.pouringTime.dataType]], waitSec: sp.pouringTime.intervalSec },
              { writes: [[sp.flowRate.tag, masterFlow, sp.flowRate.dataType]], waitSec: 0 },
            ]);
            if (!out.ok) {
              // keep the applied values (the PLC still runs them) and retry next minute; log at most once an hour
              const last = failureLoggedAt.get(mid) ?? 0;
              if (Date.now() - last > 60 * 60 * 1000) {
                failureLoggedAt.set(mid, Date.now());
                await insertLog(p, { ...base, status: 'failed', message: `${why} PLC write failed, retrying every minute. ${out.error ?? JSON.stringify(out.results)}` });
              }
              continue;
            }
            status = 'ok';
            message = `${why} Wrote ${masterPt} to ${sp.pouringTime.tag}, ${masterFlow} to ${sp.flowRate.tag} (${cfg.ip})`;
          }
        }
        // Clear only if nobody applied new values in the meantime.
        const [upd] = await p.query<ResultSetHeader>(
          `UPDATE machine_state SET applied_component_id = NULL, applied_pouring_time = NULL, applied_flow_rate = NULL, applied_at = NULL
            WHERE machine_id = ? AND ${appliedTs ? 'UNIX_TIMESTAMP(applied_at) = ?' : 'applied_at IS NULL'}`,
          appliedTs ? [mid, appliedTs] : [mid],
        );
        if (upd.affectedRows) {
          failureLoggedAt.delete(mid);
          await insertLog(p, { ...base, status, message });
          plcLog.info(`machine ${mid}: applied values ended, back to component master (${status})`);
        }
      }
    } catch (e) {
      plcLog.error(`auto reset failed: ${(e as Error).message}`);
    } finally {
      resetting = false;
    }
  }
  /**
   * Pouring time / flow rate changed on the HMI / PLC → Control Panel + Live Dashboard follow.
   * Every 5 s the Pouring Time and Flow Rate READ tags (PLC Details) are read. When the PLC runs other values than
   * the screens show (Control Panel applied values, else the component master), and reads the same twice in a row,
   * they become the machine's applied values (applied_source = 'plc'): the Control Panel shows them, and the
   * dashboard's Flow Rate / Total Expected Dose (= pouring time × flow rate) use them. They are kept while the PLC
   * runs them (the 3-hour reset does not overwrite them). PLC back on the master values → the master is shown again.
   * Nothing is written to the PLC here. Reads within 20 s of an app write are skipped (the PLC may still report the
   * value from before the write).
   */
  let syncing = false;
  const same = (a: number | null, b: number | null) => a == null || b == null || Math.abs(a - b) < 0.01;
  async function syncSetpointsFromPlc() {
    const p = getPool();
    if (!p || syncing || Date.now() - lastWriteAt < 20_000) return;
    syncing = true;
    try {
      const cfg = await load();
      const sp = cfg?.setpoints;
      const reads: { key: 'pt' | 'fr'; tag: string; type: DataType }[] = [];
      if (sp?.pouringTime.readTag && TAG_RE.test(sp.pouringTime.readTag)) reads.push({ key: 'pt', tag: sp.pouringTime.readTag, type: sp.pouringTime.dataType });
      if (sp?.flowRate.readTag && TAG_RE.test(sp.flowRate.readTag)) reads.push({ key: 'fr', tag: sp.flowRate.readTag, type: sp.flowRate.dataType });
      if (!cfg || !reads.length) return;
      const gen = writeGen;
      const out = await plcRead(cfg.ip, reads.map((x) => [x.tag, x.type] as [string, DataType]));
      if (gen !== writeGen || Date.now() - lastWriteAt < 20_000) return; // a write happened meanwhile
      const val = (k: 'pt' | 'fr') => {
        const i = reads.findIndex((x) => x.key === k);
        const r = i >= 0 ? out.results[i] : undefined;
        const v = r?.ok ? Number(r.value) : NaN;
        return Number.isFinite(v) && v > 0 ? Math.round(v * 100) / 100 : null; // 0 / failed read = no value
      };
      const plcPt = val('pt'), plcFr = val('fr');
      // the dashboard shows these straight away (Flow Rate, pouring time, Total Expected Dose)
      plcSetpointRead = { pt: plcPt, fr: plcFr, at: Date.now() };
      if (plcPt == null && plcFr == null) return;

      const mid = 1; // PLC Details configures the PLC of machine 1
      const [ms] = await p.query<RowDataPacket[]>('SELECT mode, applied_component_id, applied_pouring_time, applied_flow_rate, current_component_id FROM machine_state WHERE machine_id = ? LIMIT 1', [mid]);
      const [m] = await p.query<RowDataPacket[]>('SELECT id FROM machines WHERE id = ? LIMIT 1', [mid]);
      if (!m[0]) return;
      const [comps] = await p.query<RowDataPacket[]>('SELECT * FROM components ORDER BY id ASC');
      const byId = new ComponentMap(comps.map((c) => [c.component_id as string, c] as [string, RowDataPacket]));
      const [latest] = await p.query<RowDataPacket[]>('SELECT `COMPONENT ID` AS cid FROM innodose_casting_details_v2 ORDER BY datetime DESC LIMIT 1');
      const applied = ms[0]?.applied_component_id ? byId.get(ms[0].applied_component_id) : undefined;
      const pick = applied || (ms[0]?.current_component_id && byId.get(ms[0].current_component_id)) || (latest[0]?.cid && byId.get(latest[0].cid)) || undefined;
      if (!pick) return;
      const masterPt = num(pick.pouring_time_sec), masterFr = num(pick.flow_rate_gms_sec);
      const shownPt = applied && ms[0]?.applied_pouring_time ? num(ms[0].applied_pouring_time) : masterPt;
      const shownFr = applied && ms[0]?.applied_flow_rate ? num(ms[0].applied_flow_rate) : masterFr;
      if (same(plcPt, shownPt) && same(plcFr, shownFr)) { setpointSeen.delete(mid); return; }
      // debounce: act on the second identical read
      const seen = setpointSeen.get(mid);
      setpointSeen.set(mid, { pt: plcPt, fr: plcFr });
      if (!seen || seen.pt !== plcPt || seen.fr !== plcFr) return;
      setpointSeen.delete(mid);

      const newPt = plcPt ?? shownPt, newFr = plcFr ?? shownFr;
      const backToMaster = same(newPt, masterPt) && same(newFr, masterFr);
      const mode = String(ms[0]?.mode ?? 'auto');
      const tags = reads.map((x) => x.tag).join(', ');
      // The HMI values are another component's master values (e.g. 40 s × 37.5 gms/s = GMC1500): that component
      // becomes the current one — Control Panel, Live Dashboard and the new dose rows follow. Both values must match
      // exactly (± 0.01); with several matches the first in the component master is taken.
      const exact = (a: number | null, b: number | null) => a != null && b != null && Math.abs(a - b) < 0.01;
      const match = !backToMaster
        ? comps.find((c) => !sameComponent(c.component_id, pick.component_id) && exact(newPt, num(c.pouring_time_sec)) && exact(newFr, num(c.flow_rate_gms_sec)))
        : undefined;
      if (match) {
        await p.query(
          `UPDATE machine_state SET applied_component_id = NULL, applied_pouring_time = NULL, applied_flow_rate = NULL, applied_at = NULL,
                  current_component_id = ?, current_since = CURRENT_TIMESTAMP WHERE machine_id = ?`,
          [match.component_id, mid],
        );
        await p.query('UPDATE machine_state SET applied_source = NULL WHERE machine_id = ?', [mid]).catch(() => undefined);
        await insertLog(p, {
          machineId: mid, username: 'hmi', fullName: 'HMI / PLC', mode, prevMode: mode,
          componentId: match.component_id, componentName: match.name ?? match.component_id, prevComponentName: pick.name ?? pick.component_id,
          pouringTime: newPt, prevPouringTime: shownPt, flowRate: newFr, prevFlowRate: shownFr,
          status: 'skipped',
          message: `Changed on the HMI / PLC (read tags ${tags}): ${newPt} sec, ${newFr} gms/sec = component master of ${match.name ?? match.component_id}. `
            + `Current component ${pick.name ?? pick.component_id} -> ${match.name ?? match.component_id}; nothing written to the PLC.`,
        });
        plcLog.info(`machine ${mid}: PLC setpoints ${newPt} s / ${newFr} g/s match ${match.component_id}: current component ${pick.component_id} -> ${match.component_id}`);
        void relabelDoseRows();
        return;
      }
      if (backToMaster) {
        await p.query(
          `UPDATE machine_state SET applied_component_id = NULL, applied_pouring_time = NULL, applied_flow_rate = NULL, applied_at = NULL,
                  applied_source = NULL WHERE machine_id = ?`, [mid],
        );
      } else {
        await p.query(
          `INSERT INTO machine_state (machine_id, mode, applied_component_id, applied_pouring_time, applied_flow_rate, applied_at, applied_source)
           VALUES (?, ?, ?, ?, ?, CURRENT_TIMESTAMP, 'plc')
           ON DUPLICATE KEY UPDATE applied_component_id = VALUES(applied_component_id), applied_pouring_time = VALUES(applied_pouring_time),
             applied_flow_rate = VALUES(applied_flow_rate), applied_at = CURRENT_TIMESTAMP, applied_source = 'plc'`,
          [mid, String(ms[0]?.mode ?? 'auto'), pick.component_id, newPt, newFr],
        );
      }
      await insertLog(p, {
        machineId: mid, username: 'hmi', fullName: 'HMI / PLC', mode, prevMode: mode,
        componentId: pick.component_id, componentName: pick.name ?? pick.component_id, prevComponentName: pick.name ?? pick.component_id,
        pouringTime: newPt, prevPouringTime: shownPt, flowRate: newFr, prevFlowRate: shownFr,
        status: 'skipped',
        message: `Pouring time / flow rate changed on the HMI / PLC (read tags ${tags}): now ${newPt ?? '—'} sec, ${newFr ?? '—'} gms/sec`
          + `${backToMaster ? ' = component master' : ''}. Control Panel and Live Dashboard updated; nothing written to the PLC.`,
      });
      plcLog.info(`machine ${mid}: setpoints from PLC: pouring time ${shownPt} -> ${newPt}, flow rate ${shownFr} -> ${newFr}`);
    } catch (e) {
      plcLog.warn(`reading setpoints from the PLC failed: ${(e as Error).message}`);
    } finally {
      syncing = false;
    }
  }
  setInterval(() => void syncSetpointsFromPlc(), 5000).unref();

  /**
   * The PLC has no component tag, so its logger keeps writing the old component into innodose_casting_details_v2.
   * Every 10 s (and right after Apply) the rows dosed since the component was chosen in the Control Panel get the
   * current component. ONLY the component and its details are changed — `COMPONENT ID`, and `PATTERN ID` when the
   * component master has a pattern; everything else (weights, times, flow rates …) stays as the PLC logged it.
   * Every changed row is logged in dose_relabel_log (old -> new), and each batch as one line in the PLC Logs.
   */
  let relabeling = false;
  let hasPatternCol: boolean | null = null;
  async function relabelDoseRows() {
    const p = getPool();
    if (!p || relabeling) return;
    relabeling = true;
    try {
      if (hasPatternCol === null) {
        const [c] = await p.query<RowDataPacket[]>(
          `SELECT COUNT(*) AS n FROM information_schema.columns
            WHERE table_schema = DATABASE() AND table_name = 'innodose_casting_details_v2' AND column_name = 'PATTERN ID'`,
        );
        hasPatternCol = Number(c[0]?.n ?? 0) > 0;
      }
      const [states] = await p.query<RowDataPacket[]>(
        `SELECT ms.machine_id, ms.mode, ms.current_component_id, ms.current_since, c.name, c.pattern
           FROM machine_state ms LEFT JOIN components c ON c.component_id = ms.current_component_id
          WHERE ms.machine_id = 1 -- the dose table has no machine column; its rows come from machine 1's PLC
            AND ms.current_component_id IS NOT NULL AND ms.current_component_id <> '' AND ms.current_since IS NOT NULL
          ORDER BY ms.current_since ASC`,
      );
      for (const s of states) {
        const cid = String(s.current_component_id);
        const pattern = String(s.pattern ?? '').trim();
        const setPattern = !!hasPatternCol && pattern !== '';
        const [rows] = await p.query<RowDataPacket[]>(
          `SELECT c.id, c.datetime, c.\`COMPONENT ID\` AS cid${hasPatternCol ? ', c.`PATTERN ID` AS pat' : ''}
             FROM innodose_casting_details_v2 c
            WHERE c.datetime >= ?
              AND (NOT (c.\`COMPONENT ID\` <=> ?)${setPattern ? ' OR NOT (c.`PATTERN ID` <=> ?)' : ''})
            ORDER BY c.id ASC LIMIT 500`,
          setPattern ? [s.current_since, cid, pattern] : [s.current_since, cid],
        );
        if (!rows.length) continue;
        // log first (old values), then change
        await p.query(
          `INSERT INTO dose_relabel_log (casting_id, machine_id, dose_datetime, old_component_id, new_component_id, old_pattern, new_pattern)
           VALUES ?`,
          [rows.map((r) => [r.id, s.machine_id, r.datetime, r.cid ?? null, cid, setPattern ? (r.pat ?? null) : null, setPattern ? pattern : null])],
        );
        const ids = rows.map((r) => Number(r.id));
        await p.query<ResultSetHeader>(
          `UPDATE innodose_casting_details_v2 SET \`COMPONENT ID\` = ?${setPattern ? ', `PATTERN ID` = ?' : ''} WHERE id IN (?)`,
          setPattern ? [cid, pattern, ids] : [cid, ids],
        );
        const olds = [...new Set(rows.map((r) => String(r.cid ?? '').replace(/\u0000/g, '').trim() || '—'))].join(', ');
        const msg = `Labelled ${ids.length} dose row(s) in innodose_casting_details_v2 (ids ${ids[0]}–${ids[ids.length - 1]}) with component ${s.name ?? cid}`
          + ` (was ${olds})${setPattern ? `, pattern ${pattern}` : ''}. Other values unchanged (from the PLC).`;
        await insertLog(p, {
          machineId: Number(s.machine_id), username: 'system', fullName: 'System (component label)', mode: String(s.mode), prevMode: String(s.mode),
          componentId: cid, componentName: s.name ?? cid, prevComponentName: olds,
          pouringTime: null, prevPouringTime: null, flowRate: null, prevFlowRate: null, status: 'ok', message: msg,
        });
        plcLog.info(`machine ${s.machine_id}: ${msg}`);
      }
    } catch (e) {
      plcLog.warn(`labelling dose rows with the current component failed: ${(e as Error).message}`);
    } finally {
      relabeling = false;
    }
  }
  setInterval(() => void relabelDoseRows(), 10_000).unref();

  /**
   * Manual / Joystick dose logging (manual_dose_log). Every second, while a machine is in Manual or Joystick Mode
   * (or a logged dose is still open): read the trigger bit (B3:75/15) + the weight / flow tags.
   *   bit FALSE -> TRUE : a dose starts (component = the current component)
   *   while TRUE        : one sample per read {s: seconds since start, w: weight, f: flow}
   *   bit TRUE -> FALSE : stop time, pouring time (stop - start), total weight (weight tag's last value, or
   *                       the flow samples integrated over time when no weight tag is set) are stored
   * A failed read changes nothing (it never ends a dose by mistake).
   */
  type Sample = { s: number; w: number | null; f: number | null };
  let dose: { id: number; machineId: number; startMs: number; samples: Sample[] } | null = null;
  let doseLoaded = false;
  let doseBusy = false;
  const numOrNull = (r?: { ok: boolean; value: number | null }) => (r?.ok && r.value != null && Number.isFinite(Number(r.value)) ? Number(r.value) : null);
  async function pollManualDose() {
    const p = getPool();
    if (!p || doseBusy) return;
    doseBusy = true;
    try {
      if (!doseLoaded) {
        // after a restart: continue a dose that was still open
        doseLoaded = true;
        const [open] = await p.query<RowDataPacket[]>(
          'SELECT id, machine_id, UNIX_TIMESTAMP(start_time) AS st, samples FROM manual_dose_log WHERE stop_time IS NULL ORDER BY id DESC LIMIT 1',
        );
        if (open[0]) {
          let samples: Sample[] = [];
          try { samples = JSON.parse(String(open[0].samples ?? '[]')); } catch { /* none */ }
          dose = { id: Number(open[0].id), machineId: Number(open[0].machine_id), startMs: Number(open[0].st) * 1000, samples };
        }
      }
      const cfg = await load();
      const dl = cfg?.setpoints.doseLog;
      if (!cfg || !dl?.triggerTag || !TAG_RE.test(dl.triggerTag)) return;
      const [ms] = await p.query<RowDataPacket[]>('SELECT machine_id, mode, current_component_id, applied_component_id FROM machine_state ORDER BY machine_id');
      const m = ms.find((r) => r.mode === 'manual' || r.mode === 'joystick');
      if (!m && !dose) return;

      const reads: [string, DataType][] = [[dl.triggerTag, 'boolean']];
      if (dl.weightTag) reads.push([dl.weightTag, dl.weightType]);
      if (dl.flowTag) reads.push([dl.flowTag, dl.flowType]);
      const out = await plcRead(cfg.ip, reads);
      const trig = out.results[0];
      if (!out.ok || !trig?.ok || trig.value == null) return;
      const on = Number(trig.value) !== 0;
      const w = dl.weightTag ? numOrNull(out.results[1]) : null;
      const f = dl.flowTag ? numOrNull(out.results[dl.weightTag ? 2 : 1]) : null;

      if (on && !dose && m) {
        let cid: string | null = m.current_component_id ?? m.applied_component_id ?? null;
        if (!cid) {
          const [l] = await p.query<RowDataPacket[]>('SELECT `COMPONENT ID` AS cid FROM innodose_casting_details_v2 ORDER BY datetime DESC LIMIT 1');
          cid = l[0]?.cid ? String(l[0].cid).replace(/\u0000/g, '').trim() : null;
        }
        const [ins] = await p.query<ResultSetHeader>(
          'INSERT INTO manual_dose_log (machine_id, mode, component_id, start_time, samples) VALUES (?, ?, ?, NOW(), ?)',
          [m.machine_id, m.mode, cid, '[]'],
        );
        dose = { id: ins.insertId, machineId: Number(m.machine_id), startMs: Date.now(), samples: [] };
        plcLog.info(`manual dose ${ins.insertId} started (${m.mode}, ${cid ?? 'no component'}): ${dl.triggerTag} = TRUE`);
      }
      if (on && dose) {
        if (dose.samples.length < 3600) dose.samples.push({ s: Math.round((Date.now() - dose.startMs) / 100) / 10, w, f });
        if (dose.samples.length % 5 === 0) {
          await p.query('UPDATE manual_dose_log SET samples = ? WHERE id = ?', [JSON.stringify(dose.samples), dose.id]);
        }
      }
      if (!on && dose) {
        const secs = Math.round((Date.now() - dose.startMs) / 10) / 100;
        const lastW = [...dose.samples].reverse().find((x) => x.w != null)?.w ?? null;
        // flow integrated over time (gms/sec × sec between samples)
        let flowSum = 0;
        dose.samples.forEach((x, i) => {
          const dt = i === 0 ? x.s : x.s - dose!.samples[i - 1].s;
          if (x.f != null) flowSum += x.f * Math.max(0, Math.min(dt, 5));
        });
        // the last weight read while the bit was TRUE (the PLC may already have reset the tag when it drops)
        const total = lastW ?? (dl.flowTag ? Math.round(flowSum * 100) / 100 : null);
        await p.query(
          'UPDATE manual_dose_log SET stop_time = NOW(), pouring_time_sec = ?, total_weight_gms = ?, samples = ? WHERE id = ?',
          [secs, total, JSON.stringify(dose.samples), dose.id],
        );
        plcLog.info(`manual dose ${dose.id} stopped: ${secs} s, ${total ?? 'no weight'} gms`);
        // current day dose number (N7:20) for the box label B-<n>: read straight away, no delay
        if (dl.dayDoseTag && TAG_RE.test(dl.dayDoseTag)) {
          const r = await plcRead(cfg.ip, [[dl.dayDoseTag, 'integer']]);
          const v = numOrNull(r.results[0]);
          if (r.ok && v != null) await p.query('UPDATE manual_dose_log SET day_dose_no = ? WHERE id = ?', [Math.round(v), dose.id]);
          else plcLog.warn(`manual dose ${dose.id}: reading ${dl.dayDoseTag} failed (${r.results[0]?.error ?? r.error})`);
        }
        dose = null;
      }
    } catch (e) {
      plcLog.warn(`manual dose logging: ${(e as Error).message}`);
    } finally {
      doseBusy = false;
    }
  }
  // Off: the PLC logger records Manual / Joystick doses itself (innodose_casting_details_v2 + manual_joystick_dosing_true
  // + total_manual_dosing_time), so the app does not log them again. Set MANUAL_DOSE_LOG=1 to turn the app's logging on.
  if (process.env.MANUAL_DOSE_LOG === '1') setInterval(() => void pollManualDose(), 1000).unref();

  setTimeout(() => void resetExpiredOverrides(), 10_000).unref();
  setInterval(() => void resetExpiredOverrides(), 60_000).unref();

  // PLC Logs (Control Panel + Administration → PLC Details): who changed mode / component / pouring time /
  // flow rate, when, the previous values, and whether the PLC write worked. ?machineId=m1 narrows to one machine.
  r.get('/plc-logs', auth, async (req, res) => {
    const u = (req as typeof req & { user: User }).user;
    const perms = (await store.getRole(u.roleId))?.permissions;
    if (!perms?.nav?.['control-panel']?.view && !perms?.nav?.administration?.view) {
      return res.status(403).json({ message: 'Your role does not have view access to the PLC logs.' });
    }
    const p = getPool();
    if (!p) return res.status(503).json({ message: 'Log store unavailable' });
    const limit = Math.min(Math.max(Number(req.query.limit) || 300, 1), 2000);
    const machine = req.query.machineId ? machineNum(String(req.query.machineId)) : null;
    const [rows] = await p.query<RowDataPacket[]>(
      `SELECT l.*, UNIX_TIMESTAMP(l.created_at) AS ts, m.name AS machine_name
         FROM plc_change_log l LEFT JOIN machines m ON m.id = l.machine_id
        ${machine ? 'WHERE l.machine_id = ?' : ''}
        ORDER BY l.created_at DESC, l.id DESC LIMIT ?`,
      machine ? [machine, limit] : [limit],
    );
    res.json(rows.map((r) => {
      const at = new Date(Number(r.ts) * 1000);
      return {
        id: Number(r.id),
        at: at.toISOString(),
        atText: plantDateTime(at),
        machineId: `m${r.machine_id}`,
        machineName: r.machine_name ?? `Machine ${r.machine_id}`,
        user: r.full_name || r.username,
        username: r.username,
        mode: r.mode, prevMode: r.prev_mode,
        componentName: r.component_name, prevComponentName: r.prev_component_name,
        pouringTimeSec: num(r.pouring_time), prevPouringTimeSec: num(r.prev_pouring_time),
        flowRateGmsPerSec: num(r.flow_rate), prevFlowRateGmsPerSec: num(r.prev_flow_rate),
        plcStatus: r.plc_status, plcMessage: r.plc_message,
      };
    }));
  });

  r.post('/machines/:id/manual-operations/:key', auth, requirePerm(store, 'control-panel', 'edit', 'manual'), async (req, res) => {
    // Manual operations only while the machine is in Manual mode (server-side, not just the UI).
    const pool = getPool();
    if (!pool) return res.status(503).json({ message: 'State store unavailable' });
    const mid = Number(String(req.params.id).replace(/^m/, '')) || 1;
    const [ms] = await pool.query<RowDataPacket[]>('SELECT mode FROM machine_state WHERE machine_id = ? LIMIT 1', [mid]);
    if (ms[0]?.mode !== 'manual') return res.status(409).json({ message: 'Machine is not in Manual mode. Apply Manual mode first.' });
    const cfg = await load();
    if (!cfg) return res.status(503).json({ message: 'PLC config store unavailable' });
    const t = cfg.tags.find((x) => x.key === req.params.key);
    if (!t) return res.status(404).json({ message: 'Unknown operation' });
    const start = req.body?.action === 'start';
    const type = asType(t.dataType);
    let out: WriteResult;
    if (isHold(t)) {
      // Hold-to-run: pressed -> Start value, released -> Stop value (no pulse / interval).
      // Without a separate Stop tag, the Start tag is set back to 0.
      if (!t.openTag) return res.status(409).json({ message: `No PLC tag configured for ${t.label} — set it in Administration → PLC Details.` });
      const w: Write = start ? [t.openTag, t.openValue, type] : t.closeTag ? [t.closeTag, t.closeValue, type] : [t.openTag, 0, type];
      out = await plcWrite(cfg.ip, [w]);
    } else {
      // Chambers: pulse — write the value, wait the write interval (default 2 s), write 0.
      const tag = start ? t.openTag : t.closeTag;
      if (!tag) return res.status(409).json({ message: `No PLC tag configured for ${t.label} (${start ? 'open/start' : 'close/stop'}) — set it in Administration → PLC Details.` });
      out = await plcSteps(cfg.ip, pulse(tag, start ? t.openValue : t.closeValue, type, intervalSec(start ? t.openIntervalSec : t.closeIntervalSec)));
    }
    if (!out.ok) return res.status(502).json({ message: out.error ?? 'PLC write failed' });
    // Remember what is running (Opened / Started + since when) and answer with the full Control Panel state —
    // the screen replaces its data with this response (a bare { ok } used to crash the page).
    const running = activeOps.get(mid) ?? new Map<string, string>();
    if (start) running.set(t.key, new Date().toISOString()); else running.delete(t.key);
    activeOps.set(mid, running);
    void refreshFeedback(); // the card's feedback updates on the next poll
    res.json(await controlPanelState(String(req.params.id)));
  });

  // Confirm Inoculant (Control Panel, under Reset): write the confirm value to its write tag, then read its read
  // tag back. Logged in the PLC Logs.
  r.post('/machines/:id/confirm-inoculant', auth, requirePerm(store, 'control-panel', 'edit'), async (req, res) => {
    const p = getPool();
    if (!p) return res.status(503).json({ message: 'State store unavailable' });
    const cfg = await load();
    const ci = cfg?.setpoints.confirmInoculant;
    if (!cfg || !ci?.tag) return res.status(409).json({ message: 'The Confirm Inoculant tag is not set. Set it in Administration → PLC Details.' });
    const mid = machineNum(String(req.params.id));
    const st = await controlPanelState(String(req.params.id));
    const user = (req as typeof req & { user: User }).user;
    const pt = num(st?.params.pouringTimeSec);
    const fr = num(st?.params.flowRateGmsPerSec);
    const weight = pt != null && fr != null ? Math.round(pt * fr * 100) / 100 : null;
    const logIt = (status: LogRow['status'], message: string) => insertLog(p, {
      machineId: mid, username: user.username, fullName: user.fullName || null, mode: st?.appliedMode ?? 'auto', prevMode: st?.appliedMode ?? null,
      componentId: null, componentName: st?.params.componentName || null, prevComponentName: st?.params.componentName || null,
      pouringTime: pt, prevPouringTime: pt, flowRate: fr, prevFlowRate: fr, status, message,
    });

    const out = await plcWrite(cfg.ip, [[ci.tag, ci.value, ci.dataType]]);
    if (!out.ok) {
      const msg = `Confirm Inoculant failed: ${out.error ?? JSON.stringify(out.results)}`;
      await logIt('failed', msg);
      return res.status(502).json({ message: msg });
    }
    let readText = '';
    let readValue: number | null = null;
    if (ci.readTag) {
      const rd = await plcRead(cfg.ip, [[ci.readTag, ci.dataType]]);
      const r0 = rd.results[0];
      if (rd.ok && r0?.ok) { readValue = r0.value; readText = `; read ${ci.readTag} = ${r0.value}`; }
      else readText = `; read ${ci.readTag} failed (${r0?.error ?? rd.error ?? 'no answer'})`;
    }
    const message = `Inoculant weight confirmed${weight != null ? ` (${weight} gms)` : ''}: wrote ${ci.value} to ${ci.tag}${readText} (${cfg.ip})`;
    await logIt('ok', message);
    res.json({ ok: true, weightGms: weight, readValue, message });
  });

  return r;
}
