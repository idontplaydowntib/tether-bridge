import { chmodSync, mkdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';

const RETRYABLE_RENAME_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));

function syncWaitMs(ms) {
  if (ms > 0) Atomics.wait(SLEEP_BUFFER, 0, 0, ms);
}

// Write to a temp file in the same directory, then rename over the target, so readers never see a partial file.
export function atomicWriteFile(filePath, content, { mode } = {}) {
  mkdirSync(dirname(filePath), { recursive: true });
  const temp = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  let renamed = false;
  try {
    writeFileSync(temp, content, { flag: 'wx', ...(typeof content === 'string' ? { encoding: 'utf8' } : {}), ...(mode != null ? { mode } : {}) });
    const retryUntil = Date.now() + 1500;
    for (let attempt = 0; ; attempt++) {
      try {
        renameSync(temp, filePath);
        renamed = true;
        break;
      } catch (err) {
        // On Windows another process (an editor, an antivirus scan) may briefly hold the destination open.
        if (process.platform !== 'win32' || !RETRYABLE_RENAME_CODES.has(err?.code) || Date.now() >= retryUntil) throw err;
        syncWaitMs(Math.min(10 * (attempt + 1), 120));
      }
    }
    if (process.platform !== 'win32' && mode != null) {
      try { chmodSync(filePath, mode); } catch {}
    }
  } finally {
    if (!renamed) {
      try { unlinkSync(temp); } catch {}
    }
  }
}

export function atomicWriteJson(filePath, data, opts = {}) {
  atomicWriteFile(filePath, JSON.stringify(data, null, 2) + '\n', opts);
}
