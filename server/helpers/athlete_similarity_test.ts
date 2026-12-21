import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  extractBirthYear,
  foldDiacritics,
  normalizeAthleteName,
  normalizeClub,
  normalizeGender,
  rankCandidateAthletes,
  scoreAthleteNameSimilarity,
} from "./athlete_similarity.ts";

describe("athlete_similarity", () => {
  it("folds Nordic and European diacritics consistently", () => {
    assert.equal(foldDiacritics(""), "");
    assert.equal(foldDiacritics("Kvaløysletta"), "Kvaloysletta");
    assert.equal(foldDiacritics("Øystein Ævar Åse"), "Oystein AEvar Ase");
    assert.equal(foldDiacritics("øöæäå ØÖÆÄÅ"), "ooaeaea OOAEAEA");
    assert.equal(foldDiacritics("Bjørn-Åge Sørensen"), "Bjorn-Age Sorensen");
    assert.equal(foldDiacritics("Groß Þór Ðor"), "Gross THor Dor");
    assert.equal(foldDiacritics("Émilie Müller"), "Emilie Muller");
  });

  it("normalizes athlete names and clubs", () => {
    assert.equal(normalizeAthleteName("Birk", "Helgeland"), "birk helgeland");
    assert.equal(
      normalizeAthleteName("  Birk  ", "  Helgeland   Jr "),
      "birk helgeland jr",
    );
    assert.equal(normalizeAthleteName("Birk  Helgeland"), "birk helgeland");
    assert.equal(normalizeAthleteName("   ", ""), "");

    assert.equal(normalizeClub("Kvaløysletta Skilag"), "kvaloysletta skilag");
    assert.equal(normalizeClub("Kvaløysletta  skilag!"), "kvaloysletta skilag");
    assert.equal(
      normalizeClub("Tromsø Skiklubb - Langrenn"),
      "tromso skiklubb langrenn",
    );
    assert.equal(normalizeClub(null), "");
    assert.equal(normalizeClub(undefined), "");
  });

  it("extracts birth years from numeric year or born strings", () => {
    assert.equal(extractBirthYear({ year: 2008 }), 2008);
    assert.equal(extractBirthYear({ year: 1850 }), 1850);
    assert.equal(extractBirthYear({ year: 2100 }), 2100);
    assert.equal(extractBirthYear({ year: 1849, born: "2008-03-14" }), 2008);
    assert.equal(extractBirthYear({ born: "14.03.2007" }), 2007);
    assert.equal(extractBirthYear({ born: "2009" }), 2009);
    assert.equal(extractBirthYear({ born: "unknown" }), undefined);
    assert.equal(extractBirthYear({}), undefined);
  });

  it("normalizes definite gender values and leaves neutral/unknown undefined", () => {
    for (const f of ["f", "F", "k", "K", "w", "female", "woman", "kvinner", "jenter", "damer"]) {
      assert.equal(normalizeGender(f), "f", `expected ${f} -> f`);
    }
    for (const m of ["m", "M", "male", "man", "menn", "gutter", "herrer"]) {
      assert.equal(normalizeGender(m), "m", `expected ${m} -> m`);
    }
    for (const u of ["", "n", "N", "x", "unknown", "mixed", null, undefined]) {
      assert.equal(normalizeGender(u), undefined, `expected ${String(u)} -> undefined`);
    }
  });

  it("scores exact, diacritic, whitespace, partial, and typo name variants accurately", () => {
    assert.equal(scoreAthleteNameSimilarity("Birk Helgeland", "Birk Helgeland"), 1.0);
    assert.equal(scoreAthleteNameSimilarity("  birk   helgeland ", "Birk Helgeland"), 1.0);
    assert.equal(scoreAthleteNameSimilarity("Kvaløysletta", "Kvaloysletta"), 0.98);
    assert.equal(scoreAthleteNameSimilarity("Øystein Åse", "Oystein Ase"), 0.98);

    const middleNameScore = scoreAthleteNameSimilarity(
      "Birk Helgeland",
      "Birk Andreas Helgeland",
    );
    const reorderedScore = scoreAthleteNameSimilarity(
      "Helgeland Birk",
      "Birk Helgeland",
    );
    const partialScore = scoreAthleteNameSimilarity("Birk H", "Birk Helgeland");
    const typoScore = scoreAthleteNameSimilarity("Birk Helgelnd", "Birk Helgeland");
    const unrelatedScore = scoreAthleteNameSimilarity("Birk Helgeland", "Kari Nordmann");

    assert.ok(middleNameScore > 0.85, `middleNameScore=${middleNameScore}`);
    assert.ok(reorderedScore > 0.9, `reorderedScore=${reorderedScore}`);
    assert.ok(partialScore > 0.75, `partialScore=${partialScore}`);
    assert.ok(typoScore > 0.85, `typoScore=${typoScore}`);
    assert.ok(unrelatedScore < 0.65, `unrelatedScore=${unrelatedScore}`);
    assert.ok(partialScore > unrelatedScore);
    assert.ok(typoScore > unrelatedScore);
    assert.equal(scoreAthleteNameSimilarity("", "Birk Helgeland"), 0);
  });

  it("ranks Birk Helgeland cleanly above fuzzy variants and non-matching names", () => {
    const candidates = [
      { ulid: "u1", canonicalName: "Kari Nordmann", raceCount: 10 },
      { ulid: "u2", canonicalName: "Birk Helgelnd", raceCount: 1 },
      { ulid: "u3", canonicalName: "Birk Helgeland", raceCount: 2 },
      { ulid: "u4", canonicalName: "Ole Petter Hansen", raceCount: 5 },
      { ulid: "u5", canonicalName: "Birk H.", raceCount: 3 },
    ];

    const ranked = rankCandidateAthletes("Birk Helgeland", candidates, 10);
    assert.equal(ranked[0].ulid, "u3");
    assert.equal(ranked[0].score, 1.0);
    assert.ok(ranked[1].score > ranked[ranked.length - 1].score);
    assert.ok(
      ranked.findIndex((c) => c.ulid === "u2") <
        ranked.findIndex((c) => c.ulid === "u1"),
    );
    assert.ok(
      ranked.findIndex((c) => c.ulid === "u5") <
        ranked.findIndex((c) => c.ulid === "u4"),
    );

    // Tie-breakers: raceCount desc, then canonicalName asc
    const ties = rankCandidateAthletes(
      "Birk Helgeland",
      [
        { ulid: "a", canonicalName: "Birk Helgeland", raceCount: 1 },
        { ulid: "b", canonicalName: "Birk Helgeland", raceCount: 4 },
        { ulid: "c", canonicalName: "Birk  Helgeland", raceCount: 4 },
      ],
      2,
    );
    assert.equal(ties.length, 2);
    assert.equal(ties[0].ulid, "c"); // "Birk  Helgeland" < "Birk Helgeland"
    assert.equal(ties[1].ulid, "b");
  });
});
