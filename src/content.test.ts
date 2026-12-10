import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanFilenameStem, fileNameFromUrl, suggestedFilenameStem, type VideoQueryResponse } from "./types/video";

const PAGE_URL = "https://page.example/player";
const mediaUrl = (name: string) => `https://media.example/${name}`;

class Scope extends EventTarget {
  elements: ElementStub[] = [];
  structuredData: { textContent: string }[] = [];

  querySelectorAll(selector: string) {
    return selector === "*" ? this.elements : this.structuredData;
  }
}

class ElementStub {
  shadowRoot: Scope | null = null;
  constructor(readonly hiddenRoot?: Scope) {}
}

class VideoStub extends ElementStub {
  currentSrc = "";
  videoWidth = 0;
  videoHeight = 0;
  duration = NaN;
  sources: { src: string }[] = [];
  title = "";

  getAttribute(name: string) { return name === "title" ? this.title : null; }

  constructor(public src: string) {
    super();
  }

  querySelectorAll(selector: string) {
    return selector === "source" ? this.sources : [];
  }
}

function hostWith(root: Scope) {
  const host = new ElementStub();
  host.shadowRoot = root;
  return host;
}

class ObserverStub {
  static active = new Map<Scope, ObserverStub>();
  private scope?: Scope;

  constructor(private callback: () => void) {}

  observe(scope: Scope) {
    this.scope = scope;
    ObserverStub.active.set(scope, this);
  }

  disconnect() {
    if (this.scope) ObserverStub.active.delete(this.scope);
  }

  notify() {
    this.callback();
  }
}

const documentScope = Object.assign(new Scope(), { title: "播放器" });
const sendMessage = vi.fn(async (_message: { type: string; response?: VideoQueryResponse }) => {});
const addMessageListener = vi.fn<(listener: (
  message: { type: string },
  sender: unknown,
  respond: (response: VideoQueryResponse) => void,
) => boolean) => void>();
const addConnectListener = vi.fn();
const getEntriesByType = vi.fn<() => Partial<PerformanceResourceTiming>[]>();

function reports() {
  return sendMessage.mock.calls.flatMap(([message]) =>
    message.type === "VIDEOS_UPDATED" && message.response ? [message.response] : []
  );
}

async function startContent(isTop = true) {
  const frame = { top: {} };
  if (isTop) frame.top = frame;
  vi.stubGlobal("window", frame);
  await import("./content");
}

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers();
  documentScope.elements = [];
  documentScope.structuredData = [];
  ObserverStub.active.clear();
  sendMessage.mockClear();
  addMessageListener.mockClear();
  addConnectListener.mockClear();
  getEntriesByType.mockReset().mockReturnValue([]);
  vi.stubGlobal("document", documentScope);
  vi.stubGlobal("location", { href: PAGE_URL });
  vi.stubGlobal("HTMLVideoElement", VideoStub);
  vi.stubGlobal("MutationObserver", ObserverStub);
  vi.stubGlobal("performance", { getEntriesByType, now: () => 42 });
  vi.stubGlobal("chrome", {
    runtime: {
      sendMessage,
      onMessage: { addListener: addMessageListener },
      onConnect: { addListener: addConnectListener },
    },
  });
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("content media detection", () => {
  it("扫描文档和多层开放根，保留来源与签名，不进入关闭根或 iframe", async () => {
    const shared = mediaUrl("shared.mp4?sig=abc");
    const sourceUrl = mediaUrl("nested.webm");
    const light = new VideoStub(shared);
    light.videoWidth = 1920;
    const nested = new VideoStub("blob:https://page.example/video");
    nested.sources = [{ src: sourceUrl }];
    const inner = Object.assign(new Scope(), { elements: [nested] });
    const outer = Object.assign(new Scope(), { elements: [hostWith(inner), new VideoStub(shared)] });
    const hidden = Object.assign(new Scope(), { elements: [new VideoStub(mediaUrl("closed.mp4"))] });
    const iframe = Object.assign(new ElementStub(), { contentDocument: hidden });
    documentScope.elements = [light, hostWith(outer), new ElementStub(hidden), iframe];
    getEntriesByType.mockReturnValue([
      { name: `${shared}#part`, startTime: 1, encodedBodySize: 0, transferSize: 80 },
    ]);
    // 性能入口按原逻辑过滤 URL，签名查询参数保留，fragment 在归一化时移除。
    await startContent();

    expect(reports()[0].videos).toHaveLength(2);
    expect(reports()[0].videos).toEqual(expect.arrayContaining([
      expect.objectContaining({ url: shared, width: 1920, sizeBytes: 80, sources: ["performance", "video-element"] }),
      expect.objectContaining({ url: sourceUrl, sources: ["video-element"] }),
    ]));
    expect([...ObserverStub.active.keys()]).toEqual([documentScope, outer, inner]);
  });

  it("只关联当前媒体 URL 的标题，并报告标题单独变化与冲突", async () => {
    const video = new VideoStub(mediaUrl("selected.mp4"));
    video.title = "视频标题";
    const other = mediaUrl("other.m3u8?key=1");
    video.sources = [{ src: other }];
    documentScope.elements = [video];
    documentScope.structuredData = [{ textContent: JSON.stringify({ "@graph": [
      { "@type": "VideoObject", name: "结构化标题", contentUrl: other },
      { "@type": "VideoObject", name: "另一条地址", contentUrl: mediaUrl("other.m3u8?key=2") },
      { "@type": "VideoObject", name: "优先级较低", contentUrl: video.src },
    ] }) }];
    await startContent();
    const findTitle = (url: string) => reports().at(-1)?.videos.find((item) => item.url === url)?.videoTitle;
    expect(findTitle(video.src)).toBe("视频标题");
    expect(findTitle(other)).toBe("结构化标题");
    video.title = "更新后的标题";
    ObserverStub.active.get(documentScope)!.notify();
    vi.advanceTimersByTime(300);
    expect(findTitle(video.src)).toBe("更新后的标题");
    documentScope.elements.push(Object.assign(new VideoStub(video.src), { title: "冲突标题" }));
    ObserverStub.active.get(documentScope)!.notify();
    vi.advanceTimersByTime(300);
    expect(findTitle(video.src)).toBeNull();
  });

  it("按标题、可归属页面标题、解码后的 URL 基名回退，保留中文和实际扩展名", () => {
    const url = mediaUrl("%E4%B8%AD%E6%96%87.webm?token=123");
    expect(suggestedFilenameStem({ url, videoTitle: "视频标题", filenamePageTitle: "页面" })).toBe("视频标题");
    expect(suggestedFilenameStem({ url, filenamePageTitle: "页面" })).toBe("页面");
    expect(suggestedFilenameStem({ url })).toBe("中文");
    expect(cleanFilenameStem(" ..中文/\\标题\u0000?.mp4 ")).toBe("中文__标题__");
    expect(cleanFilenameStem("NUL.tar")).toBe("_NUL.tar");
    expect(cleanFilenameStem("汉".repeat(100))).toBe("汉".repeat(60));
    expect(fileNameFromUrl(url, "file", undefined, "手改")).toBe("手改.webm");
  });

  it("页面标题命名去掉常见网站后缀，未命中保留原样", () => {
    const url = mediaUrl("clip.mp4");
    expect(suggestedFilenameStem({ url, filenamePageTitle: "精彩视频_哔哩哔哩_bilibili" })).toBe("精彩视频");
    expect(suggestedFilenameStem({ url, filenamePageTitle: "Amazing Video - YouTube" })).toBe("Amazing Video");
    expect(suggestedFilenameStem({ url, filenamePageTitle: "短视频 - 抖音" })).toBe("短视频");
    expect(suggestedFilenameStem({ url, filenamePageTitle: "纪录片 | 腾讯视频" })).toBe("纪录片");
    expect(suggestedFilenameStem({ url, filenamePageTitle: "普通页面标题" })).toBe("普通页面标题");
    // 视频自身标题不做后缀清洗
    expect(suggestedFilenameStem({ url, videoTitle: "标题 - YouTube", filenamePageTitle: "页面 - 抖音" })).toBe("标题 - YouTube");
  });

  it("DOM 与 Performance 不上报 FLV，连查询参数伪装成受支持后缀也不接受", async () => {
    const urls = ["live.flv", "live.FLV?token=example.mp4", "live?token=example.webm"].map(mediaUrl);
    documentScope.elements = urls.map((url) => new VideoStub(url));
    const video = new VideoStub("");
    video.sources = urls.map((src) => ({ src }));
    const root = Object.assign(new Scope(), { elements: [video] });
    documentScope.elements.push(hostWith(root));
    getEntriesByType.mockReturnValue(urls.map((name) => ({
      name, startTime: 1, encodedBodySize: 100,
    })));
    await startContent();
    expect(reports()[0].videos).toEqual([]);
  });

  it("通过周期扫描发现晚建根，通过同一防抖处理根内变化和媒体事件", async () => {
    const host = new ElementStub();
    documentScope.elements = [host];
    await startContent();

    const video = new VideoStub(mediaUrl("late.mp4"));
    const root = Object.assign(new Scope(), { elements: [video] });
    // 已连接宿主 attachShadow 不会在文档上产生 mutation。
    host.shadowRoot = root;
    vi.advanceTimersByTime(2999);
    expect(reports()).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(reports().at(-1)?.videos).toEqual([expect.objectContaining({ url: video.src })]);

    const observer = ObserverStub.active.get(root)!;
    const getScans = () => getEntriesByType.mock.calls.length;
    const scans = getScans();
    video.src = mediaUrl("changed.mp4");
    observer.notify();
    vi.advanceTimersByTime(200);
    video.duration = 12;
    const event = new Event("loadedmetadata");
    Object.defineProperty(event, "target", { value: video });
    root.dispatchEvent(event);
    vi.advanceTimersByTime(299);
    expect(getScans()).toBe(scans);
    vi.advanceTimersByTime(1);
    expect(getScans()).toBe(scans + 1);
    expect(reports().at(-1)?.videos).toContainEqual(expect.objectContaining({ url: video.src, duration: 12 }));
    expect(ObserverStub.active.get(root)).toBe(observer);

    documentScope.elements = [];
    ObserverStub.active.get(documentScope)!.notify();
    vi.advanceTimersByTime(300);
    expect(ObserverStub.active.has(root)).toBe(false);
    const scansAfterRemoval = getScans();
    root.dispatchEvent(event);
    vi.advanceTimersByTime(300);
    expect(getScans()).toBe(scansAfterRemoval);
  });

  it("子帧使用自身 URL 和标题主动上报，不应答旧弹窗广播", async () => {
    documentScope.elements = [new VideoStub(mediaUrl("frame.mp4"))];
    await startContent(false);
    expect(reports()).toEqual([expect.objectContaining({
      pageUrl: PAGE_URL,
      pageTitle: documentScope.title,
      videos: [expect.objectContaining({ url: mediaUrl("frame.mp4") })],
    })]);
    const listener = addMessageListener.mock.calls[0][0];
    const respond = vi.fn();
    listener({ type: "QUERY_VIDEOS" }, {}, respond);
    expect(respond).not.toHaveBeenCalled();
    listener({ type: "QUERY_FRAME_MEDIA" }, {}, respond);
    expect(respond).toHaveBeenCalledWith(reports().at(-1));
  });

  it("顶层仍可响应旧弹窗直查", async () => {
    await startContent();
    const respond = vi.fn();
    addMessageListener.mock.calls[0][0]({ type: "QUERY_VIDEOS" }, {}, respond);
    expect(respond).toHaveBeenCalledWith(reports().at(-1));
  });

  it.each([true, false])("不再响应页面代拉消息或注册 Port 桥（顶层：%s）", async (isTop) => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    await startContent(isTop);

    const listener = addMessageListener.mock.calls[0][0];
    const respond = vi.fn();
    for (const type of ["FETCH_TEXT", "FETCH_SIZE", "FETCH_BINARY"]) {
      expect(listener({ type }, {}, respond)).toBe(false);
    }
    expect(respond).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(addConnectListener).not.toHaveBeenCalled();
  });
});
