// Expands datasets.json into one flat file list per country: { key, path, url, volatile }.
import { readFileSync } from 'node:fs';
import { pacer } from './pace.mjs';

export function loadManifest(file = new URL('../datasets.json', import.meta.url)) {
  const m = JSON.parse(readFileSync(file, 'utf8'));
  for (const d of m.datasets) {
    const maps = [];
    for (const lang of m.languages) {
      for (const variant of d.maps.variants) {
        const key = d.maps.pattern.replace('{lang}', lang).replace('{variant}', variant);
        maps.push({ key, path: `${d.maps.dir}/${key}` });
      }
    }
    d.allFiles = [...d.files, ...maps].map((f) => ({ volatile: false, ...f, url: `${d.site}/data/${f.key}` }));
  }
  return m;
}

// A file marked noBookingLinks in datasets.json is copied without its website's affiliate booking links: the copies are
// open data and link to the guide pages only (owner, 2 January 2027). Everything else in the file stays as published.
const BOOKING_KEYS = new Set(['bookingUrl', 'reverseBookingUrl', 'deeplinkPattern', 'deeplinkNote']);
export function withoutBookingLinks(buf, key = 'file') {
  const text = JSON.stringify(JSON.parse(buf.toString('utf8')), (k, v) => (BOOKING_KEYS.has(k) ? undefined : v), 2) + '\n';
  if (/\/go\/|12go|sub_id=/i.test(text)) throw new Error(`${key}: a booking link is left after cleaning; add its field to BOOKING_KEYS`);
  return Buffer.from(text);
}
// The website's own README also describes two files that the copies do not have: those lines are left out.
export function copyReadme(buf) {
  const text = buf.toString('utf8').replace(/\r\n/g, '\n')
    .replace(/^- `(?:laos-china-railway-gtfs\.zip|checkpoint-badge\.svg)`:.*\n(?:  .*\n)*/gm, '');
  if (/gtfs|badge/i.test(text)) throw new Error('README.md: the website text changed; update copyReadme in manifest.mjs');
  return Buffer.from(text);
}
// One file as every copy of the data gets it.
export async function fetchFile(f) {
  const buf = await download(f.url);
  if (f.copyReadme) return copyReadme(buf);
  return f.noBookingLinks ? withoutBookingLinks(buf, f.key) : buf;
}

// Fetch with a few retries: a site that is briefly unreachable should not fail the run. One request every 200 ms so a
// run never floods the sites (owner, 15 Nov 2026: "pace the uploads (for all platforms)").
const sfetch = pacer(200, { label: 'download', retries: 3 });
export async function download(url, tries = 3) {
  for (let i = 1; ; i++) {
    try {
      const r = await sfetch(url, { headers: { 'User-Agent': 'southeast-asia-transport-data sync' } });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return Buffer.from(await r.arrayBuffer());
    } catch (e) {
      if (i >= tries) throw new Error(`${url}: ${e.message}`);
      await new Promise((ok) => setTimeout(ok, 5000 * i));
    }
  }
}
