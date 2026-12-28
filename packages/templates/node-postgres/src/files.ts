/**
 * 用户上传的文件:内容存在 Ferry 给应用的持久目录里(重新发布、回滚、重启、下线后再发布都不丢),
 * 文件名、大小、上传人存在 files 表里(migrations/003_files.sql)。
 *
 * 几条约定,改代码时要保持,否则用备份恢复数据后文件会对不上:
 * - 文件写好以后不再改动,替换文件就是上传一个新的、删掉旧的;
 * - 先有记录、后有文件;删除时只标记记录,文件过 KEEP_DELETED_DAYS 天由 cleanupFiles() 清理;
 * - 没写完的放在 tmp/ 下(Ferry 不备份这个目录),写完再改名。
 */
import { randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, rename, rm, stat } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import type pg from "pg";

/** 单个文件的上限。再大的话,上传要很久,中途断开的可能也大 */
export const MAX_FILE_BYTES = 100 * 1024 * 1024;
/** 删掉的文件过几天才清理、释放空间 */
export const KEEP_DELETED_DAYS = 7;

/** 本地运行时没有 FERRY_DATA_DIR,存到系统的临时目录 */
const DATA_DIR = process.env.FERRY_DATA_DIR ?? join(tmpdir(), "ferry-app-files");
const pathOf = (id: string) => join(DATA_DIR, "files", id);
const tmpPathOf = (id: string) => join(DATA_DIR, "tmp", id);

/** 只有这几种图片可以在页面里直接显示,其他的(包括 SVG、HTML)一律下载 */
const INLINE_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"];
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

export interface FileInfo {
  id: string;
  name: string;
  type: string;
  size: number;
  uploaderId: string;
  uploaderName: string;
  createdAt: Date;
}

/** 上传被拒绝:status 是 HTTP 状态码,message 是给用户看的原因 */
export class UploadError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

const COLUMNS = `id, name, type, size::float8 as size, uploader_id as "uploaderId", uploader_name as "uploaderName", created_at as "createdAt"`;
const formatSize = (bytes: number) => (bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(1)} GB` : `${Math.ceil(bytes / 1024 ** 2)} MB`);

/**
 * 保存一次上传:请求体就是文件内容(Content-Type 是 application/octet-stream),边收边写,不会整个读进内存。
 * 调用前要先检查这个人能不能上传。拒绝时抛 UploadError
 */
export async function saveFile(
  pool: pg.Pool,
  req: IncomingMessage,
  file: { name: string; type: string; uploaderId: string; uploaderName: string },
): Promise<FileInfo> {
  const name = file.name.trim();
  if (!name || name.length > 255) throw new UploadError(400, "文件名不能为空,最长 255 个字");
  const size = Number(req.headers["content-length"]);
  if (!req.headers["content-length"] || !Number.isSafeInteger(size)) throw new UploadError(411, "上传时要带 Content-Length");
  if (size === 0) throw new UploadError(400, "这是个空文件");
  if (size > MAX_FILE_BYTES) throw new UploadError(413, `文件太大:单个文件不能超过 ${formatSize(MAX_FILE_BYTES)}`);

  const id = randomUUID();
  // 先记下要占多少空间再检查:同时上传的几个文件互相都算得到
  await pool.query("insert into files (id, name, type, size, uploader_id, uploader_name) values ($1, $2, $3, $4, $5, $6)", [
    id,
    name,
    INLINE_TYPES.includes(file.type) ? file.type : "application/octet-stream",
    size,
    file.uploaderId,
    file.uploaderName,
  ]);
  try {
    await checkSpace(pool);
    await Promise.all([mkdir(join(DATA_DIR, "files"), { recursive: true }), mkdir(join(DATA_DIR, "tmp"), { recursive: true })]);
    // 实际收到的不会超过 Content-Length(Node 保证),中途断开时 pipeline 会报错。flush:确认写到磁盘上
    await pipeline(req, createWriteStream(tmpPathOf(id), { flags: "wx", flush: true }));
    if ((await stat(tmpPathOf(id))).size !== size) throw new UploadError(400, "文件没有传完整,请重新上传");
    await rename(tmpPathOf(id), pathOf(id));
    const { rows } = await pool.query<FileInfo>(`update files set ready = true where id = $1 returning ${COLUMNS}`, [id]);
    return rows[0]!;
  } catch (err) {
    // 清理失败也不要紧:没写好的记录过一天由 cleanupFiles() 连同文件一起清掉
    await removeFile(pool, id).catch(() => {});
    if ((err as NodeJS.ErrnoException).code === "ENOSPC") throw new UploadError(507, "服务器磁盘满了,请联系平台管理员");
    throw err;
  }
}

/**
 * 空间够不够。上限由平台管理员在 Ferry 控制台设置,随时可能调整,所以每次都问 Ferry。
 * Ferry 每小时统计一次占用,刚上传的还没算进去,所以和自己记的比,取大的那个(删掉还没清理的也占空间)。
 * 问不到时(本地运行、Ferry 正在重启)不拦:Ferry 自己也会统计,超过上限会告警管理员
 */
async function checkSpace(pool: pg.Pool): Promise<void> {
  const url = process.env.FERRY_STORAGE_URL;
  const token = process.env.FERRY_APP_TOKEN;
  if (!url || !token) return;
  let space: { limitBytes: number; usedBytes: number };
  try {
    const res = await fetch(url, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(5000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    space = (await res.json()) as typeof space;
  } catch (err) {
    console.error(`查询文件空间失败,这次不检查上限:${(err as Error).message}`);
    return;
  }
  // 磁盘按 4 KB 一块分配,小文件也占一整块
  const { rows } = await pool.query<{ total: number; reserved: number }>(
    `select coalesce(sum(ceil(size / 4096.0) * 4096), 0)::float8 as total,
            coalesce(sum(ceil(size / 4096.0) * 4096) filter (where not ready), 0)::float8 as reserved from files`,
  );
  const { total = 0, reserved = 0 } = rows[0] ?? {};
  if (Math.max(total, space.usedBytes + reserved) > space.limitBytes) {
    throw new UploadError(
      507,
      `这个应用的文件空间不够了(上限 ${formatSize(space.limitBytes)}),不能再上传,已有的文件照常下载。` +
        `可以删掉不用的文件(${KEEP_DELETED_DAYS} 天后释放空间),或请应用负责人联系平台管理员调大上限`,
    );
  }
}

/** 全部文件,从新到旧 */
export async function listFiles(pool: pg.Pool): Promise<FileInfo[]> {
  const { rows } = await pool.query<FileInfo>(`select ${COLUMNS} from files where ready and deleted_at is null order by created_at desc`);
  return rows;
}

/** 查一个文件;没有这个文件或已经删掉时返回 undefined。下载、删除前先查出来,按业务规则检查权限 */
export async function getFile(pool: pg.Pool, id: string): Promise<FileInfo | undefined> {
  if (!UUID.test(id)) return undefined;
  const { rows } = await pool.query<FileInfo>(`select ${COLUMNS} from files where id = $1 and ready and deleted_at is null`, [id]);
  return rows[0];
}

/** 把文件内容发给访问者。调用前要先检查这个人能不能看 */
export async function sendFile(res: ServerResponse, file: FileInfo): Promise<void> {
  const stream = createReadStream(pathOf(file.id));
  // 先确认文件打得开再写响应头:打不开时外层还能返回 500
  await new Promise<void>((resolve, reject) => stream.once("open", () => resolve()).once("error", reject));
  const inline = INLINE_TYPES.includes(file.type);
  res.writeHead(200, {
    "content-type": inline ? file.type : "application/octet-stream",
    "content-length": file.size,
    "x-content-type-options": "nosniff",
    // 中文文件名只能这样写
    "content-disposition": `${inline ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(file.name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16)}`)}`,
    // 内容不会变,但每次都要经过权限检查,不让浏览器直接用缓存
    "cache-control": "private, no-cache",
  });
  await pipeline(stream, res);
}

/** 删除:马上看不到、下载不了;文件本身过 KEEP_DELETED_DAYS 天才清理 */
export async function deleteFile(pool: pg.Pool, id: string): Promise<void> {
  await pool.query("update files set deleted_at = now() where id = $1 and deleted_at is null", [id]);
}

/** 先删文件再删记录:中途失败时记录还在,下次接着清理 */
async function removeFile(pool: pg.Pool, id: string): Promise<void> {
  await Promise.all([rm(tmpPathOf(id), { force: true }), rm(pathOf(id), { force: true })]);
  await pool.query("delete from files where id = $1", [id]);
}

/** 清理删掉超过 KEEP_DELETED_DAYS 天的文件,和一天前没传完的。重复执行、两个容器同时执行都没关系 */
export async function cleanupFiles(pool: pg.Pool): Promise<void> {
  const { rows } = await pool.query<{ id: string }>(
    `select id from files where deleted_at < now() - make_interval(days => $1) or (not ready and created_at < now() - interval '1 day')`,
    [KEEP_DELETED_DAYS],
  );
  for (const { id } of rows) await removeFile(pool, id);
}
