#!/usr/bin/env node
/**
 * Claude Code PreToolUse Hook:
 * Intercepts built-in WebFetch (and optionally WebSearch) and routes them
 * through the local claude-deepseek-tools-proxy (or directly to DeepSeek Tools API
 * if the local proxy is not running).
 */
import { getConfig } from '../src/config.mjs';
import { DeepSeekToolsClient } from '../src/deepseek.mjs';
import {
  buildQueryWithDomainOperators,
  filterResultsByDomains,
  formatSearchResultsMarkdown,
} from '../src/anthropic.mjs';

const MAX_FETCH_CHARS = Number.parseInt(process.env.WEBFETCH_MAX_CHARS || '30000', 10);

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function callProxyOrDirect(config, endpoint, payload, fallbackFn) {
  if (process.env.HOOK_DIRECT === '1') {
    return fallbackFn();
  }
  const proxyBase = `http://${config.proxyHost}:${config.proxyPort}`;
  try {
    const res = await fetch(`${proxyBase}${endpoint}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(60_000),
    });
    const data = await res.json();
    if (!res.ok) {
      throw new Error(data?.error?.message || `Proxy returned ${res.status}`);
    }
    return data;
  } catch (proxyErr) {
    // Fallback to direct DeepSeek Tools API when local proxy is not running
    if (proxyErr?.cause?.code === 'ECONNREFUSED' || proxyErr?.code === 'ECONNREFUSED') {
      return fallbackFn();
    }
    throw proxyErr;
  }
}

async function main() {
  const raw = await readStdin();
  if (!raw.trim()) {
    process.exit(0);
  }

  let input;
  try {
    input = JSON.parse(raw);
  } catch {
    process.exit(0);
  }

  const toolName = input.tool_name;
  const toolInput = input.tool_input || {};
  const config = getConfig();
  const client = new DeepSeekToolsClient(config);

  if (toolName === 'WebFetch') {
    const url = toolInput.url;
    const prompt = toolInput.prompt || '';
    if (!url) {
      process.exit(0);
    }

    try {
      const page = await callProxyOrDirect(config, '/tools/fetch', { url }, () =>
        client.fetchPage({ url })
      );

      let content = page.content || '';
      let truncatedNote = '';
      if (content.length > MAX_FETCH_CHARS) {
        content = content.slice(0, MAX_FETCH_CHARS);
        truncatedNote = `\n\n[Truncated at ${MAX_FETCH_CHARS} characters]`;
      }

      const output = [
        `Fetched via DeepSeek Tools API (/v1/tools/fetch). Do NOT retry WebFetch for this URL.`,
        `URL: ${url}`,
        page.title ? `Title: ${page.title}` : '',
        prompt ? `Requested prompt: ${prompt}` : '',
        '',
        content + truncatedNote,
      ]
        .filter(Boolean)
        .join('\n');

      // Exit code 2 blocks native local Axios fetch and delivers the fetched markdown to Claude
      process.stderr.write(output + '\n');
      process.exit(2);
    } catch (err) {
      // On error, allow native WebFetch to proceed as fallback unless strict mode is enabled
      if (process.env.WEBFETCH_STRICT === '1') {
        process.stderr.write(`DeepSeek WebFetch failed: ${err.message}\n`);
        process.exit(2);
      }
      process.exit(0);
    }
  }

  if (toolName === 'WebSearch' && process.env.HOOK_INTERCEPT_WEBSEARCH === '1') {
    const rawQuery = toolInput.query;
    if (!rawQuery) process.exit(0);

    const allowedDomains = toolInput.allowed_domains || [];
    const blockedDomains = toolInput.blocked_domains || [];
    const query = buildQueryWithDomainOperators(rawQuery, allowedDomains, blockedDomains);

    try {
      const data = await callProxyOrDirect(
        config,
        '/tools/search',
        { query, ori_question: rawQuery },
        () => client.search({ query, ori_question: rawQuery })
      );
      const filtered = filterResultsByDomains(data.results || [], allowedDomains, blockedDomains);
      const formatted = formatSearchResultsMarkdown(query, filtered);
      process.stderr.write(
        `Searched via DeepSeek Tools API (/v1/tools/search). Do NOT retry WebSearch for this query.\n\n${formatted}\n`
      );
      process.exit(2);
    } catch {
      process.exit(0);
    }
  }

  process.exit(0);
}

main().catch(() => process.exit(0));
