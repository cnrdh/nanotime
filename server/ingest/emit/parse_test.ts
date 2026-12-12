import "../../helpers/temporal_polyfill.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { parseEmitText } from "./parse.ts";
import type { EmitPortMessage, EmitTagMessage } from "./types.ts";

test("parseEmitTextBmTest", () => {
  const text =
    "!23478410\tY870100044\tBM\tE14:44:32.032\tT00:28:42.141\tD 00-05\tN112\tC248\tO3\tM802\tz2024-02-25 14:44:32\t";

  assert.deepStrictEqual(
    parseEmitText(text),
    {
      "!": 23478410,
      B: "M",
      C: 248,
      D: " 00-05",
      E: "14:44:32.032",
      M: 802,
      N: 112,
      O: 3,
      T: "00:28:42.141",
      Y: 870100044,
      z: "2024-02-25 14:44:32",
    } satisfies EmitTagMessage,
  );
});

test("parseEmitTextBpTest", () => {
  const text =
    "!5773924\tY876200564\tBP\tF0-0 11:03:44.587\tC248\tM133\tW11:03:44.674\tz2025-02-22 11:03:44\t";

  assert.deepStrictEqual(
    parseEmitText(text),
    {
      "!": 5773924,
      B: "P",
      C: 248,
      F: "0-0 11:03:44.587",
      M: 133,
      W: "11:03:44.674",
      Y: 876200564,
      z: "2025-02-22 11:03:44",
    } satisfies EmitPortMessage,
  );
});
