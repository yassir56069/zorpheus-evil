// utils/verify-discord-request.ts
import { verifyKey } from 'discord-interactions';

export async function verifyDiscordRequest(req: Request, publicKey: string) {
  const signature = req.headers.get('x-signature-ed25519');
  const timestamp = req.headers.get('x-signature-timestamp');
  const body = await req.text();

  if (!signature || !timestamp) {
    return { isValid: false, interaction: null };
  }

  const isValid = await verifyKey(body, signature, timestamp, publicKey);
  if (!isValid) {
    return { isValid: false, interaction: null };
  }

  return { isValid: true, interaction: JSON.parse(body) };
}