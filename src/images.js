import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { IMG_CACHE_DIR, readJson, SESSION_FILE } from './config.js';

const ALLOWED_HOSTS = /(^|\.)(ucs-images\.fortnite\.com|fortnite\.com|epicgames\.com|unrealengine\.com)$/;
const ALLOWED_IMAGE_TYPES = new Set(['image/avif', 'image/gif', 'image/jpeg', 'image/png', 'image/webp']);
const MAX_CONCURRENT = 3;
const MAX_WAITING = 32;
const MAX_REDIRECTS = 5;
const SPACING_MS = 250;
export const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_CACHE_BYTES = 256 * 1024 * 1024;
const MAX_CACHE_ITEMS = 500;
const MAX_CACHE_AGE_MS = 30 * 24 * 60 * 60_000;
const FAILURE_CACHE_AGE_MS = 10 * 60_000;
const CURL_TRAILER_ALLOWANCE = 64 * 1024;

export function canonicalImageUrl(value) {
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.port) return null;
    if (!ALLOWED_HOSTS.test(parsed.hostname)) return null;
    parsed.hash = '';
    return parsed.href;
  } catch {
    return null;
  }
}

export function isAllowedImageUrl(url) {
  return canonicalImageUrl(url) !== null;
}

function allowedImageType(value) {
  const type = String(value || '')
    .split(';', 1)[0]
    .trim()
    .toLowerCase();
  return ALLOWED_IMAGE_TYPES.has(type) ? type : null;
}

function curlFetcher(url, { maxBytes = MAX_IMAGE_BYTES } = {}) {
  const ua =
    readJson(SESSION_FILE, {})?.userAgent ||
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
  return new Promise((resolve, reject) => {
    const child = spawn(
      'curl',
      [
        '-q',
        '-sS',
        '--max-time',
        '45',
        '--proto',
        '=https',
        '--max-filesize',
        String(maxBytes),
        '-H',
        `User-Agent: ${ua}`,
        '-H',
        'Referer: https://www.fortnite.com/item-shop',
        '-w',
        '\n__CT__%{content_type}\n__STATUS__%{http_code}\n__REDIRECT__%{redirect_url}',
        '--',
        url,
      ],
      { windowsHide: true },
    );
    const chunks = [];
    let size = 0;
    let err = '';
    let tooLarge = false;
    let settled = false;

    const finish = (callback) => {
      if (settled) return;
      settled = true;
      callback();
    };

    child.stdout.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes + CURL_TRAILER_ALLOWANCE) {
        tooLarge = true;
        child.kill();
        return;
      }
      chunks.push(chunk);
    });
    child.stderr.on('data', (chunk) => {
      if (err.length < 8192) err += chunk.toString('utf8', 0, 8192 - err.length);
    });
    child.on('error', (error) => finish(() => reject(error)));
    child.on('close', (code) => {
      if (tooLarge) {
        const error = new Error('Image exceeds the download limit');
        error.code = 'image_too_large';
        return finish(() => reject(error));
      }
      if (code !== 0) return finish(() => reject(new Error(`curl ${code}: ${err.trim()}`)));

      const output = Buffer.concat(chunks, size);
      const marker = output.lastIndexOf('\n__CT__');
      if (marker === -1) return finish(() => reject(new Error('Unexpected curl output')));
      const trailer = output.subarray(marker).toString('utf8');
      const status = Number((trailer.match(/__STATUS__(\d+)/) || [])[1] || 0);
      const type = (trailer.match(/__CT__([^\n]*)/) || [])[1] || '';
      const location = (trailer.match(/__REDIRECT__([^\n]*)/) || [])[1] || '';
      const body = output.subarray(0, marker);
      if (body.length > maxBytes) {
        const error = new Error('Image exceeds the download limit');
        error.code = 'image_too_large';
        return finish(() => reject(error));
      }
      finish(() => resolve({ status, type, location, body }));
    });
  });
}

/**
 * Downloads item images into a bounded disk cache and serves them to the UI so
 * the CDN's referer rules and rate limits are handled centrally.
 */
export function createImageStore({ fetcher = curlFetcher, cacheDir = IMG_CACHE_DIR } = {}) {
  fs.mkdirSync(cacheDir, { recursive: true });
  const inflight = new Map();
  let active = 0;
  let lastStart = 0;
  let cacheMutation = Promise.resolve();
  const waiting = [];

  const key = (url) => crypto.createHash('sha256').update(url).digest('hex');
  const metaPath = (k) => path.join(cacheDir, `${k}.json`);
  const bodyPath = (k) => path.join(cacheDir, `${k}.bin`);

  function mutateCache(operation) {
    const result = cacheMutation.then(operation);
    cacheMutation = result.catch(() => {});
    return result;
  }

  async function removeFile(file) {
    try {
      await fs.promises.unlink(file);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }

  async function removeEntry(k) {
    await Promise.all([removeFile(metaPath(k)), removeFile(bodyPath(k))]);
  }

  async function trimCache({ maxItems = MAX_CACHE_ITEMS, maxBytes = MAX_CACHE_BYTES } = {}) {
    const entries = [];
    let totalBytes = 0;
    const now = Date.now();
    const directory = await fs.promises.opendir(cacheDir);

    for await (const dirent of directory) {
      const metaMatch = /^([a-f0-9]{64})\.json$/.exec(dirent.name);
      const bodyMatch = /^([a-f0-9]{64})\.bin$/.exec(dirent.name);

      if (bodyMatch) {
        try {
          await fs.promises.access(metaPath(bodyMatch[1]));
        } catch (error) {
          if (error.code !== 'ENOENT') throw error;
          await removeFile(bodyPath(bodyMatch[1]));
        }
        continue;
      }
      if (!metaMatch) continue;

      const k = metaMatch[1];
      try {
        const [rawMeta, metaStat] = await Promise.all([fs.promises.readFile(metaPath(k), 'utf8'), fs.promises.stat(metaPath(k))]);
        const meta = JSON.parse(rawMeta);
        const age = now - Number(meta.at);
        const failureExpired = meta.status !== 200 && (!Number.isFinite(age) || age > FAILURE_CACHE_AGE_MS);
        const successExpired = meta.status === 200 && (!Number.isFinite(age) || age > MAX_CACHE_AGE_MS);
        if (failureExpired || successExpired) {
          await removeEntry(k);
          continue;
        }

        let bodyBytes = 0;
        if (meta.status === 200) {
          const bodyStat = await fs.promises.stat(bodyPath(k));
          if (!allowedImageType(meta.type) || bodyStat.size < 1 || bodyStat.size > MAX_IMAGE_BYTES) {
            await removeEntry(k);
            continue;
          }
          bodyBytes = bodyStat.size;
        } else {
          await removeFile(bodyPath(k));
        }

        const entry = { key: k, bytes: metaStat.size + bodyBytes, lastAccess: metaStat.mtimeMs };
        entries.push(entry);
        totalBytes += entry.bytes;

        while (entries.length > maxItems || totalBytes > maxBytes) {
          entries.sort((a, b) => a.lastAccess - b.lastAccess || a.key.localeCompare(b.key));
          const victim = entries.shift();
          totalBytes -= victim.bytes;
          await removeEntry(victim.key);
        }
      } catch {
        await removeEntry(k);
      }
    }
  }

  async function readDisk(k, url) {
    try {
      const meta = JSON.parse(await fs.promises.readFile(metaPath(k), 'utf8'));
      const age = Date.now() - Number(meta.at);
      if (canonicalImageUrl(meta.url) !== url) return null;
      if (meta.status !== 200) {
        if (!Number.isFinite(age) || age > FAILURE_CACHE_AGE_MS) return null;
        void fs.promises.utimes(metaPath(k), new Date(), new Date()).catch(() => {});
        return { status: meta.status || 502, type: 'text/plain', body: Buffer.alloc(0) };
      }
      if (!Number.isFinite(age) || age > MAX_CACHE_AGE_MS) return null;

      const type = allowedImageType(meta.type);
      const bodyStat = await fs.promises.stat(bodyPath(k));
      if (!type || bodyStat.size < 1 || bodyStat.size > MAX_IMAGE_BYTES) return null;
      void fs.promises.utimes(metaPath(k), new Date(), new Date()).catch(() => {});
      return { status: 200, type, file: bodyPath(k) };
    } catch {
      return null;
    }
  }

  async function persist(k, meta, body = null) {
    const encodedMeta = Buffer.from(JSON.stringify(meta));
    const incomingBytes = encodedMeta.length + (body?.length || 0);
    if (incomingBytes > MAX_CACHE_BYTES) return false;

    try {
      await mutateCache(async () => {
        await removeEntry(k);
        await trimCache({ maxItems: MAX_CACHE_ITEMS - 1, maxBytes: MAX_CACHE_BYTES - incomingBytes });
        try {
          if (body) await fs.promises.writeFile(bodyPath(k), body);
          await fs.promises.writeFile(metaPath(k), encodedMeta);
        } catch (error) {
          await removeEntry(k).catch(() => {});
          throw error;
        }
      });
      return true;
    } catch {
      return false;
    }
  }

  async function fetchAllowed(initialUrl) {
    let currentUrl = initialUrl;
    for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects++) {
      const result = await fetcher(currentUrl, { maxBytes: MAX_IMAGE_BYTES });
      if (result.status < 300 || result.status >= 400) return result;
      if (!result.location || redirects === MAX_REDIRECTS) return { status: 502, type: 'text/plain', body: Buffer.alloc(0) };

      let nextUrl;
      try {
        nextUrl = canonicalImageUrl(new URL(result.location, currentUrl).href);
      } catch {
        nextUrl = null;
      }
      if (!nextUrl) return { status: 502, type: 'text/plain', body: Buffer.alloc(0) };
      currentUrl = nextUrl;
    }
    return { status: 502, type: 'text/plain', body: Buffer.alloc(0) };
  }

  function pump() {
    while (active < MAX_CONCURRENT && waiting.length) {
      const job = waiting.shift();
      active++;
      void (async () => {
        const now = Date.now();
        const startAt = Math.max(now, lastStart + SPACING_MS);
        lastStart = startAt;
        if (startAt > now) await new Promise((resolve) => setTimeout(resolve, startAt - now));
        try {
          job.resolve(await job.fn());
        } catch (error) {
          job.reject(error);
        } finally {
          active--;
          pump();
        }
      })();
    }
  }

  function schedule(fn) {
    if (active >= MAX_CONCURRENT && waiting.length >= MAX_WAITING) return null;
    const result = new Promise((resolve, reject) => waiting.push({ fn, resolve, reject }));
    pump();
    return result;
  }

  async function get(value) {
    const url = canonicalImageUrl(value);
    if (!url) return { status: 400, type: 'text/plain', body: Buffer.from('not allowed') };

    const k = key(url);
    const cached = await readDisk(k, url);
    if (cached) return cached;
    if (inflight.has(url)) return inflight.get(url);

    const scheduled = schedule(async () => {
      let result;
      try {
        result = await fetchAllowed(url);
      } catch {
        await persist(k, { url, status: 502, type: 'text/plain', at: Date.now() });
        return { status: 502, type: 'text/plain', body: Buffer.alloc(0) };
      }

      const type = allowedImageType(result.type);
      if (result.status === 200 && type && result.body?.length && result.body.length <= MAX_IMAGE_BYTES) {
        const saved = await persist(k, { url, status: 200, type, at: Date.now() }, result.body);
        return saved ? { status: 200, type, file: bodyPath(k) } : { status: 502, type: 'text/plain', body: Buffer.alloc(0) };
      }

      const status = result.status === 200 ? 502 : result.status || 502;
      await persist(k, { url, status, type: type || 'text/plain', at: Date.now() });
      return { status, type: type || 'text/plain', body: Buffer.alloc(0) };
    });
    if (!scheduled) return { status: 503, type: 'text/plain', body: Buffer.alloc(0) };

    inflight.set(url, scheduled);
    try {
      return await scheduled;
    } finally {
      inflight.delete(url);
    }
  }

  void mutateCache(() => trimCache()).catch(() => {});
  return { get };
}
