import { createCipheriv } from "node:crypto";

import { describe, expect, it } from "vitest";

import {
  decryptAes128,
  fetchAes128Key,
  normalizeIv,
  type HlsKeyBytes,
} from "./hlsDecrypt";

const KEY_HEX = "000102030405060708090a0b0c0d0e0f";
const KEY: HlsKeyBytes = new Uint8Array(
  Buffer.from(KEY_HEX, "hex")
);

const IV_HEX = "0f1e2d3c4b5a69788796a5b4c3d2e1f0";

/** 用 Node 加密，模拟服务端下发的 AES-128-CBC（PKCS7）密文 */
function encrypt(plain: string, ivHex: string): ArrayBuffer {
  const cipher = createCipheriv(
    "aes-128-cbc",
    Buffer.from(KEY),
    Buffer.from(ivHex, "hex")
  );

  const encrypted = Buffer.concat([
    cipher.update(Buffer.from(plain, "utf8")),
    cipher.final(),
  ]);

  return new Uint8Array(encrypted).buffer;
}

/** 构造仅含 ASCII 字节的响应体，避免 UTF-8 编码改变字节值 */
function bytesResponse(bytes: Uint8Array, status = 200): Response {
  return new Response(
    new Blob([String.fromCharCode(...bytes)]),
    { status }
  );
}

describe("HLS AES-128 解密", () => {
  describe("IV 归一化", () => {
    it("显式 IV 去掉 0x 前缀并转为小写", () => {
      expect(normalizeIv("0X0F1E2D3C4B5A69788796A5B4C3D2E1F0", 0)).toBe(
        IV_HEX
      );
    });

    it("不足 16 字节的显式 IV 左补齐", () => {
      expect(normalizeIv("0xff", 0)).toBe(
        "000000000000000000000000000000ff"
      );
    });

    it("缺省 IV 时用分片序号作为 128 位大端整数", () => {
      expect(normalizeIv(undefined, 5)).toBe(
        "00000000000000000000000000000005"
      );
      expect(normalizeIv("", 258)).toBe(
        "00000000000000000000000000000102"
      );
    });

    it("非法 IV 抛出异常", () => {
      expect(() => normalizeIv("0xzz", 0)).toThrow(/IV 无效/);
      expect(() =>
        normalizeIv(
          "0f1e2d3c4b5a69788796a5b4c3d2e1f00f",
          0
        )
      ).toThrow(/IV 无效/);
    });
  });

  describe("密钥拉取", () => {
    it("返回 16 字节原始密钥", async () => {
      const fetchImpl = (async () =>
        bytesResponse(KEY)) as unknown as typeof fetch;

      const key = await fetchAes128Key(
        "https://cdn.example.com/key.bin",
        fetchImpl
      );

      expect([...key]).toEqual([...KEY]);
    });

    it("密钥长度不是 16 字节时抛出异常", async () => {
      const fetchImpl = (async () =>
        bytesResponse(KEY.slice(0, 8))) as unknown as typeof fetch;

      await expect(
        fetchAes128Key("https://cdn.example.com/key.bin", fetchImpl)
      ).rejects.toThrow(/密钥长度/);
    });

    it("HTTP 非 2xx 时抛出异常", async () => {
      const fetchImpl = (async () =>
        new Response("nope", {
          status: 404,
        })) as unknown as typeof fetch;

      await expect(
        fetchAes128Key("https://cdn.example.com/key.bin", fetchImpl)
      ).rejects.toThrow(/404/);
    });
  });

  describe("分片解密", () => {
    it("用显式 IV 解出原始明文", async () => {
      const plain = "#EXTM3U 分片内容，长度不是 16 的整数倍";
      const data = encrypt(plain, IV_HEX);

      const decrypted = await decryptAes128(data, KEY, IV_HEX);

      expect(new TextDecoder().decode(decrypted)).toBe(plain);
    });

    it("缺省 IV 时按分片序号推导并使用", async () => {
      const plain = "second segment";
      const iv = normalizeIv(undefined, 7);
      const data = encrypt(plain, iv);

      const decrypted = await decryptAes128(data, KEY, iv);

      expect(new TextDecoder().decode(decrypted)).toBe(plain);
    });

    it("密钥不符时解密失败", async () => {
      const data = encrypt("secret", IV_HEX);
      const wrong = new Uint8Array(16) as HlsKeyBytes;

      await expect(
        decryptAes128(data, wrong, IV_HEX)
      ).rejects.toThrow();
    });
  });
});
