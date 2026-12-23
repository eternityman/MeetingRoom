import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig, localConfigPath, readLocalConfig, writeLocalConfig } from './server/config.mjs';
import { createStore } from './server/store.mjs';
import { createRoomRoutes } from './server/rooms.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(ROOT, 'public');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
};

function httpErr(message, status = 500) {
  return Object.assign(new Error(message), { status });
}

function readJson(req, limit = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', c => {
      size += c.length;
      if (size > limit) {
        reject(httpErr('请求体过大', 413));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return resolve({});
      try { resolve(JSON.parse(raw)); } catch { reject(httpErr('请求体不是合法 JSON', 400)); }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, data) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(data));
}

export function createApp(overrides = {}) {
  const cfg = { ...loadConfig(overrides.env || process.env), ...overrides };
  const store = createStore(cfg.dataDir);
  const routes = [
    ['GET', /^\/api\/health$/, async () => ({ ok: true, mock: cfg.mock })],
    ['GET', /^\/api\/config$/, async () => {
      const local = readLocalConfig(localConfigPath(cfg.env));
      return {
        baseUrl: local.baseUrl || cfg.baseUrl,
        hasApiKey: !!(local.apiKey || cfg.apiKey),
        chatBaseUrl: local.chatBaseUrl || cfg.chatBaseUrl,
        hasChatApiKey: !!(local.chatApiKey || cfg.chatApiKey),
        defaultPrimaryProvider: cfg.defaultPrimaryProvider,
        defaultPrimaryModel: cfg.defaultPrimaryModel,
        defaultPeerProvider: cfg.defaultPeerProvider,
        defaultPeerModel: cfg.defaultPeerModel,
      };
    }],
    ['POST', /^\/api\/config$/, async ({ req }) => {
      const b = await readJson(req);
      writeLocalConfig(localConfigPath(cfg.env), b);
      const next = loadConfig(cfg.env);
      Object.assign(cfg, {
        baseUrl: next.baseUrl,
        apiKey: next.apiKey,
        chatBaseUrl: next.chatBaseUrl,
        chatApiKey: next.chatApiKey,
        defaultPrimaryProvider: next.defaultPrimaryProvider,
        defaultPrimaryModel: next.defaultPrimaryModel,
        defaultPeerProvider: next.defaultPeerProvider,
        defaultPeerModel: next.defaultPeerModel,
      });
      return { ok: true };
    }],
    ...createRoomRoutes({ store, cfg, httpErr, readJson, llmFactory: overrides.llmFactory }),
  ];

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      const pathname = decodeURIComponent(url.pathname);

      // Uploaded images
      const upMatch = pathname.match(/^\/api\/uploads\/([A-Za-z0-9_.-]+)$/);
      if (req.method === 'GET' && upMatch) {
        const file = path.join(store.uploadsDir, upMatch[1]);
        if (!fs.existsSync(file)) return sendJson(res, 404, { error: '图片不存在' });
        const ext = path.extname(file).toLowerCase();
        res.writeHead(200, { 'content-type': MIME[ext] || 'application/octet-stream' });
        fs.createReadStream(file).pipe(res);
        return;
      }

      // API routes
      if (pathname.startsWith('/api/')) {
        for (const [method, re, handler] of routes) {
          if (req.method !== method) continue;
          const m = pathname.match(re);
          if (!m) continue;
          const result = await handler({ req, res, m, url });
          if (res.writableEnded || res.headersSent) return;
          return sendJson(res, 200, result);
        }
        return sendJson(res, 404, { error: '接口不存在' });
      }

      // Static frontend
      const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
      const full = path.resolve(PUBLIC_DIR, rel);
      if (!full.startsWith(PUBLIC_DIR) || !fs.existsSync(full) || fs.statSync(full).isDirectory()) {
        const index = path.join(PUBLIC_DIR, 'index.html');
        if (fs.existsSync(index)) {
          res.writeHead(200, { 'content-type': MIME['.html'] });
          fs.createReadStream(index).pipe(res);
          return;
        }
        res.writeHead(404);
        res.end('Not Found');
        return;
      }
      const ext = path.extname(full).toLowerCase();
      res.writeHead(200, { 'content-type': MIME[ext] || 'application/octet-stream', 'cache-control': 'no-store' });
      fs.createReadStream(full).pipe(res);
    } catch (e) {
      sendJson(res, e.status || 500, { error: e.message || '服务器错误' });
    }
  });

  // 允许长耗时双 AI 研讨流式响应（避免 Node 默认 300s requestTimeout 误断连接）
  server.requestTimeout = 0;

  return { server, cfg, store };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const mock = args.includes('--mock') || process.env.MR_MOCK === '1';
  const portIdx = args.indexOf('--port');
  const port = portIdx >= 0 ? Number(args[portIdx + 1]) : (Number(process.env.MR_PORT) || 5188);
  const { server } = createApp({ mock, port });
  server.listen(port, '127.0.0.1', () => {
    console.log(`[MeetingRoom] listening on http://127.0.0.1:${port}${mock ? ' (MOCK MODE)' : ''}`);
  });
}
