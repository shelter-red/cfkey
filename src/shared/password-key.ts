import { bytesToBase64Url } from "./base64-url";

const encoder = new TextEncoder();

export async function derivePasswordKey(
  password: string,
  salt: Uint8Array,
  iterations: number,
  keyBytes = 32,
): Promise<CryptoKey> {
  const material = await crypto.subtle.importKey("raw", encoder.encode(password), "PBKDF2", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "PBKDF2", salt: salt as BufferSource, iterations, hash: "SHA-256" },
    material,
    { name: "AES-GCM", length: keyBytes * 8 },
    true,
    ["encrypt", "decrypt"],
  );
}

export async function exportRawKey(key: CryptoKey): Promise<string> {
  const raw = (await crypto.subtle.exportKey("raw", key)) as ArrayBuffer;
  return bytesToBase64Url(new Uint8Array(raw));
}
