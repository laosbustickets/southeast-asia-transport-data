// Keeps the ArcGIS Online items of account seatransport in step with the data: one GeoJSON item per country (seven,
// Japan included) and the web map that shows them together. Texts, extents, tags and order: arcgis.json. Pictures:
// arcgis/<country>.png, and arcgis/seven-countries.png for the web map.
//
// Daily GitHub Action (.github/workflows/arcgis.yml), after the nightly sync. An item is refreshed when its file
// differs from the copy ArcGIS holds; its "Snapshot of <date>" then moves to today, and so does the web map's.
// ArcGIS stores a GeoJSON as a copy, so without this the items would keep the data of the day they were made.
// Laos: the points are made here from laos/checkpoints.csv. Japan: read from its own website.
//
// Needs the secret ARCGIS_PASSWORD (a public ArcGIS account cannot create API keys) and optionally ARCGIS_USERNAME
// (default seatransport). Without the password the run only reports. DRY_RUN=1 only reports; FORCE=1 sends every item
// again with its texts and picture, creates an item that does not exist yet, and rebuilds the web map's layers.
// Nothing is ever deleted here.
import { createHash } from 'node:crypto';
import { appendFileSync, readFileSync } from 'node:fs';

const PORTAL = 'https://www.arcgis.com/sharing/rest';
const USER = process.env.ARCGIS_USERNAME || 'seatransport';
const PASSWORD = process.env.ARCGIS_PASSWORD || '';
const DRY = process.env.DRY_RUN === '1' || process.argv.includes('--dry-run');
const FORCE = process.env.FORCE === '1' || process.argv.includes('--force');
const UA = 'southeast-asia-transport-data (+https://github.com/laosbustickets/southeast-asia-transport-data)';
const { webmap: WEBMAP, items: ITEMS } = JSON.parse(readFileSync('arcgis.json', 'utf8'));

const COLOURS = { laos: [193, 39, 45], thailand: [37, 99, 235], vietnam: [217, 119, 6], cambodia: [124, 58, 237], philippines: [13, 148, 136], indonesia: [190, 24, 93], japan: [31, 41, 55] };
const LABELS = { name: 'Name', name_en: 'Name', name_ja: 'Japanese name', kind: 'Type', number: 'Number on the map', neighbour: 'Border with', border_with: 'Border with', official_name: 'Official name', lao_side: 'Lao side', other_side: 'Other side', otherSide: 'Entry on the other side', province: 'Province', hours: 'Opening hours', visa_on_arrival: 'Visa on arrival', evisa: 'eVisa', status: 'Status', checked: 'Checked', verified: 'Checked', note: 'Note', iata: 'Airport code', register_url: 'Official register', page_url: 'Guide page' };

const log = [];
const say = (s) => { console.log(s); log.push(s); };
const sha = (buf) => createHash('sha256').update(buf).digest('hex');
const today = new Date().toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
const dated = (text) => text.replaceAll('{today}', today);

async function call(url, init = {}) {
  const r = await fetch(url, { ...init, headers: { 'User-Agent': UA, ...(init.headers || {}) }, signal: AbortSignal.timeout(60000) });
  const json = await r.json().catch(() => null);
  /* The sharing API answers HTTP 200 with an "error" object when a call fails. */
  if (!r.ok || !json || json.error) throw new Error(`${url.replace(/token=[^&]+/, 'token=…')}: ${json?.error ? `${json.error.code} ${json.error.message} ${(json.error.details || []).join(' ')}` : `HTTP ${r.status}`}`);
  return json;
}

const form = (fields) => {
  const f = new FormData();
  for (const [k, v] of Object.entries(fields)) Array.isArray(v) ? f.append(k, ...v) : f.append(k, v);
  return f;
};

async function signIn() {
  const j = await call(`${PORTAL}/generateToken`, {
    method: 'POST',
    body: new URLSearchParams({ username: USER, password: PASSWORD, client: 'referer', referer: 'https://www.arcgis.com', expiration: '30', f: 'json' }),
  });
  return j.token;
}

/* The checkpoints table as points. The table and not the JSON: its note column carries the field reports that must
   stand beside an official visa value. */
function checkpointPoints(path) {
  const rows = [[]];
  let cell = '';
  let quoted = false;
  const text = readFileSync(path, 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch !== '"') cell += ch;
      else if (text[i + 1] === '"') { cell += '"'; i++; } else quoted = false;
    } else if (ch === '"') quoted = true;
    else if (ch === ',' || ch === '\n') { rows.at(-1).push(cell); cell = ''; if (ch === '\n') rows.push([]); } else cell += ch;
  }
  if (cell || rows.at(-1).length) rows.at(-1).push(cell); else rows.pop();
  const [head, ...body] = rows;
  for (const need of ['official_name', 'visa_on_arrival', 'evisa', 'note', 'latitude', 'longitude']) if (!head.includes(need)) throw new Error(`${path}: no ${need} column`);
  const features = body.map((r) => {
    if (r.length !== head.length) throw new Error(`${path}: a row has ${r.length} cells, not ${head.length}`);
    const { latitude, longitude, ...properties } = Object.fromEntries(head.map((h, i) => [h, r[i]]));
    return latitude && longitude ? { type: 'Feature', geometry: { type: 'Point', coordinates: [Number(longitude), Number(latitude)] }, properties } : null;
  }).filter(Boolean);
  return Buffer.from(JSON.stringify({ type: 'FeatureCollection', features }));
}

async function dataOf(item) {
  if (item.checkpoints) return checkpointPoints(item.checkpoints);
  if (!/^https:/.test(item.path)) return readFileSync(item.path);
  const r = await fetch(item.path, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(60000) });
  if (!r.ok) throw new Error(`${item.country}: ${item.path} not readable (HTTP ${r.status})`);
  return Buffer.from(await r.arrayBuffer());
}

const texts = (x) => ({
  title: x.title, snippet: x.snippet, description: dated(x.description), tags: x.tags.join(','),
  accessInformation: x.accessInformation, ...(x.licenseInfo ? { licenseInfo: x.licenseInfo } : {}), extent: x.extent.join(','), culture: 'en-us',
});
const picture = (country) => [new Blob([readFileSync(`arcgis/${country}.png`)], { type: 'image/png' }), `${country}.png`];

function layer(item) {
  const props = item.features.filter((f) => f.geometry?.type === 'Point').map((f) => f.properties || {});
  const fields = [...new Set(props.flatMap((p) => Object.keys(p)))]
    .map((name) => ({ name, v: props.map((p) => p[name]).find((v) => v !== null && v !== undefined) }))
    .filter(({ v }) => ['string', 'number'].includes(typeof v));
  const named = fields.find((f) => f.name === 'name') || fields.find((f) => f.name === 'name_en') || fields.find((f) => f.name === 'common_name') || fields.find((f) => f.name === 'official_name');
  if (!named) throw new Error(`${item.country}: no name field`);
  return {
    id: `${item.country}-layer`, title: item.title.replace(' (GeoJSON)', ''), url: `${PORTAL}/content/items/${item.id}/data`, itemId: item.id, layerType: 'GeoJSON',
    layerDefinition: {
      objectIdField: '__OBJECTID',
      fields: [{ alias: '__OBJECTID', editable: false, name: '__OBJECTID', nullable: false, type: 'esriFieldTypeOID' },
        ...fields.map(({ name, v }) => ({ alias: LABELS[name] || name, editable: false, name, nullable: true, type: typeof v === 'number' ? 'esriFieldTypeDouble' : 'esriFieldTypeString' }))],
      drawingInfo: { renderer: { type: 'simple', symbol: { type: 'esriSMS', style: 'esriSMSCircle', size: 7, color: [...COLOURS[item.country], 255], outline: { type: 'esriSLS', style: 'esriSLSSolid', color: [255, 255, 255, 255], width: 0.75 } } } },
    },
    popupInfo: {
      title: `{${named.name}}`, popupElements: [{ type: 'fields' }],
      fieldInfos: fields.filter(({ name }) => LABELS[name] && name !== named.name).map(({ name }) => ({ fieldName: name, label: LABELS[name], isEditable: false, visible: true })),
    },
  };
}

const mercator = ([w, s, e, n]) => {
  const x = (d) => (d * 20037508.342789244) / 180;
  const y = (d) => (Math.log(Math.tan(((90 + d) * Math.PI) / 360)) / Math.PI) * 20037508.342789244;
  return { xmin: x(w), ymin: y(s), xmax: x(e), ymax: y(n), spatialReference: { wkid: 102100, latestWkid: 3857 } };
};

const canWrite = !DRY && PASSWORD;
const token = canWrite ? await signIn() : '';
if (canWrite && ITEMS.some((i) => !i.id)) {
  const mine = await call(`${PORTAL}/content/users/${USER}?f=json&num=100&token=${token}`);
  for (const item of ITEMS.filter((i) => !i.id)) item.id = mine.items.find((m) => m.title === item.title && /geojson/i.test(m.type))?.id || '';
}

const changed = [];
for (const item of ITEMS) {
  item.data = await dataOf(item);
  item.features = JSON.parse(item.data).features;
  if (!item.features?.length) throw new Error(`${item.country}: no features in the data`);
  let state = 'NEW';
  if (item.id) {
    const r = await fetch(`${PORTAL}/content/items/${item.id}/data`, { headers: { 'User-Agent': UA } });
    if (!r.ok) throw new Error(`${item.country}: ArcGIS copy not readable (HTTP ${r.status})`);
    state = sha(item.data) === sha(Buffer.from(await r.arrayBuffer())) ? 'unchanged' : 'CHANGED';
  }
  say(`${item.country.padEnd(12)} ${state}${FORCE && state === 'unchanged' ? ' (sent again)' : ''}  ${item.features.length} features, ${item.title}`);
  if (FORCE || state === 'CHANGED') changed.push(item);
}

if (!changed.length) {
  say('Nothing to refresh.');
} else if (DRY) {
  for (const item of ITEMS) layer({ ...item, id: item.id || 'new' });
  say(`Dry run: ${changed.length} item(s) would be refreshed.`);
} else if (!PASSWORD) {
  say(`::notice::ARCGIS_PASSWORD is not set: ${changed.length} item(s) not refreshed.`);
} else {
  for (const item of changed) {
    const filename = item.path ? item.path.split('/').pop() : `${item.country}-border-checkpoints.geojson`;
    const body = { f: 'json', token, ...texts(item), file: [new Blob([item.data], { type: 'application/geo+json' }), item.country === 'japan' ? 'japan-transport-places.geojson' : filename], thumbnail: picture(item.country) };
    if (item.id) {
      await call(`${PORTAL}/content/users/${USER}/items/${item.id}/update`, { method: 'POST', body: form(body) });
      say(`${item.country}: refreshed (${item.data.length} bytes), snapshot date ${today}`);
    } else {
      const made = await call(`${PORTAL}/content/users/${USER}/addItem`, { method: 'POST', body: form({ ...body, type: 'GeoJson' }) });
      item.id = made.id;
      await call(`${PORTAL}/content/users/${USER}/items/${item.id}/share`, { method: 'POST', body: form({ f: 'json', token, everyone: 'true', org: 'false', groups: '' }) });
      say(`${item.country}: CREATED and public, id ${item.id} (write it in arcgis.json)`);
    }
  }
  const update = { f: 'json', token, ...texts(WEBMAP), thumbnail: picture('seven-countries') };
  if (FORCE) {
    const map = await call(`${PORTAL}/content/items/${WEBMAP.id}/data?f=json&token=${token}`);
    map.operationalLayers = ITEMS.map(layer);
    map.initialState = { viewpoint: { targetGeometry: mercator(WEBMAP.extent) } };
    update.text = JSON.stringify(map);
  }
  await call(`${PORTAL}/content/users/${USER}/items/${WEBMAP.id}/update`, { method: 'POST', body: form(update) });
  say(`web map: ${FORCE ? `${ITEMS.length} layers, ` : ''}snapshot date ${today}`);
}

if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `## ArcGIS Online\n\n${log.map((l) => `- ${l}`).join('\n')}\n`);
