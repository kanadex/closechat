/** Dedicated to device projections. The page retains the device key and verifies the returned bytes. */
import { igeDecryptPortable } from '@closechat/shared/aes';

export type BlockRequest = { id: number; key: Uint8Array; iv: Uint8Array; body: Uint8Array };
export type BlockResult = { id: number; bytes?: Uint8Array };

self.onmessage = ({data}: MessageEvent<BlockRequest>) => {
  const { id, key, iv, body } = data;
  try {
    const bytes = igeDecryptPortable(key, iv, body);
    self.postMessage({id, bytes} satisfies BlockResult, {transfer:[bytes.buffer]});
  } catch {
    self.postMessage({id} satisfies BlockResult);
  } finally {
    key.fill(0);
    iv.fill(0);
  }
};
