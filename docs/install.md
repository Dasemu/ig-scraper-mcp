# Installing in remote-mcp-manager

## 1. Get an Instagram session

Use a secondary account, not your main one: scraping can get it restricted.

Recommended: log in to instagram.com in a normal browser, open the developer tools
(Application → Cookies → `https://www.instagram.com`) and copy the value of the `sessionid`
cookie. That goes in `IG_SESSION_ID`.

Alternative: `IG_USERNAME` + `IG_PASSWORD`. The server types them into the login form the first
time. It fails if Instagram asks for 2FA or a security check; use `IG_SESSION_ID` then.

With both set, the server also logs in again by itself when Instagram closes the session. It tries the
password at most once every 30 minutes (restarting the server resets the wait), so a wrong password or
a pending security check is not retried on every tool call.

When a login fails, the error and the log say what Instagram was showing, and a screenshot with the form
blanked is left in `DATA_DIR/login-failure.png`. Neither includes the credentials or cookies.

Once logged in, the cookies are kept in the browser profile under `DATA_DIR`, so they survive
restarts as long as `DATA_DIR` is on a persistent volume.

## Changing the session later

Call the `ig_set_session` tool with the new `sessionid` value (pasted as is, with or without
`sessionid=`). The server checks it against Instagram and answers with the account it belongs to;
if Instagram rejects it, the previous session is kept. No redeploy is needed.

A session set this way stays until you change it again: `IG_SESSION_ID` is only applied when its
value changes (the server keeps a SHA-256 of the last value it applied in
`DATA_DIR/applied-session-env.sha256`, never the value itself). To force the variable's session
again, change it in the panel and redeploy.

Anyone with the installation's bearer token can switch the session, as with every other tool.

## 2. Install

In the panel, install from this repository's URL. When asked for the settings:

| Setting | Value |
|---|---|
| Port env var / port | `PORT` / `8080` (defaults) |
| Host env var | `HOST` (default) |
| HTTP path | `/mcp` (default) |
| Env vars | `IG_SESSION_ID` (or `IG_USERNAME`/`IG_PASSWORD`), `DATA_DIR=/data`, others from `.env.example` as needed |
| Host volume | a host directory, e.g. `/srv/mcp-data/instagram` → `/data` |

Build and deploy. The first build takes several minutes: it downloads Chromium and its system
libraries (the image ends up around 1.5 GB).

The host volume keeps the browser profile (`/data/browser-profile`) and the downloaded media
(`/data/downloads/<username>/`) across redeploys. Without it both are lost on every redeploy.

## 3. Memory

Chromium needs room. With the manager's default `CONTAINER_MEMORY_MB=512` the browser can be
killed on heavy pages; 1024 is safer. That cap is global in the manager (it applies to every
installation), so raise it there if you see crashes. The browser is closed after
`BROWSER_IDLE_CLOSE_MS` of inactivity to give the memory back.

## 4. Connect a client

Use the URL and bearer token the panel shows (`https://<your-domain>/mcp/<slug>`). Call
`ig_session_status` first: it should answer `loggedIn: true` and the account's username.

## Getting downloaded files

`ig_download_post_media` returns images inline (up to `MAX_INLINE_MB`) and, with
`inline_videos: true`, videos as base64 resources. Everything is also written to the host
volume, so bulk downloads (`ig_download_profile_media`) are read from there:
`<host dir>/downloads/<username>/<shortcode>_<n>.jpg|mp4` (`_cover` for video covers). Only
`/mcp` is proxied by the manager, so the server cannot serve files over HTTP.
