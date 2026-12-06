import { describe, expect, test } from "bun:test";
import {
  assertCallbackData,
  chunkTelegramHtml,
  escapeTelegramHtml,
  safeCallbackData,
} from "../src/html";

describe("escapeTelegramHtml", () => {
  test("escapes &, <, >, and double quotes", () => {
    expect(escapeTelegramHtml(`<script>alert("a&b")</script>`)).toBe(
      "&lt;script&gt;alert(&quot;a&amp;b&quot;)&lt;/script&gt;",
    );
  });

  test("preserves plain text and unicode", () => {
    expect(escapeTelegramHtml("Kopi Argopuro ☕ 200g")).toBe("Kopi Argopuro ☕ 200g");
  });
});

describe("chunkTelegramHtml", () => {
  test("returns single chunk when within maxLen", () => {
    const html = "<b>Halo</b> Kopi Argopuro";
    expect(chunkTelegramHtml(html, 4096)).toEqual([html]);
  });

  test("closes and reopens formatting tags across chunks without exceeding maxLen", () => {
    const html = "<b>" + "a".repeat(30) + "</b> <i>" + "b".repeat(30) + "</i>";
    const chunks = chunkTelegramHtml(html, 25);
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(25);
    }
    expect(chunks[0]).toMatch(/^<b>.*<\/b>$/);
    expect(chunks[1]).toMatch(/^<b>/);
  });

  test("preserves <a href=\"...\"> attributes when reopening across chunks", () => {
    const html = `<a href="https://example.com/kopi">` + "x".repeat(40) + `</a>`;
    const chunks = chunkTelegramHtml(html, 50);
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(50);
    }
    expect(chunks[0]).toEndWith("</a>");
    expect(chunks[1]).toStartWith(`<a href="https://example.com/kopi">`);
    expect(chunks[chunks.length - 1]).toEndWith("</a>");
  });

  test("does not split inside HTML entities or UTF-16 surrogate pairs", () => {
    const html = "aaaa&amp;bbbb";
    const chunks = chunkTelegramHtml(html, 7);
    expect(chunks.join("")).toBe(html);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(7);
      expect(chunk).not.toMatch(/&[a-z]*$/);
    }

    const emojiHtml = "a".repeat(9) + "☕🔥" + "b".repeat(5);
    const emojiChunks = chunkTelegramHtml(emojiHtml, 10);
    expect(emojiChunks.join("")).toBe(emojiHtml);
    for (const chunk of emojiChunks) {
      expect(chunk.length).toBeLessThanOrEqual(10);
      // Ensure no lone high/low surrogates
      for (let i = 0; i < chunk.length; i++) {
        const code = chunk.charCodeAt(i);
        if (code >= 0xd800 && code <= 0xdbff) {
          const next = chunk.charCodeAt(i + 1);
          expect(next).toBeGreaterThanOrEqual(0xdc00);
          expect(next).toBeLessThanOrEqual(0xdfff);
        }
      }
    }
  });
});

describe("assertCallbackData", () => {
  test("accepts <= 64 UTF-8 bytes", () => {
    const exact64 = "a".repeat(64);
    expect(assertCallbackData(exact64)).toBe(exact64);
  });

  test("rejects > 64 UTF-8 bytes including multibyte characters", () => {
    expect(() => assertCallbackData("a".repeat(65))).toThrow(RangeError);
    // 22 * 3-byte chars = 66 bytes
    expect(() => assertCallbackData("☕".repeat(22))).toThrow(RangeError);
  });
});

describe("chunkTelegramHtml narrow maxLen & oversized token edge cases", () => {
  test("preserves openTags across chunks with narrow maxLen", () => {
    const input = "<b><i>" + "a".repeat(30) + "</i></b>";
    const chunks = chunkTelegramHtml(input, 18);
    expect(chunks.length).toBeGreaterThanOrEqual(2);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(18);
      expect(chunk.startsWith("<b><i>")).toBe(true);
      expect(chunk.endsWith("</i></b>")).toBe(true);
    }
  });

  test("splits <b>hello world</b> with maxLen 10 into balanced chunks", () => {
    const chunks = chunkTelegramHtml("<b>hello world</b>", 10);
    expect(chunks.length).toBeGreaterThanOrEqual(2);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(10);
      expect(chunk.startsWith("<b>")).toBe(true);
      expect(chunk.endsWith("</b>")).toBe(true);
    }
  });

  test("does not emit empty tag-only chunks or drop openTags on oversized entity token", () => {
    const input = "<b><i>&amp;&amp;aaaa</i></b>";
    const chunks = chunkTelegramHtml(input, 18);
    expect(chunks.length).toBeGreaterThanOrEqual(2);
    for (const chunk of chunks) {
      expect(chunk).not.toBe("<b><i></i></b>");
      expect(chunk.startsWith("<b><i>")).toBe(true);
      expect(chunk.endsWith("</i></b>")).toBe(true);
    }
  });
});

describe("safeCallbackData", () => {
  test("returns data when <= 64 UTF-8 bytes and null when > 64 UTF-8 bytes", () => {
    expect(safeCallbackData("detail:RKB-ARG-CIKAS")).toBe("detail:RKB-ARG-CIKAS");
    expect(safeCallbackData("order:" + "x".repeat(60))).toBeNull();
    expect(safeCallbackData("☕".repeat(22))).toBeNull();
  });
});
