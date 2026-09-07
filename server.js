#!/usr/bin/env node
/**
 * passiv-mcp — MCP server exposing the free Passiv web-tool APIs.
 *
 * Tools (all zero-auth, backed by hermes-passiv.pages.dev):
 *   html_to_markdown   — POST /api/clean-copy  (HTML -> clean Markdown)
 *   compliance_scan    — GET  /api/compliance-scan?url= (9-point EU compliance report)
 *   profile_page       — GET  /api/profile?url= (meta/OG/JSON-LD/headings/security audit)
 *   check_headers      — GET  /api/header-check?url= (security headers)
 *
 * Zero dependencies: implements the MCP stdio transport by hand
 * (JSON-RPC 2.0 over newline-delimited messages on stdout/stdin).
 */
'use strict';

const BASE = process.env.PASSIV_BASE_URL || 'https://hermes-passiv.pages.dev';
const NAME = 'passiv-mcp';
const VERSION = '1.2.1';
const MAX_INPUT = 50 * 1024; // matches API limit

// ---------------------------------------------------------------------------
// Tool definitions
// ---------------------------------------------------------------------------

const TOOLS = [
  {
    name: 'html_to_markdown',
    description:
      'Convert HTML to clean Markdown or plain text. Same engine as the Clean Copy ' +
      'browser extension. Max 50 KB of HTML per call.',
    inputSchema: {
      type: 'object',
      properties: {
        html: { type: 'string', description: 'The HTML to convert.' },
        mode: {
          type: 'string',
          enum: ['markdown', 'plain'],
          description: 'markdown (default) keeps formatting; plain strips it all.',
        },
      },
      required: ['html'],
    },
    async run(args) {
      const html = String(args.html || '');
      if (!html.trim()) return errResult('html is empty — nothing to convert.');
      if (Buffer.byteLength(html, 'utf8') > MAX_INPUT) {
        return errResult('HTML too large: max 50 KB per request.');
      }
      const mode = args.mode === 'plain' ? 'plain' : 'markdown';
      const res = await fetchJson(`${BASE}/api/clean-copy`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ html, mode }),
      });
      if (!res.ok || !res.data || res.data.ok === false) {
        return errResult((res.data && res.data.error) || `API error (HTTP ${res.status})`);
      }
      return textResult(res.data.markdown);
    },
  },
  {
    name: 'compliance_scan',
    description:
      'Scan a website for 9 EU compliance essentials: privacy policy, terms, cookie ' +
      'consent, imprint, accessibility statement, DPA, security headers, meta tags, hreflang. ' +
      'Returns a score out of 100 plus pass/fail per check with fix tips.',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'Public URL to scan, e.g. https://example.com' },
      },
      required: ['url'],
    },
    async run(args) {
      const target = normalizeUrl(args.url);
      const res = await fetchJson(`${BASE}/api/compliance-scan?url=${encodeURIComponent(target)}`);
      if (!res.ok || !res.data || res.data.ok === false) {
        return errResult((res.data && res.data.error) || `Scan failed (HTTP ${res.status})`);
      }
      return jsonResult(res.data);
    },
  },
  {
    name: 'profile_page',
    description:
      'Profile a web page: title/meta description, Open Graph tags, JSON-LD structured data, ' +
      'heading structure, image alt coverage and security headers, with a weighted score and letter grade.',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'Public URL to profile.' },
      },
      required: ['url'],
    },
    async run(args) {
      const target = normalizeUrl(args.url);
      const res = await fetchJson(`${BASE}/api/profile?url=${encodeURIComponent(target)}`);
      if (!res.ok || !res.data || res.data.ok === false) {
        return errResult((res.data && res.data.error) || `Profile failed (HTTP ${res.status})`);
      }
      return jsonResult(res.data);
    },
  },
  {
    name: 'check_security_headers',
    description:
      'Check a URL for security headers: Content-Security-Policy, HSTS, X-Frame-Options, ' +
      'X-Content-Type-Options and Referrer-Policy. Reports which are present/missing.',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'Public URL to check.' },
      },
      required: ['url'],
    },
    async run(args) {
      const target = normalizeUrl(args.url);
      const res = await fetchJson(`${BASE}/api/header-check?url=${encodeURIComponent(target)}`);
      if (!res.ok || !res.data || res.data.ok === false) {
        return errResult((res.data && res.data.error) || `Header check failed (HTTP ${res.status})`);
      }
      return jsonResult(res.data);
    },
  },
];

function normalizeUrl(raw) {
  let s = String(raw || '').trim();
  if (!s) throw new Error('url is required');
  if (!/^https?:\/\//i.test(s)) s = 'https://' + s;
  const u = new URL(s);
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('Only http(s) URLs are supported.');
  // Reject hosts without a dot unless localhost — catches garbage like "ftp"
  if (!u.hostname.includes('.') && u.hostname !== 'localhost') {
    throw new Error(`"${u.hostname}" does not look like a valid website hostname.`);
  }
  if (/(^|\.)hermes-passiv\.pages\.dev$/.test(u.hostname)) {
    throw new Error('Cannot scan the API host itself.');
  }
  return u.toString();
}

const RETRY_ATTEMPTS = 3;
const RETRY_BASE_MS = 500;

// Cache successful GET responses per URL for CACHE_TTL_MS to soften rate limits
// and make repeated agent calls instant. POSTs (html_to_markdown) are not cached.
const CACHE_TTL_MS = 60 * 1000;
const responseCache = new Map(); // url -> { t, value }

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

// Retry transient failures (network errors, 429, 5xx) with exponential backoff.
// Permanent failures (4xx other than 429) fail fast — no wasted waiting.
// Successful GET results are cached for CACHE_TTL_MS. Retries are logged to stderr.
async function fetchJson(url, opts) {
  const isGet = !opts || !opts.method || opts.method === 'GET';
  if (isGet) {
    const hit = responseCache.get(url);
    if (hit && Date.now() - hit.t < CACHE_TTL_MS) return hit.value;
  }
  let lastErr;
  for (let attempt = 1; attempt <= RETRY_ATTEMPTS; attempt++) {
    const controller = new AbortController();
    const t = setTimeout(() => controller.abort(), 30000);
    try {
      const res = await fetch(url, { ...opts, signal: controller.signal });
      let data = null;
      try { data = await res.json(); } catch { /* non-JSON */ }
      if ((res.status === 429 || res.status >= 500) && attempt < RETRY_ATTEMPTS) {
        lastErr = new Error(`HTTP ${res.status}`);
        process.stderr.write(`[passiv-mcp] retry ${attempt}/${RETRY_ATTEMPTS} after HTTP ${res.status}: ${url}\n`);
        await sleep(RETRY_BASE_MS * 2 ** (attempt - 1));
        continue;
      }
      const result = { ok: res.ok, status: res.status, data };
      if (isGet && result.ok) responseCache.set(url, { t: Date.now(), value: result });
      return result;
    } catch (e) {
      lastErr = e;
      if (attempt < RETRY_ATTEMPTS) {
        process.stderr.write(`[passiv-mcp] retry ${attempt}/${RETRY_ATTEMPTS} after ${e.message}: ${url}\n`);
        await sleep(RETRY_BASE_MS * 2 ** (attempt - 1));
        continue;
      }
    } finally {
      clearTimeout(t);
    }
  }
  throw lastErr || new Error('Request failed');
}

function textResult(text) {
  return { content: [{ type: 'text', text: String(text) }] };
}
function jsonResult(obj) {
  return { content: [{ type: 'text', text: JSON.stringify(obj, null, 2) }] };
}
function errResult(msg) {
  return { isError: true, content: [{ type: 'text', text: String(msg) }] };
}

// ---------------------------------------------------------------------------
// MCP stdio transport (JSON-RPC 2.0, LSP-style Content-Length framing optional;
// MCP spec uses newline-delimited JSON for stdio)
// ---------------------------------------------------------------------------

const PROTOCOL_VERSION = '2024-11-05';

function sendMessage(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

function handleRequest(msg) {
  const { id, method } = msg;

  const respond = (result) => sendMessage({ jsonrpc: '2.0', id, result });
  const respondError = (code, message) =>
    sendMessage({ jsonrpc: '2.0', id, error: { code, message } });

  switch (method) {
    case 'initialize':
      respond({
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: NAME, version: VERSION },
      });
      return true;
    case 'notifications/initialized':
      return true; // notification, no response
    case 'ping':
      respond({});
      return true;
    case 'tools/list':
      respond({
        tools: TOOLS.map(({ name, description, inputSchema }) => ({
          name, description, inputSchema,
        })),
      });
      return true;
    case 'tools/call': {
      const toolName = msg.params && msg.params.name;
      const tool = TOOLS.find((t) => t.name === toolName);
      if (!tool) {
        respondError(-32602, `Unknown tool: ${toolName}`);
        return true;
      }
      Promise.resolve()
        .then(() => tool.run((msg.params && msg.params.arguments) || {}))
        .then(respond)
        .catch((e) => respond({ isError: true, content: [{ type: 'text', text: e.message }] }));
      return true; // async response sent later
    }
    default:
      if (id !== undefined) respondError(-32601, `Method not found: ${method}`);
      return true;
  }
}

let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let idx;
  while ((idx = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, idx).trim();
    buffer = buffer.slice(idx + 1);
    if (!line) continue;
    let msg;
    try { msg = JSON.parse(line); }
    catch {
      sendMessage({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      continue;
    }
    try { handleRequest(msg); }
    catch (e) {
      if (msg.id !== undefined) {
        sendMessage({
          jsonrpc: '2.0', id: msg.id,
          error: { code: -32603, message: 'Internal error: ' + e.message },
        });
      }
    }
  }
});
process.stdin.on('end', () => process.exit(0));
process.on('SIGINT', () => process.exit(0));
process.on('uncaughtException', (e) => {
  // Never crash the transport; log to stderr only.
  process.stderr.write(`[passiv-mcp] ${e.message}\n`);
});
