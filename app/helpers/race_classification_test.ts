import assert from "node:assert/strict";
import { describe, it } from "node:test";
import enMessages from "../locales/en.json" with { type: "json" };
import nbMessages from "../locales/nb.json" with { type: "json" };
import nnMessages from "../locales/nn.json" with { type: "json" };
import {
  formatRaceClassification,
  formatRaceClassificationLabel,
  localizeRaceDiscipline,
  localizeRaceSport,
  normalizeRaceDiscipline,
  normalizeRaceSport,
  raceClassificationParts,
  raceDisciplineMessageKey,
  raceSportMessageKey,
  type RaceClassificationMessageKey,
  type RaceClassificationTranslateFn,
} from "./race_classification.ts";

const makeLocaleTranslator = (): RaceClassificationTranslateFn => {
  const mapByLang: Record<string, Record<string, string>> = {
    en: enMessages.race,
    nb: nbMessages.race,
    nn: nnMessages.race,
  };
  return (key: RaceClassificationMessageKey, lang = "en"): string => {
    const shortKey = key.slice("race.".length);
    return mapByLang[lang]?.[shortKey] ?? mapByLang.en[shortKey] ?? key;
  };
};

describe("race_classification helper", () => {
  it("normalizes missing, blank, non-string values to undefined and trims present values", () => {
    assert.equal(normalizeRaceSport(undefined), undefined);
    assert.equal(normalizeRaceSport(null), undefined);
    assert.equal(normalizeRaceSport(""), undefined);
    assert.equal(normalizeRaceSport("   "), undefined);
    assert.equal(normalizeRaceSport(123), undefined);
    assert.equal(normalizeRaceSport("  Skiskyting "), "Skiskyting");

    assert.equal(normalizeRaceDiscipline(undefined), undefined);
    assert.equal(normalizeRaceDiscipline(null), undefined);
    assert.equal(normalizeRaceDiscipline(""), undefined);
    assert.equal(normalizeRaceDiscipline(" \t "), undefined);
    assert.equal(normalizeRaceDiscipline(false), undefined);
    assert.equal(normalizeRaceDiscipline("  Freestyle  "), "Freestyle");
  });

  it("maps canonical sports and disciplines to i18n keys and returns null for unset or custom values", () => {
    assert.equal(raceSportMessageKey(undefined), null);
    assert.equal(raceSportMessageKey(""), null);
    assert.equal(raceSportMessageKey("   "), null);
    assert.equal(raceSportMessageKey("Langrenn"), "race.sport.langrenn");
    assert.equal(raceSportMessageKey("  cross-country "), "race.sport.langrenn");
    assert.equal(raceSportMessageKey("xc"), "race.sport.langrenn");
    assert.equal(raceSportMessageKey("Skiskyting"), null);

    assert.equal(raceDisciplineMessageKey(undefined), null);
    assert.equal(raceDisciplineMessageKey(""), null);
    assert.equal(raceDisciplineMessageKey("   "), null);
    assert.equal(raceDisciplineMessageKey("Classical"), "race.discipline.classical");
    assert.equal(raceDisciplineMessageKey("classic"), "race.discipline.classical");
    assert.equal(raceDisciplineMessageKey("Klassisk"), "race.discipline.classical");
    assert.equal(raceDisciplineMessageKey("Freestyle"), "race.discipline.freestyle");
    assert.equal(raceDisciplineMessageKey("fristil"), "race.discipline.freestyle");
    assert.equal(raceDisciplineMessageKey("Skiathlon"), "race.discipline.skiathlon");
    assert.equal(raceDisciplineMessageKey("Sprint"), "race.discipline.sprint");
    assert.equal(raceDisciplineMessageKey("Relay"), "race.discipline.relay");
    assert.equal(raceDisciplineMessageKey("Stafett"), "race.discipline.relay");
    assert.equal(raceDisciplineMessageKey("Team Sprint"), null);
  });

  it("returns undefined / empty strings when sport and discipline are unset", () => {
    const t = makeLocaleTranslator();

    for (const lang of ["en", "nb", "nn"] as const) {
      assert.equal(localizeRaceSport(undefined, lang), undefined);
      assert.equal(localizeRaceSport(undefined, lang, t), undefined);
      assert.equal(localizeRaceSport("  ", lang, t), undefined);
      assert.equal(localizeRaceDiscipline(undefined, lang), undefined);
      assert.equal(localizeRaceDiscipline(undefined, lang, t), undefined);
      assert.equal(localizeRaceDiscipline("", lang, t), undefined);

      assert.deepEqual(raceClassificationParts({}, lang, t), []);
      assert.equal(formatRaceClassification({}, lang, t), "");
      assert.equal(formatRaceClassification({}, lang), "");
      assert.equal(formatRaceClassificationLabel({}, lang, t), "");
      assert.equal(formatRaceClassificationLabel({}, lang), "");
    }
  });

  it("localizes explicit canonical values across en, nb, and nn with zero middle dots", () => {
    const t = makeLocaleTranslator();

    for (const [
      lang,
      expectedSport,
      expectedClassical,
      expectedFreestyle,
      expectedRelay,
      expectedSportLabel,
      expectedDisciplineLabel,
    ] of [
      ["en", "Cross-country", "Classical", "Freestyle", "Relay", "Sport", "Discipline"],
      ["nb", "Langrenn", "Klassisk", "Fristil", "Stafett", "Idrett", "Disiplin"],
      ["nn", "Langrenn", "Klassisk", "Fristil", "Stafett", "Idrett", "Disiplin"],
    ] as const) {
      assert.equal(localizeRaceSport("Langrenn", lang), expectedSport);
      assert.equal(localizeRaceSport("Langrenn", lang, t), expectedSport);
      assert.equal(localizeRaceDiscipline("Classical", lang), expectedClassical);
      assert.equal(localizeRaceDiscipline("Classical", lang, t), expectedClassical);

      assert.equal(localizeRaceDiscipline("Freestyle", lang, t), expectedFreestyle);
      assert.equal(localizeRaceDiscipline("Skiathlon", lang, t), "Skiathlon");
      assert.equal(localizeRaceDiscipline("Sprint", lang, t), "Sprint");
      assert.equal(localizeRaceDiscipline("Relay", lang, t), expectedRelay);

      const formatted = formatRaceClassification(
        { sport: "Langrenn", discipline: "Classical" },
        lang,
        t,
      );
      assert.equal(formatted, `${expectedSport}, ${expectedClassical}`);
      assert.ok(!formatted.includes("·"));
      assert.equal(
        formatRaceClassification({ sport: "Langrenn", discipline: "Classical" }, lang),
        `${expectedSport}, ${expectedClassical}`,
      );

      const formattedLabel = formatRaceClassificationLabel(
        { sport: "Langrenn", discipline: "Classical" },
        lang,
        t,
      );
      assert.equal(
        formattedLabel,
        `${expectedSportLabel}: ${expectedSport}, ${expectedDisciplineLabel}: ${expectedClassical}`,
      );
      assert.ok(!formattedLabel.includes("·"));

      // Single field only
      assert.equal(
        formatRaceClassification({ sport: "Langrenn" }, lang, t),
        expectedSport,
      );
      assert.equal(
        formatRaceClassification({ discipline: "Freestyle" }, lang, t),
        expectedFreestyle,
      );
      assert.equal(
        formatRaceClassificationLabel({ sport: "Langrenn" }, lang, t),
        `${expectedSportLabel}: ${expectedSport}`,
      );
      assert.equal(
        formatRaceClassificationLabel({ discipline: "Freestyle" }, lang, t),
        `${expectedDisciplineLabel}: ${expectedFreestyle}`,
      );
    }
  });

  it("renders custom unrecognized sport and discipline verbatim after trimming without middle dots", () => {
    const t = makeLocaleTranslator();

    assert.equal(localizeRaceSport("  Skiskyting  ", "en", t), "Skiskyting");
    assert.equal(localizeRaceSport("  Skiskyting  ", "nb", t), "Skiskyting");
    assert.equal(localizeRaceDiscipline("  Jaktstart ", "en", t), "Jaktstart");
    assert.equal(localizeRaceDiscipline("  Jaktstart ", "nn", t), "Jaktstart");

    const customFormatted = formatRaceClassification(
      { sport: "  Skiskyting ", discipline: "  Fellesstart " },
      "en",
      t,
    );
    assert.equal(customFormatted, "Skiskyting, Fellesstart");
    assert.ok(!customFormatted.includes("·"));

    const customLabel = formatRaceClassificationLabel(
      { sport: "  Skiskyting ", discipline: "  Fellesstart " },
      "en",
      t,
    );
    assert.equal(customLabel, "Sport: Skiskyting, Discipline: Fellesstart");
    assert.ok(!customLabel.includes("·"));
  });

  it("maintains exact key parity for race.* keys across en, nb, and nn locales", () => {
    const expectedKeys = [
      "sport",
      "discipline",
      "sport.langrenn",
      "discipline.classical",
      "discipline.freestyle",
      "discipline.skiathlon",
      "discipline.sprint",
      "discipline.relay",
    ].sort();

    assert.deepEqual(Object.keys(enMessages.race).sort(), expectedKeys);
    assert.deepEqual(Object.keys(nbMessages.race).sort(), expectedKeys);
    assert.deepEqual(Object.keys(nnMessages.race).sort(), expectedKeys);

    for (const key of expectedKeys) {
      const k = key as keyof typeof enMessages.race;
      assert.equal(typeof enMessages.race[k], "string");
      assert.ok(enMessages.race[k].length > 0);
      assert.ok(!enMessages.race[k].includes("·"));
      assert.equal(typeof nbMessages.race[k], "string");
      assert.ok(nbMessages.race[k].length > 0);
      assert.ok(!nbMessages.race[k].includes("·"));
      assert.equal(typeof nnMessages.race[k], "string");
      assert.ok(nnMessages.race[k].length > 0);
      assert.ok(!nnMessages.race[k].includes("·"));
    }

    assert.deepEqual(enMessages.race, {
      sport: "Sport",
      discipline: "Discipline",
      "sport.langrenn": "Cross-country",
      "discipline.classical": "Classical",
      "discipline.freestyle": "Freestyle",
      "discipline.skiathlon": "Skiathlon",
      "discipline.sprint": "Sprint",
      "discipline.relay": "Relay",
    });
    assert.deepEqual(nbMessages.race, {
      sport: "Idrett",
      discipline: "Disiplin",
      "sport.langrenn": "Langrenn",
      "discipline.classical": "Klassisk",
      "discipline.freestyle": "Fristil",
      "discipline.skiathlon": "Skiathlon",
      "discipline.sprint": "Sprint",
      "discipline.relay": "Stafett",
    });
    assert.deepEqual(nnMessages.race, {
      sport: "Idrett",
      discipline: "Disiplin",
      "sport.langrenn": "Langrenn",
      "discipline.classical": "Klassisk",
      "discipline.freestyle": "Fristil",
      "discipline.skiathlon": "Skiathlon",
      "discipline.sprint": "Sprint",
      "discipline.relay": "Stafett",
    });
  });
});
