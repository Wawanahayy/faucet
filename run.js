#!/usr/bin/env node

import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import axios from 'axios';

try { await import('dotenv').then(m => m.config()); } catch {}

function arg(name, def = null) {
  const i = process.argv.findIndex(a => a === `--${name}`);
  if (i === -1) return def;
  const v = process.argv[i + 1];
  if (!v || v.startsWith('--')) return true;
  return v;
}

const BASE_URL    = process.env.BASE_URL ?? 'https://hub.gopher-ai.com';
const INFO_PATH   = process.env.INFO_PATH ?? '/api/faucet-info';
const CLAIM_PATHS = (process.env.CLAIM_PATHS ?? '/api/faucet')
  .split(',').map(s => s.trim()).filter(Boolean);

const ADDRESS     = (arg('address') ?? process.env.GOPHER_ADDRESS ?? '').trim();
const ONCE        = Boolean(arg('once', false));
const DRY_RUN     = (arg('dry-run', process.env.DRY_RUN ?? '0') + '') === '1';
const INTERVAL    = Number(arg('interval', process.env.INTERVAL_SEC ?? '45')) || 45;
const MAX_RETRY   = Number(arg('max-retry', process.env.MAX_RETRY ?? '3')) || 3;
const CLAIM_TOKEN = process.env.CLAIM_TOKEN ?? ''; // opsional (turnstile/csrf)
const LOG_JSON    = Boolean(arg('json', process.env.LOG_JSON ?? '0'));
const LOG_CONCISE = Boolean(arg('concise', process.env.LOG_CONCISE ?? '0'));

if (!ADDRESS) {
  console.error('❌ Address kosong. Isi via --address gopher1... atau GOPHER_ADDRESS di .env');
  process.exit(1);
}

const http = axios.create({
  baseURL: BASE_URL,
  timeout: 15000,
  headers: {
    'Accept-Encoding': 'gzip, deflate, br',
    'Accept': '*/*',
    'User-Agent': 'GopherFaucetClaimer/1.4 (+node18)',
    'Origin': BASE_URL,
    'Referer': `${BASE_URL}/gopher-faucet`,
  },
  validateStatus: s => s >= 200 && s < 600,
});

const etagFile = path.resolve('.faucet-info.etag');
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

/* ---------- utils ---------- */
const toBI = (v) => {
  if (v === null || v === undefined) return null;
  try {
    if (typeof v === 'bigint') return v;
    if (typeof v === 'number') return BigInt(Math.trunc(v));
    if (typeof v === 'string' && v.trim() !== '') return BigInt(v);
  } catch {}
  return null;
};
const fmt = (bi) => {
  if (bi === null || bi === undefined) return '(null)';
  try { return Number(bi).toLocaleString('en-US'); }
  catch { return bi.toString(); }
};
const brief = (obj, n = 200) => {
  try {
    const s = typeof obj === 'string' ? obj : JSON.stringify(obj);
    return s.length > n ? s.slice(0, n) : s;
  } catch {
    return String(obj);
  }
};

function stripHtml(s) {
  return s.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
}
function extractCoreMessage(body) {
  try {
    if (body == null) return '';
    if (typeof body === 'object') {
      // prioritas field error/message/successMessage
      const msg = body.error ?? body.message ?? body.msg ?? body.reason ?? body.detail ?? '';
      if (typeof msg === 'string' && msg.trim()) return msg.trim();
      // kalau cuma ada string di field lain
      for (const k of Object.keys(body)) {
        const v = body[k];
        if (typeof v === 'string' && v.trim().length > 0) return v.trim();
      }
      return JSON.stringify(body);
    }
    if (typeof body === 'string') {
      // jika HTML, strip
      if (/<\/?[a-z][\s\S]*>/i.test(body)) return stripHtml(body);
      return body.trim();
    }
    return String(body);
  } catch {
    return String(body ?? '');
  }
}

function classifyResponse(status) {
  if (status === 429) return 'RateLimited';
  if (status === 405) return 'MethodNotAllowed';
  if (status === 404) return 'NotFound';
  if (status === 400) return 'BadRequest';
  if (status === 401) return 'Unauthorized';
  if (status === 403) return 'Forbidden';
  if (status >= 500 && status < 600) return 'ServerError';
  if (status >= 200 && status < 300) return 'Success';
  return 'UnexpectedStatus';
}

function logFail(name, status, body, extra = {}) {
  const message = extractCoreMessage(body);

  if (LOG_JSON) {
    if (LOG_CONCISE) {
      console.log(JSON.stringify({ level: 'error', message, ts: new Date().toISOString() }));
    } else {
      console.log(JSON.stringify({
        level: 'error',
        event: 'claim_failed',
        name, status,
        message,
        body: brief(body, 300),
        ...extra,
        ts: new Date().toISOString(),
      }));
    }
  } else {
    if (LOG_CONCISE) {
      console.log(message || `❌ [${name}]`);
    } else {
      const note = message ? ` — ${message}` : '';
      console.log(`❌ [${name}] status=${status}${note}`);
    }
  }
}

/* ---------- faucet-info ---------- */
function pickInfo(info) {
  const status = (info?.status ?? info?.faucet_status ?? info?.state ?? '').toString();
  const configured = Boolean(info?.configured);
  const denom = info?.denom ?? info?.token ?? 'ugoai';
  const faucetAddress = info?.faucetAddress ?? info?.faucet_address ?? null;

  const perReq =
    toBI(info?.amount_per_request) ??
    toBI(info?.amountPerRequest) ??
    toBI(info?.per_request) ??
    toBI(info?.perRequest);

  const balance =
    toBI(info?.balance) ??
    toBI(info?.faucet_balance) ??
    toBI(info?.available);

  const ready = /ready/i.test(status) || configured === true;
  return { ready, status, configured, perReq, balance, denom, faucetAddress, raw: info };
}

async function getFaucetInfo() {
  let savedEtag = '';
  if (fs.existsSync(etagFile)) {
    try { savedEtag = fs.readFileSync(etagFile, 'utf8').trim(); } catch {}
  }
  const headers = {};
  if (savedEtag) headers['If-None-Match'] = savedEtag;

  let res = await http.get(INFO_PATH, { headers });
  if (res.status === 304) {
    console.log('🔄  304 Not Modified — ambil body fresh tanpa If-None-Match');
    res = await http.get(INFO_PATH);
  }
  const newTag = res.headers.etag;
  if (newTag) {
    try {
      const oldTag = fs.existsSync(etagFile) ? fs.readFileSync(etagFile, 'utf8').trim() : '';
      if (oldTag && oldTag !== newTag) console.log(`🆕 ETag berubah: ${oldTag} → ${newTag}`);
      fs.writeFileSync(etagFile, newTag);
    } catch {}
  }
  if (res.status !== 200) {
    throw new Error(`GET ${INFO_PATH} gagal: HTTP ${res.status} ${res.statusText} :: ${brief(res.data, 200)}`);
  }
  return res.data;
}

/* ---------- claim flow ---------- */
async function attemptOne(path, method, headers, dataOrParams) {
  try {
    let res;
    if (method === 'GET') {
      res = await http.get(path, { headers, params: dataOrParams });
    } else {
      res = await http.request({ url: path, method, headers, data: dataOrParams });
    }
    const name = classifyResponse(res.status);
    // log internal satu baris
    const bodyPreview = typeof res.data === 'string' ? brief(stripHtml(res.data), 160) : brief(res.data, 160);
    console.log(`   → ${method} ${path} [${res.status} ${name}] ${bodyPreview ? `:: ${bodyPreview}` : ''}`);
    return { ...res, _name: name };
  } catch (e) {
    console.log(`   → ${method} ${path} THROW: ${e.message}`);
    return { status: 599, data: { error: e.message }, headers: {}, _name: 'NetworkError' };
  }
}

function buildJson(addr, denom) {
  return { address: addr, denom, ...(CLAIM_TOKEN ? { token: CLAIM_TOKEN } : {}) };
}

async function tryClaimRespect429(addr, denom) {
  const path = CLAIM_PATHS[0];
  const headers = { 'Content-Type': 'application/json', ...(CLAIM_TOKEN ? { 'cf-turnstile-response': CLAIM_TOKEN } : {}) };
  const body = buildJson(addr, denom);

  const maxLocalTries = 12;
  let last = null;

  for (let i = 1; i <= maxLocalTries; i++) {
    console.log(`🧪 Coba path: ${path} (trial ${i}/${maxLocalTries})`);
    if (!LOG_CONCISE) console.log(`   Payload: body=${brief(body, 200)}`);

    const res = await attemptOne(path, 'POST', headers, body);

    if (res.status >= 200 && res.status < 300) {
      return { ok: true, path, method: 'POST', data: res.data };
    }

    const name = res._name;
    last = { path, method: 'POST', status: res.status, name, data: res.data };

    if (name === 'RateLimited') {
      const ra = res.headers?.['retry-after'];
      const raMs = ra ? Math.max(0, Math.floor(Number(ra) * 1000)) : 0;
      const jitterMs = 7000 + Math.floor(Math.random() * 8000);
      const waitMs = Math.max(raMs, jitterMs);
      logFail(name, res.status, res.data, { retryAfterSec: ra ?? null, waitMs });
      await sleep(waitMs);
      continue;
    }

    if (name === 'ServerError') {
      const waitMs = 3000 + Math.floor(Math.random() * 3000);
      logFail(name, res.status, res.data, { waitMs });
      await sleep(waitMs);
      continue;
    }

    logFail(name, res.status, res.data);
    break;
  }
  return { ok: false, last };
}

async function claimWithRetry(addr, denom, maxRetry = 3) {
  for (let attempt = 1; attempt <= maxRetry; attempt++) {
    console.log(`🚀 Klaim attempt #${attempt} …`);
    if (DRY_RUN) {
      console.log('🧪 DRY_RUN=1 → skip POST klaim. (simulasi sukses)');
      return { ok: true, dryRun: true };
    }

    const res = await tryClaimRespect429(addr, denom);
    if (res.ok) {
      const msg = extractCoreMessage(res.data) || 'Claim succeeded';
      if (LOG_JSON) {
        console.log(JSON.stringify({ level: 'info', event: 'claim_succeeded', message: msg, ts: new Date().toISOString() }));
      } else {
        console.log(`✅ ${msg}`);
      }
      return { ok: true, data: res.data };
    }

    const last = res.last ?? {};
    const failMsg = extractCoreMessage(last.data);
    if (LOG_JSON) {
      console.log(JSON.stringify({
        level: 'warn',
        event: 'claim_attempt_failed',
        attempt,
        name: last.name,
        status: last.status,
        message: failMsg,
        ts: new Date().toISOString(),
      }));
    } else {
      console.warn(failMsg ? `⚠️  ${failMsg}` : `⚠️  Klaim gagal (last=${last.status} ${last.name})`);
    }

    if (attempt === maxRetry) return { ok: false, error: new Error(failMsg || `claim failed: last=${last.status} ${last.name}`) };

    const backoff = 20000 + Math.floor(Math.random() * 15000); // 20–35s
    if (!LOG_CONCISE) console.log(`⏳ Cooldown luar ${Math.round(backoff/1000)}s…`);
    await sleep(backoff);
  }
  return { ok: false, error: new Error('unknown') };
}

/* ---------- main loop ---------- */
async function once() {
  console.log('🔎 Ambil faucet-info…');
  const infoRaw = await getFaucetInfo();
  const info = pickInfo(infoRaw);

  if (!LOG_CONCISE) {
    console.log('ℹ️  Raw info:', info.raw);
    console.log(`📌 Ready: ${info.ready ? 'YES' : 'NO'} (status="${info.status || '-'}", configured=${info.configured})`);
    console.log(`🏦 Balance: ${fmt(info.balance)} ${info.denom} | Per Request: ${fmt(info.perReq)} ${info.denom}`);
    if (info.faucetAddress) console.log(`🏧 Faucet Address: ${info.faucetAddress}`);
    console.log(`👛 Recipient: ${ADDRESS}`);
  }

  if (!info.ready) {
    const msg = 'Faucet not ready';
    LOG_JSON ? console.log(JSON.stringify({ level: 'info', message: msg })) : console.log(`🟡 ${msg}`);
    return;
  }
  if (info.perReq == null || info.balance == null) {
    const msg = 'amount_per_request / balance missing';
    LOG_JSON ? console.log(JSON.stringify({ level: 'error', message: msg })) : console.log(`🟠 ${msg}`);
    return;
  }
  if (info.balance < info.perReq) {
    const msg = 'Faucet balance insufficient';
    LOG_JSON ? console.log(JSON.stringify({ level: 'error', message: msg })) : console.log(`🔴 ${msg}`);
    return;
  }

  const res = await claimWithRetry(ADDRESS, info.denom, MAX_RETRY);
  if (!res.ok) {
    const msg = res.error?.message ?? String(res.error);
    LOG_JSON ? console.log(JSON.stringify({ level: 'error', event: 'claim_final_failed', message: msg, ts: new Date().toISOString() })) : console.error(`❌ ${msg}`);
  }
}

async function main() {
  console.log('=== Gopher Faucet Claimer ===');
  console.log(`Base URL  : ${BASE_URL}`);
  console.log(`Info Path : ${INFO_PATH}`);
  console.log(`Claim Path: ${CLAIM_PATHS.join(' | ')}`);
  console.log(`Interval  : ${INTERVAL}s ${ONCE ? '(once)' : '(loop)'} | MaxRetry: ${MAX_RETRY} | DRY_RUN: ${DRY_RUN ? 'ON' : 'OFF'}`);
  if (CLAIM_TOKEN) console.log('Token     : (CLAIM_TOKEN provided)');
  if (LOG_JSON) console.log('Log Mode  : JSON');
  if (LOG_CONCISE) console.log('Concise   : ON');
  console.log('');

  if (ONCE) {
    await once();
    return;
  }
  while (true) {
    try { await once(); }
    catch (e) { console.error('💥 Uncaught error:', e?.message ?? e); }
    await sleep(INTERVAL * 1000);
  }
}

main().catch(err => {
  console.error('FATAL:', err);
  process.exit(1);
});
