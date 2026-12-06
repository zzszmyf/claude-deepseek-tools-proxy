---
name: deepseek-tools
description: Search the web, fetch webpages as clean Markdown, and run OCR on PDF/Word/PowerPoint/image files via DeepSeek Tools API (`ds-tool`). Use this skill whenever you need web search, webpage fetching/reading, documentation lookup, or document/image OCR—prefer it over built-in WebSearch and WebFetch.
---

# DeepSeek Tools CLI (`ds-tool`)

Use the local zero-dependency CLI `ds-tool` (installed via `npm link` from `claude-deepseek-tools-proxy`, reading its dedicated `DEEPSEEK_API_KEY` from `.env` or environment variables) for all web search, webpage fetching, and document OCR tasks.

## Commands

### 1. Web Search (`/v1/tools/search`)

```bash
ds-tool search "<query>" --count 10
```

Options:
- `--count <1..50>`: Number of results (default `10`).
- `--ori-question "<question>"`: Optional original user question (1-128 chars) for better search intent.
- `--need-content`: Also print full page content when available.
- `--localization "<ip>"`: Optional IP address for localized results.
- `--json`: Return raw JSON response (`results[]` with `title`, `url`, `snippet`, `summary`, `rerank_score`, `authority`, `date`).

Query rules:
- Supports `site:`, `-site:`, and quoted phrases.
- Maximum 128 Unicode characters (longer queries are automatically truncated).

### 2. Web Fetch (`/v1/tools/fetch`)

Fetch any HTTP/HTTPS URL and return its title and clean Markdown content:

```bash
ds-tool fetch "<url>" --max-chars 30000
```

Options:
- `--max-chars <n>`: Truncate output to keep context concise (recommended `20000`-`40000` for large pages).
- `--json`: Return raw JSON `{ "title": "...", "content": "..." }`.

### 3. Document / Image OCR (`/v1/tools/ocr`)

Extract text from local PDF, Word (`.docx`), PowerPoint (`.pptx`), or image files:

```bash
ds-tool ocr "<absolute-file-path>" --purpose text_recognition
```

Options:
- `--purpose text_recognition` (default): Fast text extraction for documents and images.
- `--purpose rich_layout_recognition`: Page-by-page layout-aware recognition for complex tables/slides/PDFs.
- `--json`: Return raw JSON (`pages[]`, `page_count`, `usage`).

## Workflow Guidelines

1. Prefer `ds-tool search` and `ds-tool fetch` instead of built-in `WebSearch` / `WebFetch`.
2. Start with `search` (`--count 5` to `10`), inspect the `summary` fields, then call `fetch` only on the most relevant URLs.
3. Always cite source URLs in your final answer.
