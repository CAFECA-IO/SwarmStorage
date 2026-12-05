/**
 * Info: (20261205 - Luphia)
 * 目前執行的版本 (build 時由 next.config.ts 寫入)：git commit、是否含未 commit 的修改、build 時間
 */
export interface IBuildInfo {
  commit: string | null;
  commitShort: string | null;
  dirty: boolean;
  builtAt: string | null;
}

export function buildInfo(): IBuildInfo {
  const commit = process.env.DROPHERE_BUILD_COMMIT || null;
  return {
    commit,
    commitShort: commit ? commit.slice(0, 7) : null,
    dirty: process.env.DROPHERE_BUILD_DIRTY === '1',
    builtAt: process.env.DROPHERE_BUILD_TIME || null,
  };
}
