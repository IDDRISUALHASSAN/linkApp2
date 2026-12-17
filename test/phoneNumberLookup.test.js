const test = require("node:test");
const assert = require("node:assert/strict");
const { buildPhoneNumberMatchPatterns } = require("../services/phoneNumberLookup");

test("phone lookup matches Ghana numbers in international and local storage formats", () => {
  const patterns = buildPhoneNumberMatchPatterns(["0201886092"], "GH");
  const matches = (storedNumber) =>
    patterns.some((pattern) => new RegExp(pattern).test(storedNumber));

  for (const storedNumber of [
    "+233201886092",
    "233201886092",
    "0201886092",
    "020 188 6092",
    "+233 (0)20 188-6092",
    "00233 20 188 6092",
    "201886092",
  ]) {
    assert.equal(matches(storedNumber), true, storedNumber);
  }

  assert.equal(matches("0201886093"), false);
});

test("phone lookup normalizes formatted international contact numbers", () => {
  const patterns = buildPhoneNumberMatchPatterns(["+233 (20) 188-6092"]);

  assert.ok(patterns.some((pattern) => new RegExp(pattern).test("0201886092")));
});
