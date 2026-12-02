import { describe, expect, it } from "vitest";

import { parseRange, runRangeTests } from "./server-range.mjs";

describe("媒体测试服务器 HTTP Range / HEAD（V0.3.2-G / H）", () => {
  it("parseRange 解析闭区间、开区间与后缀区间", () => {
    expect(parseRange("bytes=2-5", 16)).toEqual({ start: 2, end: 5 });
    expect(parseRange("bytes=4-", 16)).toEqual({ start: 4, end: 15 });
    expect(parseRange("bytes=-3", 16)).toEqual({ start: 13, end: 15 });
    expect(parseRange("bytes=-100", 16)).toEqual({ start: 0, end: 15 });
  });

  it("parseRange 拒绝越界与非法语法", () => {
    expect(parseRange("bytes=16-20", 16)).toBe("invalid");
    expect(parseRange("bytes=8-2", 16)).toBe("invalid");
    expect(parseRange("bytes=-0", 16)).toBe("invalid");
    expect(parseRange("items=0-1", 16)).toBe("invalid");
    expect(parseRange("bytes=0-1,4-5", 16)).toBe("invalid");
  });

  it("parseRange 拒绝空文件上的后缀与开区间 Range", () => {
    expect(parseRange("bytes=-3", 0)).toBe("invalid");
    expect(parseRange("bytes=-1", 0)).toBe("invalid");
    expect(parseRange("bytes=0-", 0)).toBe("invalid");
    expect(parseRange("bytes=0-0", 0)).toBe("invalid");
  });

  it("HTTP 层支持 206 / Content-Range / HEAD / 416", async () => {
    const { failed, results } = await runRangeTests({ silent: true });
    const httpIds = [
      "R4",
      "R5",
      "R6",
      "R7",
      "R8",
      "R9",
      "R10",
      "R11",
      "R12",
      "R14",
      "R15",
      "R16",
      "R17",
      "R18",
      "R19",
    ];
    const http = results.filter((item) => httpIds.includes(item.id));

    expect(http.length).toBe(httpIds.length);
    expect(
      http.filter((item) => !item.pass).map((item) => item.id)
    ).toEqual([]);
    expect(results.find((item) => item.id === "R13")?.pass).toBe(true);
    expect(failed).toBe(0);
  });
});
