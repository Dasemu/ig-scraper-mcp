# Lessons

## The stealth plugin misses the page Chromium opens at launch

With `launchPersistentContext`, the tab that already exists when the context starts keeps the
`HeadlessChrome` user agent: `puppeteer-extra-plugin-stealth` only patches pages created
afterwards. Confirmed by comparing `navigator.userAgent` on both. Always open a new page and
close the initial one (`getPage` in `src/browser.ts`).

## Stealth's default languages contradict the browser locale

The stealth plugin forces `navigator.languages` and `Accept-Language` to `en-US` even when the
context locale is `es-ES`, an inconsistency fingerprinting can spot. Both evasions are re-added
with `BROWSER_LOCALE` (`src/browser.ts`).

## `node --test dist/` runs every compiled file

It executed `dist/index.js`, which starts the HTTP server and never exits, so the test run hung.
Point it at the test files only: `node --test "dist/**/*.test.js"`.
