import { test } from "node:test";
import assert from "node:assert/strict";
import { assertModeratorId } from "./moderators.js";

test("accepted moderatorId forms: URL-safe base64, with or without padding", () => {
  for (const id of ["AbC-dEf_123", "TGl2ZUNoYXRNb2RlcmF0b3JGaXh0dXJl", "QUJD=", "QUI==", "x"]) {
    assert.doesNotThrow(() => assertModeratorId(id), id);
  }
});

test("guard: malformed moderatorId values are refused", () => {
  for (const id of ["", " ", "abc def", " abc", "abc\n", "@somehandle", "a/b", "a+b", "a.b", "=abc", "abc===", "https://example.com/x"]) {
    assert.throws(() => assertModeratorId(id), /moderatorId must be/, JSON.stringify(id));
  }
});
