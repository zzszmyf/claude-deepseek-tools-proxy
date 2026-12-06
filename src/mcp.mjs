#!/usr/bin/env node
/**
 * Zero-dependency MCP stdio server exposing DeepSeek Tools API:
 * - deepseek_search (/v1/tools/search)
 * - deepseek_fetch  (/v1/tools/fetch)
 * - deepseek_ocr    (/v1/tools/ocr)
 */
import readline from 'node:readline';
import { getConfig } from './config.mjs';
import { DeepSeekToolsClient } from './deepseek.mjs';
import { formatSearchResultsMarkdown } from './anthropic.mjs';

const config = getConfig();
const client = new DeepSeekToolsClient(config);

const TOOLS = [
  {
    name: 'deepseek_search',
    description:
      'Search the web via DeepSeek /v1/tools/search. Supports site:, -site:, and quoted queries (1-128 Unicode chars).',
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Search query (1-128 Unicode chars, non-whitespace).',
        },
        count: {
          type: 'integer',
          description: 'Number of results (1-50, default 10).',
        },
        ori_question: {
          type: 'string',
          description: 'Original user question (optional, 1-128 chars).',
        },
        localization: {
          type: 'string',
          description: 'Optional IP address for localized search results.',
        },
        need_content: {
          type: 'boolean',
          description: 'Whether to include full page content (default false).',
        },
      },
      required: ['query'],
    },
  },
  {
    name: 'deepseek_fetch',
    description:
      'Fetch a webpage via DeepSeek /v1/tools/fetch and return its page title and Markdown content.',
    inputSchema: {
      type: 'object',
      properties: {
        url: {
          type: 'string',
          description: 'HTTP/HTTPS URL to fetch (max 8192 chars, no credentials).',
        },
      },
      required: ['url'],
    },
  },
  {
    name: 'deepseek_ocr',
    description:
      'Recognize text in a local PDF, Word, PowerPoint, or image file via DeepSeek /v1/tools/ocr.',
    inputSchema: {
      type: 'object',
      properties: {
        file_path: {
          type: 'string',
          description: 'Absolute path to the local document or image file.',
        },
        purpose: {
          type: 'string',
          enum: ['text_recognition', 'rich_layout_recognition'],
          description: 'Recognition mode (default: text_recognition).',
        },
      },
      required: ['file_path'],
    },
  },
];

function send(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

async function handleToolCall(name, args = {}) {
  if (name === 'deepseek_search') {
    const data = await client.search({
      query: args.query,
      count: args.count,
      ori_question: args.ori_question ?? null,
      localization: args.localization,
      need_content: args.need_content,
    });
    const text = formatSearchResultsMarkdown(args.query, data.results || []);
    return {
      content: [{ type: 'text', text }],
    };
  }

  if (name === 'deepseek_fetch') {
    const page = await client.fetchPage({ url: args.url });
    const text = page.title ? `# ${page.title}\n\n${page.content}` : page.content;
    return {
      content: [{ type: 'text', text: text || '(Empty page content)' }],
    };
  }

  if (name === 'deepseek_ocr') {
    const result = await client.ocr({
      filePath: args.file_path,
      purpose: args.purpose || 'text_recognition',
    });
    const pagesText = (result.pages || [])
      .map((p) => `--- Page ${p.index + 1} (${p.finish_reason}) ---\n${p.text}`)
      .join('\n\n');
    return {
      content: [
        {
          type: 'text',
          text: pagesText || JSON.stringify(result, null, 2),
        },
      ],
    };
  }

  throw new Error(`Unknown tool: ${name}`);
}

const rl = readline.createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
});

rl.on('line', async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;

  let req;
  try {
    req = JSON.parse(trimmed);
  } catch {
    return;
  }

  const { id, method, params } = req;

  // Notifications have no id and expect no reply
  if (id === undefined || id === null) {
    return;
  }

  try {
    if (method === 'initialize') {
      send({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: params?.protocolVersion || '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: {
            name: 'claude-deepseek-tools-proxy',
            version: '1.0.0',
          },
        },
      });
      return;
    }

    if (method === 'ping') {
      send({ jsonrpc: '2.0', id, result: {} });
      return;
    }

    if (method === 'tools/list') {
      send({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
      return;
    }

    if (method === 'tools/call') {
      try {
        const result = await handleToolCall(params?.name, params?.arguments);
        send({ jsonrpc: '2.0', id, result });
      } catch (toolErr) {
        send({
          jsonrpc: '2.0',
          id,
          result: {
            isError: true,
            content: [{ type: 'text', text: `Error: ${toolErr.message}` }],
          },
        });
      }
      return;
    }

    send({
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    });
  } catch (err) {
    send({
      jsonrpc: '2.0',
      id,
      error: { code: -32603, message: err.message || 'Internal error' },
    });
  }
});
