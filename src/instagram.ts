import fs from "node:fs";
import path from "node:path";
import { config } from "./config.js";
import { InstagramError, type InstagramSession } from "./browser.js";

const SHORTCODE_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

/** Instagram shortcodes are the media pk written in base64 (URL alphabet). */
export function shortcodeToPk(shortcode: string): string {
  // Private-post shortcodes carry extra characters after the first 11; only those encode the pk.
  const code = shortcode.length > 11 ? shortcode.slice(0, 11) : shortcode;
  let pk = 0n;
  for (const char of code) {
    const index = SHORTCODE_ALPHABET.indexOf(char);
    if (index < 0) throw new InstagramError(`Invalid shortcode "${shortcode}"`);
    pk = pk * 64n + BigInt(index);
  }
  return pk.toString();
}

export function pkToShortcode(pk: string): string {
  let n = BigInt(pk.split("_")[0]);
  let code = "";
  while (n > 0n) {
    code = SHORTCODE_ALPHABET[Number(n % 64n)] + code;
    n /= 64n;
  }
  return code || "A";
}

/** Accepts a post/reel URL, a shortcode or a numeric media id and returns the media pk. */
export function parsePostRef(ref: string): string {
  const value = ref.trim();
  const urlMatch = value.match(/instagram\.com\/(?:[\w.]+\/)?(?:p|reel|reels|tv)\/([A-Za-z0-9_-]+)/);
  if (urlMatch) return shortcodeToPk(urlMatch[1]);
  if (/^\d+(_\d+)?$/.test(value)) return value.split("_")[0];
  if (/^[A-Za-z0-9_-]{5,}$/.test(value)) return shortcodeToPk(value);
  throw new InstagramError(`Cannot read a post from "${ref}": pass a post/reel URL, a shortcode or a media id.`);
}

export function normalizeUsername(input: string): string {
  const value = input.trim();
  const urlMatch = value.match(/instagram\.com\/([A-Za-z0-9._]+)/);
  const username = (urlMatch ? urlMatch[1] : value).replace(/^@/, "");
  if (!/^[A-Za-z0-9._]{1,30}$/.test(username)) throw new InstagramError(`"${input}" is not a valid Instagram username.`);
  return username.toLowerCase();
}

function isoDate(unixSeconds: unknown): string | null {
  return typeof unixSeconds === "number" ? new Date(unixSeconds * 1000).toISOString() : null;
}

function largestImage(item: any): { url: string; width: number; height: number } | null {
  const candidates: any[] = item?.image_versions2?.candidates ?? [];
  if (candidates.length === 0) return null;
  const best = candidates.reduce((a, b) => ((b.width ?? 0) > (a.width ?? 0) ? b : a));
  return { url: best.url, width: best.width, height: best.height };
}

export interface MediaResource {
  index: number;
  type: "image" | "video";
  url: string;
  width?: number;
  height?: number;
  // For videos: the cover image.
  coverUrl?: string;
}

function mediaResources(item: any): MediaResource[] {
  const children: any[] = item.media_type === 8 && Array.isArray(item.carousel_media) ? item.carousel_media : [item];
  return children.map((child, index) => {
    const image = largestImage(child);
    const video = child.video_versions?.[0];
    if (video?.url) {
      return { index, type: "video", url: video.url, width: video.width, height: video.height, coverUrl: image?.url };
    }
    return { index, type: "image", url: image?.url ?? "", width: image?.width, height: image?.height };
  });
}

export function isReel(item: any): boolean {
  return item.product_type === "clips";
}

export function mediaKind(item: any): "image" | "video" | "carousel" | "reel" {
  if (isReel(item)) return "reel";
  if (item.media_type === 8) return "carousel";
  if (item.media_type === 2) return "video";
  return "image";
}

export function normalizeMedia(item: any) {
  const code = item.code ?? pkToShortcode(String(item.pk));
  return {
    id: String(item.pk ?? item.id).split("_")[0],
    shortcode: code,
    url: `https://www.instagram.com/${isReel(item) ? "reel" : "p"}/${code}/`,
    kind: mediaKind(item),
    owner: item.user?.username ?? item.owner?.username ?? null,
    takenAt: isoDate(item.taken_at),
    caption: item.caption?.text ?? null,
    likeCount: item.like_count ?? null,
    likesHidden: Boolean(item.like_and_view_counts_disabled),
    commentCount: item.comment_count ?? null,
    commentsDisabled: Boolean(item.comments_disabled),
    playCount: item.ig_play_count ?? item.play_count ?? null,
    viewCount: item.view_count ?? null,
    location: item.location?.name ?? null,
    media: mediaResources(item),
  };
}

export type NormalizedMedia = ReturnType<typeof normalizeMedia>;

function normalizeUserSummary(user: any) {
  return {
    id: String(user.pk ?? user.id ?? user.pk_id),
    username: user.username,
    fullName: user.full_name ?? null,
    isVerified: Boolean(user.is_verified),
    isPrivate: Boolean(user.is_private),
    profilePicUrl: user.profile_pic_url ?? null,
  };
}

export async function searchProfiles(ig: InstagramSession, query: string, limit: number) {
  const params = new URLSearchParams({ context: "blended", query, include_reel: "false", search_surface: "web_top_search" });
  const body = await ig.api(`/api/v1/web/search/topsearch/?${params}`);
  const users: any[] = (body.users ?? []).map((entry: any) => entry.user ?? entry);
  return users.slice(0, limit).map(normalizeUserSummary);
}

async function rawProfile(ig: InstagramSession, username: string): Promise<any> {
  const body = await ig.api(`/api/v1/users/web_profile_info/?username=${encodeURIComponent(username)}`);
  const user = body?.data?.user;
  if (!user) throw new InstagramError(`Profile "${username}" not found.`, 404);
  return user;
}

export async function getProfile(ig: InstagramSession, usernameInput: string) {
  const user = await rawProfile(ig, normalizeUsername(usernameInput));
  return {
    id: String(user.id),
    username: user.username,
    fullName: user.full_name || null,
    biography: user.biography || null,
    externalUrl: user.external_url || null,
    category: user.category_name || null,
    isPrivate: Boolean(user.is_private),
    isVerified: Boolean(user.is_verified),
    isBusiness: Boolean(user.is_business_account),
    followers: user.edge_followed_by?.count ?? null,
    following: user.edge_follow?.count ?? null,
    postCount: user.edge_owner_to_timeline_media?.count ?? null,
    profilePicUrl: user.profile_pic_url_hd || user.profile_pic_url || null,
    followedByViewer: Boolean(user.followed_by_viewer),
  };
}

export async function resolveUserId(ig: InstagramSession, usernameInput: string): Promise<string> {
  const user = await rawProfile(ig, normalizeUsername(usernameInput));
  if (user.is_private && !user.followed_by_viewer) {
    throw new InstagramError(`@${user.username} is private and the logged-in account does not follow it.`, 403);
  }
  return String(user.id);
}

export interface Page<T> {
  items: T[];
  nextCursor: string | null;
}

/** Posts of a profile, newest first (includes reels shared to the grid). */
export async function listPosts(ig: InstagramSession, username: string, limit: number, cursor?: string): Promise<Page<NormalizedMedia>> {
  const userId = await resolveUserId(ig, username);
  const items: NormalizedMedia[] = [];
  let maxId = cursor;
  let more = true;
  while (items.length < limit && more) {
    const params = new URLSearchParams({ count: String(Math.min(33, limit - items.length)) });
    if (maxId) params.set("max_id", maxId);
    const body = await ig.api(`/api/v1/feed/user/${userId}/?${params}`);
    for (const item of body.items ?? []) items.push(normalizeMedia(item));
    more = Boolean(body.more_available && body.next_max_id);
    maxId = body.next_max_id;
  }
  return { items: items.slice(0, limit), nextCursor: more ? (maxId ?? null) : null };
}

/** Reels of a profile, from the reels tab; falls back to filtering the post feed. */
export async function listReels(ig: InstagramSession, username: string, limit: number, cursor?: string): Promise<Page<NormalizedMedia>> {
  const userId = await resolveUserId(ig, username);
  const items: NormalizedMedia[] = [];
  let maxId = cursor;
  let more = true;
  try {
    while (items.length < limit && more) {
      const form: Record<string, string> = {
        target_user_id: userId,
        page_size: String(Math.min(12, limit - items.length)),
        include_feed_video: "true",
      };
      if (maxId) form.max_id = maxId;
      const body = await ig.api("/api/v1/clips/user/", { method: "POST", form });
      for (const entry of body.items ?? []) items.push(normalizeMedia(entry.media ?? entry));
      more = Boolean(body.paging_info?.more_available && body.paging_info?.max_id);
      maxId = body.paging_info?.max_id;
    }
    return { items: items.slice(0, limit), nextCursor: more ? (maxId ?? null) : null };
  } catch (err) {
    if (err instanceof InstagramError && (err.status === 429 || err.status === 403)) throw err;
    if (items.length > 0) return { items, nextCursor: more ? (maxId ?? null) : null };
    console.error(`[instagram] reels endpoint failed (${(err as Error).message}), filtering the post feed instead`);
  }

  // Fallback: walk the post feed (bounded to 10 pages) and keep the reels.
  const reels: NormalizedMedia[] = [];
  let feedCursor = cursor;
  for (let pageNo = 0; pageNo < 10 && reels.length < limit; pageNo += 1) {
    const page = await listPosts(ig, username, 33, feedCursor);
    reels.push(...page.items.filter((m) => m.kind === "reel"));
    feedCursor = page.nextCursor ?? undefined;
    if (!feedCursor) break;
  }
  return { items: reels.slice(0, limit), nextCursor: feedCursor ?? null };
}

async function rawMedia(ig: InstagramSession, postRef: string): Promise<any> {
  const pk = parsePostRef(postRef);
  const body = await ig.api(`/api/v1/media/${pk}/info/`);
  const item = body.items?.[0];
  if (!item) throw new InstagramError("Post not found.", 404);
  return item;
}

export async function getPost(ig: InstagramSession, postRef: string): Promise<NormalizedMedia> {
  return normalizeMedia(await rawMedia(ig, postRef));
}

export async function getComments(ig: InstagramSession, postRef: string, limit: number, cursor?: string) {
  const pk = parsePostRef(postRef);
  const comments: any[] = [];
  let minId = cursor;
  let more = true;
  let total: number | null = null;
  while (comments.length < limit && more) {
    const params = new URLSearchParams({ can_support_threading: "true", permalink_enabled: "false" });
    if (minId) params.set("min_id", minId);
    const body = await ig.api(`/api/v1/media/${pk}/comments/?${params}`);
    total = body.comment_count ?? total;
    for (const c of body.comments ?? []) {
      comments.push({
        id: String(c.pk),
        username: c.user?.username ?? null,
        text: c.text,
        createdAt: isoDate(c.created_at),
        likeCount: c.comment_like_count ?? 0,
        replyCount: c.child_comment_count ?? 0,
      });
    }
    const next = body.next_min_id ?? body.next_max_id;
    more = Boolean(next) && (body.has_more_headload_comments || body.has_more_comments || Boolean(body.next_min_id));
    minId = next;
  }
  return { totalComments: total, items: comments.slice(0, limit), nextCursor: more ? (minId ?? null) : null };
}

export async function getLikers(ig: InstagramSession, postRef: string, limit: number) {
  const item = await rawMedia(ig, postRef);
  const body = await ig.api(`/api/v1/media/${item.pk}/likers/`);
  const users: any[] = body.users ?? [];
  return {
    likeCount: item.like_count ?? null,
    likesHidden: Boolean(item.like_and_view_counts_disabled),
    // Instagram only returns a sample of likers (usually the most recent ~100-1000).
    returnedLikers: Math.min(users.length, limit),
    likers: users.slice(0, limit).map(normalizeUserSummary),
  };
}

const EXTENSIONS: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/heic": "heic",
  "video/mp4": "mp4",
};

export type DownloadKind = "all" | "images" | "videos";

export interface DownloadedFile {
  shortcode: string;
  index: number;
  type: "image" | "video" | "cover";
  path: string;
  bytes: number;
  mimeType: string;
  sourceUrl: string;
  data?: Buffer;
}

function safeName(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]/g, "_");
}

/**
 * Downloads the media of one post/reel to DATA_DIR/downloads/<owner>/. Videos also get their
 * cover image when images are requested. `keepData` keeps the bytes for inline MCP content.
 */
export async function downloadMedia(
  ig: InstagramSession,
  media: NormalizedMedia,
  kind: DownloadKind,
  keepData: boolean,
): Promise<DownloadedFile[]> {
  const owner = safeName(media.owner ?? "unknown");
  const dir = path.join(config.downloadsDir, owner);
  fs.mkdirSync(dir, { recursive: true });

  const jobs: Array<{ type: DownloadedFile["type"]; index: number; url: string }> = [];
  for (const res of media.media) {
    if (!res.url) continue;
    if (res.type === "video") {
      if (kind !== "images") jobs.push({ type: "video", index: res.index, url: res.url });
      if (kind !== "videos" && res.coverUrl) jobs.push({ type: "cover", index: res.index, url: res.coverUrl });
    } else if (kind !== "videos") {
      jobs.push({ type: "image", index: res.index, url: res.url });
    }
  }

  const files: DownloadedFile[] = [];
  for (const job of jobs) {
    const { data, contentType } = await ig.download(job.url);
    const mimeType = contentType.split(";")[0].trim();
    const ext = EXTENSIONS[mimeType] ?? (job.type === "video" ? "mp4" : "jpg");
    const suffix = job.type === "cover" ? "_cover" : "";
    const filePath = path.join(dir, `${safeName(media.shortcode)}_${job.index + 1}${suffix}.${ext}`);
    fs.writeFileSync(filePath, data);
    files.push({
      shortcode: media.shortcode,
      index: job.index,
      type: job.type,
      path: filePath,
      bytes: data.length,
      mimeType,
      sourceUrl: job.url,
      ...(keepData ? { data } : {}),
    });
  }
  return files;
}

export async function downloadPost(ig: InstagramSession, postRef: string, kind: DownloadKind, keepData: boolean) {
  const post = normalizeMedia(await rawMedia(ig, postRef));
  return { post, files: await downloadMedia(ig, post, kind, keepData) };
}
