import type { ImageAttachment } from './index.ts';

// Transport boundary accepts bytes only; storage identifiers and paths never enter adapters.
export function imageFileName(image: ImageAttachment): string {
  const extensions: Record<string, string> = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };
  const extension = extensions[image.mimeType];
  if (!extension || !(image.data instanceof Uint8Array) || !image.data.byteLength || image.data.byteLength > 10 * 1024 * 1024) {
    throw new Error('Некорректное вложение изображения');
  }
  return image.fileName && /^[a-zA-Z0-9_.-]{1,100}$/.test(image.fileName) ? image.fileName : 'image.' + extension;
}
