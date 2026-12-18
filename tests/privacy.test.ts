import { describe, expect, it } from "vitest";
import { bytesToBase64Url } from "../src/shared/base64-url";
import {
  PRIVACY_MIN_ITERATIONS,
  createPrivacySalt,
  decryptPrivacySecret,
  derivePrivacyKey,
  encryptPrivacySecret,
  isValidPrivacyEnvelope,
  isValidPrivacyKey,
} from "../src/shared/privacy";
import { decryptPrivacyEnvelope, encryptPrivacyEnvelope } from "../src/worker/crypto";
import type { VaultSecretData } from "../src/shared/types";

const salt = bytesToBase64Url(new Uint8Array(16).fill(3));
const iterations = PRIVACY_MIN_ITERATIONS;
const data: VaultSecretData = {
  fields: { cardNumber: "6222000000000000", withdrawalPassword: "123456" },
  notes: "private note",
};
const master = "a".repeat(64);

async function keyFor(password: string): Promise<string> {
  return derivePrivacyKey(password, salt, iterations);
}

describe("per-record privacy encryption", () => {
  it("derives a stable key and decrypts the encrypted secret data", async () => {
    const key = await keyFor("privacy password");
    expect(await keyFor("privacy password")).toBe(key);
    expect(isValidPrivacyKey(key)).toBe(true);
    const envelope = await encryptPrivacySecret(key, salt, iterations, "generic", data);
    expect(isValidPrivacyEnvelope(envelope)).toBe(true);
    expect(envelope.ciphertext).not.toContain("6222000000000000");
    expect(await decryptPrivacySecret(key, "generic", envelope)).toEqual(data);
  });

  it("uses a different key for another salt of the same password", async () => {
    const otherSalt = createPrivacySalt();
    const first = await derivePrivacyKey("same password", salt, iterations);
    const second = await derivePrivacyKey("same password", otherSalt, iterations);
    expect(first).not.toBe(second);
  });

  it("rejects a wrong password and a mismatched item type", async () => {
    const key = await keyFor("right password");
    const wrong = await keyFor("wrong password");
    const envelope = await encryptPrivacySecret(key, salt, iterations, "generic", data);
    await expect(decryptPrivacySecret(wrong, "generic", envelope)).rejects.toThrow("PRIVACY_PASSWORD_INVALID");
    await expect(decryptPrivacySecret(key, "login", envelope)).rejects.toThrow("PRIVACY_PASSWORD_INVALID");
  });

  it("wraps the privacy envelope with the master key without needing the privacy key", async () => {
    const key = await keyFor("privacy password");
    const envelope = await encryptPrivacySecret(key, salt, iterations, "generic", data);
    const wrapped = await encryptPrivacyEnvelope(master, "item-1", "generic", envelope);
    const result = await decryptPrivacyEnvelope(["b".repeat(64), master], "item-1", "generic", wrapped.ciphertext, wrapped.iv, wrapped.version);
    expect(result.envelope).toEqual(envelope);
    expect(result.secretIndex).toBe(1);
    await expect(
      decryptPrivacyEnvelope([master], "item-2", "generic", wrapped.ciphertext, wrapped.iv, wrapped.version),
    ).rejects.toThrow("VAULT_DECRYPT_FAILED");
  });

  it("rejects malformed privacy keys and envelopes", () => {
    expect(isValidPrivacyKey("")).toBe(false);
    expect(isValidPrivacyKey(bytesToBase64Url(new Uint8Array(16)))).toBe(false);
    expect(isValidPrivacyEnvelope({ version: 1, salt, iterations, iv: "bad", ciphertext: "bad" })).toBe(false);
  });
});
