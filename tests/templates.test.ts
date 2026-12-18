import { describe, expect, it } from "vitest";
import { TEMPLATE_BY_ID } from "../src/shared/templates";

describe("secret templates", () => {
  it("provides a TOTP and HOTP two-factor template", () => {
    const template = TEMPLATE_BY_ID.get("two-factor");
    expect(template?.name).toBe("两步验证");
    expect(template?.fields.map((field) => field.id)).toEqual([
      "mode", "issuer", "account", "secret", "algorithm", "digits", "period", "counter", "recoveryCodes",
    ]);
    expect(template?.fields.find((field) => field.id === "counter")?.visibleWhen).toEqual({ fieldId: "mode", value: "hotp" });
  });

  it("provides a WeChat Official Account credential template", () => {
    const template = TEMPLATE_BY_ID.get("wechat-official-account");
    expect(template?.name).toBe("微信公众号");
    expect(template?.fields).toEqual([
      expect.objectContaining({
        id: "appId", label: "APPID", kind: "text", required: true, sensitive: true, copyable: true,
      }),
      expect.objectContaining({
        id: "secret", label: "SECRET", kind: "password", required: true, sensitive: true, copyable: true,
      }),
    ]);
  });

  it("provides an object storage credential template", () => {
    const template = TEMPLATE_BY_ID.get("object-storage");
    expect(template?.name).toBe("对象存储");
    expect(template?.fields.map((field) => field.id)).toEqual([
      "endpoint",
      "bucket",
      "region",
      "accessKeyId",
      "secretAccessKey",
      "sessionToken",
      "pathStyle",
    ]);
  });

  it("provides field-differentiated server, mail and registry templates", () => {
    expect(TEMPLATE_BY_ID.get("ftp")?.fields.map((field) => field.id)).toEqual([
      "protocol",
      "host",
      "port",
      "username",
      "password",
      "remotePath",
      "mode",
    ]);
    expect(TEMPLATE_BY_ID.get("ftp")?.fields.find((field) => field.id === "protocol")?.hidden).toBe(true);
    expect(TEMPLATE_BY_ID.get("webdav")?.fields.map((field) => field.id)).toEqual([
      "url",
      "username",
      "password",
      "remotePath",
    ]);
    expect(TEMPLATE_BY_ID.get("vpn")?.fields.map((field) => field.id)).toEqual([
      "protocol",
      "server",
      "port",
      "username",
      "password",
      "preSharedKey",
      "privateKey",
      "config",
    ]);
    expect(TEMPLATE_BY_ID.get("remote-desktop")?.fields.map((field) => field.id)).toEqual([
      "protocol",
      "host",
      "port",
      "username",
      "password",
      "domain",
      "gateway",
    ]);
    expect(TEMPLATE_BY_ID.get("proxy")?.fields.map((field) => field.id)).toEqual([
      "protocol",
      "host",
      "port",
      "username",
      "password",
      "url",
    ]);
    expect(TEMPLATE_BY_ID.get("mail")?.fields.map((field) => field.id)).toEqual([
      "protocol",
      "host",
      "port",
      "encryption",
      "username",
      "password",
      "fromAddress",
    ]);
    expect(TEMPLATE_BY_ID.get("mail")?.fields.find((field) => field.id === "protocol")?.hidden).toBe(true);
    expect(TEMPLATE_BY_ID.get("registry")?.fields.map((field) => field.id)).toEqual([
      "endpoint",
      "namespace",
      "username",
      "password",
    ]);
  });
  it("provides bank card, mailbox, SIM and Tonghuashun templates", () => {
    expect(TEMPLATE_BY_ID.get("bank-card")?.fields.map((field) => field.id)).toEqual([
      "cardNumber", "holderName", "reservedPhone", "expiry", "cvv",
      "withdrawalPassword", "eBankingAccount", "eBankingPassword", "paymentPassword",
      "branch", "usbKey",
    ]);
    expect(TEMPLATE_BY_ID.get("email")?.fields.map((field) => field.id)).toEqual([
      "email", "password", "authCode", "loginUrl", "recoveryEmail", "recoveryPhone",
    ]);
    expect(TEMPLATE_BY_ID.get("sim-card")?.fields.map((field) => field.id)).toEqual([
      "phoneNumber", "iccid", "imsi", "pin", "pin2", "puk", "puk2", "servicePassword", "region",
    ]);
    expect(TEMPLATE_BY_ID.get("tonghuashun")?.fields.map((field) => field.id)).toEqual([
      "customerNumber", "oneCode", "shA", "szA", "shB", "szB", "bjStock", "hkStock",
      "fundAccount", "otherAccounts", "loginAccount", "loginPassword", "tradePassword",
      "fundPassword", "commPassword",
    ]);
    expect(TEMPLATE_BY_ID.get("bank-card")?.fields.find((field) => field.id === "withdrawalPassword")?.kind).toBe("password");
    expect(TEMPLATE_BY_ID.get("email")?.fields.find((field) => field.id === "authCode")?.kind).toBe("password");
    expect(TEMPLATE_BY_ID.get("sim-card")?.fields.find((field) => field.id === "puk")?.kind).toBe("password");
    expect(TEMPLATE_BY_ID.get("tonghuashun")?.fields.find((field) => field.id === "tradePassword")?.kind).toBe("password");
  });
});
