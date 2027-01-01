import { createServer } from 'node:http';

export function healthServer() {
  return createServer({ requestTimeout: 15000, headersTimeout: 10000 }, (req, res) => {
    const path = req.url.split('?')[0];
    const ok = ['GET', 'HEAD'].includes(req.method) && ['/', '/healthz'].includes(path);
    res.writeHead(ok ? 200 : 404, {
      'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store'
    });
    res.end(ok ? 'OK\n' : 'Not found\n');
  });
}
