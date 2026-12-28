import { test, expect, describe } from "bun:test";
import { transferOutcome } from "../src/public/app/stores/fileStore";

/** How a copy or move ended, from what its stream said. */
describe("transferOutcome", () => {
  const heard = (p: Partial<{ ok: boolean; errors: string[]; end: boolean }>) => ({ ok: false, errors: [], end: false, ...p });

  test("ok with no errors is a success, whether the stream ended, closed or broke after it", () => {
    expect(transferOutcome("copy", heard({ ok: true, end: true }), false)).toEqual({ ok: true, error: "" });
    expect(transferOutcome("copy", heard({ ok: true }), false)).toEqual({ ok: true, error: "" });
    expect(transferOutcome("copy", heard({ ok: true }), true, "reset")).toEqual({ ok: true, error: "" });
  });

  test("errors are the server's own messages; a stream not said to be over adds that the result is unknown", () => {
    expect(transferOutcome("move", heard({ errors: ["a skipped", "b failed"], end: true }), false))
      .toEqual({ ok: false, error: "a skipped\nb failed" });
    const cut = transferOutcome("move", heard({ errors: ["a skipped"] }), true, "reset");
    expect(cut.ok).toBe(false);
    expect(cut.error).toStartWith("a skipped\n");
    expect(cut.error).toContain("the result is unknown");
    expect(cut.error).toContain("(reset)");
  });

  test("nothing said is an unknown outcome", () => {
    expect(transferOutcome("copy", heard({}), false).error).toContain("the result is unknown");
    expect(transferOutcome("copy", heard({ end: true }), false).error).toContain("without saying it went through");
  });
});
