import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createProxyServer } from '../src/server.mjs';
import {
  buildQueryWithDomainOperators,
  extractSearchQueryFromMessages,
  filterResultsByDomains,
} from '../src/anthropic.mjs';
import { truncateUnicode, validateFetchUrl } from '../src/deepseek.mjs';

async function startServer(fetchImpl, overrides = {}) {
  const { server } = createProxyServer(
    {
      PROXY_HOST: '127.0.0.1',
      PROXY_PORT: '0',
      UPSTREAM_BASE_URL: 'https://mock-anthropic.local',
      UPSTREAM_API_KEY: '',
      DEEPSEEK_BASE_URL: 'https://mock-deepseek.local',
      DEEPSEEK_API_KEY: 'sk-test-deepseek',
      DEBUG_LOG: 'false',
      ...overrides,
    },
    { fetchImpl }
  );

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

test('helper: truncateUnicode and validateFetchUrl', () => {
  assert.equal(truncateUnicode('  hello world  ', 5), 'hello');
  assert.equal(truncateUnicode('😀'.repeat(150), 128).length, 256); // 128 surrogate pairs
  assert.equal(validateFetchUrl('https://api-docs.deepseek.com/zh-cn/'), 'https://api-docs.deepseek.com/zh-cn/');
  assert.throws(() => validateFetchUrl('ftp://example.com'));
  assert.throws(() => validateFetchUrl('https://user:pass@example.com'));
});

test('helper: extractSearchQueryFromMessages and domain filtering', () => {
  const q = extractSearchQueryFromMessages([
    {
      role: 'user',
      content: [
        { type: 'text', text: '<system-reminder>ignore</system-reminder>\nPerform a web search for the query: DeepSeek API docs' },
      ],
    },
  ]);
  assert.equal(q, 'DeepSeek API docs');

  const withOps = buildQueryWithDomainOperators('DeepSeek', ['api-docs.deepseek.com'], ['spam.com']);
  assert.equal(withOps, 'DeepSeek site:api-docs.deepseek.com -site:spam.com');

  const filtered = filterResultsByDomains(
    [
      { url: 'https://api-docs.deepseek.com/a', title: 'ok' },
      { url: 'https://spam.com/b', title: 'bad' },
      { url: 'https://other.org/c', title: 'other' },
    ],
    ['deepseek.com'],
    ['spam.com']
  );
  assert.equal(filtered.length, 1);
  assert.equal(filtered[0].title, 'ok');
});

test('proxy: standalone WebSearch SSE & JSON intercept routes to DeepSeek', async () => {
  const calls = [];
  const mockFetch = async (url, init) => {
    calls.push({ url, init });
    if (url === 'https://mock-deepseek.local/v1/tools/search') {
      assert.equal(init.headers.Authorization, 'Bearer sk-test-deepseek');
      return new Response(
        JSON.stringify({
          results: [
            {
              rerank_score: 2.4,
              title: 'DeepSeek Docs',
              url: 'https://api-docs.deepseek.com/zh-cn/',
              snippet: 'Short snippet',
              summary: 'Detailed summary for model reading.',
              content: '',
              site_name: 'DeepSeek',
              site_icon: null,
              date: '2026-06-01T00:00:00+00:00',
              authority: 4,
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    throw new Error(`Unexpected upstream call: ${url}`);
  };

  const srv = await startServer(mockFetch);
  try {
    // 1. Non-streaming standalone WebSearch
    const resJson = await fetch(`${srv.baseUrl}/v1/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': 'sk-ant-client' },
      body: JSON.stringify({
        model: 'claude-sonnet-4-20250514',
        stream: false,
        tools: [{ type: 'web_search_20250305', name: 'web_search', max_uses: 5 }],
        messages: [{ role: 'user', content: 'Perform a web search for the query: DeepSeek API' }],
      }),
    });
    assert.equal(resJson.status, 200);
    const data = await resJson.json();
    assert.equal(data.content[0].type, 'server_tool_use');
    assert.equal(data.content[1].type, 'web_search_tool_result');
    assert.equal(data.content[1].content[0].url, 'https://api-docs.deepseek.com/zh-cn/');
    assert.equal(data.content[2].type, 'text');
    assert.match(data.content[2].text, /Detailed summary for model reading/);

    // 2. Streaming SSE standalone WebSearch
    const resSse = await fetch(`${srv.baseUrl}/v1/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'claude-sonnet-4-20250514',
        stream: true,
        tools: [{ type: 'web_search_20250305', name: 'web_search' }],
        messages: [{ role: 'user', content: 'Perform a web search for the query: DeepSeek API' }],
      }),
    });
    assert.equal(resSse.status, 200);
    assert.match(resSse.headers.get('content-type'), /text\/event-stream/);
    const sseText = await resSse.text();
    assert.match(sseText, /event: message_start/);
    assert.match(sseText, /"type":"server_tool_use"/);
    assert.match(sseText, /"type":"web_search_tool_result"/);
    assert.match(sseText, /event: message_stop/);
    assert.equal(calls.length, 2);
  } finally {
    await srv.close();
  }
});

test('proxy: mixed tools loop intercepts web_search and web_fetch', async () => {
  let upstreamRound = 0;
  const mockFetch = async (url, init) => {
    if (url === 'https://mock-anthropic.local/v1/messages') {
      upstreamRound += 1;
      const body = JSON.parse(init.body);
      if (upstreamRound === 1) {
        // Server tool definitions should have been converted to client function schemas
        assert.ok(body.tools.some((t) => t.name === 'web_search' && t.input_schema));
        assert.ok(body.tools.some((t) => t.name === 'web_fetch' && t.input_schema));
        return new Response(
          JSON.stringify({
            id: 'msg_round_1',
            type: 'message',
            role: 'assistant',
            model: body.model,
            stop_reason: 'tool_use',
            content: [
              { type: 'tool_use', id: 'toolu_1', name: 'web_fetch', input: { url: 'https://example.com' } },
            ],
            usage: { input_tokens: 10, output_tokens: 10 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      // Second round receives tool_result from DeepSeek fetch
      const lastMsg = body.messages[body.messages.length - 1];
      assert.equal(lastMsg.role, 'user');
      assert.match(lastMsg.content[0].content, /Example Title/);
      return new Response(
        JSON.stringify({
          id: 'msg_round_2',
          type: 'message',
          role: 'assistant',
          model: body.model,
          stop_reason: 'end_turn',
          content: [{ type: 'text', text: 'Final answer from fetched page.' }],
          usage: { input_tokens: 20, output_tokens: 12 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    if (url === 'https://mock-deepseek.local/v1/tools/fetch') {
      return new Response(
        JSON.stringify({ title: 'Example Title', content: 'Markdown body content.' }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    throw new Error(`Unexpected call: ${url}`);
  };

  const srv = await startServer(mockFetch);
  try {
    const res = await fetch(`${srv.baseUrl}/v1/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': 'sk-ant-main' },
      body: JSON.stringify({
        model: 'claude-sonnet-4-20250514',
        stream: false,
        tools: [
          { name: 'Read', input_schema: { type: 'object', properties: {} } },
          { type: 'web_search_20250305', name: 'web_search' },
          { type: 'web_fetch_20250910', name: 'web_fetch' },
        ],
        messages: [{ role: 'user', content: 'Fetch https://example.com' }],
      }),
    });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.content[0].text, 'Final answer from fetched page.');
    assert.equal(upstreamRound, 2);
  } finally {
    await srv.close();
  }
});

test('proxy: transparent passthrough + direct /tools/{search,fetch,ocr} endpoints', async () => {
  const mockFetch = async (url, init) => {
    if (url === 'https://mock-anthropic.local/v1/messages') {
      assert.equal(init.headers['x-api-key'], 'sk-ant-passthrough');
      return new Response(
        JSON.stringify({ id: 'msg_pass', type: 'message', role: 'assistant', content: [{ type: 'text', text: 'ok' }] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (url === 'https://mock-deepseek.local/v1/tools/fetch') {
      return new Response(
        JSON.stringify({ title: 'Hello', content: '# Hello' }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (url === 'https://mock-deepseek.local/v1/tools/ocr') {
      assert.equal(init.headers.Authorization, 'Bearer sk-test-deepseek');
      return new Response(
        JSON.stringify({
          id: 'ocr-123',
          object: 'ocr.result',
          created: 1762790000,
          purpose: 'text_recognition',
          page_count: 1,
          pages: [{ index: 0, text: 'Recognized text', finish_reason: 'stop' }],
          usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    throw new Error(`Unexpected call: ${url}`);
  };

  const srv = await startServer(mockFetch);
  const tmpFile = path.join(os.tmpdir(), `ocr-test-${Date.now()}.txt`);
  await fs.writeFile(tmpFile, 'dummy content', 'utf8');

  try {
    // Transparent /v1/messages passthrough
    const passRes = await fetch(`${srv.baseUrl}/v1/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': 'sk-ant-passthrough' },
      body: JSON.stringify({ model: 'claude-sonnet-4-20250514', messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(passRes.status, 200);
    assert.equal((await passRes.json()).id, 'msg_pass');

    // Direct /tools/fetch
    const fetchRes = await fetch(`${srv.baseUrl}/tools/fetch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'https://example.com' }),
    });
    assert.equal((await fetchRes.json()).title, 'Hello');

    // Direct /tools/ocr (JSON file_path helper)
    const ocrRes = await fetch(`${srv.baseUrl}/tools/ocr`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ file_path: tmpFile, purpose: 'text_recognition' }),
    });
    const ocrData = await ocrRes.json();
    assert.equal(ocrData.pages[0].text, 'Recognized text');
  } finally {
    await fs.rm(tmpFile, { force: true });
    await srv.close();
  }
});
