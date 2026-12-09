export interface Config {
  host: string;
  port: number;
  requestTimeoutMs: number;
  upstreamRetries: number;
  cacheTtlMs: number;
  idSecret: string;
  provider: "monochrome";
  monochromeBaseUrl?: string;
  qobuzMirrorBaseUrl?: string;
  neteaseBaseUrl?: string;
}
export type Environment = Record<string, string | undefined>;

const positiveInt = (env: Environment, name: string, fallback: number): number => {
  const value = Number(env[name] ?? fallback);
  if (!Number.isInteger(value) || value <= 0) throw new Error(`${name} must be a positive integer`);
  return value;
};

export function loadConfig(env: Environment = process.env): Config {
  return {
    host: env.HOST ?? "0.0.0.0",
    port: positiveInt(env, "PORT", Number(env.X_ZOHO_CATALYST_LISTEN_PORT) || Number(env.SERVER_PORT) || 3000),
    requestTimeoutMs: positiveInt(env, "REQUEST_TIMEOUT_MS", 6000),
    upstreamRetries: positiveInt(env, "UPSTREAM_RETRIES", 1),
    cacheTtlMs: positiveInt(env, "CACHE_TTL_SECONDS", 300) * 1000,
    idSecret: env.QOBUZ_ID_SECRET ?? "qobuz-EchoMusic-id-secret-v1",
    provider: "monochrome",
    monochromeBaseUrl: env.MONOCHROME_BASE_URL ?? "https://tracks.monochrome.st",
    qobuzMirrorBaseUrl: env.QOBUZ_MIRROR_BASE_URL ?? "https://soundfean-musics.onrender.com/a",
    neteaseBaseUrl: env.NETEASE_METING_BASE_URL ?? "https://api.qijieya.cn/meting/",
  };
}
