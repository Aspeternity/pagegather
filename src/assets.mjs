import { createHash, randomUUID } from 'node:crypto';
import { rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export const assetName = /^[a-f0-9]{64}\.(?:jpg|png|gif|webp)$/u;
export const assetPath = /^\/assets\/([a-f0-9]{64}\.(?:jpg|png|gif|webp))$/u;
export const maxImageSize = 10 * 1024 * 1024;

function imageExtension(bytes) {
  if (bytes.length >= 12) {
    if (bytes.subarray(0, 3).equals(Buffer.from([255, 216, 255]))) return 'jpg';
    if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'png';
    if (/^GIF8[79]a$/u.test(bytes.toString('ascii', 0, 6))) return 'gif';
    if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return 'webp';
  }
  throw new Error('请选择 JPG、PNG、GIF 或 WebP 图片。');
}

export async function storeAsset(directory, data) {
  const bytes = Buffer.from(data);
  if (bytes.length > maxImageSize) throw new Error('图片超过 10 MB。');
  const filename = `${createHash('sha256').update(bytes).digest('hex')}.${imageExtension(bytes)}`;
  const temporary = join(directory, `${filename}.${randomUUID()}.tmp`);
  await writeFile(temporary, bytes, { flag: 'wx' });
  await rename(temporary, join(directory, filename));
  return filename;
}

export async function downloadAsset(directory, response) {
  if (!response.body) throw new Error('图片为空。');
  const parts = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > maxImageSize) throw new Error('图片超过 10 MB。');
    parts.push(chunk);
  }
  return storeAsset(directory, Buffer.concat(parts));
}
