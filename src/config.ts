import { isIP } from 'node:net';
import { resolve } from 'node:path';

const logLevels = ['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'] as const;
type LogLevel = (typeof logLevels)[number];

export interface Config {
  readonly trustedProxies: readonly string[];
  readonly adminCookieSecure: boolean;
  readonly host: string;
  readonly port: number;
  readonly logLevel: LogLevel;
  readonly dataDir: string;
  readonly adminUsername: string;
  readonly adminPassword: string | undefined;
  readonly telegramBotToken: string | undefined;
  readonly vkBotToken: string | undefined;
  readonly llmApiKey: string | undefined;
}

export function readDataDir(env: NodeJS.ProcessEnv): string {
  const dataDir = env.DATA_DIR ?? './data';
  if (!dataDir.trim() || dataDir.includes('\0')) {
    throw new Error('DATA_DIR must be a non-empty filesystem path');
  }
  return resolve(dataDir);
}

export function readConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const trustedProxies = (env.TRUSTED_PROXIES ?? '').split(',').map((value) => value.trim()).filter(Boolean);
  for (const address of trustedProxies) {
    const [host, prefix, extra] = address.split('/');
    const version = isIP(host ?? '');
    if (!version || extra !== undefined || (prefix !== undefined && (!/^\d+$/.test(prefix) || Number(prefix) < 1 || Number(prefix) > (version === 4 ? 32 : 128)))) {
      throw new Error('TRUSTED_PROXIES must contain explicit IP addresses or CIDRs (no /0)');
    }
  }
  if (env.ADMIN_COOKIE_SECURE !== undefined && !['true', 'false'].includes(env.ADMIN_COOKIE_SECURE)) throw new Error('ADMIN_COOKIE_SECURE must be true or false');
  const adminCookieSecure = env.ADMIN_COOKIE_SECURE === undefined ? env.NODE_ENV === 'production' : env.ADMIN_COOKIE_SECURE === 'true';
  const host = env.HOST ?? '127.0.0.1';
  const port = env.PORT ?? '3000';
  const logLevel = logLevels.find((level) => level === (env.LOG_LEVEL ?? 'info'));
  const adminUsername = env.ADMIN_USERNAME ?? 'admin';
  const adminPassword = env.ADMIN_PASSWORD;
  const llmApiKey = env.LLM_API_KEY || undefined;
  if (llmApiKey && /[\r\n]/.test(llmApiKey)) throw new Error('LLM_API_KEY contains invalid characters');

  if (!isIP(host) && !/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9.])?$/i.test(host)) {
    throw new Error('HOST must be an IP address or hostname');
  }
  if (!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535) {
    throw new Error('PORT must be an integer between 1 and 65535');
  }
  if (!logLevel) throw new Error('LOG_LEVEL is invalid');
  if (!/^[\w.-]{1,64}$/.test(adminUsername)) {
    throw new Error('ADMIN_USERNAME must contain 1–64 letters, digits, dots, hyphens or underscores');
  }


  return { trustedProxies, adminCookieSecure, host, port: Number(port), logLevel, dataDir: readDataDir(env), adminUsername, adminPassword, llmApiKey, telegramBotToken: env.TELEGRAM_BOT_TOKEN || undefined, vkBotToken: env.VK_BOT_TOKEN || undefined };
}
