#!/usr/bin/env node
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import envPaths from 'env-paths';
import pkg from './package.json' with { type: 'json' };
import { backup } from './modules/backup.js';
import { validId } from './modules/links.js';

async function main() {
  const { values } = parseArgs({ options: {
    help: { type: 'boolean', short: 'h' }, version: { type: 'boolean' },
    thread: { type: 'string' }, render: { type: 'boolean' },
  } });
  if (values.help) return console.log(`Usage: codex-history [--thread UUID] [--render]
  No options     Back up all non-archived local conversations.
  --thread UUID  Update this conversation and its linked active threads.
  --render       Rebuild Markdown from SQLite without starting Codex.
  --version      Show the package version.`);
  if (values.version) return console.log(pkg.version);
  if (values.thread !== undefined && !validId(values.thread)) throw Error('Expected a thread UUID.');
  const root = join(envPaths('codex-history', { suffix: '' }).data, 'exports');
  const stats = await backup(root, { id: values.thread?.toLowerCase(), offline: values.render });
  console.log(JSON.stringify({ root, ...stats }));
  if (stats.failed) process.exitCode = 1;
}

try { await main(); }
catch (e) {
  console.error(e instanceof SyntaxError ? 'Invalid backup data.' : e.message);
  process.exitCode = 1;
}
