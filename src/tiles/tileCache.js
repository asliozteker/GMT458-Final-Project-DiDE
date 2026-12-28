'use strict';

const crypto = require('crypto');
const zlib = require('zlib');

/**
 * Bounded LRU in-memory cache for binary Mapbox Vector Tiles (.mvt).
 * Stores pre-gzipped tile payloads plus ETags so repeated map pan/zoom requests
 * return in sub-millisecond time without re-querying PostGIS.
 */

function gzipAsync(buf, level = 4) {
  return new Promise((resolve, reject) => {
    zlib.gzip(buf, { level }, (err, out) => {
      if (err) reject(err);
      else resolve(out);
    });
  });
}

class TileCache {
  constructor(options = {}) {
    this.maxEntries = Number(options.maxEntries) || 1500;
    this.maxBytes = Number(options.maxBytes) || 64 * 1024 * 1024; // 64 MB
    this.ttlMs = Number(options.ttlMs) || 5 * 60 * 1000; // 5 minutes
    this.gzipLevel = Number.isInteger(options.gzipLevel) ? options.gzipLevel : 4;
    this._map = new Map();
    this._bytes = 0;
    this._stats = { hits: 0, misses: 0, bypasses: 0, invalidations: 0 };
  }

  get(key) {
    const entry = this._map.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= Date.now()) {
      this._delete(key, entry);
      return null;
    }
    this._map.delete(key);
    this._map.set(key, entry);
    return entry;
  }

  async set(key, rawBuf, ttlMs = this.ttlMs) {
    const raw = Buffer.isBuffer(rawBuf) ? rawBuf : Buffer.alloc(0);
    const empty = raw.length === 0;
    const gz = !empty && raw.length >= 128 ? await gzipAsync(raw, this.gzipLevel) : null;
    const etag = empty
      ? '"mvt-empty"'
      : `"mvt-${crypto.createHash('sha1').update(raw).digest('hex').slice(0, 20)}"`;
    const size = raw.length + (gz ? gz.length : 0);

    if (size > this.maxBytes) {
      return { raw, gz, empty, etag, size, cached: false };
    }

    const existing = this._map.get(key);
    if (existing) this._delete(key, existing);

    while ((this._map.size >= this.maxEntries || this._bytes + size > this.maxBytes) && this._map.size > 0) {
      const oldestKey = this._map.keys().next().value;
      this._delete(oldestKey, this._map.get(oldestKey));
    }

    const entry = {
      raw,
      gz,
      empty,
      etag,
      size,
      expiresAt: Date.now() + ttlMs
    };
    this._map.set(key, entry);
    this._bytes += size;
    return { ...entry, cached: true };
  }

  _delete(key, entry) {
    if (!entry) return;
    this._map.delete(key);
    this._bytes = Math.max(0, this._bytes - entry.size);
  }

  invalidateLayer(layerName) {
    const token = `:${String(layerName || '').toLowerCase()}:`;
    let removed = 0;
    for (const [k, v] of this._map.entries()) {
      if (k.includes(token)) {
        this._delete(k, v);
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
  TileCache
};
