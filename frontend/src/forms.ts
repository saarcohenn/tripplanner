/**
 * An add form once what was in it is saved: `fields` emptied for the next one, except where
 * something new was typed meanwhile (on a slow connection the next one is begun while this one is
 * still on its way).
 */
export function emptied<T>(now: T, saved: T, fields: (keyof T)[]): T {
  return { ...now, ...Object.fromEntries(fields.filter((f) => now[f] === saved[f]).map((f) => [f, ""])) };
}
