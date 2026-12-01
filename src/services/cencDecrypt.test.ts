import { describe, expect, it } from "vitest";

import {
  childBoxes,
  concatBytes,
  makeBox,
  parseBoxes,
  writeU32,
} from "./mp4Box";

import {
  decryptCencFragment,
  hasCencInit,
  readTrackEncryption,
  stripCencFromInit,
} from "./cencDecrypt";

/** 000102…0f */
const KEY = Uint8Array.from({ length: 16 }, (_, i) => i);

const TRACK_ID = 1;
const IV_SIZE = 8;

function ascii(text: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(text, (char) => char.charCodeAt(0));
}

function hex(text: string): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(text.length / 2);

  for (let i = 0; i < out.length; i++) {
    out[i] = Number.parseInt(text.slice(i * 2, i * 2 + 2), 16);
  }

  return out;
}

function u32(value: number): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(4);
  writeU32(bytes, 0, value);
  return bytes;
}

function u16(value: number): Uint8Array<ArrayBuffer> {
  return new Uint8Array([(value >> 8) & 0xff, value & 0xff]);
}

function u64(value: number): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(8);
  writeU32(bytes, 0, Math.floor(value / 2 ** 32));
  writeU32(bytes, 4, value >>> 0);
  return bytes;
}

/** tenc：ver/flags(4) + reserved(1) + reserved(1) + isProtected(1) + ivSize(1) + KID(16) */
function tencPayload(ivSize: number): Uint8Array<ArrayBuffer> {
  const payload = new Uint8Array(24);
  payload[6] = 1;
  payload[7] = ivSize;
  return payload;
}

/** encv 样本入口：78 字节固定头 + avcC + sinf(frma/schm/schi(tenc)) */
function encvEntry(ivSize = IV_SIZE): Uint8Array<ArrayBuffer> {
  const fixed = new Uint8Array(78);

  const frma = makeBox("frma", ascii("avc1"));

  const schm = makeBox(
    "schm",
    // schm 是 full box：ver/flags(4) + scheme_type(4) + scheme_version(4)
    concatBytes([u32(0), ascii("cenc"), u32(0x0001_0000)])
  );

  const schi = makeBox("schi", makeBox("tenc", tencPayload(ivSize)));

  const sinf = makeBox("sinf", concatBytes([frma, schm, schi]));

  return makeBox(
    "encv",
    concatBytes([fixed, makeBox("avcC", new Uint8Array(4)), sinf])
  );
}

/** 最小化但结构完整的初始化段：ftyp + moov(trak(tkhd/mdia(minf(stbl(stsd(encv)))))） */
function encryptedInit(ivSize = IV_SIZE): Uint8Array<ArrayBuffer> {
  const tkhdPayload = new Uint8Array(20);
  writeU32(tkhdPayload, 12, TRACK_ID);
  const tkhd = makeBox("tkhd", tkhdPayload);

  const stsd = makeBox(
    "stsd",
    concatBytes([u32(0), u32(1), encvEntry(ivSize)])
  );

  const mdia = makeBox(
    "mdia",
    makeBox("minf", makeBox("stbl", stsd))
  );

  const trak = makeBox("trak", concatBytes([tkhd, mdia]));

  const ftyp = makeBox("ftyp", concatBytes([ascii("isom"), u32(0)]));

  return concatBytes([ftyp, makeBox("moov", trak)]);
}

interface SamplePlan {
  iv: Uint8Array<ArrayBuffer>;
  size: number;
  subsamples?: Array<{ clear: number; protected: number }>;
}

interface TrafOptions {
  /** 额外 tfhd flags */
  tfhdFlags?: number;
  /** tfhd 中 track_ID 之后的附加负载（须与 tfhdFlags 对应） */
  tfhdExtra?: Uint8Array;
  /** senc 声明的样本数；默认与 samples 相同 */
  sencCount?: number;
  /** 是否写入 senc box；默认 true */
  withSenc?: boolean;
  /** 直接用给定的 senc 负载（不含 box 头）替换自动构造，用于构造截断/尾随 senc */
  sencRaw?: Uint8Array<ArrayBuffer>;
}

function buildTraf(
  samples: SamplePlan[],
  dataOffset: number,
  options: TrafOptions = {}
): Uint8Array<ArrayBuffer> {
  const {
    tfhdFlags = 0,
    tfhdExtra = new Uint8Array(0),
    sencCount = samples.length,
    withSenc = true,
    sencRaw,
  } = options;

  const tfhd = makeBox(
    "tfhd",
    concatBytes([u32(tfhdFlags), u32(TRACK_ID), tfhdExtra])
  );

  // flags：data_offset(0x1) + sample_size(0x2 00)
  const trunFlags = 0x000001 | 0x000200;
  const trunParts: Uint8Array[] = [
    u32(trunFlags),
    u32(samples.length),
    u32(dataOffset),
  ];

  for (const sample of samples) trunParts.push(u32(sample.size));

  const trun = makeBox("trun", concatBytes(trunParts));

  const parts: Uint8Array[] = [tfhd, trun];

  if (withSenc) {
    if (sencRaw) {
      parts.push(makeBox("senc", sencRaw));
    } else {
      const hasSub = samples.some((sample) => sample.subsamples);
      const sencParts: Uint8Array[] = [
        u32(hasSub ? 0x000002 : 0),
        u32(sencCount),
      ];

      for (let i = 0; i < sencCount; i++) {
        sencParts.push(samples[i].iv);

        if (!hasSub) continue;

        const subs = samples[i].subsamples ?? [];
        sencParts.push(u16(subs.length));

        for (const sub of subs) {
          sencParts.push(
            concatBytes([u16(sub.clear), u32(sub.protected)])
          );
        }
      }

      parts.push(makeBox("senc", concatBytes(sencParts)));
    }
  }

  return makeBox("traf", concatBytes(parts));
}

interface FragmentOptions extends TrafOptions {
  /** 覆盖自动计算的 data_offset（用于构造越界/非法偏移） */
  dataOffset?: number;
}

function buildFragment(
  samples: SamplePlan[],
  cipher: Uint8Array<ArrayBuffer>,
  options: FragmentOptions = {}
): Uint8Array<ArrayBuffer> {
  const { dataOffset: override, ...trafOptions } = options;

  // 先占位测量 moof 长度：dataOffset 字段恒为 4 字节，长度不受取值影响
  const placeholder = buildTraf(samples, 0, trafOptions);
  const moofSize = makeBox("moof", placeholder).length;
  const dataOffset = override ?? moofSize + 8; // mdat 头部 8 字节

  const moof = makeBox("moof", buildTraf(samples, dataOffset, trafOptions));

  return concatBytes([moof, makeBox("mdat", cipher)]);
}

interface MultiTrafSpec {
  samples: SamplePlan[];
  options?: TrafOptions;
}

/**
 * 在同一个 moof 内放置多个 traf（模拟 GPAC/MP4Box 的 s9 布局），
 * 每个 traf 的 trun.data_offset 相对 moof 起始，依次指向 mdat 内的连续数据。
 */
function buildMultiTrafFragment(
  trafList: MultiTrafSpec[],
  cipher: Uint8Array<ArrayBuffer>
): Uint8Array<ArrayBuffer> {
  // 先占位测量 moof 长度：data_offset 字段恒为 4 字节，长度不受取值影响
  const placeholder = trafList.map((spec) =>
    buildTraf(spec.samples, 0, spec.options ?? {})
  );
  const moofSize = makeBox("moof", concatBytes(placeholder)).length;
  const dataStart = moofSize + 8; // mdat 头部 8 字节

  let cursor = 0;

  const trafs = trafList.map((spec) => {
    const dataOffset = dataStart + cursor;

    cursor += spec.samples.reduce((sum, item) => sum + item.size, 0);

    return buildTraf(spec.samples, dataOffset, spec.options ?? {});
  });

  const moof = makeBox("moof", concatBytes(trafs));

  return concatBytes([moof, makeBox("mdat", cipher)]);
}

/** 用与解密一致的规则（IV 补足 16 字节、整段连续）加密一段明文 */
async function encrypt(
  plain: Uint8Array<ArrayBuffer>,
  iv: Uint8Array<ArrayBuffer>
): Promise<Uint8Array<ArrayBuffer>> {
  const key = await crypto.subtle.importKey(
    "raw",
    KEY,
    { name: "AES-CTR" },
    false,
    ["encrypt"]
  );

  const counter = new Uint8Array(16);
  counter.set(iv);

  const out = await crypto.subtle.encrypt(
    { name: "AES-CTR", counter, length: 128 },
    key,
    plain
  );

  return new Uint8Array(out);
}

function mdatPayload(fragment: Uint8Array): Uint8Array {
  const mdat = parseBoxes(fragment).find(
    (box) => box.type === "mdat"
  );

  if (!mdat) throw new Error("缺少 mdat");

  return fragment.subarray(
    mdat.start + mdat.headerSize,
    mdat.start + mdat.size
  );
}

/** 取出 stsd 中的第一个样本入口类型 */
function sampleEntryType(init: Uint8Array): string {
  const child = (parent: ReturnType<typeof parseBoxes>[number], type: string) => {
    const found = childBoxes(init, parent).find(
      (item) => item.type === type
    );
    if (!found) throw new Error(`缺少 ${type}`);
    return found;
  };

  const moov = parseBoxes(init).find((box) => box.type === "moov");
  if (!moov) throw new Error("缺少 moov");

  const trak = child(moov, "trak");
  const mdia = child(trak, "mdia");
  const minf = child(mdia, "minf");
  const stbl = child(minf, "stbl");
  const stsd = child(stbl, "stsd");

  const entries = parseBoxes(
    init,
    stsd.start + stsd.headerSize + 8,
    stsd.start + stsd.size
  );

  return entries[0].type;
}

describe("CENC 初始化段解析", () => {
  it("读取每轨 IV 长度并识别 CENC", () => {
    const tracks = readTrackEncryption(encryptedInit());

    expect(hasCencInit(encryptedInit())).toBe(true);
    expect(tracks.get(TRACK_ID)?.ivSize).toBe(IV_SIZE);
  });

  it("还原加密样本入口为明文格式并去掉 sinf", () => {
    const plain = stripCencFromInit(encryptedInit());

    expect(sampleEntryType(plain)).toBe("avc1");

    const text = new TextDecoder("latin1").decode(plain);
    expect(text).not.toContain("sinf");
    expect(text).not.toContain("encv");
    expect(readTrackEncryption(plain).size).toBe(0);
  });

  it("未加密的初始化段原样返回", () => {
    const plain = concatBytes([
      makeBox("ftyp", ascii("isom")),
      makeBox("moov", makeBox("trak", makeBox("tkhd", new Uint8Array(20)))),
    ]);

    expect(stripCencFromInit(plain)).toBe(plain);
    expect(hasCencInit(plain)).toBe(false);
  });
});

describe("CENC 分片逐样本解密", () => {
  it("无子样本时整样本解密", async () => {
    const first = ascii("hello-world-0123456789");
    const second = ascii("second-sample-bytes");
    const iv0 = hex("0000000000000001");
    const iv1 = hex("0000000000000002");

    const cipher = concatBytes([
      await encrypt(first, iv0),
      await encrypt(second, iv1),
    ]);

    const fragment = buildFragment(
      [
        { iv: iv0, size: first.length },
        { iv: iv1, size: second.length },
      ],
      cipher
    );

    const tracks = readTrackEncryption(encryptedInit());
    const plain = await decryptCencFragment(fragment, KEY, tracks);

    expect(Array.from(mdatPayload(plain))).toEqual([
      ...first,
      ...second,
    ]);
  });

  it("有子样本时只解密 protected 段且密钥流连续", async () => {
    const clearA = ascii("AAAA");
    const protB = ascii("BBBBBBBB");
    const clearC = ascii("CC");
    const protD = ascii("DDDDDD");
    const plainSample = concatBytes([clearA, protB, clearC, protD]);

    const iv = hex("0011223344556677");

    // 加密侧与解密侧一致：把 protected 段拼接后整体加密
    const encProtected = await encrypt(
      concatBytes([protB, protD]),
      iv
    );

    const cipher = concatBytes([
      clearA,
      encProtected.subarray(0, protB.length),
      clearC,
      encProtected.subarray(protB.length),
    ]);

    const fragment = buildFragment(
      [
        {
          iv,
          size: plainSample.length,
          subsamples: [
            { clear: clearA.length, protected: protB.length },
            { clear: clearC.length, protected: protD.length },
          ],
        },
      ],
      cipher
    );

    const tracks = readTrackEncryption(encryptedInit());
    const plain = await decryptCencFragment(fragment, KEY, tracks);

    expect(Array.from(mdatPayload(plain))).toEqual([
      ...plainSample,
    ]);
  });

  it("缺少该轨加密参数时抛出异常", async () => {
    const iv = hex("0000000000000009");
    const sample = ascii("payload-data");
    const cipher = await encrypt(sample, iv);

    const fragment = buildFragment(
      [{ iv, size: sample.length }],
      cipher
    );

    await expect(
      decryptCencFragment(fragment, KEY, new Map())
    ).rejects.toThrow(/未找到 track/);
  });
});

describe("CENC 边界与不支持布局", () => {
  const tracks = readTrackEncryption(encryptedInit());

  it("负 data_offset 时明确报错（不静默）", async () => {
    const sample = ascii("payload-data");
    const iv = hex("0000000000000001");
    const cipher = await encrypt(sample, iv);

    const fragment = buildFragment(
      [{ iv, size: sample.length }],
      cipher,
      { dataOffset: -4 }
    );

    await expect(
      decryptCencFragment(fragment, KEY, tracks)
    ).rejects.toThrow(/越出 mdat 范围/);
  });

  it("样本字节数超过 mdat 时明确报错", async () => {
    const iv = hex("0000000000000002");
    const cipher = await encrypt(ascii("1234"), iv);

    const fragment = buildFragment(
      [{ iv, size: 16 }], // 声明 16 字节，超出 4 字节的 mdat
      cipher
    );

    await expect(
      decryptCencFragment(fragment, KEY, tracks)
    ).rejects.toThrow(/越出 mdat 范围/);
  });

  it("带 base_data_offset 的分片明确报错", async () => {
    const sample = ascii("payload-data");
    const iv = hex("0000000000000003");
    const cipher = await encrypt(sample, iv);

    const fragment = buildFragment(
      [{ iv, size: sample.length }],
      cipher,
      // 0x000001 = base-data-offset-present，值紧随 track_ID 之后
      { tfhdFlags: 0x000001, tfhdExtra: u64(0) }
    );

    await expect(
      decryptCencFragment(fragment, KEY, tracks)
    ).rejects.toThrow(/base_data_offset/);
  });

  it("per_sample_iv_size=0（constant IV）明确报错", async () => {
    const sample = ascii("payload-data");
    const iv = hex("0000000000000004");
    const cipher = await encrypt(sample, iv);

    const fragment = buildFragment(
      [{ iv, size: sample.length }],
      cipher
    );

    await expect(
      decryptCencFragment(
        fragment,
        KEY,
        readTrackEncryption(encryptedInit(0))
      )
    ).rejects.toThrow(/constant IV/);
  });

  it("分片缺少 senc 时明确报错", async () => {
    const sample = ascii("payload-data");
    const iv = hex("0000000000000005");
    const cipher = await encrypt(sample, iv);

    const fragment = buildFragment(
      [{ iv, size: sample.length }],
      cipher,
      { withSenc: false }
    );

    await expect(
      decryptCencFragment(fragment, KEY, tracks)
    ).rejects.toThrow(/缺少 senc/);
  });

  it("senc 样本数少于 trun 时明确报错", async () => {
    const a = ascii("first-sample-0000");
    const b = ascii("second-sample-000");
    const iv = hex("0000000000000006");
    const cipher = concatBytes([
      await encrypt(a, iv),
      await encrypt(b, iv),
    ]);

    const fragment = buildFragment(
      [
        { iv, size: a.length },
        { iv, size: b.length },
      ],
      cipher,
      { sencCount: 1 }
    );

    await expect(
      decryptCencFragment(fragment, KEY, tracks)
    ).rejects.toThrow(/senc 样本数与 trun 不一致/);
  });

  it("非首个 sample description 明确报错", async () => {
    const sample = ascii("payload-data");
    const iv = hex("0000000000000007");
    const cipher = await encrypt(sample, iv);

    const fragment = buildFragment(
      [{ iv, size: sample.length }],
      cipher,
      // 0x000002 = sample-description-index-present，值紧随 track_ID 之后
      { tfhdFlags: 0x000002, tfhdExtra: u32(2) }
    );

    await expect(
      decryptCencFragment(fragment, KEY, tracks)
    ).rejects.toThrow(/非首个 sample description/);
  });
});

describe("CENC 定位基准与 senc 边界（V0.2.6.1-A）", () => {
  const tracks = readTrackEncryption(encryptedInit());

  it("首个 traf 未声明 default-base-is-moof 时按 moof 起始定位（回归）", async () => {
    const sample = ascii("first-traf-no-flag");
    const iv = hex("0000000000000021");
    const cipher = await encrypt(sample, iv);

    const fragment = buildFragment(
      [{ iv, size: sample.length }],
      cipher
    );

    const plain = await decryptCencFragment(fragment, KEY, tracks);

    expect(Array.from(mdatPayload(plain))).toEqual([...sample]);
  });

  it("双 traf 均声明 default-base-is-moof 时各自定位并解密", async () => {
    const a = ascii("traf-1-sample-aaaa");
    const b = ascii("traf-2-sample-bbbb");
    const ivA = hex("0000000000000011");
    const ivB = hex("0000000000000022");

    const cipher = concatBytes([
      await encrypt(a, ivA),
      await encrypt(b, ivB),
    ]);

    const fragment = buildMultiTrafFragment(
      [
        {
          samples: [{ iv: ivA, size: a.length }],
          options: { tfhdFlags: 0x020000 },
        },
        {
          samples: [{ iv: ivB, size: b.length }],
          options: { tfhdFlags: 0x020000 },
        },
      ],
      cipher
    );

    const plain = await decryptCencFragment(fragment, KEY, tracks);

    expect(Array.from(mdatPayload(plain))).toEqual([...a, ...b]);
  });

  it("非首个 traf 未声明 default-base-is-moof 时明确报错", async () => {
    const a = ascii("traf-1-sample-aaaa");
    const b = ascii("traf-2-sample-bbbb");
    const ivA = hex("0000000000000011");
    const ivB = hex("0000000000000022");

    const cipher = concatBytes([
      await encrypt(a, ivA),
      await encrypt(b, ivB),
    ]);

    const fragment = buildMultiTrafFragment(
      [
        {
          samples: [{ iv: ivA, size: a.length }],
          options: { tfhdFlags: 0x020000 },
        },
        { samples: [{ iv: ivB, size: b.length }] },
      ],
      cipher
    );

    await expect(
      decryptCencFragment(fragment, KEY, tracks)
    ).rejects.toThrow(/default-base-is-moof/);
  });

  it("子样本长度之和小于样本大小时明确报错", async () => {
    const iv = hex("0000000000000031");
    const size = 20;
    const cipher = await encrypt(new Uint8Array(size), iv);

    const fragment = buildFragment(
      [{ iv, size, subsamples: [{ clear: 8, protected: 8 }] }],
      cipher
    );

    await expect(
      decryptCencFragment(fragment, KEY, tracks)
    ).rejects.toThrow(/子样本长度与样本大小不一致/);
  });

  it("子样本长度之和大于样本大小时明确报错", async () => {
    const iv = hex("0000000000000032");
    const size = 12;
    const cipher = await encrypt(new Uint8Array(size), iv);

    const fragment = buildFragment(
      [{ iv, size, subsamples: [{ clear: 8, protected: 8 }] }],
      cipher
    );

    await expect(
      decryptCencFragment(fragment, KEY, tracks)
    ).rejects.toThrow(/子样本长度与样本大小不一致/);
  });

  it("senc 声明样本数大于实际条目（截断）时明确报错", async () => {
    const iv0 = hex("0000000000000041");
    const sample = ascii("payload-data");
    const cipher = await encrypt(sample, iv0);

    // flags=0（无子样本），声明 2 个样本，但只提供 1 个 IV
    const sencRaw = concatBytes([u32(0), u32(2), iv0]);

    const fragment = buildFragment(
      [{ iv: iv0, size: sample.length }],
      cipher,
      { sencRaw }
    );

    await expect(
      decryptCencFragment(fragment, KEY, tracks)
    ).rejects.toThrow(/senc box 越界或被截断/);
  });

  it("senc 子样本条目越出 box 末尾时明确报错", async () => {
    const iv0 = hex("0000000000000042");
    const sample = ascii("payload-data");
    const cipher = await encrypt(sample, iv0);

    // flags=2（有子样本），声明子样本数 5，但只提供 1 个条目
    const sencRaw = concatBytes([
      u32(0x000002),
      u32(1),
      iv0,
      u16(5),
      concatBytes([u16(4), u32(8)]),
    ]);

    const fragment = buildFragment(
      [{ iv: iv0, size: sample.length }],
      cipher,
      { sencRaw }
    );

    await expect(
      decryptCencFragment(fragment, KEY, tracks)
    ).rejects.toThrow(/senc box 越界或被截断/);
  });

  it("senc 解析后仍有未消耗字节时明确报错", async () => {
    const iv0 = hex("0000000000000043");
    const sample = ascii("payload-data");
    const cipher = await encrypt(sample, iv0);

    // 正常 1 个样本 + 4 字节尾随
    const sencRaw = concatBytes([u32(0), u32(1), iv0, u32(0)]);

    const fragment = buildFragment(
      [{ iv: iv0, size: sample.length }],
      cipher,
      { sencRaw }
    );

    await expect(
      decryptCencFragment(fragment, KEY, tracks)
    ).rejects.toThrow(/senc box 解析长度不符/);
  });
});
