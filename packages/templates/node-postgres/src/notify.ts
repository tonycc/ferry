/**
 * 给同事发钉钉工作通知:由 Ferry 代发,应用不用自己接钉钉,也不用建群机器人。
 *
 * - to:收件人的 Ferry 用户 ID(请求头里的 X-Ferry-User-Id,或 /__ferry/users 查出来的 ID),一次最多 100 个;
 *   只发给能打开这个应用的在职同事,其他人在 skipped 里。
 * - text:正文,最多约 500 个汉字。钉钉里显示为【应用名】正文,下一行是链接。
 * - link:点开去哪,只能是这个应用自己的页面,如 `/claims/42`;不传时是应用首页。
 *
 * 只能在服务端调用(不能在页面里调用)。没发出去时返回 ok: false 和原因,不抛错:
 * 通知只是附带的,不要因为它让保存、审批这些操作失败。
 */
export interface NotifyResult {
  ok: boolean;
  /** 发出去的用户 ID */
  sent: string[];
  /** 没发的人:unavailable 是离职或不能打开这个应用,no_dingtalk 是没有钉钉账号 */
  skipped: { id: string; reason: string }[];
  /** ok 为 false 时的原因 */
  error?: string;
}

export async function notify(to: string[], text: string, link?: string): Promise<NotifyResult> {
  const url = process.env.FERRY_NOTIFY_URL;
  const token = process.env.FERRY_APP_TOKEN;
  if (!url || !token) return { ok: false, sent: [], skipped: [], error: "没有 FERRY_NOTIFY_URL 或 FERRY_APP_TOKEN(本地运行时没有,发布到 Ferry 后才有)" };
  if (to.length === 0) return { ok: true, sent: [], skipped: [] };
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ to, text, ...(link ? { link: new URL(link, new URL(url).origin).href } : {}) }),
      signal: AbortSignal.timeout(15_000),
    });
    const body = (await res.json().catch(() => ({}))) as { sent?: string[]; skipped?: NotifyResult["skipped"]; message?: string };
    if (!res.ok) {
      console.error(`发钉钉通知失败(${res.status}):${body.message ?? ""}`);
      return { ok: false, sent: [], skipped: [], error: body.message ?? `HTTP ${res.status}` };
    }
    return { ok: true, sent: body.sent ?? [], skipped: body.skipped ?? [] };
  } catch (err) {
    console.error(`发钉钉通知失败:${(err as Error).message}`);
    return { ok: false, sent: [], skipped: [], error: (err as Error).message };
  }
}
