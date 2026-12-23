#!/usr/bin/env node
import { join } from 'node:path';
import { statSync } from 'node:fs';
import { parseArgs } from 'node:util';
import envPaths from 'env-paths';
import pkg from './package.json' with { type: 'json' };
import { backup } from './modules/backup.js';
import { threadId } from './modules/links.js';
import { DuplicateThreadError } from './modules/store.js';

async function main() {
  const start = performance.now();
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    help: { type: 'boolean', short: 'h' }, version: { type: 'boolean' },
    thread: { type: 'string', multiple: true }, render: { type: 'boolean' },
  } });
  if (values.help) return console.log(`Usage: codex-history [UUID | codex://threads/UUID] [--render]
  No options     Back up all non-archived local conversations.
  UUID or link   Update this conversation and its linked active threads.
  --thread UUID  Alternative to a positional UUID or link.
  --render       Rebuild Markdown from SQLite without starting Codex.
  --version      Show the package version.
Output: JSON with the Markdown path and statistics. Exit 2 if the thread is already queued or running.`);
  if (values.version) return console.log(pkg.version);
  const targets = [...positionals, ...(values.thread ?? [])];
  if (targets.length > 1) throw Error('Specify only one conversation.');
  const id = targets.length ? threadId(targets[0]) : undefined;
  const root = join(envPaths('codex-history', { suffix: '' }).data, 'exports');
  const stats = await backup(root, { id, offline: values.render });
  const file = id ? join(root, 'history', 'md', id + '.md') : join(root, 'toc.md');
  const markdown = statSync(file, { throwIfNoEntry: false })?.isFile() ? file : null;
  console.log(JSON.stringify({ root, markdown, ...stats, duration_ms: Math.round(performance.now() - start) }));
  if (stats.failed) process.exitCode = 1;
}

try { await main(); }
catch (e) {
  console.error(e instanceof SyntaxError ? 'Invalid backup data.' : e.message);
  process.exitCode = e instanceof DuplicateThreadError ? 2 : 1;
}
