import { describe, expect, it } from "vitest";
import { manifestSchema } from "@ferry/manifest";
import { deployFailure, healthFailure, migrationFailure, scanFailure } from "../workflow/failures";
import { failureReason, failureStage, isCodeStage } from "./reasons";

const manifest = manifestSchema.parse({ name: "expense", template: "node-postgres", database: "postgres", migrate: "npm run migrate" });

/** 用发布流程真实写出的错误说明来分类:failures.ts 改了说明的写法,这里会失败 */
function classify(info: { type: string; message: string }) {
  return { reason: failureReason(info.type, info.message).key, stage: failureStage(info.type) };
}

describe("失败原因分类", () => {
  it("构建和部署命令失败分开,都算构建阶段", () => {
    expect(classify(deployFailure("build", manifest))).toEqual({ reason: "build_failed:image", stage: "build" });
    expect(classify(deployFailure("command", manifest))).toEqual({ reason: "build_failed:command", stage: "build" });
  });

  it("启动就退出算健康检查阶段,密钥扫描算构建阶段", () => {
    expect(classify(deployFailure("start", manifest))).toEqual({ reason: "start_failed", stage: "healthcheck" });
    const scan = scanFailure([{ file: "a.ts", line: 1, rule: "generic-api-key", detail: "API key" }], manifest);
    expect(classify(scan)).toEqual({ reason: "scan_failed", stage: "build" });
  });

  it("迁移失败算迁移阶段", () => {
    expect(classify(migrationFailure("command", manifest))).toEqual({ reason: "migration_failed", stage: "migration" });
  });

  it("健康检查按状态码分成几种原因", () => {
    expect(classify(healthFailure(0, manifest)).reason).toBe("healthcheck_failed:timeout");
    expect(classify(healthFailure(502, manifest)).reason).toBe("healthcheck_failed:port");
    expect(classify(healthFailure(504, manifest)).reason).toBe("healthcheck_failed:port");
    expect(classify(healthFailure(404, manifest)).reason).toBe("healthcheck_failed:404");
    expect(classify(healthFailure(500, manifest)).reason).toBe("healthcheck_failed:5xx");
    expect(classify(healthFailure(301, manifest)).reason).toBe("healthcheck_failed:status");
    expect(failureStage("healthcheck_failed")).toBe("healthcheck");
  });

  it("部署平台和 Ferry 的问题不算员工代码导致的失败", () => {
    expect(classify(deployFailure("platform", manifest))).toEqual({ reason: "platform_error", stage: "platform" });
    expect(classify(migrationFailure("platform", manifest)).stage).toBe("platform");
    expect(failureStage("rollback_failed")).toBe("platform");
    expect(failureStage("internal_error")).toBe("ferry");
    expect(failureStage("backup_failed")).toBe("ferry");
    expect(failureStage("something_new")).toBe("ferry");
    expect(["build", "migration", "healthcheck"].every((s) => isCodeStage(s as never))).toBe(true);
    expect(["platform", "ferry"].some((s) => isCodeStage(s as never))).toBe(false);
  });
});
