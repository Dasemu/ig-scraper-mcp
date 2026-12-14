# How it works

## Layout

| File | Role |
|---|---|
| `src/index.ts` | Express app: stateless Streamable HTTP MCP on `MCP_HTTP_PATH` (`/mcp`), `/health` |
| `src/tools.ts` | MCP tool definitions (zod schemas) |
| `src/instagram.ts` | Instagram endpoints, response normalization, shortcode ↔ id, downloads |
| `src/browser.ts` | Stealth Chromium lifecycle, login, in-page API calls, media downloads |
| `src/queue.ts` | Bounded serial queue with per-job timeout |
| `src/config.ts` | Environment variables |

## Scraping approach

One persistent Chromium context (`DATA_DIR/browser-profile`) launched through `playwright-extra`
with `puppeteer-extra-plugin-stealth`, in the full Chromium build's "new headless" mode. Stealth's
language evasions are set to `BROWSER_LOCALE` so `navigator.languages`, `Accept-Language`,
locale and timezone agree with each other.

Data is not parsed from HTML. The page sits on `instagram.com` and calls Instagram's own web
JSON API with `fetch` from inside the page, exactly like the website does (its cookies, CSRF
token and `X-IG-App-ID` header):

| Data | Endpoint |
|---|---|
| Search | `GET /api/v1/web/search/topsearch/` |
| Profile | `GET /api/v1/users/web_profile_info/?username=` |
| Posts | `GET /api/v1/feed/user/<id>/` (`max_id` cursor) |
| Reels | `POST /api/v1/clips/user/`, falling back to filtering the post feed |
| Post | `GET /api/v1/media/<id>/info/` |
| Comments | `GET /api/v1/media/<id>/comments/` (`min_id` cursor) |
| Likers | `GET /api/v1/media/<id>/likers/` |

These endpoints are private and Instagram changes them without notice; when a tool starts
failing with an API error, check the endpoint in `src/instagram.ts` against what instagram.com
calls today (browser devtools, Network tab, filter `api/v1`). Images, video and fonts are not
loaded by the page (blocked by a route) to save memory and bandwidth; media files are
downloaded on demand through the browser's network stack (same user agent and proxy).

## Not looking like a bot

- All operations go through one queue: one request at a time, with `REQUEST_DELAY_MS` plus
  random `REQUEST_JITTER_MS` between Instagram requests.
- Login types the credentials with human-like delays.
- A residential `BROWSER_PROXY` helps a lot if the server's IP is a datacenter one.
- HTTP 429 means Instagram is rate-limiting: the tools report it; wait before retrying.

## Limits and safeguards

- The queue holds at most `MAX_QUEUED_OPERATIONS`; more answer an error instead of piling up.
- Each operation times out after `OPERATION_TIMEOUT_MS` (bulk downloads get one minute per
  item, at most 30 min). On timeout the browser is closed so the stuck operation ends; the next
  call relaunches it.
- Downloads above `MAX_DOWNLOAD_MB` are refused; files above `MAX_INLINE_MB` are only saved to disk.
- Likers: Instagram returns only a sample (often the latest ~100), and nothing when the owner
  hid the like count. Private profiles need the logged-in account to follow them.
- Logged-out scraping is barely possible on Instagram today; every tool expects a session.
