import { describe, expect, it, vi } from "vitest";
import { classifyNetworkMediaResponse, registerNetworkMediaDetection } from "./networkMediaDetection";

const sessionKey = "networkMediaDetectionTarget";
const url = "https://cdn.example.test/play?sig=A%2fb&part=1";
const topUrl = "https://page.example.test/watch";
const hls = "application/vnd.apple.mpegurl";
const dash = "application/dash+xml";
const flv = "video/x-flv";

function headers(values: Record<string, string>) {
  return Object.entries(values).map(([name, value]) => ({ name, value }));
}

function response(mime: string, fields: Record<string, string> = {}, statusCode = 200) {
  return { url, method: "GET", statusCode, responseHeaders: headers({ "Content-Type": mime, ...fields }) };
}

function event<T extends unknown[]>() {
  const listeners = new Set<(...args: T) => void>();
  return {
    addListener: vi.fn((listener: (...args: T) => void, ..._options: unknown[]) => listeners.add(listener)),
    removeListener: vi.fn((listener: (...args: T) => void) => listeners.delete(listener)),
    emit: (...args: T) => { for (const listener of listeners) listener(...args); },
  };
}

function frame(documentId: string, frameId = 0, parentFrameId = -1, parentDocumentId?: string) {
  return { documentId, documentLifecycle: "active", frameId, parentFrameId, parentDocumentId, url: topUrl, errorOccurred: false };
}

function fixture(stored?: unknown, initiallyGranted = true) {
  let granted = initiallyGranted;
  let frames = [frame("top"), frame("child", 4, 0, "top"), frame("nested", 7, 4, "child")];
  let data = stored === undefined ? {} : { [sessionKey]: stored };
  const session = {
    get: vi.fn(async () => data),
    set: vi.fn(async (next) => { data = next; }),
    remove: vi.fn(async () => { data = {}; }),
  };
  type Request = ReturnType<typeof makeRequest>;
  const network = {
    onBeforeRequest: event<[Request]>(),
    onCompleted: event<[Request & ReturnType<typeof response>]>(),
    onBeforeRedirect: event<[Request]>(),
    onErrorOccurred: event<[Request]>(),
  };
  const webNavigation = {
    getFrame: vi.fn(async ({ tabId }: { tabId: number }) => tabId === 1 ? frames[0] : frame("other")),
    getAllFrames: vi.fn(async () => frames),
    onCommitted: event<[{ tabId: number; frameId: number; documentId: string; documentLifecycle: string }]>(),
  };
  const permissions = {
    contains: vi.fn(async () => granted),
    onAdded: event<[{ permissions?: string[] }]>(),
    onRemoved: event<[{ permissions?: string[] }]>(),
  };
  const tabs = { onRemoved: event<[number]>(), onReplaced: event<[number, number]>() };
  const api = { permissions, webNavigation, tabs, storage: { session }, get webRequest() { return granted ? network : undefined; } };
  const callbacks = { onCandidate: vi.fn(), onClear: vi.fn() };
  function register() {
    return registerNetworkMediaDetection(callbacks, api as unknown as Parameters<typeof registerNetworkMediaDetection>[1]);
  }
  return {
    register, session, webNavigation, tabs, permissions, network, ...callbacks,
    setFrames: (next: typeof frames) => { frames = next; },
    grant: () => { granted = true; permissions.onAdded.emit({ permissions: ["webRequest"] }); },
    revoke: () => { granted = false; permissions.onRemoved.emit({ permissions: ["webRequest"] }); },
    complete: (request: Request, mime = hls, fields?: Record<string, string>) => {
      network.onCompleted.emit({ ...request, ...response(mime, fields), url: request.url });
    },
  };
}

function makeRequest(requestId: string, timeStamp: number, overrides: Partial<{
  tabId: number; frameId: number; documentId: string | undefined; documentLifecycle: string; url: string; type: string;
}> = {}) {
  return { requestId, timeStamp, url, tabId: 1, frameId: 0, documentId: "top", documentLifecycle: "active", type: "xmlhttprequest", method: "GET", ...overrides };
}

async function flush() {
  for (let i = 0; i < 25; i++) await Promise.resolve();
}

describe("classifyNetworkMediaResponse", () => {
  it.each([
    [" Application/Vnd.Apple.MpegURL; charset=UTF-8 ", "hls"],
    ["audio/x-mpegurl", "hls"],
    [dash, "dash"],
  ])("recognizes explicit manifest MIME %s", (mime, kind) => {
    expect(classifyNetworkMediaResponse(response(mime))).toMatchObject({ kind });
  });

  it.each([
    response("application/octet-stream"), response("text/plain"), response("application/xml"),
    response("video/mp2t"), response("video/mp4"), response(hls, {}, 404), response(dash, {}, 304),
    response(hls, { "Content-Range": "bytes 0-299/300" }, 206),
    { ...response(hls), url: "https://cdn.example.test/segment.m4s?token=2" },
    { ...response(hls), method: "HEAD" },
    { ...response("application/octet-stream"), url: "https://cdn.example.test/clip.flv" },
  ])("rejects ambiguous, fragmented or non-successful responses: %#", (details) => {
    expect(classifyNetworkMediaResponse(details)).toBeNull();
  });

  it.each([
    [{ ...response("application/octet-stream"), url: "https://cdn.example.test/index.m3u8" }, "hls"],
    [{ ...response("text/plain"), url: "https://cdn.example.test/videos?id=1&format=m3u8" }, "hls"],
    [{ ...response("application/octet-stream"), url: "https://cdn.example.test/hls/master" }, "hls"],
    [{ ...response("application/json"), url: "https://cdn.example.test/api/playlist/master/61/index.m3u8" }, "hls"],
    [{ ...response("application/octet-stream"), url: "https://cdn.example.test/manifest.mpd" }, "dash"],
  ])("keeps manifest-like URLs as confirm candidates even with a non-manifest MIME: %#", (details, kind) => {
    // confirm 候选必须在发布前拉取并解析清单确认，不能仅凭 URL 当可下载视频。
    expect(classifyNetworkMediaResponse(details)).toEqual({ kind, mimeType: details.responseHeaders[0].value, confirm: true });
  });

  it("accepts a complete finite FLV, including an explicit full-range response", () => {
    for (const details of [
      response(flv, { "cOnTeNt-LeNgTh": "1024" }),
      response(flv, { "Content-Range": "bytes 0-1023/1024" }, 206),
    ]) {
      expect(classifyNetworkMediaResponse(details)).toEqual({ kind: "file", format: "flv", mimeType: flv, sizeBytes: 1024 });
    }
  });

  it.each([
    response(flv), response(flv, { "Content-Length": "0" }), response(flv, { "Content-Length": "1, 1" }),
    response(flv, { "Content-Length": "9007199254740992" }),
    response(flv, { "Content-Length": "3", "CONTENT-LENGTH": "3" }),
    response(flv, { "Content-Length": "100", "Transfer-Encoding": "chunked" }),
    response(flv, { "Content-Length": "100", "Content-Encoding": "gzip" }),
    response(flv, { "Content-Range": "bytes 0-1023/*" }, 206),
    response(flv, { "Content-Range": "bytes 0-127/1024" }, 206),
    response(flv, { "Content-Range": "bytes 1-1023/1024" }, 206),
    response(flv, { "Content-Range": "bytes 0-1023/1024", "Content-Length": "1023" }, 206),
  ])("rejects unclear or incomplete FLV lengths: %#", (details) => {
    expect(classifyNetworkMediaResponse(details)).toBeNull();
  });

  it("recognizes an MSE single-file track: 206 with a finite total of at least 1 MiB plus an m4s path or fMP4 MIME", () => {
    const range = { "Content-Range": "bytes 0-65535/5242880" };
    for (const details of [
      { ...response("video/mp4", range, 206), url: "https://cdn.example.test/300.m4s" },
      { ...response("application/octet-stream", range, 206), url: "https://cdn.example.test/300.m4s?e=1" },
      { ...response("audio/mp4", range, 206), url: "https://cdn.example.test/audio?id=2" },
    ]) {
      expect(classifyNetworkMediaResponse(details)).toEqual({ kind: "mse", sizeBytes: 5242880 });
    }
  });

  it.each([
    response("video/mp4", { "Content-Range": "bytes 0-65535/1048575" }, 206),
    response("video/mp4", { "Content-Range": "bytes 0-65535/*" }, 206),
    response("video/mp4", { "Content-Range": "bytes 0-65535/5242880" }),
    response("application/octet-stream", { "Content-Range": "bytes 0-65535/5242880" }, 206),
  ])("rejects partial, unsized, non-206 or unrecognized MSE responses: %#", (details) => {
    expect(classifyNetworkMediaResponse(details)).toBeNull();
  });
});

describe("registerNetworkMediaDetection", () => {
  it("registers synchronously without sensitive extras, is off by default and requires permission", async () => {
    const env = fixture(undefined, false);
    const detector = env.register();
    expect(env.webNavigation.onCommitted.addListener).toHaveBeenCalledOnce();
    expect(env.network.onBeforeRequest.addListener).not.toHaveBeenCalled();
    expect(await detector.getTarget()).toBeNull();
    expect(await detector.enable(1, "top")).toBeNull();
    env.grant();
    expect(env.network.onBeforeRequest.addListener.mock.calls[0]).toHaveLength(2);
    expect(env.network.onCompleted.addListener.mock.calls[0][2]).toEqual(["responseHeaders"]);
    expect(await detector.getTarget()).toBeNull();
    expect(await detector.enable(1, "old")).toBeNull();
    const target = await detector.enable(1, "top");
    expect(target).toEqual({ tabId: 1, documentId: "top", enabledAt: expect.any(Number) });
    expect(env.session.set.mock.calls).toEqual([[{ [sessionKey]: target }]]);
  });

  it("publishes same-origin and cross-origin requests (including an attributable Worker-like request), keeping the exact URL", async () => {
    const env = fixture();
    const detector = env.register();
    const target = (await detector.enable(1, "top"))!;
    const requests = [
      makeRequest("1", target.enabledAt + 1, { url: `${topUrl}?playlist` }),
      makeRequest("2", target.enabledAt + 1, { frameId: 7, documentId: "nested", type: "other" }),
      makeRequest("3", target.enabledAt + 1, { url: `${url}&format=flv`, type: "media" }),
    ];
    for (const request of requests) env.network.onBeforeRequest.emit(request);
    env.complete(requests[0]);
    env.complete(requests[1], dash);
    env.complete(requests[2], flv, { "Content-Length": "1024" });
    await flush();
    expect(env.onCandidate.mock.calls.map(([item]) => item)).toEqual(expect.arrayContaining([
      { kind: "hls", mimeType: hls, url: requests[0].url, tabId: 1, frameId: 0, documentId: "top", topDocumentId: "top", detectedAt: requests[0].timeStamp },
      { kind: "dash", mimeType: dash, url, tabId: 1, frameId: 7, documentId: "nested", topDocumentId: "top", detectedAt: requests[1].timeStamp },
      expect.objectContaining({ kind: "file", format: "flv", sizeBytes: 1024, url: requests[2].url }),
    ]));
    expect(env.onCandidate).toHaveBeenCalledTimes(3);
    expect(env.session.set.mock.calls).toEqual([[{ [sessionKey]: target }]]);
  });

  it("drops requests without an observed post-enable start or a verifiable active owner", async () => {
    const env = fixture();
    const detector = env.register();
    const target = (await detector.enable(1, "top"))!;
    const after = target.enabledAt + 1;
    env.complete(makeRequest("not-observed", after));
    for (const request of [
      makeRequest("pre-enable", target.enabledAt - 1), makeRequest("at-enable", target.enabledAt),
      makeRequest("foreign-tab", after, { tabId: 2 }), makeRequest("worker", after, { tabId: -1, frameId: -1 }),
      makeRequest("no-frame", after, { frameId: -1 }), makeRequest("missing-document", after, { documentId: undefined }),
      makeRequest("prerender", after, { documentLifecycle: "prerender" }), makeRequest("old-top", after, { documentId: "old" }),
      makeRequest("unknown-child", after, { frameId: 4, documentId: "wrong" }),
    ]) {
      env.network.onBeforeRequest.emit(request);
      env.complete({ ...request, timeStamp: after });
    }
    await flush();
    expect(env.onCandidate).not.toHaveBeenCalled();
  });

  it("rejects requests that error, redirect or complete under a different document", async () => {
    const env = fixture();
    const detector = env.register();
    const target = (await detector.enable(1, "top"))!;
    const after = target.enabledAt + 1;
    const failed = makeRequest("failed", after);
    env.network.onBeforeRequest.emit(failed);
    env.network.onErrorOccurred.emit(failed);
    env.complete(failed);
    const redirected = makeRequest("redirect", after);
    env.network.onBeforeRedirect.emit(redirected);
    env.network.onBeforeRequest.emit(redirected);
    env.complete(redirected);
    const changed = makeRequest("changed", after, { frameId: 4, documentId: "child" });
    env.network.onBeforeRequest.emit(changed);
    env.complete({ ...changed, documentId: "replacement" });
    const detached = makeRequest("detached", after, { frameId: 7, documentId: "nested" });
    env.network.onBeforeRequest.emit(detached);
    await flush();
    env.setFrames([frame("top"), frame("replacement", 4, 0, "top"), frame("nested", 7, 4, "child")]);
    env.complete(detached);
    await flush();
    expect(env.onCandidate).not.toHaveBeenCalled();
    expect(await detector.getTarget()).toEqual(target);
  });

  it("clears on switch, top-document replacement, tab closure, and explicit disable", async () => {
    const env = fixture();
    const detector = env.register();
    const first = await detector.enable(1, "top");
    env.webNavigation.onCommitted.emit({ tabId: 1, frameId: 0, documentId: "top", documentLifecycle: "active" });
    expect(await detector.getTarget()).toEqual(first);
    const second = await detector.enable(2, "other");
    expect(env.onClear).toHaveBeenLastCalledWith(first, "switched");
    env.webNavigation.onCommitted.emit({ tabId: 1, frameId: 0, documentId: "new", documentLifecycle: "active" });
    expect(await detector.getTarget()).toEqual(second);
    env.tabs.onRemoved.emit(2);
    expect(await detector.getTarget()).toBeNull();
    expect(env.onClear).toHaveBeenLastCalledWith(second, "tab-closed");
    const third = await detector.enable(1, "top");
    env.webNavigation.onCommitted.emit({ tabId: 1, frameId: 0, documentId: "new", documentLifecycle: "active" });
    expect(await detector.getTarget()).toBeNull();
    expect(env.onClear).toHaveBeenLastCalledWith(third, "navigation");
    const fourth = await detector.enable(1, "top");
    await detector.disable();
    expect(env.onClear).toHaveBeenLastCalledWith(fourth, "disabled");
    expect(await detector.getTarget()).toBeNull();
    expect(env.session.remove).toHaveBeenCalledTimes(3);
  });

  it("invalidates delayed aggregation and does not let a concurrent disable for tab 1 remove tab 2", async () => {
    const env = fixture();
    const detector = env.register();
    const first = (await detector.enable(1, "top"))!;
    const request = makeRequest("guard", first.enabledAt + 1);
    env.network.onBeforeRequest.emit(request);
    env.complete(request);
    await flush();
    const isSessionCurrent: () => boolean = env.onCandidate.mock.calls[0][1];
    expect(isSessionCurrent()).toBe(true);
    const next = detector.enable(2, "other");
    const disableOld = detector.disable(1);
    expect(isSessionCurrent()).toBe(false);
    const second = await next;
    await disableOld;
    expect(second?.tabId).toBe(2);
    expect(await detector.getTarget()).toEqual(second);
    expect(env.session.remove).not.toHaveBeenCalled();
    await detector.disable(1);
    expect(await detector.getTarget()).toEqual(second);
    await detector.disable(2);
    expect(await detector.getTarget()).toBeNull();
  });

  it("expires incomplete requests and recovers a full tracking buffer after 15 seconds", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(100_000);
      const env = fixture();
      const detector = env.register();
      const target = (await detector.enable(1, "top"))!;
      const after = target.enabledAt + 1;
      const requests = Array.from({ length: 512 }, (_, id) => makeRequest(`old-${id}`, after));
      requests.forEach((request) => env.network.onBeforeRequest.emit(request));
      const rejected = makeRequest("buffer-full", after);
      env.network.onBeforeRequest.emit(rejected);
      env.complete(rejected);
      await flush();
      expect(env.onCandidate).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(15_001);
      env.complete({ ...requests[0], timeStamp: Date.now() });
      const fresh = makeRequest("fresh-after-expiry", Date.now());
      env.network.onBeforeRequest.emit(fresh);
      env.complete(fresh);
      await flush();
      expect(env.onCandidate).toHaveBeenCalledTimes(1);
      await detector.disable();
    } finally {
      vi.useRealTimers();
    }
  });

  it("revokes immediately while an async document check is pending, and re-grant does not opt back in", async () => {
    const env = fixture();
    const detector = env.register();
    const target = (await detector.enable(1, "top"))!;
    const request = makeRequest("race", target.enabledAt + 1);
    env.network.onBeforeRequest.emit(request);
    await flush();
    let resolveFrame!: (value: ReturnType<typeof frame>) => void;
    env.webNavigation.getFrame.mockImplementationOnce(() => new Promise((resolve) => { resolveFrame = resolve; }));
    env.complete(request);
    await flush();
    env.revoke();
    resolveFrame(frame("top"));
    await flush();
    expect(env.network.onBeforeRequest.removeListener).toHaveBeenCalledOnce();
    expect(env.onCandidate).not.toHaveBeenCalled();
    expect(env.onClear).toHaveBeenLastCalledWith(target, "permission-removed");
    expect(env.session.remove).toHaveBeenCalledWith(sessionKey);
    env.grant();
    expect(await detector.getTarget()).toBeNull();
  });

  it("restores only the target, not unfinished requests, while observing new cold-start requests", async () => {
    const target = { tabId: 1, documentId: "top", enabledAt: 100 };
    const env = fixture(target);
    const detector = env.register();
    expect(env.network.onBeforeRequest.addListener).toHaveBeenCalledOnce();
    env.complete(makeRequest("lost", 101));
    const fresh = makeRequest("fresh", 102);
    env.network.onBeforeRequest.emit(fresh);
    env.complete(fresh);
    expect(await detector.getTarget()).toEqual(target);
    await flush();
    expect(env.onCandidate).toHaveBeenCalledOnce();
    expect(env.session.set).not.toHaveBeenCalled();
  });

  it.each([fixture({ tabId: 1, documentId: "old", enabledAt: 100 }), fixture({ tabId: 1, documentId: "top", enabledAt: 100 }, false)])(
    "drops saved targets with stale documents or missing permission (%#)", async (env) => {
      expect(await env.register().getTarget()).toBeNull();
      expect(env.session.remove).toHaveBeenCalledWith(sessionKey);
      expect(env.onClear).toHaveBeenCalledWith(expect.any(Object), "stale-session");
    },
  );
});
