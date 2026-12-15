# How it works

## Layout

| File | Role |
|---|---|
| `src/index.ts` | Express app: stateless Streamable HTTP MCP on `MCP_HTTP_PATH` (`/mcp`), `/health` |
| `src/tools.ts` | MCP tool definitions (zod schemas) |
| `src/instagram.ts` | Instagram data access, response normalization, shortcode ↔ id, downloads |
| `src/queries.ts` | GraphQL queries (fallback `doc_id`s and variables) |
| `src/browser.ts` | Stealth Chromium lifecycle, login, in-page GraphQL calls, media downloads |
| `src/queue.ts` | Bounded serial queue with per-job timeout |
| `src/config.ts` | Environment variables |

## Scraping approach

One persistent Chromium context (`DATA_DIR/browser-profile`) launched through `playwright-extra`
with `puppeteer-extra-plugin-stealth`, in the full Chromium build's "new headless" mode. Stealth's
language evasions are set to `BROWSER_LOCALE` so `navigator.languages`, `Accept-Language`,
locale and timezone agree with each other.

Data is not parsed from HTML. instagram.com's web client fetches everything through GraphQL
(`POST /api/graphql`, a persisted query per `doc_id`); the old `/api/v1/...` JSON endpoints now
answer with an HTML page. The server runs the same queries from inside the page:

1. When the page loads, every GraphQL request it makes is observed (`learnFromRequest` in
   `src/browser.ts`): its session tokens (`fb_dtsg`, `lsd`, CSRF and other form fields/headers)
   become the template for our own requests, and its `doc_id` and `__relay_internal__pv__*` flags
   are remembered per query name.
2. A tool call posts the query it needs with that template, the learned (or fallback) `doc_id`
   and its own variables, and reads `data` from the answer. If the tokens look stale the page is
   reloaded once and the query retried.

| Data | Query (`x-fb-friendly-name`) | Answer root |
|---|---|---|
| Search | `PolarisSearchBoxRefetchableQuery` | `xdt_api__v1__fbsearch__topsearch_connection.users` |
| Profile | `PolarisProfilePageContentQuery` (by user id) | `user` |
| Posts | `PolarisProfilePostsQuery`, then `PolarisProfilePostsTabContentQuery_connection` | `xdt_api__v1__feed__user_timeline_graphql_connection` |
| Reels | `PolarisProfileReelsTabContentQuery`, then `..._connection` | `fetch__XDTUserDict.clips_connection` |
| Post | `PolarisPostRootQuery` (by shortcode) | `xdt_api__v1__media__shortcode__web_info.items` |
| Comments | `PolarisPostCommentsContainerQuery`, then `PolarisPostCommentsPaginationQuery` | `comments_media.comments_connection` |
| Likers | `PolarisMobileLikedByRootQuery` | `fetch__XDTMediaDict.likers_connection` |

Usernames are resolved to ids through the search (exact match), cached in memory. The media
objects inside these answers keep the v1 shape (`pk`, `code`, `image_versions2`,
`video_versions`, `carousel_media`), which `normalizeMedia` reads. The reels tab only returns
covers and counts, so a reel's video URL comes from `ig_get_post` (downloads fetch it themselves).

The fallback `doc_id`s and variables live in `src/queries.ts`. When Instagram changes them and a
tool fails with an unknown-document or `missing_required_variable_value` error, open the matching
page in a normal browser (devtools, Network, filter `graphql`), find the request by its
`x-fb-friendly-name` header and update the entry. Images, video and fonts are not loaded by the
page (blocked by a route) to save memory and bandwidth; media files are downloaded on demand with
Playwright's request client, sending the stealth page's own user agent and languages (that client
is not covered by the stealth plugin) through the same proxy.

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
- Likers: Instagram returns only a sample (about 100), and nothing when the owner hid the like
  count. Private profiles need the logged-in account to follow them.
- Bulk downloads save collab posts in the folder of the profile asked for, not of the co-author.
- Logged-out scraping is barely possible on Instagram today; every tool expects a session.
