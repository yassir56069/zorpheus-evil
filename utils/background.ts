// utils/background.ts
export function waitUntil(promise: Promise<unknown>): void {
  promise.catch((err) => {
    console.error('[Background Task Error]', err);
  });
}