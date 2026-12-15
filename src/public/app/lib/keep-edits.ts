/**
 * A form after its save answered: the values the server now has, except fields edited while
 * the save was under way — where `now` differs from what was `sent` — which keep the edit,
 * still unsaved. Without it the answer would overwrite what was typed meanwhile.
 */
export function keepEdits<T extends object>(saved: T, sent: T, now: T): T {
  const out = { ...saved };
  const keep = <K extends keyof T>(k: K) => { if (now[k] !== sent[k]) out[k] = now[k]; };
  (Object.keys(saved) as (keyof T)[]).forEach(keep);
  return out;
}
