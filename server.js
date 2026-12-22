import express from 'express';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3000;
const HOST = '0.0.0.0';
const PUBLIC_DIR = path.join(__dirname, 'cloudflare', 'public');

const rawWorkerUrl = (process.env.WORKER_URL || 'https://pilotage-vcc.cnx-tmm.workers.dev').trim();
const WORKER_BASE = new URL(rawWorkerUrl);
if (WORKER_BASE.protocol !== 'https:' && WORKER_BASE.protocol !== 'http:') {
  throw new Error('WORKER_URL must use http or https protocol');
}
const WORKER_ORIGIN = WORKER_BASE.origin;

const app = express();
app.disable('x-powered-by');

app.get('/health', (_req, res) => {
  res.json({ ok: true, upstream: WORKER_ORIGIN, ts: Date.now() });
});

// Proxy same-origin /api/* calls (e.g. /api/effisciency/compute, /api/audit, /api/presence)
// to the deployed Cloudflare Worker so relative frontend fetches work in this environment.
app.use('/api', express.raw({ type: '*/*', limit: '2mb' }), async (req, res) => {
  try {
    const targetUrl = new URL(req.originalUrl, WORKER_ORIGIN);
    if (targetUrl.origin !== WORKER_ORIGIN) {
      return res.status(400).json({ error: 'invalid_upstream_path' });
    }

    const headers = {
      Accept: req.get('accept') || 'application/json',
    };
    const contentType = req.get('content-type');
    if (contentType) {
      headers['Content-Type'] = contentType;
    }

    const hasBody = !['GET', 'HEAD'].includes(req.method) && req.body && req.body.length > 0;
    const upstream = await fetch(targetUrl.toString(), {
      method: req.method,
      headers,
      body: hasBody ? req.body : undefined,
      signal: AbortSignal.timeout(25000),
    });

    const upstreamContentType = upstream.headers.get('content-type') || 'application/json';
    const body = Buffer.from(await upstream.arrayBuffer());
    res.status(upstream.status);
    res.set('Content-Type', upstreamContentType);
    res.set('Cache-Control', 'no-store');
    res.send(body);
  } catch (err) {
    console.warn('[proxy] Upstream Worker error:', err?.message || err);
    res.status(502).json({
      error: 'upstream_unavailable',
      message: 'Impossible de joindre le serveur Cloudflare Worker.',
    });
  }
});

// Serve static frontend assets from cloudflare/public exactly as Cloudflare Workers Assets does.
app.use(
  express.static(PUBLIC_DIR, {
    etag: false,
    lastModified: false,
    setHeaders: (res) => {
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    },
  })
);

// SPA fallback for hash/path navigation to index.html.
app.get('*', (_req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, 'index.html'));
});

app.listen(PORT, HOST, () => {
  console.log(`Pilotage VCC server running on http://${HOST}:${PORT}`);
});
