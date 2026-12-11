/**
 * Component IDs are matched the way MariaDB/MySQL compare them (case-insensitive, trailing spaces ignored), so the
 * screens find the same component the database does — e.g. a dose row with "PQR " or "pqr" still finds "PQR".
 */
// Leading/trailing whitespace AND control characters: PLCs often pad text fields with NUL (\0) characters, which the
// database ignores when comparing but JavaScript's trim() does not remove.
const EDGE = /^[\s\u0000-\u001f\u007f​﻿]+|[\s\u0000-\u001f\u007f​﻿]+$/g;
export const componentKey = (v: unknown): string => String(v ?? '').replace(EDGE, '').toLowerCase();
/** The component id without padding (spaces / NUL characters), for display. */
export const cleanComponentId = (v: unknown): string => String(v ?? '').replace(EDGE, '');
export const sameComponent = (a: unknown, b: unknown): boolean => componentKey(a) === componentKey(b);

/** A Map keyed by component id that ignores case and surrounding spaces. */
export class ComponentMap<V> extends Map<string, V> {
  override get(k: string) { return super.get(componentKey(k)); }
  override has(k: string) { return super.has(componentKey(k)); }
  override set(k: string, v: V) { return super.set(componentKey(k), v); }
  override delete(k: string) { return super.delete(componentKey(k)); }
}
