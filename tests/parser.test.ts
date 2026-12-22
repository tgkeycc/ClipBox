import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  detectImageMimeFromBytes,
  detectPlatform,
  isBlockedHost,
  isHeicBytes,
  normalizeClientIp,
  normalizeUrlForDedup,
  parseShareInput,
  sanitizeHttpUrl,
} from "../src/parser.ts";

describe("sanitizeHttpUrl & isBlockedHost", () => {
  it("allows public http and https URLs (including domains starting with fc/fd)", () => {
    assert.equal(sanitizeHttpUrl("https://example.com/path?a=1"), "https://example.com/path?a=1");
    assert.equal(sanitizeHttpUrl("http://example.com。"), "http://example.com/");
    assert.equal(sanitizeHttpUrl("https://fda.gov/news"), "https://fda.gov/news");
    assert.equal(sanitizeHttpUrl("https://fcc.gov/reports"), "https://fcc.gov/reports");
    assert.equal(isBlockedHost("2606:4700:4700::1111"), false);
  });

  it("rejects javascript:, data:, and non-http schemes", () => {
    assert.equal(sanitizeHttpUrl("javascript:alert(1)"), null);
    assert.equal(sanitizeHttpUrl("data:text/html,<script>alert(1)</script>"), null);
    assert.equal(sanitizeHttpUrl("ftp://example.com/file"), null);
  });

  it("rejects localhost, loopback, decimal/IPv6-mapped IPs, private IPs, and SSRF targets", () => {
    assert.equal(sanitizeHttpUrl("http://localhost:8080/admin"), null);
    assert.equal(sanitizeHttpUrl("http://127.0.0.1/secret"), null);
    assert.equal(sanitizeHttpUrl("http://2130706433/secret"), null);
    assert.equal(sanitizeHttpUrl("http://[::ffff:127.0.0.1]/secret"), null);
    assert.equal(sanitizeHttpUrl("http://[0:0:0:0:0:ffff:127.0.0.1]/secret"), null);
    assert.equal(sanitizeHttpUrl("http://169.254.169.254/latest/meta-data"), null);
    assert.equal(sanitizeHttpUrl("http://192.168.1.1/router"), null);
    assert.equal(sanitizeHttpUrl("http://10.0.0.5/internal"), null);
    assert.equal(sanitizeHttpUrl("http://172.20.0.1/internal"), null);
    assert.equal(sanitizeHttpUrl("http://100.64.0.1/cgnat"), null);
    assert.equal(sanitizeHttpUrl("http://[::1]/loopback"), null);
    assert.equal(sanitizeHttpUrl("http://[fd00::1]/ula"), null);
    assert.equal(sanitizeHttpUrl("http://[fc00::1]/ula"), null);
    assert.equal(sanitizeHttpUrl("http://[fe80::1]/linklocal"), null);
  });
});

describe("normalizeClientIp", () => {
  it("preserves IPv4 and unwraps IPv4-mapped IPv6", () => {
    assert.equal(normalizeClientIp("203.0.113.42"), "203.0.113.42");
    assert.equal(normalizeClientIp("::ffff:203.0.113.42"), "203.0.113.42");
    assert.equal(normalizeClientIp(null), "local");
  });

  it("normalizes different IPv6 addresses in the same /64 subnet to the same key", () => {
    const a = normalizeClientIp("2408:8207:1890:23a0::1");
    const b = normalizeClientIp("2408:8207:1890:23a0:dead:beef:cafe:9999");
    const c = normalizeClientIp("2408:08207:1890:23a0:1111:2222:3333:4444");
    assert.equal(a, "2408:8207:1890:23a0::/64");
    assert.equal(b, "2408:8207:1890:23a0::/64");
    assert.equal(
      normalizeClientIp("2408:8207:1890:03a0:1111:2222:3333:4444"),
      "2408:8207:1890:03a0::/64"
    );
    assert.notEqual(c, a);
  });
});

describe("isHeicBytes", () => {
  it("identifies iPhone HEIC/HEIF magic headers without false-flagging JPEG/AVIF/MP4", () => {
    assert.equal(isHeicBytes(new TextEncoder().encode("xxxxftypheic")), true);
    assert.equal(isHeicBytes(new TextEncoder().encode("xxxxftypmif1")), true);
    assert.equal(isHeicBytes(new TextEncoder().encode("xxxxftypavif")), false);
    assert.equal(isHeicBytes(new TextEncoder().encode("xxxxftypmp42")), false);
    assert.equal(
      isHeicBytes(new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0])),
      false
    );
  });
});

describe("detectImageMimeFromBytes", () => {
  it("detects valid JPEG, PNG, GIF, WEBP, and AVIF headers", () => {
    assert.equal(
      detectImageMimeFromBytes(
        new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0])
      ),
      "image/jpeg"
    );
    assert.equal(
      detectImageMimeFromBytes(
        new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0])
      ),
      "image/png"
    );
    assert.equal(
      detectImageMimeFromBytes(new TextEncoder().encode("GIF89a000000")),
      "image/gif"
    );
    assert.equal(
      detectImageMimeFromBytes(new TextEncoder().encode("RIFFxxxxWEBP")),
      "image/webp"
    );
    assert.equal(
      detectImageMimeFromBytes(new TextEncoder().encode("xxxxftypavif")),
      "image/avif"
    );
  });

  it("rejects MP4 video, HEIC, and spoofed HTML payloads", () => {
    assert.equal(detectImageMimeFromBytes(new TextEncoder().encode("xxxxftypisom")), null);
    assert.equal(detectImageMimeFromBytes(new TextEncoder().encode("xxxxftypmp42")), null);
    assert.equal(detectImageMimeFromBytes(new TextEncoder().encode("xxxxftypheic")), null);
    assert.equal(
      detectImageMimeFromBytes(new TextEncoder().encode("<html><script>alert(1)</script>")),
      null
    );
  });
});

describe("detectPlatform", () => {
  it("detects major Chinese and global platforms", () => {
    assert.equal(detectPlatform("https://mp.weixin.qq.com/s/abc", false), "wechat");
    assert.equal(detectPlatform("https://xhslink.com/o/123", false), "xhs");
    assert.equal(detectPlatform("https://www.zhihu.com/question/123", false), "zhihu");
    assert.equal(detectPlatform("https://x.com/user/status/123", false), "x");
    assert.equal(detectPlatform("https://v.douyin.com/abc/", false), "douyin");
    assert.equal(detectPlatform("https://b23.tv/abc", false), "bilibili");
    assert.equal(detectPlatform("https://example.com", false), "web");
    assert.equal(detectPlatform(null, true), "image");
    assert.equal(detectPlatform(null, false), "text");
  });
});

describe("parseShareInput", () => {
  it("extracts URL and cleans Xiaohongshu share noise", () => {
    const res = parseShareInput({
      text: "【小红书】好用的开源工具 https://www.xiaohongshu.com/discovery/item/123?xsec_token=abc 复制本条信息，打开小红书查看",
      hasImage: false,
    });
    assert.equal(res.platform, "xhs");
    assert.equal(res.url, "https://www.xiaohongshu.com/discovery/item/123?xsec_token=abc");
    assert.equal(res.title, "好用的开源工具");
  });

  it("extracts URL and cleans Xiaohongshu PC web share copy with emoji token", () => {
    const res = parseShareInput({
      text: "34 【裁雪辟夜，澄晓终明  - 原神 | 小红书 - 你的生活兴趣社区】 😆 fPo1m0TM9oJxaOe 😆 https://www.xiaohongshu.com/discovery/item/6aed52b8000000002b02968a?source=webshare&xhsshare=pc_web&xsec_token=AB8cM0Vz-X9_008ilvlpNPK1_PUoKtp4-kTVcWu0Jbjas=&xsec_source=pc_share",
      hasImage: false,
    });
    assert.equal(res.platform, "xhs");
    assert.equal(
      res.url,
      "https://www.xiaohongshu.com/discovery/item/6aed52b8000000002b02968a?source=webshare&xhsshare=pc_web&xsec_token=AB8cM0Vz-X9_008ilvlpNPK1_PUoKtp4-kTVcWu0Jbjas=&xsec_source=pc_share"
    );
    assert.equal(res.title, "裁雪辟夜，澄晓终明 - 原神");
  });

  it("drops dangerous explicit javascript: URLs", () => {
    const res = parseShareInput({
      url: "javascript:alert(1)",
      title: "test",
      hasImage: false,
    });
    assert.equal(res.url, null);
    assert.equal(res.platform, "text");
  });
});

describe("normalizeUrlForDedup", () => {
  it("strips tracking params, canonicalizes XHS/Douyin/X paths, hash, and trailing slash", () => {
    const a = normalizeUrlForDedup(
      "https://www.xiaohongshu.com/discovery/item/123/?xsec_token=aaa&share_source=ios&utm_source=wechat#top"
    );
    const b = normalizeUrlForDedup(
      "https://WWW.XIAOHONGSHU.COM/explore/123?xsec_token=bbb&utm_medium=share"
    );
    assert.equal(a, b);
    assert.equal(a, "https://www.xiaohongshu.com/explore/123");

    assert.equal(
      normalizeUrlForDedup("https://www.iesdouyin.com/share/video/7300001/?iid=1&timestamp=99"),
      normalizeUrlForDedup("https://www.douyin.com/video/7300001?vd_source=abc")
    );
    assert.equal(
      normalizeUrlForDedup("https://twitter.com/user/status/42?s=20&t=xyz"),
      normalizeUrlForDedup("https://x.com/user/status/42?a=foo")
    );
  });

  it("preserves meaningful query params in canonical order", () => {
    const a = normalizeUrlForDedup("https://example.com/search?b=2&a=1&utm_campaign=x");
    const b = normalizeUrlForDedup("https://example.com/search?a=1&b=2&fbclid=zzz");
    assert.equal(a, b);
    assert.equal(a, "https://example.com/search?a=1&b=2");
  });
});
