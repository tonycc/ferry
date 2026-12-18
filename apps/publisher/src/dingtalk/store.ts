/** 控制台“钉钉”页保存的配置(任务 3.10)。appSecret 是 SecretBox 加密后的密文 */
export interface DingTalkSettingsRecord {
  appKey: string;
  appSecret: string;
  /** 每次换凭据加一 */
  credentialsVersion: number;
  enabled: boolean;
  syncMinutes: number;
  /** 发工作通知用的应用 AgentId(任务 3.12);没填时不推送 */
  agentId?: string;
  /** 推送到钉钉的通知类型;没选过时为 undefined,用默认的 */
  pushKinds?: string[];
  /** 最近一次预览成功时的凭据版本和时间;开启同步要求和当前凭据一致、且在有效期内 */
  previewedVersion?: number;
  previewedAt?: Date;
  updatedAt: Date;
}

export interface DingTalkSettingsStore {
  /** 没有保存过时返回 undefined(这时用环境变量里的凭据) */
  get(): Promise<DingTalkSettingsRecord | undefined>;
  save(record: DingTalkSettingsRecord): Promise<void>;
  clear(): Promise<void>;
}

export class MemoryDingTalkSettingsStore implements DingTalkSettingsStore {
  private record: DingTalkSettingsRecord | undefined;

  async get() {
    return this.record && structuredClone(this.record);
  }

  async save(record: DingTalkSettingsRecord) {
    this.record = structuredClone(record);
  }

  async clear() {
    this.record = undefined;
  }
}
