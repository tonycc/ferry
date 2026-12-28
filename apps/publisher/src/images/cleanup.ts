/**
 * 接管 Dokploy 的每晚 Docker 清理(任务 5.3)。Dokploy 默认每晚删掉所有没在运行的镜像,旧版本的镜像留不到第二天,
 * 回滚就又要重新构建。所以由 Ferry 关掉它,自己每天清理一次:做的事一样,只是留下应用各版本的镜像。
 *
 * 定时调用 tick:每次都确认 Dokploy 的清理是关着的;北京时间凌晨 4 点(定时备份之后)清理一次。
 * 错过了就等第二天,免得白天重启 Ferry 时清掉构建缓存、拖慢发布。
 */
import type { DeployPlatform } from "../adapters/types";
import type { Alerts } from "../alerts";
import { chinaTime } from "../time";

export const CLEANUP_HOUR = 4;
const TAKE_OVER_JOB = "接管 Dokploy 的每晚清理";
const CLEANUP_JOB = "每晚的 Docker 清理";

export interface DockerCleanupOptions {
  platform: Pick<DeployPlatform, "takeOverDockerCleanup" | "cleanupDocker">;
  alerts: Pick<Alerts, "jobStatus">;
  log: { info(message: string): void };
  now?: () => Date;
}

export class DockerCleanup {
  private lastDay?: string;
  private running?: Promise<void>;

  constructor(private readonly options: DockerCleanupOptions) {}

  /** 同一时间只跑一轮 */
  tick(): Promise<void> {
    this.running ??= this.run().finally(() => (this.running = undefined));
    return this.running;
  }

  private async run(): Promise<void> {
    const { platform, log } = this.options;
    await this.job(TAKE_OVER_JOB, async () => {
      if (await platform.takeOverDockerCleanup()) {
        log.info("已关闭 Dokploy 的每晚 Docker 清理,改由 Ferry 清理(要改回去见 deploy/README.md 的 APP_IMAGE_KEEP)");
      }
    });
    const { day, hour } = chinaTime((this.options.now ?? (() => new Date()))());
    if (hour !== CLEANUP_HOUR || day === this.lastDay) return;
    this.lastDay = day;
    await this.job(CLEANUP_JOB, () => platform.cleanupDocker());
  }

  private async job(name: string, run: () => Promise<void>): Promise<void> {
    let error: string | undefined;
    try {
      await run();
    } catch (err) {
      error = `${(err as Error).message}(详见 Ferry 日志)`;
    }
    await this.options.alerts.jobStatus(name, error);
  }
}
