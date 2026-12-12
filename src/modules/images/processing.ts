import sharp from 'sharp';
import { LifecycleError } from '../events/service.ts';

export const maximumImageBytes = 10 * 1024 * 1024;
export const maximumConfigurationBytes = 40 * 1024 * 1024;
const maximumPixels = 25_000_000;
export interface EncodedImage { mimeType: string; base64: string }
export interface NormalizedImage { data: Buffer; mimeType: string; width: number; height: number; byteSize: number }

export function decodeImage(value: unknown): Buffer {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new LifecycleError('Некорректное изображение');
  const image = value as Record<string, unknown>;
  if (Object.keys(image).some((key) => !['mimeType', 'base64'].includes(key)) ||
      !['image/jpeg', 'image/png', 'image/webp'].includes(String(image.mimeType)) || typeof image.base64 !== 'string' ||
      image.base64.length > 4 * Math.ceil(maximumImageBytes / 3) || !image.base64.length ||
      image.base64.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(image.base64)) throw new LifecycleError('Некорректный Base64 или MIME изображения');
  const data = Buffer.from(image.base64, 'base64');
  if (data.length > maximumImageBytes || data.toString('base64') !== image.base64) throw new LifecycleError('Некорректный Base64 или размер изображения');
  return data;
}

// One decoder at a time; reject excess work instead of retaining unbounded upload buffers.
let busy = false;
export async function normalizeImage(data: Buffer, mimeType: string): Promise<NormalizedImage> {
  if (!data.length || data.length > maximumImageBytes) throw new LifecycleError('Изображение должно быть не более 10 МиБ');
  if (busy) throw new LifecycleError('Обработка изображения занята. Повторите позже');
  busy = true;
  try {
    const source = sharp(data, { limitInputPixels: maximumPixels, failOn: 'warning', sequentialRead: true });
    const metadata = await source.metadata();
    const formats: Record<string, string> = { jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp' };
    const actual = formats[metadata.format ?? ''];
    if (!actual || actual !== mimeType || !metadata.width || !metadata.height || (metadata.pages ?? 1) !== 1) throw new Error('format');
    const pipeline = source.rotate().resize({ width: 1600, height: 1600, fit: 'inside', withoutEnlargement: true }).flatten({ background: '#ffffff' });
    let output = await pipeline.clone().jpeg({ quality: 82, mozjpeg: true }).toBuffer({ resolveWithObject: true });
    for (const quality of [70, 55, 40]) {
      if (output.data.length <= 500 * 1024) break;
      output = await pipeline.clone().jpeg({ quality, mozjpeg: true }).toBuffer({ resolveWithObject: true });
    }
    return { data: output.data, mimeType: 'image/jpeg', width: output.info.width, height: output.info.height, byteSize: output.data.length };
  } catch { throw new LifecycleError('Некорректное изображение: JPEG, PNG или WebP, до 25 миллионов пикселей, без анимации'); }
  finally { busy = false; }
}
