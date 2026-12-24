// Daily data refresh for the dashboard (runs in GitHub Actions, Node 20+, no dependencies).
// Pulls Google Search Console data with a service account and rewrites data.js.
// Settings live in scripts/config.json; the service-account key comes from the GOOGLE_SA_KEY secret.
import { createSign } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';

const here = new URL('.', import.meta.url);
const config = JSON.parse(await readFile(new URL('config.json', here), 'utf8'));
const DATA_FILE = new URL('../data.js', here);

const rawKey = process.env.GOOGLE_SA_KEY;
if (!rawKey) {
  console.log('GOOGLE_SA_KEY is not set yet, so nothing was refreshed. See README.md, "רענון אוטומטי".');
  process.exit(0);
}
const key = JSON.parse(rawKey);

const b64url = (s) => Buffer.from(s).toString('base64url');
async function accessToken(scope) {
  const now = Math.floor(Date.now() / 1000);
  const head = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claims = b64url(JSON.stringify({ iss: key.client_email, scope, aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600 }));
  const sig = createSign('RSA-SHA256').update(`${head}.${claims}`).sign(key.private_key).toString('base64url');
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${head}.${claims}.${sig}` }),
  });
  const body = await res.json();
  if (!res.ok) throw new Error(`Google sign-in failed: ${body.error_description || body.error || res.status}`);
  return body.access_token;
}

const iso = (d) => d.toISOString().slice(0, 10);
const daysAgo = (n) => { const d = new Date(); d.setUTCDate(d.getUTCDate() - n); return iso(d); };

// ---------- Search Console ----------
const gscToken = await accessToken('https://www.googleapis.com/auth/webmasters.readonly');
async function gsc(body) {
  const url = `https://searchconsole.googleapis.com/webmasters/v3/sites/${encodeURIComponent(config.gsc.site)}/searchAnalytics/query`;
  const res = await fetch(url, { method: 'POST', headers: { authorization: `Bearer ${gscToken}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const json = await res.json();
  if (!res.ok) throw new Error(`Search Console refused the request for ${config.gsc.site}: ${json.error?.message || res.status}. Is the service account added as a user on this property?`);
  return json.rows || [];
}
const end = daysAgo(config.gsc.lagDays ?? 2);
const enFilter = [{ filters: [{ dimension: 'page', operator: 'contains', expression: config.gsc.enPathContains }] }];
// the Hebrew site = the whole domain except the English pages (the personal area my.* is part of it)
const heFilter = [{ filters: [{ dimension: 'page', operator: 'notContains', expression: config.gsc.enPathContains }] }];

async function dailyCsv(filterGroups) {
  const rows = await gsc({ startDate: config.gsc.start, endDate: end, dimensions: ['date'], rowLimit: 25000, dimensionFilterGroups: filterGroups });
  return rows
    .map((r) => [r.keys[0], Math.round(r.clicks), Math.round(r.impressions), r.position.toFixed(2)].join(','))
    .sort()
    .join('\n');
}
const csvMain = await dailyCsv(undefined);
const csvEn = await dailyCsv(enFilter);
const csvHe = await dailyCsv(heFilter);
if (!csvMain) throw new Error('Search Console returned no daily rows for the whole domain; data.js was left as it was.');

const topStart = daysAgo((config.gsc.lagDays ?? 2) + (config.gsc.topDays ?? 90) - 1);
const topQueries = async (filterGroups) => (await gsc({ startDate: topStart, endDate: end, dimensions: ['query'], rowLimit: 12, dimensionFilterGroups: filterGroups }))
  .map((r) => [r.keys[0], Math.round(r.clicks), Math.round(r.impressions), +(r.ctr * 100).toFixed(1), +r.position.toFixed(1)]);
const topPages = async (filterGroups) => (await gsc({ startDate: topStart, endDate: end, dimensions: ['page'], rowLimit: 10, dimensionFilterGroups: filterGroups }))
  .map((r) => [r.keys[0], Math.round(r.clicks), Math.round(r.impressions), +r.position.toFixed(1)]);
const queries = await topQueries(undefined);
const pages = await topPages(undefined);
const topBySite = {
  he: { queries: await topQueries(heFilter), pages: await topPages(heFilter) },
  en: { queries: await topQueries(enFilter), pages: await topPages(enFilter) },
};

// ---------- Google Analytics 4 ----------
// Users are not additive across days, so every period (quarter and month) is its own report.
// days = days in the period on which the site recorded sessions (tracking gaps show up as fewer days).
async function gaData() {
  const cfg = config.ga;
  const token = await accessToken('https://www.googleapis.com/auth/analytics.readonly');
  async function report(property, body) {
    const res = await fetch(`https://analyticsdata.googleapis.com/v1beta/properties/${property}:runReport`, {
      method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    const json = await res.json();
    if (!res.ok) throw new Error(`Google Analytics refused the request for property ${property}: ${json.error?.message || res.status}. Is the service account a Viewer on it?`);
    return Object.assign(json.rows || [], { headers: (json.dimensionHeaders || []).map((h) => h.name) });
  }
  const num = (v) => Number(v?.value ?? 0);
  const gaEnd = daysAgo(1);
  // quarters and months from the start date to yesterday, newest first
  const periods = [];
  for (let d = new Date(cfg.start + 'T00:00:00Z'); iso(d) <= gaEnd; d.setUTCMonth(d.getUTCMonth() + 1)) {
    const y = d.getUTCFullYear(), m = d.getUTCMonth();
    const mEnd = iso(new Date(Date.UTC(y, m + 1, 0)));
    periods.push({ id: `${y}-${String(m + 1).padStart(2, '0')}`, type: 'm', start: iso(d), end: mEnd < gaEnd ? mEnd : gaEnd });
    if (m % 3 === 0) {
      const qEnd = iso(new Date(Date.UTC(y, m + 3, 0)));
      periods.push({ id: `Q${m / 3 + 1} ${y}`, type: 'q', start: iso(d), end: qEnd < gaEnd ? qEnd : gaEnd });
    }
  }
  periods.reverse();
  const batches = [];
  for (let i = 0; i < periods.length; i += 4) batches.push(periods.slice(i, i + 4));
  const ranges = (b) => b.map((p, i) => ({ startDate: p.start, endDate: p.end, name: `r${i}` }));

  async function perPeriod(property, extra, read) {
    const out = {};
    for (const b of batches) {
      const rows = await report(property, { dateRanges: ranges(b), ...extra });
      // with several date ranges GA adds a "dateRange" dimension (r0, r1, ...); with one range it does not
      const at = rows.headers.indexOf('dateRange');
      for (const r of rows) {
        const dims = r.dimensionValues.map((v) => v.value);
        const p = at < 0 ? b[0] : b[Number(dims[at].slice(1))];
        read(out, p.id, at < 0 ? dims : dims.filter((_, i) => i !== at), r.metricValues);
      }
    }
    return out;
  }

  // a site can be a whole property, or the part of a property that matches a filter (e.g. the English pages)
  const siteFilter = (s) => s.filter ? { dimensionFilter: { filter: { fieldName: s.filter.fieldName, stringFilter: { matchType: s.filter.matchType, value: s.filter.value } } } } : {};
  const sites = [];
  for (const s of cfg.sites) {
    try {
      const daily = await report(s.property, { dateRanges: [{ startDate: cfg.start, endDate: gaEnd }], dimensions: [{ name: 'date' }], metrics: [{ name: 'sessions' }], limit: 2000, ...siteFilter(s) });
      const active = daily.filter((r) => num(r.metricValues[0]) > 0).map((r) => r.dimensionValues[0].value.replace(/(\d{4})(\d{2})(\d{2})/, '$1-$2-$3'));
      const stats = await perPeriod(s.property, { metrics: [{ name: 'sessions' }, { name: 'totalUsers' }, { name: 'averageSessionDuration' }], ...siteFilter(s) }, (o, pid, dims, m) => {
        o[pid] = { s: num(m[0]), u: num(m[1]), d: Math.round(num(m[2])) };
      });
      for (const p of periods) if (stats[p.id]) stats[p.id].days = active.filter((d) => d >= p.start && d <= p.end).length;
      sites.push({ key: s.key, name: s.name, stats });
    } catch (e) { console.log(`GA: skipped ${s.name}: ${e.message}`); }
  }

  const aiSite = cfg.sites.find((s) => s.key === cfg.aiSite);
  const aiFilter = { filter: { fieldName: 'sessionSource', stringFilter: { matchType: 'FULL_REGEXP', value: cfg.aiSourcePattern, caseSensitive: false } } };
  const channel = (src) => /chatgpt|openai/i.test(src) ? 'ChatGPT' : /gemini|bard/i.test(src) ? 'Gemini' : /perplexity/i.test(src) ? 'Perplexity'
    : /claude|anthropic/i.test(src) ? 'Claude' : /copilot/i.test(src) ? 'Copilot' : /deepseek/i.test(src) ? 'DeepSeek' : 'אחר';
  // AI-tool traffic for each site: the AI-source filter, and for a filtered site (English) its page filter as well
  async function aiTraffic(s) {
    const own = siteFilter(s).dimensionFilter;
    const filter = own ? { andGroup: { expressions: [aiFilter, own] } } : aiFilter;
    const out = await perPeriod(s.property, { metrics: [{ name: 'sessions' }, { name: 'totalUsers' }], dimensionFilter: filter }, (o, pid, dims, m) => {
      o[pid] = { s: num(m[0]), u: num(m[1]), channels: {} };
    });
    await perPeriod(s.property, { dimensions: [{ name: 'sessionSource' }], metrics: [{ name: 'sessions' }, { name: 'totalUsers' }], dimensionFilter: filter, limit: 500 }, (o, pid, dims, m) => {
      const c = out[pid]?.channels; if (!c) return;
      const k = channel(dims[0]); c[k] = c[k] || { s: 0, u: 0 }; c[k].s += num(m[0]); c[k].u += num(m[1]);
    });
    return out;
  }
  const aiBySite = {};
  for (const s of cfg.sites) {
    try { aiBySite[s.key] = await aiTraffic(s); } catch (e) { console.log(`GA: AI traffic for ${s.name} skipped: ${e.message}`); }
  }
  const ai = aiBySite[aiSite.key] || null;

  const pages = {};
  for (const [key, dim] of Object.entries(cfg.topPages || {})) {
    const s = cfg.sites.find((x) => x.key === key); if (!s) continue;
    pages[key] = {};
    try {
      for (const p of periods) {
        const rows = await report(s.property, { dateRanges: [{ startDate: p.start, endDate: p.end }], dimensions: [{ name: dim }], metrics: [{ name: 'screenPageViews' }, { name: 'totalUsers' }], orderBys: [{ metric: { metricName: 'totalUsers' }, desc: true }], limit: 10, ...siteFilter(s) });
        pages[key][p.id] = rows.map((r) => [r.dimensionValues[0].value, num(r.metricValues[0]), num(r.metricValues[1])]);
      }
    } catch (e) { console.log(`GA: top pages for ${s.name} skipped: ${e.message}`); delete pages[key]; }
  }
  // views and users of every page, per period, for the "בדיקת עמוד" tab (the whole property: Hebrew and /en/ pages)
  let pageViews = null;
  const whole = cfg.sites.find((s) => !s.filter);
  if (whole) {
    try {
      pageViews = await perPeriod(whole.property, { dimensions: [{ name: 'pagePath' }], metrics: [{ name: 'screenPageViews' }, { name: 'totalUsers' }], limit: 200000 }, (o, pid, dims, m) => {
        (o[pid] = o[pid] || []).push([dims[0], num(m[0]), num(m[1])]);
      });
    } catch (e) { console.log(`GA: page views per page skipped: ${e.message}`); }
  }
  // sessions and users by country, per site and period: [ISO alpha-2 code or '' when unknown, sessions, users]
  const countries = {};
  for (const s of cfg.sites) {
    try {
      countries[s.key] = await perPeriod(s.property, { dimensions: [{ name: 'countryId' }], metrics: [{ name: 'sessions' }, { name: 'totalUsers' }], limit: 5000, ...siteFilter(s) }, (o, pid, dims, m) => {
        (o[pid] = o[pid] || []).push([/^[A-Z]{2}$/.test(dims[0]) ? dims[0] : '', num(m[0]), num(m[1])]);
      });
    } catch (e) { console.log(`GA: countries for ${s.name} skipped: ${e.message}`); }
  }
  console.log(`GA: ${sites.length} sites, ${periods.length} periods, AI ${ai ? 'ok' : 'missing'}, top pages for ${Object.keys(pages).join(', ') || 'none'}, views per page ${pageViews ? 'ok' : 'missing'}.`);
  return { end: gaEnd, periods, sites, ai, aiBySite, pages, pageViews, countries };
}
let ga = null;
if (config.ga?.sites?.length) {
  try { ga = await gaData(); } catch (e) { console.log(`GA: not refreshed: ${e.message}`); }
}

// ---------- per-page data for the "בדיקת עמוד" tab (pages-data.js, loaded only when the tab opens) ----------
// Search Console clicks/impressions/position per page and month, and GA views/users per page and period,
// joined on the decoded, lower-case path. Pages with very little activity are left out to keep the file small.
const pageViews = ga ? ga.pageViews : null;
if (ga) delete ga.pageViews;
async function writePageData() {
  const normPath = (u) => {
    let p = String(u);
    try { p = new URL(p, 'https://innovationisrael.org.il').pathname; } catch {}
    try { p = decodeURIComponent(p); } catch {}
    p = p.toLowerCase();
    if (p.length > 1) p = p.replace(/\/+$/, '');
    return p || '/';
  };
  const first = csvMain.split('\n')[0].slice(0, 7);
  const months = [];
  for (let d = new Date(first + '-01T00:00:00Z'); iso(d) <= end; d.setUTCMonth(d.getUTCMonth() + 1)) months.push(iso(d).slice(0, 7));
  const map = new Map();
  const entry = (path) => { let e = map.get(path); if (!e) { e = { url: null, best: -1, gsc: [], ga: [], imp: 0, views: 0, clicks: 0 }; map.set(path, e); } return e; };
  for (const [mi, m] of months.entries()) {
    const mStart = m + '-01';
    const last = iso(new Date(Date.UTC(+m.slice(0, 4), +m.slice(5, 7), 0)));
    const mEnd = last < end ? last : end;
    const byPath = new Map();
    for (let startRow = 0; ; startRow += 25000) {
      const rows = await gsc({ startDate: mStart, endDate: mEnd, dimensions: ['page'], rowLimit: 25000, startRow });
      for (const r of rows) {
        const path = normPath(r.keys[0]);
        const e = entry(path);
        if (r.clicks > e.best) { e.best = r.clicks; e.url = r.keys[0]; }
        const b = byPath.get(path) || { c: 0, i: 0, pw: 0 };
        b.c += r.clicks; b.i += r.impressions; b.pw += r.position * r.impressions;
        byPath.set(path, b);
      }
      if (rows.length < 25000) break;
    }
    for (const [path, b] of byPath) {
      const e = entry(path);
      e.gsc.push(mi, Math.round(b.c), Math.round(b.i), Math.round((b.pw / (b.i || 1)) * 10));
      e.imp += b.i; e.clicks += b.c;
    }
  }
  const periods = ga ? ga.periods.map((p) => p.id) : [];
  if (pageViews) {
    for (const [pi, pid] of periods.entries()) {
      const byPath = new Map();
      for (const [raw, v, u] of pageViews[pid] || []) {
        const path = normPath(raw);
        const b = byPath.get(path) || { v: 0, u: 0 };
        b.v += v; b.u += u; byPath.set(path, b);
      }
      for (const [path, b] of byPath) {
        if (!b.v && !b.u) continue;
        const e = entry(path);
        e.ga.push(pi, b.v, b.u);
        if (/^\d{4}-\d{2}$/.test(pid)) e.views += b.v; // count months only, so quarters are not counted twice
      }
    }
  }
  // the URL is kept only when it can't be rebuilt from the path (another host, upper case, etc.)
  const rebuilt = (path) => ('https://innovationisrael.org.il' + encodeURI(path)).toLowerCase();
  const pagesOut = [...map.entries()]
    .filter(([, e]) => e.imp >= 50 || e.views >= 50)
    .sort((a, b) => b[1].clicks - a[1].clicks || b[1].views - a[1].views)
    .map(([path, e]) => [path, e.url && e.url.replace(/\/+$/, '').toLowerCase() !== rebuilt(path) ? e.url : null, e.gsc, e.ga]);
  const body = `// Written by scripts/refresh.mjs. Do not edit by hand: the daily refresh replaces this file.
// pages: [path, Search Console URL or null, gsc [monthIndex, clicks, impressions, position×10, ...], ga [periodIndex, views, users, ...]]
window.IIA_PAGE_DATA = ${JSON.stringify({ updated: new Date().toISOString(), gscEnd: end, months, periods, pages: pagesOut })};
`;
  await writeFile(new URL('../pages-data.js', here), body);
  console.log(`pages-data.js: ${pagesOut.length} pages (of ${map.size}), ${months.length} months, ${(body.length / 1024).toFixed(0)} KB.`);
}
try { await writePageData(); } catch (e) { console.log(`pages-data.js not refreshed: ${e.message}`); }

// ---------- countries (the "מדינות" tab) ----------
// Search Console names countries by ISO alpha-3 code, Analytics by alpha-2; both are stored as alpha-2 ('' = unknown).
const ISO2 = Object.fromEntries(('abwAW afgAF agoAO aiaAI alaAX albAL andAD areAE argAR armAM asmAS atgAG ausAU autAT azeAZ bdiBI belBE benBJ besBQ bfaBF bgdBD bgrBG bhrBH bhsBS bihBA blmBL blrBY blzBZ bmuBM bolBO braBR brbBB brnBN btnBT bwaBW cafCF canCA cckCC cheCH chlCL chnCN civCI cmrCM codCD cogCG cokCK colCO comKM cpvCV criCR cubCU cuwCW cxrCX cymKY cypCY czeCZ deuDE djiDJ dmaDM dnkDK domDO dzaDZ ecuEC egyEG eriER espES estEE ethET finFI fjiFJ flkFK fraFR froFO fsmFM gabGA gbrGB geoGE ggyGG ghaGH gibGI ginGN glpGP gmbGM gnbGW gnqGQ grcGR grdGD grlGL gtmGT gufGF gumGU guyGY hkgHK hndHN hrvHR htiHT hunHU idnID imnIM indIN iotIO irlIE irnIR irqIQ islIS isrIL itaIT jamJM jeyJE jorJO jpnJP kazKZ kenKE kgzKG khmKH kirKI knaKN korKR kwtKW laoLA lbnLB lbrLR lbyLY lcaLC lieLI lkaLK lsoLS ltuLT luxLU lvaLV macMO mafMF marMA mcoMC mdaMD mdgMG mdvMV mexMX mhlMH mkdMK mliML mltMT mmrMM mneME mngMN mnpMP mozMZ mrtMR msrMS mtqMQ musMU mwiMW mysMY mytYT namNA nclNC nerNE nfkNF ngaNG nicNI niuNU nldNL norNO nplNP nruNR nzlNZ omnOM pakPK panPA pcnPN perPE phlPH plwPW pngPG polPL priPR prkKP prtPT pryPY psePS pyfPF qatQA reuRE rouRO rusRU rwaRW sauSA sdnSD senSN sgpSG shnSH sjmSJ slbSB sleSL slvSV smrSM somSO spmPM srbRS ssdSS stpST surSR svkSK svnSI sweSE swzSZ sxmSX sycSC syrSY tcaTC tcdTD tgoTG thaTH tjkTJ tklTK tkmTM tlsTL tonTO ttoTT tunTN turTR tuvTV twnTW tzaTZ ugaUG ukrUA umiUM uryUY usaUS uzbUZ vatVA vctVC venVE vgbVG virVI vnmVN vutVU wlfWF wsmWS xksXK xkkXK yemYE zafZA zmbZM zweZW')
  .split(' ').map((x) => [x.slice(0, 3), x.slice(3)]));
async function geoData() {
  const out = { gscEnd: end, gsc: { he: {}, en: {} }, ga: (ga && ga.countries) || {} };
  for (let d = new Date(csvMain.slice(0, 7) + '-01T00:00:00Z'); iso(d) <= end; d.setUTCMonth(d.getUTCMonth() + 1)) {
    const m = iso(d).slice(0, 7), last = iso(new Date(Date.UTC(+m.slice(0, 4), +m.slice(5, 7), 0)));
    for (const [k, filter] of [['he', heFilter], ['en', enFilter]]) {
      const rows = await gsc({ startDate: iso(d), endDate: last < end ? last : end, dimensions: ['country'], rowLimit: 1000, dimensionFilterGroups: filter });
      const by = new Map();
      for (const r of rows) {
        const c = ISO2[r.keys[0].toLowerCase()] || '', b = by.get(c) || [0, 0, 0];
        b[0] += r.clicks; b[1] += r.impressions; b[2] += r.position * r.impressions; by.set(c, b);
      }
      out.gsc[k][m] = [...by].map(([c, b]) => [c, Math.round(b[0]), Math.round(b[1]), +(b[2] / (b[1] || 1)).toFixed(1)]);
    }
  }
  // temporary: compare ways of asking for one month, to see which returns every click
  const pm = iso(new Date(Date.UTC(+end.slice(0, 4), +end.slice(5, 7) - 2, 1))).slice(0, 7);
  const span = { startDate: pm + '-01', endDate: iso(new Date(Date.UTC(+pm.slice(0, 4), +pm.slice(5, 7), 0))), rowLimit: 25000 };
  const sum = (rows) => [rows.length, Math.round(rows.reduce((a, r) => a + r.clicks, 0)), Math.round(rows.reduce((a, r) => a + r.impressions, 0))];
  out.probe = { month: pm };
  for (const [k, groups] of [['all', undefined], ['he', heFilter], ['en', enFilter]]) {
    const o = out.probe[k] = {};
    const tryIt = async (name, body) => { try { o[name] = sum(await gsc({ ...span, ...body })); } catch (e) { o[name] = e.message.slice(0, 160); } };
    for (const dims of [[], ['date'], ['country'], ['date', 'country'], ['country', 'device'], ['country', 'page'], ['device']]) await tryIt(dims.join('+') || 'none', { dimensions: dims, dimensionFilterGroups: groups });
    for (const cc of ['isr', 'usa']) await tryIt('only ' + cc, { dimensions: [], dimensionFilterGroups: [{ filters: [...(groups ? groups[0].filters : []), { dimension: 'country', operator: 'equals', expression: cc }] }] });
    await tryIt('not isr', { dimensions: [], dimensionFilterGroups: [{ filters: [...(groups ? groups[0].filters : []), { dimension: 'country', operator: 'notEquals', expression: 'isr' }] }] });
  }
  return out;
}
let geo = null;
try { geo = await geoData(); console.log(`Countries: ${Object.keys(geo.gsc.he).length} months of Search Console, Analytics for ${Object.keys(geo.ga).join(', ') || 'none'}.`); } catch (e) { console.log(`Countries not refreshed: ${e.message}`); }
if (ga) delete ga.countries;

// ---------- write data.js ----------
const out = `// Written by scripts/refresh.mjs. Do not edit by hand: the daily refresh replaces this file.
// Google Search Console, daily: date,clicks,impressions,avg position
// csv-main = ${config.gsc.site} (whole domain), csv-en = pages containing "${config.gsc.enPathContains}", csv-he = all other pages
window.IIA_DATA = {
updated: ${JSON.stringify(new Date().toISOString())},
topRange: ${JSON.stringify([topStart, end])},
queries: ${JSON.stringify(queries)},
pages: ${JSON.stringify(pages)},
topBySite: ${JSON.stringify(topBySite)},
ga: ${JSON.stringify(ga)},
geo: ${JSON.stringify(geo)},
'csv-main': \`${csvMain}\`,
'csv-en': \`${csvEn}\`,
'csv-he': \`${csvHe}\`,
};
`;
await writeFile(DATA_FILE, out);
console.log(`data.js refreshed: ${csvMain.split('\n').length} days (whole domain), ${csvEn ? csvEn.split('\n').length : 0} days (/en), top lists ${topStart} to ${end}.`);
