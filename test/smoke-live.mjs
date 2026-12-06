import { createProxyServer } from '../src/server.mjs';

async function main() {
  const { server } = createProxyServer({ PROXY_PORT: '0', DEBUG_LOG: 'false' });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const health = await fetch(`${baseUrl}/health`).then((r) => r.json());
    console.log('1. /health:', JSON.stringify(health));

    const searchRes = await fetch(`${baseUrl}/tools/search`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: 'DeepSeek API documentation', count: 1, need_content: false }),
    });
    const searchData = await searchRes.json();
    console.log('2. /tools/search status:', searchRes.status, 'results:', searchData.results?.length ?? 0);
    if (searchData.results?.[0]) {
      console.log('   top result:', searchData.results[0].title, '->', searchData.results[0].url);
    } else {
      console.log('   body:', JSON.stringify(searchData).slice(0, 300));
    }

    const fetchRes = await fetch(`${baseUrl}/tools/fetch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'https://api-docs.deepseek.com/zh-cn/' }),
    });
    const fetchData = await fetchRes.json();
    console.log(
      '3. /tools/fetch status:',
      fetchRes.status,
      'title:',
      fetchData.title,
      'contentChars:',
      fetchData.content?.length ?? 0
    );

    const sseRes = await fetch(`${baseUrl}/v1/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'claude-sonnet-4-20250514',
        stream: true,
        tools: [{ type: 'web_search_20250305', name: 'web_search' }],
        messages: [{ role: 'user', content: 'Perform a web search for the query: DeepSeek API' }],
      }),
    });
    const sseText = await sseRes.text();
    console.log(
      '4. /v1/messages (WebSearch SSE) status:',
      sseRes.status,
      'hasResultBlock:',
      sseText.includes('web_search_tool_result'),
      'hasStop:',
      sseText.includes('message_stop')
    );
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
