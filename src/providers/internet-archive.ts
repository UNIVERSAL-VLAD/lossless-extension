import type { QobuzProvider, QobuzStream, QobuzTrack, Quality } from "../types.js";

type ArchiveCollection = "general" | "etree";
type Row = Record<string, unknown>;
type ArchiveTrackId = { identifier: string; filename: string };

const ARCHIVE_API = "https://archive.org";
const TIMEOUT_MS = 8000;
const FLAC_SIGNATURE = [0x66, 0x4c, 0x61, 0x43];

export class InternetArchiveProvider implements QobuzProvider {
  constructor(private readonly collection: ArchiveCollection) {}

  async search(query: string, _quality: Quality, _atmos: string): Promise<QobuzTrack[]> {
    const terms = query.trim().split(/\s+/).filter(Boolean).slice(0, 8);
    if (!terms.length) return [];

    const tokenQuery = terms.map(term => {
      const escaped = escapeLucene(term);
      return `(title:${escaped} OR creator:${escaped} OR subject:${escaped})`;
    }).join(" AND ");
    const collectionFilter = this.collection === "etree"
      ? "collection:etree"
      : "NOT collection:etree";
    const url = new URL("/advancedsearch.php", ARCHIVE_API);
    url.searchParams.set("q", `mediatype:audio AND format:flac AND ${collectionFilter} AND (${tokenQuery})`);
    for (const field of ["identifier", "title", "creator", "year", "collection"])
      url.searchParams.append("fl[]", field);
    url.searchParams.set("rows", "12");
    url.searchParams.set("page", "1");
    url.searchParams.set("output", "json");
    url.searchParams.set("sort[]", "downloads desc");

    const body = await fetchJson(url);
    if (!isRecord(body) || !isRecord(body.response) || !Array.isArray(body.response.docs))
      throw new Error("ARCHIVE_SEARCH_INVALID_RESPONSE");

    const docs = body.response.docs.filter(isRecord);
    const results = await Promise.all(docs.slice(0, 10).map(async doc => {
      const identifier = stringValue(doc.identifier);
      if (!identifier || !/^[a-zA-Z0-9._-]{1,160}$/.test(identifier)) return [];
      try {
        return await this.getItemTracks(identifier, doc);
      } catch {
        return [];
      }
    }));

    const tracks = results.flat();
    return rankTracks(tracks, query).slice(0, 30);
  }

  async getStream(trackId: string, _quality: Quality, _atmos: string): Promise<QobuzStream | null> {
    const decoded = decodeTrackId(trackId);
    if (!decoded) return null;

    const url = archiveFileUrl(decoded.identifier, decoded.filename);
    try {
      const response = await fetch(url, {
        headers: { Range: "bytes=0-3", Accept: "audio/flac, application/octet-stream;q=0.9, */*;q=0.1" },
        redirect: "follow",
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (response.status !== 206 || !isArchiveHost(new URL(response.url || url).hostname)) {
        await response.body?.cancel();
        return null;
      }
      const reader = response.body?.getReader();
      if (!reader) return null;
      const bytes: number[] = [];
      try {
        while (bytes.length < 4) {
          const part = await reader.read();
          if (part.done) break;
          for (const byte of part.value) {
            bytes.push(byte);
            if (bytes.length === 4) break;
          }
        }
      } finally {
        await reader.cancel().catch(() => undefined);
      }
      if (bytes.length !== 4 || !FLAC_SIGNATURE.every((byte, index) => bytes[index] === byte))
        return null;

      return {
        url,
        format: "flac",
        codec: "flac",
        container: "flac",
        quality: "LOSSLESS",
        manifest: "none",
        encrypted: false,
      };
    } catch {
      return null;
    }
  }

  private async getItemTracks(identifier: string, doc: Row): Promise<QobuzTrack[]> {
    const metadata = await fetchJson(new URL(`/metadata/${encodeURIComponent(identifier)}`, ARCHIVE_API));
    if (!isRecord(metadata) || !Array.isArray(metadata.files)) return [];
    const itemMetadata = isRecord(metadata.metadata) ? metadata.metadata : {};
    const artist = firstText(itemMetadata.creator) ?? firstText(doc.creator);
    const album = firstText(itemMetadata.title) ?? firstText(doc.title);
    const files = metadata.files.filter(isRecord).filter(file => {
      const name = stringValue(file.name);
      const format = stringValue(file.format) ?? "";
      return !!name && !name.startsWith("__") &&
        (name.toLowerCase().endsWith(".flac") || /\bflac\b/i.test(format)) &&
        Number(file.size ?? 0) > 0;
    });

    return files.map(file => {
      const filename = stringValue(file.name)!;
      const title = firstText(file.title) ?? cleanFilename(filename);
      const durationValue = Number(file.length ?? file.duration);
      const payload: ArchiveTrackId = { identifier, filename };
      return {
        upstreamId: encodeTrackId(payload),
        title,
        artist,
        album,
        duration: Number.isFinite(durationValue) && durationValue > 0 ? durationValue : undefined,
        format: "flac",
        audioQuality: "LOSSLESS",
      };
    });
  }
}

async function fetchJson(url: URL): Promise<unknown> {
  const response = await fetch(url, {
    headers: { Accept: "application/json", "User-Agent": "EchoMusic-LosslessExtension/1.0" },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`ARCHIVE_HTTP_${response.status}`);
  try {
    return await response.json();
  } catch {
    throw new Error("ARCHIVE_INVALID_JSON");
  }
}

function archiveFileUrl(identifier: string, filename: string): string {
  return `${ARCHIVE_API}/download/${encodeURIComponent(identifier)}/${encodeURIComponent(filename)}`;
}

function encodeTrackId(payload: ArchiveTrackId): string {
  return "archive1_" + Buffer.from(JSON.stringify(payload)).toString("base64url");
}

function decodeTrackId(value: string): ArchiveTrackId | null {
  if (!value.startsWith("archive1_")) return null;
  try {
    const parsed = JSON.parse(Buffer.from(value.slice(9), "base64url").toString("utf8")) as Row;
    if (typeof parsed.identifier !== "string" ||
        !/^[a-zA-Z0-9._-]{1,160}$/.test(parsed.identifier) ||
        typeof parsed.filename !== "string" ||
        !parsed.filename.toLowerCase().endsWith(".flac") ||
        parsed.filename.length > 1024 ||
        parsed.filename.includes("/") ||
        parsed.filename.includes("\\"))
      return null;
    return { identifier: parsed.identifier, filename: parsed.filename };
  } catch {
    return null;
  }
}

function isArchiveHost(host: string): boolean {
  return host === "archive.org" || host.endsWith(".archive.org");
}

function escapeLucene(value: string): string {
  return value.replace(/[+\-!(){}\[\]^"~*?:\\/]/g, "\\$&");
}

function cleanFilename(value: string): string {
  return value.split("/").pop()!.replace(/\.flac$/i, "")
    .replace(/^\d{1,3}[ ._-]+/, "").replace(/[_]+/g, " ").trim();
}

function firstText(value: unknown): string | undefined {
  if (typeof value === "string" && value.trim()) return value.trim();
  if (Array.isArray(value)) {
    const values = value.filter((item): item is string => typeof item === "string" && !!item.trim());
    return values.length ? values.join(", ") : undefined;
  }
  return undefined;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() :
    typeof value === "number" && Number.isFinite(value) ? String(value) : undefined;
}

function isRecord(value: unknown): value is Row {
  return typeof value === "object" && value !== null;
}

function rankTracks(tracks: QobuzTrack[], query: string): QobuzTrack[] {
  const terms = normalize(query).split(/\s+/).filter(Boolean);
  return tracks.map((track, index) => {
    const title = normalize(track.title);
    const artist = normalize(track.artist ?? "");
    const album = normalize(track.album ?? "");
    let score = 0;
    for (const term of terms) {
      if (title.includes(term)) score += 5;
      else if (artist.includes(term)) score += 4;
      else if (album.includes(term)) score += 2;
      else score -= 3;
    }
    if (terms.length && title === terms.join(" ")) score += 12;
    return { track, index, score };
  }).filter(item => item.score >= 0)
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .map(item => item.track);
}

function normalize(value: string): string {
  return value.toLocaleLowerCase().normalize("NFD")
    .replace(/\p{M}/gu, "").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}
