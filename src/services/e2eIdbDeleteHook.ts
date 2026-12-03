/**
 * 真实浏览器验收用的 IndexedDB 删除失败钩子。
 *
 * 仅改变「下一次 / 接下来几次删除」是否抛错，不改删除路径本身。
 * 默认关闭，不影响日常使用。
 */

let failRemaining = 0;

export function e2eArmIdbDeleteFailure(count = 1): void {
  failRemaining = Math.max(0, count);
}

export function e2eClearIdbDeleteFailure(): void {
  failRemaining = 0;
}

export function e2eIdbDeleteHookStatus(): {
  installed: true;
  failRemaining: number;
} {
  return { installed: true, failRemaining };
}

export function throwIfE2eIdbDeleteFail(): void {
  if (failRemaining <= 0) return;
  failRemaining -= 1;
  throw new Error("simulated idb delete failure");
}
