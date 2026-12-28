import { describe, expect, it } from "vitest";
import { filterStorage, usageLevel, usagePercent, type StorageRow } from "./appStorage";

const row = (name: string, extra: Partial<StorageRow> = {}): StorageRow => ({
  name,
  ownerName: "张三",
  unpublished: false,
  custom: false,
  limitBytes: 1000,
  defaultLimitBytes: 1000,
  ...extra,
});

describe("用量分级", () => {
  it.each([
    [undefined, "none"],
    [0, "normal"],
    [799, "normal"],
    [800, "high"],
    [999, "high"],
    [1000, "full"],
    [1200, "full"],
  ] as const)("上限 1000,已用 %s:%s", (usedBytes, level) => {
    expect(usageLevel({ usedBytes, limitBytes: 1000 })).toBe(level);
  });

  it("百分比向下取整,没用完不显示 100%", () => {
    expect(usagePercent({ usedBytes: 999, limitBytes: 1000 })).toBe(99);
    expect(usagePercent({ usedBytes: 1200, limitBytes: 1000 })).toBe(120);
    expect(usagePercent({ limitBytes: 1000 })).toBe(0);
  });
});

describe("筛选", () => {
  const rows = [
    row("CRM", { usedBytes: 1000, custom: true }),
    row("ledger", { usedBytes: 850, ownerName: "Alice" }),
    row("old-crm", { usedBytes: 10, unpublished: true }),
    row("new-app"),
  ];
  const names = (filter: Parameters<typeof filterStorage>[1]) => filterStorage(rows, filter).map((r) => r.name);

  it("没填条件时全部显示,顺序不变", () => {
    expect(names({})).toEqual(["CRM", "ledger", "old-crm", "new-app"]);
    expect(names({ query: "  ", level: "", limit: "", state: "" })).toHaveLength(4);
  });

  it("按应用名或负责人查询,不分大小写,忽略首尾空格", () => {
    expect(names({ query: " crm " })).toEqual(["CRM", "old-crm"]);
    expect(names({ query: "ALICE" })).toEqual(["ledger"]);
  });

  it("按用量、上限、状态筛选,可以叠加", () => {
    expect(names({ level: "high" })).toEqual(["ledger"]);
    expect(names({ level: "none" })).toEqual(["new-app"]);
    expect(names({ limit: "custom" })).toEqual(["CRM"]);
    expect(names({ limit: "default" })).toEqual(["ledger", "old-crm", "new-app"]);
    expect(names({ state: "unpublished" })).toEqual(["old-crm"]);
    expect(names({ query: "crm", state: "active" })).toEqual(["CRM"]);
  });
});
