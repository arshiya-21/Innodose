import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { ApiError, configurationsApi, controlPanelApi } from '@/api';
import type { ControlPanelState, MachineMode, MachineParams, ManualOperation } from '@/api/types';
import { Button, ConfirmDialog, EditableNumber, ErrorBanner, Icon, LevelPill, LoadingBlock, Modal, Select, Tooltip, useToast, type IconName } from '@/components/ui';
import { useAuth } from '@/context/AuthContext';
import { useMachine } from '@/context/MachineContext';
import { useApi } from '@/hooks/useApi';
import { useNow } from '@/hooks/useNow';
import { cn } from '@/lib/cn';
import { round2 } from '@/lib/format';
import machineImg from '@/assets/images/inodose-machine.png';
import { PlcLogsDialog } from './PlcLogsDialog';

const MODES: { id: MachineMode; label: string; icon: IconName; iconActive: IconName }[] = [
  { id: 'auto', label: 'Auto Mode', icon: 'mode-auto', iconActive: 'mode-auto-filled' },
  { id: 'joystick', label: 'Joystick Mode', icon: 'mode-joystick', iconActive: 'mode-joystick-filled' },
  { id: 'manual', label: 'Manual Mode', icon: 'mode-manual', iconActive: 'mode-manual-filled' },
];
const MODE_LABEL: Record<MachineMode, string> = { auto: 'Auto Mode', joystick: 'Joystick Mode', manual: 'Manual Mode' };

/**
 * Control Panel.
 * API: GET /machines/:id/control-panel, POST /machines/:id/settings, POST /machines/:id/manual-operations/:key
 */
export function ControlPanelPage() {
  // Shared machine selection: always a machine that exists (falls back to the first one).
  const { machines, machineId, setMachineId } = useMachine();
  const { canNav } = useAuth();
  const { toast } = useToast();
  const canOperate = canNav('control-panel', 'edit');

  const machine = machines.find((m) => m.id === machineId);
  // refreshes by itself every 2 s (mode from the HMI, feedback, counts); the server reads the PLC every 2 s too
  const state = useApi(() => controlPanelApi.state(machineId), [machineId], { pollMs: 2000 });
  const componentsQ = useApi(() => configurationsApi.components(), []);

  // Local selections (sent with Apply)
  const [mode, setMode] = useState<MachineMode>('auto');
  const [params, setParams] = useState<MachineParams | null>(null);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [logsOpen, setLogsOpen] = useState(false);
  const [confirming, setConfirming] = useState(false);
  /** "Inoculant weight is confirmed" popup text */
  const [confirmedMsg, setConfirmedMsg] = useState<string | null>(null);

  const applied = state.data;
  useEffect(() => {
    if (!applied) return;
    setMode(applied.appliedMode);
    setParams(applied.params);
    // re-sync only when the machine or its applied settings change
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [machineId, applied?.appliedMode, applied?.params.componentName, applied?.params.pouringTimeSec, applied?.params.flowRateGmsPerSec]);

  // Machine reports no time/flow yet (e.g. disconnected): show the selected component's configured values.
  useEffect(() => {
    if (!params || !componentsQ.data || params.pouringTimeSec || params.flowRateGmsPerSec) return;
    const c = componentsQ.data.find((x) => x.componentName === params.componentName);
    if (c) setParams({ ...params, pouringTimeSec: c.pouringTimeSec, flowRateGmsPerSec: c.inoculantFlowRate });
  }, [params, componentsQ.data]);

  const paramsDirty = !!(applied && params && JSON.stringify(params) !== JSON.stringify(applied.params));
  const dirty = !!applied && (mode !== applied.appliedMode || paramsDirty);
  const isManual = applied?.appliedMode === 'manual';
  const now = useNow(!!applied?.manualOps.some((o) => o.active));

  const ops = useMemo(
    () => (applied?.manualOps ?? []).map((o) => ({ ...o, elapsedSeconds: o.active && o.startedAt ? Math.max(0, Math.floor((now - Date.parse(o.startedAt)) / 1000)) : null })),
    [applied?.manualOps, now],
  );
  const dosed = isManual && params ? ops.filter((o) => o.kind === 'chamber' && o.active).reduce((a, o) => a + (o.elapsedSeconds ?? 0), 0) * params.flowRateGmsPerSec : 0;

  // PLC settings are "filled" once a component is chosen with a pouring time and flow rate, and they have been applied.
  const plcFilled = !!params && !!params.componentName && params.pouringTimeSec > 0 && params.flowRateGmsPerSec > 0;
  const plcSaved = !!applied && !!applied.params.componentName && applied.params.pouringTimeSec > 0 && applied.params.flowRateGmsPerSec > 0 && !paramsDirty;

  /** Use a server answer only if it is a full Control Panel state; otherwise just reload it (never crash). */
  function setState(next: ControlPanelState | null | undefined) {
    if (next && next.params && Array.isArray(next.manualOps)) state.setData(next);
    else state.reload();
  }

  /** Apply button: applies straight away (no popup). Nothing is opened automatically — chambers only on Open. */
  function onApplyClick() {
    if (!plcFilled) {
      toast('Fill the PLC settings first: choose a component (pouring time and flow rate) before applying.');
      return;
    }
    void doApply();
  }

  /** Refresh button: read the mode + feedback from the PLC now (e.g. after the mode was changed on the HMI). */
  const [refreshing, setRefreshing] = useState(false);
  async function refreshFromPlc() {
    setRefreshing(true);
    try {
      setState(await controlPanelApi.refresh(machineId));
    } catch (e) {
      toast(e instanceof ApiError ? e.message : 'Could not read the PLC.');
    } finally {
      setRefreshing(false);
    }
  }

  async function doApply() {
    if (!params) return;
    setBusy(true);
    try {
      setState(await controlPanelApi.apply(machineId, { mode, params }));
      toast(`Settings applied to ${machine?.machineName ?? 'machine'}.`);
      setConfirmOpen(false);
    } catch (e) {
      toast(e instanceof ApiError ? e.message : 'Could not apply settings.');
    } finally {
      setBusy(false);
    }
  }

  // One PLC pulse per chamber at a time: a second tap while the first is still running is ignored.
  const opsInFlight = useRef(new Set<string>());
  async function toggleOp(op: ManualOperation, start: boolean) {
    if (opsInFlight.current.has(op.key)) return;
    opsInFlight.current.add(op.key);
    try {
      setState(await controlPanelApi.manualOperation(machineId, op.key, start ? 'start' : 'stop'));
    } catch (e) {
      toast(e instanceof ApiError ? e.message : 'Operation failed.');
    } finally {
      opsInFlight.current.delete(op.key);
    }
  }

  /** Confirm Inoculant: write the confirm tag; on success show the popup. */
  async function confirmInoculant() {
    setConfirming(true);
    try {
      const r = await controlPanelApi.confirmInoculant(machineId);
      setConfirmedMsg(r.weightGms != null ? `Inoculant weight is confirmed (${round2(r.weightGms)} gms).` : 'Inoculant weight is confirmed.');
    } catch (e) {
      toast(e instanceof ApiError ? e.message : 'Could not confirm the inoculant weight.');
    } finally {
      setConfirming(false);
    }
  }

  if (state.error && !applied) return <div className="p-7"><ErrorBanner message={state.error.message} onRetry={state.reload} /></div>;
  if (!applied || !params) return <LoadingBlock className="h-[60vh]" />;

  return (
    <div className="flex flex-col gap-4 px-[28px] py-[16px]">
      {/* Machine / line selector, connection, Apply */}
      <div className="flex items-center gap-4">
        <div className="flex h-[46px] w-[441px] items-center rounded-lg border border-gray-300 px-4">
          <span className="text-[20px] font-bold text-gray-800">{machine?.machineName}</span>
          <span aria-hidden className="mx-3 h-5 w-px bg-gray-300" />
          {machines.length <= 1 ? (
            <span className="flex-1 text-[16px] text-gray-800">{machine?.productionLine}</span>
          ) : (
          <Select
            value={machineId}
            onChange={setMachineId}
            ariaLabel="Select production line"
            variant="bare"
            indicator="triangle"
            indicatorSize={28}
            options={machines.map((m) => ({ value: m.id, label: m.productionLine }))}
            className="flex-1"
            buttonClassName="text-[16px]"
          />
          )}
        </div>
        <span className={cn('inline-flex h-7 items-center gap-2 rounded-circle px-3', applied.connected ? 'bg-[#e8f0fe]' : 'bg-white ring-1 ring-red-700')}>
          <span aria-hidden className={cn('h-2 w-2 rounded-full', applied.connected ? 'anim-live bg-dosing-blue' : 'bg-red-700')} />
          <span className={cn('type-body-1', applied.connected ? 'text-dosing-blue-dark' : 'font-bold text-red-700')}>{applied.connected ? 'Live Connection' : 'Disconnected'}</span>
        </span>
        <div className="ml-auto flex items-center gap-3">
          <button
            type="button"
            onClick={() => setLogsOpen(true)}
            className="flex h-[38px] items-center justify-center rounded-circle border border-gray-400 bg-white px-[18px] type-title-1 text-gray-800 hover:bg-gray-100"
          >
            PLC Logs
          </button>
          <button
            type="button"
            onClick={() => void refreshFromPlc()}
            disabled={refreshing}
            title="Read the mode and feedback from the PLC now"
            className="flex h-[38px] items-center justify-center gap-2 rounded-circle border border-gray-400 bg-white px-[18px] type-title-1 text-gray-800 hover:bg-gray-100 disabled:text-gray-400"
          >
            <Icon name="reset" size={16} className={refreshing ? 'animate-spin' : undefined} /> {refreshing ? 'Reading…' : 'Refresh'}
          </button>
          <button
            type="button"
            onClick={onApplyClick}
            disabled={!dirty || !canOperate || busy}
            title={!canOperate ? 'Supervisor access is needed to operate the machine.' : undefined}
            className={cn(
              'flex h-[38px] items-center justify-center gap-2 rounded-circle pl-[18px] pr-[22px] type-title-1 text-white',
              dirty && canOperate ? 'bg-dosing-blue hover:bg-dosing-blue-dark' : 'bg-[#bcd4f7]',
            )}
          >
            <Icon name="check" size={18} /> {busy ? 'Applying…' : 'Apply'}
          </button>
        </div>
      </div>

      {/* Mode, machine, operation, storage */}
      <section className="rounded-lg bg-gray-100 px-[16px] py-[24px]">
        <div className="grid grid-cols-[216px_300px_186px_400px] gap-[24px]">
          <div className="flex flex-col gap-[24px]">
            {MODES.filter((m) => canNav('control-panel', 'view', m.id)).map((m) => {
              const selected = mode === m.id;
              // Green dot: from the PLC (mode read tags) when any is set; otherwise the last applied mode.
              const plcModes = applied.plcModes ?? {};
              const usePlc = Object.values(plcModes).some(Boolean);
              const fb = plcModes[m.id];
              const running = usePlc ? !!fb && !fb.error && fb.value != null && Number(fb.value) !== 0 : applied.appliedMode === m.id;
              return (
                <button
                  key={m.id}
                  type="button"
                  aria-pressed={selected}
                  disabled={!canNav('control-panel', 'edit', m.id)}
                  onClick={() => setMode(m.id)}
                  className={cn(
                    'flex h-[58px] items-center gap-3 rounded-circle border px-5 py-3.5',
                    'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-dosing-blue',
                    selected ? 'border-transparent bg-gray-800 text-white' : 'border-gray-400 bg-white text-gray-800 hover:bg-white/70',
                  )}
                >
                  <Icon name={selected ? m.iconActive : m.icon} size={20} />
                  <span className="type-title-1">{m.label}</span>
                  {running && <span className="ml-auto h-3 w-3 rounded-full bg-mode-green" aria-label="currently running" title={usePlc && fb ? `PLC ${fb.tag} = ${fb.value}` : 'Last applied mode'} />}
                  {usePlc && fb?.error && <span className="ml-auto h-3 w-3 rounded-full bg-red-700" title={`PLC read failed (${fb.tag}): ${fb.error}`} aria-label="PLC read failed" />}
                </button>
              );
            })}
          </div>
          <img src={machineImg} alt="Inodose machine" className="h-[270px] w-full object-contain" />
          <div>
            <h2 className="type-headline-1 text-gray-600">Operation</h2>
            <div className="mt-4 min-h-[185px] rounded-lg bg-gray-200 p-[14px]">
              <p className="type-body-1 text-gray-800">Machine Status</p>
              {(() => {
                // Idle / Stopped / Disconnected / Error → red, anything else → green.
                const stoppedStates = /idle|stopped|disconnect|offline|error|halt/i;
                const isStopped = stoppedStates.test(applied.operation.machineStatus ?? '');
                return (
                  <p className={cn('mt-2 type-display-2', isStopped ? 'text-brand-red' : 'text-dose-optimal')}>
                    {applied.operation.machineStatus}
                  </p>
                );
              })()}
              <p className="mt-[40px] type-body-1 text-gray-800">Boxes Dosed Today</p>
              <p className="mt-2 type-display-2 text-gray-800">{applied.operation.boxesDosedToday}</p>
            </div>
          </div>
          <div className="ml-[24px]">
            <h2 className="type-headline-1 text-gray-600">Storage Status</h2>
            <div className="mt-4 flex min-h-[185px] flex-col gap-[41px] rounded-lg bg-gray-200 px-[16px] py-[14px]">
              <LevelRow label="Main Hopper Level:" level={applied.storage.mainHopperLevel} />
              <LevelRow label="Storage Hopper Level:" level={applied.storage.storageHopperLevel} />
              <LevelRow label="Intermediate Chamber Level:" level={applied.storage.intermediateChamberLevel} />
            </div>
          </div>
        </div>
      </section>

      {/* Parameters + manual operations */}
      <section className="grid grid-cols-[508px_minmax(0,1fr)] gap-0 px-4 py-4">
        <div className="border-r border-gray-300 pr-8">
          <h2 className="type-headline-1 text-gray-600">Set Machine Parameters</h2>
          <p className="mt-2 type-body-2 text-gray-500">
            {applied.setOnPlc
              ? 'Values set on the HMI / PLC (read from the machine)'
              : applied.overrideUntilText
                ? `Applied values (temporary) — back to component master at ${applied.overrideUntilText}`
                : 'Component master values'}
          </p>
          <div className="mt-7 flex flex-col gap-[24px]">
            <ParamRow icon="param-component" label="Component Name:">
              <Select
                value={params.componentName}
                onChange={(v) => {
                  // The component's configured values drive the machine parameters.
                  const c = componentsQ.data?.find((x) => x.componentName === v);
                  setParams({
                    ...params,
                    componentName: v,
                    ...(c ? { pouringTimeSec: c.pouringTimeSec, flowRateGmsPerSec: c.inoculantFlowRate } : {}),
                  });
                }}
                ariaLabel="Component name"
                variant="filled"
                indicator="triangle"
                disabled={!canOperate}
                options={(componentsQ.data ?? []).map((c) => ({ value: c.componentName, label: c.componentName }))}
                className="w-[264px]"
                buttonClassName="h-[40px] pl-[12px] pr-[8px] text-[16px] font-bold"
              />
            </ParamRow>
            {mode === 'auto' ? (
              <>
                <ParamRow icon="param-pouring-time" label="Pouring Time (sec):">
                  <EditableNumber value={params.pouringTimeSec} onCommit={(v) => setParams({ ...params, pouringTimeSec: v })} label="Pouring time in seconds" min={applied.limits?.pouringTime.min ?? 0} max={applied.limits?.pouringTime.max ?? 100} disabled={!canOperate} />
                </ParamRow>
                <ParamRow icon="param-flow-rate" label="Flow Rate (gms/sec):">
                  <EditableNumber value={params.flowRateGmsPerSec} onCommit={(v) => setParams({ ...params, flowRateGmsPerSec: v })} label="Flow rate in grams per second" min={applied.limits?.flowRate.min ?? 0} max={applied.limits?.flowRate.max ?? 100} disabled={!canOperate} />
                </ParamRow>
              </>
            ) : (
              <>
                <ParamRow icon="param-pouring-time" label="Pouring Time:">
                  <span className="flex w-[264px] items-center justify-center gap-3 type-title-3 font-bold text-gray-800">
                    {params.pouringTimeSec} sec
                    <Tooltip label="Parameters can be edited only in Auto Mode">
                      <Icon name="info" size={16} className="text-gray-600" />
                    </Tooltip>
                  </span>
                </ParamRow>
                <ParamRow icon="param-flow-rate" label="Flow Rate:">
                  <span className="w-[264px] text-center type-title-3 font-bold text-gray-800">{params.flowRateGmsPerSec} gms/sec</span>
                </ParamRow>
              </>
            )}
            <ParamRow icon="param-weight" label="Inoculant Weight:">
              <span className="type-title-3 font-bold text-gray-800">{round2(params.flowRateGmsPerSec * params.pouringTimeSec)} gms</span>
            </ParamRow>
            <div className="flex items-center gap-4">
              <button
                type="button"
                onClick={() => setParams(applied.params)}
                disabled={!paramsDirty}
                className={cn('flex h-10 w-[114px] items-center justify-center gap-2 rounded-circle bg-gray-200 type-title-3', paramsDirty ? 'text-gray-800 hover:bg-gray-300' : 'text-gray-400')}
              >
                <Icon name="reset" size={15} /> Reset
              </button>
              <button
                type="button"
                onClick={() => void confirmInoculant()}
                disabled={!canOperate || confirming || paramsDirty}
                title={paramsDirty ? 'Apply the changed values first, then confirm.' : !canOperate ? 'Supervisor access is needed to operate the machine.' : 'Confirm the inoculant weight to the PLC'}
                className={cn(
                  'flex h-10 items-center justify-center gap-2 rounded-circle px-5 type-title-3 text-white',
                  canOperate && !confirming && !paramsDirty ? 'bg-dosing-blue hover:bg-dosing-blue-dark' : 'bg-[#bcd4f7]',
                )}
              >
                <Icon name="check" size={15} /> {confirming ? 'Confirming…' : 'Confirm Inoculant'}
              </button>
            </div>
          </div>
        </div>

        {isManual ? (
          <div className="pl-8">
            <h2 className="flex items-center gap-3 type-headline-1 text-gray-600">
              Manual Operations
              <Tooltip label="Use the buttons to control each operation">
                <Icon name="info" size={18} className="text-gray-600" />
              </Tooltip>
            </h2>
            {!plcSaved && (
              <p role="alert" className="mt-4 rounded-sm bg-[#fdecea] px-3 py-2 type-body-1 text-red-700">
                PLC settings are not saved. Choose a component (pouring time and flow rate), then press Apply to fill the PLC before opening or closing.
              </p>
            )}
            <div className="mt-7 grid grid-cols-4 gap-6">
              {ops.map((op) => (
                <ManualOpCard key={op.key} op={op} enabled={plcSaved && canOperate} onToggle={(start) => toggleOp(op, start)} />
              ))}
            </div>
            <h2 className="mt-14 type-headline-1 text-gray-600">Dosing Status</h2>
            <p className="mt-4 type-title-3 text-gray-800">
              Inoculant Dosed: {dosed > 0 && <span className="text-dosing-blue-dark">{round2(dosed)} gms</span>}
            </p>
          </div>
        ) : (
          // Auto / Joystick: the Manual Operations panel stays visible but greyed out (no access, no open/close).
          <div className="pl-8">
            <h2 className="flex items-center gap-3 type-headline-1 text-gray-400">
              Manual Operations
              <Tooltip label="Select Manual Mode to enable Manual Operations">
                <Icon name="info" size={18} className="text-gray-600" />
              </Tooltip>
            </h2>
            <div className="mt-7 grid grid-cols-4 gap-6">
              {ops.map((op) => (
                <ManualOpCard key={op.key} op={{ ...op, active: false, elapsedSeconds: null }} enabled={false} onToggle={() => undefined} />
              ))}
            </div>
            <h2 className="mt-14 type-headline-1 text-gray-400">Dosing Status</h2>
            <p className="mt-4 type-title-3 text-gray-400">Inoculant Dosed:</p>
          </div>
        )}
      </section>

      <PlcLogsDialog open={logsOpen} onClose={() => setLogsOpen(false)} machineId={machineId} />

      <Modal
        open={!!confirmedMsg}
        onClose={() => setConfirmedMsg(null)}
        title="Inoculant Confirmed"
        width="sm"
        footer={<Button variant="primary" onClick={() => setConfirmedMsg(null)}>OK</Button>}
      >
        <p className="flex items-center gap-3 type-title-3 text-gray-800">
          <Icon name="check" size={22} className="text-dose-optimal" /> {confirmedMsg}
        </p>
      </Modal>

      <ConfirmDialog
        open={confirmOpen}
        title="Apply settings?"
        confirmLabel="Apply changes"
        tone="primary"
        busy={busy}
        onConfirm={() => void doApply()}
        onCancel={() => setConfirmOpen(false)}
        message={<ApplySummary machineLabel={`${machine?.machineName} (${machine?.productionLine})`} mode={mode} params={params} />}
      />
    </div>
  );
}

function ApplySummary({ machineLabel, mode, params }: { machineLabel: string; mode: MachineMode; params: MachineParams }) {
  const rows: [string, string][] = [
    ['Operating mode', MODE_LABEL[mode]],
    ['Component', params.componentName],
    ['Pouring time', `${params.pouringTimeSec} sec`],
    ['Flow rate', `${params.flowRateGmsPerSec} gms/sec`],
    ['Inoculant weight', `${round2(params.pouringTimeSec * params.flowRateGmsPerSec)} gms`],
  ];
  return (
    <>
      <p className="mb-3">These settings will be sent to {machineLabel}:</p>
      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-2 rounded-sm border border-gray-200 bg-gray-100 px-3.5 py-3">
        {rows.map(([k, v]) => (
          <div key={k} className="contents">
            <dt className="text-gray-600">{k}</dt>
            <dd className="m-0 font-semibold text-gray-800">{v}</dd>
          </div>
        ))}
      </dl>
      <p className="mt-3 text-[13px] text-gray-500">The machine switches to these settings immediately.</p>
    </>
  );
}

function LevelRow({ label, level }: { label: string; level: ControlPanelState['storage']['mainHopperLevel'] }) {
  return (
    <div className="flex items-center justify-between gap-4">
      <span className="whitespace-nowrap text-[14px] font-semibold text-gray-800">{label}</span>
      <LevelPill level={level} />
    </div>
  );
}

function ParamRow({ icon, label, children }: { icon: IconName; label: string; children: ReactNode }) {
  return (
    <div className="flex items-center gap-3">
      <Icon name={icon} size={20} className="text-gray-600" />
      <span className="w-[200px] shrink-0 type-title-3 text-gray-800">{label}</span>
      {children}
    </div>
  );
}

function ManualOpCard({ op, enabled, onToggle }: { op: ManualOperation; enabled: boolean; onToggle: (start: boolean) => void | Promise<void> }) {
  const chamber = op.kind === 'chamber';
  const status = chamber ? (op.active ? 'Opened' : 'Closed') : op.active ? 'Started' : 'Stopped';
  const live = op.active && enabled;
  return (
    <div>
      <div className={cn('rounded-lg px-4 py-4 text-center', live ? 'border border-dosing-blue bg-dosing-blue-tint' : 'bg-gray-200')}>
        <p className={cn('type-title-1', enabled ? 'text-gray-800' : 'text-gray-400')}>{op.label}</p>
        <p className={cn('mt-2 flex items-center justify-center gap-2 type-body-2', enabled ? 'text-gray-600' : 'text-gray-400')}>
          <span aria-hidden className={cn('h-3 w-3 flex-none rounded-full', live ? 'bg-running-green' : 'bg-gray-400')} />
          {status}
        </p>
        {op.feedback && <FeedbackLine fb={op.feedback} chamber={chamber} dim={!enabled} />}
        <div className="mt-[28px] flex justify-center gap-3">
          {op.hold ? (
            <HoldButton label="Start" enabled={enabled} onToggle={onToggle} />
          ) : (
            <>
              <OpButton label={chamber ? 'Open' : 'Start'} enabled={enabled && !op.active} onClick={() => onToggle(true)} />
              <OpButton label={chamber ? 'Close' : 'Stop'} enabled={enabled && op.active} onClick={() => onToggle(false)} />
            </>
          )}
        </div>
      </div>
      {live && op.elapsedSeconds != null && (
        <p className="mt-3 type-body-2 text-gray-600">
          Time Elapsed - <span className="text-dosing-blue-dark">{op.elapsedSeconds} sec</span>
        </p>
      )}
    </div>
  );
}

/**
 * Vibrator / Purging: clicking the button sends Start (true); it keeps running while the cursor stays on the
 * button and sends Stop (false) when the cursor moves off it. Releasing the mouse button does not stop it.
 * On a touch screen it runs while the finger is on the button (lifting the finger = leaving).
 */
function HoldButton({ label, enabled, onToggle }: { label: string; enabled: boolean; onToggle: (start: boolean) => void | Promise<void> }) {
  const [held, setHeld] = useState(false);
  const heldRef = useRef(false);
  /** the Start request; Stop is sent only after it finished, so it can never overtake it */
  const startReq = useRef<Promise<void>>(Promise.resolve());
  const toggleRef = useRef(onToggle);
  toggleRef.current = onToggle;
  const press = () => {
    if (!enabled || heldRef.current) return;
    heldRef.current = true; setHeld(true);
    startReq.current = Promise.resolve(toggleRef.current(true)).catch(() => undefined);
  };
  const release = () => {
    if (!heldRef.current) return;
    heldRef.current = false; setHeld(false);
    void startReq.current.then(() => toggleRef.current(false));
  };
  // leaving the page while held must not leave it running
  useEffect(() => () => release(), []); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <button
      type="button"
      disabled={!enabled && !held}
      onPointerDown={press}
      onPointerLeave={release}
      onPointerCancel={release}
      onBlur={release}
      onContextMenu={(e) => e.preventDefault()}
      title="Runs while the cursor is on the button — move off to stop"
      className={cn(
        'h-9 min-w-[96px] select-none touch-none rounded-sm px-4 type-title-1',
        held ? 'bg-running-green text-white' : enabled ? 'bg-gray-800 text-white hover:bg-black' : 'bg-gray-300 text-gray-500',
      )}
    >
      {held ? 'Running…' : label}
    </button>
  );
}

/** PLC feedback (read tag): "PLC: Open (1)" / "PLC: Running (1)", "PLC: Closed (0)", or the read error. */
function FeedbackLine({ fb, chamber, dim }: { fb: NonNullable<ManualOperation['feedback']>; chamber: boolean; dim: boolean }) {
  const on = fb.value != null && Number(fb.value) !== 0;
  const text = fb.error
    ? 'PLC: read failed'
    : fb.value == null
      ? 'PLC: reading…'
      : `PLC: ${chamber ? (on ? 'Open' : 'Closed') : on ? 'Running' : 'Stopped'} (${round2(Number(fb.value))})`;
  return (
    <p
      title={fb.error ? `${fb.tag}: ${fb.error}` : `Read tag ${fb.tag}`}
      className={cn(
        'mt-1 flex items-center justify-center gap-2 type-body-2 font-semibold',
        fb.error ? 'text-red-700' : dim ? 'text-gray-400' : on ? 'text-dose-optimal' : 'text-gray-600',
      )}
    >
      <span aria-hidden className={cn('h-2 w-2 flex-none rounded-full', fb.error ? 'bg-red-700' : on ? 'bg-running-green' : 'bg-gray-400')} />
      {text}
    </p>
  );
}

function OpButton({ label, enabled, onClick }: { label: string; enabled: boolean; onClick: () => void }) {
  return (
    <button
      type="button"
      disabled={!enabled}
      onClick={onClick}
      className={cn('h-9 min-w-[72px] rounded-sm px-4 type-title-1', enabled ? 'bg-gray-800 text-white hover:bg-black' : 'bg-gray-300 text-gray-500')}
    >
      {label}
    </button>
  );
}
