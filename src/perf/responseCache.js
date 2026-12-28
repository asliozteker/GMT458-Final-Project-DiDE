'use strict';

const crypto = require('crypto');
const zlib = require('zlib');
const { acceptsGzip } = require('./asyncGzip');

/**
 * Bounded LRU response cache storing pre-serialized and pre-gzipped JSON buffers
 * with ETag support and prefix-based invalidation on spatial write operations.
 */

function parseBboxParam(raw) {
  if (raw == null || String(raw).trim() === '') return null;
  const parts = String(raw).split(',').map((s) => Number(s.trim()));
  if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n))) {
    return { error: 'bbox must contain 4 finite numbers: minLng,minLat,maxLng,maxLat' };
  }
  const [minLng, minLat, maxLng, maxLat] = parts;
  if (minLng < -180 || maxLng > 180 || minLat < -90 || maxLat > 90) {
    return { error: 'bbox coordinates out of WGS84 bounds' };
  }
  if (minLng >= maxLng || minLat >= maxLat) {
    return { error: 'bbox must satisfy minLng < maxLng and minLat < maxLat' };
  }
  return { minLng, minLat, maxLng, maxLat };
}

function gzipBufferAsync(buf, level = 4) {
  return new Promise((resolve, reject) => {
    zlib.gzip(buf, { level }, (err, out) => {
      if (err) reject(err);
      else resolve(out);
    });
  });
}

class ResponseCache {
  constructor(options = {}) {
    this.maxEntries = Number(options.maxEntries) || 256;
    this.maxBytes = Number(options.maxBytes) || 32 * 1024 * 1024; // 32 MB
    this.ttlMs = Number(options.ttlMs) || 30 * 1000;
    this.gzipLevel = Number.isInteger(options.gzipLevel) ? options.gzipLevel : 4;
    this._map = new Map();
    this._bytes = 0;
    this._stats = { hits: 0, misses: 0, bypasses: 0, invalidations: 0 };
  }

  get(key) {
    const entry = this._map.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= Date.now()) {
      this._deleteEntry(key, entry);
      return null;
    }
    // Refresh LRU order
    this._map.delete(key);
    this._map.set(key, entry);
    return entry;
  }

  async setJson(key, payloadObj, ttlMs = this.ttlMs) {
    const json = JSON.stringify(payloadObj);
    const raw = Buffer.from(json, 'utf8');
    const gz = raw.length >= 1024 ? await gzipBufferAsync(raw, this.gzipLevel) : null;
    const etag = `"dide-${crypto.createHash('sha1').update(raw).digest('hex').slice(0, 20)}"`;
    const size = raw.length + (gz ? gz.length : 0);

    if (size > this.maxBytes) {
      return { raw, gz, etag, size, cached: false };
    }

    const existing = this._map.get(key);
    if (existing) this._deleteEntry(key, existing);

    while ((this._map.size >= this.maxEntries || this._bytes + size > this.maxBytes) && this._map.size > 0) {
      const oldestKey = this._map.keys().next().value;
      this._deleteEntry(oldestKey, this._map.get(oldestKey));
    }

    const entry = {
      raw,
      gz,
      etag,
      size,
      expiresAt: Date.now() + ttlMs
    };
    this._map.set(key, entry);
    this._bytes += size;
    return { ...entry, cached: true };
  }

  _deleteEntry(key, entry) {
    if (!entry) return;
    this._map.delete(key);
    this._bytes = Math.max(0, this._bytes - entry.size);
  }

  invalidateByPrefix(prefix) {
    let removed = 0;
    for (const [k, v] of this._map.entries()) {
      if (k.startsWith(prefix)) {
        this._deleteEntry(k, v);
        removed++;
      }
    }
    this._stats.invalidations += removed;
    return removed;
  }

  invalidateAll() {
    const removed = this._map.size;
    this._map.clear();
    this._bytes = 0;
    this._stats.invalidations += removed;
    return removed;
  }

  sendCachedEntry(req, res, entry, cacheStatus, queryMs) {
    res.setHeader('ETag', entry.etag);
    res.setHeader('Cache-Control', 'public, max-age=0, must-revalidate');
    res.setHeader('Vary', 'Accept-Encoding');
    res.setHeader('X-DiDe-Cache', cacheStatus);
    if (queryMs != null) {
      res.setHeader('X-Query-Time-Ms', Number(queryMs).toFixed(2));
    }

    if (req.headers['if-none-match'] === entry.etag) {
      return res.status(304).end();
    }

    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    if (entry.gz && acceptsGzip(req)) {
      res.setHeader('Content-Encoding', 'gzip');
      res.setHeader('Content-Length', String(entry.gz.length));
      return res.end(entry.gz);
    }

    res.setHeader('Content-Length', String(entry.raw.length));
    return res.end(entry.raw);
  }

  recordHit() { this._stats.hits++; }
  recordMiss() { this._stats.misses++; }
  recordBypass() { this._stats.bypasses++; }

  stats() {
    const total = this._stats.hits + this._stats.misses;
    return {
      entries: this._map.size,
      bytes: this._bytes,
      hits: this._stats.hits,
      misses: this._stats.misses,
      bypasses: this._stats.bypasses,
      invalidations: this._stats.invalidations,
      hitRate: total > 0 ? Number((this._stats.hits / total).toFixed(4)) : 0
    };
  }
}

module.exports = {
  ResponseCache,
  parseBboxParam
};
