'use strict';

/**
 * Startup configuration validation, HTTP security headers, and lightweight
 * sliding-window rate limiting for authentication endpoints.
 */

function validateRuntimeConfig(env = process.env) {
  const warnings = [];
  const errors = [];

  const portRaw = String(env.PORT ?? '').trim();
  const port = portRaw === '' ? 3000 : parseInt(portRaw, 10);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    errors.push(`PORT must be an integer between 1 and 65535 (got "${portRaw}").`);
  }

  const jwtSecret = String(env.JWT_SECRET ?? '').trim();
  if (!jwtSecret) {
    errors.push('JWT_SECRET is missing or empty. Set a strong random secret in .env.');
  } else if (jwtSecret.length < 16 || jwtSecret === 'dev-secret') {
    warnings.push('JWT_SECRET is weak or uses a default value; use a 32+ character random secret in production.');
  }

  const corsRaw = String(env.CORS_ORIGIN ?? '').trim();
  const corsOrigins = corsRaw
    ? corsRaw.split(',').map((s) => s.trim()).filter(Boolean)
    : [`http://localhost:${port}`];

  if (!corsRaw) {
    warnings.push(`CORS_ORIGIN is not set; defaulting to http://localhost:${port}.`);
  }

  return { port, jwtSecret, corsOrigins, warnings, errors };
}

function createSecurityHeadersMiddleware() {
  return function securityHeadersMiddleware(_req, res, next) {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    // Preserve Geolocation, Camera, and Microphone for DiDE field reporting on same origin
    res.setHeader('Permissions-Policy', 'geolocation=(self), camera=(self), microphone=(self)');
    next();
  };
}

function createAuthRateLimiter(options = {}) {
  const windowMs = Number(options.windowMs) || 60 * 1000;
  const maxRequests = Number(options.maxRequests) || 30;
  const maxKeys = Number(options.maxKeys) || 10000;
  const buckets = new Map();

  function getClientIp(req) {
    const fwd = req.headers && req.headers['x-forwarded-for'];
    if (fwd) return String(fwd).split(',')[0].trim();
    return String(req.ip || (req.socket && req.socket.remoteAddress) || 'unknown');
  }

  function middleware(req, res, next) {
    if (maxRequests <= 0) return next();
    const now = Date.now();
    const ip = getClientIp(req);
    let timestamps = buckets.get(ip);

    if (!timestamps) {
      if (buckets.size >= maxKeys) {
        // Evict oldest tracked IP to bound memory under spoofed-IP traffic
        const oldestKey = buckets.keys().next().value;
        if (oldestKey !== undefined) buckets.delete(oldestKey);
      }
      timestamps = [];
      buckets.set(ip, timestamps);
    }

    const cutoff = now - windowMs;
    while (timestamps.length && timestamps[0] <= cutoff) {
      timestamps.shift();
    }

    if (timestamps.length >= maxRequests) {
      const retryAfterSec = Math.max(1, Math.ceil((timestamps[0] + windowMs - now) / 1000));
      res.setHeader('Retry-After', String(retryAfterSec));
      return res.status(429).json({
        error: 'too_many_requests',
        message: 'Too many authentication attempts. Please try again shortly.',
        retry_after_seconds: retryAfterSec
      });
    }

    timestamps.push(now);
    return next();
  }

  middleware._buckets = buckets;
  return middleware;
}

module.exports = {
  validateRuntimeConfig,
  createSecurityHeadersMiddleware,
  createAuthRateLimiter
};
