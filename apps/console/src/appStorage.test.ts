import { describe, expect, it } from "vitest";
import { filterStorage, limitWarning, usageLevel, usagePercent, type StorageRow } from "./appStorage";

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

describe("上限低于用量的提示", () => {
  const GB = 1024 ** 3;
  const rows = [row("a", { usedBytes: 7 * GB }), row("b", { usedBytes: 9 * GB, custom: true }), row("c", { usedBytes: 2 * GB }), row("d")];

  it("默认上限:只数没单独设过的应用", () => {
    expect(limitWarning(5 * GB, rows)).toContain("有 1 个应用");
    expect(limitWarning(1 * GB, rows)).toContain("有 2 个应用");
    expect(limitWarning(7 * GB, rows)).toBe("");
  });

  it("单个应用:只看它自己;未开通的不提示", () => {
    expect(limitWarning(8 * GB, rows, rows[1])).toContain("已用 9 GB");
    expect(limitWarning(9 * GB, rows, rows[1])).toBe("");
    expect(limitWarning(1 * GB, rows, rows[3])).toBe("");
  });

  it("不说“改小后”:调大但仍低于用量时也会显示", () => {
    expect(limitWarning(6 * GB, rows)).not.toContain("改小");
  });
});
