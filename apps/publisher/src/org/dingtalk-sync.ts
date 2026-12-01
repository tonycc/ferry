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

  constructor(
    private readonly source: ContactsSource,
    private readonly organization: Organization,
    private readonly alerts: Pick<Alerts, "jobStatus">,
    private readonly log: Logger = { info: (m) => console.log(m), error: (m) => console.error(m) },
  ) {}

  status(): DingTalkSyncStatus {
    return { ...this.state, running: !!this.running };
  }

  /** 同步一次。上一次还没结束时返回那一次的结果 */
  run(): Promise<DingTalkSyncStatus> {
    this.running ??= this.sync().finally(() => {
      this.running = undefined;
    });
    return this.running;
  }

  private async sync(): Promise<DingTalkSyncStatus> {
    const job = "钉钉通讯录同步";
    let step = "取钉钉通讯录";
    try {
      const contacts = await this.source.fetch();
      step = "把通讯录写进 Ferry";
      const outcome = await this.organization.syncContacts(contacts);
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
