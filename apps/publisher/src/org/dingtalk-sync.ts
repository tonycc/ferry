import type { ContactsSource } from "../adapters/dingtalk-contacts";
import type { Alerts } from "../alerts";
import type { MergeReport } from "./dingtalk";
import type { Organization } from "./service";

/** 控制台人员页、部门页上显示的同步状态 */
export interface DingTalkSyncStatus {
  running: boolean;
  /** 上一次同步结束的时间 */
  lastRunAt?: string;
  /** 上一次成功应用的时间 */
  lastAppliedAt?: string;
  /** 上一次的结果:applied 已应用;rejected 数据有问题没应用;failed 没取到数据 */
  result?: "applied" | "rejected" | "failed";
  /** rejected、failed 时的原因 */
  message?: string;
  /** 上一次成功应用时的变化 */
  report?: MergeReport;
}

interface Logger {
  info(message: string): void;
  error(message: string): void;
}

/**
 * 钉钉通讯录同步任务(任务 3.9):定时(和管理员在控制台上点“立即同步”)从钉钉取完整的通讯录,交给 Organization 合并。
 * 同一时间只跑一次。取不到数据或数据有问题时保留现有数据,告警给管理员,恢复后再告警一次。
 * 日志只记数量,不记姓名。
 */
export class DingTalkSync {
  private running: Promise<DingTalkSyncStatus> | undefined;
  private state: DingTalkSyncStatus = { running: false };
  /** 上一次开始同步的时间(定时同步据此判断是否到时间了) */
  private lastStartedAt = 0;
  /** 暂停、换凭据、清除配置时加一:进行中的那次同步发现变了就不再写库、不再写回状态 */
  private generation = 0;
  private readonly source: () => ContactsSource | undefined;

  constructor(
    /**
     * 传函数时每次同步前现取:控制台“钉钉”页换了凭据后,下一次同步就用新的。
     * 返回 undefined 表示没有配置;抛出错误(如解不开保存的 Secret)按同步失败处理并告警
     */
    source: ContactsSource | (() => ContactsSource | undefined),
    private readonly organization: Organization,
    private readonly alerts: Pick<Alerts, "jobStatus">,
    private readonly log: Logger = { info: (m) => console.log(m), error: (m) => console.error(m) },
  ) {
    this.source = typeof source === "function" ? source : () => source;
  }

  /** 换了凭据或清除配置后调用:上一次的结果属于旧凭据,不再显示;进行中的那次作废 */
  reset(): void {
    this.generation++;
    this.state = { running: false };
    this.lastStartedAt = 0;
  }

  /** 暂停同步时调用:进行中的那次作废(还没写库的不再写),上一次的结果照常显示 */
  cancel(): void {
    this.generation++;
  }

  /** 定时调用:距上一次开始同步已过 intervalMs 就同步一次。firstDelayMs 是启动后第一次同步前等多久 */
  tick(intervalMs: number, now = Date.now()): void {
    if (this.running || now - this.lastStartedAt < intervalMs) return;
    void this.run();
  }

  /** 启动时调用:第一次同步推迟到 delayMs 之后(钉钉建议定时任务避开整点高峰) */
  delayFirstRun(intervalMs: number, delayMs: number, now = Date.now()): void {
    this.lastStartedAt = now - intervalMs + delayMs;
  }

  status(): DingTalkSyncStatus {
    return { ...this.state, running: !!this.running };
  }

  /** 同步一次(不管是否到时间)。上一次还没结束时返回那一次的结果 */
  run(): Promise<DingTalkSyncStatus> {
    this.running ??= this.sync().finally(() => {
      this.running = undefined;
    });
    return this.running;
  }

  private async sync(): Promise<DingTalkSyncStatus> {
    const job = "钉钉通讯录同步";
    let step = "取钉钉通讯录";
    this.lastStartedAt = Date.now();
    const generation = this.generation;
    const abandoned = () => generation !== this.generation;
    try {
      const source = this.source();
      if (!source) return this.status();
      const contacts = await source.fetch();
      // 取数期间暂停了或换了凭据:这份数据不再写进去
      if (abandoned()) {
        this.log.info(`${job}:取数期间暂停了同步或换了凭据,这次取到的数据不应用`);
        return this.status();
      }
      step = "把通讯录写进 Ferry";
      const outcome = await this.organization.syncContacts(contacts);
      if (abandoned()) return this.status();
      const at = new Date().toISOString();
      if (outcome.status === "rejected") {
        const message = `数据有问题,这次没有应用,继续使用现有数据:${outcome.problems.join(";")}`;
        this.state = { ...this.state, lastRunAt: at, result: "rejected", message };
        this.log.error(`${job}:${message}`);
        await this.alerts.jobStatus(job, message);
        return this.status();
      }
      const r = outcome.report;
      this.state = { running: false, lastRunAt: at, lastAppliedAt: at, result: "applied", report: r };
      this.log.info(
        `${job}完成:${r.departments} 个部门,${r.active} 名在职;新加入 ${r.joined.length} 人,离职 ${r.departed.length} 人,` +
          `恢复在职 ${r.returned.length} 人,对应上控制台建的 ${r.linkedUsers.length} 人,` +
          `${r.missingOnce.length} 人这次没取到(下次还没有就标记离职);` +
          `控制台建的在职人员里有 ${r.unmatchedUsers.length} 人在钉钉里找不到`,
      );
      await this.alerts.jobStatus(job);
      await this.alerts.jobStatus(
        "钉钉同步后的人员核对",
        attention(r, outcome.revokeFailures) || undefined,
      );
      return this.status();
    } catch (err) {
      // 分清是钉钉的问题还是 Ferry 自己(如数据库)的问题,管理员才知道去查哪里
      const message =
        step === "取钉钉通讯录"
          ? `没有取到钉钉通讯录,继续使用现有数据:${(err as Error).message}`
          : `取到了钉钉通讯录,但写进 Ferry 时出错(不是钉钉的问题),继续使用现有数据:${(err as Error).message}`;
      if (abandoned()) return this.status();
      this.state = { ...this.state, lastRunAt: new Date().toISOString(), result: "failed", message };
      this.log.error(`${job}:${message}`);
      await this.alerts.jobStatus(job, message);
      return this.status();
    }
  }
}

/** 同步成功了但要管理员处理的事;没有时返回空字符串 */
function attention(r: MergeReport, revokeFailures: number): string {
  const items: string[] = [];
  if (r.unmatchedUsers.length) items.push(`${r.unmatchedUsers.length} 名控制台建的在职人员在钉钉里找不到(到人员页核对手机号,或标记离职)`);
  if (r.missingOnce.length) items.push(`${r.missingOnce.length} 人这次在钉钉里没取到,下次同步还没有就标记离职(如果他们还在职,检查钉钉应用的通讯录权限范围)`);
  if (r.keptFixedAdmins.length) items.push(`${r.keptFixedAdmins.length} 名 ADMIN_USERS 里的管理员在钉钉里找不到,没有标记离职`);
  if (r.loginConflicts.length) items.push(`${r.loginConflicts.length} 名钉钉人员的手机号或工号和别的在职人员重复,没有写入`);
  if (r.returnDeferred.length) items.push(`${r.returnDeferred.length} 名回到钉钉的人旧凭据没作废成功,暂未恢复在职`);
  if (revokeFailures) items.push(`${revokeFailures} 次作废离职人员登录凭据失败,下次同步重试`);
  return items.join(";");
}
