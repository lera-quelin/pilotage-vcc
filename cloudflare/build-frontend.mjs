import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const cloudflareDir = path.dirname(fileURLToPath(import.meta.url));
const sourceDir = path.join(cloudflareDir, 'frontend-src');
const outputDir = path.join(cloudflareDir, 'public');
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vcc-frontend-'));
let inlineId = 0;

function minify(code, name) {
  const input = path.join(tempDir, name);
  fs.writeFileSync(input, code, 'utf8');
  return execFileSync(
    'npx',
    ['--yes', 'terser@5.51.4', input, '-c', '-m', 'reserved=[LISTE_ACTIVE_AGENTS]', '--format', 'quote_keys=true', '--comments', 'false'],
    { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
  );
}

function minifyHtml(html) {
  return html.replace(/(<script\b[^>]*>)([\s\S]*?)(<\/script>)/gi, (whole, open, code, close) => {
    const type = open.match(/\btype\s*=\s*["']([^"']+)["']/i)?.[1];
    if (/\bsrc\s*=/i.test(open) || (type && !['text/javascript', 'module'].includes(type))) return whole;
    if (!code.trim()) return whole;
    return open + minify(code, `inline-${inlineId++}.js`) + close;
  });
}

try {
  for (const name of ['assiduite.js', 'audit.js', 'effisciency.js']) {
    const source = fs.readFileSync(path.join(sourceDir, name), 'utf8');
    fs.writeFileSync(path.join(outputDir, name), minify(source, name), 'utf8');
  }
  for (const name of ['index.html', 'pauses-agent.html', 'pauses-admin.html']) {
    const source = fs.readFileSync(path.join(sourceDir, name), 'utf8');
    fs.writeFileSync(path.join(outputDir, name), minifyHtml(source), 'utf8');
  }
} finally {
  fs.rmSync(tempDir, { recursive: true, force: true });
}
