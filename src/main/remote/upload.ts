import { open, stat } from 'node:fs/promises';
import { basename } from 'node:path';
import type { RemoteHostClient } from './RemoteHostClient';

const CHUNK = 512 * 1024;

/** Copies one of this computer's files to the remote host's uploads folder; resolves to its path there. */
export async function uploadFile(client: RemoteHostClient, path: string): Promise<string | null> {
  const s = await stat(path).catch(() => null);
  if (!s?.isFile()) return null;
  const { id } = (await client.call('upload:begin', [basename(path), s.size])) as {
    id: string;
    path: string;
  };
  const f = await open(path, 'r');
  try {
    const buf = Buffer.alloc(CHUNK);
    for (let pos = 0; pos < s.size;) {
      const { bytesRead } = await f.read(buf, 0, CHUNK, pos);
      if (bytesRead === 0) break;
      await client.call('upload:chunk', [id, buf.subarray(0, bytesRead).toString('base64')]);
      pos += bytesRead;
    }
  } finally {
    await f.close();
  }
  return (await client.call('upload:end', [id])) as string;
}
