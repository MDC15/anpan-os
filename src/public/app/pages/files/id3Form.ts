/**
 * The ID3 editor's form: what the server sends, what the user edits, what a save sends back,
 * and which mistakes to hold the user to. No React, so each rule can be tested on its own.
 */

/** The text fields of GET /api/files/audio-tags, which POST takes back by the same names. */
export const TEXT_FIELDS = [
  "title", "artist", "album", "albumArtist", "year", "genre", "composer", "lyricist",
  "conductor", "publisher", "copyright", "bpm", "comment", "lyrics",
] as const;
export type TextField = (typeof TEXT_FIELDS)[number];

/** What GET /api/files/audio-tags answers. */
export interface ServerTags extends Record<TextField, string> {
  trackNumber: string;
  discNumber:  string;
  art: { mime: string; size: number } | null;
}

/**
 * The form: the server's fields, with track and disc split into number and total. ID3 keeps
 * each pair in one frame ("3/12"), which is easy to mistype as one box.
 */
export type Form = Record<TextField | "track" | "trackTotal" | "disc" | "discTotal", string>;
export type FormField = keyof Form;

/** "3/12" → ["3", "12"]; "3" → ["3", ""]. */
function splitPosition(value: string): [string, string] {
  const [n = "", of = ""] = value.split("/");
  return [n.trim(), of.trim()];
}

/** The inverse of splitPosition: a number, then the total if there is one. */
function joinPosition(n: string, of: string): string {
  return n && of ? `${n}/${of}` : n;
}

export function formFromTags(tags: ServerTags): Form {
  const [track, trackTotal] = splitPosition(tags.trackNumber);
  const [disc, discTotal]   = splitPosition(tags.discNumber);
  const text = Object.fromEntries(TEXT_FIELDS.map(f => [f, tags[f]])) as Record<TextField, string>;
  return { ...text, track, trackTotal, disc, discTotal };
}

export const WHOLE = /^\d+$/;

/** A whole number without its leading zeros, as the server spells it ("03" → "3"); anything else as typed. */
function plain(value: string): string {
  const v = value.trim();
  return WHOLE.test(v) ? String(Number(v)) : v;
}

/**
 * The request body fields the form stands for, as the server spells them.
 *
 * Numbers go out without leading zeros, which the server refuses: a track tagged "03/12" reads
 * back as "3/12", so it is not a change until the user makes one.
 */
export function bodyFromForm(form: Form): Record<string, string> {
  const text = Object.fromEntries(TEXT_FIELDS.map(f => [f, f === "comment" || f === "lyrics" ? form[f] : form[f].trim()]));
  return {
    ...text,
    bpm:         plain(form.bpm),
    trackNumber: joinPosition(plain(form.track), plain(form.trackTotal)),
    discNumber:  joinPosition(plain(form.disc), plain(form.discTotal)),
  };
}

/** The request body field each form field is written through. */
const BODY_KEY: Partial<Record<FormField, string>> = {
  track: "trackNumber", trackTotal: "trackNumber", disc: "discNumber", discTotal: "discNumber",
};

/**
 * What is wrong with each field, by field; empty when the form can be saved.
 *
 * The server holds every field to the same rules; checking here first puts the message by the
 * field it is about, rather than one line at the bottom of the dialog.
 */
export function validate(form: Form): Partial<Record<FormField, string>> {
  const errors: Partial<Record<FormField, string>> = {};
  const year = form.year.trim();
  if (year && !/^\d{4}$/.test(year)) errors.year = "Four digits, like 1999";

  const bpm = form.bpm.trim();
  if (bpm && (!WHOLE.test(bpm) || Number(bpm) < 1 || Number(bpm) > 999)) errors.bpm = "A whole number from 1 to 999";

  for (const [nKey, ofKey, label] of [["track", "trackTotal", "Track"], ["disc", "discTotal", "Disc"]] as const) {
    const n = form[nKey].trim(), of = form[ofKey].trim();
    const valid = (v: string) => WHOLE.test(v) && Number(v) >= 1 && Number(v) <= 9999;
    if (n && !valid(n))   errors[nKey]  = "A whole number from 1";
    if (of && !valid(of)) errors[ofKey] = "A whole number from 1";
    if (errors[nKey] || errors[ofKey]) continue;
    if (of && !n) errors[nKey] = `Enter the ${label.toLowerCase()} number with its total`;
    else if (n && of && Number(n) > Number(of)) errors[nKey] = `${label} ${n} is past the total of ${of}`;
  }
  return errors;
}

/** The two halves of a position: an edit to either is an edit to both. */
const PARTNER: Partial<Record<FormField, FormField>> = {
  track: "trackTotal", trackTotal: "track", disc: "discTotal", discTotal: "disc",
};

/** The fields a save would send, with their new values, against what was loaded. */
export function changedBody(form: Form, loaded: ServerTags): Record<string, string> {
  const original = bodyFromForm(formFromTags(loaded));
  return Object.fromEntries(Object.entries(bodyFromForm(form)).filter(([k, v]) => original[k] !== v));
}

/**
 * The errors a save must be held to: those of fields the user edited.
 *
 * A value the file already had, even one the rules would refuse (a BPM of 0), stays as it was
 * and must not stand in the way of changing something else. A position's two halves count
 * together: a total typed beside no number is dropped when the position is written, so it is
 * not in the request, but it is exactly what the "enter the number" error is for, and that
 * error sits on the number, which was not touched.
 */
export function errorsToShow(form: Form, loaded: ServerTags): Partial<Record<FormField, string>> {
  const changed = changedBody(form, loaded);
  const baseline = formFromTags(loaded);
  const differs = (field: FormField) => form[field].trim() !== baseline[field].trim();
  const edited = (field: FormField) =>
    (BODY_KEY[field] ?? field) in changed || differs(field) || (PARTNER[field] !== undefined && differs(PARTNER[field]));
  return Object.fromEntries(
    Object.entries(validate(form)).filter(([field]) => edited(field as FormField)),
  ) as Partial<Record<FormField, string>>;
}
