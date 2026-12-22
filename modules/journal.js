import {
  openSync, closeSync, readSync, writeSync, fstatSync, fsyncSync, ftruncateSync, renameSync, unlinkSync,
} from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';

const digest = data => createHash('sha256').update(data).digest('hex');
const marker = Buffer.from('{"kind":"snapshot",');

function read(fd, offset, length) {
  const buf = Buffer.allocUnsafe(length);
  for (let at = 0; at < length;) {
    const n = readSync(fd, buf, at, length - at, offset + at);
    if (!n) throw Error('Unexpected end of backup.');
    at += n;
  }
  return buf;
}

// A snapshot line commits the preceding item batches. An interrupted append
// cannot invalidate earlier snapshots. Only scan the tail on normal startup.
export function latest(file, id) {
  let fd;
  try { fd = openSync(file, 'r'); }
  catch (e) { if (e.code === 'ENOENT') return null; throw e; }
  try {
    let end = fstatSync(fd).size;
    const size = end;
    let suffix = Buffer.alloc(0);
    while (end > 0) {
      const start = Math.max(0, end - 65536);
      const data = Buffer.concat([read(fd, start, end - start), suffix]);
      for (let pos = data.length - 1; pos >= 0;) {
        const at = data.lastIndexOf(marker, pos);
        if (at < 0) break;
        const nl = data.indexOf(10, at);
        if (nl >= 0 && (at === 0 || data[at-1] === 10)) {
          const snap = JSON.parse(data.subarray(at, nl));
          if (snap.version !== 1 || snap.thread?.id !== id || snap.offset !== start + at ||
              !Array.isArray(snap.turns)) throw Error('Invalid snapshot.');
          return { ...snap, end: start + nl + 1 };
        }
        pos = at - 1;
      }
      suffix = data.subarray(0, data.indexOf(10) < 0 ? data.length : data.indexOf(10) + 1);
      end = start;
    }
    throw Error('No valid snapshot in ' + size + ' bytes. File preserved.');
  } finally { closeSync(fd); }
}

export async function append(file, previous, work) {
  const temp = previous ? null : file + '.' + randomUUID() + '.tmp';
  const fd = temp ? openSync(temp, 'wx+', 0o600) : openSync(file, 'r+');
  const start = previous?.end ?? 0;
  let offset = start;
  function line(record) {
    const bytes = Buffer.from(JSON.stringify(record) + '\n');
    const part = [offset, bytes.length, digest(bytes)];
    for (let i = 0; i < bytes.length;) i += writeSync(fd, bytes, i, bytes.length - i, offset + i);
    offset += bytes.length;
    return part;
  }
  let committed = false;
  try {
    // Drop only the interrupted transaction following the last commit.
    if (!temp) ftruncateSync(fd, start);
    const snapshot = await work((turnId, entries) => line({ kind: 'items', turnId, entries }));
    const final = { kind: 'snapshot', version: 1, offset, ...snapshot };
    line(final);
    fsyncSync(fd);
    committed = true;
    return { ...final, end: offset };
  } finally {
    try {
      if (!committed && !temp) ftruncateSync(fd, start);
    } finally { closeSync(fd); }
    if (temp) {
      if (committed) renameSync(temp, file);
      else unlinkSync(temp);
    }
  }
}

export function* readTurns(file, snapshot) {
  const fd = openSync(file, 'r');
  try {
    for (const { header, parts, count } of snapshot.turns) {
      const items = [];
      for (const [offset, length, sha] of parts) {
        const data = read(fd, offset, length);
        if (digest(data) !== sha) throw Error('Backup checksum mismatch.');
        const part = JSON.parse(data);
        if (part.turnId !== header.id) throw Error('Incorrect turn reference.');
        for (const entry of part.entries) items.push(entry.item);
      }
      if (items.length !== count) throw Error('Incomplete turn.');
      yield { ...header, items };
    }
  } finally { closeSync(fd); }
}
