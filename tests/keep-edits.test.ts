import { test, expect } from "bun:test";
import { keepEdits, keepTestedOnly } from "../src/public/app/lib/keep-edits";

test("a save's answer keeps what was edited while it was under way", () => {
  const sent  = { issuer: "https://a.example", label: "A", secret: "typed" };
  const saved = { issuer: "https://a.example", label: "A", secret: "" };       // the server never returns the secret
  // Nothing edited meanwhile: the form is what was saved.
  expect(keepEdits(saved, sent, sent)).toEqual(saved);
  // The label edited meanwhile keeps the edit; the rest is what was saved.
  expect(keepEdits(saved, sent, { ...sent, label: "B" })).toEqual({ ...saved, label: "B" });
});

test("a merged form keeps provider sign-in on only for the tested client the server holds", () => {
  const saved = { enabled: false, issuer: "https://i2.example", clientId: "c", clientSecret: "", clearClientSecret: false, label: "P" };
  // Switched back to the old issuer and turned on while the save changed it to i2: untested, off.
  expect(keepTestedOnly({ ...saved, enabled: true, issuer: "https://i.example" }, saved, true).enabled).toBe(false);
  // A new secret typed meanwhile is untested too.
  expect(keepTestedOnly({ ...saved, enabled: true, clientSecret: "new" }, saved, true).enabled).toBe(false);
  // Turned on for the saved client that was never tested: off.
  expect(keepTestedOnly({ ...saved, enabled: true }, saved, false).enabled).toBe(false);
  // Turned on for the saved, tested client: stays on, and other edits stay.
  expect(keepTestedOnly({ ...saved, enabled: true, label: "Q" }, saved, true)).toEqual({ ...saved, enabled: true, label: "Q" });
  // Already on at the server: stays on.
  const on = { ...saved, enabled: true };
  expect(keepTestedOnly(on, on, true).enabled).toBe(true);
  // Off stays off.
  expect(keepTestedOnly(saved, saved, false)).toBe(saved);
});
