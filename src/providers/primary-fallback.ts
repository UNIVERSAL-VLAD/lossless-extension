import type { Config } from '../config.js';
import type { QobuzProvider, QobuzStream, QobuzTrack, Quality } from '../types.js';
import { MonochromeProvider } from './monochrome.js';
import { NeteaseProvider } from './netease.js';

/** NetEase-first provider with Monochrome fallback for missing tracks or renditions. */
export class PrimaryFallbackProvider extends MonochromeProvider implements QobuzProvider {
  private readonly netease: NeteaseProvider;

  constructor(config: Config) {
    super(config);
    this.netease = new NeteaseProvider(config);
  }

  async search(query: string, quality: Quality, atmos: string): Promise<QobuzTrack[]> {
    try {
      const tracks = await this.netease.search(query, quality, atmos);
      if (tracks.length) return tracks.map(track => this.wrapTrack(track, 'netease'));
    } catch { /* Use Monochrome when NetEase search is unavailable. */ }
    const fallbackTracks = await super.search(query, quality, atmos);
    return fallbackTracks.map(track => this.wrapTrack(track, 'monochrome'));
  }

  async getStream(trackId: string, quality: Quality, atmos: string): Promise<QobuzStream | null> {
    const payload = this.decodeTrack(trackId);
    if (!payload) return null;
    if (payload.source === 'monochrome') return super.getStream(payload.id, quality, atmos);
    try {
      const primary = await this.netease.getStream(payload.id, quality, atmos);
      if (primary) return primary;
    } catch { /* A missing FLAC rendition should trigger the fallback. */ }
    const query = [payload.title, payload.artist].filter(Boolean).join(' ');
    if (!query) return null;
    try {
      const candidates = await super.search(query, quality, atmos);
      const wantedTitle = normalizeTrackText(payload.title);
      const wantedArtist = normalizeTrackText(payload.artist ?? '');
      const match = candidates.find(candidate => normalizeTrackText(candidate.title) === wantedTitle &&
        (!wantedArtist || normalizeTrackText(candidate.artist ?? '').includes(wantedArtist) || wantedArtist.includes(normalizeTrackText(candidate.artist ?? ''))));
      return match ? super.getStream(match.upstreamId, quality, atmos) : null;
    } catch { return null; }
  }

  private wrapTrack(track: QobuzTrack, source: 'netease' | 'monochrome'): QobuzTrack {
    const payload = { source, id: track.upstreamId, title: track.title, artist: track.artist };
    return { ...track, upstreamId: 'primary1_' + Buffer.from(JSON.stringify(payload)).toString('base64url') };
  }

  private decodeTrack(value: string): { source: 'netease' | 'monochrome'; id: string; title: string; artist?: string } | null {
    if (!value.startsWith('primary1_')) return null;
    try {
      const parsed = JSON.parse(Buffer.from(value.slice(9), 'base64url').toString('utf8')) as Record<string, unknown>;
      if ((parsed.source !== 'netease' && parsed.source !== 'monochrome') || typeof parsed.id !== 'string' || !parsed.id ||
          typeof parsed.title !== 'string' || !parsed.title || (parsed.artist !== undefined && typeof parsed.artist !== 'string')) return null;
      if (parsed.source === 'netease' && !/^\d+$/.test(parsed.id)) return null;
      return parsed as { source: 'netease' | 'monochrome'; id: string; title: string; artist?: string };
    } catch { return null; }
  }
}

export function normalizeTrackText(value: string): string {
  return value.normalize('NFKC').toLowerCase().normalize('NFD')
    .replace(/(?<=\p{Script=Latin})\p{M}/gu, '')
    .normalize('NFC')
    .replace(/[^\p{L}\p{N}]/gu, '');
}
