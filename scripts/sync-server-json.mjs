#!/usr/bin/env node
// Keeps server.json (MCP registry manifest) on the same version as package.json.
// Runs as the npm `version` hook, so `npm run release` bumps both in one commit;
// the server.json change then triggers publish-registry.yml on main.
import { readFileSync, writeFileSync } from 'node:fs';

const { version } = JSON.parse(readFileSync('package.json', 'utf8'));
const server = JSON.parse(readFileSync('server.json', 'utf8'));
server.version = version;
writeFileSync('server.json', JSON.stringify(server, null, 2) + '\n');
console.log(`server.json -> ${version}`);
