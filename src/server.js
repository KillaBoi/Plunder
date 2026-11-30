import crypto from 'node:crypto';
import express from 'express';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { Plunderer } from './redeem.js';
import { PORT, PUBLIC_DIR } from './config.js';
import { clearSession, sessionMeta, writeCookieJarFromHeader } from './session.js';
import { createImageStore } from './images.js';

export function startServer({ port = PORT, loginProvider = null, transport = null, imageFetcher = null, quiet = false } = {}) {
  const plunderer = new Plunderer({ loginProvider });
  if (transport) plunderer.setTransport(transport);
  const images = createImageStore(imageFetcher ? { fetcher: imageFetcher } : {});

  const app = express();
  app.use(express.json({ limit: '1mb' }));
  const imageAuthToken = crypto.randomBytes(32).toString('base64url');
  app.use(express.static(PUBLIC_DIR));

  const canUseImageProxy = (req) => {
    const fetchSite = req.get('Sec-Fetch-Site');
    if (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none') return false;
    const supplied = String(req.query.t || '');
    if (!supplied) return false;
    const actual = Buffer.from(supplied);
    const expected = Buffer.from(imageAuthToken);
    return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
  };

  const sseClients = new Set();
  const broadcast = (event, data) => {
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of sseClients) res.write(payload);
  };

  plunderer.on('log', (d) => broadcast('log', d));
  plunderer.on('progress', (d) => broadcast('progress', d));
  plunderer.on('shop', (d) => broadcast('shop', d));
  plunderer.on('claimed', (d) => broadcast('claimed', d));
  plunderer.on('status', (d) => broadcast('status', d));

  const status = () => plunderer.summary(sessionMeta());
  const fail = (res, err) => {
    const code = err.code === 'not_logged_in' ? 401 : err.code === 'rate_limited' ? 429 : 500;
    res.status(code).json({ error: err.message, code: err.code || 'error' });
  };

  app.get('/api/status', (req, res) => res.json(status()));

  app.get('/api/debug/offer', (req, res) => {
    const node = plunderer.findRawOffer(String(req.query.title || ''));
    if (!node) return res.status(404).json({ error: 'not found' });
    res.json(node);
  });

  // Offer detail (what the website shows when you click a tile).
  app.get('/api/offer/:urlName', async (req, res) => {
    try {
      res.json(await plunderer.getOffer(req.params.urlName));
    } catch (err) {
      fail(res, err);
    }
  });

  // Item images are proxied and cached locally (see images.js).
  app.get('/img', async (req, res) => {
    if (!canUseImageProxy(req)) return res.status(403).end();
    const url = String(req.query.u || '');
    try {
      const img = await images.get(url);
      if (img.status !== 200) return res.status(img.status === 400 ? 400 : img.status === 503 ? 503 : 502).end();
      res.set('Content-Type', img.type || 'application/octet-stream');
      res.set('X-Content-Type-Options', 'nosniff');
      res.set('Cache-Control', 'private, max-age=86400');
      res.vary('Sec-Fetch-Site');
      if (img.file) {
        return res.sendFile(img.file, (error) => {
          if (!error) return;
          if (!res.headersSent) res.status(502).end();
          else res.destroy(error);
        });
      }
      res.send(img.body);
    } catch {
      res.status(502).end();
    }
  });

  app.get('/api/shop', async (req, res) => {
    try {
      res.json(await plunderer.refreshShop({ force: req.query.force === '1' }));
    } catch (err) {
      fail(res, err);
    }
  });

  app.post('/api/refresh', async (req, res) => {
    try {
      res.json(await plunderer.refreshShop({ force: true }));
    } catch (err) {
      fail(res, err);
    }
  });

  app.post('/api/redeem', async (req, res) => {
    try {
      const { offerIds = null, retryFailed = true } = req.body || {};
      if (plunderer.isRunning) return res.status(409).json({ error: 'A plunder run is already in progress.' });
      res.status(202).json({ started: true });
      await plunderer.runRedeem({ offerIds, retryFailed, source: 'manual' });
    } catch (err) {
      if (!res.headersSent) fail(res, err);
      else plunderer.log('error', `Plunder failed to start: ${err.message}`);
    }
  });

  app.post('/api/stop', (req, res) => {
    res.json({ stopped: plunderer.stop() });
  });

  app.post('/api/settings', async (req, res) => {
    try {
      res.json(await plunderer.setSettings(req.body || {}));
    } catch (err) {
      fail(res, err);
    }
  });

  app.post('/api/login', async (req, res) => {
    if (plunderer.loginBusy) return res.status(409).json({ error: 'A login window is already open.' });
    res.status(202).json({ started: true });
    plunderer.login().catch((err) => plunderer.log('error', `Login failed: ${err.message}`));
  });

  app.post('/api/logout', (req, res) => {
    clearSession();
    plunderer.auth = { state: 'logged_out', checkedAt: Date.now(), error: null };
    plunderer.log('info', 'Saved session removed.');
    broadcast('status', status());
    res.json({ ok: true });
  });

  // Manual fallback: paste the Cookie request header from the browser's DevTools.
  app.post('/api/cookies', async (req, res) => {
    try {
      const { cookieHeader = '', userAgent } = req.body || {};
      const count = writeCookieJarFromHeader(cookieHeader, { userAgent });
      if (!count) return res.status(400).json({ error: 'No cookies found. Paste the whole cookie: header value.' });
      plunderer.log('info', `Imported ${count} cookies by hand.`);
      const shop = await plunderer.refreshShop({ force: true });
      if (!shop) return res.status(401).json({ error: 'Cookies saved, but Epic says you are not logged in.' });
      plunderer.log('success', `Logged in as ${shop.account.displayName || 'pirate'} (imported cookies).`);
      broadcast('status', status());
      res.json({ ok: true, displayName: shop.account.displayName });
    } catch (err) {
      fail(res, err);
    }
  });

  app.get('/api/events', (req, res) => {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write(`event: snapshot\ndata: ${JSON.stringify({ status: status(), shop: plunderer.shop, logs: plunderer.logs.slice(-100) })}\n\n`);
    sseClients.add(res);
    const heartbeat = setInterval(() => res.write(': ping\n\n'), 15_000);
    req.on('close', () => {
      clearInterval(heartbeat);
      sseClients.delete(res);
    });
  });

  return new Promise((resolve) => {
    const server = app.listen(port, '127.0.0.1', () => {
      const actualPort = server.address().port;
      if (!quiet) console.log(`\n  Plunder running at http://127.0.0.1:${actualPort}/#imageToken=${imageAuthToken}\n`);
      plunderer.refreshShop().catch((err) => {
        if (err.code === 'not_logged_in') plunderer.log('warn', 'Not logged in yet. Open the app and press Log in.');
        else plunderer.log('error', `Initial shop refresh failed: ${err.message}`);
      });
      resolve({ server, plunderer, port: actualPort, imageAuthToken });
    });
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  startServer({ port: PORT });
}
