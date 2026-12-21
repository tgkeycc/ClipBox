export type Platform =
  | "wechat"
  | "xhs"
  | "zhihu"
  | "x"
  | "douyin"
  | "bilibili"
  | "web"
  | "image"
  | "text";

export interface ParsedShare {
  url: string | null;
  title: string;
  note: string;
  platform: Platform;
}

const URL_REGEX = /https?:\/\/[^\s"'<>\]）】]+/i;

function cleanUrl(raw: string): string {
  // Trim trailing punctuation commonly attached by Chinese share templates
  return raw.replace(/[，。！？；：、,.!?;:）】\]]+$/g, "").trim();
}

function isBlockedHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (
    !host ||
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host === "::1" ||
    host === "0.0.0.0" ||
    host.startsWith("fe80:") ||
    host.startsWith("fc") ||
    host.startsWith("fd")
  ) {
    return true;
  }

  // Check IPv4 private / loopback / link-local ranges
  const ipv4Match = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4Match) {
    const [, a, b] = ipv4Match.map(Number);
    if (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127)
    ) {
      return true;
    }
  }
  return false;
}

export function detectImageMimeFromBytes(bytes: Uint8Array): string | null {
  if (bytes.byteLength < 12) return null;
  // JPEG: FF D8 FF
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return "image/png";
  }
  // GIF87a / GIF89a
  if (
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  ) {
    return "image/gif";
  }
  // WEBP: RIFF....WEBP
  if (
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return "image/webp";
  }
  // ISO BMFF (ftyp at offset 4..7): ONLY allow AVIF (avif / avis), reject MP4/MOV/HEIC
  if (bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70) {
    const brand = String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11]);
    if (brand === "avif" || brand === "avis") {
      return "image/avif";
    }
    return null;
  }
  return null;
}

export function sanitizeHttpUrl(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const cleaned = cleanUrl(raw);
  if (!cleaned) return null;
  try {
    const parsed = new URL(cleaned);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    if (isBlockedHost(parsed.hostname)) {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

const TRACKING_PARAMS = new Set([
  "fbclid",
  "gclid",
  "msclkid",
  "mc_cid",
  "mc_eid",
  "xsec_token",
  "xsec_source",
  "share_source",
  "app_platform",
  "app_version",
  "share_from_user_hidden",
  "xhsshare",
  "spm_id_from",
  "vd_source",
  "share_medium",
  "share_plat",
  "share_tag",
  "from",
  "isappinstalled",
  "chksm",
  "scene",
]);

const X_TRACKING_PARAMS = new Set(["s", "t", "a"]);

export function normalizeUrlForDedup(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    u.hash = "";
    const host = u.hostname.toLowerCase();
    const isXHost = host === "x.com" || host.endsWith(".x.com") || host.includes("twitter.com");
    const kept: Array<[string, string]> = [];
    for (const [k, v] of u.searchParams.entries()) {
      const lower = k.toLowerCase();
      if (
        lower.startsWith("utm_") ||
        TRACKING_PARAMS.has(lower) ||
        (isXHost && X_TRACKING_PARAMS.has(lower))
      ) {
        continue;
      }
      kept.push([k, v]);
    }
    kept.sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]));
    const search = kept.length ? `?${new URLSearchParams(kept).toString()}` : "";
    const pathname = u.pathname.replace(/\/+$/, "") || "/";
    return `${u.protocol}//${host}${pathname}${search}`;
  } catch {
    return rawUrl.trim();
  }
}

export function detectPlatform(url: string | null, hasImage: boolean): Platform {
  if (!url) {
    return hasImage ? "image" : "text";
  }

  try {
    const host = new URL(url).hostname.toLowerCase();
    if (host.includes("mp.weixin.qq.com") || host.includes("weixin.qq.com")) {
      return "wechat";
    }
    if (host.includes("xiaohongshu.com") || host.includes("xhslink.com")) {
      return "xhs";
    }
    if (host.includes("zhihu.com") || host.includes("zhuanlan.zhihu.com")) {
      return "zhihu";
    }
    if (
      host === "x.com" ||
      host.endsWith(".x.com") ||
      host.includes("twitter.com") ||
      host.includes("fxtwitter.com") ||
      host.includes("vxtwitter.com")
    ) {
      return "x";
    }
    if (host.includes("douyin.com") || host.includes("iesdouyin.com")) {
      return "douyin";
    }
    if (host.includes("bilibili.com") || host.includes("b23.tv")) {
      return "bilibili";
    }
    return "web";
  } catch {
    return hasImage ? "image" : "text";
  }
}

function cleanShareNoise(text: string): string {
  return text
    .replace(/复制本条信息.*?打开小红书.*?$/gim, "")
    .replace(/复制此链接，打开抖音搜索.*?$/gim, "")
    .replace(/长按复制此条消息.*?$/gim, "")
    .replace(/【小红书】/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function parseShareInput(input: {
  url?: string;
  text?: string;
  title?: string;
  note?: string;
  hasImage: boolean;
}): ParsedShare {
  const rawText = (input.text ?? "").trim();
  const explicitUrl = (input.url ?? "").trim();

  let extractedUrl: string | null = null;
  if (explicitUrl) {
    const match = explicitUrl.match(URL_REGEX);
    extractedUrl = sanitizeHttpUrl(match ? match[0] : explicitUrl);
  } else if (rawText) {
    const match = rawText.match(URL_REGEX);
    if (match) {
      extractedUrl = sanitizeHttpUrl(match[0]);
    }
  }

  let remainder = rawText;
  if (extractedUrl && remainder) {
    remainder = cleanShareNoise(remainder.replace(extractedUrl, "").trim());
  }

  let title = (input.title ?? "").trim();
  let note = (input.note ?? "").trim();

  if (!title && remainder) {
    if (remainder.length <= 90) {
      title = remainder;
    } else {
      title = `${remainder.slice(0, 80)}…`;
      note = note ? `${note}\n${remainder}` : remainder;
    }
  }

  if (!title) {
    if (input.hasImage) {
      title = "手机截图";
    } else if (extractedUrl) {
      try {
        const parsed = new URL(extractedUrl);
        title = parsed.hostname.replace(/^www\./, "");
      } catch {
        title = extractedUrl;
      }
    } else {
      title = "未命名收藏";
    }
  }

  const platform = detectPlatform(extractedUrl, input.hasImage);

  return {
    url: extractedUrl,
    title,
    note,
    platform,
  };
}

function decodeHtmlEntities(str: string): string {
  return str
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const MAX_PAGE_SCAN_BYTES = 98_304; // 96 KB bounded stream read

export interface PageMetadata {
  title: string | null;
  excerpt: string;
  coverUrl: string;
}

function resolveCoverUrl(raw: string | undefined | null, baseUrl: string): string {
  if (!raw) return "";
  const cleaned = decodeHtmlEntities(raw).trim();
  if (!cleaned || cleaned.startsWith("data:")) return "";
  try {
    const resolved = new URL(cleaned, baseUrl);
    if (resolved.protocol !== "http:" && resolved.protocol !== "https:") return "";
    if (isBlockedHost(resolved.hostname)) return "";
    return resolved.toString();
  } catch {
    return "";
  }
}

function extractPlainTextExcerpt(html: string): string {
  const withoutScripts = html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ");

  const bodyMatch = withoutScripts.match(/<body[^>]*>([\s\S]*)/i);
  const bodyHtml = bodyMatch ? bodyMatch[1] : withoutScripts;
  const text = decodeHtmlEntities(bodyHtml.replace(/<[^>]+>/g, " "));
  return text.slice(0, 2400);
}

async function fetchTweetMetadata(url: string): Promise<PageMetadata | null> {
  const match = url.match(
    /^https?:\/\/(?:www\.|mobile\.)?(?:x\.com|twitter\.com|fxtwitter\.com|vxtwitter\.com)\/([^/?#]+)\/status\/(\d+)/i
  );
  if (!match) return null;

  const [, user, tweetId] = match;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 4500);

  try {
    const res = await fetch(`https://api.fxtwitter.com/${user}/status/${tweetId}`, {
      signal: controller.signal,
      headers: {
        "User-Agent": "ClipBox/1.0",
        Accept: "application/json",
      },
    });
    if (!res.ok) return null;

    const data = (await res.json()) as {
      tweet?: {
        text?: string;
        author?: { name?: string; screen_name?: string; avatar_url?: string };
        quote?: { text?: string; author?: { name?: string; screen_name?: string } };
        media?: {
          photos?: Array<{ url?: string }>;
          videos?: Array<{ thumbnail_url?: string }>;
        };
      };
    };
    const tweet = data.tweet;
    if (!tweet) return null;

    const authorName = tweet.author?.name || tweet.author?.screen_name || user;
    const tweetText = (tweet.text || "").trim();
    const quoteText = tweet.quote?.text
      ? `\n引用 @${tweet.quote.author?.screen_name || ""}：${tweet.quote.text.trim()}`
      : "";

    const firstLine = tweetText.split(/\r?\n/)[0]?.trim() || "";
    const title = firstLine
      ? `${authorName}: ${firstLine.slice(0, 70)}${firstLine.length > 70 ? "…" : ""}`
      : `${authorName} 的 X 帖子`;

    const coverUrl =
      resolveCoverUrl(tweet.media?.photos?.[0]?.url, url) ||
      resolveCoverUrl(tweet.media?.videos?.[0]?.thumbnail_url, url) ||
      "";

    return {
      title,
      excerpt: `作者：${authorName} (@${tweet.author?.screen_name || user})\n正文：${tweetText}${quoteText}`.slice(
        0,
        2400
      ),
      coverUrl,
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

function isBlockedPageText(text: string): boolean {
  const lower = text.toLowerCase();
  return (
    lower.includes("javascript is not available") ||
    lower.includes("please enable javascript") ||
    lower.includes("javascript is disabled in this browser")
  );
}

export async function fetchPageMetadata(url: string): Promise<PageMetadata> {
  const tweetMeta = await fetchTweetMetadata(url);
  if (tweetMeta) {
    return tweetMeta;
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 4500);

  try {
    const response = await fetch(url, {
      method: "GET",
      redirect: "follow",
      signal: controller.signal,
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
        Accept: "text/html,application/xhtml+xml",
      },
    });

    if (!response.ok || !response.body) {
      return { title: null, excerpt: "", coverUrl: "" };
    }

    const contentType = response.headers.get("content-type") ?? "";
    if (!contentType.toLowerCase().includes("text/html")) {
      await response.body.cancel();
      return { title: null, excerpt: "", coverUrl: "" };
    }

    // Bounded stream read (at most 96 KB) to avoid buffering huge HTML pages
    const reader = response.body.getReader();
    const decoder = new TextDecoder("utf-8", { fatal: false });
    let html = "";
    let totalBytes = 0;

    while (totalBytes < MAX_PAGE_SCAN_BYTES) {
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      html += decoder.decode(value, { stream: true });
    }
    await reader.cancel();

    let title: string | null = null;
    const ogMatch =
      html.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i) ??
      html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:title["']/i);
    if (ogMatch?.[1]) {
      const cleaned = decodeHtmlEntities(ogMatch[1]);
      if (cleaned.length >= 2) title = cleaned.slice(0, 160);
    }

    if (!title) {
      const titleMatch = html.match(/<title[^>]*>([^<]+)<\/title>/i);
      if (titleMatch?.[1]) {
        const cleaned = decodeHtmlEntities(titleMatch[1]);
        if (cleaned.length >= 2) title = cleaned.slice(0, 160);
      }
    }

    const descMatch =
      html.match(/<meta[^>]+property=["']og:description["'][^>]+content=["']([^"']+)["']/i) ??
      html.match(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']+)["']/i);
    const metaDesc = descMatch?.[1] ? decodeHtmlEntities(descMatch[1]) : "";
    const coverMatch =
      html.match(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i) ??
      html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:image["']/i) ??
      html.match(/<meta[^>]+name=["']twitter:image["'][^>]+content=["']([^"']+)["']/i) ??
      html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+name=["']twitter:image["']/i) ??
      html.match(/var\s+msg_cdn_url\s*=\s*["']([^"']+)["']/i);
    const coverUrl = resolveCoverUrl(coverMatch?.[1], response.url || url);

    const bodyExcerpt = extractPlainTextExcerpt(html);
    const combined = [metaDesc, bodyExcerpt].filter(Boolean).join("\n").slice(0, 2400);
    const excerpt = isBlockedPageText(combined) ? "" : combined;

    return { title, excerpt, coverUrl };
  } catch {
    return { title: null, excerpt: "", coverUrl: "" };
  } finally {
    clearTimeout(timeout);
  }
}
