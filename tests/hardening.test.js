'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  validateRuntimeConfig,
  createSecurityHeadersMiddleware,
  createAuthRateLimiter
} = require('../src/security/hardening');

test('validateRuntimeConfig validates PORT, JWT_SECRET, and CORS_ORIGIN cleanly', () => {
  const ok = validateRuntimeConfig({
    PORT: '4000',
    JWT_SECRET: 'a-very-strong-random-secret-key-2026',
    CORS_ORIGIN: 'https://dide.example.com,http://localhost:4000'
  });
  assert.equal(ok.errors.length, 0);
  assert.equal(ok.warnings.length, 0);
  assert.equal(ok.port, 4000);
  assert.deepEqual(ok.corsOrigins, ['https://dide.example.com', 'http://localhost:4000']);

  const bad = validateRuntimeConfig({ PORT: '99999', JWT_SECRET: '' });
  assert.equal(bad.errors.length, 2);

  const defaults = validateRuntimeConfig({ JWT_SECRET: 'dev-secret' });
  assert.equal(defaults.errors.length, 0);
  assert.equal(defaults.port, 3000);
  assert.ok(defaults.warnings.length >= 2);
});

test('createSecurityHeadersMiddleware sets hardening headers while preserving Geolocation/Camera', () => {
  const mw = createSecurityHeadersMiddleware();
  const headers = {};
  let nextCalled = false;
  mw({}, { setHeader: (k, v) => { headers[k] = v; } }, () => { nextCalled = true; });
  assert.equal(nextCalled, true);
  assert.equal(headers['X-Content-Type-Options'], 'nosniff');
  assert.equal(headers['X-Frame-Options'], 'SAMEORIGIN');
  assert.match(headers['Permissions-Policy'], /geolocation=\(self\)/);
  assert.match(headers['Permissions-Policy'], /camera=\(self\)/);
});

test('createAuthRateLimiter blocks requests exceeding window quota with 429', () => {
  const limiter = createAuthRateLimiter({ windowMs: 10000, maxRequests: 2 });
  const req = { ip: '10.0.0.5', headers: {} };
  let passed = 0;
  let statusCode = 200;
  let body = null;
  const res = {
    setHeader: () => {},
    status: (code) => { statusCode = code; return res; },
    json: (obj) => { body = obj; return res; }
  };

  limiter(req, res, () => { passed++; });
  limiter(req, res, () => { passed++; });
  limiter(req, res, () => { passed++; });

  assert.equal(passed, 2);
  assert.equal(statusCode, 429);
  assert.equal(body.error, 'too_many_requests');
});
