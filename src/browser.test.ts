import { test } from "node:test";
import assert from "node:assert/strict";
import { normalizeSessionId } from "./browser.js";

const ENCODED = "123456789%3AAbCdEf123_-%3A9%3AAYxyz_-123";

test("normalizeSessionId accepts the usual ways of copying the cookie", () => {
  assert.equal(normalizeSessionId(ENCODED), ENCODED);
  assert.equal(normalizeSessionId(`sessionid=${ENCODED};`), ENCODED);
  assert.equal(normalizeSessionId(`  SessionID = ${ENCODED} ;; `), ENCODED);
  assert.equal(normalizeSessionId("123456789:AbCdEf123_-:9:AYxyz_-123"), ENCODED);
});

test("normalizeSessionId rejects other values", () => {
  assert.throws(() => normalizeSessionId("csrftoken=abc"));
  assert.throws(() => normalizeSessionId("not a cookie at all"));
});
