import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import pkg from '../package.json' with { type: 'json' };

// Only one request at a time. Never log server messages or conversation contents.
export async function withServer(work, executable = 'codex') {
  const child = spawn(executable, ['app-server', '--stdio'], {
    windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
  });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  let sequence = 0, pending, failure;
  function fail(error) {
    failure ??= error;
    pending?.reject(failure);
  }
  child.on('error', e => fail(new Error('Cannot start Codex (' + e.code + '). Check PATH.')));
  child.stdin.on('error', () => fail(new Error('Codex input closed.')));
  child.stdout.on('error', () => fail(new Error('Codex output closed.')));
  const closed = new Promise(resolve => child.once('close', () => {
    fail(new Error('Codex App Server stopped.'));
    resolve();
  }));
  lines.on('line', line => {
    let msg;
    try { msg = JSON.parse(line); }
    catch { return fail(new Error('Invalid App Server response.')); }
    if (!pending || msg?.id !== sequence || msg.method) return;
    if (msg.error) {
      const error = new Error(pending.method + ' failed (' + msg.error.code + ').');
      error.code = msg.error.code;
      pending.reject(error);
    } else pending.resolve(msg.result);
  });
  const write = data => child.stdin.write(JSON.stringify(data) + '\n');
  async function call(method, params) {
    if (failure) throw failure;
    if (pending) throw new Error('Concurrent request.');
    const timer = setTimeout(() => fail(new Error(method + ' timed out.')), 120000);
    try {
      return await new Promise((resolve, reject) => {
        pending = { resolve, reject, method };
        write({ method, params, id: ++sequence });
      });
    } finally {
      clearTimeout(timer);
      pending = null;
    }
  }
  try {
    await call('initialize', { clientInfo: { name: pkg.name, version: pkg.version } });
    write({ method: 'initialized', params: {} });
    return await work(call);
  } finally {
    child.stdin.end();
    const timer = setTimeout(() => child.kill('SIGKILL'), 2500);
    await closed;
    clearTimeout(timer);
  }
}
