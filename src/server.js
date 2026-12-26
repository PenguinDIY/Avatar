import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import http from 'node:http';
import { AvatarKernel, createAudioKernelHandler } from './kernel.js';
import { ROOT, loadConfig } from './config.js';
import { DesktopController } from './desktop.js';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
  '.frag': 'text/plain; charset=utf-8',
  '.vert': 'text/plain; charset=utf-8',
  '.moc3': 'application/octet-stream',
  '.woff2': 'font/woff2',
};

const MAX_BODY_BYTES = 48 * 1024 * 1024;

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function json(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function setCors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Access-Control-Max-Age', '600');
}

async function readJson(req, limit = MAX_BODY_BYTES) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new HttpError(413, 'request body too large');
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  const raw = Buffer.concat(chunks).toString('utf8');
  try {
    const value = JSON.parse(raw);
    return value && typeof value === 'object' ? value : {};
  } catch {
    throw new HttpError(400, 'request body is not valid JSON');
  }
}

function parseQuery(req) {
  return new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`).searchParams;
}

function serveSse(req, res, kernel) {
  const query = parseQuery(req);
  const id = query.get('client') || '';
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.write(': connected\n\n');
  const client = kernel.connect(id, res);
  const heartbeat = setInterval(() => {
    if (!res.writableEnded) res.write(': ping\n\n');
  }, 15_000);
  heartbeat.unref?.();

  const close = () => {
    clearInterval(heartbeat);
    client.disconnect();
  };
  req.on('close', close);
  res.on('close', close);
}

async function serveStatic(req, res, distDir, pathname) {
  let relative;
  try {
    relative = decodeURIComponent(pathname);
  } catch {
    throw new HttpError(400, 'malformed URL');
  }
  if (relative === '/' || relative === '') relative = '/index.html';
  const root = path.resolve(distDir);
  const filePath = path.resolve(root, `.${relative}`);
  if (filePath !== root && !filePath.startsWith(root + path.sep)) {
    throw new HttpError(403, 'forbidden');
  }
  let data;
  try {
    data = await fs.promises.readFile(filePath);
  } catch {
    throw new HttpError(404, 'not found');
  }
  res.writeHead(200, {
    'Content-Type': MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream',
    'Content-Length': data.length,
    'Cache-Control': path.extname(filePath).toLowerCase() === '.html' ? 'no-cache' : 'public, max-age=3600',
  });
  res.end(data);
}

/**
 * Create the Avatar HTTP kernel. Exporting this makes it usable both as a
 * standalone process and as an embeddable test double.
 */
export function createAvatarServer({ kernel, distDir = path.join(ROOT, 'dist') } = {}) {
  if (!kernel) throw new Error('createAvatarServer needs a kernel');
  const audioHandler = createAudioKernelHandler(kernel);
  const desktop = new DesktopController(kernel);

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const pathname = url.pathname;
    const isApi = pathname.startsWith('/api/');

    try {
      // Unlike the public renderer API this route can create an OS window.
      // Only a local non-browser controller may call it. Never trust Host as
      // the navigation target, and do not opt it into the renderer's CORS.
      if (pathname === '/api/display') {
        const local = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress);
        if (!local || req.headers.origin || req.headers['x-avatar-control'] !== '1') {
          throw new HttpError(403, '仅允许本机控制端切换显示模式');
        }
        if (req.method !== 'POST') throw new HttpError(405, 'method not allowed');
        const { mode, standby = false } = await readJson(req, 1024);
        if (!['web', 'desktop'].includes(mode)) throw new HttpError(400, 'mode must be web or desktop');
        if (typeof standby !== 'boolean') throw new HttpError(400, 'standby must be boolean');
        await desktop.select(mode, server.address(), standby);
        if (standby) {
          if (!kernel.parkDisplay()) throw new HttpError(409, '形象正在执行指令，无法待命');
          json(res, 200, { ok: true, standby: true, ...kernel.displayStatus() });
          return;
        }
        // A renderer can still be connected after a leave command. Choosing
        // its mode again should bring it back, not merely report readiness.
        if (kernel.primaryClientId && !kernel.presentation.visible && !kernel.inflight.size) {
          await kernel.command({ type: 'enter' });
        }
        json(res, 200, { ok: true, ...kernel.displayStatus() });
        return;
      }
      if (req.method === 'OPTIONS') {
        setCors(res);
        res.writeHead(204);
        res.end();
        return;
      }
      if (isApi) setCors(res);

      if (req.method === 'GET' && pathname === '/api/health') {
        json(res, 200, kernel.health());
        return;
      }
      if (req.method === 'GET' && pathname === '/api/state') {
        json(res, 200, kernel.state());
        return;
      }
      if (req.method === 'GET' && pathname === '/api/capabilities') {
        json(res, 200, kernel.capabilities());
        return;
      }
      if (req.method === 'GET' && pathname === '/api/config') {
        json(res, 200, kernel.config);
        return;
      }
      if (req.method === 'GET' && pathname === '/api/stream') {
        serveSse(req, res, kernel);
        return;
      }
      const audioMatch = pathname.match(/^\/api\/audio\/([A-Za-z0-9_-]+)\.wav$/);
      if (req.method === 'GET' && audioMatch) {
        audioHandler(req, res, audioMatch[1]);
        return;
      }
      if (req.method === 'POST' && pathname === '/api/command') {
        const body = await readJson(req);
        const query = parseQuery(req);
        const wait = ['1', 'true', 'yes'].includes(String(query.get('wait') || '').toLowerCase());
        const timeout = Number(query.get('timeout') || body.timeout_ms || 30_000);
        const result = await kernel.command(body, {
          wait,
          timeoutMs: Number.isFinite(timeout) && timeout > 0 ? timeout : 30_000,
        });
        json(res, 200, result);
        return;
      }
      if (req.method === 'POST' && pathname === '/api/ready') {
        const body = await readJson(req, 64 * 1024);
        const clientId = String(body.client || '');
        if (!kernel.ready(clientId, body)) {
          json(res, 404, { ok: false, error: 'unknown display client' });
          return;
        }
        json(res, 200, { ok: true });
        return;
      }
      if (req.method === 'POST' && pathname === '/api/report') {
        const body = await readJson(req, 64 * 1024);
        const clientId = String(body.client || '');
        if (!kernel.report(clientId, body)) {
          json(res, 404, { ok: false, error: 'unknown display client' });
          return;
        }
        json(res, 200, { ok: true });
        return;
      }
      if (req.method === 'POST' && pathname === '/api/ack') {
        const body = await readJson(req, 64 * 1024);
        const acknowledged = kernel.acknowledge(String(body.client || ''), body);
        json(res, 200, { ok: acknowledged });
        return;
      }
      if (pathname.startsWith('/api/')) {
        json(res, 404, { error: 'API route not found' });
        return;
      }
      if (req.method === 'GET' || req.method === 'HEAD') {
        await serveStatic(req, res, distDir, pathname);
        return;
      }
      json(res, 405, { error: 'method not allowed' });
    } catch (error) {
      const status = Number(error?.status) || 500;
      if (!res.headersSent) {
        json(res, status, { error: error?.message || 'internal error' });
      }
      if (status >= 500) console.error('[avatar] request failed:', error);
    }
  });

  server.kernel = kernel;
  server.desktop = desktop;
  server.on('close', () => desktop.stop());
  return server;
}

function parseAddress(argv, envPrefix) {
  const envHost = process.env[`${envPrefix}_HOST`];
  const envPort = process.env[`${envPrefix}_PORT`];
  let host = envHost || '127.0.0.1';
  let port = envPort ? Number(envPort) : 50030;
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === '--host' && argv[index + 1]) {
      host = argv[index + 1];
      index += 1;
    } else if (argv[index] === '--port' && argv[index + 1]) {
      port = Number(argv[index + 1]);
      index += 1;
    } else if (argv[index] === '--config' && argv[index + 1]) {
      process.env.AVATAR_CONFIG = argv[index + 1];
      index += 1;
    }
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`invalid port: ${port}`);
  }
  return { host, port };
}

export function startAvatarServer({ host, port, configPath } = {}) {
  const config = loadConfig(configPath);
  const kernel = new AvatarKernel({ config, name: 'Avatar', version: '0.1.0' });
  const server = createAvatarServer({ kernel });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve({ server, kernel, host, port, config });
    });
  });
}

const isEntrypoint = process.argv[1]
  && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (isEntrypoint) {
  try {
    const { host, port } = parseAddress(process.argv.slice(2), 'AVATAR');
    const { server } = await startAvatarServer({ host, port });
    console.log(`Avatar kernel -> http://${host}:${port}`);
    const shutdown = () => {
      server.desktop.stop();
      server.close(() => process.exit(0));
      setTimeout(() => process.exit(0), 1500).unref?.();
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
    if (process.argv.includes('--desktop')) {
      try {
        await server.desktop.select('desktop', server.address());
      } catch (error) {
        server.close();
        throw error;
      }
    }
  } catch (error) {
    console.error(`[avatar] failed to start: ${error.message}`);
    process.exitCode = 1;
  }
}
