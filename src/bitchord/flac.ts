/**
 * FLAC STREAMINFO inspection adapted from the independent media-validation
 * routines in Unknown2077/bitchord-flac-addon.
 *
 * Upstream: https://github.com/Unknown2077/bitchord-flac-addon
 * Upstream license: GPL-3.0-only. This repository is also GPL-3.0.
 * Local changes: typed API, stricter bounds checks, and Worker-safe inputs.
 */
export interface FlacInfo {
  codec: "flac";
  container: "flac";
  mimeType: "audio/flac";
  sampleRate: number;
  bitDepth: number;
  channels: number;
  bitrateKbps?: number;
  durationSeconds?: number;
  isHiRes: boolean;
  isLossless: true;
}

function id3v2Offset(bytes: Uint8Array): number {
  if (bytes.length < 10 || bytes[0] !== 0x49 || bytes[1] !== 0x44 || bytes[2] !== 0x33) return 0;
  const size = ((bytes[6] & 0x7f) << 21) | ((bytes[7] & 0x7f) << 14) | ((bytes[8] & 0x7f) << 7) | (bytes[9] & 0x7f);
  return 10 + size + ((bytes[5] & 0x10) ? 10 : 0);
}

export function estimateBitrateKbps(totalBytes: number, durationSeconds: number): number | undefined {
  if (!Number.isFinite(totalBytes) || !Number.isFinite(durationSeconds) || totalBytes <= 0 || durationSeconds <= 0) return undefined;
  return Math.round((totalBytes * 8) / durationSeconds / 1000);
}

/** Returns null unless the supplied bytes contain a valid FLAC STREAMINFO prefix. */
export function parseFlacStreamInfo(
  bytes: Uint8Array,
  totalBytes = 0,
  fallbackDurationSeconds = 0,
): FlacInfo | null {
  if (!(bytes instanceof Uint8Array) || bytes.length < 22) return null;
  const offset = id3v2Offset(bytes);
  if (offset + 22 > bytes.length) return null;
  if (bytes[offset] !== 0x66 || bytes[offset + 1] !== 0x4c || bytes[offset + 2] !== 0x61 || bytes[offset + 3] !== 0x43) return null;
  if ((bytes[offset + 4] & 0x7f) !== 0) return null;

  const sampleRate = (bytes[offset + 18] << 12) | (bytes[offset + 19] << 4) | (bytes[offset + 20] >> 4);
  const channels = ((bytes[offset + 20] >> 1) & 0x07) + 1;
  const bitDepth = (((bytes[offset + 20] & 0x01) << 4) | (bytes[offset + 21] >> 4)) + 1;
  if (!sampleRate || sampleRate > 655350 || bitDepth < 4 || bitDepth > 32) return null;

  let durationSeconds = fallbackDurationSeconds > 0 ? fallbackDurationSeconds : undefined;
  if (bytes.length >= offset + 26) {
    const totalSamples = (bytes[offset + 21] & 0x0f) * 4294967296
      + (((bytes[offset + 22] << 24) >>> 0) + (bytes[offset + 23] << 16) + (bytes[offset + 24] << 8) + bytes[offset + 25]);
    if (totalSamples > 0) durationSeconds = totalSamples / sampleRate;
  }

  return {
    codec: "flac",
    container: "flac",
    mimeType: "audio/flac",
    sampleRate,
    bitDepth,
    channels,
    bitrateKbps: durationSeconds ? estimateBitrateKbps(totalBytes, durationSeconds) : undefined,
    durationSeconds: durationSeconds ? Math.round(durationSeconds) : undefined,
    isHiRes: bitDepth >= 24 || sampleRate > 48000,
    isLossless: true,
  };
}
