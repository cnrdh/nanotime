import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Starter } from "../../server/types.ts";
import {
  countAthletesWithWarnings,
  detectAthleteWarnings,
  inferGenderFromClass,
} from "./athlete_warnings.ts";

const makeStarter = (overrides: Partial<Starter> = {}): Starter => ({
  id: "a1",
  gn: "Dagny Elise",
  fn: "Birkelund",
  gender: "f",
  group: "1 km",
  cat: "J 8 år",
  startplanned: "11:53:00",
  tags: ["4473344"],
  bib: 98,
  ...overrides,
});

describe("inferGenderFromClass", () => {
  it("recognizes Norwegian and English gendered classes", () => {
    assert.equal(inferGenderFromClass("J 8 år"), "f");
    assert.equal(inferGenderFromClass("J12"), "f");
    assert.equal(inferGenderFromClass("Kvinner senior"), "f");
    assert.equal(inferGenderFromClass("K 19-20"), "f");
    assert.equal(inferGenderFromClass("Damer veteran"), "f");
    assert.equal(inferGenderFromClass("G 8 år"), "m");
    assert.equal(inferGenderFromClass("G15"), "m");
    assert.equal(inferGenderFromClass("Menn junior"), "m");
    assert.equal(inferGenderFromClass("H 21"), "m");
  });

  it("returns null for mixed, open, and neutral classes", () => {
    assert.equal(inferGenderFromClass("G/J 8-10"), null);
    assert.equal(inferGenderFromClass("Mix 10 km"), null);
    assert.equal(inferGenderFromClass("Trim"), null);
    assert.equal(inferGenderFromClass("Mosjon 17 km"), null);
    assert.equal(inferGenderFromClass("Åpen klasse"), null);
    assert.equal(inferGenderFromClass("Tur (konkurranseklasser)"), null);
  });
});

describe("detectAthleteWarnings", () => {
  it("flags gender mismatch (Dagny Elise: gender='m' in 'J 8 år')", () => {
    const warnings = detectAthleteWarnings(
      makeStarter({
        id: "6771120",
        gn: "Dagny Elise",
        fn: "Birkelund",
        gender: "m",
        cat: "J 8 år",
        tags: ["98"],
        bib: 98,
      }),
    );
    assert.deepEqual(
      warnings.map((w) => w.code),
      ["gender-class-mismatch"],
    );
    assert.equal(warnings[0].expectedGender, "f");
    assert.equal(warnings[0].actualGender, "m");
  });

  it("returns no warnings for clean starters (including short club rental tags)", () => {
    assert.deepEqual(detectAthleteWarnings(makeStarter({ tags: ["98"], bib: 98 })), []);
    assert.deepEqual(
      detectAthleteWarnings(
        makeStarter({ gender: "m", cat: "Menn senior", bib: 205, tags: ["4100205"] }),
      ),
      [],
    );
    assert.deepEqual(
      detectAthleteWarnings(
        makeStarter({ gender: "m", cat: "Trim", bib: 12, tags: [] }),
      ),
      [],
    );
  });

  it("flags missing class and missing gender when class implies gender", () => {
    assert.deepEqual(
      detectAthleteWarnings(makeStarter({ cat: "" })).map((w) => w.code),
      ["missing-class"],
    );
    assert.deepEqual(
      detectAthleteWarnings(makeStarter({ gender: "" })).map((w) => w.code),
      ["missing-gender"],
    );
  });

  it("counts affected athletes accurately", () => {
    assert.equal(
      countAthletesWithWarnings([
        makeStarter({ id: "1" }),
        makeStarter({ id: "2", gender: "m", cat: "J 8 år" }),
        makeStarter({ id: "3", cat: "" }),
      ]),
      2,
    );
  });
});
