import postgres from "postgres";
import { sql } from "drizzle-orm";
import { openDatabase, PostgresStore, type Database } from "../db/postgres-store";
import { PostgresOrgStore } from "../db/postgres-org-store";
import { MemoryOrgStore, type OrgStore } from "../org/store";
import { MemoryAuthStore, type AuthStore } from "../auth/store";
import { PostgresAuthStore } from "../db/postgres-auth-store";
import { MemoryStore, type Store } from "../workflow/store";
import { MemoryAuditStore, type AuditStore } from "../audit/store";
import { PostgresAuditStore } from "../db/postgres-audit-store";
import { MemorySetupStore, type SetupStore } from "../setup/store";
import { PostgresSetupStore } from "../db/postgres-setup-store";
import { MemoryDingTalkSettingsStore, type DingTalkSettingsStore } from "../dingtalk/store";
import { PostgresDingTalkSettingsStore } from "../db/postgres-dingtalk-settings-store";
import { MemoryNotificationStore, type NotificationStore } from "../notify/store";
import { PostgresNotificationStore } from "../db/postgres-notification-store";
import { MemoryStorageStore, type StorageStore } from "../storage/store";
import { PostgresStorageStore } from "../db/postgres-storage-store";
import { MemoryOutageStore, type OutageStore } from "../monitor/store";
import { PostgresOutageStore } from "../db/postgres-outage-store";

/**
 * 让同一组测试分别跑在内存存储和 PostgreSQL 存储上。
 *
 * 设置了 TEST_DATABASE_URL 才会跑 PostgreSQL(例如本地开发库
 * postgres://ferry:ferry-dev@127.0.0.1:55432/ferry)。每个测试文件用自己的一个数据库,
 * 各文件并行执行也不会互相干扰;每个测试开始前清空所有表。
 */
export interface StoreCase {
  name: string;
  /** 在 beforeAll 里调用 */
  init(): Promise<void>;
  /** 在 beforeEach 里调用:清空数据 */
  reset(): Promise<void>;
  /** 返回一个指向当前数据的存储 */
  create(): Store;
  /** 返回一个指向当前数据的组织架构存储 */
  createOrg(): OrgStore;
  /** 返回一个指向当前数据的登录存储 */
  createAuth(): AuthStore;
  /** 返回一个指向当前数据的审计日志存储 */
  createAudit(): AuditStore;
  /** 返回一个指向当前数据的设置向导存储 */
  createSetup(): SetupStore;
  /** 返回一个指向当前数据的钉钉配置存储 */
  createDingTalk(): DingTalkSettingsStore;
  /** 返回一个指向当前数据的站内通知存储 */
  createNotifications(): NotificationStore;
  /** 返回一个指向当前数据的应用故障存储 */
  createOutages(): OutageStore;
  createStorage(): StorageStore;
  /** 在 afterAll 里调用 */
  close(): Promise<void>;
}

export function storeCases(testDbName: string): StoreCase[] {
  const cases: StoreCase[] = [
    memoryCase(),
  ];
  const url = process.env.TEST_DATABASE_URL;
  if (url) cases.push(postgresCase(url, testDbName));
  return cases;
}

function memoryCase(): StoreCase {
  // 同一个测试里多次 createOrg() 要指向同一份数据,和数据库一样
  let org = new MemoryOrgStore();
  let auth = new MemoryAuthStore();
  let audit = new MemoryAuditStore();
  let setup = new MemorySetupStore();
  let dingtalk = new MemoryDingTalkSettingsStore();
  let notifications = new MemoryNotificationStore();
  let outages = new MemoryOutageStore();
  let storage = new MemoryStorageStore();
  return {
    name: "内存",
    init: async () => {},
    reset: async () => {
      org = new MemoryOrgStore();
      auth = new MemoryAuthStore();
      audit = new MemoryAuditStore();
      setup = new MemorySetupStore();
      dingtalk = new MemoryDingTalkSettingsStore();
      notifications = new MemoryNotificationStore();
      outages = new MemoryOutageStore();
      storage = new MemoryStorageStore();
    },
    create: () => new MemoryStore(),
    createOrg: () => org,
    createAuth: () => auth,
    createAudit: () => audit,
    createSetup: () => setup,
    createDingTalk: () => dingtalk,
    createNotifications: () => notifications,
    createOutages: () => outages,
    createStorage: () => storage,
    close: async () => {},
  };
}

function postgresCase(adminUrl: string, dbName: string): StoreCase {
  let database: Database | undefined;
  return {
    name: "PostgreSQL",
    async init() {
      const admin = postgres(adminUrl, { max: 1, onnotice: () => {} });
      await admin.unsafe(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
      await admin.unsafe(`CREATE DATABASE "${dbName}"`);
      await admin.end();
      const testUrl = new URL(adminUrl);
      testUrl.pathname = `/${dbName}`;
      database = await openDatabase(testUrl.toString());
    },
    async reset() {
      await requireDb().db.execute(sql`TRUNCATE audit_events, app_confirmations, app_secrets, app_access_days, app_last_access, uploads, releases, apps, org_users, org_departments, user_passwords, sessions, oauth_codes, oauth_tokens, personal_tokens, agent_callbacks, instance_settings, setup_sessions, dingtalk_settings, initial_password, notification_reads, notifications, notification_settings, app_notify_log, app_notify_failures, app_outages, app_storage, app_settings RESTART IDENTITY CASCADE`);
    },
    create: () => new PostgresStore(requireDb().db),
    createOrg: () => new PostgresOrgStore(requireDb().db),
    createAuth: () => new PostgresAuthStore(requireDb().db),
    createAudit: () => new PostgresAuditStore(requireDb().db),
    createSetup: () => new PostgresSetupStore(requireDb().db),
    createDingTalk: () => new PostgresDingTalkSettingsStore(requireDb().db),
    createNotifications: () => new PostgresNotificationStore(requireDb().db),
    createOutages: () => new PostgresOutageStore(requireDb().db),
    createStorage: () => new PostgresStorageStore(requireDb().db),
    async close() {
      await database?.close();
    },
  };

  function requireDb(): Database {
    if (!database) throw new Error("测试数据库还没有初始化");
    return database;
  }
}
