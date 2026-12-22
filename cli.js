#!/usr/bin/env node
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import envPaths from 'env-paths';
import pkg from './package.json' with { type: 'json' };
import { withServer } from './modules/server.js';
import { backup } from './modules/backup.js';
import { validId } from './modules/history.js';

async function main() {
  const { values } = parseArgs({ options: {
    help: { type: 'boolean', short: 'h' }, version: { type: 'boolean' },
    thread: { type: 'string' }, render: { type: 'boolean' },
  } });
  if (values.help) return console.log(`Usage: codex-history [--thread UUID] [--render]
  No options     Back up all stored local threads, including archived threads.
  --thread UUID  Limit updates to one conversation.
  --render       Rebuild Markdown from local JSONL without starting Codex.
  --version      Show the package version.`);
  if (values.version) return console.log(pkg.version);
  if (values.thread !== undefined && !validId(values.thread)) throw Error('Expected a thread UUID.');
  const root = join(envPaths('codex-history', { suffix: '' }).data, 'exports');
  const run = call => backup(root, call, values.thread?.toLowerCase());
  const stats = values.render ? await run(null) : await withServer(run);
  console.log(JSON.stringify({ root, ...stats }));
  if (stats.failed) process.exitCode = 1;
}

try { await main(); }
catch (e) {
  console.error(e instanceof SyntaxError ? 'Invalid backup data.' : e.message);
  process.exitCode = 1;
}
