import { test, expect } from "bun:test";
import { keepEdits } from "../src/public/app/lib/keep-edits";

test("a save's answer keeps what was edited while it was under way", () => {
  const sent  = { issuer: "https://a.example", label: "A", secret: "typed" };
  const saved = { issuer: "https://a.example", label: "A", secret: "" };       // the server never returns the secret
  // Nothing edited meanwhile: the form is what was saved.
  expect(keepEdits(saved, sent, sent)).toEqual(saved);
  // The label edited meanwhile keeps the edit; the rest is what was saved.
  expect(keepEdits(saved, sent, { ...sent, label: "B" })).toEqual({ ...saved, label: "B" });
});
