import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { hasStarterTag, starterTags } from "./starter_tags.ts";

describe("starterTags", () => {
  it("merges tags, tag1 and tag2 without duplicates or blanks", () => {
    assert.deepEqual(
      starterTags({ tags: ["100", "200"], tag1: "200", tag2: "300" }),
      ["100", "200", "300"],
    );
    assert.deepEqual(starterTags({ tags: [], tag1: " ", tag2: undefined }), []);
    assert.equal(hasStarterTag({ tags: [] }), false);
    assert.equal(hasStarterTag({ tags: [], tag2: "9" }), true);
  });
});
