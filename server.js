// Minimal static file server for Render Web Service deployments.
// Uses only Node.js built-in modules - no npm dependencies required.

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');

const STATIC_CACHE = new Map();

function loadStaticAsset(filePath, ext) {
  const cached = STATIC_CACHE.get(filePath);
  if (cached) return cached;

  const raw = fs.readFileSync(filePath);
  const gzipped = zlib.gzipSync(raw, { level: 6 });
  const etag = '"' + crypto.createHash('sha1').update(raw).digest('hex').slice(0, 16) + '"';
  const entry = {
    raw,
    gzipped,
    etag,
    mime: MIME_TYPES[ext] || 'application/octet-stream'
  };
  STATIC_CACHE.set(filePath, entry);
  return entry;
}

function getActiveSupabaseConfig() {
  const envUrl =
    process.env.SUPABASE_URL ||
    process.env.NEXT_PUBLIC_SUPABASE_URL ||
    process.env.VITE_SUPABASE_URL ||
    process.env.PUBLIC_SUPABASE_URL ||
    '';
  const envKey =
    process.env.SUPABASE_ANON_KEY ||
    process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ||
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||
    process.env.VITE_SUPABASE_ANON_KEY ||
    process.env.PUBLIC_SUPABASE_ANON_KEY ||
    '';
  const useEnv = envUrl && envKey && !envUrl.includes('fucneugflbekdybbdfes');
  return {
    SUPABASE_URL: (useEnv ? envUrl : 'https://owywsfvejuugtihsessz.supabase.co').replace(/\/+$/, ''),
    SUPABASE_ANON_KEY: useEnv ? envKey : 'sb_publishable_8aET-jmT9qjwkK7jJXoClg_ERW1ZtKV'
  };
}

function readRequestBody(req, maxBytes = 5 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

const PORT = Number(process.env.PORT) || 10000;
const ROOT = __dirname;

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json; charset=utf-8'
};

// Only the application shell and its asset folders are publicly served.
const PUBLIC_DIRS = ['css', 'js'];
const PUBLIC_FILES = new Set(['index.html']);

function send(res, status, body, headers = {}) {
  res.writeHead(status, {
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    ...headers
  });
  res.end(body);
}

function notFound(res) {
  send(res, 404, 'Not found', { 'Content-Type': 'text/plain; charset=utf-8' });
}

const server = http.createServer((req, res) => {
  let pathname;
  try {
    pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
  } catch {
    return send(res, 400, 'Bad request', { 'Content-Type': 'text/plain; charset=utf-8' });
  }

  // Deployment-level Supabase settings for the browser app.
  // Only public (anon/publishable) credentials are exposed here - never a service_role key.
  if (pathname === '/api/config') {
    const active = getActiveSupabaseConfig();
    const config = {
      ...active,
      SUPABASE_PROXY: true
    };
    return send(res, 200, JSON.stringify(config), {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store'
    });
  }

  // Same-origin proxy for Supabase PostgREST (/api/supabase/rest/v1/...)
  // Bypasses ISP/DNS/adblocker/CORS restrictions on direct *.supabase.co calls from the browser.
  if (pathname.startsWith('/api/supabase/')) {
    const reqUrl = new URL(req.url, 'http://localhost');
    const subPath = pathname.slice('/api/supabase'.length);
    if (!subPath.startsWith('/rest/v1/')) {
      return send(res, 403, JSON.stringify({ error: 'Forbidden proxy path' }), {
        'Content-Type': 'application/json; charset=utf-8'
      });
    }

    const active = getActiveSupabaseConfig();
    const targetUrl = new URL(active.SUPABASE_URL + subPath + reqUrl.search);

    readRequestBody(req)
      .then((bodyBuf) => {
        const outHeaders = {
          'apikey': active.SUPABASE_ANON_KEY,
          'Authorization': 'Bearer ' + active.SUPABASE_ANON_KEY,
          'Content-Type': req.headers['content-type'] || 'application/json',
          'Accept': req.headers['accept'] || 'application/json'
        };
        if (req.headers['prefer']) outHeaders['Prefer'] = req.headers['prefer'];
        if (req.headers['range']) outHeaders['Range'] = req.headers['range'];
        if (bodyBuf.length > 0) outHeaders['Content-Length'] = bodyBuf.length;

        const proxyReq = https.request(
          targetUrl,
          {
            method: req.method,
            headers: outHeaders
          },
          (proxyRes) => {
            const respChunks = [];
            proxyRes.on('data', (c) => respChunks.push(c));
            proxyRes.on('end', () => {
              const rawBody = Buffer.concat(respChunks);
              const respHeaders = {
                'Cache-Control': 'no-store',
                'Vary': 'Accept-Encoding'
              };
              if (proxyRes.headers['content-type']) {
                respHeaders['Content-Type'] = proxyRes.headers['content-type'];
              }
              if (proxyRes.headers['content-range']) {
                respHeaders['Content-Range'] = proxyRes.headers['content-range'];
              }
              const acceptGzip = String(req.headers['accept-encoding'] || '').includes('gzip');
              if (acceptGzip && rawBody.length > 512) {
                respHeaders['Content-Encoding'] = 'gzip';
                zlib.gzip(rawBody, { level: 5 }, (gzErr, gzBuf) => {
                  if (gzErr) {
                    delete respHeaders['Content-Encoding'];
                    return send(res, proxyRes.statusCode || 200, rawBody, respHeaders);
                  }
                  return send(res, proxyRes.statusCode || 200, gzBuf, respHeaders);
                });
              } else {
                send(res, proxyRes.statusCode || 200, rawBody, respHeaders);
              }
            });
          }
        );

        proxyReq.on('error', (err) => {
          send(res, 502, JSON.stringify({ error: 'Supabase proxy error: ' + err.message }), {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store'
          });
        });

        if (bodyBuf.length > 0) {
          proxyReq.write(bodyBuf);
        }
        proxyReq.end();
      })
      .catch((err) => {
        send(res, 400, JSON.stringify({ error: err.message }), {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store'
        });
      });
    return;
  }

  if (pathname === '/' || pathname === '/index.html') {
    pathname = '/index.html';
  }

  const relativePath = pathname.replace(/^\/+/, '');
  const topLevel = relativePath.split('/')[0];

  if (!PUBLIC_FILES.has(relativePath) && !PUBLIC_DIRS.includes(topLevel)) {
    return notFound(res);
  }

  const filePath = path.resolve(ROOT, relativePath);
  if (filePath !== ROOT && !filePath.startsWith(ROOT + path.sep)) {
    return notFound(res);
  }

  const ext = path.extname(filePath).toLowerCase();
  let asset;
  try {
    asset = loadStaticAsset(filePath, ext);
  } catch {
    return notFound(res);
  }

  const reqUrl = new URL(req.url, 'http://localhost');
  const isVersionedAsset = ext !== '.html' && reqUrl.searchParams.has('v');
  const cacheControl = isVersionedAsset
    ? 'public, max-age=604800, immutable'
    : 'no-cache';

  if (req.headers['if-none-match'] === asset.etag) {
    res.writeHead(304, {
      'ETag': asset.etag,
      'Cache-Control': cacheControl,
      'X-Content-Type-Options': 'nosniff'
    });
    return res.end();
  }

  const acceptGzip = String(req.headers['accept-encoding'] || '').includes('gzip');
  const headers = {
    'Content-Type': asset.mime,
    'Cache-Control': cacheControl,
    'ETag': asset.etag,
    'Vary': 'Accept-Encoding'
  };
  if (acceptGzip) {
    headers['Content-Encoding'] = 'gzip';
    return send(res, 200, asset.gzipped, headers);
  }
  send(res, 200, asset.raw, headers);
});

server.listen(PORT, () => {
  console.log(`advocateweb listening on port ${PORT}`);
});
