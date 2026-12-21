import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  detectPlatform,
  normalizeUrlForDedup,
  parseShareInput,
  sanitizeHttpUrl,
} from "../src/parser.ts";

describe("sanitizeHttpUrl", () => {
  it("allows http and https URLs", () => {
    assert.equal(sanitizeHttpUrl("https://example.com/path?a=1"), "https://example.com/path?a=1");
    assert.equal(sanitizeHttpUrl("http://example.com。"), "http://example.com/");
  });

  it("rejects javascript: and data: URLs", () => {
    assert.equal(sanitizeHttpUrl("javascript:alert(1)"), null);
    assert.equal(sanitizeHttpUrl("data:text/html,<script>alert(1)</script>"), null);
    assert.equal(sanitizeHttpUrl("ftp://example.com/file"), null);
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
