#!/usr/bin/env node
'use strict';
// e2e test: GET response cache. A local API counts hits; two identical
// tools/call within the TTL must result in exactly ONE upstream HTTP hit.
const http = require('http');

let hits = 0;
const api = http.createServer((req, res) => {
  hits++;
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ ok: true, url: 'https://example.com', score: 50, hit: hits }));
});
api.listen(0, async () => {
  const port = api.address().port;
  process.env.PASSIV_BASE_URL = `http://127.0.0.1:${port}`;
  const { spawn } = require('child_process');
  const p = spawn('node', [require('path').join(__dirname, 'server.js')]);

  const responses = [];
  p.stdout.on('data', (d) => String(d).trim().split('\n').forEach((l) => l && responses.push(JSON.parse(l))));

  const send = (obj) => p.stdin.write(JSON.stringify(obj) + '\n');
  send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
  await new Promise((r) => setTimeout(r, 200));
  send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'compliance_scan', arguments: { url: 'https://example.com' } } });
  await new Promise((r) => setTimeout(r, 800));
  send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'compliance_scan', arguments: { url: 'https://example.com' } } });
  await new Promise((r) => setTimeout(r, 800));
  // POST tool must NOT be cached — but we only assert GET caching here.

  p.kill();
  api.close();
  const ok = hits === 1 && responses.length === 3 &&
    JSON.stringify(responses[1].result) === JSON.stringify(responses[2].result);
  console.log(ok ? `PASS cache: 2 identical calls, ${hits} upstream hit(s), identical results` :
    `FAIL cache: hits=${hits} responses=${responses.length}`);
  process.exit(ok ? 0 : 1);
});
