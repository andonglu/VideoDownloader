import { describe, expect, it } from "vitest";

import {
  headersToRecord,
  isHotlinkDenied,
  mediaRequestUrl,
  PAGE_BINARY_FALLBACK_MAX_BYTES,
  PAGE_TEXT_MAX_BYTES,
  sizeFromHeaders,
} from "./mediaRequest";

describe("mediaRequest helpers", () => {
  it("识别 401/403 为防盗链拒绝", () => {
    expect(isHotlinkDenied(401)).toBe(true);
    expect(isHotlinkDenied(403)).toBe(true);
    expect(isHotlinkDenied(404)).toBe(false);
    expect(isHotlinkDenied(200)).toBe(false);
  });

  it("从 RequestInfo 取出 URL", () => {
    expect(mediaRequestUrl("https://cdn.example/a.ts")).toBe(
      "https://cdn.example/a.ts"
    );
    expect(mediaRequestUrl(new URL("https://cdn.example/b.ts"))).toBe(
      "https://cdn.example/b.ts"
    );
  });

  it("规范化 HeadersInit", () => {
    expect(headersToRecord({ Range: "bytes=0-1" })).toEqual({
      Range: "bytes=0-1",
    });
    expect(
      headersToRecord([
        ["Accept", "*/*"],
        ["Range", "bytes=0-0"],
      ])
    ).toEqual({ Accept: "*/*", Range: "bytes=0-0" });
    expect(headersToRecord(undefined)).toBeUndefined();
  });

  it("从 Content-Range / Content-Length 解析大小", () => {
    expect(
      sizeFromHeaders(
        new Headers({ "content-range": "bytes 0-0/12345" })
      )
    ).toBe(12345);
    expect(
      sizeFromHeaders(new Headers({ "content-length": "99" }))
    ).toBe(99);
    expect(sizeFromHeaders(new Headers())).toBeUndefined();
  });

  it("页面代拉体积上限保持合理", () => {
    expect(PAGE_TEXT_MAX_BYTES).toBe(2 * 1024 * 1024);
    expect(PAGE_BINARY_FALLBACK_MAX_BYTES).toBe(8 * 1024 * 1024);
  });
});
