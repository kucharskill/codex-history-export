#!/usr/bin/env node
import { join } from 'node:path';
import { statSync } from 'node:fs';
import { parseArgs } from 'node:util';
import envPaths from 'env-paths';
import pkg from './package.json' with { type: 'json' };
import { backup } from './modules/backup.js';
import { threadId, validId } from './modules/links.js';
import { DuplicateThreadError } from './modules/store.js';

async function stopThread() {
  if (process.stdin.isTTY) throw Error('Expected piped input.');
  process.stdin.setEncoding('utf8');
  let input = '';
  for await (const chunk of process.stdin) input += chunk;
  const event = JSON.parse(input.replace(/^\uFEFF/, ''));
  if (event?.hook_event_name !== 'Stop' || !validId(event.session_id))
    throw Error('Expected a Codex Stop event with a session UUID.');
  return event.session_id.toLowerCase();
}

async function main() {
  const start = performance.now();
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    help: { type: 'boolean', short: 'h' }, version: { type: 'boolean' },
    thread: { type: 'string', multiple: true }, render: { type: 'boolean' },
    follow: { type: 'string' }, hook: { type: 'boolean' }, chronological: { type: 'boolean' },
  } });
  if (values.help) return console.log(`Usage: ${pkg.name} [UUID | codex://threads/UUID] [--follow <always|missing|never>] [--render]
  --chronological  Export one UUID or link oldest first to history/chronological. Implies --follow never.
  No target      Back up all non-archived local conversations regardless of --follow.
  UUID or link   Update the selected conversation.
  --thread UUID  Alternative to a positional UUID or link.
  --hook         Read a Codex Stop event from stdin. Use session_id as the only target.
                 Example: ${pkg.name} --hook --follow never
                 Success and already queued requests exit silently with code 0.
  --follow       Limit fetching and Markdown updates to the chosen scope. The index stays global.
    missing      Fetch only threads missing from SQLite. Stop at saved threads (default).
    always       Recursively check all available linked threads for updates.
    never        Update only the selected conversation. Keep local links.
  --render       Rebuild Markdown from SQLite without starting Codex. With an ID, rebuild only that file.
  -h, --help     Show this help.
  --version      Show the package version.
One export runs at a time. One more request per thread can wait.
Outside hook mode: JSON with the Markdown path and statistics. Exit 2 if the thread already has a waiting request.`);
  if (values.version) return console.log(pkg.version);
  const targets = [...positionals, ...(values.thread ?? [])];
  if (values.chronological && values.hook) throw Error('Cannot combine --chronological and --hook.');
  if (targets.length > 1 || (values.hook && targets.length)) throw Error('Specify only one conversation.');
  const id = values.hook ? await stopThread() : targets.length ? threadId(targets[0]) : undefined;
  const root = join(envPaths('codex-history', { suffix: '' }).data, 'exports');
  const stats = await backup(root, { id, follow: values.follow, offline: values.render, chronological: values.chronological });
  if (values.hook) {
    if (stats.failed) throw Error('Markdown export failed.');
    return;
  }
  const file = id ? join(root, 'history', values.chronological ? 'chronological' : 'md', id + '.md') : join(root, 'toc.md');
  const markdown = statSync(file, { throwIfNoEntry: false })?.isFile() ? file : null;
  console.log(JSON.stringify({ root, markdown, ...stats, duration_ms: Math.round(performance.now() - start) }));
  if (stats.failed) process.exitCode = 1;
}

try { await main(); }
catch (e) {
  // Stop interprets exit 2 as a request to continue the turn. Never echo
  // arguments, parser diagnostics or event data back to the hook caller.
  if (process.argv.slice(2).includes('--hook')) {
    if (!(e instanceof DuplicateThreadError)) {
      console.error('Codex Stop export failed. Check the event, session_id and options.');
      process.exitCode = 1;
    }
  } else {
    console.error(e instanceof SyntaxError ? 'Invalid backup data.' : e.message);
    process.exitCode = e instanceof DuplicateThreadError ? 2 : 1;
  }
}
