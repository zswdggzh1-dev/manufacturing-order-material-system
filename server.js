'use strict';

/**
 * 入口服务：Node 内置 http 静态托管 + JSON API。
 * 启动：node server.js  [PORT=3000]
 * 零第三方依赖，无需 npm install。
 */

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { handleApi, HttpError } = require('./src/api');
const { DB_PATH } = require('./src/db');

const PORT = Number(process.env.PORT || 3000);
const PUBLIC_DIR = path.join(__dirname, 'public');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

function send(res, status, body, contentType = 'application/json; charset=utf-8', extraHeaders = {}) {
  res.writeHead(status, { 'Content-Type': contentType, ...extraHeaders });
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 2 * 1024 * 1024) {
        reject(new HttpError(413, '请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new HttpError(400, '请求体不是合法 JSON'));
      }
    });
    req.on('error', reject);
  });
}

function serveStatic(res, pathname) {
  const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  const filePath = path.resolve(PUBLIC_DIR, rel);
  if (!filePath.startsWith(PUBLIC_DIR + path.sep) && filePath !== path.join(PUBLIC_DIR, 'index.html')) {
    return send(res, 403, { error: '禁止访问' });
  }
  fs.readFile(filePath, (err, data) => {
    if (err) return send(res, 404, { error: '文件不存在' });
    send(res, 200, data, MIME[path.extname(filePath)] || 'application/octet-stream');
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);
  const pathname = decodeURIComponent(url.pathname);
  const query = Object.fromEntries(url.searchParams.entries());

  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,DELETE,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Idempotency-Key');
  if (req.method === 'OPTIONS') return send(res, 204, '');

  if (!pathname.startsWith('/api/')) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, { error: '仅支持 GET' });
    return serveStatic(res, pathname);
  }

  try {
    const body = ['POST', 'PUT', 'PATCH'].includes(req.method) ? await readBody(req) : {};
    const result = handleApi(req.method, pathname, query, body, req.headers);

    if (result && result.__csv !== undefined) {
      return send(res, 200, result.__csv, 'text/csv; charset=utf-8', {
        'Content-Disposition': `attachment; filename="${result.__filename}"`,
      });
    }
    send(res, 200, result);
  } catch (err) {
    const status = err instanceof HttpError ? err.status : 500;
    if (status === 500) console.error('[ERROR]', err);
    send(res, status, {
      error: err.message || '服务器内部错误',
      ...(status === 500 ? { detail: String(err.stack || err) } : {}),
    });
  }
});

server.listen(PORT, () => {
  console.log('============================================================');
  console.log(' 模拟制造业订单与物料管理小系统  v1.0（全部为模拟数据）');
  console.log('============================================================');
  console.log(`  访问地址 : http://localhost:${PORT}`);
  console.log(`  数据库   : ${DB_PATH}`);
  console.log(`  运行时   : Node ${process.version} + 内置 SQLite（零第三方依赖）`);
  console.log('  停止服务 : Ctrl + C');
  console.log('============================================================');
});
