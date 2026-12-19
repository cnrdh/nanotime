import "../../server/helpers/temporal_polyfill.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { hasFinishResult, isAthleteStarted, sectionProgress } from "./active.ts";

const race = {
  id: "r",
  active: {
    from: "2026-12-18T10:00:00+01:00[Europe/Oslo]",
    until: "2026-12-18T14:00:00+01:00[Europe/Oslo]",
    timeZone: "Europe/Oslo",
  },
};
// 10:30 local = 09:30Z
const now = Date.parse("2026-12-18T09:30:00Z");

const row = (
  id: string,
  startplanned: string,
  extra: Record<string, unknown> = {},
) => ({
  id,
  gn: id,
  fn: "X",
  gender: "f",
  cat: "K",
  tags: [],
  startplanned,
  ...extra,
});

describe("sectionProgress", () => {
  it("counts real finishes, including manual completions, rather than split times or withdrawn racers", () => {
    const rows = [
      row("timed", "10:00:00", { used: "PT25M", resultStatus: "FIN" }),
      row("manual", "10:00:00", { status: "FIN" }),
      row("completed", "10:00:00", { resultStatus: "COM" }),
      row("legacy", "10:00:00", { used: "PT25M" }),
      row("split", "10:00:00", { used: "PT5M", resultStatus: "STARTED" }),
      ...["DNS", "DNF", "DSQ", "LPD"].map(status =>
        row(status, "10:00:00", { status, used: "PT25M", resultStatus: "FIN" })
      ),
    ];
    assert.deepEqual(rows.map(r => hasFinishResult(r as never)), [true, true, true, true, false, false, false, false, false]);
    assert.equal(sectionProgress(rows as never, race, now).finished, 4);
  });
  it("counts finished / started and ignores future starters and DNS", () => {
    const rows = [
      row("done", "10:00:00", {
        used: Temporal.Duration.from("PT25M"),
        resultStatus: "FIN",
      }),
      row("onCourse", "10:20:00", { resultStatus: "STARTED" }),
      row("onCourseSplit", "10:29:30", {
        passes: [{ elapsed: "PT30S" }],
      }),
      row("later", "10:45:00", { resultStatus: "STARTED" }),
      row("dns", "10:10:00", { status: "DNS" }),
      row("dnf", "10:05:00", { status: "DNF" }),
    ];
    assert.deepEqual(sectionProgress(rows as never, race, now), {
      finished: 1,
      started: 4, // done, onCourse, onCourseSplit, dnf
    });
    assert.equal(isAthleteStarted(rows[3] as never, race, now), false);
    assert.equal(isAthleteStarted(rows[4] as never, race, now), false);
  });
});
