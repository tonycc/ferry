import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const UPGRADE_SCRIPT = resolve(process.cwd(), "deploy/upgrade.sh");

interface MockOptions {
  currentImage?: string;
  healthyFor?: string[];
  localImages?: string[];
  tagsResponse?: string;
  releasesResponse?: string;
  /** pg_dump 失败 */
  dumpFails?: boolean;
}

function setupMockEnv(opts: MockOptions = {}) {
  const dir = mkdtempSync(join(tmpdir(), "ferry-upgrade-test-"));
  const binDir = join(dir, "bin");
  const deployDir = join(dir, "deploy");
  const stateDir = join(dir, "state");
  execFileSync("mkdir", ["-p", binDir, deployDir, stateDir]);

  const currentImage = opts.currentImage ?? "ghcr.io/tonycc/ferry:v2026.12.02.2";
  writeFileSync(join(deployDir, "docker-compose.yml"), "name: ferry-platform\n");
  writeFileSync(
    join(deployDir, ".env"),
    `FERRY_IMAGE=${currentImage}\nSECRETS_KEY=0123456789abcdef0123456789abcdef\nPOSTGRES_PASSWORD=pw\n`,
    { mode: 0o600 },
  );
  writeFileSync(join(stateDir, "current_image"), currentImage);
  writeFileSync(join(stateDir, "local_images"), (opts.localImages ?? [currentImage]).join("\n") + "\n");
  writeFileSync(join(stateDir, "healthy_for"), (opts.healthyFor ?? []).join("\n") + "\n");
  writeFileSync(join(stateDir, "calls.log"), "");
  if (opts.dumpFails) writeFileSync(join(stateDir, "dump_fails"), "");

  // Mock docker CLI
  const mockDocker = `#!/usr/bin/env bash
set -euo pipefail
STATE="${stateDir}"
echo "docker $*" >> "$STATE/calls.log"

case "$1" in
  image)
    if [ "$2" = "inspect" ]; then
      grep -Fxq "$3" "$STATE/local_images"
      exit $?
    fi
    ;;
  pull)
    echo "$2" >> "$STATE/local_images"
    exit 0
    ;;
  compose)
    shift
    case "$1" in
      ps)
        if [ "$2" = "-q" ] && [ "$3" = "postgres" ]; then
          echo "pg-container"
          exit 0
        fi
        if [ "$2" = "-q" ] && [ "$3" = "ferry" ]; then
          echo "ferry-container"
          exit 0
        fi
        ;;
      exec)
        # pg_dump output
        [ -e "$STATE/dump_fails" ] && exit 1
        echo "-- mock sql dump"
        exit 0
        ;;
      up)
        img="$(sed -n 's/^FERRY_IMAGE=//p' "${deployDir}/.env" | tail -1)"
        echo "$img" > "$STATE/current_image"
        exit 0
        ;;
      logs)
        echo "mock ferry crash log"
        exit 0
        ;;
    esac
    ;;
  inspect)
    img="$(cat "$STATE/current_image")"
    if grep -Fxq "$img" "$STATE/healthy_for"; then
      echo "healthy"
    else
      echo "unhealthy"
    fi
    exit 0
    ;;
esac
exit 0
`;
  writeFileSync(join(binDir, "docker"), mockDocker, { mode: 0o755 });

  // Mock curl CLI
  const tagsJson = opts.tagsResponse ?? JSON.stringify([{ name: "v2026.12.02.2" }, { name: "v2026.12.07.1" }]);
  const releasesJson = opts.releasesResponse ?? JSON.stringify([]);
  const mockCurl = `#!/usr/bin/env bash
set -euo pipefail
for a in "$@"; do
  case "$a" in
    *"/tags"*)
      printf '%s' '${tagsJson.replace(/'/g, "'\\''")}'
      exit 0
      ;;
    *"/releases"*)
      printf '%s' '${releasesJson.replace(/'/g, "'\\''")}'
      exit 0
      ;;
  esac
done
exit 1
`;
  writeFileSync(join(binDir, "curl"), mockCurl, { mode: 0o755 });

  const run = (args: string[] = [], extraEnv: Record<string, string> = {}) =>
    spawnSync("bash", [UPGRADE_SCRIPT, ...args], {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${binDir}:${process.env.PATH ?? ""}`,
        DEPLOY_DIR: deployDir,
        UPGRADE_SKIP_ROOT_CHECK: "1",
        UPGRADE_SKIP_OS_CHECK: "1",
        HEALTH_TIMEOUT: "1",
        HEALTH_POLL_INTERVAL: "1",
        ...extraEnv,
      },
    });

  return { dir, deployDir, stateDir, run };
}

describe("deploy/upgrade.sh 安全升级脚本", () => {
  it("正常升级:自动备份数据库、保持 .env 权限与其余变量、更新 FERRY_IMAGE", () => {
    const target = "ghcr.io/tonycc/ferry:v2026.12.07.1";
    const env = setupMockEnv({ healthyFor: [target] });

    const res = env.run(["v2026.12.07.1"]);
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain("升级完成");

    const dotEnv = readFileSync(join(env.deployDir, ".env"), "utf8");
    expect(dotEnv).toContain(`FERRY_IMAGE=${target}`);
    expect(dotEnv).toContain("SECRETS_KEY=0123456789abcdef0123456789abcdef");
    expect(dotEnv).toContain("POSTGRES_PASSWORD=pw");
    expect(statSync(join(env.deployDir, ".env")).mode & 0o777).toBe(0o600);

    const backupsDir = join(env.deployDir, "backups");
    expect(existsSync(backupsDir)).toBe(true);
    const files = readdirSync(backupsDir).filter((f) => f.endsWith(".sql.gz"));
    expect(files.length).toBe(1);
    expect(statSync(join(backupsDir, files[0]!)).size).toBeGreaterThan(0);
  });

  it("不传参数时自动查最新正式 tag 升级", () => {
    const target = "ghcr.io/tonycc/ferry:v2026.12.07.1";
    const env = setupMockEnv({ healthyFor: [target] });

    const res = env.run([]);
    expect(res.status, res.stderr).toBe(0);
    expect(readFileSync(join(env.deployDir, ".env"), "utf8")).toContain(`FERRY_IMAGE=${target}`);
  });

  it("已是目标镜像时跳过升级,不触发备份与重启", () => {
    const current = "ghcr.io/tonycc/ferry:v2026.12.02.2";
    const env = setupMockEnv({ currentImage: current, healthyFor: [current] });

    const res = env.run(["v2026.12.02.2"]);
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain("无需升级");
    expect(existsSync(join(env.deployDir, "backups"))).toBe(false);
    expect(readFileSync(join(env.stateDir, "calls.log"), "utf8")).toBe("");
  });

  it("新版本健康检查失败时自动回滚 .env 到旧镜像并重新拉起旧容器", () => {
    const oldImg = "ghcr.io/tonycc/ferry:v2026.12.02.2";
    const env = setupMockEnv({ currentImage: oldImg, healthyFor: [oldImg] });

    const res = env.run(["v2026.12.07.1"]);
    expect(res.status).not.toBe(0);
    expect(res.stdout).toContain("正在自动回滚");
    expect(res.stdout).toContain("已回滚到旧镜像");
    expect(readFileSync(join(env.deployDir, ".env"), "utf8")).toContain(`FERRY_IMAGE=${oldImg}`);
    expect(readFileSync(join(env.stateDir, "current_image"), "utf8").trim()).toBe(oldImg);
  });

  /** 先放 count 份更早的升级前备份(2026-11-01 起每天一份),外加手动备份和别的文件 */
  function seedBackups(deployDir: string, count: number): string[] {
    const dir = join(deployDir, "backups");
    execFileSync("mkdir", ["-p", dir]);
    const names = Array.from({ length: count }, (_, i) => `ferry-202611${String(i + 1).padStart(2, "0")}-030000.sql.gz`);
    for (const name of [...names, "ferry-2026-10-01.sql.gz", "notes.txt"]) writeFileSync(join(dir, name), "old");
    return names;
  }

  it("升级前备份只留最近 10 份:新的备份成功后删掉最早的,手动备份和别的文件不动", () => {
    const target = "ghcr.io/tonycc/ferry:v2026.12.07.1";
    const env = setupMockEnv({ healthyFor: [target] });
    const old = seedBackups(env.deployDir, 10);

    const res = env.run(["v2026.12.07.1"]);
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain("只留最近 10 份");
    const left = readdirSync(join(env.deployDir, "backups")).sort();
    expect(left).toHaveLength(12);
    expect(left).not.toContain(old[0]);
    expect(left).toEqual(expect.arrayContaining([...old.slice(1), "ferry-2026-10-01.sql.gz", "notes.txt"]));
  });

  it("这次的备份一定留下:即使目录里有文件名比它还晚的备份(时钟快过、从别处拷来)", () => {
    const env = setupMockEnv({ healthyFor: ["ghcr.io/tonycc/ferry:v2026.12.07.1"] });
    const old = seedBackups(env.deployDir, 2);
    const future = "ferry-20991231-000000.sql.gz";
    writeFileSync(join(env.deployDir, "backups", future), "old");

    const res = env.run(["v2026.12.07.1"], { UPGRADE_BACKUP_KEEP: "1" });
    expect(res.status, res.stderr).toBe(0);
    const left = readdirSync(join(env.deployDir, "backups")).filter((f) => /^ferry-\d{8}-\d{6}\.sql\.gz$/.test(f));
    expect(left).toHaveLength(1);
    expect([...old, future]).not.toContain(left[0]);
    expect(readFileSync(join(env.deployDir, "backups", left[0]!), "utf8")).not.toBe("old");
  });

  it("升级前备份失败时中止升级,旧的备份一份不删", () => {
    const env = setupMockEnv({ healthyFor: ["ghcr.io/tonycc/ferry:v2026.12.07.1"], dumpFails: true });
    const old = seedBackups(env.deployDir, 10);

    const res = env.run(["v2026.12.07.1"]);
    expect(res.status).not.toBe(0);
    expect(res.stderr).toContain("数据库备份失败,已中止升级");
    expect(readdirSync(join(env.deployDir, "backups")).sort()).toEqual([...old, "ferry-2026-10-01.sql.gz", "notes.txt"].sort());
    expect(readFileSync(join(env.deployDir, ".env"), "utf8")).toContain("FERRY_IMAGE=ghcr.io/tonycc/ferry:v2026.12.02.2");
  });

  it("UPGRADE_BACKUP_KEEP 写错时什么都不做就退出", () => {
    const env = setupMockEnv({ healthyFor: ["ghcr.io/tonycc/ferry:v2026.12.07.1"] });
    const old = seedBackups(env.deployDir, 3);
    for (const keep of ["0", "-1", "ten"]) {
      const res = env.run(["v2026.12.07.1"], { UPGRADE_BACKUP_KEEP: keep });
      expect(res.status).not.toBe(0);
      expect(res.stderr).toContain("UPGRADE_BACKUP_KEEP 要是不小于 1 的整数");
    }
    expect(readdirSync(join(env.deployDir, "backups")).filter((f) => old.includes(f))).toHaveLength(3);
    expect(readFileSync(join(env.stateDir, "calls.log"), "utf8")).toBe("");
  });

  it("拒绝包含非法字符的镜像名", () => {
    const env = setupMockEnv();
    const res = env.run(["v2026.12.07.1; rm -rf /"]);
    expect(res.status).not.toBe(0);
    expect(res.stderr).toContain("非法的镜像名");
  });
});

// 确保 upgrade.sh 具备可执行权限(chmod +x 后的检查)
describe("upgrade.sh 文件权限", () => {
  it("脚本文件具有可执行权限", () => {
    expect(statSync(UPGRADE_SCRIPT).mode & 0o111).not.toBe(0);
  });
});
