// utils/render-lock.ts
const MAX_QUEUED_RENDERS = 2;

export class ChartBusyError extends Error {}

const globalForLock = globalThis as unknown as {
  renderChain?: Promise<unknown>;
  renderWaiting?: number;
};

export async function withRenderLock<T>(fn: () => Promise<T>): Promise<T> {
  const waiting = globalForLock.renderWaiting ?? 0;
  if (waiting >= MAX_QUEUED_RENDERS) {
    throw new ChartBusyError();
  }

  globalForLock.renderWaiting = waiting + 1;
  const prev = globalForLock.renderChain ?? Promise.resolve();
  const run = prev.then(fn);
  globalForLock.renderChain = run.catch(() => {});

  try {
    return await run;
  } finally {
    globalForLock.renderWaiting = Math.max(0, (globalForLock.renderWaiting ?? 1) - 1);
  }
}