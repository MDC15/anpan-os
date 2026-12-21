import { describe, expect, test } from "bun:test";
import {
  TEXT_FIELDS, bodyFromForm, changedBody, errorsToShow, formFromTags,
  type Form, type ServerTags,
} from "../src/public/app/pages/files/id3Form";

/** What the server sends for a file with nothing but the given frames. */
function tags(over: Partial<ServerTags> = {}): ServerTags {
  const blank = Object.fromEntries(TEXT_FIELDS.map(f => [f, ""])) as Record<(typeof TEXT_FIELDS)[number], string>;
  return { ...blank, trackNumber: "", discNumber: "", art: null, ...over };
}
/** The form for `loaded`, with `over` typed into it. */
function edit(loaded: ServerTags, over: Partial<Form>): Form {
  return { ...formFromTags(loaded), ...over };
}

describe("numbers go out the way the server spells them", () => {
  test("leading zeros are dropped from the track, the disc and the BPM", () => {
    const body = bodyFromForm(edit(tags(), { track: "03", trackTotal: "012", disc: "01", bpm: "00120" }));
    expect(body.trackNumber).toBe("3/12");
    expect(body.discNumber).toBe("1");
    expect(body.bpm).toBe("120");
  });

  test("a track tagged '03/12' is not a change until the user makes one", () => {
    const loaded = tags({ trackNumber: "03/12" });
    expect(changedBody(formFromTags(loaded), loaded)).toEqual({});
    expect(changedBody(edit(loaded, { trackTotal: "15" }), loaded)).toEqual({ trackNumber: "3/15" });
  });
});

describe("only what a save would write is validated", () => {
  test("a legacy BPM of 0 does not stand in the way of changing the title", () => {
    const loaded = tags({ bpm: "0", title: "Old" });
    expect(errorsToShow(edit(loaded, { title: "New" }), loaded)).toEqual({});
    expect(errorsToShow(edit(loaded, { bpm: "0", title: "New" }), loaded)).toEqual({});
  });

  test("editing the BPM holds it to the rules again", () => {
    const loaded = tags({ bpm: "0" });
    expect(errorsToShow(edit(loaded, { bpm: "1000" }), loaded).bpm).toBeDefined();
  });

  test("a bad year typed now is an error", () => {
    expect(errorsToShow(edit(tags(), { year: "99" }), tags()).year).toBeDefined();
  });
});

describe("a position's two halves are held to the rules together", () => {
  test("a total typed with no track number is an error on the number, though the number is untouched", () => {
    const loaded = tags({ title: "Old" });
    const errors = errorsToShow(edit(loaded, { title: "New", trackTotal: "12" }), loaded);
    expect(errors.track).toMatch(/track number/i);
  });

  test("the same for a disc total", () => {
    const loaded = tags();
    expect(errorsToShow(edit(loaded, { discTotal: "2" }), loaded).disc).toMatch(/disc number/i);
  });

  test("a number past its total is an error whichever half was edited", () => {
    const loaded = tags({ trackNumber: "3/12" });
    expect(errorsToShow(edit(loaded, { trackTotal: "2" }), loaded).track).toMatch(/past the total/);
    expect(errorsToShow(edit(loaded, { track: "13" }), loaded).track).toMatch(/past the total/);
  });

  test("an untouched position the rules would refuse stays exempt", () => {
    const loaded = tags({ trackNumber: "9/3", title: "Old" });
    expect(errorsToShow(edit(loaded, { title: "New" }), loaded)).toEqual({});
  });
});
