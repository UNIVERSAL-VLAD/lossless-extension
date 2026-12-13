/**
 * Single-range parsing adapted from Unknown2077/bitchord-flac-addon.
 * Upstream: https://github.com/Unknown2077/bitchord-flac-addon (GPL-3.0-only).
 * This implementation intentionally falls back to a full response for multi-range requests.
 */
export interface ContentRange {
  start: number;
  end: number;
  total: number;
}

export type ByteRange =
  | { partial: false; openEnded: true; start: number; end: number }
  | { partial: true; openEnded: boolean; start: number; end: number }
  | { invalid: true };

export function parseContentRangeHeader(value: string | null | undefined): ContentRange | null {
  if (!value) return null;
  const match = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(value.trim());
  if (!match) return null;
  const start = Number(match[1]);
  const end = Number(match[2]);
  const total = match[3] === "*" ? 0 : Number(match[3]);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end < start || (total && end >= total)) return null;
  return { start, end, total: Number.isSafeInteger(total) ? total : 0 };
}

export function parseByteRangeHeader(header: string | null | undefined, totalSize: number): ByteRange {
  if (!Number.isSafeInteger(totalSize) || totalSize <= 0) return { invalid: true };
  if (!header) return { partial: false, openEnded: true, start: 0, end: totalSize - 1 };
  const value = header.trim();
  if (value.includes(",")) return { partial: false, openEnded: true, start: 0, end: totalSize - 1 };
  const match = /^bytes=(\d*)-(\d*)$/i.exec(value);
  if (!match || (!match[1] && !match[2])) return { invalid: true };

  let start: number;
  let end: number;
  let openEnded = false;
  if (!match[1]) {
    const suffix = Number(match[2]);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return { invalid: true };
    start = Math.max(0, totalSize - suffix);
    end = totalSize - 1;
    openEnded = true;
  } else {
    start = Number(match[1]);
    openEnded = !match[2];
    end = match[2] ? Math.min(Number(match[2]), totalSize - 1) : totalSize - 1;
  }
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start >= totalSize || end < start) return { invalid: true };
  return { partial: true, openEnded, start, end };
}
