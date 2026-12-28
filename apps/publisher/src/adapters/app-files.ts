/**
 * 应用的持久目录(任务 5.11):每个应用一个 Docker 卷 ferry-files-<应用名>,挂在容器的 /data。
 * 卷由 Ferry 建、由 Ferry 删,不跟着 Dokploy 的应用走:下线(删掉 Dokploy 上的应用)后还在,重新发布时挂回去。
 *
 * 这里只拼脚本,由 DokployPlatform 在 Dokploy 的容器里执行。那个容器看不到 Docker 卷的内容,
 * 所以要读写卷时用 Dokploy 自己的镜像(本机一定有,带 rsync)再起一个一次性容器,
 * 用 --volumes-from 得到和 Dokploy 一样的 /etc/dokploy。
 */
import type { AppFilesUsage } from "./types";

/** 目录在应用容器里的位置 */
export const APP_FILES_PATH = "/data";
const VOLUME_PREFIX = "ferry-files-";
/** 应用镜像里 USER node 的 uid */
const APP_UID = 1000;
const USAGE_MARK = "FERRY_FILES_USAGE";
/** 目录快照放在 <备份目录>/_app-files/<应用名>/ 下:每天的在 daily/<日期>/,迁移前的在 <时间>/ */
export const FILES_BACKUP_DIR = "_app-files";

/** 名称要拼进在服务器上执行的脚本,只允许应用名本来就有的字符 */
function checked(app: string): string {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9-]*$/.test(app)) throw new Error(`应用名不合法: ${app}`);
  return app;
}

export function filesVolumeName(app: string): string {
  return VOLUME_PREFIX + checked(app);
}

/** 起一个一次性容器执行 script(从标准输入传进去,不用转义);args 里可以用外层脚本的变量 */
function inHelper(mounts: string, args: string, script: string[]): string[] {
  return [
    "me=$(hostname)",
    `image=$(docker inspect -f '{{.Image}}' "$me")`,
    `docker run --rm -i --network none --volumes-from "$me" ${mounts} --entrypoint bash "$image" -s -- ${args} <<'FERRY_SCRIPT'`,
    "set -euo pipefail",
    // 备份里有员工的个人数据:只有 root 能读
    "umask 077",
    "export LC_ALL=C",
    ...script,
    "FERRY_SCRIPT",
  ];
}

/** 建好卷(已经有的不动),并让应用的用户能写:新建的卷属主是 root */
export function ensureVolumeScript(app: string): string {
  const volume = filesVolumeName(app);
  return [
    "set -euo pipefail",
    `docker volume create ${volume} >/dev/null`,
    ...inHelper(`-v ${volume}:/ferry-files`, "", [
      `if [ "$(stat -c %u /ferry-files)" != ${APP_UID} ]; then chown ${APP_UID}:${APP_UID} /ferry-files; chmod 700 /ferry-files; fi`,
    ]),
  ].join("\n");
}

/**
 * 给目录留一份快照,存成 <备份目录>/_app-files/<应用>/<sub>/。没有变过的文件和上一份快照共用(硬链接),
 * 只有新增和改动的占空间;每份快照看起来都是完整的目录,删掉哪一份都不影响别的。
 * 应用还没有持久目录时什么都不做;这一份已经有了就跳过。/data/tmp 放没写完的上传,不备份。
 * keep:迁移前的快照只留最新几份(每天的按天数清理,在 prepareDailyBackup 里)
 */
export function snapshotLines(backupRoot: string, app: string, sub: string, keep?: number): string[] {
  const volume = filesVolumeName(app);
  return [
    `if docker volume inspect ${volume} >/dev/null 2>&1; then`,
    // 临时目录带进程号:上一次没等到结果的可能还在跑,两边不能写同一个目录
    ...inHelper(`-v ${volume}:/ferry-files:ro`, `${backupRoot}/${FILES_BACKUP_DIR}/${app} ${sub} $$`, [
      'base=$1; dest="$1/$2"; tmp="$dest.$3.tmp"',
      'if [ -d "$dest" ]; then echo "已经有这份快照: $dest"; exit 0; fi',
      'mkdir -p "$(dirname "$dest")"',
      "links=()",
      // 每天的和迁移前的各取最新一份来共用
      'for list in "$(ls -1 "$base/daily" 2>/dev/null | grep -E \'^[0-9-]{10}$\' | tail -n 1 | sed \'s|^|daily/|\')" "$(ls -1 "$base" | grep -E \'^[0-9-]{10}T[^.]*$\' | tail -n 1)"; do',
      '  if [ -n "$list" ]; then links+=("--link-dest=$base/$list"); fi',
      "done",
      "code=0",
      'rsync -aS --numeric-ids --exclude=/tmp/ "${links[@]}" /ferry-files/ "$tmp/" || code=$?',
      // 24:复制时有文件被应用删掉了,其余的照常复制完,不算失败
      'if [ "$code" -ne 0 ] && [ "$code" -ne 24 ]; then rm -rf -- "$tmp"; echo "复制应用文件失败(rsync 退出码 $code)"; exit 1; fi',
      'mv "$tmp" "$dest"',
      'echo "文件快照完成: $dest"',
      ...(keep === undefined
        ? []
        : [
            `ls -1 "$base" | grep -E '^[0-9-]{10}T[^.]*$' | sort -r | tail -n +${keep + 1} | while read -r old; do rm -rf -- "$base/$old"; done`,
            // 以前中断留下的
            `find "$base" -maxdepth 1 -name '*.tmp' -cmin +1440 -exec rm -rf -- {} +`,
          ]),
    ]),
    "fi",
  ];
}

/** 删掉卷和它的全部备份。已经删掉的不报错 */
export function deleteVolumeScript(backupRoot: string, app: string): string {
  const volume = filesVolumeName(app);
  return [
    "set -eu",
    // 容器停下来之前删不掉卷,最多等 60 秒
    "for i in $(seq 1 30); do",
    `  docker volume inspect ${volume} >/dev/null 2>&1 || break`,
    `  docker volume rm ${volume} >/dev/null 2>&1 && break`,
    "  sleep 2",
    "done",
    `if docker volume inspect ${volume} >/dev/null 2>&1; then echo "数据卷 ${volume} 删不掉"; exit 1; fi`,
    `rm -rf -- ${backupRoot}/${FILES_BACKUP_DIR}/${app}`,
    `echo "已删除 ${volume} 和它的备份"`,
  ].join("\n");
}

/** 统计所有应用目录实际占用的磁盘。结果写在一行里:读日志时只取最后若干行 */
export function usageScript(): string {
  return [
    "set -euo pipefail",
    "mounts=()",
    "for v in $(docker volume ls -q | grep -E '^ferry-files-[a-zA-Z0-9-]+$' || true); do",
    '  mounts+=(-v "$v:/ferry-files/$v:ro")',
    "done",
    `if [ "\${#mounts[@]}" -eq 0 ]; then echo "${USAGE_MARK} end"; exit 0; fi`,
    ...inHelper('"${mounts[@]}"', "", [
      "cd /ferry-files",
      `line="${USAGE_MARK}"`,
      "for d in ferry-files-*; do",
      // 统计时有文件被删掉,du 会报错但照样给出结果
      '  size=$({ du -s -B1 "$d" 2>/dev/null || true; } | cut -f1)',
      `  line="$line \${d#${VOLUME_PREFIX}}=$size"`,
      "done",
      'echo "$line end"',
    ]),
  ].join("\n");
}

/** 读统计脚本的输出;没有完整的结果行时返回 undefined */
export function parseUsage(output: string): AppFilesUsage | undefined {
  const line = new RegExp(`${USAGE_MARK}((?: [a-zA-Z0-9-]+=\\d+)*) end`).exec(output);
  if (!line) return undefined;
  return new Map(
    line[1]!
      .split(" ")
      .filter(Boolean)
      .map((item) => {
        const [app, bytes] = item.split("=");
        return [app!, Number(bytes)];
      }),
  );
}
