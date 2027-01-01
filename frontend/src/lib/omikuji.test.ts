import { describe, expect, it } from "vite-plus/test";
import { omikujiHash, omikujiNewYear, omikujiRank } from "./omikuji";

describe("omikuji", () => {
  it("keeps the same result for the same user and year across clients", () => {
    expect(omikujiHash("00000000-0000-0000-0000-000000000001:2027")).toBe(4117432265);
    expect(omikujiRank("00000000-0000-0000-0000-000000000001", 2027)).toBe("kichi");
    expect(omikujiRank("alice", 2027)).toBe("daikichi");
    expect(omikujiRank("bob", 2027)).toBe("daikyo");
    expect(omikujiRank("bob", 2026)).toBe("suekichi");
  });

  it("is only available on January 1 in local time", () => {
    expect(omikujiNewYear(new Date(2026, 11, 31, 23, 59, 59))).toBeNull();
    expect(omikujiNewYear(new Date(2027, 0, 1, 0, 0, 0))).toBe(2027);
    expect(omikujiNewYear(new Date(2027, 0, 1, 23, 59, 59))).toBe(2027);
    expect(omikujiNewYear(new Date(2027, 0, 2, 0, 0, 0))).toBeNull();
  });
});
