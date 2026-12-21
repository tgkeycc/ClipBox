import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  detectImageMimeFromBytes,
  detectPlatform,
  normalizeUrlForDedup,
  parseShareInput,
  sanitizeHttpUrl,
} from "../src/parser.ts";

describe("sanitizeHttpUrl", () => {
  it("allows public http and https URLs", () => {
    assert.equal(sanitizeHttpUrl("https://example.com/path?a=1"), "https://example.com/path?a=1");
    assert.equal(sanitizeHttpUrl("http://example.com。"), "http://example.com/");
  });

  it("rejects javascript:, data:, and non-http schemes", () => {
    assert.equal(sanitizeHttpUrl("javascript:alert(1)"), null);
    assert.equal(sanitizeHttpUrl("data:text/html,<script>alert(1)</script>"), null);
    assert.equal(sanitizeHttpUrl("ftp://example.com/file"), null);
  });

  it("rejects localhost, loopback, private IPs, and cloud metadata SSRF targets", () => {
    assert.equal(sanitizeHttpUrl("http://localhost:8080/admin"), null);
    assert.equal(sanitizeHttpUrl("http://127.0.0.1/secret"), null);
    assert.equal(sanitizeHttpUrl("http://169.254.169.254/latest/meta-data"), null);
    assert.equal(sanitizeHttpUrl("http://192.168.1.1/router"), null);
    assert.equal(sanitizeHttpUrl("http://10.0.0.5/internal"), null);
    assert.equal(sanitizeHttpUrl("http://172.20.0.1/internal"), null);
    assert.equal(sanitizeHttpUrl("http://[::1]/loopback"), null);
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
  it("strips tracking params, hash, and trailing slash", () => {
    const a = normalizeUrlForDedup(
      "https://www.xiaohongshu.com/discovery/item/123/?xsec_token=aaa&share_source=ios&utm_source=wechat#top"
    );
    const b = normalizeUrlForDedup(
      "https://WWW.XIAOHONGSHU.COM/discovery/item/123?xsec_token=bbb&utm_medium=share"
    );
    assert.equal(a, b);
    assert.equal(a, "https://www.xiaohongshu.com/discovery/item/123");
  });

  it("preserves meaningful query params in canonical order", () => {
    const a = normalizeUrlForDedup("https://example.com/search?b=2&a=1&utm_campaign=x");
    const b = normalizeUrlForDedup("https://example.com/search?a=1&b=2&fbclid=zzz");
    assert.equal(a, b);
    assert.equal(a, "https://example.com/search?a=1&b=2");
  });
});
