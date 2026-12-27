import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, rename, unlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir, userInfo } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, normalize } from 'node:path';
import { promisify } from 'node:util';
import which from 'which';

const windows = process.platform === 'win32';
const binary = windows ? 'codex.exe' : 'codex';
const cacheDir = () => join(tmpdir(), 'codex-history-export');

async function cachePath(dir, create = false) {
  if (create) await mkdir(dir, { recursive: true, mode: 0o700 });
  const meta = await lstat(dir);
  if (!meta.isDirectory() || (!windows && (meta.uid !== process.getuid() || (meta.mode & 0o077))))
    throw Error('Untrusted temporary directory');
  return join(dir, 'discovery.json');
}

async function remembered(dir) {
  try {
    const file = await cachePath(dir);
    const meta = await lstat(file);
    if (meta.isFile() && meta.size < 65536) return JSON.parse(await readFile(file, 'utf8')).executable;
  } catch { /* Missing, expired or malformed cache. */ }
}

export async function remember(executable, dir = cacheDir()) {
  let temp;
  try {
    if (await remembered(dir) === executable) return;
    const file = await cachePath(dir, true);
    temp = file + '.' + randomUUID();
    await writeFile(temp, JSON.stringify({ executable }), { flag: 'wx', mode: 0o600 });
    await rename(temp, file);
  } catch {
    if (temp) await unlink(temp).catch(() => {});
  }
}

async function running() {
  const { default: si } = await import('systeminformation');
  const { list } = await si.processes();
  const username = userInfo().username;
  return list.flatMap(p => {
    if (!p.path || !/^codex(?:\.exe)?$/i.test(basename(p.name))) return [];
    if (p.user !== username) {
      // Windows process listings may omit the owner. Ignore other users' directories.
      const roots = [process.env.ProgramFiles, process.env.ProgramW6432, homedir()].filter(Boolean);
      if (!windows || p.user || !roots.some(root =>
        normalize(p.path).toLowerCase().startsWith(normalize(root).toLowerCase() + '\\'))) return [];
    }
    return processFiles(p.path, p.name, process.platform);
  });
}

export function processFiles(path, name, platform) {
  // systeminformation reports a file on Windows and a directory on Unix.
  if (platform === 'win32') {
    if (/[\\/]app[\\/]codex\.exe$/i.test(path)) return [join(dirname(path), 'resources', 'codex.exe')];
    return [path];
  }
  if (platform === 'darwin' && /[/]Contents[/]MacOS(?:[/]Codex)?$/.test(path))
    return [path.replace(/[/]MacOS(?:[/]Codex)?$/, '/Resources/codex')];
  return [join(path, basename(name)), path];
}

async function registered() {
  if (!windows) return [];
  const shell = join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe');
  const { stdout } = await promisify(execFile)(shell, ['-NoProfile', '-NonInteractive', '-Command',
    '[Console]::OutputEncoding=[Text.Encoding]::UTF8; (Get-AppxPackage -Name OpenAI.Codex).InstallLocation'],
  { windowsHide: true, timeout: 5000 });
  return stdout.trim().split(/\r?\n/).filter(isAbsolute).map(root => join(root, 'app/resources', binary));
}

export function packages(names) {
  return names.filter(name => /^OpenAI\.Codex_\d+(?:\.\d+)+_\w+__2p2nqsd0c76g0$/i.test(name))
    .sort((a, b) => b.localeCompare(a, 'en', { numeric: true }));
}

async function installed() {
  if (!windows) return [];
  const root = join(process.env.ProgramW6432 || process.env.ProgramFiles, 'WindowsApps');
  return packages(await readdir(root)).map(name => join(root, name, 'app/resources', binary));
}

function defaults() {
  if (windows) return [process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'Programs/Codex'),
    process.env.ProgramFiles && join(process.env.ProgramFiles, 'Codex')].filter(Boolean)
    .map(root => join(root, 'resources', binary));
  const paths = [join(homedir(), '.local/bin/codex'), '/usr/local/bin/codex', '/usr/bin/codex'];
  return process.platform === 'darwin' ? ['/Applications/Codex.app/Contents/Resources/codex',
    join(homedir(), 'Applications/Codex.app/Contents/Resources/codex'), '/opt/homebrew/bin/codex', ...paths] : paths;
}

export async function* candidates({ path = process.env.PATH ?? '', dir = cacheDir(),
  processes = running, registry = registered, versions = installed, locations = defaults } = {}) {
  const seen = new Set();
  // Check absolute names so which cannot implicitly prepend the working directory on Windows.
  const onPath = () => path.split(delimiter).map(s => s.replace(/^"|"$/g, ''))
    .filter(isAbsolute).map(folder => join(folder, binary));
  for (const source of [onPath, processes, async () => [await remembered(dir)], registry, versions, locations]) {
    let paths;
    try { paths = await source(); } catch { continue; }
    for (const file of paths) {
      if (typeof file !== 'string' || !isAbsolute(file) || file.includes('\0')) continue;
      const key = normalize(windows ? file.toLowerCase() : file);
      if (basename(key) !== binary || seen.has(key)) continue;
      seen.add(key);
      const found = await which(file, { nothrow: true, pathExt: '.EXE' });
      if (found === file) yield file;
    }
  }
}
