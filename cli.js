#!/usr/bin/env node
import { dirname, join } from 'node:path';
import { statSync } from 'node:fs';
import { parseArgs } from 'node:util';
import envPaths from 'env-paths';
import pkg from './package.json' with { type: 'json' };
import { backup, followMode } from './modules/backup.js';
import { threadId, validId } from './modules/links.js';
import { DuplicateThreadError, locked } from './modules/store.js';
import { recentIds } from './modules/history.js';
import { withServer } from './modules/server.js';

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
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    help: { type: 'boolean', short: 'h' }, version: { type: 'boolean' },
    thread: { type: 'string', multiple: true }, render: { type: 'boolean' },
    last: { type: 'string', multiple: true },
    follow: { type: 'string' }, hook: { type: 'boolean' }, chronological: { type: 'boolean' },
  } });
  if (values.help) return console.log(`Usage: ${pkg.name} [UUID | codex://threads/UUID] [--follow <always|missing|never>] [--render]
  --chronological  Export one UUID or link oldest first to history/chronological. Implies --follow never.
  --last N|all   Export active conversations one by one, most recently updated first.
                 Use --follow never to export only the selected conversations. Prints a JSON array.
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
  const root = join(envPaths('codex-history', { suffix: '' }).data, 'exports');
  if (values.last) {
    if (values.last.length !== 1 || targets.length || values.hook || values.render)
      throw Error('Use --last once without a conversation, --hook or --render.');
    const [arg] = values.last;
    if (arg !== 'all' && (!/^[1-9]\d*$/.test(arg) || !Number.isSafeInteger(Number(arg))))
      throw Error('Expected --last followed by a positive integer or all.');
    followMode(values);
    const limit = arg === 'all' ? Infinity : Number(arg);
    // Finish pagination before exporting so updates cannot shift the selection.
    const ids = await locked(dirname(root), () => withServer(call => recentIds(call, limit)));
    const results = [];
    for (const id of ids) {
      try {
        results.push({ id, ...await exportOne(root, id, values) });
      } catch (error) {
        const duplicate = error instanceof DuplicateThreadError;
        results.push({ id, failed: 1, error: duplicate ? error.message : 'Export failed.' });
        if (!duplicate || !process.exitCode) process.exitCode = duplicate ? 2 : 1;
      }
    }
    return console.log(JSON.stringify(results));
  }
  if (values.chronological && values.hook) throw Error('Cannot combine --chronological and --hook.');
  if (targets.length > 1 || (values.hook && targets.length)) throw Error('Specify only one conversation.');
  const id = values.hook ? await stopThread() : targets.length ? threadId(targets[0]) : undefined;
  const result = await exportOne(root, id, values);
  if (!values.hook) console.log(JSON.stringify(result));
}

async function exportOne(root, id, values) {
  const start = performance.now();
  const stats = await backup(root, { id, follow: values.follow, offline: values.render, chronological: values.chronological });
  if (values.hook) {
    if (stats.failed) throw Error('Markdown export failed.');
    return;
  }
  const file = id ? join(root, 'history', values.chronological ? 'chronological' : 'md', id + '.md') : join(root, 'toc.md');
  const markdown = statSync(file, { throwIfNoEntry: false })?.isFile() ? file : null;
  if (stats.failed) process.exitCode = 1;
  return { root, markdown, ...stats, duration_ms: Math.round(performance.now() - start) };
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
