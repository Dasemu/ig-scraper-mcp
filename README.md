# ig-scraper-mcp

MCP server that scrapes Instagram through a stealth Chromium (Playwright +
`puppeteer-extra-plugin-stealth`). Built to be installed with
[remote-mcp-manager](https://github.com/Dasemu/remote-mcp-manager): Streamable HTTP on `/mcp`,
port from `PORT`, built by Nixpacks with no Dockerfile.

## Tools

| Tool | What it does |
|---|---|
| `ig_session_status` | Whether the browser has a logged-in Instagram session, and as whom |
| `ig_set_session` | Switch to another Instagram session (`sessionid` cookie); checked, rolled back if rejected |
| `ig_search_profiles` | Search accounts by name/username |
| `ig_get_profile` | Bio, followers, following, post count, private/verified |
| `ig_list_posts` | A profile's posts with caption, date, likes, comments, views, media URLs (paginated) |
| `ig_list_reels` | A profile's reels with plays, likes, comments, covers (paginated; video URL via `ig_get_post`) |
| `ig_get_post` | One post/reel by URL, shortcode or id |
| `ig_get_comments` | Comments of a post/reel (paginated) |
| `ig_get_likes` | Like count and the accounts that liked a post/reel |
| `ig_download_post_media` | Download the images/videos of a post, carousel or reel (images returned inline) |
| `ig_download_profile_media` | Bulk-download the latest posts or reels of a profile to disk |

## Quick start

Install it in remote-mcp-manager from this repo's URL, set `IG_SESSION_ID`, mount a host
volume on `/data`, and deploy. Full steps in [docs/install.md](docs/install.md).

Local run:

```sh
npm install
npx playwright install chromium
IG_SESSION_ID=... DATA_DIR=./data npm run dev   # MCP endpoint: http://localhost:8080/mcp
```

Configuration: [.env.example](.env.example). How it works and its limits: [docs/how-it-works.md](docs/how-it-works.md).

## Tests

```sh
npm test
```

Use it only on data you are allowed to collect: scraping goes against Instagram's terms of use,
and the account you use can be restricted or banned.
