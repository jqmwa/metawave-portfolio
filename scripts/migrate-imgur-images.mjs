#!/usr/bin/env node
/**
 * Migrates all i.imgur.com portfolio images to local files under public/images/portfolio/
 * and updates references in code, scripts/seed.ts, data/portfolio.db, and Turso.
 *
 * Run from a network where Imgur is not geo-blocked:
 *   node scripts/migrate-imgur-images.mjs
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execSync } from 'node:child_process';
import { createClient } from '@libsql/client';

const REGION_BLOCK_HASH = 'faa24ec881e6'; // SHA-256 prefix of Imgur's "Content not viewable in your region" PNG

// Load .env.local if present
const envPath = path.join(process.cwd(), '.env.local');
if (fs.existsSync(envPath)) {
  for (const line of fs.readFileSync(envPath, 'utf8').split('\n')) {
    const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
    if (m && !process.env[m[1]]) {
      process.env[m[1]] = m[2].replace(/^['"]|['"]$/g, '');
    }
  }
}

const CODE_FILES = [
  'app/case-studies/page.tsx',
  'app/case-studies/autocrat/page.tsx',
  'app/case-studies/digicat/page.tsx',
  'app/case-studies/mwa/page.tsx',
  'app/case-studies/sa/page.tsx',
  'app/case-studies/sc/page.tsx',
  'components/sidebar.tsx',
  'scripts/seed.ts',
];

async function collectUrls(turso, localDb) {
  const urls = new Set();

  for (const rel of CODE_FILES) {
    const full = path.join(process.cwd(), rel);
    if (!fs.existsSync(full)) continue;
    const text = fs.readFileSync(full, 'utf8');
    for (const m of text.matchAll(/https?:\/\/(?:i\.)?imgur\.com\/[A-Za-z0-9._-]+/g)) {
      urls.add(m[0]);
    }
  }

  if (turso) {
    const res = await turso.execute('SELECT image FROM projects');
    for (const r of res.rows) {
      const img = String(r.image || '').trim();
      if (img.includes('imgur.com')) urls.add(img);
    }
  }

  if (localDb) {
    const res = await localDb.execute('SELECT image FROM projects');
    for (const r of res.rows) {
      const img = String(r.image || '').trim();
      if (img.includes('imgur.com')) urls.add(img);
    }
  }

  return Array.from(urls).sort();
}

async function main() {
  const turso = process.env.TURSO_DATABASE_URL
    ? createClient({
        url: process.env.TURSO_DATABASE_URL,
        authToken: process.env.TURSO_AUTH_TOKEN,
      })
    : null;
  const localDb = fs.existsSync('data/portfolio.db')
    ? createClient({ url: 'file:./data/portfolio.db' })
    : null;

  const urls = await collectUrls(turso, localDb);
  console.log(`Found ${urls.length} unique Imgur URLs.`);
  if (urls.length === 0) {
    console.log('Nothing to migrate!');
    return;
  }

  const outDir = path.join(process.cwd(), 'public', 'images', 'portfolio');
  fs.mkdirSync(outDir, { recursive: true });

  const migrated = new Map(); // url -> /images/portfolio/<filename>
  const failed = [];

  for (const url of urls) {
    const filename = path.basename(new URL(url).pathname);
    const dest = path.join(outDir, filename);
    const localPath = `/images/portfolio/${filename}`;

    if (fs.existsSync(dest) && fs.statSync(dest).size > 1000) {
      const hash = crypto.createHash('sha256').update(fs.readFileSync(dest)).digest('hex').slice(0, 12);
      if (hash !== REGION_BLOCK_HASH) {
        migrated.set(url, localPath);
        continue;
      }
    }

    try {
      const res = await fetch(url, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36',
        },
        redirect: 'follow',
      });
      const ct = res.headers.get('content-type') || '';
      if (!res.ok || !ct.startsWith('image/')) {
        failed.push({ url, reason: `HTTP ${res.status} (${ct})` });
        continue;
      }
      const buf = Buffer.from(await res.arrayBuffer());
      const hash = crypto.createHash('sha256').update(buf).digest('hex').slice(0, 12);
      if (hash === REGION_BLOCK_HASH) {
        failed.push({ url, reason: 'Imgur returned "Content not viewable in your region" placeholder' });
        continue;
      }
      if (buf.length < 1000) {
        failed.push({ url, reason: `Unexpectedly small image (${buf.length} bytes)` });
        continue;
      }
      fs.writeFileSync(dest, buf);
      migrated.set(url, localPath);
    } catch (err) {
      failed.push({ url, reason: err.message });
    }
  }

  console.log(`Successfully downloaded: ${migrated.size}/${urls.length}`);
  if (failed.length > 0) {
    console.error(`Failed: ${failed.length} (first 3):`, failed.slice(0, 3));
    if (migrated.size === 0) {
      console.error('Aborting URL rewrite because Imgur is geo-blocking this network.');
      process.exit(1);
    }
  }

  // Rewrite code files
  for (const rel of CODE_FILES) {
    const full = path.join(process.cwd(), rel);
    if (!fs.existsSync(full)) continue;
    let text = fs.readFileSync(full, 'utf8');
    let changed = false;
    for (const [oldUrl, newPath] of migrated.entries()) {
      if (text.includes(oldUrl)) {
        text = text.split(oldUrl).join(newPath);
        changed = true;
      }
    }
    if (changed) {
      fs.writeFileSync(full, text, 'utf8');
      console.log(`Updated ${rel}`);
    }
  }

  // Rewrite Turso & local SQLite
  for (const [label, db] of [['Turso', turso], ['Local SQLite', localDb]]) {
    if (!db) continue;
    let count = 0;
    for (const [oldUrl, newPath] of migrated.entries()) {
      const r = await db.execute({
        sql: 'UPDATE projects SET image = ? WHERE image = ?',
        args: [newPath, oldUrl],
      });
      count += r.rowsAffected || 0;
    }
    console.log(`Updated ${count} rows in ${label}`);
  }

  console.log('Migration complete! Commit public/images/portfolio/ and deploy to Vercel.');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
