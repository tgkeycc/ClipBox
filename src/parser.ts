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

const URL_REGEX = /https?:\/\/[^\s"'<>\]）（“”‘’「」『』《》【】]+/i;

const SHORT_LINK_HOSTS = new Set([
  "xhslink.com",
  "b23.tv",
  "v.douyin.com",
  "iesdouyin.com",
  "t.co",
  "dwz.cn",
  "url.cn",
]);

function cleanUrl(raw: string): string {
  // Trim trailing punctuation commonly attached by Chinese share templates
  return raw.replace(/[，。！？；：、,.!?;:）】\]”’」』》]+$/g, "").trim();
}

export function isBlockedHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (
    !host ||
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal")
  ) {
    return true;
  }

  // IPv6 private / loopback / IPv4-mapped / link-local / ULA / multicast / NAT64 / 6to4 / doc ranges
  if (host.includes(":")) {
    if (
      host === "::" ||
      host === "::1" ||
      host.startsWith("::ffff:") ||
      /^fe[89ab][0-9a-f]:/.test(host) ||
      /^f[cd][0-9a-f]{2}:/.test(host) ||
      host.startsWith("ff") ||
      host === "2001:db8" ||
      host.startsWith("2001:db8:") ||
      host.startsWith("2002:") ||
      host.startsWith("64:ff9b:") ||
      host.startsWith("100::")
    ) {
      return true;
    }
    return false;
  }

  // Check IPv4 private / loopback / link-local / CGNAT / benchmarking / multicast / reserved ranges
  const ipv4Match = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4Match) {
    const [, a, b, c] = ipv4Match.map(Number);
    if (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 0 && (c === 0 || c === 2)) ||
      (a === 192 && b === 168) ||
      (a === 198 && (b === 18 || b === 19)) ||
      (a === 198 && b === 51 && c === 100) ||
      (a === 203 && b === 0 && c === 113) ||
      a >= 224
    ) {
      return true;
    }
  }
  return false;
}

export function normalizeClientIp(rawIp: string | null | undefined): string {
  const ip = (rawIp || "").trim().toLowerCase();
  if (!ip) return "local";

  // Unwrap IPv4-mapped IPv6 e.g. ::ffff:1.2.3.4
  if (ip.startsWith("::ffff:") && ip.includes(".")) {
    return ip.slice(7).slice(0, 64);
  }

  // Plain IPv4
  if (!ip.includes(":")) {
    return ip.slice(0, 64);
  }

  // Normalize IPv6 to /64 subnet prefix (first 4 hextets) so rotating /64 addresses cannot bypass rate limits
  const zoneStripped = ip.split("%")[0];
  const halves = zoneStripped.split("::");
  if (halves.length > 2) return zoneStripped.slice(0, 64);

  const left = halves[0] ? halves[0].split(":").filter(Boolean) : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":").filter(Boolean) : [];

  // Handle trailing dotted IPv4 in last group if present
  if (right.length > 0 && right[right.length - 1].includes(".")) {
    right.pop();
    right.push("0", "0");
  } else if (halves.length === 1 && left.length > 0 && left[left.length - 1].includes(".")) {
    left.pop();
    left.push("0", "0");
  }

  const missing = Math.max(0, 8 - (left.length + right.length));
  const full = [
    ...left,
    ...Array.from({ length: missing }, () => "0"),
    ...right,
  ].slice(0, 8);

  if (full.length < 4) return zoneStripped.slice(0, 64);
  const prefix64 = full
    .slice(0, 4)
    .map((h) => h.padStart(4, "0"))
    .join(":");
  return `${prefix64}::/64`;
}

export function isHeicBytes(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 12) return false;
  if (bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70) {
    const brand = String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11]).toLowerCase();
    return (
      brand === "heic" ||
      brand === "heix" ||
      brand === "hevc" ||
      brand === "hevx" ||
      brand === "mif1" ||
      brand === "msf1"
    );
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
  if (!cleaned || cleaned.length > 2048) return null;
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

/**
 * Follows HTTP redirects manually while validating every hop against SSRF (isBlockedHost)
 * and http/https protocol rules.
 */
export async function safeFetch(
  initialUrl: string,
  init: RequestInit & { signal?: AbortSignal },
  maxRedirects = 3
): Promise<{ response: Response; finalUrl: string } | null> {
  let currentUrl = sanitizeHttpUrl(initialUrl);
  if (!currentUrl) return null;

  for (let hop = 0; hop <= maxRedirects; hop++) {
    const res = await fetch(currentUrl, {
      ...init,
      redirect: "manual",
    });

    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get("location");
      await res.body?.cancel();
      if (!location || hop === maxRedirects) {
        return null;
      }
      let nextCandidate: string;
      try {
        nextCandidate = new URL(location, currentUrl).toString();
      } catch {
        return null;
      }
      const safeNext = sanitizeHttpUrl(nextCandidate);
      if (!safeNext) {
        return null;
      }
      currentUrl = safeNext;
      continue;
    }

    return { response: res, finalUrl: currentUrl };
  }

  return null;
}

/**
 * Fast, header-only expansion for known short-link hosts (xhslink.com, b23.tv, v.douyin.com, t.co)
 * without downloading the target HTML body. Falls back to original URL on timeout or block.
 */
export async function expandShortUrl(url: string): Promise<string> {
  let host = "";
  try {
    host = new URL(url).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return url;
  }
  if (!SHORT_LINK_HOSTS.has(host)) {
    return url;
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 2000);
  let currentUrl = url;

  try {
    for (let hop = 0; hop < 3; hop++) {
      const res = await fetch(currentUrl, {
        method: "GET",
        redirect: "manual",
        signal: controller.signal,
        headers: {
          "User-Agent":
            "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148",
          Accept: "text/html,application/xhtml+xml,*/*;q=0.8",
        },
      });
      await res.body?.cancel();
      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get("location");
        if (!loc) break;
        const candidate = new URL(loc, currentUrl).toString();
        const safeNext = sanitizeHttpUrl(candidate);
        if (!safeNext) break;
        currentUrl = safeNext;
        const nextHost = new URL(currentUrl).hostname.toLowerCase().replace(/^www\./, "");
        if (!SHORT_LINK_HOSTS.has(nextHost)) {
          break;
        }
        continue;
      }
      break;
    }
    return currentUrl;
  } catch {
    return currentUrl;
  } finally {
    clearTimeout(timeout);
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
  "exsource",
  "share_source",
  "app_platform",
  "app_version",
  "share_from_user_hidden",
  "xhsshare",
  "apptime",
  "shareredid",
  "author_share",
  "spm_id_from",
  "spmid",
  "from_spmid",
  "share_from",
  "buvid",
  "bbid",
  "is_story_h5",
  "plat_id",
  "vd_source",
  "share_medium",
  "share_plat",
  "share_tag",
  "share_session_id",
  "unique_k",
  "from",
  "isappinstalled",
  "chksm",
  "scene",
  "iid",
  "did",
  "u_code",
  "from_ssr",
  "from_aid",
  "share_app_name",
]);

const TRACKING_PARAMS_LOWER = new Set(Array.from(TRACKING_PARAMS, (p) => p.toLowerCase()));
const X_TRACKING_PARAMS = new Set(["s", "t", "a"]);
const VIDEO_SHORTLINK_TRACKING_PARAMS = new Set(["timestamp", "ts", "_d", "sec_uid", "up_id", "mid"]);

export function normalizeUrlForDedup(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    u.hash = "";
    let host = u.hostname.toLowerCase();
    let pathname = u.pathname.replace(/\/+$/, "") || "/";

    if (
      host === "twitter.com" ||
      host === "www.twitter.com" ||
      host === "mobile.twitter.com" ||
      host === "www.x.com" ||
      host === "mobile.x.com" ||
      host === "fxtwitter.com" ||
      host === "vxtwitter.com"
    ) {
      host = "x.com";
    } else if (host === "www.iesdouyin.com" || host === "iesdouyin.com") {
      const m = pathname.match(/^\/share\/(video|note)\/(\d+)/);
      if (m) {
        host = "www.douyin.com";
        pathname = `/${m[1]}/${m[2]}`;
      }
    } else if (host.endsWith("xiaohongshu.com")) {
      pathname = pathname.replace(/^\/discovery\/item\//, "/explore/");
    }

    const isXHost = host === "x.com" || host.endsWith(".x.com");
    const isBiliOrDouyin = host.includes("bilibili.com") || host.includes("douyin.com");

    const kept: Array<[string, string]> = [];
    for (const [k, v] of u.searchParams.entries()) {
      const lower = k.toLowerCase();
      if (
        lower.startsWith("utm_") ||
        TRACKING_PARAMS_LOWER.has(lower) ||
        (isXHost && X_TRACKING_PARAMS.has(lower)) ||
        (isBiliOrDouyin && VIDEO_SHORTLINK_TRACKING_PARAMS.has(lower))
      ) {
        continue;
      }
      kept.push([k, v]);
    }
    kept.sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]));
    const search = kept.length ? `?${new URLSearchParams(kept).toString()}` : "";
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
  let cleaned = text
    .replace(/复制本条信息.*?打开小红书.*?$/gim, "")
    .replace(/复制此链接，打开抖音搜索.*?$/gim, "")
    .replace(/长按复制此条消息.*?$/gim, "")
    .replace(/【小红书】/g, "")
    .replace(/[\p{Emoji_Presentation}\p{Extended_Pictographic}]\s*[A-Za-z0-9_-]{6,32}\s*[\p{Emoji_Presentation}\p{Extended_Pictographic}]/gu, "")
    .replace(/^\d{1,3}\s+(?=【)/, "")
    .replace(/\s*\|\s*小红书\s*-\s*你的生活兴趣社区/g, "")
    .replace(/\s+/g, " ")
    .trim();

  if (cleaned.startsWith("【") && cleaned.endsWith("】") && cleaned.length > 2) {
    cleaned = cleaned.slice(1, -1).trim();
  }
  return cleaned;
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
    const rawMatch = rawText.match(URL_REGEX)?.[0] ?? extractedUrl;
    remainder = cleanShareNoise(remainder.replace(rawMatch, "").trim());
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
    title: title.slice(0, 300),
    note: note.slice(0, 10_000),
    platform,
  };
}

function decodeHtmlEntities(str: string): string {
  return str
    .replace(/&#(\d+);/g, (m, dec) => {
      const cp = Number(dec);
      return Number.isInteger(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
    })
    .replace(/&#x([0-9a-f]+);/gi, (m, hex) => {
      const cp = parseInt(hex, 16);
      return Number.isInteger(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
    })
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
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
    const resolved = new URL(cleaned, baseUrl).toString();
    return sanitizeHttpUrl(resolved) ?? "";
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
  if (!/^[A-Za-z0-9_]{1,30}$/.test(user)) return null;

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

function isBlockedPageTitle(title: string): boolean {
  const lower = title.trim().toLowerCase();
  return (
    lower === "just a moment..." ||
    lower.startsWith("attention required!") ||
    lower === "access denied" ||
    lower === "403 forbidden" ||
    lower === "安全验证" ||
    lower.endsWith("- 安全验证") ||
    lower === "验证码拦截"
  );
}

function isBlockedPageText(text: string): boolean {
  const lower = text.toLowerCase();
  return (
    lower.includes("javascript is not available") ||
    lower.includes("please enable javascript") ||
    lower.includes("javascript is disabled in this browser") ||
    lower.includes("enable javascript and cookies to continue")
  );
}

async function fetchBilibiliMetadata(url: string): Promise<PageMetadata | null> {
  const bvMatch = url.match(
    /^https?:\/\/(?:www\.|m\.)?bilibili\.com\/video\/(BV[0-9A-Za-z]{8,16})/i
  );
  const avMatch = !bvMatch
    ? url.match(/^https?:\/\/(?:www\.|m\.)?bilibili\.com\/video\/av(\d{1,16})/i)
    : null;
  if (!bvMatch && !avMatch) return null;

  const query = bvMatch
    ? `bvid=${encodeURIComponent(bvMatch[1])}`
    : `aid=${encodeURIComponent(avMatch![1])}`;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 4500);

  try {
    const res = await fetch(`https://api.bilibili.com/x/web-interface/view?${query}`, {
      signal: controller.signal,
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
        Accept: "application/json",
      },
    });
    if (!res.ok) return null;

    const payload = (await res.json()) as {
      code?: number;
      data?: {
        title?: string;
        desc?: string;
        pic?: string;
        tname?: string;
        owner?: { name?: string };
      };
    };
    if (payload.code !== 0 || !payload.data?.title) return null;

    const title = decodeHtmlEntities(payload.data.title).slice(0, 160);
    const author = payload.data.owner?.name?.trim() || "";
    const tname = payload.data.tname?.trim() || "";
    const desc = (payload.data.desc || "").trim();
    const rawPic = (payload.data.pic || "").trim().replace(/^http:\/\//i, "https://");
    const coverUrl = resolveCoverUrl(rawPic, url);

    const excerptParts = [
      author ? `UP主：${author}` : "",
      tname ? `分区：${tname}` : "",
      desc ? `简介：${desc}` : "",
    ].filter(Boolean);

    return {
      title,
      excerpt: excerptParts.join("\n").slice(0, 2400),
      coverUrl,
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

export async function fetchPageMetadata(url: string): Promise<PageMetadata> {
  const tweetMeta = await fetchTweetMetadata(url);
  if (tweetMeta) {
    return tweetMeta;
  }

  const biliMeta = await fetchBilibiliMetadata(url);
  if (biliMeta) {
    return biliMeta;
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 4500);

  try {
    const fetched = await safeFetch(
      url,
      {
        method: "GET",
        signal: controller.signal,
        headers: {
          "User-Agent":
            "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
          Accept: "text/html,application/xhtml+xml",
        },
      },
      3
    );

    if (!fetched || !fetched.response.ok || !fetched.response.body) {
      await fetched?.response.body?.cancel();
      return { title: null, excerpt: "", coverUrl: "" };
    }

    const { response, finalUrl } = fetched;
    const resBody = response.body;
    if (!resBody) {
      return { title: null, excerpt: "", coverUrl: "" };
    }
    const contentType = response.headers.get("content-type") ?? "";
    if (!contentType.toLowerCase().includes("text/html")) {
      await resBody.cancel();
      return { title: null, excerpt: "", coverUrl: "" };
    }

    // Bounded stream read (at most 96 KB) to avoid buffering huge HTML pages
    const reader = resBody.getReader();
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

    if (title && isBlockedPageTitle(title)) {
      return { title: null, excerpt: "", coverUrl: "" };
    }

    const descMatch =
      html.match(/<meta[^>]+property=["']og:description["'][^>]+content=["']([^"']+)["']/i) ??
      html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:description["']/i) ??
      html.match(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']+)["']/i) ??
      html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+name=["']description["']/i);
    const metaDesc = descMatch?.[1] ? decodeHtmlEntities(descMatch[1]) : "";
    const coverMatch =
      html.match(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i) ??
      html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:image["']/i) ??
      html.match(/<meta[^>]+name=["']twitter:image["'][^>]+content=["']([^"']+)["']/i) ??
      html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+name=["']twitter:image["']/i) ??
      html.match(/var\s+msg_cdn_url\s*=\s*["']([^"']+)["']/i);
    const coverUrl = resolveCoverUrl(coverMatch?.[1], finalUrl);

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
