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

## Instagram's `/api/v1` web endpoints are gone; read the live traffic first

The first version called `/api/v1/users/web_profile_info/`, `/api/v1/feed/user/...` and similar.
Tested against the real site (12/2026), they all answer an HTML "Page Not Found"/home page: the
web client now uses GraphQL persisted queries only. The rewrite was designed by capturing the
page's own requests (`x-fb-friendly-name`, `doc_id`, variables) on each screen. Before changing
any data access, capture what instagram.com does today instead of relying on remembered endpoints.

## Playwright's request client is not stealthy

`context.request` (used for media downloads) sent `User-Agent: ...HeadlessChrome...` and ignored
the proxy Chromium took from the environment. Copy the page's `navigator.userAgent`/languages
into its headers and give Playwright the proxy explicitly.

## Chromium writes cookies to disk lazily

A session set at runtime was lost when the server was restarted right away: the new Chromium
started before the old one had written its cookie store. `ig_set_session` closes the browser
after a change (closing flushes the cookies); verified with a `kill -9` right after the change.
