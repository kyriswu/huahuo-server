import { DomainError } from '../../lib/domain-error.js';
import type { ImageCrop } from '../storage/port.js';

const maxSide = 8192;
const tileSize = 4200;
const overlap = 256;

function axis(length: number) {
  if (length <= maxSide) return [{ start: 0, size: length }];
  const count = Math.ceil((length - overlap) / (tileSize - overlap));
  // Spread the overlap evenly instead of sending a tiny final strip.
  const minimum = Math.ceil((length + (count - 1) * overlap) / count);
  const size = Math.ceil(minimum / 100) * 100;
  return Array.from({ length: count }, (_, i) => ({
    start: Math.floor(i * (length - size) / (count - 1)), size,
  }));
}

export function imageTiles({ width, height }: { width: number; height: number }): ImageCrop[] {
  if (![width, height].every(n => Number.isSafeInteger(n) && n > 0 && n <= 30_000)
    || width * height > 250_000_000) throw new DomainError(413, 'IMAGE_INTERPRETATION_TOO_LARGE');
  if (width <= maxSide && height <= maxSide) return [];
  const columns = axis(width);
  return axis(height).flatMap(row => columns.map(col => ({
    x: col.start, y: row.start, width: col.size, height: row.size,
  })));
}

// Only remove exact overlaps at the join. Repeated labels elsewhere can be meaningful.
export function mergeTileText(parts: string[]) {
  return parts.reduce((body, next) => {
    if (body === next || body.endsWith('\n' + next)) return body;
    const limit = Math.min(body.length, next.length, 2048);
    for (let n = limit; n >= 8; n--) {
      if (body.endsWith(next.slice(0, n))) return body + next.slice(n);
    }
    return body + '\n\n' + next;
  });
}
