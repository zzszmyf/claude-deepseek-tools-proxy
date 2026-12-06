import fs from 'node:fs/promises';
import path from 'node:path';

export function truncateUnicode(str, maxChars) {
  const chars = Array.from(String(str ?? '').trim());
  return chars.slice(0, maxChars).join('');
}

export function validateFetchUrl(rawUrl) {
  const trimmed = String(rawUrl ?? '').trim();
  if (!trimmed || trimmed.length > 8192) {
    throw new Error('url must be a non-empty string with length <= 8192');
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid URL: ${trimmed}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported URL protocol: ${parsed.protocol}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('URL must not contain username or password');
  }
  if (!parsed.hostname) {
    throw new Error('URL must contain a host');
  }
  return parsed.toString();
}

export class DeepSeekToolsClient {
  constructor(config, fetchImpl = globalThis.fetch) {
    this.baseUrl = String(config.deepseekBaseUrl || 'https://api.deepseek.com').replace(/\/+$/, '');
    this.apiKey = config.deepseekApiKey || '';
    this.defaultCount = config.deepseekSearchCount ?? 10;
    this.defaultNeedContent = Boolean(config.deepseekSearchNeedContent);
    this.defaultLocalization = config.deepseekSearchLocalization || '';
    this.fetch = fetchImpl;
  }

  _requireApiKey() {
    if (!this.apiKey) {
      throw new Error('DEEPSEEK_API_KEY is not configured');
    }
  }

  async search({
    query,
    count = this.defaultCount,
    ori_question = null,
    localization = this.defaultLocalization,
    need_content = this.defaultNeedContent,
  }) {
    this._requireApiKey();

    const cleanQuery = truncateUnicode(query, 128);
    if (!cleanQuery) {
      throw new Error('query must be 1..128 non-whitespace Unicode characters');
    }

    const safeCount = Math.min(50, Math.max(1, Number.parseInt(count, 10) || this.defaultCount));
    const payload = {
      query: cleanQuery,
      count: safeCount,
      need_content: Boolean(need_content),
    };

    if (ori_question !== null && ori_question !== undefined) {
      const cleanOri = truncateUnicode(ori_question, 128);
      if (cleanOri) {
        payload.ori_question = cleanOri;
      }
    }
    if (localization) {
      payload.localization = String(localization);
    }

    const res = await this.fetch(`${this.baseUrl}/v1/tools/search`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(60_000),
    });

    const text = await res.text();
    let data;
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      throw new Error(`DeepSeek search returned non-JSON (${res.status}): ${text.slice(0, 300)}`);
    }

    if (!res.ok || data?.error) {
      const msg = data?.error?.message || data?.message || text.slice(0, 300);
      const err = new Error(`DeepSeek search failed (${res.status}): ${msg}`);
      err.status = res.status;
      err.payload = data;
      throw err;
    }

    return {
      results: Array.isArray(data.results) ? data.results : [],
    };
  }

  async fetchPage({ url }) {
    this._requireApiKey();
    const safeUrl = validateFetchUrl(url);

    const res = await this.fetch(`${this.baseUrl}/v1/tools/fetch`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ url: safeUrl }),
      signal: AbortSignal.timeout(60_000),
    });

    const text = await res.text();
    let data;
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      throw new Error(`DeepSeek fetch returned non-JSON (${res.status}): ${text.slice(0, 300)}`);
    }

    if (!res.ok || data?.error) {
      const msg = data?.error?.message || data?.message || text.slice(0, 300);
      const err = new Error(`DeepSeek fetch failed (${res.status}): ${msg}`);
      err.status = res.status;
      err.payload = data;
      throw err;
    }

    return {
      title: typeof data.title === 'string' ? data.title : '',
      content: typeof data.content === 'string' ? data.content : '',
    };
  }

  async ocr({
    fileBuffer,
    filePath,
    filename,
    contentType = 'application/octet-stream',
    purpose = 'text_recognition',
  }) {
    this._requireApiKey();

    const allowedPurposes = new Set(['text_recognition', 'rich_layout_recognition']);
    if (!allowedPurposes.has(purpose)) {
      throw new Error(`Invalid OCR purpose: ${purpose}. Expected text_recognition or rich_layout_recognition`);
    }

    let buffer = fileBuffer;
    let resolvedFilename = filename;

    if (!buffer && filePath) {
      buffer = await fs.readFile(filePath);
      if (!resolvedFilename) {
        resolvedFilename = path.basename(filePath);
      }
    }

    if (!buffer || buffer.length === 0) {
      throw new Error('OCR requires non-empty fileBuffer or readable filePath');
    }

    const form = new FormData();
    form.append('purpose', purpose);
    form.append(
      'file',
      new Blob([buffer], { type: contentType }),
      resolvedFilename || 'document.bin'
    );

    const res = await this.fetch(`${this.baseUrl}/v1/tools/ocr`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
      },
      body: form,
      signal: AbortSignal.timeout(300_000),
    });

    const text = await res.text();
    let data;
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      throw new Error(`DeepSeek OCR returned non-JSON (${res.status}): ${text.slice(0, 300)}`);
    }

    if (!res.ok || data?.error) {
      const msg = data?.error?.message || data?.message || text.slice(0, 300);
      const err = new Error(`DeepSeek OCR failed (${res.status}): ${msg}`);
      err.status = res.status;
      err.payload = data;
      throw err;
    }

    return data;
  }
}
