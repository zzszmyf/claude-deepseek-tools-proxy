#!/usr/bin/env node
import fs from 'node:fs';
import { getConfig } from '../src/config.mjs';
import { DeepSeekToolsClient } from '../src/deepseek.mjs';
import { formatSearchResultsMarkdown } from '../src/anthropic.mjs';

function printHelp() {
  console.log(`Usage:
  ds-tool search <query> [--count 10] [--need-content] [--ori-question "..."] [--localization "..."] [--json]
  ds-tool fetch  <url>   [--max-chars 30000] [--json]
  ds-tool ocr    <file>  [--purpose text_recognition|rich_layout_recognition] [--json]

Examples:
  ds-tool search "DeepSeek API documentation" --count 5
  ds-tool fetch "https://api-docs.deepseek.com/zh-cn/"
  ds-tool ocr ./document.pdf --purpose text_recognition`);
}

function parseArgs(argv) {
  const positionals = [];
  const flags = {};

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (token.startsWith('--')) {
      const eq = token.indexOf('=');
      if (eq !== -1) {
        flags[token.slice(2, eq)] = token.slice(eq + 1);
      } else {
        const key = token.slice(2);
        const next = argv[i + 1];
        if (
          key === 'json' ||
          key === 'need-content' ||
          key === 'help' ||
          next === undefined ||
          next.startsWith('--')
        ) {
          flags[key] = true;
        } else {
          flags[key] = next;
          i += 1;
        }
      }
    } else if (token === '-h') {
      flags.help = true;
    } else if (token === '-n' && argv[i + 1]) {
      flags.count = argv[i + 1];
      i += 1;
    } else {
      positionals.push(token);
    }
  }

  return { positionals, flags };
}

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  if (!command || command === '-h' || command === '--help' || command === 'help') {
    printHelp();
    process.exit(0);
  }

  const { positionals, flags } = parseArgs(rest);
  if (flags.help) {
    printHelp();
    process.exit(0);
  }

  const config = getConfig();
  const client = new DeepSeekToolsClient(config);

  if (command === 'search') {
    const query = positionals.join(' ').trim();
    if (!query) {
      console.error('Error: missing <query> argument.\n');
      printHelp();
      process.exit(1);
    }

    const data = await client.search({
      query,
      count: flags.count !== undefined ? Number.parseInt(flags.count, 10) : undefined,
      ori_question: typeof flags['ori-question'] === 'string' ? flags['ori-question'] : null,
      localization: typeof flags.localization === 'string' ? flags.localization : undefined,
      need_content: Boolean(flags['need-content']),
    });

    if (flags.json) {
      console.log(JSON.stringify(data, null, 2));
      return;
    }

    console.log(formatSearchResultsMarkdown(query, data.results));
    if (flags['need-content']) {
      for (const r of data.results) {
        if (r.content) {
          console.log(`\n---\n## ${r.title || r.url}\nURL: ${r.url}\n\n${r.content}`);
        }
      }
    }
    return;
  }

  if (command === 'fetch') {
    const url = positionals[0];
    if (!url) {
      console.error('Error: missing <url> argument.\n');
      printHelp();
      process.exit(1);
    }

    const page = await client.fetchPage({ url });

    if (flags.json) {
      console.log(JSON.stringify(page, null, 2));
      return;
    }

    const maxChars =
      flags['max-chars'] !== undefined ? Number.parseInt(flags['max-chars'], 10) : 0;
    let content = page.content || '';
    let suffix = '';
    if (maxChars > 0 && content.length > maxChars) {
      content = content.slice(0, maxChars);
      suffix = `\n\n[Truncated at ${maxChars} characters]`;
    }

    if (page.title) {
      console.log(`# ${page.title}\n`);
    }
    console.log(content + suffix);
    return;
  }

  if (command === 'ocr') {
    const filePath = positionals[0];
    if (!filePath) {
      console.error('Error: missing <file> argument.\n');
      printHelp();
      process.exit(1);
    }
    if (!fs.existsSync(filePath)) {
      console.error(`Error: file not found: ${filePath}`);
      process.exit(1);
    }

    const purpose =
      typeof flags.purpose === 'string' ? flags.purpose : 'text_recognition';
    const result = await client.ocr({ filePath, purpose });

    if (flags.json) {
      console.log(JSON.stringify(result, null, 2));
      return;
    }

    const pages = Array.isArray(result.pages) ? result.pages : [];
    for (const page of pages) {
      console.log(`--- Page ${page.index + 1} (${page.finish_reason}) ---`);
      console.log(page.text || '');
      console.log('');
    }
    return;
  }

  console.error(`Error: unknown command "${command}".\n`);
  printHelp();
  process.exit(1);
}

main().catch((err) => {
  console.error(`Error: ${err.message}`);
  process.exit(1);
});
