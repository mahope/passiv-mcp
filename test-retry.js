// E2E retry test: local flaky API that 500s twice then succeeds.
// Spawns server.js with PASSIV_BASE_URL pointed at the flaky server and speaks MCP stdio.
'use strict';
const http = require('http');
const { spawn } = require('child_process');

let hits = 0;
const srv = http.createServer((req, res) => {
  hits++;
  if (hits <= 2) { res.writeHead(500, { 'Content-Type': 'application/json' }); res.end('{"ok":false,"error":"boom"}'); }
  else { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: true, attempts: hits })); }
});

srv.listen(0, () => {
  const port = srv.address().port;
  const child = spawn('node', ['server.js'], {
    env: { ...process.env, PASSIV_BASE_URL: `http://127.0.0.1:${port}` },
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  const send = (o) => child.stdin.write(JSON.stringify(o) + '\n');
  send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
  setTimeout(() => {
    send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    // normalizeUrl blocks hermes-passiv host but not example.com; the tool fetches BASE though
    send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'check_security_headers', arguments: { url: 'https://example.com' } } });
  }, 300);
  setTimeout(() => {
    const lines = out.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
    const call = lines.find((l) => l.id === 2);
    if (!call || !call.result) { console.log('FAIL no result'); process.exit(1); }
    if (call.result.isError) { console.log('FAIL isError:', call.result.content[0].text); process.exit(1); }
    const data = JSON.parse(call.result.content[0].text);
    console.log(`PASS retry: succeeded after ${data.attempts} HTTP attempts (expected 3), total hits=${hits}`);
    child.kill(); srv.close();
    process.exit(0);
  }, 8000);
});
