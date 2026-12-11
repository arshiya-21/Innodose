import { useEffect, useState, type ReactNode } from 'react';
import { ApiError, configurationsApi } from '@/api';
import type { AlertConfig } from '@/api/types';
import { Button, Checkbox, ErrorBanner, Icon, LoadingBlock, Modal, Table, TableWrap, Td, Th, Tr, useToast } from '@/components/ui';
import { useAuth } from '@/context/AuthContext';
import { administrationApi } from '@/api/administration';
import { useApi } from '@/hooks/useApi';

/**
 * Which tolerance values each alert uses — mirrors backend/src/routes/alertRules.ts.
 *   Pipe Chocked / Dose Missed : BOTH — a band of % of expected, Min ≤ % < Max (Max 0 = off)
 *   Over Dose                  : Max only (% above expected)
 *   Under Dose                 : Min only (% below expected)
 *   other alerts               : neither (not calculated from the dose)
 * A box the alert does not use is shown locked.
 */
const RULES: Record<string, { uses: 'band' | 'max' | 'min'; hint: string }> = {
  'Over Dose': { uses: 'max', hint: 'Uses Max: % above expected' },
  'Under Dose': { uses: 'min', hint: 'Uses Min: % below expected' },
  'Pipe Chocked': { uses: 'band', hint: 'Uses Min to Max: % of expected (0 / 0 = off)' },
  'Dose Missed': { uses: 'band', hint: 'Uses Min to Max: % of expected (0 / 0 = off)' },
};
const usesField = (alertType: string, k: 'minTolerance' | 'maxTolerance') => {
  const r = RULES[alertType];
  return !!r && (r.uses === 'band' || (r.uses === 'max') === (k === 'maxTolerance'));
};
/** A band alert whose Min is not below its Max (and that is switched on). */
// Min must be below Max. Off = Max 0 with Min 0; a Min with Max 0 (e.g. 40 / 0) is refused, not silently off.
const badBand = (a: AlertConfig) =>
  RULES[a.alertType]?.uses === 'band' && ((a.maxTolerance ?? 0) > 0 || (a.minTolerance ?? 0) > 0) && (a.minTolerance ?? 0) >= (a.maxTolerance ?? 0);

/** What each dose alert fires on, for an expected dose (in gms), with the current values. */
function describeRule(a: AlertConfig, expected: number): { used: string; rule: string; limit: string } | null {
  const r = RULES[a.alertType];
  if (!r) return null;
  const fmt = (n: number) => `${n.toFixed(1)} gms`;
  const mx = a.maxTolerance ?? 0;
  const mn = a.minTolerance ?? 0;
  if (r.uses === 'max') return { used: `Max = ${mx}%`, rule: `dose is more than ${mx}% above expected`, limit: `dose > ${fmt(expected * (1 + mx / 100))}` };
  if (r.uses === 'min') return { used: `Min = ${mn}%`, rule: `dose is more than ${mn}% below expected`, limit: `dose < ${fmt(expected * (1 - mn / 100))}` };
  const used = `Min ${mn}% – Max ${mx}%`;
  if (mx <= 0) return { used, rule: 'off', limit: '—' };
  if (mn >= mx) return { used, rule: 'invalid: Min must be lower than Max', limit: '—' };
  return mn > 0
    ? { used, rule: `dose is ${mn}% up to ${mx}% of expected`, limit: `${fmt((expected * mn) / 100)} ≤ dose < ${fmt((expected * mx) / 100)}` }
    : { used, rule: `dose is below ${mx}% of expected (incl. nothing dosed)`, limit: `dose < ${fmt((expected * mx) / 100)}` };
}


function CalcSection({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="rounded-md border border-gray-200 bg-white p-5">
      <h3 className="type-title-1 text-gray-800">{title}</h3>
      <div className="mt-3">{children}</div>
    </section>
  );
}

function CalculationPanel({ items }: { items: AlertConfig[]; editable?: boolean }) {
  const [expected, setExpected] = useState(100);
  return (
    <div className="flex flex-col gap-4 type-body-2 text-gray-800">
      <CalcSection title="Where the dose is read from">
        <p>
          Table <b>innodose_casting_details_v2</b>. <b>Actual dose</b> of each box = the <b>total of its flow rates</b>:
          FLOW RATE_1 + FLOW RATE_2 + … + FLOW RATE_40. WEIGHT OF INOCULANT is not used.
        </p>
      </CalcSection>

      <CalcSection title="How each dose is checked">
        <p>
          <b>Expected dose</b> comes from the component master (Configurations → Components, the box's component).
          <b> Dose</b> is the flow-rate total above.
        </p>
        <div className="mt-3 rounded-sm bg-gray-100 px-4 py-3 font-mono text-[13px] leading-6">
          <p>dose = FLOW RATE_1 + FLOW RATE_2 + … + FLOW RATE_40</p>
          <p>deviation % = (dose − expected) ÷ expected × 100</p>
          <p>% of expected = dose ÷ expected × 100</p>
          <p className="mt-2 text-gray-600">e.g. expected 30 gms, ±5 %: min 28.5, max 31.5 → dose 29 = no alert, 32 = Over Dose, 28 = Under Dose</p>
        </div>
      </CalcSection>

      <CalcSection title="How to edit">
        <ol className="list-decimal space-y-1.5 pl-5">
          <li>Over Dose: <b>Max</b> = % above expected. Under Dose: <b>Min</b> = % below expected. Default is 5, i.e. ±5%.</li>
          <li>Set <b>Min</b> and <b>Max</b> for Pipe Chocked / Dose Missed — the alert fires when the dose is from Min % up to (not including) Max % of expected.
            Min 0 and Max 0 turns that check off. e.g. Pipe Chocked 0–20, Dose Missed 20–40: below 20% = Pipe Chocked, 20% up to 40% = Dose Missed.</li>
          <li>Boxes an alert does not use are locked.</li>
          <li>Press <b>Save Changes</b> — new doses use the new values straight away.</li>
        </ol>
      </CalcSection>

      <CalcSection title="Try it">
        <label className="flex items-center gap-2">
          <span>Expected dose</span>
          <input
            type="number"
            min={0}
            value={expected}
            onChange={(e) => setExpected(Math.max(0, Number(e.target.value)))}
            className="h-9 w-24 rounded-sm border border-gray-300 bg-white px-2 text-center"
          />
          <span>gms</span>
        </label>
        <table className="mt-4 w-full border-collapse text-left">
          <thead>
            <tr className="bg-gray-100 text-gray-600">
              <th className="px-3 py-2 font-medium">Alert</th>
              <th className="px-3 py-2 font-medium">Value used</th>
              <th className="px-3 py-2 font-medium">Fires when</th>
              <th className="px-3 py-2 font-medium">For {expected} gms</th>
            </tr>
          </thead>
          <tbody>
            {items.map((a) => {
              const d = describeRule(a, expected);
              if (!d) return null;
              const off = !a.enabled || d.rule === 'off';
              return (
                <tr key={a.id} className="border-b border-gray-200 last:border-0">
                  <td className="px-3 py-2.5 font-medium">{a.alertType}</td>
                  <td className="px-3 py-2.5">{d.used}</td>
                  <td className="px-3 py-2.5">{off ? <span className="text-gray-500">{a.enabled ? 'off' : 'disabled'}</span> : d.rule}</td>
                  <td className="px-3 py-2.5 font-mono text-[13px]">{off ? '—' : d.limit}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </CalcSection>
    </div>
  );
}

/** API: GET /alert-configs, PUT /alert-configs */
export function AlertSettingsTab() {
  const { can } = useAuth();
  const { toast } = useToast();
  const q = useApi(() => configurationsApi.alertConfigs(), []);
  const mail = useApi(() => administrationApi.emailStatus(), []);
  const [items, setItems] = useState<AlertConfig[]>([]);
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const editable = can('editConfiguration');

  useEffect(() => {
    if (q.data) setItems(q.data);
  }, [q.data]);

  const update = (id: string, patch: Partial<AlertConfig>) => {
    setItems((list) => list.map((a) => (a.id === id ? { ...a, ...patch } : a)));
    setDirty(true);
  };

  const [showCalc, setShowCalc] = useState(false);

  async function save() {
    const neg = items.find((a) => (a.minTolerance ?? 0) < 0 || (a.maxTolerance ?? 0) < 0);
    if (neg) return toast(`${neg.alertType}: values cannot be negative.`);
    const bad = items.find(badBand);
    if (bad) return toast(`${bad.alertType}: Min must be lower than Max (set both to 0 to turn it off).`);
    setBusy(true);
    try {
      q.setData(await configurationsApi.saveAlertConfigs(items));
      setDirty(false);
      toast('Alert settings saved.');
    } catch (e) {
      toast(e instanceof ApiError ? e.message : 'Could not save.');
    } finally {
      setBusy(false);
    }
  }

  if (q.error) return <ErrorBanner message={q.error.message} onRetry={q.reload} />;
  if (!q.data) return <LoadingBlock />;
  return (
    <>
      {mail.data && !mail.data.connected && (
        <div role="alert" className="mb-3 flex items-center gap-3 rounded-sm border border-amber-300 bg-amber-50 px-4 py-3 type-body-2 text-gray-800">
          <span aria-hidden>⚠</span>
          <span>Alert e-mails are <b>not being sent</b> because no e-mail account is connected. An administrator needs to set it up in <b>Administration → Settings → Email Alerts</b>.</span>
        </div>
      )}
      <div>
        <Button variant="secondary" size="sm" disabled={!dirty || !editable} loading={busy} onClick={save} icon={<Icon name="save" size={13} />}>
          Save Changes
        </Button>
      </div>
      <TableWrap>
        <Table>
          <thead>
            <tr>
              <Th align="center" className="w-[325px]">Alert Type</Th>
              <Th align="center" className="w-[325px]">Status</Th>
              <Th align="center">Email Notification (Optional)</Th>
            </tr>
          </thead>
          <tbody>
            {items.map((a) => (
              <Tr key={a.id}>
                <Td align="center" className="whitespace-normal">{a.alertType}</Td>
                <Td align="center">
                  <span className="inline-flex items-center gap-2">
                    <Checkbox checked={a.enabled} disabled={!editable} onChange={(v) => update(a.id, { enabled: v })} label={`${a.enabled ? 'Disable' : 'Enable'} ${a.alertType}`} />
                    <span className={a.enabled ? 'type-title-3 text-dosing-blue' : 'type-title-3 text-gray-600'}>{a.enabled ? 'Enabled' : 'Disabled'}</span>
                  </span>
                </Td>
                <Td>
                  <span className="flex flex-wrap gap-3">
                    {a.emails.map((email) => (
                      <span key={email} className="inline-flex items-center gap-3 rounded-sm bg-gray-200 px-3 py-1.5">
                        <span className="type-body-2 text-gray-800">{email}</span>
                        <button
                          type="button"
                          disabled={!editable}
                          onClick={() => update(a.id, { emails: a.emails.filter((x) => x !== email) })}
                          aria-label={`Remove ${email} from ${a.alertType}`}
                          className="text-gray-600 hover:text-gray-800"
                        >
                          <Icon name="close" size={14} />
                        </button>
                      </span>
                    ))}
                  </span>
                </Td>
              </Tr>
            ))}
          </tbody>
        </Table>
      </TableWrap>

      <div className="mt-8 flex items-center gap-4">
        <h2 className="type-headline-1 text-gray-800">Alert Tolerance</h2>
        <Button variant="secondary" size="sm" onClick={() => setShowCalc(true)} aria-haspopup="dialog">
          Show calculation
        </Button>
      </div>
      <p className="mt-1 type-body-2 text-gray-600">Minimum and maximum tolerance for each alert.{!editable && ' You need configuration access to edit these.'}</p>
      <Modal open={showCalc} onClose={() => setShowCalc(false)} title="Alert calculation" width="xl">
        <CalculationPanel items={items} editable={editable} />
      </Modal>
      <TableWrap className="mt-3">
        <Table>
          <thead>
            <tr>
              <Th align="center" className="w-[325px]">Alert Type</Th>
              <Th align="center">Min</Th>
              <Th align="center">Max</Th>
            </tr>
          </thead>
          <tbody>
            {items.map((a) => {
              const r = RULES[a.alertType];
              const bad = badBand(a);
              const field = (k: 'minTolerance' | 'maxTolerance') => {
                // a box the alert does not use is locked (not editable)
                const used = usesField(a.alertType, k);
                return (
                  <input
                    type="number"
                    step="any"
                    min={0}
                    aria-label={`${a.alertType} ${k === 'minTolerance' ? 'minimum' : 'maximum'} tolerance${used ? '' : ' (not used)'}`}
                    title={used ? undefined : 'Not used by this alert'}
                    value={a[k] ?? 0}
                    disabled={!editable || !used}
                    onChange={(e) => update(a.id, { [k]: Number(e.target.value) })}
                    className={`h-8 w-28 rounded-sm border bg-white px-2 text-center type-body-2 text-gray-800 disabled:cursor-not-allowed disabled:bg-gray-100 disabled:text-gray-400 ${bad && used ? 'border-brand-red' : 'border-gray-300'}`}
                  />
                );
              };
              return (
                <Tr key={`tol-${a.id}`}>
                  <Td align="center" className="whitespace-normal">
                    {a.alertType}
                    <span className="block type-label-2 text-gray-500">{r ? r.hint : 'Not calculated from the dose — no tolerance'}</span>
                    {bad && <span className="block type-label-2 text-brand-red">Min must be lower than Max</span>}
                  </Td>
                  <Td align="center">{field('minTolerance')}</Td>
                  <Td align="center">{field('maxTolerance')}</Td>
                </Tr>
              );
            })}
          </tbody>
        </Table>
      </TableWrap>
    </>
  );
}
