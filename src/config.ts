export interface Config {
  host: string;
  port: number;
  requestTimeoutMs: number;
  cacheTtlMs: number;
  neteaseBaseUrl?: string;
  muzoApiKey?: string;
  qobuzIdSecret?: string;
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
    cacheTtlMs: positiveInt(env, "CACHE_TTL_SECONDS", 300) * 1000,
    neteaseBaseUrl: env.NETEASE_METING_BASE_URL ?? "https://api.qijieya.cn/meting/",
    muzoApiKey: env.MUZO_API_KEY,
    qobuzIdSecret: env.QOBUZ_ID_SECRET,
  };
}
