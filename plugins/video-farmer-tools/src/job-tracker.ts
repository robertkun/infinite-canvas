/**
 * 前台正在等哪个任务，以及「写回画布」的串行闸门。
 *
 * 同一条视频的结果有两个来源会去写画布：点按钮的那次（前台轮询），
 * 和刷新后的自动接回。两边都带 job 标记、重复的那份会被跳过，
 * 但并发写会同时看到「画布上还没有」——所以统一排队，一次只写一份。
 */
const claimed = new Set<string>();

function key(jobId: string): string {
  return String(jobId || "").trim();
}

export function claimJob(jobId: string): void {
  const id = key(jobId);
  if (id) claimed.add(id);
}

export function releaseJob(jobId: string): void {
  claimed.delete(key(jobId));
}

export function isClaimed(jobId: string): boolean {
  return claimed.has(key(jobId));
}

let queue: Promise<unknown> = Promise.resolve();

/** 串行执行写回，避免前台和后台接回同时往画布铺同一份结果。 */
export function withAttachLock<T>(action: () => Promise<T>): Promise<T> {
  const run = queue.then(action, action);
  queue = run.catch(() => {});
  return run;
}
