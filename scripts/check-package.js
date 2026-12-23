import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import pkg from '../package.json' with { type: 'json' };

const tmp = resolve('.tmp');
mkdirSync(tmp, { recursive: true });
const dir = mkdtempSync(join(tmp, 'Łódź consumer '));
try {
  const options = { encoding: 'utf8', windowsHide: true };
  const [pack] = Object.values(JSON.parse(execFileSync(process.execPath, [
    process.env.npm_execpath, 'pack', '--json', '--ignore-scripts', '--pack-destination', dir,
  ], options)));
  const archive = readFileSync(join(dir, pack.filename));
  const files = ['README.md', 'package.json', 'cli.js', 'modules/backup.js',
    'modules/history.js', 'modules/store.js', 'modules/links.js', 'modules/markdown.js',
    'modules/template.js', 'modules/server.js'];
  const actual = execFileSync('tar', ['-tzf', '-'], { ...options, input: archive });
  assert.deepEqual(actual.trim().split(/\r?\n/).sort(), files.map(f => 'package/' + f).sort());
  for (const file of files) {
    const bytes = execFileSync('tar', ['-xOzf', '-', 'package/' + file], { input: archive });
    assert.deepEqual(bytes, readFileSync(file));
  }
  writeFileSync(join(dir, 'package.json'), '{"name":"consumer","private":true}');
  const npx = (...args) => execFileSync(process.execPath, [
    join(dirname(process.env.npm_execpath), 'npx-cli.js'), '-y', '--prefer-online',
    '--package=./' + pack.filename, '--', pkg.name, ...args,
  ], { ...options, cwd: dir, env: { ...process.env, npm_config_cache: join(dir, 'cache'),
    npm_config_ignore_scripts: 'true', npm_config_audit: 'false', npm_config_fund: 'false',
    LOCALAPPDATA: dir, HOME: dir, USERPROFILE: dir, XDG_DATA_HOME: dir } });
  assert.match(npx('--help'), /--thread UUID[\s\S]*--render/);
  assert.equal(npx('--version').trim(), pkg.version);
  const result = JSON.parse(npx('--render'));
  assert.ok(result.root.startsWith(dir));
  assert.equal(result.failed, 0);
  assert.match(readFileSync(join(result.root, 'toc.md'), 'utf8'), /Codex History/);
  writeFileSync(join(tmp, pack.filename), archive);
  console.log(pack.filename, files.length, 'files verified', pack.integrity);
} finally { rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); }
