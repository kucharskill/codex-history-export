import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, unlinkSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { candidates, packages, processFiles, remember, running } from '../modules/discovery.js';

test('Windows uses a single targeted process query and ignores unrelated directories', async () => {
  const queries = [];
  const files = await running('win32', async query => {
    queries.push(query);
    return [join(homedir(), 'app', 'Codex.exe'), join(homedir() + '-other', 'codex.exe')];
  });
  assert.deepEqual(queries, ['(Get-Process -Name codex -ErrorAction SilentlyContinue).Path']);
  assert.deepEqual(files, [join(homedir(), 'app', 'resources', 'codex.exe')]);
});

test('process lookup distinguishes Desktop from its CLI and accepts Unix directory paths', () => {
  assert.deepEqual(processFiles('/Applications/Codex.app/Contents/MacOS', 'Codex', 'darwin'),
    ['/Applications/Codex.app/Contents/Resources/codex']);
  assert.equal(processFiles('/opt/bin', 'codex', 'linux')[0], join('/opt/bin', 'codex'));
  assert.deepEqual(processFiles(join('pkg', 'app', 'Codex.exe'), 'Codex.exe', 'win32'),
    [join('pkg', 'app', 'resources', 'codex.exe')]);
});

function fixture(t) {
  mkdirSync('.tmp', { recursive: true });
  const root = mkdtempSync(resolve('.tmp/discovery-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, 'cache');
  const paths = Array.from({ length: 6 }, (_, index) => {
    const file = join(root, 'test ' + index, process.platform === 'win32' ? 'codex.exe' : 'codex');
    mkdirSync(dirname(file));
    writeFileSync(file, '', { mode: 0o700 });
    return file;
  });
  const opts = { dir, path: dirname(paths[0]), processes: () => [paths[1], paths[1]],
    registry: () => [paths[3]], versions: () => [paths[4]], locations: () => [paths[5]] };
  return { paths, opts, dir, file: join(dir, 'discovery.json') };
}

test('PATH wins without scanning processes and fallbacks are lazy and unique', async t => {
  const { paths, opts, dir, file } = fixture(t);
  await remember(paths[2], dir);
  assert.deepEqual(JSON.parse(readFileSync(file)), { executable: paths[2] });
  let scanned = false;
  const first = await candidates({ ...opts, processes: () => { scanned = true; return []; } }).next();
  assert.equal(first.value, paths[0]);
  assert.equal(scanned, false);
  assert.deepEqual(await Array.fromAsync(candidates(opts)), paths);
  await remember(paths[1], dir);
  assert.deepEqual(JSON.parse(readFileSync(file)), { executable: paths[1] });
  assert.equal((await candidates({ ...opts, path: '', processes: () => [] }).next()).value, paths[1]);
});

test('cleanup, stale and damaged cache, or denied scans cannot block later sources', async t => {
  const { paths, opts, dir, file } = fixture(t);
  const fallback = () => Array.fromAsync(candidates({ ...opts, path: '',
    processes: () => { throw Error('unavailable'); }, registry: () => { throw Error('denied'); } }));
  await remember(paths[2], dir);
  unlinkSync(paths[2]);
  assert.deepEqual(await fallback(), paths.slice(4));
  writeFileSync(file, '{');
  assert.deepEqual(await fallback(), paths.slice(4));
  unlinkSync(file);
  assert.deepEqual(await fallback(), paths.slice(4));
  await remember(paths[4], dir);
  assert.equal(JSON.parse(readFileSync(file)).executable, paths[4]);
});

test('Windows package folders use numeric version ordering and the Codex publisher', () => {
  const names = ['26.9.0.0', '26.12.0.0'].map(v => 'OpenAI.Codex_' + v + '_x64__2p2nqsd0c76g0');
  assert.deepEqual(packages([...names, 'OpenAI.Codex_99.0_x64__other']), names.toReversed());
});
