import { describe, expect, it } from "vitest";
import app from "../src/worker/index";
import { createSignedToken, decryptSecretData, encryptSecretData } from "../src/worker/crypto";
import type { Env, VaultCipherRow } from "../src/worker/types";

const env = {
  ADMIN_PASSWORD: "admin",
  SESSION_SECRET: "session",
  VAULT_MASTER_SECRET: "master",
} as Env;
const url = (path: string) => `https://cfkey.test${path}`;
const secret = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";

async function rowFor(fields: Record<string, string>): Promise<VaultCipherRow & { updated_at: number }> {
  const encrypted = await encryptSecretData(env.VAULT_MASTER_SECRET, "otp-1", "two-factor", { fields, notes: "" });
  return {
    id: "otp-1", type: "two-factor", privacy_salt: null, privacy_iterations: null,
    ciphertext: encrypted.ciphertext, encryption_iv: encrypted.iv, encryption_version: encrypted.version, updated_at: 1,
  };
}

function database(row: VaultCipherRow & { updated_at: number }, changes = 1) {
  let updateValues: unknown[] = [];
  const db = {
    prepare(sql: string) {
      const statement = {
        bind: (...values: unknown[]) => { updateValues = values; return statement; },
        first: async () => sql.startsWith("SELECT") ? row : null,
        run: async () => ({ success: true, meta: { changes } }),
      };
      return statement;
    },
  } as unknown as D1Database;
  return { db, updateValues: () => updateValues };
}

describe("HOTP endpoint", () => {
  it("generates and persists the next counter only on explicit request", async () => {
    const row = await rowFor({ mode: "hotp", secret, algorithm: "SHA1", digits: "6", counter: "0" });
    const { db, updateValues } = database(row);
    const token = await createSignedToken(env.SESSION_SECRET, 60);
    const response = await app.request(url("/api/items/otp-1/otp/next"), {
      method: "POST",
      headers: { cookie: `cfkey_session=${token}` },
    }, { ...env, DB: db });

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ code: "755224", counter: "1" });
    const values = updateValues();
    const decrypted = await decryptSecretData([env.VAULT_MASTER_SECRET], "otp-1", "two-factor", values[0] as string, values[1] as string, values[2] as number);
    expect(decrypted.data.fields.counter).toBe("1");
  });

  it("does not generate a code for TOTP through the HOTP endpoint", async () => {
    const row = await rowFor({ mode: "totp", secret, algorithm: "SHA1", digits: "6", period: "30" });
    const { db } = database(row);
    const token = await createSignedToken(env.SESSION_SECRET, 60);
    const response = await app.request(url("/api/items/otp-1/otp/next"), {
      method: "POST",
      headers: { cookie: `cfkey_session=${token}` },
    }, { ...env, DB: db });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ code: "OTP_HOTP_REQUIRED" });
  });
});
