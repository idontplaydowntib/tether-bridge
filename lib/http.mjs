import { request } from 'node:http';

// Plain node:http to 127.0.0.1 without connection reuse, so no proxy settings in the environment can route bridge
// traffic elsewhere and no idle socket outlives the call.
export function httpJson({ port, method = 'GET', path, token, body, timeoutMs = 15_000, signal, host = '127.0.0.1' }) {
  return new Promise(resolvePromise => {
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body), 'utf8');
    const headers = { accept: 'application/json', host: `${host}:${port}`, connection: 'close' };
    if (token) headers.authorization = `Bearer ${token}`;
    if (payload) { headers['content-type'] = 'application/json'; headers['content-length'] = payload.length; }
    const req = request({ host: '127.0.0.1', port, method, path, headers, timeout: timeoutMs, signal, agent: false }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        let data = null;
        try { data = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch {}
        resolvePromise({ status: res.statusCode, data });
      });
      res.on('error', error => resolvePromise({ status: 0, error }));
    });
    req.on('timeout', () => req.destroy(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })));
    req.on('error', error => resolvePromise({ status: 0, error }));
    if (payload) req.write(payload);
    req.end();
  });
}
