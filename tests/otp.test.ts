import { describe, expect, it } from "vitest";
import { generateOtpCode, normalizeOtpFields, parseOtpAuthUri, totpMovingFactor } from "../src/shared/otp";

const secret = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";

describe("OTP algorithms", () => {
  it("matches RFC 4226 HOTP vectors", async () => {
    const config = normalizeOtpFields({ mode: "hotp", secret, algorithm: "SHA1", digits: "6", counter: "0" });
    const expected = ["755224", "287082", "359152", "969429", "338314", "254676", "287922", "162583", "399871", "520489"];
    for (const [counter, code] of expected.entries()) {
      expect(await generateOtpCode(config, counter)).toBe(code);
    }
  });

  it("matches RFC 6238 TOTP vectors", async () => {
    const config = normalizeOtpFields({ mode: "totp", secret, algorithm: "SHA1", digits: "8", period: "30" });
    const vectors: [number, string][] = [
      [59, "94287082"], [1111111109, "07081804"], [1111111111, "14050471"],
      [1234567890, "89005924"], [2000000000, "69279037"], [20000000000, "65353130"],
    ];
    for (const [timestamp, code] of vectors) {
      expect(await generateOtpCode(config, totpMovingFactor(config, timestamp * 1000))).toBe(code);
    }
  });

  it("supports the RFC 6238 SHA-256 and SHA-512 vectors", async () => {
    const sha256 = normalizeOtpFields({
      mode: "totp", secret: "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZA",
      algorithm: "SHA256", digits: "8", period: "30",
    });
    const sha512 = normalizeOtpFields({
      mode: "totp", secret: "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNA",
      algorithm: "SHA512", digits: "8", period: "30",
    });
    expect(await generateOtpCode(sha256, totpMovingFactor(sha256, 59_000))).toBe("46119246");
    expect(await generateOtpCode(sha512, totpMovingFactor(sha512, 59_000))).toBe("90693936");
  });

  it("parses TOTP and HOTP otpauth URIs", () => {
    expect(parseOtpAuthUri("otpauth://totp/Example%3Aalice?secret=gezd%20gnbv%20gy3t%20qojq%20gezd%20gnbv%20gy3t%20qojq&issuer=Example")).toMatchObject({
      mode: "totp", issuer: "Example", account: "alice", secret, algorithm: "SHA1", digits: "6", period: "30",
    });
    expect(parseOtpAuthUri(`otpauth://hotp/Example%3Abob?secret=${secret}&issuer=Example&counter=7&digits=8`)).toMatchObject({
      mode: "hotp", account: "bob", counter: "7", digits: "8",
    });
  });

  it("rejects invalid OTP configuration", () => {
    expect(() => normalizeOtpFields({ mode: "hotp", secret, counter: "-1" })).toThrow("OTP_COUNTER_INVALID");
    expect(() => parseOtpAuthUri(`otpauth://hotp/site/user?secret=${secret}`)).toThrow("OTP_COUNTER_INVALID");
  });

  it("normalizes optional recovery codes without imposing a minimum length", () => {
    expect(normalizeOtpFields({ mode: "totp", secret, recoveryCodes: " 1 \n\n A-2 " }).recoveryCodes).toBe("1\nA-2");
  });

  it("rejects recovery code count, line length and total size over the limits", () => {
    expect(() => normalizeOtpFields({ mode: "totp", secret, recoveryCodes: Array.from({ length: 101 }, () => "1").join("\n") }))
      .toThrow("OTP_RECOVERY_CODE_COUNT_INVALID");
    expect(() => normalizeOtpFields({ mode: "totp", secret, recoveryCodes: "a".repeat(129) }))
      .toThrow("OTP_RECOVERY_CODE_TOO_LONG");
    expect(() => normalizeOtpFields({ mode: "totp", secret, recoveryCodes: Array.from({ length: 100 }, () => "1".repeat(82)).join("\n") }))
      .toThrow("OTP_RECOVERY_CODES_TOO_LARGE");
  });
});
