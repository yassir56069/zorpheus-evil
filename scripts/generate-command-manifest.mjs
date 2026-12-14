// scripts/generate-command-manifest.mjs
//
// Scans your two dispatch files and writes generated/command-manifest.json:
//   - lib/discord-gateway.ts            -> prefix commands + aliases (switch (command) { case 'x': ... })
//   - app/api/interactions/route.ts     -> slash command names      (switch (name) { case 'x': ... })
//
// Run automatically before `dev` and `build` (see package.json scripts).
// Adjust the paths below if your project uses a src/ directory.

import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const GATEWAY_FILE = resolve(root, process.env.GATEWAY_FILE ?? 'lib/discord-gateway.ts');
const ROUTE_FILE = resolve(root, process.env.ROUTE_FILE ?? 'app/api/interactions/route.ts');
const OUT_FILE = resolve(root, process.env.MANIFEST_OUT ?? 'generated/command-manifest.json');

function fail(msg) {
  console.error(`[command-manifest] ${msg}`);
  process.exit(1);
}

// ---------- Gateway: prefix commands ----------
const gateway = readFileSync(GATEWAY_FILE, 'utf8');

const prefix = gateway.match(/const\s+PREFIX\s*=\s*['"]([^'"]+)['"]/)?.[1] ?? '.';

const gwSwitchStart = gateway.indexOf('switch (command)');
if (gwSwitchStart === -1) fail(`Could not find "switch (command)" in ${GATEWAY_FILE}`);
const gwBody = gateway.slice(gwSwitchStart);

// One or more consecutive `case 'x':` labels, followed by (optionally try {) await handlePrefixXxx(
const groupRe =
  /((?:\s*case\s+['"][^'"]+['"]\s*:)+)\s*(?:try\s*\{\s*)?await\s+(handlePrefix\w+)\s*\(/g;

const prefixCommands = [];
for (const m of gwBody.matchAll(groupRe)) {
  const aliases = [...m[1].matchAll(/case\s+['"]([^'"]+)['"]/g)].map((x) => x[1].toLowerCase());
  prefixCommands.push({ aliases, handler: m[2] });
}

// ---------- Route: slash commands ----------
const route = readFileSync(ROUTE_FILE, 'utf8');
const rtSwitchStart = route.indexOf('switch (name)');
if (rtSwitchStart === -1) fail(`Could not find "switch (name)" in ${ROUTE_FILE}`);
const rtEnd = route.indexOf('default:', rtSwitchStart);
const rtBody = route.slice(rtSwitchStart, rtEnd === -1 ? undefined : rtEnd);

const slash = [...rtBody.matchAll(/case\s+['"]([^'"]+)['"]\s*:/g)].map((m) => m[1]);

if (!slash.length) fail('No slash commands found - did the route file structure change?');
if (!prefixCommands.length) fail('No prefix commands found - did the gateway file structure change?');

// ---------- Write ----------
const json = JSON.stringify({ prefix, slash, prefixCommands }, null, 2) + '\n';
mkdirSync(dirname(OUT_FILE), { recursive: true });
if (!existsSync(OUT_FILE) || readFileSync(OUT_FILE, 'utf8') !== json) {
  writeFileSync(OUT_FILE, json);
}
console.log(
  `[command-manifest] ${slash.length} slash + ${prefixCommands.length} prefix commands -> ${OUT_FILE}`
);
