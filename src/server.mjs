import http from 'node:http';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { getConfig, maskSecret } from './config.mjs';
import { DeepSeekToolsClient } from './deepseek.mjs';
import {
  buildClientToolSchemasForInterception,
  buildQueryWithDomainOperators,
  buildStandaloneWebSearchMessage,
  extractSearchQueryFromMessages,
  filterResultsByDomains,
  formatSearchResultsMarkdown,
  inspectServerWebTools,
  writeAnthropicMessageSSE,
} from './anthropic.mjs';

const HOP_BY_HOP_REQUEST_HEADERS = new Set([
  'host',
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'content-length',
]);

const STRIP_RESPONSE_HEADERS = new Set([
  'connection',
  'keep-alive',
  'transfer-encoding',
  'content-encoding',
  'content-length',
]);

async function readRawBody(req) {
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks);
}

function sendJson(res, statusCode, data) {
  const payload = Buffer.from(JSON.stringify(data), 'utf8');
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(payload.length),
  });
  res.end(payload);
}

function buildUpstreamHeaders(incomingHeaders, config, { dropAcceptEncoding = false } = {}) {
  const headers = {};
  for (const [key, value] of Object.entries(incomingHeaders)) {
    const lower = key.toLowerCase();
    if (HOP_BY_HOP_REQUEST_HEADERS.has(lower)) continue;
    if (dropAcceptEncoding && lower === 'accept-encoding') continue;
    if (value !== undefined) {
      headers[lower] = Array.isArray(value) ? value.join(', ') : value;
    }
  }
  if (config.upstreamApiKey) {
    headers['x-api-key'] = config.upstreamApiKey;
    delete headers.authorization;
  }
  return headers;
}

function logDebug(config, ...args) {
  if (config.debugLog) {
    const ts = new Date().toISOString();
    console.log(`[${ts}]`, ...args);
  }
}

export function createProxyServer(overrides = {}, { fetchImpl = globalThis.fetch } = {}) {
  const config = getConfig(overrides);
  const deepseek = new DeepSeekToolsClient(config, fetchImpl);

  async function forwardTransparent(req, res, rawBody) {
    const targetUrl = `${config.upstreamBaseUrl}${req.url}`;
    const headers = buildUpstreamHeaders(req.headers, config);

    logDebug(config, `PROXY ${req.method} ${req.url} -> ${targetUrl}`);

    const upstreamRes = await fetchImpl(targetUrl, {
      method: req.method,
      headers,
      body: req.method === 'GET' || req.method === 'HEAD' ? undefined : rawBody,
    });

    const responseHeaders = {};
    upstreamRes.headers.forEach((value, key) => {
      if (!STRIP_RESPONSE_HEADERS.has(key.toLowerCase())) {
        responseHeaders[key] = value;
      }
    });

    res.writeHead(upstreamRes.status, responseHeaders);

    if (!upstreamRes.body) {
      res.end();
      return;
    }

    const nodeStream = Readable.fromWeb(upstreamRes.body);
    nodeStream.on('error', (err) => {
      logDebug(config, 'Upstream stream error:', err.message);
      if (!res.writableEnded) res.end();
    });
    nodeStream.pipe(res);
  }

  async function handleStandaloneWebSearch(res, body, searchTool) {
    const rawQuery = extractSearchQueryFromMessages(body.messages);
    const allowedDomains = searchTool?.allowed_domains || [];
    const blockedDomains = searchTool?.blocked_domains || [];
    const finalQuery = buildQueryWithDomainOperators(rawQuery, allowedDomains, blockedDomains);

    logDebug(config, `INTERCEPT WebSearch -> DeepSeek /v1/tools/search query="${finalQuery}"`);

    const searchData = await deepseek.search({
      query: finalQuery,
      ori_question: rawQuery || null,
    });

    const filteredResults = filterResultsByDomains(
      searchData.results,
      allowedDomains,
      blockedDomains
    );

    const syntheticMessage = buildStandaloneWebSearchMessage({
      model: body.model,
      query: finalQuery,
      results: filteredResults,
    });

    if (body.stream) {
      writeAnthropicMessageSSE(res, syntheticMessage);
    } else {
      sendJson(res, 200, syntheticMessage);
    }
  }

  async function handleMixedWebToolsLoop(req, res, body, inspection) {
    const targetUrl = `${config.upstreamBaseUrl}${req.url}`;
    const headers = buildUpstreamHeaders(req.headers, config, { dropAcceptEncoding: true });
    headers['content-type'] = 'application/json';

    const replacedTools = [
      ...inspection.otherTools,
      ...buildClientToolSchemasForInterception({
        hasWebSearch: inspection.hasWebSearch,
        hasWebFetch: inspection.hasWebFetch,
      }),
    ];

    const workingMessages = Array.isArray(body.messages) ? [...body.messages] : [];
    const maxRounds = Math.min(8, Math.max(1, inspection.searchTool?.max_uses ?? 5));
    let lastUpstreamMessage = null;

    for (let round = 0; round < maxRounds; round += 1) {
      const upstreamPayload = {
        ...body,
        stream: false,
        tools: replacedTools,
        messages: workingMessages,
      };

      logDebug(config, `INTERCEPT MixedLoop round=${round + 1} -> ${targetUrl}`);

      const upstreamRes = await fetchImpl(targetUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify(upstreamPayload),
      });

      const responseText = await upstreamRes.text();
      if (!upstreamRes.ok) {
        res.writeHead(upstreamRes.status, {
          'Content-Type': upstreamRes.headers.get('content-type') || 'application/json',
        });
        res.end(responseText);
        return;
      }

      lastUpstreamMessage = JSON.parse(responseText);
      const contentBlocks = Array.isArray(lastUpstreamMessage.content)
        ? lastUpstreamMessage.content
        : [];
      const webToolUses = contentBlocks.filter(
        (b) => b.type === 'tool_use' && (b.name === 'web_search' || b.name === 'web_fetch')
      );
      const otherToolUses = contentBlocks.filter(
        (b) => b.type === 'tool_use' && b.name !== 'web_search' && b.name !== 'web_fetch'
      );

      if (webToolUses.length === 0 || otherToolUses.length > 0) {
        break;
      }

      const toolResults = [];
      for (const toolUse of webToolUses) {
        try {
          if (toolUse.name === 'web_search') {
            const rawQuery = toolUse.input?.query || '';
            const query = buildQueryWithDomainOperators(
              rawQuery,
              inspection.searchTool?.allowed_domains,
              inspection.searchTool?.blocked_domains
            );
            logDebug(config, `  -> DeepSeek search query="${query}"`);
            const data = await deepseek.search({
              query,
              count: toolUse.input?.count,
              ori_question: rawQuery || null,
            });
            const filtered = filterResultsByDomains(
              data.results,
              inspection.searchTool?.allowed_domains,
              inspection.searchTool?.blocked_domains
            );
            toolResults.push({
              type: 'tool_result',
              tool_use_id: toolUse.id,
              content: formatSearchResultsMarkdown(query, filtered),
            });
          } else if (toolUse.name === 'web_fetch') {
            const url = toolUse.input?.url || '';
            logDebug(config, `  -> DeepSeek fetch url="${url}"`);
            const page = await deepseek.fetchPage({ url });
            const formatted = page.title
              ? `# ${page.title}\n\n${page.content}`
              : page.content;
            toolResults.push({
              type: 'tool_result',
              tool_use_id: toolUse.id,
              content: formatted || '(Empty page content)',
            });
          }
        } catch (err) {
          toolResults.push({
            type: 'tool_result',
            tool_use_id: toolUse.id,
            is_error: true,
            content: `Tool execution failed: ${err.message}`,
          });
        }
      }

      workingMessages.push({ role: 'assistant', content: contentBlocks });
      workingMessages.push({ role: 'user', content: toolResults });
    }

    if (body.stream) {
      writeAnthropicMessageSSE(res, lastUpstreamMessage);
    } else {
      sendJson(res, 200, lastUpstreamMessage);
    }
  }

  async function handleToolsOcr(req, res, rawBody) {
    const contentType = String(req.headers['content-type'] || '');

    if (contentType.toLowerCase().includes('multipart/form-data')) {
      logDebug(config, 'TOOLS POST /tools/ocr (multipart passthrough -> DeepSeek)');
      const upstreamRes = await fetchImpl(`${config.deepseekBaseUrl}/v1/tools/ocr`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${config.deepseekApiKey}`,
          'Content-Type': contentType,
        },
        body: rawBody,
        signal: AbortSignal.timeout(300_000),
      });
      const text = await upstreamRes.text();
      res.writeHead(upstreamRes.status, {
        'Content-Type': upstreamRes.headers.get('content-type') || 'application/json',
      });
      res.end(text);
      return;
    }

    // JSON helper mode: { file_path, purpose }
    const payload = JSON.parse(rawBody.toString('utf8') || '{}');
    logDebug(config, `TOOLS POST /tools/ocr file_path="${payload.file_path}"`);
    const result = await deepseek.ocr({
      filePath: payload.file_path,
      filename: payload.filename,
      purpose: payload.purpose || 'text_recognition',
    });
    sendJson(res, 200, result);
  }

  const server = http.createServer(async (req, res) => {
    try {
      const parsedUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
      const pathname = parsedUrl.pathname;

      if (req.method === 'GET' && pathname === '/health') {
        sendJson(res, 200, {
          status: 'ok',
          upstreamBaseUrl: config.upstreamBaseUrl,
          upstreamApiKeyConfigured: Boolean(config.upstreamApiKey),
          deepseekBaseUrl: config.deepseekBaseUrl,
          deepseekApiKey: maskSecret(config.deepseekApiKey),
          endpoints: {
            anthropicProxy: '/v1/messages',
            search: '/tools/search',
            fetch: '/tools/fetch',
            ocr: '/tools/ocr',
          },
        });
        return;
      }

      const rawBody =
        req.method === 'GET' || req.method === 'HEAD' ? Buffer.alloc(0) : await readRawBody(req);

      // Direct local endpoints for DeepSeek Tools (auto-inject DEEPSEEK_API_KEY)
      if (req.method === 'POST' && (pathname === '/tools/search' || pathname === '/v1/tools/search')) {
        const payload = JSON.parse(rawBody.toString('utf8') || '{}');
        logDebug(config, `TOOLS POST ${pathname} query="${payload.query || ''}"`);
        const data = await deepseek.search(payload);
        sendJson(res, 200, data);
        return;
      }

      if (req.method === 'POST' && (pathname === '/tools/fetch' || pathname === '/v1/tools/fetch')) {
        const payload = JSON.parse(rawBody.toString('utf8') || '{}');
        logDebug(config, `TOOLS POST ${pathname} url="${payload.url || ''}"`);
        const data = await deepseek.fetchPage(payload);
        sendJson(res, 200, data);
        return;
      }

      if (req.method === 'POST' && (pathname === '/tools/ocr' || pathname === '/v1/tools/ocr')) {
        await handleToolsOcr(req, res, rawBody);
        return;
      }

      // Anthropic Messages API interception
      if (req.method === 'POST' && pathname === '/v1/messages') {
        let body = null;
        try {
          body = JSON.parse(rawBody.toString('utf8'));
        } catch {
          await forwardTransparent(req, res, rawBody);
          return;
        }

        const inspection = inspectServerWebTools(body);

        if (inspection.isStandaloneWebSearch) {
          await handleStandaloneWebSearch(res, body, inspection.searchTool);
          return;
        }

        if (inspection.hasWebSearch || inspection.hasWebFetch) {
          await handleMixedWebToolsLoop(req, res, body, inspection);
          return;
        }
      }

      // Default: transparent proxy to upstream Anthropic / relay
      await forwardTransparent(req, res, rawBody);
    } catch (err) {
      logDebug(config, 'Request error:', err);
      const status = Number.isInteger(err.status) && err.status >= 400 ? err.status : 500;
      if (!res.headersSent) {
        sendJson(res, status, {
          type: 'error',
          error: {
            type: 'api_error',
            message: err.message || 'Internal proxy error',
          },
        });
      } else if (!res.writableEnded) {
        res.end();
      }
    }
  });

  return { server, config, deepseek };
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const { server, config } = createProxyServer();
  server.listen(config.proxyPort, config.proxyHost, () => {
    console.log(
      `claude-deepseek-tools-proxy listening on http://${config.proxyHost}:${config.proxyPort}`
    );
    console.log(`  Upstream Anthropic : ${config.upstreamBaseUrl}`);
    console.log(
      `  DeepSeek Tools API : ${config.deepseekBaseUrl} (key: ${maskSecret(config.deepseekApiKey)})`
    );
    console.log(`  Local Endpoints    : /v1/messages, /tools/search, /tools/fetch, /tools/ocr, /health`);
  });
}
