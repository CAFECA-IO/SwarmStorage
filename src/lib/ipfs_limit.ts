/**
 * Info: (20261214 - Luphia)
 * 限制同時送到 IPFS 節點的寫入 (add) 與解除釘選 (pin/rm) 數量。
 * Kubo 的 add (預設釘選) 與 pin/rm 搶同一把釘選鎖；過去刪除大檔會一次送出數百個 pin/rm，
 * 讓之後的上傳等不到回應 (前端停在 50%、後端 120 秒逾時回 504)。
 * 狀態掛在 globalThis：S3 走 Pages Router，與 App Router 是分開打包的模組，必須共用同一組額度。
 * - IPFS_ADD_CONCURRENCY：整台伺服器同時進行的 add 上限 (預設 6)
 * - IPFS_UNPIN_CONCURRENCY：同時進行的 pin/rm 上限 (預設 2)
 */

type TWaiter = { start: () => void; timer: ReturnType<typeof setTimeout> | null };

interface ISemaphore {
  limit: number;
  running: number;
  queue: TWaiter[];
}

export class IpfsBusyError extends Error {
  constructor() {
    super('The storage node is busy');
    this.name = 'IpfsBusyError';
  }
}

const positiveInt = (value: string | undefined, fallback: number) => {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : fallback;
};

const store = globalThis as unknown as { __dropHereIpfsLimits?: { add: ISemaphore; unpin: ISemaphore } };
const limits = (store.__dropHereIpfsLimits ??= {
  add: { limit: positiveInt(process.env.IPFS_ADD_CONCURRENCY, 6), running: 0, queue: [] },
  unpin: { limit: positiveInt(process.env.IPFS_UNPIN_CONCURRENCY, 2), running: 0, queue: [] },
});

const acquire = (sem: ISemaphore, maxWaitMs: number | null): Promise<void> =>
  new Promise((resolve, reject) => {
    if (sem.running < sem.limit) {
      sem.running++;
      return resolve();
    }
    const waiter: TWaiter = {
      start: () => {
        if (waiter.timer) clearTimeout(waiter.timer);
        sem.running++;
        resolve();
      },
      timer: null,
    };
    if (maxWaitMs !== null) {
      waiter.timer = setTimeout(() => {
        const index = sem.queue.indexOf(waiter);
        if (index >= 0) sem.queue.splice(index, 1);
        reject(new IpfsBusyError());
      }, maxWaitMs);
    }
    sem.queue.push(waiter);
  });

const release = (sem: ISemaphore) => {
  sem.running--;
  sem.queue.shift()?.start();
};

const withSlot = async <T>(sem: ISemaphore, maxWaitMs: number | null, task: () => Promise<T>): Promise<T> => {
  await acquire(sem, maxWaitMs);
  try {
    return await task();
  } finally {
    release(sem);
  }
};

/**
 * Info: (20261214 - Luphia)
 * 取得 add 額度後才開始計算 IPFS 逾時；排隊超過 maxWaitMs 丟出 IpfsBusyError (呼叫端回 503，前端會重試)
 */
export const withIpfsAddSlot = <T>(task: () => Promise<T>, maxWaitMs: number | null = null) => withSlot(limits.add, maxWaitMs, task);

export const withIpfsUnpinSlot = <T>(task: () => Promise<T>) => withSlot(limits.unpin, null, task);
