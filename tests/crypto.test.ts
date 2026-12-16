import { describe, expect, it } from "vitest";
import { bytesToBase64Url } from "../src/shared/base64-url";
import type { VaultSecretData } from "../src/shared/types";
import {
  constantTimeEqual,
  createSignedToken,
  decryptSecretData,
  encryptSecretData,
  verifySignedToken,
} from "../src/worker/crypto";

const secret = "a".repeat(64);
const encoder = new TextEncoder();

async function encryptWithAad(aadValue: string, data: VaultSecretData) {
  const material = await crypto.subtle.importKey("raw", encoder.encode(secret), "HKDF", false, ["deriveKey"]);
  const key = await crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: encoder.encode("cfkey:vault:v1"), info: encoder.encode("vault-item-encryption") },
    material,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt"],
  );
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encrypted = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv: iv as BufferSource, additionalData: encoder.encode(aadValue) as BufferSource },
    key,
    encoder.encode(JSON.stringify(data)),
  );
  return { ciphertext: bytesToBase64Url(new Uint8Array(encrypted)), iv: bytesToBase64Url(iv) };
}

describe("vault crypto", () => {
  it("round trips encrypted data and binds it to the item identity", async () => {
    const data = { fields: { token: "secret-value" }, notes: "private note" };
    const encrypted = await encryptSecretData(secret, "item-1", "api-key", data);
    const decrypted = await decryptSecretData([secret], "item-1", "api-key", encrypted.ciphertext, encrypted.iv);
    expect(decrypted.data).toEqual(data);
    expect(decrypted.needsRewrap).toBe(false);
    await expect(decryptSecretData([secret], "item-2", "api-key", encrypted.ciphertext, encrypted.iv)).rejects.toThrow("VAULT_DECRYPT_FAILED");
  });

  it("keeps reading ciphertext from the original item AAD format", async () => {
    const data = { fields: { token: "from-production-v1" }, notes: "original AAD" };
    const encrypted = await encryptWithAad("cfkey:item:1:item-1:api-key", data);
    const decrypted = await decryptSecretData([secret], "item-1", "api-key", encrypted.ciphertext, encrypted.iv);
    expect(decrypted.data).toEqual(data);
    expect(decrypted.needsRewrap).toBe(false);
  });

  it("reads and marks ciphertext written with the intermediate v-prefixed AAD", async () => {
    const data = { fields: { token: "from-the-regression-window" }, notes: "intermediate AAD" };
    const encrypted = await encryptWithAad("cfkey:item:v1:item-1:api-key", data);
    const decrypted = await decryptSecretData([secret], "item-1", "api-key", encrypted.ciphertext, encrypted.iv);
    expect(decrypted.data).toEqual(data);
    expect(decrypted.needsRewrap).toBe(true);
  });

  it("can read with the previous secret during rotation", async () => {
    const encrypted = await encryptSecretData(secret, "item-1", "generic", { fields: { secret: "value" }, notes: "" });
    const result = await decryptSecretData(["b".repeat(64), secret], "item-1", "generic", encrypted.ciphertext, encrypted.iv);
    expect(result.secretIndex).toBe(1);
  });

  it("signs stateless session tokens", async () => {
    const token = await createSignedToken(secret, 60);
    expect(await verifySignedToken(secret, token)).toBe(true);
    expect(await verifySignedToken("wrong", token)).toBe(false);
  });

  it("compares deployment passwords without early length acceptance", () => {
    expect(constantTimeEqual("same", "same")).toBe(true);
    expect(constantTimeEqual("same", "different")).toBe(false);
    expect(constantTimeEqual("short", "shorter")).toBe(false);
  });
});
