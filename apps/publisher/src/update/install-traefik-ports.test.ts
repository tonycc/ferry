import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const DEPLOY_INSTALL = resolve(process.cwd(), "deploy/install.sh");
const ENTRY_INSTALL = resolve(process.cwd(), "scripts/install.sh");

function runStartTraefik(extraEnv: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "ferry-install-traefik-"));
  const binDir = join(dir, "bin");
  const logFile = join(dir, "docker.log");
  const traefikYml = join(dir, "traefik.yml");
  spawnSync("mkdir", ["-p", binDir]);
  writeFileSync(traefikYml, "entryPoints: {}\n");
  writeFileSync(logFile, "");

  writeFileSync(
    join(binDir, "docker"),
    `#!/usr/bin/env bash
if [ "$1" = "ps" ]; then
  exit 0
fi
printf '%s\\n' "$*" >> "${logFile}"
exit 0
`,
    { mode: 0o755 },
  );

  const cmd = `
    source "${DEPLOY_INSTALL}"
    TRAEFIK_YML="${traefikYml}"
    patch_traefik_yml() { :; }
    validate_traefik_ports
    start_traefik
  `;
  const res = spawnSync("bash", ["-c", cmd], {
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${binDir}:${process.env.PATH ?? ""}`,
      ...extraEnv,
    },
  });
  return { res, dockerLog: readFileSync(logFile, "utf8") };
}

function runValidate(extraEnv: Record<string, string>) {
  return spawnSync("bash", ["-c", `source "${DEPLOY_INSTALL}"; validate_traefik_ports`], {
    encoding: "utf8",
    env: { ...process.env, ...extraEnv },
  });
}

describe("install.sh Traefik 自定义绑定与端口", () => {
  it("干净机器默认参数保持 80/443 全网卡映射不变", () => {
    const { res, dockerLog } = runStartTraefik();
    expect(res.status, res.stderr).toBe(0);
    expect(dockerLog).toContain("-p 80:80/tcp");
    expect(dockerLog).toContain("-p 443:443/tcp");
    expect(dockerLog).toContain("-p 443:443/udp");
  });

  it("前置 Nginx 场景支持绑定 127.0.0.1 与自定义高端口", () => {
    const { res, dockerLog } = runStartTraefik({
      TRAEFIK_BIND_ADDR: "127.0.0.1",
      TRAEFIK_HTTP_PORT: "18080",
      TRAEFIK_HTTPS_PORT: "18443",
    });
    expect(res.status, res.stderr).toBe(0);
    expect(dockerLog).toContain("-p 127.0.0.1:18080:80/tcp");
    expect(dockerLog).toContain("-p 127.0.0.1:18443:443/tcp");
    expect(dockerLog).toContain("-p 127.0.0.1:18443:443/udp");
  });

  it("校验非法端口、相同端口与非法绑定地址", () => {
    expect(runValidate({ TRAEFIK_HTTP_PORT: "0" }).status).not.toBe(0);
    expect(runValidate({ TRAEFIK_HTTPS_PORT: "70000" }).status).not.toBe(0);
    expect(runValidate({ TRAEFIK_HTTP_PORT: "abc" }).status).not.toBe(0);
    expect(runValidate({ TRAEFIK_HTTP_PORT: "18080", TRAEFIK_HTTPS_PORT: "18080" }).status).not.toBe(0);
    expect(runValidate({ TRAEFIK_BIND_ADDR: "127.0.0.1;rm -rf /" }).status).not.toBe(0);
    expect(runValidate({ TRAEFIK_BIND_ADDR: "::1", TRAEFIK_HTTP_PORT: "18080", TRAEFIK_HTTPS_PORT: "18443" }).status).toBe(0);
  });

  it("scripts/install.sh 的 sudo 透传清单包含三个 Traefik 变量", () => {
    const entry = readFileSync(ENTRY_INSTALL, "utf8");
    expect(entry).toContain("TRAEFIK_BIND_ADDR");
    expect(entry).toContain("TRAEFIK_HTTP_PORT");
    expect(entry).toContain("TRAEFIK_HTTPS_PORT");
  });
});
