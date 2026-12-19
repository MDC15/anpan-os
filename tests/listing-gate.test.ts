import { test, expect, describe } from "bun:test";
import { ListingGate } from "../src/public/app/pages/files/helpers";

/**
 * Directory listings return in whatever order the server answers. The gate decides which
 * may still be shown: the latest navigation, and a background refresh (after a compress or
 * extract job) only while no navigation has started since. Without it, a slow refresh of
 * the folder the user just left pulled them back into it.
 */
describe("ListingGate", () => {
  test("a navigation supersedes an earlier one that answers late", () => {
    const gate = new ListingGate();
    const first = gate.navigate();
    const second = gate.navigate();
    expect(gate.current(first)).toBe(false);
    expect(gate.current(second)).toBe(true);
  });

  test("a refresh is dropped once a navigation starts, however late it answers", () => {
    const gate = new ListingGate();
    gate.navigate();
    const refresh = gate.refresh();          // a job finished while /a was on screen
    const toB = gate.navigate();             // the user moves to /b
    expect(gate.current(refresh)).toBe(false);
    expect(gate.current(toB)).toBe(true);
  });

  test("a refresh never supersedes a navigation already on its way", () => {
    const gate = new ListingGate();
    const toB = gate.navigate();
    const refresh = gate.refresh();
    // Both still count by token; the store also requires a refresh's folder to be the one
    // on screen when it returns, which /a no longer is once /b has been shown.
    expect(gate.current(toB)).toBe(true);
    expect(gate.current(refresh)).toBe(true);
  });
  test("of two refreshes, only the later one may show; neither cancels a navigation", () => {
    const gate = new ListingGate();
    const nav = gate.navigate();
    const first = gate.refresh();            // a job finishes
    const second = gate.refresh();           // another finishes
    expect(gate.current(first)).toBe(false); // answering late, it would hide the second's output
    expect(gate.current(second)).toBe(true);
    expect(gate.current(nav)).toBe(true);
  });

  test("a mark goes stale when a navigation starts, and not before", () => {
    const gate = new ListingGate();
    const mark = gate.mark();
    gate.refresh();
    expect(gate.current(mark)).toBe(true);
    gate.navigate();
    expect(gate.current(mark)).toBe(false);
  });
});
