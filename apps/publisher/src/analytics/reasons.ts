/**
 * 运营分析(任务 2.14)里失败的分类:按错误类型分到阶段,再按 Ferry 自己写的错误说明分成常见原因。
 * 和 workflow/failures.ts 一样只看类型和说明,不去猜日志内容(构建失败所以不再细分是类型错误还是依赖问题)。
 */

/** 失败分到哪个阶段:前三个是员工代码的问题,后两个不是 */
export const FAILURE_STAGES = ["build", "migration", "healthcheck", "platform", "ferry"] as const;
export type FailureStage = (typeof FAILURE_STAGES)[number];

export const STAGE_LABELS: Record<FailureStage, string> = {
  build: "构建",
  migration: "迁移",
  healthcheck: "健康检查",
  platform: "部署平台",
  ferry: "Ferry",
};

/** 员工代码导致的失败(agent 改代码可能解决),只有这些计入自动修复率 */
export function isCodeStage(stage: FailureStage): boolean {
  return stage === "build" || stage === "migration" || stage === "healthcheck";
}

/**
 * 管理员停用应用导致发布终止:是管理员有意为之,不算失败,运营分析里不统计这样的发布
 */
export const IGNORED_ERROR_TYPES: ReadonlySet<string> = new Set(["app_disabled"]);

const STAGE_BY_TYPE: Record<string, FailureStage> = {
  build_failed: "build",
  // 密钥扫描在构建之前,员工改代码就能解决,算在构建里
  scan_failed: "build",
  migration_failed: "migration",
  healthcheck_failed: "healthcheck",
  // 构建成功但一启动就退出:健康检查前就失败了,算在健康检查里
  start_failed: "healthcheck",
  platform_error: "platform",
  // 新版本不可用,恢复上一版本也失败:恢复是部署平台上的操作
  rollback_failed: "platform",
  internal_error: "ferry",
  // 迁移前备份由 Ferry 执行
  backup_failed: "ferry",
};

export function failureStage(type: string): FailureStage {
  return STAGE_BY_TYPE[type] ?? "ferry";
}

export interface FailureReason {
  /** 稳定的键,下钻时用它筛选 */
  key: string;
  label: string;
}

/** 按错误类型和 Ferry 写的错误说明分成常见原因 */
export function failureReason(type: string, message: string): FailureReason {
  switch (type) {
    case "build_failed":
      if (message.startsWith("部署命令执行失败")) return { key: "build_failed:command", label: "部署命令执行失败" };
      return { key: "build_failed:image", label: "构建镜像失败" };
    case "start_failed":
      return { key: "start_failed", label: "应用启动后就退出" };
    case "scan_failed":
      return { key: "scan_failed", label: "代码里有硬编码的密钥" };
    case "migration_failed":
      return { key: "migration_failed", label: "数据库迁移命令失败" };
    case "healthcheck_failed":
      if (message.includes("没有响应")) return { key: "healthcheck_failed:timeout", label: "健康检查没有响应(连不上或超时)" };
      if (message.includes("上没有程序接受连接")) return { key: "healthcheck_failed:port", label: "端口上没有程序接受连接" };
      if (message.includes("返回 404")) return { key: "healthcheck_failed:404", label: "健康检查路径不存在(404)" };
      if (message.includes("健康检查接口出错")) return { key: "healthcheck_failed:5xx", label: "健康检查接口出错(5xx)" };
      return { key: "healthcheck_failed:status", label: "健康检查没有返回 200" };
    case "platform_error":
      return { key: "platform_error", label: "部署平台出错" };
    case "rollback_failed":
      return { key: "rollback_failed", label: "恢复上一版本也失败" };
    case "internal_error":
      return { key: "internal_error", label: "Ferry 内部出错" };
    case "backup_failed":
      return { key: "backup_failed", label: "迁移前备份数据库失败" };
    default:
      return { key: type, label: type };
  }
}
