import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PROJECT_ROOT = path.resolve(__dirname, '..');

function parseEnvFile(content) {
  const parsed = {};
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIndex = line.indexOf('=');
    if (eqIndex <= 0) continue;
    const key = line.slice(0, eqIndex).trim();
    let value = line.slice(eqIndex + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    parsed[key] = value;
  }
  return parsed;
}

export function loadEnv(envPath = path.join(PROJECT_ROOT, '.env')) {
  if (!fs.existsSync(envPath)) return;
  const content = fs.readFileSync(envPath, 'utf8');
  const vars = parseEnvFile(content);
  for (const [k, v] of Object.entries(vars)) {
    if (process.env[k] === undefined) {
      process.env[k] = v;
    }
  }
}

export function getConfig(overrides = {}) {
  loadEnv();
  const env = { ...process.env, ...overrides };

  const stripTrailingSlash = (url) => String(url || '').replace(/\/+$/, '');
  const toBool = (val, fallback = false) => {
    if (val === undefined || val === '') return fallback;
    return ['1', 'true', 'yes', 'on'].includes(String(val).toLowerCase());
  };
  const toInt = (val, fallback) => {
    const n = Number.parseInt(val, 10);
    return Number.isFinite(n) ? n : fallback;
  };

  return {
    proxyHost: env.PROXY_HOST || '127.0.0.1',
    proxyPort: toInt(env.PROXY_PORT, 8787),
    upstreamBaseUrl: stripTrailingSlash(env.UPSTREAM_BASE_URL || 'https://api.anthropic.com'),
    upstreamApiKey: env.UPSTREAM_API_KEY || '',
    deepseekBaseUrl: stripTrailingSlash(env.DEEPSEEK_BASE_URL || 'https://api.deepseek.com'),
    deepseekApiKey: env.DEEPSEEK_API_KEY || '',
    deepseekSearchCount: Math.min(50, Math.max(1, toInt(env.DEEPSEEK_SEARCH_COUNT, 10))),
    deepseekSearchNeedContent: toBool(env.DEEPSEEK_SEARCH_NEED_CONTENT, false),
    deepseekSearchLocalization: env.DEEPSEEK_SEARCH_LOCALIZATION || '',
    debugLog: toBool(env.DEBUG_LOG, true),
  };
}

export function maskSecret(secret) {
  if (!secret) return '(unset)';
  if (secret.length <= 10) return '***';
  return `${secret.slice(0, 6)}...${secret.slice(-4)}`;
}
