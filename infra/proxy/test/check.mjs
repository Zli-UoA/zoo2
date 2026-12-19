import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
const config = JSON.parse(execFileSync('docker', ['compose', '--project-directory', '.',
  '-f', 'infra/compose.stack.yaml', 'config', '--format', 'json'], { encoding: 'utf8' }));
for (const [name, service] of Object.entries(config.services)) {
  if (name !== 'proxy') assert.equal(service.ports, undefined, `${name} must not publish ports`);
}
assert.equal(config.services.proxy.ports.length, 1);
assert.equal(config.services.proxy.ports[0].host_ip, '127.0.0.1');
assert.equal(config.services.proxy.ports[0].target, 8080);
assert.equal(config.services.proxy.ports[0].published, String(process.env.PROXY_PORT || 18080));
assert.equal(config.services.frontend.build.args.VITE_API_BASE_URL, '');
assert.equal(config.services.backend.environment.ENVIRONMENT, 'production');
assert.equal(config.services.backend.environment.DEV_AUTH_ENABLED, 'false');
assert.equal(config.networks.backend.internal, true);
const base = process.env.PROXY_TEST_URL || 'http://127.0.0.1:18080';
const request = (path, options = {}) => fetch(`${base}${path}`, options);
assert.equal(await (await request('/')).text(), 'frontend');
assert.equal(await (await request('/channels/general')).text(), 'frontend');
const denied = await request('/api/channels');
assert.equal(denied.status, 401);
assert.equal(denied.headers.get('cache-control'), 'private, no-store');
assert.equal((await request('/api/channels', {
  headers: { 'X-Dev-User': 'attacker' },
})).status, 401);
const response = await request('/api/channels?limit=1', {
  method: 'POST',
  headers: {
    Authorization: 'Bearer valid-token',
    'X-Dev-User': 'attacker',
  },
  body: 'payload',
});
assert.equal(response.status, 200);
assert.equal(response.headers.get('cache-control'), 'private, no-store');
assert.deepEqual(await response.json(), {
  method: 'POST',
  url: '/api/channels?limit=1',
  body: 'payload',
  authorization: 'Bearer valid-token',
  devUser: null,
});
const stream = await request('/api/shapes/messages?offset=-1&live=true', {
  headers: { Authorization: 'Bearer valid-token' },
});
assert.equal(stream.headers.get('electric-offset'), '42_0');
assert.equal(stream.headers.get('electric-handle'), 'test-handle');
assert.equal(stream.headers.get('vary'), 'Authorization');
assert.equal(stream.headers.get('cache-control'), 'private, no-cache');
const reader = stream.body.getReader();
const first = await reader.read();
assert.equal(new TextDecoder().decode(first.value), '[{"first":true},');
assert.equal(first.done, false);
let tail = '';
while (true) {
  const chunk = await reader.read();
  if (chunk.done) break;
  tail += new TextDecoder().decode(chunk.value);
}
assert.equal(tail, '{"last":true}]');
const authorization = { Authorization: 'Bearer valid-token' };

for (const [method, path, status, cache = 'private, no-store'] of [
  ['GET', '/api/apps/v1/auth', 200],
  ['POST', '/api/apps/oauth/token', 200, 'no-store'],
  ['GET', '/api/mcp/oauth/consent', 200, 'no-store'],
  ['GET', '/api/e2ee/key_backup/versions/current', 200],
  ['HEAD', '/api/attachments/example/url', 200],
  ['POST', '/api/attachments/presign', 200],
  ['GET', '/api/home/images/private-redirect', 307],
]) {
  const res = await request(path, { method, headers: authorization, redirect: 'manual' });
  assert.equal(res.status, status, path);
  assert.equal(res.headers.get('cache-control'), cache, path);
}

for (const method of ['GET', 'HEAD']) {
  for (const conditional of [false, true]) {
    const headers = conditional ? { ...authorization, 'If-None-Match': '"pins"' } : authorization;
    const pins = await request('/api/channel-pins', { method, headers });
    assert.equal(pins.status, conditional ? 304 : 200);
    assert.equal(pins.headers.get('cache-control'), 'private, no-cache');
    assert.equal(pins.headers.get('vary'), 'Origin, Authorization');
    assert.equal(pins.headers.get('etag'), '"pins"');
    assert.equal(await pins.text(), conditional || method === 'HEAD' ? '' : '{"pins":[]}');
  }
}

const image = await request('/api/emoji-images/versioned');
assert.equal(image.status, 200);
assert.equal(image.headers.get('cache-control'), 'public, max-age=31536000, immutable');
assert.equal(await image.text(), 'image bytes');
console.log('PASS: routing, header forwarding, cache policies and Electric streaming');
