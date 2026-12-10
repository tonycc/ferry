/**
 * Ferry 退出:收到 SIGTERM、SIGINT,或按新配置重启时。
 * 先停止接受新请求(正在处理的照常做完,它们记的访问也算进去),再把还没写库的访问记录写进去,然后退出。
 * 停服务和写库各最多等 timeoutMs(Docker 停容器时只给 10 秒);出错或超时只记日志,照样退出。
 */
export interface ShutdownOptions {
  /** 停止接受新请求,等正在处理的做完 */
  close: () => Promise<unknown>;
  /** 写入还没写库的数据 */
  flush: () => Promise<unknown>;
  exit: (code: number) => void;
  log: (message: string) => void;
  timeoutMs?: number;
}

/** 返回退出函数:多次调用只执行一次,按第一次的退出码退出 */
export function createShutdown(options: ShutdownOptions): (code: number) => Promise<void> {
  const timeoutMs = options.timeoutMs ?? 3000;
  let running: Promise<void> | undefined;
  return (code) => {
    running ??= (async () => {
      await bounded("停止 HTTP 服务", options.close, timeoutMs, options.log);
      await bounded("写入访问记录", options.flush, timeoutMs, options.log);
      options.exit(code);
    })();
    return running;
  };
}

/** 收到 SIGTERM、SIGINT 时退出,退出码按惯例是 128 加信号值。再收到一次同样的信号就直接结束进程 */
export function exitOnSignals(shutdown: (code: number) => unknown, target: Pick<NodeJS.Process, "once"> = process): void {
  target.once("SIGTERM", () => void shutdown(143));
  target.once("SIGINT", () => void shutdown(130));
}

async function bounded(what: string, task: () => Promise<unknown>, timeoutMs: number, log: (message: string) => void): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), timeoutMs);
    timer.unref();
  });
  try {
    const result = await Promise.race([Promise.resolve().then(task).then(() => "done" as const), timeout]);
    if (result === "timeout") log(`${what}超过 ${timeoutMs / 1000} 秒,不再等待`);
  } catch (err) {
    log(`${what}失败: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    clearTimeout(timer);
  }
}
