import type {
  DashAdaptationSet,
  DashByteRange,
  DashContentProtection,
  DashInitSegment,
  DashManifest,
  DashPeriod,
  DashRepresentation,
  DashSegment,
} from "../types/dash";

export class DashParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DashParseError";
  }
}

// ---------------------------------------------------------------------------
// 最小 XML 解析器
//
// MPD 是规整的 XML，本文件不需要完整 XML 实现：只保留元素、属性、文本，
// 忽略注释 / 处理指令 / DOCTYPE，支持 CDATA 与常用实体。
// 解析失败一律抛 DashParseError，不做「尽力而为」的容错——
// 分片列表错一位，产物就是「能播但内容错位」，比直接失败更糟。
// ---------------------------------------------------------------------------

interface XmlNode {
  name: string;
  attributes: Record<string, string>;
  children: XmlNode[];
  text: string;
}

const NAME_START_RE = /[A-Za-z_:]/;
const NAME_CHAR_RE = /[A-Za-z0-9_:.\-]/;

function localName(name: string): string {
  const index = name.lastIndexOf(":");
  return index >= 0 ? name.slice(index + 1) : name;
}

function parseXml(source: string): XmlNode {
  const input = source.replace(/^\uFEFF/, "");
  let index = 0;

  const fail: (message: string) => never = (message) => {
    throw new DashParseError(`${message}（位置 ${index}）`);
  };

  const skipWhitespace = (): void => {
    while (index < input.length && /\s/.test(input[index])) index++;
  };

  const readName = (): string => {
    if (index >= input.length || !NAME_START_RE.test(input[index])) {
      fail("缺少合法的标签或属性名");
    }

    const start = index;

    while (index < input.length && NAME_CHAR_RE.test(input[index])) {
      index++;
    }

    return input.slice(start, index);
  };

  const skipUntil = (token: string, label: string): void => {
    const end = input.indexOf(token, index);

    if (end < 0) fail(`${label} 未闭合`);

    index = end + token.length;
  };

  const decodeEntities = (text: string): string => {
    if (
      text.includes("&") &&
      /&(?!(?:#\d+|#x[0-9A-Fa-f]+|[A-Za-z]+);)/.test(text)
    ) {
      fail(`存在未转义的 &：${text.trim().slice(0, 40)}`);
    }

    return text.replace(
      /&(#\d+|#x[0-9A-Fa-f]+|[A-Za-z]+);/g,
      (whole, body: string) => {
        if (body === "amp") return "&";
        if (body === "lt") return "<";
        if (body === "gt") return ">";
        if (body === "quot") return '"';
        if (body === "apos") return "'";

        const codePoint = body.startsWith("#x")
          ? Number.parseInt(body.slice(2), 16)
          : body.startsWith("#")
            ? Number.parseInt(body.slice(1), 10)
            : Number.NaN;

        if (
          !Number.isInteger(codePoint) ||
          codePoint < 0 ||
          codePoint > 0x10ffff
        ) {
          fail(`无效的字符实体：${whole}`);
        }

        return String.fromCodePoint(codePoint);
      }
    );
  };

  const stack: XmlNode[] = [];
  let root: XmlNode | undefined;

  while (index < input.length) {
    const lt = input.indexOf("<", index);

    if (lt < 0) {
      const text = input.slice(index);

      if (stack.length > 0) {
        stack[stack.length - 1].text += decodeEntities(text);
      } else if (text.trim()) {
        fail("根元素之外存在文本");
      }

      break;
    }

    if (lt > index) {
      const text = input.slice(index, lt);

      if (stack.length > 0) {
        stack[stack.length - 1].text += decodeEntities(text);
      } else if (text.trim()) {
        fail("根元素之外存在文本");
      }
    }

    index = lt;

    if (input.startsWith("<!--", index)) {
      skipUntil("-->", "注释");
      continue;
    }

    if (input.startsWith("<![CDATA[", index)) {
      const end = input.indexOf("]]>", index);

      if (end < 0) fail("CDATA 未闭合");

      if (stack.length === 0) fail("CDATA 出现在根元素之外");

      stack[stack.length - 1].text += input.slice(index + 9, end);
      index = end + 3;
      continue;
    }

    if (input.startsWith("<?", index)) {
      skipUntil("?>", "处理指令");
      continue;
    }

    if (input.startsWith("<!", index)) {
      // DOCTYPE 等：跳过，内部子集用 [ ... ] 包裹
      let depth = 0;

      while (index < input.length) {
        const char = input[index++];

        if (char === "[") depth++;
        else if (char === "]") depth--;
        else if (char === ">" && depth <= 0) break;
      }

      continue;
    }

    if (input.startsWith("</", index)) {
      index += 2;
      const name = readName();
      skipWhitespace();

      if (input[index] !== ">") fail(`结束标签 </${name}> 格式错误`);

      index++;

      const open = stack.pop();

      if (!open) fail(`多余的结束标签 </${name}>`);

      if (open.name !== name) {
        fail(`结束标签 </${name}> 与 <${open.name}> 不匹配`);
      }

      continue;
    }

    // 开始标签
    index++;
    const name = readName();
    const attributes: Record<string, string> = {};
    let selfClosing = false;

    for (;;) {
      skipWhitespace();

      if (index >= input.length) fail(`标签 <${name}> 未闭合`);

      if (input[index] === ">") {
        index++;
        break;
      }

      if (input.startsWith("/>", index)) {
        index += 2;
        selfClosing = true;
        break;
      }

      const attributeName = readName();
      skipWhitespace();

      if (input[index] !== "=") {
        fail(`属性 ${attributeName} 缺少 =`);
      }

      index++;
      skipWhitespace();

      const quote = input[index];

      if (quote !== '"' && quote !== "'") {
        fail(`属性 ${attributeName} 的值必须加引号`);
      }

      const end = input.indexOf(quote, index + 1);

      if (end < 0) fail(`属性 ${attributeName} 缺少结束引号`);

      if (
        Object.prototype.hasOwnProperty.call(attributes, attributeName)
      ) {
        fail(`属性 ${attributeName} 重复`);
      }

      attributes[attributeName] = decodeEntities(
        input.slice(index + 1, end)
      );

      index = end + 1;
    }

    const node: XmlNode = {
      name,
      attributes,
      children: [],
      text: "",
    };

    if (stack.length > 0) {
      stack[stack.length - 1].children.push(node);
    } else if (!root) {
      root = node;
    } else {
      fail("存在多个根元素");
    }

    if (!selfClosing) stack.push(node);
  }

  if (stack.length > 0) {
    fail(`标签 <${stack[stack.length - 1].name}> 未闭合`);
  }

  if (!root) fail("没有根元素");

  return root;
}

/** 取属性：先精确匹配，再按 localName 匹配（兼容 cenc:default_KID 这类前缀） */
function attr(node: XmlNode, name: string): string | undefined {
  if (Object.prototype.hasOwnProperty.call(node.attributes, name)) {
    return node.attributes[name];
  }

  for (const [key, value] of Object.entries(node.attributes)) {
    if (localName(key) === name) return value;
  }

  return undefined;
}

function child(node: XmlNode, name: string): XmlNode | undefined {
  return node.children.find((item) => localName(item.name) === name);
}

function children(node: XmlNode, name: string): XmlNode[] {
  return node.children.filter((item) => localName(item.name) === name);
}

// ---------------------------------------------------------------------------
// 基础取值
// ---------------------------------------------------------------------------

function parseIntegerAttr(
  node: XmlNode,
  name: string,
  minimum = 0
): number {
  const raw = attr(node, name);

  if (raw === undefined || raw.trim() === "") {
    throw new DashParseError(`缺少属性：${name}`);
  }

  const value = Number(raw.trim());

  if (
    !Number.isInteger(value) ||
    !Number.isFinite(value) ||
    value < minimum
  ) {
    throw new DashParseError(`无效的 ${name}：${raw}`);
  }

  return value;
}

function optionalIntegerAttr(
  node: XmlNode,
  name: string,
  minimum = 0
): number | undefined {
  const raw = attr(node, name);

  if (raw === undefined || raw.trim() === "") return undefined;

  const value = Number(raw.trim());

  if (
    !Number.isInteger(value) ||
    !Number.isFinite(value) ||
    value < minimum
  ) {
    throw new DashParseError(`无效的 ${name}：${raw}`);
  }

  return value;
}

/**
 * 解析 ISO 8601 时长（`PT1H2M3.5S`、`P1DT2H`）。
 *
 * 只接受 D / H / M / S：年和月的长度不固定，出现在 MPD 时长里说明
 * 生成端有问题，直接报错而不是猜。
 */
export function parseIsoDuration(raw: string): number {
  const value = raw.trim();
  const match =
    /^P(?:(\d+(?:\.\d+)?)D)?(?:T(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?)?$/.exec(
      value
    );

  if (!match) {
    throw new DashParseError(`无效的时长：${raw}`);
  }

  const [, days, hours, minutes, seconds] = match;

  if (
    days === undefined &&
    hours === undefined &&
    minutes === undefined &&
    seconds === undefined
  ) {
    throw new DashParseError(`无效的时长：${raw}`);
  }

  if (value.includes("T") && !/[DHMS]/.test(value.slice(value.indexOf("T")))) {
    throw new DashParseError(`无效的时长：${raw}`);
  }

  const total =
    (days ? Number(days) * 86400 : 0) +
    (hours ? Number(hours) * 3600 : 0) +
    (minutes ? Number(minutes) * 60 : 0) +
    (seconds ? Number(seconds) : 0);

  if (!Number.isFinite(total) || total < 0) {
    throw new DashParseError(`无效的时长：${raw}`);
  }

  return total;
}

function optionalDurationAttr(
  node: XmlNode,
  name: string
): number | undefined {
  const raw = attr(node, name);

  if (raw === undefined || raw.trim() === "") return undefined;

  return parseIsoDuration(raw);
}

/** 帧率：`25` 或 `30000/1001` */
function optionalFrameRate(node: XmlNode): number | undefined {
  const raw = attr(node, "frameRate");

  if (raw === undefined || raw.trim() === "") return undefined;

  const match = /^(\d+(?:\.\d+)?)(?:\/(\d+(?:\.\d+)?))?$/.exec(
    raw.trim()
  );

  if (!match) {
    throw new DashParseError(`无效的 frameRate：${raw}`);
  }

  const numerator = Number(match[1]);
  const denominator = match[2] === undefined ? 1 : Number(match[2]);

  if (
    !Number.isFinite(numerator) ||
    !Number.isFinite(denominator) ||
    numerator <= 0 ||
    denominator <= 0
  ) {
    throw new DashParseError(`无效的 frameRate：${raw}`);
  }

  return Number((numerator / denominator).toFixed(3));
}

/** 字节范围 `start-end`（闭区间） */
function parseByteRange(raw: string, label: string): DashByteRange {
  const match = /^(\d+)-(\d+)$/.exec(raw.trim());

  if (!match) {
    throw new DashParseError(`无效的 ${label}：${raw}`);
  }

  const start = Number(match[1]);
  const end = Number(match[2]);

  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    end < start
  ) {
    throw new DashParseError(`无效的 ${label}：${raw}`);
  }

  return { start, end };
}

function toAbsoluteUrl(
  value: string,
  base: string,
  label: string
): string {
  try {
    const url = new URL(value, base);

    if (url.protocol !== "http:" && url.protocol !== "https:") {
      throw new DashParseError(
        `${label} 只支持 HTTP/HTTPS：${value}`
      );
    }

    return url.href;
  } catch (error) {
    if (error instanceof DashParseError) throw error;

    throw new DashParseError(`无效的 ${label}：${value}`);
  }
}

/** 合并一级 BaseURL：无 BaseURL 或文本为空则沿用父级 */
function resolveBaseUrl(parent: string, node: XmlNode | undefined): string {
  if (!node) return parent;

  const text = node.text.trim();

  if (!text) return parent;

  return toAbsoluteUrl(text, parent, "BaseURL");
}

// ---------------------------------------------------------------------------
// SegmentTemplate
// ---------------------------------------------------------------------------

interface TimelineEntry {
  /** 起始时间，单位 timescale */
  t?: number;

  /** 时长，单位 timescale */
  d: number;

  /** 重复次数；-1 表示重复到下一个 S@t 或 Period 末尾 */
  r?: number;
}

interface TemplateInfo {
  media?: string;
  initialization?: string;
  startNumber?: number;
  /** 分片时长，单位 timescale */
  duration?: number;
  timescale?: number;
  presentationTimeOffset?: number;
  timeline?: TimelineEntry[];
}

function readTemplate(node: XmlNode | undefined): TemplateInfo | undefined {
  if (!node) return undefined;

  const timelineNode = child(node, "SegmentTimeline");
  let timeline: TimelineEntry[] | undefined;

  if (timelineNode) {
    timeline = children(timelineNode, "S").map((entry, index) => {
      const d = parseIntegerAttr(entry, "d", 1);
      const r = optionalIntegerAttr(entry, "r", -1);
      const t = optionalIntegerAttr(entry, "t", 0);

      if (r !== undefined && r < -1) {
        throw new DashParseError(
          `SegmentTimeline 第 ${index + 1} 个 S 的 r 无效：${r}`
        );
      }

      return { t, d, r };
    });

    if (timeline.length === 0) {
      throw new DashParseError("SegmentTimeline 为空");
    }
  }

  return {
    media: attr(node, "media"),
    initialization: attr(node, "initialization"),
    startNumber: optionalIntegerAttr(node, "startNumber", 1),
    duration: optionalIntegerAttr(node, "duration", 1),
    timescale: optionalIntegerAttr(node, "timescale", 1),
    presentationTimeOffset: optionalIntegerAttr(
      node,
      "presentationTimeOffset",
      0
    ),
    timeline,
  };
}

/** 逐属性继承：子级未声明的字段沿用父级（显式 0 视为已声明） */
function mergeTemplate(
  parent: TemplateInfo | undefined,
  childInfo: TemplateInfo | undefined
): TemplateInfo | undefined {
  if (!parent) return childInfo;
  if (!childInfo) return parent;

  return {
    media: childInfo.media ?? parent.media,
    initialization:
      childInfo.initialization ?? parent.initialization,
    startNumber: childInfo.startNumber ?? parent.startNumber,
    duration: childInfo.duration ?? parent.duration,
    timescale: childInfo.timescale ?? parent.timescale,
    presentationTimeOffset:
      childInfo.presentationTimeOffset ??
      parent.presentationTimeOffset,
    timeline: childInfo.timeline ?? parent.timeline,
  };
}

interface TemplateValues {
  RepresentationID: string;
  Number: number;
  Time: number;
  Bandwidth: number;
}

const TEMPLATE_RE = /\$(\$|[A-Za-z]+)(?:%([0-9]*)d)?\$/g;

function formatNumber(
  value: number,
  width: string | undefined
): string {
  if (width === undefined || width === "") {
    return String(value);
  }

  const zeroPadded = width.startsWith("0");
  const size = Number(zeroPadded ? width.slice(1) : width);

  if (!Number.isInteger(size) || size < 0) {
    throw new DashParseError(`无效的模板格式：%${width}d`);
  }

  return String(value).padStart(size, zeroPadded ? "0" : " ");
}

/** 展开 `$Number%05d$` 等模板变量 */
function expandTemplate(
  template: string,
  values: TemplateValues
): string {
  const result = template.replace(
    TEMPLATE_RE,
    (whole, name: string, width: string | undefined) => {
      if (name === "$") {
        if (width !== undefined) {
          throw new DashParseError("$$ 不支持格式");
        }

        return "$";
      }

      if (name === "RepresentationID") {
        if (width !== undefined) {
          throw new DashParseError(
            "$RepresentationID$ 不支持格式"
          );
        }

        return values.RepresentationID;
      }

      let numeric: number | undefined;

      if (name === "Number") numeric = values.Number;
      else if (name === "Time") numeric = values.Time;
      else if (name === "Bandwidth") numeric = values.Bandwidth;

      if (numeric === undefined) {
        throw new DashParseError(`不支持的模板变量：${whole}`);
      }

      return formatNumber(numeric, width);
    }
  );

  if (/\$[A-Za-z$]/.test(result)) {
    throw new DashParseError(`模板变量未闭合：${template}`);
  }

  return result;
}

function expandSegments(options: {
  template: TemplateInfo;
  representationId: string;
  bandwidth: number;
  periodDuration?: number;
}): DashSegment[] {
  const { template, representationId, bandwidth, periodDuration } =
    options;

  const media = template.media;

  if (!media) {
    throw new DashParseError(
      "SegmentTemplate 缺少 media 模板"
    );
  }

  const timescale = template.timescale ?? 1;
  const presentationTimeOffset = template.presentationTimeOffset ?? 0;
  const startNumber = template.startNumber ?? 1;

  const build = (
    number: number,
    time: number,
    duration: number
  ): DashSegment => {
    const uri = expandTemplate(media, {
      RepresentationID: representationId,
      Number: number,
      Time: time,
      Bandwidth: bandwidth,
    }).trim();

    if (!uri) {
      throw new DashParseError("media 模板展开后为空");
    }

    return {
      number,
      time: Number(
        ((time - presentationTimeOffset) / timescale).toFixed(6)
      ),
      duration: Number((duration / timescale).toFixed(6)),
      uri,
    };
  };

  const segments: DashSegment[] = [];
  let number = startNumber;

  if (template.timeline) {
    const timeline = template.timeline;

    // S@t 缺省时沿用上一段的结束时间，不是回到 0
    let current = 0;

    for (let index = 0; index < timeline.length; index++) {
      const entry = timeline[index];

      if (entry.t !== undefined) current = entry.t;

      const start = current;
      const repeat = entry.r ?? 0;
      let count: number;

      if (repeat >= 0) {
        count = repeat + 1;
      } else {
        // r = -1：重复到下一个 S@t，或 Period 末尾
        const next = timeline[index + 1];

        if (next && next.t !== undefined) {
          if (next.t <= start) {
            throw new DashParseError(
              "SegmentTimeline 的 S@t 未递增"
            );
          }

          count = Math.ceil((next.t - start) / entry.d);
        } else {
          if (periodDuration === undefined) {
            throw new DashParseError(
              "SegmentTimeline 的 r=-1 需要 Period 时长才能确定重复次数"
            );
          }

          const end =
            presentationTimeOffset + periodDuration * timescale;

          count = Math.ceil((end - start) / entry.d);

          if (count <= 0) {
            throw new DashParseError(
              "SegmentTimeline 的 r=-1 无法展开（起始时间超出 Period）"
            );
          }
        }
      }

      for (let k = 0; k < count; k++) {
        segments.push(build(number, start + k * entry.d, entry.d));
        number++;
      }

      current = start + count * entry.d;
    }

    return segments;
  }

  if (template.duration === undefined) {
    throw new DashParseError(
      "SegmentTemplate 既无 SegmentTimeline 也无 duration，无法确定分片数量"
    );
  }

  if (periodDuration === undefined) {
    throw new DashParseError(
      "SegmentTemplate 无 SegmentTimeline 时需要 Period 时长才能确定分片数量"
    );
  }

  const count = Math.ceil(
    (periodDuration * timescale) / template.duration
  );

  if (count <= 0) {
    throw new DashParseError("SegmentTemplate 展开后没有分片");
  }

  for (let k = 0; k < count; k++) {
    segments.push(
      build(number, k * template.duration, template.duration)
    );
    number++;
  }

  return segments;
}

function buildInitSegment(
  template: TemplateInfo,
  representationId: string,
  bandwidth: number
): DashInitSegment | undefined {
  if (!template.initialization) return undefined;

  const uri = expandTemplate(template.initialization, {
    RepresentationID: representationId,
    Number: template.startNumber ?? 1,
    Time: 0,
    Bandwidth: bandwidth,
  }).trim();

  if (!uri) {
    throw new DashParseError("initialization 模板展开后为空");
  }

  return { uri };
}

// ---------------------------------------------------------------------------
// SegmentList
// ---------------------------------------------------------------------------

interface ListInfo {
  duration?: number;
  timescale: number;
  init?: DashInitSegment;
  urls: Array<{ media: string; byteRange?: DashByteRange }>;
}

function readSegmentList(
  node: XmlNode
): ListInfo {
  const timescale = optionalIntegerAttr(node, "timescale", 1) ?? 1;
  const duration = optionalIntegerAttr(node, "duration", 1);

  const initNode = child(node, "Initialization");
  let init: DashInitSegment | undefined;

  if (initNode) {
    const sourceUrl = attr(initNode, "sourceURL");
    const range = attr(initNode, "range");

    if (!sourceUrl) {
      throw new DashParseError("Initialization 缺少 sourceURL");
    }

    init = {
      uri: sourceUrl.trim(),
      byteRange: range
        ? parseByteRange(range, "Initialization@range")
        : undefined,
    };
  }

  const urls = children(node, "SegmentURL").map((entry) => {
    const media = attr(entry, "media");
    const mediaRange = attr(entry, "mediaRange");

    if (!media) {
      throw new DashParseError("SegmentURL 缺少 media");
    }

    return {
      media: media.trim(),
      byteRange: mediaRange
        ? parseByteRange(mediaRange, "SegmentURL@mediaRange")
        : undefined,
    };
  });

  if (urls.length === 0) {
    throw new DashParseError("SegmentList 中没有 SegmentURL");
  }

  return { duration, timescale, init, urls };
}

// ---------------------------------------------------------------------------
// ContentProtection
// ---------------------------------------------------------------------------

const DRM_SCHEMES = [
  "edef8ba9-79d6-4ace-a3c8-27dcd51d21ed", // Widevine
  "9a04f079-9840-4286-ab92-e65be0885f95", // PlayReady
  "94ce86fb-07ff-4f43-adb8-93d2fa968ca2", // FairPlay
];

function isDrmScheme(schemeIdUri: string): boolean {
  const value = schemeIdUri.toLowerCase();

  return (
    value.includes("widevine") ||
    value.includes("playready") ||
    value.includes("fairplay") ||
    DRM_SCHEMES.some((uuid) => value.includes(uuid))
  );
}

function readContentProtection(
  nodes: XmlNode[]
): DashContentProtection[] {
  return nodes.map((node) => {
    const schemeIdUri = attr(node, "schemeIdUri");

    if (!schemeIdUri || !schemeIdUri.trim()) {
      throw new DashParseError(
        "ContentProtection 缺少 schemeIdUri"
      );
    }

    return {
      schemeIdUri: schemeIdUri.trim(),
      value: attr(node, "value"),
      defaultKid: attr(node, "default_KID"),
      drm: isDrmScheme(schemeIdUri),
    };
  });
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------

function assertSupportedMimeType(
  mimeType: string | undefined,
  label: string
): void {
  if (!mimeType) return;

  if (/webm/i.test(mimeType)) {
    throw new DashParseError(
      `${label} 使用 WebM 容器，本版本只支持 fMP4（video/mp4、audio/mp4）`
    );
  }
}

function readSegmentBase(
  hierarchy: XmlNode[],
  uri: string,
  id: string
): DashRepresentation["segmentBase"] {
  let indexRange: string | undefined;
  let initialization: XmlNode | undefined;
  let hasSegmentBase = false;

  for (const level of hierarchy) {
    const bases = children(level, "SegmentBase");
    if (bases.length === 0) continue;
    if (bases.length > 1) {
      throw new DashParseError(`Representation ${id} 的同一级存在多个 SegmentBase`);
    }

    const base = bases[0];
    hasSegmentBase = true;
    if (child(base, "RepresentationIndex")) {
      throw new DashParseError(`Representation ${id} 的 SegmentBase 不支持 RepresentationIndex`);
    }
    indexRange = attr(base, "indexRange") ?? indexRange;
    initialization = child(base, "Initialization") ?? initialization;
  }

  if (!hasSegmentBase) return undefined;

  if (hierarchy.some((level) => child(level, "SegmentTemplate") || child(level, "SegmentList"))) {
    throw new DashParseError(`Representation ${id} 的 SegmentBase 与 SegmentTemplate / SegmentList 寻址冲突`);
  }

  if (indexRange === undefined) {
    throw new DashParseError(`Representation ${id} 的 SegmentBase 缺少 indexRange`);
  }
  const initializationRange = initialization && attr(initialization, "range");
  if (!initialization || initializationRange === undefined) {
    throw new DashParseError(`Representation ${id} 的 SegmentBase 缺少 Initialization@range`);
  }

  const sourceUrl = attr(initialization, "sourceURL")?.trim();
  if (sourceUrl && toAbsoluteUrl(sourceUrl, uri, "Initialization@sourceURL") !== uri) {
    throw new DashParseError(`Representation ${id} 的 SegmentBase 初始化段必须位于同一资源`);
  }

  return {
    uri,
    indexRange: parseByteRange(indexRange, "SegmentBase@indexRange"),
    initializationRange: parseByteRange(initializationRange, "Initialization@range"),
  };
}

function parseRepresentation(options: {
  node: XmlNode;
  index: number;
  adaptationSet: XmlNode;
  period: XmlNode;
  baseUrl: string;
  periodDuration?: number;
  adaptationMimeType?: string;
  adaptationCodecs?: string;
  adaptationWidth?: number;
  adaptationHeight?: number;
  adaptationFrameRate?: number;
  adaptationContentProtection: XmlNode[];
}): DashRepresentation {
  const {
    node,
    index,
    adaptationSet,
    period,
    baseUrl,
    periodDuration,
  } = options;

  const id = attr(node, "id");

  if (!id || !id.trim()) {
    throw new DashParseError(
      `Representation #${index + 1} 缺少 @id`
    );
  }

  const bandwidth = parseIntegerAttr(node, "bandwidth", 1);
  const mimeType = attr(node, "mimeType") ?? options.adaptationMimeType;

  assertSupportedMimeType(mimeType, `Representation ${id}`);

  const baseUrlForRepresentation = resolveBaseUrl(
    baseUrl,
    child(node, "BaseURL")
  );

  const contentProtection = [
    ...options.adaptationContentProtection,
    ...children(node, "ContentProtection"),
  ];

  const segmentBase = readSegmentBase(
    [period, adaptationSet, node],
    baseUrlForRepresentation,
    id
  );
  if (segmentBase) {
    return {
      id,
      bandwidth,
      mimeType,
      codecs: attr(node, "codecs") ?? options.adaptationCodecs,
      width: optionalIntegerAttr(node, "width", 1) ?? options.adaptationWidth,
      height: optionalIntegerAttr(node, "height", 1) ?? options.adaptationHeight,
      frameRate: optionalFrameRate(node) ?? options.adaptationFrameRate,
      baseUrl: baseUrlForRepresentation,
      init: { uri: segmentBase.uri, byteRange: segmentBase.initializationRange },
      segmentBase,
      segments: [],
      contentProtection: readContentProtection(contentProtection),
    };
  }

  const template = mergeTemplate(
    mergeTemplate(
      readTemplate(child(period, "SegmentTemplate")),
      readTemplate(child(adaptationSet, "SegmentTemplate"))
    ),
    readTemplate(child(node, "SegmentTemplate"))
  );

  const listNode =
    child(node, "SegmentList") ?? child(adaptationSet, "SegmentList");
  const list = listNode ? readSegmentList(listNode) : undefined;

  if (template?.media) {
    const segments = expandSegments({
      template,
      representationId: id,
      bandwidth,
      periodDuration,
    });

    const init = buildInitSegment(template, id, bandwidth);

    return {
      id,
      bandwidth,
      mimeType,
      codecs: attr(node, "codecs") ?? options.adaptationCodecs,
      width:
        optionalIntegerAttr(node, "width", 1) ??
        options.adaptationWidth,
      height:
        optionalIntegerAttr(node, "height", 1) ??
        options.adaptationHeight,
      frameRate:
        optionalFrameRate(node) ?? options.adaptationFrameRate,
      baseUrl: baseUrlForRepresentation,
      init: init
        ? {
            ...init,
            uri: toAbsoluteUrl(
              init.uri,
              baseUrlForRepresentation,
              `Representation ${id} 的 initialization`
            ),
          }
        : undefined,
      segments: segments.map((segment) => ({
        ...segment,
        uri: toAbsoluteUrl(
          segment.uri,
          baseUrlForRepresentation,
          `Representation ${id} 的分片地址`
        ),
      })),
      contentProtection: readContentProtection(contentProtection),
    };
  }

  if (list) {
    const { duration: listDuration, timescale } = list;

    if (listDuration === undefined && periodDuration === undefined) {
      throw new DashParseError(
        `Representation ${id} 的 SegmentList 缺少 duration，且无 Period 时长可推导`
      );
    }

    const duration =
      listDuration ??
      Math.round(((periodDuration ?? 0) * timescale) / list.urls.length);

    const segments = list.urls.map((entry, segmentIndex) => ({
      number: segmentIndex + 1,
      time: Number(
        ((segmentIndex * duration) / timescale).toFixed(6)
      ),
      duration: Number((duration / timescale).toFixed(6)),
      uri: toAbsoluteUrl(
        entry.media,
        baseUrlForRepresentation,
        `Representation ${id} 的分片地址`
      ),
      byteRange: entry.byteRange,
    }));

    return {
      id,
      bandwidth,
      mimeType,
      codecs: attr(node, "codecs") ?? options.adaptationCodecs,
      width:
        optionalIntegerAttr(node, "width", 1) ??
        options.adaptationWidth,
      height:
        optionalIntegerAttr(node, "height", 1) ??
        options.adaptationHeight,
      frameRate:
        optionalFrameRate(node) ?? options.adaptationFrameRate,
      baseUrl: baseUrlForRepresentation,
      init: list.init
        ? {
            ...list.init,
            uri: toAbsoluteUrl(
              list.init.uri,
              baseUrlForRepresentation,
              `Representation ${id} 的 initialization`
            ),
          }
        : undefined,
      segments,
      contentProtection: readContentProtection(contentProtection),
    };
  }

  throw new DashParseError(
    `Representation ${id} 没有 SegmentTemplate / SegmentList / SegmentBase，无法确定分片列表`
  );
}

/**
 * 解析静态 MPD：单 Period、fMP4、SegmentTemplate（含 SegmentTimeline）、
 * SegmentList 与单资源 SegmentBase。动态 MPD、多 Period、WebM 不支持。
 */
export function parseDashManifest(
  content: string,
  mpdUrl: string
): DashManifest {
  if (!content || !content.trim()) {
    throw new DashParseError("MPD 内容为空");
  }

  const baseUrl = toAbsoluteUrl(mpdUrl, mpdUrl, "MPD 地址");
  const root = parseXml(content);

  if (localName(root.name) !== "MPD") {
    throw new DashParseError(
      `根元素必须是 MPD，实际为 <${root.name}>`
    );
  }

  const type = attr(root, "type");

  if (type !== undefined && type !== "static") {
    if (type === "dynamic") {
      throw new DashParseError(
        "动态 MPD（直播）暂不支持，归 V0.3.2"
      );
    }

    throw new DashParseError(`未知的 MPD@type：${type}`);
  }

  const mediaPresentationDuration = optionalDurationAttr(
    root,
    "mediaPresentationDuration"
  );

  const minBufferTime = optionalDurationAttr(root, "minBufferTime");

  const mpdBaseUrl = resolveBaseUrl(baseUrl, child(root, "BaseURL"));

  const periodNodes = children(root, "Period");

  if (periodNodes.length === 0) {
    throw new DashParseError("MPD 中没有 Period");
  }

  if (periodNodes.length > 1) {
    throw new DashParseError(
      `多 Period 暂不支持（实际 ${periodNodes.length} 个）`
    );
  }

  const periodNode = periodNodes[0];
  const periodBaseUrl = resolveBaseUrl(
    mpdBaseUrl,
    child(periodNode, "BaseURL")
  );
  const periodDuration =
    optionalDurationAttr(periodNode, "duration") ??
    mediaPresentationDuration;

  const adaptationNodes = children(periodNode, "AdaptationSet");

  if (adaptationNodes.length === 0) {
    throw new DashParseError("Period 中没有 AdaptationSet");
  }

  const adaptations: DashAdaptationSet[] = adaptationNodes.map(
    (adaptationNode, adaptationIndex) => {
      const adaptationMimeType = attr(adaptationNode, "mimeType");

      assertSupportedMimeType(
        adaptationMimeType,
        `AdaptationSet #${adaptationIndex + 1}`
      );

      const representationNodes = children(
        adaptationNode,
        "Representation"
      );

      if (representationNodes.length === 0) {
        throw new DashParseError(
          `AdaptationSet #${adaptationIndex + 1} 中没有 Representation`
        );
      }

      const adaptationBaseUrl = resolveBaseUrl(
        periodBaseUrl,
        child(adaptationNode, "BaseURL")
      );

      const contentType =
        attr(adaptationNode, "contentType") ??
        (adaptationMimeType
          ? adaptationMimeType.split("/")[0]
          : undefined);

      const adaptationContentProtection = children(
        adaptationNode,
        "ContentProtection"
      );

      const adaptationCodecs = attr(adaptationNode, "codecs");
      const adaptationWidth = optionalIntegerAttr(
        adaptationNode,
        "width",
        1
      );
      const adaptationHeight = optionalIntegerAttr(
        adaptationNode,
        "height",
        1
      );
      const adaptationFrameRate = optionalFrameRate(adaptationNode);

      const representations = representationNodes.map(
        (representationNode, representationIndex) =>
          parseRepresentation({
            node: representationNode,
            index: representationIndex,
            adaptationSet: adaptationNode,
            period: periodNode,
            baseUrl: adaptationBaseUrl,
            periodDuration,
            adaptationMimeType,
            adaptationCodecs,
            adaptationWidth,
            adaptationHeight,
            adaptationFrameRate,
            adaptationContentProtection,
          })
      );

      return {
        id: attr(adaptationNode, "id"),
        contentType,
        mimeType: adaptationMimeType,
        codecs: adaptationCodecs,
        language: attr(adaptationNode, "lang"),
        width: adaptationWidth,
        height: adaptationHeight,
        frameRate: adaptationFrameRate,
        representations,
      };
    }
  );

  return {
    url: baseUrl,
    type: "static",
    mediaPresentationDuration,
    minBufferTime,
    periods: [
      {
        id: attr(periodNode, "id"),
        duration: periodDuration,
        adaptations,
      } satisfies DashPeriod,
    ],
  };
}
