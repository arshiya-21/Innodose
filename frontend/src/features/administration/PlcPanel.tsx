import { useEffect, useState } from 'react';
import { Button, TextField } from '@/components/ui';
import { useAuth } from '@/context/AuthContext';
import {
  administrationApi, type PlcConfig, type PlcDataType, type PlcModeKey, type PlcModeTag, type PlcSetpoints, type PlcTag,
} from '@/api/administration';
import { ApiError } from '@/api';
import { PlcLogsDialog } from '@/features/control-panel/PlcLogsDialog';

/**
 * PLC details (Allen-Bradley SLC). Every item has a WRITE tag (Write button sends a value now) and a READ tag
 * (Read button shows the PLC's current value):
 *   - Operating Mode tags: on Control Panel Apply the chosen mode's tag gets its On value, the other modes their Off value
 *   - Auto Mode tags: on Apply in Auto Mode the pouring time and flow rate are written
 *   - Manual Mode tags: written when the operator presses Open / Close (Start / Stop)
 */
const MODE: PlcModeTag = { tag: '', readTag: '', dataType: 'boolean', onValue: 1, offValue: 0, intervalSec: 2 };
const DEFAULT_SETPOINTS: PlcSetpoints = {
  pouringTime: { tag: '', readTag: '', dataType: 'integer', intervalSec: 2, min: 0, max: 100 },
  flowRate: { tag: '', readTag: '', dataType: 'float', intervalSec: 2, min: 0, max: 100 },
  modes: { auto: { ...MODE }, manual: { ...MODE }, joystick: { ...MODE } },
  confirmInoculant: { tag: '', readTag: '', dataType: 'boolean', value: 1 },
  doseLog: { triggerTag: 'B3:75/15', weightTag: '', weightType: 'float', flowTag: '', flowType: 'float', dayDoseTag: 'N7:20' },
};
/** Time (sec) box: kept while typing; blank is saved as "not set" and the server uses 2 s. */
const secs = (v: string) => (v === '' || !Number.isFinite(Number(v)) ? NaN : Math.min(30, Math.max(0, Number(v))));
const showSecs = (n: number | undefined) => (n == null || Number.isNaN(n) ? '' : n);
/** Vibrator / Purging: one Start button, runs only while held */
const isHold = (t: PlcTag) => /vibrat|purg/i.test(t.key) || /vibrat|purg/i.test(t.label);
const EMPTY: PlcConfig = { ip: '192.168.0.12', tags: [], setpoints: DEFAULT_SETPOINTS };
const SETPOINTS: { key: 'pouringTime' | 'flowRate'; label: string; placeholder: string }[] = [
  { key: 'pouringTime', label: 'Pouring Time (sec)', placeholder: 'e.g. N7:10' },
  { key: 'flowRate', label: 'Flow Rate (gms/sec)', placeholder: 'e.g. F8:10' },
];
const MODES: { key: PlcModeKey; label: string }[] = [
  { key: 'auto', label: 'Auto Mode' },
  { key: 'manual', label: 'Manual Mode' },
  { key: 'joystick', label: 'Joystick Mode' },
];
const withDefaults = (c: PlcConfig): PlcConfig => {
  const sp = (c.setpoints ?? {}) as Partial<PlcSetpoints>;
  return {
    ...c,
    tags: (c.tags ?? []).map((t) => ({ ...t, readTag: t.readTag ?? '', openIntervalSec: t.openIntervalSec ?? 2, closeIntervalSec: t.closeIntervalSec ?? 2 })),
    setpoints: {
      pouringTime: { ...DEFAULT_SETPOINTS.pouringTime, ...(sp.pouringTime ?? {}) },
      flowRate: { ...DEFAULT_SETPOINTS.flowRate, ...(sp.flowRate ?? {}) },
      modes: {
        auto: { ...MODE, ...(sp.modes?.auto ?? {}) },
        manual: { ...MODE, ...(sp.modes?.manual ?? {}) },
        joystick: { ...MODE, ...(sp.modes?.joystick ?? {}) },
      },
      confirmInoculant: { ...DEFAULT_SETPOINTS.confirmInoculant, ...(sp.confirmInoculant ?? {}) },
      doseLog: { ...DEFAULT_SETPOINTS.doseLog, ...(sp.doseLog ?? {}) },
    },
  };
};

const selectCls = 'h-9 rounded-lg border border-gray-300 px-2 type-body-2 focus:border-gray-800 focus:outline-none disabled:bg-gray-100';

export function PlcPanel() {
  const { canNav } = useAuth();
  const allowed = canNav('administration', 'edit');
  const canRead = canNav('administration', 'view');
  const [form, setForm] = useState<PlcConfig>(EMPTY);
  const [original, setOriginal] = useState<PlcConfig>(EMPTY);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [working, setWorking] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [logsOpen, setLogsOpen] = useState(false);
  const [testValues, setTestValues] = useState<Record<'pouringTime' | 'flowRate', number>>({ pouringTime: 10, flowRate: 2.5 });
  /** last value read per Read button */
  const [readValues, setReadValues] = useState<Record<string, string>>({});

  useEffect(() => {
    administrationApi.getPlcConfig()
      .then((raw) => { const c = withDefaults(raw); setForm(c); setOriginal(c); })
      .catch((e) => setError(e instanceof ApiError ? e.message : 'Failed to load PLC details.'))
      .finally(() => setLoading(false));
  }, []);

  const dirty = JSON.stringify(form) !== JSON.stringify(original);
  const setTag = (key: string, patch: Partial<PlcTag>) =>
    setForm((f) => ({ ...f, tags: f.tags.map((t) => (t.key === key ? { ...t, ...patch } : t)) }));
  const setSetpoint = (key: 'pouringTime' | 'flowRate', patch: Partial<PlcSetpoints['pouringTime']>) =>
    setForm((f) => ({ ...f, setpoints: { ...f.setpoints, [key]: { ...f.setpoints[key], ...patch } } }));
  const setMode = (key: PlcModeKey, patch: Partial<PlcModeTag>) =>
    setForm((f) => ({ ...f, setpoints: { ...f.setpoints, modes: { ...f.setpoints.modes, [key]: { ...f.setpoints.modes[key], ...patch } } } }));

  async function save() {
    setBusy(true); setError(null); setStatus(null);
    try {
      const saved = withDefaults(await administrationApi.savePlcConfig(form));
      setForm(saved); setOriginal(saved);
      setStatus('PLC details saved.');
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'Could not save PLC details.');
    } finally { setBusy(false); }
  }

  async function write(id: string, tag: string, value: number, dataType: PlcDataType) {
    setWorking(id); setError(null); setStatus(null);
    try {
      const r = await administrationApi.testPlcWrite({ ip: form.ip, tag, value, dataType });
      setStatus(r.message);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'PLC write failed.');
    } finally { setWorking(null); }
  }

  async function read(id: string, tag: string, dataType: PlcDataType) {
    setWorking(id); setError(null); setStatus(null);
    try {
      const r = await administrationApi.readPlcTag({ ip: form.ip, tag, dataType });
      setReadValues((v) => ({ ...v, [id]: String(r.value ?? '—') }));
      setStatus(r.message);
    } catch (e) {
      setReadValues((v) => ({ ...v, [id]: 'error' }));
      setError(e instanceof ApiError ? e.message : 'PLC read failed.');
    } finally { setWorking(null); }
  }

  if (loading) return <div className="p-6 text-gray-500">Loading PLC details…</div>;

  /** Read row: read tag + Read button + last value read. */
  const readRow = (id: string, label: string, tag: string, onTag: (v: string) => void, dataType: PlcDataType) => (
    <div>
      <span className="mb-1 block type-body-2 text-gray-600">Read tag</span>
      <div className="grid grid-cols-[minmax(0,1fr)_64px_auto] items-end gap-2">
        <TextField aria-label={`${label} read tag`} placeholder="e.g. N7:30" value={tag} onChange={(e) => onTag(e.target.value)} disabled={!allowed} />
        <span
          aria-label={`${label} value read`}
          title="Value read from the PLC"
          className="flex h-10 items-center justify-center rounded-lg border border-dashed border-gray-300 bg-gray-50 px-1 type-body-2 tabular-nums text-gray-800"
        >
          {readValues[id] ?? '—'}
        </span>
        <Button variant="secondary" loading={working === id} disabled={!canRead || !tag || !form.ip || !!working} onClick={() => read(id, tag, dataType)}>Read</Button>
      </div>
    </div>
  );

  const typeSelect = (value: PlcDataType, onChange: (v: PlcDataType) => void, options: PlcDataType[] = ['boolean', 'integer', 'float']) => (
    <label className="flex items-center gap-2 type-label-1 text-gray-800">
      Data type
      <select value={value} onChange={(e) => onChange(e.target.value as PlcDataType)} disabled={!allowed} className={selectCls}>
        {options.map((o) => <option key={o} value={o}>{o === 'boolean' ? 'Boolean' : o === 'integer' ? 'Integer' : 'Float'}</option>)}
      </select>
    </label>
  );

  /** Manual operation write row (Open / Close). */
  const opRow = (t: PlcTag, kind: 'open' | 'close', label: string) => {
    const tagK = kind === 'open' ? 'openTag' : 'closeTag';
    const valK = kind === 'open' ? 'openValue' : 'closeValue';
    const secK = kind === 'open' ? 'openIntervalSec' : 'closeIntervalSec';
    const id = `${t.key}-${kind}`;
    const timed = !isHold(t); // chambers pulse for their Time; Purging / Vibrator are hold-to-run (no Time)
    return (
      <div>
        <span className="mb-1 block type-body-2 text-gray-600">Write tag — {label}{timed ? ' / value / Time (sec)' : ' / value'}</span>
        <div className={timed ? 'grid grid-cols-[minmax(0,1fr)_48px_56px_auto] items-end gap-2' : 'grid grid-cols-[minmax(0,1fr)_64px_auto] items-end gap-2'}>
          <TextField aria-label={`${t.label} ${label} tag`} placeholder="e.g. B3:0/1" value={t[tagK]} onChange={(e) => setTag(t.key, { [tagK]: e.target.value })} disabled={!allowed} />
          <TextField aria-label={`${t.label} ${label} value`} type="number" title="Value" value={t[valK]} onChange={(e) => setTag(t.key, { [valK]: Number(e.target.value) })} disabled={!allowed} />
          {timed && (
            <TextField aria-label={`${t.label} ${label} time in seconds`} type="number" min={0} max={30} step={0.5} title="Time (sec) — default 2" value={showSecs(t[secK])} onChange={(e) => setTag(t.key, { [secK]: secs(e.target.value) })} disabled={!allowed} />
          )}
          <Button variant="secondary" loading={working === id} disabled={!allowed || !t[tagK] || !form.ip || !!working} onClick={() => write(id, t[tagK], t[valK], t.dataType ?? 'boolean')}>Write</Button>
        </div>
      </div>
    );
  };

  return (
    <div className="w-full space-y-6">
      <div className="flex items-start justify-between gap-4">
        <div>
          <h2 className="type-headline-1 text-gray-800">PLC Details</h2>
          <p className="mt-3 type-body-2 text-gray-600">
            Allen-Bradley SLC PLC. Each item has a <b>write tag</b> (the <b>Write</b> button sends the value now) and a <b>read tag</b> (the <b>Read</b> button shows the PLC's current value).
          </p>
        </div>
        <Button variant="secondary" onClick={() => setLogsOpen(true)}>PLC Logs</Button>
      </div>

      <TextField label="PLC IP Address" value={form.ip} onChange={(e) => setForm({ ...form, ip: e.target.value })} disabled={!allowed} />

      {/* Operating mode: chosen mode -> On value, other modes -> Off value, on every Apply */}
      <div>
        <h3 className="type-title-1 text-gray-800">Operating Mode Tags</h3>
        <p className="mt-1 type-body-2 text-gray-600">
          When the operator presses Apply in the Control Panel, the other modes' tags get 0 and the chosen mode's tag gets its <b>On</b> value, then after its <b>Time</b> (sec, default 2) 0 again (a pulse). Modes without a write tag are skipped.
        </p>
        <div className="mt-3 grid grid-cols-1 gap-4 md:grid-cols-3">
          {MODES.map((m) => {
            const mt = form.setpoints.modes[m.key];
            const id = `mode-${m.key}`;
            return (
              <fieldset key={m.key} className="min-w-0 space-y-3 rounded-sm border border-gray-200 p-3">
                <legend className="px-1 type-title-3 text-gray-800">{m.label}</legend>
                {typeSelect(mt.dataType, (v) => setMode(m.key, { dataType: v }))}
                <div>
                  <span className="mb-1 block type-body-2 text-gray-600">Write tag / On value / Time (sec)</span>
                  <div className="grid grid-cols-[minmax(0,1fr)_52px_60px_auto] items-end gap-2">
                    <TextField aria-label={`${m.label} write tag`} placeholder="e.g. B3:0/0" value={mt.tag} onChange={(e) => setMode(m.key, { tag: e.target.value })} disabled={!allowed} />
                    <TextField aria-label={`${m.label} on value`} type="number" title="On value" value={mt.onValue} onChange={(e) => setMode(m.key, { onValue: Number(e.target.value) })} disabled={!allowed} />
                    <TextField aria-label={`${m.label} time in seconds`} type="number" min={0} max={30} step={0.5} title="Time (sec) — default 2" value={showSecs(mt.intervalSec)} onChange={(e) => setMode(m.key, { intervalSec: secs(e.target.value) })} disabled={!allowed} />
                    <Button variant="secondary" loading={working === `${id}-w`} disabled={!allowed || !mt.tag || !form.ip || !!working} onClick={() => write(`${id}-w`, mt.tag, mt.onValue, mt.dataType)} title="Writes the On value">Write</Button>
                  </div>
                </div>
                {readRow(`${id}-r`, m.label, mt.readTag, (v) => setMode(m.key, { readTag: v }), mt.dataType)}
              </fieldset>
            );
          })}
        </div>
      </div>

      {/* Auto Mode: pouring time + flow rate written on Control Panel Apply */}
      <div>
        <h3 className="type-title-1 text-gray-800">Auto Mode Tags</h3>
        <p className="mt-1 type-body-2 text-gray-600">
          Every time the operator presses Apply (any mode, also when only the component changed), the pouring time and then (after its <b>Time</b>, default 2 s) the flow rate are written to these tags. Required in Auto Mode. If the write fails, the settings are not applied.
        </p>
        <div className="mt-3 grid grid-cols-1 gap-4 md:grid-cols-2">
          {SETPOINTS.map((s) => {
            const sp = form.setpoints[s.key];
            const id = `setpoint-${s.key}`;
            return (
              <fieldset key={s.key} className="min-w-0 space-y-3 rounded-sm border border-gray-200 p-3">
                <legend className="px-1 type-title-3 text-gray-800">{s.label}</legend>
                {typeSelect(sp.dataType, (v) => setSetpoint(s.key, { dataType: v }), ['integer', 'float'])}
                <div>
                  <span className="mb-1 block type-body-2 text-gray-600">Write tag / test value / Time (sec)</span>
                  <div className="grid grid-cols-[minmax(0,1fr)_72px_60px_auto] items-end gap-2">
                    <TextField aria-label={`${s.label} write tag`} placeholder={s.placeholder} value={sp.tag} onChange={(e) => setSetpoint(s.key, { tag: e.target.value })} disabled={!allowed} />
                    <TextField aria-label={`${s.label} test value`} type="number" title="Test value" value={testValues[s.key]} onChange={(e) => setTestValues((v) => ({ ...v, [s.key]: Number(e.target.value) }))} disabled={!allowed} />
                    <TextField aria-label={`${s.label} time in seconds`} type="number" min={0} max={30} step={0.5} title="Time (sec) — default 2" value={showSecs(sp.intervalSec)} onChange={(e) => setSetpoint(s.key, { intervalSec: secs(e.target.value) })} disabled={!allowed} />
                    <Button variant="secondary" loading={working === `${id}-w`} disabled={!allowed || !sp.tag || !form.ip || !!working} onClick={() => write(`${id}-w`, sp.tag, testValues[s.key], sp.dataType)}>Write</Button>
                  </div>
                </div>
                {readRow(`${id}-r`, s.label, sp.readTag, (v) => setSetpoint(s.key, { readTag: v }), sp.dataType)}
                <div>
                  <span className="mb-1 block type-body-2 text-gray-600">Allowed in the Control Panel (min – max)</span>
                  <div className="grid grid-cols-[96px_auto_96px] items-center gap-2">
                    <TextField aria-label={`${s.label} minimum`} type="number" min={0} step="any" value={sp.min ?? 0}
                      onChange={(e) => setSetpoint(s.key, { min: e.target.value === '' ? 0 : Math.max(0, Number(e.target.value)) })} disabled={!allowed} />
                    <span aria-hidden className="text-gray-500">–</span>
                    <TextField aria-label={`${s.label} maximum`} type="number" min={0} step="any" value={sp.max ?? 100}
                      onChange={(e) => setSetpoint(s.key, { max: e.target.value === '' ? 100 : Math.max(0, Number(e.target.value)) })} disabled={!allowed} />
                  </div>
                  {(sp.max ?? 100) < (sp.min ?? 0) && <p className="mt-1 type-body-2 text-brand-red">Maximum must be at least the minimum.</p>}
                </div>
              </fieldset>
            );
          })}
        </div>
      </div>

      {/* Confirm Inoculant button (Control Panel, next to Reset) */}
      <div>
        <h3 className="type-title-1 text-gray-800">Confirm Inoculant Tags</h3>
        <p className="mt-1 type-body-2 text-gray-600">
          When the operator presses <b>Confirm Inoculant</b> in the Control Panel, the value is written to the write tag, the read tag is read back, and the operator sees "Inoculant weight is confirmed".
        </p>
        <fieldset className="mt-3 min-w-0 max-w-[560px] space-y-3 rounded-sm border border-gray-200 p-3">
          <legend className="px-1 type-title-3 text-gray-800">Confirm Inoculant</legend>
          {(() => {
            const ci = form.setpoints.confirmInoculant;
            const setCi = (patch: Partial<typeof ci>) => setForm((f) => ({ ...f, setpoints: { ...f.setpoints, confirmInoculant: { ...f.setpoints.confirmInoculant, ...patch } } }));
            return (
              <>
                {typeSelect(ci.dataType, (v) => setCi({ dataType: v }))}
                <div>
                  <span className="mb-1 block type-body-2 text-gray-600">Write tag / value</span>
                  <div className="grid grid-cols-[minmax(0,1fr)_64px_auto] items-end gap-2">
                    <TextField aria-label="Confirm Inoculant write tag" placeholder="e.g. B3:1/0" value={ci.tag} onChange={(e) => setCi({ tag: e.target.value })} disabled={!allowed} />
                    <TextField aria-label="Confirm Inoculant value" type="number" title="Value" value={ci.value} onChange={(e) => setCi({ value: Number(e.target.value) })} disabled={!allowed} />
                    <Button variant="secondary" loading={working === 'confirm-w'} disabled={!allowed || !ci.tag || !form.ip || !!working} onClick={() => write('confirm-w', ci.tag, ci.value, ci.dataType)}>Write</Button>
                  </div>
                </div>
                {readRow('confirm-r', 'Confirm Inoculant', ci.readTag, (v) => setCi({ readTag: v }), ci.dataType)}
              </>
            );
          })()}
        </fieldset>
      </div>

      {/* Manual operations: Open/Close (Start/Stop) write tags + a status read tag */}
      <div>
        <h3 className="type-title-1 text-gray-800">Manual Mode Tags</h3>
        <p className="mt-1 type-body-2 text-gray-600">
          Chambers: Open / Close write the value, then 0 after its <b>Time</b> (sec, default 2) — a pulse. Purging and Vibrator have one <b>Start</b> button (no Time): clicking it writes the Start value, and the Stop value is written when the cursor moves off the button.
        </p>
        <div className="mt-3 grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-4">
          {form.tags.map((t) => (
            <fieldset key={t.key} className="min-w-0 space-y-3 rounded-sm border border-gray-200 p-3">
              <legend className="px-1 type-title-3 text-gray-800">{t.label}</legend>
              {typeSelect(t.dataType ?? 'boolean', (v) => setTag(t.key, { dataType: v }))}
              {opRow(t, 'open', /chamber/i.test(t.key) ? 'Open' : isHold(t) ? 'Start (click)' : 'Start')}
              {opRow(t, 'close', /chamber/i.test(t.key) ? 'Close' : isHold(t) ? 'Stop (cursor off)' : 'Stop')}
              {readRow(`${t.key}-r`, t.label, t.readTag ?? '', (v) => setTag(t.key, { readTag: v }), t.dataType ?? 'boolean')}
            </fieldset>
          ))}
        </div>
      </div>

      <div className="flex items-center gap-2">
        <Button variant="primary" disabled={!allowed || !dirty || busy} loading={busy} onClick={save}>Save PLC Details</Button>
        <Button variant="secondary" disabled={!allowed || !dirty || busy} onClick={() => { setForm(original); setStatus(null); setError(null); }}>Reset</Button>
      </div>
      {error && <p role="alert" className="type-body-2 text-brand-red">{error}</p>}
      {status && <p role="status" className="type-body-2 text-dose-optimal">{status}</p>}
      <PlcLogsDialog open={logsOpen} onClose={() => setLogsOpen(false)} />
    </div>
  );
}
