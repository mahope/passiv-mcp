#!/usr/bin/env node
/**
 * test.js — end-to-end tests for passiv-mcp.
 * Spawns server.js as a child process and speaks real MCP over stdio.
 * Exit code 0 = all green. No dependencies.
 */
'use strict';
const { spawn } = require('child_process');
const path = require('path');
const assert = require('assert');

const SERVER = path.join(__dirname, 'server.js');

function startServer() {
  return spawn(process.execPath, [SERVER], { stdio: ['pipe', 'pipe', 'pipe'] });
}

function makeClient(child) {
  let buffer = '';
  const pending = new Map();
  let nextId = 1;
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buffer += chunk;
    let idx;
    while ((idx = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (!line) continue;
      try {
        const msg = JSON.parse(line);
        if (msg.id !== undefined && pending.has(msg.id)) {
          pending.get(msg.id)(msg);
          pending.delete(msg.id);
        }
      } catch { /* ignore */ }
    }
  });
  child.stderr.on('data', () => {});
  return {
    request(method, params) {
      const id = nextId++;
      return new Promise((resolve, reject) => {
        pending.set(id, (msg) => resolve(msg));
        setTimeout(() => {
          if (pending.has(id)) { pending.delete(id); reject(new Error('timeout: ' + method)); }
        }, 60000);
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      });
    },
    notify(method) {
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method }) + '\n');
    },
  };
}

let passed = 0;
let failed = 0;
function check(name, fn) {
  return fn().then(() => { passed++; console.log(`PASS ${name}`); })
    .catch((e) => { failed++; console.error(`FAIL ${name}: ${e.message}`); });
}

async function main() {
  const child = startServer();
  const client = makeClient(child);

  // 1. initialize handshake
  await check('initialize', async () => {
    const res = await client.request('initialize', {});
    assert.strictEqual(res.result.protocolVersion, '2024-11-05');
    assert.strictEqual(res.result.serverInfo.name, 'passiv-mcp');
  });

  client.notify('notifications/initialized');

  // 2. tools/list
  await check('tools/list', async () => {
    const res = await client.request('tools/list', {});
    const names = res.result.tools.map((t) => t.name).sort();
    assert.deepStrictEqual(names,
      ['check_security_headers', 'compliance_scan', 'html_to_markdown', 'profile_page']);
    for (const t of res.result.tools) {
      assert.ok(t.description && t.inputSchema, `${t.name} missing metadata`);
    }
  });

  // 3. html_to_markdown — happy path
  await check('html_to_markdown converts HTML', async () => {
    const res = await client.request('tools/call', {
      name: 'html_to_markdown',
      arguments: { html: '<h1>Title</h1><p>Hello <b>world</b></p>' },
    });
    assert.ok(!res.result.isError, 'unexpected error: ' + JSON.stringify(res.result));
    const text = res.result.content[0].text;
    assert.ok(text.includes('# Title'), 'missing heading: ' + text);
    assert.ok(text.includes('**world**'), 'missing bold: ' + text);
  });

  // 4. html_to_markdown — plain mode
  await check('html_to_markdown plain mode', async () => {
    const res = await client.request('tools/call', {
      name: 'html_to_markdown',
      arguments: { html: '<p>Some <b>bold</b></p>', mode: 'plain' },
    });
    const text = res.result.content[0].text;
    assert.ok(text.includes('Some bold'), 'got: ' + text);
    assert.ok(!text.includes('**'), 'plain mode kept formatting: ' + text);
  });

  // 5. html_to_markdown — empty input handled gracefully
  await check('html_to_markdown rejects empty input', async () => {
    const res = await client.request('tools/call', {
      name: 'html_to_markdown',
      arguments: { html: '   ' },
    });
    assert.ok(res.result.isError, 'expected error result');
  });

  // 6. unknown tool
  await check('unknown tool -> error', async () => {
    const res = await client.request('tools/call', { name: 'nope', arguments: {} });
    assert.ok(res.error || (res.result && res.result.isError), 'expected error');
  });

  // 7. compliance_scan against example.com
  await check('compliance_scan example.com', async () => {
    const res = await client.request('tools/call', {
      name: 'compliance_scan',
      arguments: { url: 'example.com' },
    });
    assert.ok(!res.result.isError, 'scan errored: ' + JSON.stringify(res.result.content));
    const data = JSON.parse(res.result.content[0].text);
    assert.ok(typeof data.score === 'number' || typeof data.score === 'undefined',
      'score present or absent cleanly');
    assert.ok(data.checks || data.results || data.score !== undefined,
      'no recognizable report shape: ' + Object.keys(data).join(','));
  }, );

  // 8. profile_page against example.com
  await check('profile_page example.com', async () => {
    const res = await client.request('tools/call', {
      name: 'profile_page',
      arguments: { url: 'https://example.com' },
    });
    assert.ok(!res.result.isError, 'profile errored: ' + JSON.stringify(res.result.content));
    JSON.parse(res.result.content[0].text);
  });

  // 9. check_security_headers against example.com
  await check('check_security_headers example.com', async () => {
    const res = await client.request('tools/call', {
      name: 'check_security_headers',
      arguments: { url: 'https://example.com' },
    });
    assert.ok(!res.result.isError, 'header-check errored: ' + JSON.stringify(res.result.content));
    JSON.parse(res.result.content[0].text);
  });

  // 10. invalid URL handled gracefully (not a crash)
  await check('invalid URL -> clean error', async () => {
    const res = await client.request('tools/call', {
      name: 'compliance_scan',
      arguments: { url: 'ftp://bad' },
    });
    assert.ok(res.result.isError, 'expected error result');
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  child.kill();
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
