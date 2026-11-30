import electron from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const { app, BrowserWindow, Menu, session, shell } = electron;

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// The server modules resolve their data folder at import time, so decide where
// it lives first: inside the app's userData folder once packaged, ./data in dev.
if (app.isPackaged) app.setName('Plunder');
process.env.PLUNDER_DATA_DIR ||= app.isPackaged ? app.getPath('userData') : path.join(__dirname, '..', 'data');
fs.mkdirSync(process.env.PLUNDER_DATA_DIR, { recursive: true });

const [{ startServer }, { BASE_URL, COOKIE_JAR, DATA_DIR, SESSION_FILE }, { writeCookieJar }, { MAX_IMAGE_BYTES }] = await Promise.all([
  import('../src/server.js'),
  import('../src/config.js'),
  import('../src/session.js'),
  import('../src/images.js'),
]);

const PARTITION = 'persist:plunder';
const ICON = path.join(__dirname, '..', 'assets', 'icon.png');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const chromeVersion = process.versions.chrome || '140.0.0.0';
const platform =
  process.platform === 'darwin' ? 'Macintosh; Intel Mac OS X 10_15_7' : process.platform === 'linux' ? 'X11; Linux x86_64' : 'Windows NT 10.0; Win64; x64';
// Present as a stock Chrome instead of Electron/xx so Cloudflare and Epic see a normal browser.
const UA = `Mozilla/5.0 (${platform}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${chromeVersion} Safari/537.36`;

let mainWindow = null;
let loginWindow = null;

const epicSession = () => session.fromPartition(PARTITION);

function isEpicUrl(url) {
  try {
    const { hostname } = new URL(url);
    return /(^|\.)(epicgames\.com|fortnite\.com|unrealengine\.com)$/.test(hostname);
  } catch {
    return false;
  }
}

// Chromium's own network stack with the login session's cookies. No jar juggling.
function createTransport() {
  const ses = epicSession();
  return async (pathname, { method, body, headers }) => {
    const res = await ses.fetch(`${BASE_URL}${pathname}`, {
      method,
      headers,
      body: body ?? undefined,
      redirect: 'manual',
      credentials: 'include',
    });
    return { status: res.status, body: await res.text(), retryAfter: res.headers.get('retry-after') || '' };
  };
}

// The image CDNs only serve requests referred from fortnite.com, so the local
// image proxy fetches them through the login session with that referer set.
const IMAGE_URL_PATTERNS = ['*://ucs-images.fortnite.com/*', '*://*.epicgames.com/*', '*://*.unrealengine.com/*', '*://*.fortnite.com/*'];
const IMAGE_HOSTS = /(ucs-images\.fortnite\.com|^cosmo\.|cdn\d*\.(epicgames|unrealengine)\.com|cms-assets\.unrealengine\.com)/;
function spoofImageReferer(ses) {
  ses.webRequest.onBeforeSendHeaders({ urls: IMAGE_URL_PATTERNS }, (details, callback) => {
    let host = '';
    try {
      host = new URL(details.url).hostname;
    } catch {
      // leave as is
    }
    const requestHeaders = IMAGE_HOSTS.test(host)
      ? { ...details.requestHeaders, Referer: 'https://www.fortnite.com/item-shop' }
      : details.requestHeaders;
    callback({ requestHeaders });
  });
}

async function readImageBody(res, maxBytes) {
  const declaredLength = Number(res.headers.get('content-length'));
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    const error = new Error('Image exceeds the download limit');
    error.code = 'image_too_large';
    throw error;
  }
  if (!res.body) return Buffer.alloc(0);

  const reader = res.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel().catch(() => {});
        const error = new Error('Image exceeds the download limit');
        error.code = 'image_too_large';
        throw error;
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, size);
}

function createImageFetcher() {
  const ses = epicSession();
  return async (url, { maxBytes = MAX_IMAGE_BYTES } = {}) => {
    const res = await ses.fetch(url, { credentials: 'include', redirect: 'manual' });
    const type = res.headers.get('content-type') || '';
    const location = res.headers.get('location') || '';
    if (res.status >= 300 && res.status < 400) return { status: res.status, type, location, body: Buffer.alloc(0) };
    if (res.status !== 200) return { status: res.status, type, body: Buffer.alloc(0) };
    return { status: res.status, type, body: await readImageBody(res, maxBytes) };
  };
}

async function captureSession() {
  const ses = epicSession();
  const cookies = await ses.cookies.get({ url: 'https://www.fortnite.com' });
  const state = {
    cookies: cookies.map((c) => ({
      name: c.name,
      value: c.value,
      domain: c.domain,
      path: c.path,
      expires: c.session ? -1 : c.expirationDate,
      httpOnly: c.httpOnly,
      secure: c.secure,
    })),
    userAgent: UA,
    savedAt: Date.now(),
    manual: false,
  };
  fs.writeFileSync(SESSION_FILE, JSON.stringify(state, null, 2));
  writeCookieJar(state);
  return state;
}

// fortnite.com hands anonymous visitors a cookie named EPIC_AUTH_SKIP_<clientId>,
// so the name alone proves nothing. The real session cookie is EPIC_AUTH_<clientId>
// with a long eg1 token as its value.
function isRealSessionCookie(c) {
  return /^EPIC_AUTH_(?!SKIP_)/.test(c.name) && typeof c.value === 'string' && c.value.length > 20;
}

async function hasEpicSession() {
  const cookies = await epicSession().cookies.get({ url: 'https://www.fortnite.com' });
  return cookies.some(isRealSessionCookie);
}

// Ask Epic itself: the CSRF resource only carries a token for a signed-in session.
async function verifyWithEpic() {
  try {
    const res = await epicSession().fetch(
      `${BASE_URL}/item-shop/resources/csrf-token.data?_routes=routes%2Fitem-shop.resources.csrf-token`,
      { redirect: 'manual', credentials: 'include' },
    );
    if (res.status !== 200) return false;
    const text = await res.text();
    return /"csrfToken"/.test(text);
  } catch {
    return false;
  }
}

async function electronLogin({ onStatus } = {}) {
  if (loginWindow && !loginWindow.isDestroyed()) {
    loginWindow.focus();
    return { ok: false };
  }
  const ses = epicSession();
  ses.setUserAgent(UA);

  const win = new BrowserWindow({
    width: 1120,
    height: 840,
    title: 'Sign in to Epic Games',
    icon: ICON,
    autoHideMenuBar: true,
    backgroundColor: '#0b0f1e',
    webPreferences: {
      partition: PARTITION,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
    },
  });
  loginWindow = win;
  win.setMenu(null);
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (event, url) => {
    if (!isEpicUrl(url)) {
      event.preventDefault();
      shell.openExternal(url);
    }
  });

  onStatus?.('Sign in window is open. Log in with your Epic account (2FA and all).', 'info');
  win.loadURL(`${BASE_URL}/item-shop`);

  return new Promise((resolve) => {
    let settled = false;
    let timer = null;

    const finish = async (ok) => {
      if (settled) return;
      settled = true;
      clearInterval(timer);
      if (win && !win.isDestroyed()) win.close();
      loginWindow = null;
      if (ok) {
        try {
          await captureSession();
          onStatus?.('Logged in. Session saved.', 'success');
        } catch (err) {
          onStatus?.(`Logged in, but saving the session failed: ${err.message}`, 'warn');
        }
      }
      resolve({ ok });
    };

    let verifying = false;
    timer = setInterval(async () => {
      if (settled || verifying) return;
      try {
        if (!(await hasEpicSession())) return;
        verifying = true;
        await sleep(2500); // let the auth callback finish writing cookies
        onStatus?.('Found a session cookie, checking it with Epic...', 'info');
        if (await hasEpicSession() && (await verifyWithEpic())) {
          await finish(true);
        } else {
          onStatus?.('Epic says that is not a real session yet, keep going in the window.', 'warn');
          verifying = false;
        }
      } catch {
        verifying = false;
      }
    }, 2000);

    win.on('closed', () => finish(false));
  });
}

function createMainWindow(port, imageAuthToken) {
  mainWindow = new BrowserWindow({
    width: 1400,
    height: 940,
    minWidth: 980,
    minHeight: 640,
    title: 'Plunder',
    icon: ICON,
    backgroundColor: '#090c17',
    show: false,
    autoHideMenuBar: true,
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, spellcheck: false },
  });
  mainWindow.setMenu(null);
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (!url.startsWith(`http://127.0.0.1:${port}`)) {
      event.preventDefault();
      shell.openExternal(url);
    }
  });
  mainWindow.loadURL(`http://127.0.0.1:${port}/#imageToken=${imageAuthToken}`);
  mainWindow.once('ready-to-show', () => mainWindow.show());
  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  Menu.setApplicationMenu(null);

  app.whenReady().then(async () => {
    app.setAppUserModelId('app.plunder.desktop');
    session.defaultSession.setUserAgent(UA);
    epicSession().setUserAgent(UA);
    spoofImageReferer(epicSession());

    const { server, plunderer, port, imageAuthToken } = await startServer({
      port: 0,
      quiet: true,
      loginProvider: electronLogin,
      transport: createTransport(),
      imageFetcher: createImageFetcher(),
    });
    fs.writeFileSync(path.join(DATA_DIR, 'port.txt'), String(port));
    createMainWindow(port, imageAuthToken);

    if (await hasEpicSession()) await captureSession().catch(() => {});
    plunderer.log('info', 'Plunder is ready. Press Log in if the shop does not load.');

    app.on('before-quit', () => server.close());
  });

  app.on('window-all-closed', () => {
    app.quit();
  });
}
