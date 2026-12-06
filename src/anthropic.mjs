import crypto from 'node:crypto';
import { truncateUnicode } from './deepseek.mjs';

export function isWebSearchServerTool(tool) {
  if (!tool || typeof tool !== 'object') return false;
  if (typeof tool.type === 'string' && tool.type.startsWith('web_search')) return true;
  if (tool.name === 'web_search' && !tool.input_schema) return true;
  return false;
}

export function isWebFetchServerTool(tool) {
  if (!tool || typeof tool !== 'object') return false;
  if (typeof tool.type === 'string' && tool.type.startsWith('web_fetch')) return true;
  if (tool.name === 'web_fetch' && !tool.input_schema) return true;
  return false;
}

export function inspectServerWebTools(body) {
  const tools = Array.isArray(body?.tools) ? body.tools : [];
  const searchTools = tools.filter(isWebSearchServerTool);
  const fetchTools = tools.filter(isWebFetchServerTool);
  const otherTools = tools.filter((t) => !isWebSearchServerTool(t) && !isWebFetchServerTool(t));

  return {
    hasWebSearch: searchTools.length > 0,
    hasWebFetch: fetchTools.length > 0,
    isStandaloneWebSearch: searchTools.length > 0 && fetchTools.length === 0 && otherTools.length === 0,
    searchTool: searchTools[0] || null,
    fetchTool: fetchTools[0] || null,
    otherTools,
  };
}

function extractTextFromMessageContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n');
}

export function extractSearchQueryFromMessages(messages = []) {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (msg?.role !== 'user') continue;
    let text = extractTextFromMessageContent(msg.content);
    text = text.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, '').trim();
    if (!text) continue;

    // Match Claude Code's built-in WebSearch sub-request prompt
    const match = text.match(/Perform a web search for the query:\s*(.+)/i);
    if (match && match[1]) {
      const firstLine = match[1].split(/\r?\n/)[0].trim();
      return firstLine.replace(/^["']|["']$/g, '').trim();
    }

    return text.split(/\r?\n/)[0].trim();
  }
  return '';
}

export function buildQueryWithDomainOperators(baseQuery, allowedDomains = [], blockedDomains = []) {
  let query = String(baseQuery || '').trim();
  const cleanAllowed = (Array.isArray(allowedDomains) ? allowedDomains : [])
    .map((d) => String(d).trim().toLowerCase())
    .filter(Boolean);
  const cleanBlocked = (Array.isArray(blockedDomains) ? blockedDomains : [])
    .map((d) => String(d).trim().toLowerCase())
    .filter(Boolean);

  // Only append site: / -site: if it fits cleanly within DeepSeek's 128-char query limit
  const operators = [];
  if (cleanAllowed.length === 1) {
    operators.push(`site:${cleanAllowed[0]}`);
  }
  for (const domain of cleanBlocked.slice(0, 3)) {
    operators.push(`-site:${domain}`);
  }

  for (const op of operators) {
    const candidate = `${query} ${op}`.trim();
    if (Array.from(candidate).length <= 128) {
      query = candidate;
    }
  }

  return truncateUnicode(query, 128);
}

function hostMatchesDomain(hostname, domain) {
  const h = hostname.toLowerCase();
  const d = domain.toLowerCase().replace(/^\.+/, '');
  return h === d || h.endsWith(`.${d}`);
}

export function filterResultsByDomains(results, allowedDomains = [], blockedDomains = []) {
  const cleanAllowed = (Array.isArray(allowedDomains) ? allowedDomains : [])
    .map((d) => String(d).trim().toLowerCase())
    .filter(Boolean);
  const cleanBlocked = (Array.isArray(blockedDomains) ? blockedDomains : [])
    .map((d) => String(d).trim().toLowerCase())
    .filter(Boolean);

  if (cleanAllowed.length === 0 && cleanBlocked.length === 0) {
    return results;
  }

  return results.filter((item) => {
    let hostname = '';
    try {
      hostname = new URL(item.url).hostname.toLowerCase();
    } catch {
      return cleanAllowed.length === 0;
    }
    if (cleanAllowed.length > 0 && !cleanAllowed.some((d) => hostMatchesDomain(hostname, d))) {
      return false;
    }
    if (cleanBlocked.some((d) => hostMatchesDomain(hostname, d))) {
      return false;
    }
    return true;
  });
}

export function formatSearchResultsMarkdown(query, results) {
  if (!results || results.length === 0) {
    return `No web search results found for "${query}".`;
  }

  const lines = [`Web search results for "${query}":`, ''];
  results.forEach((r, idx) => {
    const title = r.title || '(Untitled)';
    const url = r.url || '';
    const metaParts = [];
    if (r.site_name) metaParts.push(r.site_name);
    if (r.date) metaParts.push(String(r.date).slice(0, 10));
    const meta = metaParts.length > 0 ? ` (${metaParts.join(' | ')})` : '';
    const body = r.summary || r.snippet || '';

    lines.push(`${idx + 1}. [${title}](${url})${meta}`);
    if (body) {
      lines.push(`   ${body.replace(/\s+/g, ' ').trim()}`);
    }
    lines.push('');
  });

  lines.push('Sources:');
  results.forEach((r) => {
    if (r.url) {
      lines.push(`- [${r.title || r.url}](${r.url})`);
    }
  });

  return lines.join('\n');
}

export function buildStandaloneWebSearchMessage({ model, query, results }) {
  const idSuffix = crypto.randomBytes(12).toString('hex');
  const toolUseId = `srvtoolu_${idSuffix}`;
  const formattedText = formatSearchResultsMarkdown(query, results);

  const searchResultBlocks = results.map((r) => ({
    type: 'web_search_result',
    url: r.url || '',
    title: r.title || '',
    encrypted_content: Buffer.from(
      JSON.stringify({
        url: r.url || '',
        title: r.title || '',
        summary: r.summary || r.snippet || '',
      }),
      'utf8'
    ).toString('base64'),
    page_age: r.date || null,
  }));

  const approxOutputTokens = Math.max(16, Math.ceil(formattedText.length / 4));

  return {
    id: `msg_ds_${idSuffix}`,
    type: 'message',
    role: 'assistant',
    model: model || 'claude-sonnet-4-20250514',
    content: [
      {
        type: 'server_tool_use',
        id: toolUseId,
        name: 'web_search',
        input: { query },
      },
      {
        type: 'web_search_tool_result',
        tool_use_id: toolUseId,
        content: searchResultBlocks,
      },
      {
        type: 'text',
        text: formattedText,
      },
    ],
    stop_reason: 'end_turn',
    stop_sequence: null,
    usage: {
      input_tokens: Math.max(16, Math.ceil(query.length / 2)),
      output_tokens: approxOutputTokens,
      server_tool_use: {
        web_search_requests: 1,
      },
    },
  };
}

function sseEvent(eventName, data) {
  return `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
}

export function writeAnthropicMessageSSE(res, message) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
  });

  const startMessage = {
    ...message,
    content: [],
    stop_reason: null,
    stop_sequence: null,
    usage: {
      input_tokens: message.usage?.input_tokens ?? 0,
      output_tokens: 1,
    },
  };
  res.write(sseEvent('message_start', { type: 'message_start', message: startMessage }));

  const blocks = Array.isArray(message.content) ? message.content : [];
  blocks.forEach((block, index) => {
    if (block.type === 'server_tool_use' || block.type === 'tool_use') {
      res.write(
        sseEvent('content_block_start', {
          type: 'content_block_start',
          index,
          content_block: {
            type: block.type,
            id: block.id,
            name: block.name,
            input: {},
          },
        })
      );
      res.write(
        sseEvent('content_block_delta', {
          type: 'content_block_delta',
          index,
          delta: {
            type: 'input_json_delta',
            partial_json: JSON.stringify(block.input ?? {}),
          },
        })
      );
      res.write(sseEvent('content_block_stop', { type: 'content_block_stop', index }));
    } else if (block.type === 'text') {
      res.write(
        sseEvent('content_block_start', {
          type: 'content_block_start',
          index,
          content_block: { type: 'text', text: '' },
        })
      );
      const text = block.text || '';
      const chunkSize = 512;
      for (let pos = 0; pos < text.length; pos += chunkSize) {
        res.write(
          sseEvent('content_block_delta', {
            type: 'content_block_delta',
            index,
            delta: { type: 'text_delta', text: text.slice(pos, pos + chunkSize) },
          })
        );
      }
      res.write(sseEvent('content_block_stop', { type: 'content_block_stop', index }));
    } else {
      res.write(
        sseEvent('content_block_start', {
          type: 'content_block_start',
          index,
          content_block: block,
        })
      );
      res.write(sseEvent('content_block_stop', { type: 'content_block_stop', index }));
    }
  });

  res.write(
    sseEvent('message_delta', {
      type: 'message_delta',
      delta: {
        stop_reason: message.stop_reason ?? 'end_turn',
        stop_sequence: message.stop_sequence ?? null,
      },
      usage: message.usage ?? { output_tokens: 0 },
    })
  );
  res.write(sseEvent('message_stop', { type: 'message_stop' }));
  res.end();
}

export function buildClientToolSchemasForInterception({ hasWebSearch, hasWebFetch }) {
  const schemas = [];
  if (hasWebSearch) {
    schemas.push({
      name: 'web_search',
      description: 'Search the web for up-to-date information using DeepSeek Web Search.',
      input_schema: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description: 'Search query (1-128 chars). Supports site: and -site: operators.',
          },
          count: {
            type: 'integer',
            description: 'Number of results to return (1-50).',
          },
        },
        required: ['query'],
      },
    });
  }
  if (hasWebFetch) {
    schemas.push({
      name: 'web_fetch',
      description: 'Fetch a webpage URL and return its title and Markdown content.',
      input_schema: {
        type: 'object',
        properties: {
          url: {
            type: 'string',
            description: 'The HTTP/HTTPS URL to fetch.',
          },
        },
        required: ['url'],
      },
    });
  }
  return schemas;
}
