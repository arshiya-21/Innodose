/**
 * Alert rules — mirrors alert.py (/process-alerts) but driven by the
 * alert_tolerances table that the Administration > Alerts screen edits.
 *
 *   deviation % = (actual - expected) / expected * 100      (actual = WEIGHT OF INOCULANT)
 *   percent of expected = actual / expected * 100
 *
 *   Over Dose     : deviation  >  +max
 *   Under Dose    : deviation  <  -min
 *   Pipe Chocked  : min <= percent of expected < max
 *   Dose Missed   : min <= percent of expected < max      (no reading = 0 %; no expected dosage = no alert)
 *
 * Pipe Chocked / Dose Missed use Min AND Max (a band); Over Dose uses only Max, Under Dose only Min.
 * A Max of 0 on Pipe Chocked / Dose Missed means "never trigger".
 * Over/Under Dose never configured (no saved row) fall back to ±5 %.
 */

export type Tol = { min: number; max: number };
export type TolMap = Map<string, Tol>;

export const DEFAULT_TOLERANCE: Record<string, Tol> = {
  'Over Dose': { min: 5, max: 5 },
  'Under Dose': { min: 5, max: 5 },
};

/** Tolerance for one alert type, applying the ±5 % default when it was left at 0/0. */
export function tolFor(map: TolMap, alertType: string): Tol {
  // Exactly what was saved; the ±5 % default applies only when nothing was ever saved for this alert.
  const t = map.get(alertType);
  if (t && Number.isFinite(t.min) && Number.isFinite(t.max)) return t;
  return DEFAULT_TOLERANCE[alertType] ?? { min: 0, max: 0 };
}

/**
 * A dose row is written when pouring STARTS and its weight grows until pouring ends, so a half-finished box
 * would look like an "Under Dose". A row only counts (alert / e-mail) once its pouring time (+5 s) has passed.
 */
export function isSettled(datetime: string | Date, pouringTimeSec: number | null | undefined): boolean {
  const t = datetime instanceof Date ? datetime.getTime() : new Date(String(datetime).replace(' ', 'T')).getTime();
  if (!Number.isFinite(t)) return true;
  return Date.now() - t >= (Math.min(Math.max(Number(pouringTimeSec ?? 0), 0), 120) + 5) * 1000;
}

export type LiveAlertType = 'Over Dose' | 'Under Dose' | 'Dose Miss' | 'Pipe Choked';

/** Returns the alert to raise for one dose, or null when it is within tolerance. */
export function classifyDose(
  actual: number | null,
  expected: number | null,
  tols: TolMap,
  enabled: (alertType: string) => boolean,
): LiveAlertType | null {
  const missEnabled = enabled('Dose Missed');
  // Alerts follow the set limits only. Without an expected dosage (component not configured) there is nothing
  // to compare against, so no alert. A dose with no reading counts as 0 % of expected (Dose Missed if Min > 0).
  if (expected == null || !Number.isFinite(Number(expected)) || Number(expected) <= 0) return null;
  const a = actual == null || !Number.isFinite(Number(actual)) ? 0 : Number(actual);

  const pct = (a / Number(expected)) * 100;
  const deviation = pct - 100;

  // Pipe Chocked and Dose Missed each use BOTH values as a band of % of expected:  Min ≤ % < Max  (Max 0 = off).
  // e.g. Pipe Chocked 0–20, Dose Missed 20–40 → below 20 % Pipe Chocked, 20 % up to 40 % Dose Missed.
  // If the two bands overlap, the band that starts lower wins (equal start → Pipe Chocked).
  const bands: { type: LiveAlertType; min: number; max: number }[] = [];
  if (enabled('Pipe Chocked')) bands.push({ type: 'Pipe Choked', ...tolFor(tols, 'Pipe Chocked') });
  if (missEnabled) bands.push({ type: 'Dose Miss', ...tolFor(tols, 'Dose Missed') });
  bands.sort((x, y) => x.min - y.min);
  for (const b of bands) if (b.max > 0 && pct >= Math.max(b.min, 0) && pct < b.max) return b.type;
  if (enabled('Over Dose') && deviation > tolFor(tols, 'Over Dose').max) return 'Over Dose';
  if (enabled('Under Dose') && deviation < -tolFor(tols, 'Under Dose').min) return 'Under Dose';
  return null;
}
