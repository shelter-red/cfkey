import { describe, expect, it } from "vitest";
import { decodeCursor, encodeCursor, searchable, tagsFrom, toVaultItem } from "../src/worker/utils";

describe("query helpers", () => {
  it("normalizes searchable metadata", () => {
    expect(searchable("  GitHub ")).toBe("  github ");
  });

  it("deduplicates and bounds tags", () => {
    expect(tagsFrom([" prod ", "PROD", "数据库", ""])).toEqual(["prod", "数据库"]);
    expect(tagsFrom(Array.from({ length: 20 }, (_, index) => `t${index}`))).toHaveLength(12);
  });

  it("round trips opaque cursors", () => {
    const cursor = { updatedAt: 123, id: "item" };
    expect(decodeCursor<typeof cursor>(encodeCursor(cursor))).toEqual(cursor);
    expect(decodeCursor("invalid")).toBeNull();
  });

  it("exposes privacy derivation metadata without returning ciphertext", () => {
    const item = toVaultItem({
      id: "item-1",
      name: "Protected",
      type: "generic",
      provider: "",
      category: "other.generic",
      tags_json: "[]",
      favorite: 0,
      privacy_salt: "salt-value",
      privacy_iterations: 250000,
      deleted_at: null,
      created_at: 1,
      updated_at: 2,
    });
    expect(item.privacy).toEqual({ salt: "salt-value", iterations: 250000 });
  });
});
