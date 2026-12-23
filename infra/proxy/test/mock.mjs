import { createServer } from 'node:http';

const role = process.argv[2];
const sensitive = 'private, no-store';
createServer(async (req, res) => {
  let body = '';
  for await (const chunk of req) body += chunk;
  if (role === 'frontend') {
    return res.end('frontend');
  }
  if (req.headers['x-dev-user']) {
    res.writeHead(400);
    return res.end('untrusted X-Dev-User header reached backend');
  }
  const path = new URL(req.url, 'http://backend').pathname;
  if (path === '/api/emoji-images/versioned') {
    res.writeHead(200, { 'Content-Type': 'image/png',
      'Cache-Control': 'public, max-age=31536000, immutable' });
    return res.end('image bytes');
  }
  res.setHeader('Cache-Control', path.includes('/oauth/') ? 'no-store' : sensitive);
  if (req.headers.authorization !== 'Bearer valid-token') {
    res.writeHead(401);
    return res.end('unauthenticated');
  }
  if (path === '/api/channel-pins') {
    res.writeHead(req.headers['if-none-match'] === '"pins"' ? 304 : 200, {
      'Cache-Control': 'private, no-cache', ETag: '"pins"', Vary: 'Origin, Authorization',
    });
    return res.end('{"pins":[]}');
  }
  if (path === '/api/home/images/private-redirect') {
    res.writeHead(307, { Location: 'https://example.test/signed-image' });
    return res.end();
  }
  if (path.startsWith('/api/shapes/')) {
    res.writeHead(200, { 'Content-Type': 'application/json', 'electric-offset': '42_0',
      'electric-handle': 'test-handle', Vary: 'Authorization', 'Cache-Control': 'private, no-cache' });
    res.write('[{"first":true},');
    return setTimeout(() => res.end('{"last":true}]'), 1200);
  }
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify({ method: req.method, url: req.url, body,
    authorization: req.headers.authorization, devUser: req.headers['x-dev-user'] ?? null }));
}).listen(role === 'frontend' ? 3000 : Number(process.env.PORT || 8000), '0.0.0.0');

