// instrumentation.ts
export async function register() {
  // Only run on the Node.js runtime, and never during `next build`
  if (process.env.NEXT_RUNTIME !== 'nodejs') return;
  if (process.env.NEXT_PHASE === 'phase-production-build') return;

  const { startDiscordGateway } = await import('@/lib/discord-gateway');
  await startDiscordGateway().catch((err) => {
    console.error('[Instrumentation] Failed to start Discord Gateway:', err);
  });
}