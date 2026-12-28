'use strict';

const zlib = require('zlib');

/**
 * Non-blocking JSON gzip compression middleware.
 * Replaces synchronous zlib.gzipSync() so large spatial JSON payloads do not
 * block the single-threaded Node.js event loop under concurrent Web-GIS load.
 */

function acceptsGzip(req) {
  return /\bgzip\b/i.test(String((req && req.headers && req.headers['accept-encoding']) || ''));
}

function createAsyncGzipMiddleware(options = {}) {
  const threshold = Number.isInteger(options.threshold) ? options.threshold : 2048;
  const level = Number.isInteger(options.level) ? options.level : 4;

  return function asyncGzipMiddleware(req, res, next) {
    if (!acceptsGzip(req)) return next();

    const origJson = res.json.bind(res);
    res.json = function asyncGzipJson(obj) {
      if (res.headersSent || res.get('Content-Encoding')) {
        return origJson(obj);
      }

      let body;
      try {
        body = JSON.stringify(obj);
      } catch {
        return origJson(obj);
      }

      if (body === undefined || Buffer.byteLength(body, 'utf8') < threshold) {
        return origJson(obj);
      }

      const rawBuf = Buffer.from(body, 'utf8');
      zlib.gzip(rawBuf, { level }, (err, gz) => {
        if (res.headersSent || res.writableEnded) return;
        if (err || !gz || gz.length >= rawBuf.length) {
          if (!res.get('Content-Type')) {
            res.set('Content-Type', 'application/json; charset=utf-8');
          }
          res.set('Content-Length', String(rawBuf.length));
          res.end(rawBuf);
          return;
        }

        if (!res.get('Content-Type')) {
          res.set('Content-Type', 'application/json; charset=utf-8');
        }
        res.set('Content-Encoding', 'gzip');
        res.append('Vary', 'Accept-Encoding');
        res.set('Content-Length', String(gz.length));
        res.end(gz);
      });

      return res;
    };

    next();
  };
}

module.exports = {
  acceptsGzip,
  createAsyncGzipMiddleware
};
