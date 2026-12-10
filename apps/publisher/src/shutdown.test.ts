import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import { createShutdown, exitOnSignals, type ShutdownOptions } from "./shutdown";

function harness(overrides: Partial<ShutdownOptions> = {}) {
  const steps: string[] = [];
  const logs: string[] = [];
  const shutdown = createShutdown({
    close: async () => void steps.push("close"),
    flush: async () => void steps.push("flush"),
    exit: (code) => void steps.push(`exit ${code}`),
    log: (m) => void logs.push(m),
    timeoutMs: 20,
    ...overrides,
  });
  return { shutdown, steps, logs };
}

describe("退出", () => {
  it("先停服务再写库,然后退出;多次调用只执行一次", async () => {
    const { shutdown, steps, logs } = harness();
    await Promise.all([shutdown(143), shutdown(0)]);
    await shutdown(130);
    expect(steps).toEqual(["close", "flush", "exit 143"]);
    expect(logs).toEqual([]);
  });

  it("停服务或写库出错、超时,只记日志,照样退出", async () => {
    const { shutdown, steps, logs } = harness({
      close: () => new Promise(() => {}),
      flush: async () => {
        throw new Error("数据库连不上");
      },
    });
    await shutdown(143);
    expect(steps).toEqual(["exit 143"]);
    expect(logs).toEqual(["停止 HTTP 服务超过 0.02 秒,不再等待", "写入访问记录失败: 数据库连不上"]);
  });

  it("SIGTERM 退出码 143,SIGINT 130", () => {
    for (const [signal, code] of [["SIGTERM", 143], ["SIGINT", 130]] as const) {
      const target = new EventEmitter();
      const codes: number[] = [];
      exitOnSignals((c) => codes.push(c), target as unknown as NodeJS.Process);
      target.emit(signal);
      target.emit(signal);
      expect(codes).toEqual([code]);
    }
  });
});
