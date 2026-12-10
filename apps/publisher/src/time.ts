/** 按北京时间算日期和钟点:容器里通常没设时区(UTC),按进程时区算会在早上 8 点换日 */
export const TIME_ZONE = "Asia/Shanghai";

const format = new Intl.DateTimeFormat("en-US", {
  timeZone: TIME_ZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  hourCycle: "h23",
  numberingSystem: "latn",
});

/** 某个时刻在北京时间是哪一天(YYYY-MM-DD)、几点(0 到 23)。自己拼年月日,不依赖区域设置的日期格式 */
export function chinaTime(at: Date): { day: string; hour: number } {
  const parts = format.formatToParts(at);
  const part = (type: Intl.DateTimeFormatPartTypes) => parts.find((p) => p.type === type)?.value;
  return { day: `${part("year")}-${part("month")}-${part("day")}`, hour: Number(part("hour")) };
}

/** 某一天往前数 days 天是哪一天(都是 YYYY-MM-DD) */
export function daysBefore(day: string, days: number): string {
  const at = new Date(`${day}T00:00:00Z`);
  at.setUTCDate(at.getUTCDate() - days);
  return at.toISOString().slice(0, 10);
}
