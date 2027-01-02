import { test } from "node:test";
import assert from "node:assert/strict";
import { LOGIN_COOLDOWN_MS, loginWaitMinutes, normalizeSessionId, redact } from "./browser.js";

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

test("loginWaitMinutes allows one password login per cooldown", () => {
  const now = 1_000_000_000;
  assert.equal(loginWaitMinutes(0, now), 0);
  assert.equal(loginWaitMinutes(now, now), 30);
  assert.equal(loginWaitMinutes(now - LOGIN_COOLDOWN_MS + 1, now), 1);
  assert.equal(loginWaitMinutes(now - LOGIN_COOLDOWN_MS, now), 0);
});

test("redact hides every secret and flattens the text", () => {
  assert.equal(
    redact("Hi A@b.es\n\n wrong  pa$$.word for a@b.es", ["a@b.es", "pa$$.word", undefined]),
    "Hi [redacted] wrong [redacted] for [redacted]",
  );
});
