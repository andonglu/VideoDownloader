/**
 * HLS AES-128 分片解密。
 *
 * HLS 的 AES-128 采用 AES-128-CBC + PKCS7 填充，逐分片独立加密：
 * 密钥是 EXT-X-KEY 的 URI 指向的 16 字节原始密钥；IV 由 EXT-X-KEY 的
 * IV 属性给出，缺省时按 RFC 8216 4.3.2.4 回退为该分片的媒体序号
 * （128 位大端整数）。
 *
 * 只处理整段 AES-128；SAMPLE-AES 需要按容器还原加密样本，不在此实现。
 * 不负责：分片下载、合并与落盘。
 */

const AES128_KEY_BYTES = 16;
const IV_HEX_LENGTH = 32;

/** 16 字节密钥 / IV 缓冲；显式绑定 ArrayBuffer，便于直接交给 WebCrypto */
export type HlsKeyBytes = Uint8Array<ArrayBuffer>;

/**
 * 归一化 IV：显式 IV 去掉 0x 前缀并补齐 16 字节；缺省时用分片序号
 * （128 位大端整数）作为 IV。
 */
export function normalizeIv(
  iv: string | undefined,
  sequence: number
): string {
  const raw = (iv ?? "").trim().replace(/^0[xX]/, "");

  if (!raw) {
    return sequence.toString(16).padStart(IV_HEX_LENGTH, "0");
  }

  if (!/^[0-9a-fA-F]{1,32}$/.test(raw)) {
    throw new Error(`EXT-X-KEY 的 IV 无效：${iv}`);
  }

  return raw.toLowerCase().padStart(IV_HEX_LENGTH, "0");
}

function hexToBytes(hex: string): HlsKeyBytes {
  const bytes = new Uint8Array(hex.length / 2);

  for (let i = 0; i < bytes.length; i += 1) {
    bytes[i] = Number.parseInt(
      hex.slice(i * 2, i * 2 + 2),
      16
    );
  }

  return bytes;
}

/** 拉取 AES-128 密钥（16 字节原始密钥） */
export async function fetchAes128Key(
  uri: string,
  fetchImpl: typeof fetch = fetch
): Promise<HlsKeyBytes> {
  const response = await fetchImpl(uri, {
    method: "GET",
    credentials: "include",
    redirect: "follow",
    cache: "no-store",
  });

  if (!response.ok) {
    if (response.body) {
      void response.body.cancel().catch(() => {});
    }

    throw new Error(`密钥请求失败：HTTP ${response.status}`);
  }

  const buffer = await response.arrayBuffer();

  if (buffer.byteLength !== AES128_KEY_BYTES) {
    throw new Error(
      `AES-128 密钥长度应为 ${AES128_KEY_BYTES} 字节，实际 ${buffer.byteLength}`
    );
  }

  return new Uint8Array(buffer);
}

/** 用 AES-128-CBC（PKCS7）解密一个分片 */
export async function decryptAes128(
  data: ArrayBuffer,
  key: HlsKeyBytes,
  iv: string
): Promise<ArrayBuffer> {
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    key,
    { name: "AES-CBC" },
    false,
    ["decrypt"]
  );

  return crypto.subtle.decrypt(
    { name: "AES-CBC", iv: hexToBytes(normalizeIv(iv, 0)) },
    cryptoKey,
    data
  );
}
