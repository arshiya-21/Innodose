import { useEffect, useMemo, useState } from 'react';
import type { ShiftInfo } from '@/api/types';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const p2 = (n: number) => String(n).padStart(2, '0');

/** "26 Nov 2026" + "13:09:29" (plant time) -> ms, read as UTC so no browser time zone is involved. */
function plantMs(s: ShiftInfo): number | null {
  const d = /^(\d{1,2})\s+([A-Za-z]{3})\s+(\d{4})$/.exec(s.date.trim());
  const t = /^(\d{1,2}):(\d{2}):(\d{2})$/.exec(s.time.trim());
  const m = d ? MONTHS.indexOf(d[2]) : -1;
  if (!d || !t || m < 0) return null;
  return Date.UTC(Number(d[3]), m, Number(d[1]), Number(t[1]), Number(t[2]), Number(t[3]));
}

/**
 * The shift clock, ticking every second. The server sends the plant time every 30 s (MachineContext); between those
 * reads the clock runs on in the browser from the server's time, so it shows the plant time and never jumps 30 s.
 */
export function useLiveShift(shift: ShiftInfo | undefined): ShiftInfo | undefined {
  // offset between the plant clock and this browser's clock, taken each time the server answers
  const offset = useMemo(() => {
    if (!shift) return null;
    const ms = plantMs(shift);
    return ms == null ? null : ms - Date.now();
  }, [shift]);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (offset == null) return;
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [offset]);
  if (!shift || offset == null) return shift;
  const t = new Date(now + offset);
  return {
    shift: shift.shift,
    time: `${p2(t.getUTCHours())}:${p2(t.getUTCMinutes())}:${p2(t.getUTCSeconds())}`,
    date: `${t.getUTCDate()} ${MONTHS[t.getUTCMonth()]} ${t.getUTCFullYear()}`,
  };
}
