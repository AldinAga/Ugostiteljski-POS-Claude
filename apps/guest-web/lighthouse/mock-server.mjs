// Serves guest-web's production build (dist/) with gzip and SPA fallback, plus canned answers for
// the three guest API calls the menu makes. Used only by the Lighthouse budget (lighthouserc.json):
// no cloud-api, no database, so the measurement depends on the bundle and not on a backend.
//
//   node lighthouse/mock-server.mjs [port]     (cwd: apps/guest-web, after `pnpm build`)
/* global process, Buffer, console */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const dist = path.resolve('dist');
const port = Number(process.argv[2] || 4173);
const types = {
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.html': 'text/html',
  '.woff2': 'font/woff2',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.map': 'application/json',
};

const images = fs.readdirSync(path.join(dist, 'menu')).filter((f) => f.endsWith('.webp'));
const categories = ['Hrana', 'Pice', 'Dezerti', 'Kafa'].map((name, i) => ({
  id: `c${i}`,
  name,
  displayOrder: i,
  isActive: true,
}));
const products = images.map((file, i) => ({
  id: `p${i}`,
  categoryId: `c${i % 4}`,
  name: `Artikal ${i + 1}`,
  basePriceMinor: 30000 + i * 500,
  currency: 'RSD',
  isActive: true,
  displayOrder: i,
  imageUrl: `/menu/${file}`,
  modifierGroups: [],
}));
const session = {
  accessToken: 'mock',
  tenantId: 't',
  locationId: 'l',
  currency: 'RSD',
  tableId: 'x',
  tableLabel: '5',
  employeeId: 'e',
  isDemo: true,
};

function send(req, res, body, type, cache = 'no-cache') {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(body);
  const headers = { 'content-type': type, 'cache-control': cache };
  // Text is gzipped like the real nginx in front of guest-web; images are already compressed.
  if (
    /^(text|application\/json|image\/svg)/.test(type) &&
    /gzip/.test(req.headers['accept-encoding'] || '')
  ) {
    headers['content-encoding'] = 'gzip';
    res.writeHead(200, headers);
    return res.end(zlib.gzipSync(buf));
  }
  res.writeHead(200, headers);
  res.end(buf);
}

http
  .createServer((req, res) => {
    const url = req.url.split('?')[0];
    const json = (data) => send(req, res, JSON.stringify(data), 'application/json');
    if (url.startsWith('/api/backend/guest/session')) return json(session);
    if (url.startsWith('/api/backend/catalog/categories')) return json(categories);
    if (url.startsWith('/api/backend/catalog/products')) {
      return json({ data: products, meta: { page: 1, limit: 500, total: products.length } });
    }
    let file = path.join(dist, url);
    if (!file.startsWith(dist) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      file = path.join(dist, 'index.html');
    }
    const cache = url.startsWith('/assets/') ? 'public,max-age=31536000,immutable' : 'no-cache';
    send(
      req,
      res,
      fs.readFileSync(file),
      types[path.extname(file)] || 'application/octet-stream',
      cache
    );
  })
  .listen(port, () => console.log(`mock-server ready on ${port}`));
