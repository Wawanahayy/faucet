#!/usr/bin/env node

import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import axios from 'axios';
import bip39 from 'bip39';
import { HDKey } from '@scure/bip32';
import * as secp from '@noble/secp256k1';
import { bech32 } from 'bech32';
import { createHash } from 'node:crypto';
import { HttpsProxyAgent } from 'https-proxy-agent';
import { HttpProxyAgent } from 'http-proxy-agent';

try { (await import('dotenv')).config(); } catch {}

const arg = (k, d=null) => {
  const i = process.argv.findIndex(a => a === `--${k}`);
  if (i === -1) return d;
  const v = process.argv[i+1];
  return (!v || v.startsWith('--')) ? true : v;
};

const BASE_URL    = (process.env.BASE_URL ?? 'https://hub.gopher-ai.com').replace(/\/$/, '');
const INFO_PATH   = process.env.INFO_PATH  ?? '/api/faucet-info';
const CLAIM_PATH  = process.env.CLAIM_PATH ?? '/api/faucet';
const CLAIM_TOKEN = process.env.CLAIM_TOKEN ?? ''; 
const HRP         = (process.env.HRP ?? 'gopher').trim();
const HD_PATH     = (process.env.HD_PATH ?? "m/44'/118'/0'/0/0").trim();
const DENOM_ENV   = process.env.DENOM ?? ''; 

const ACCOUNT       = arg('account', process.env.ACCOUNT ?? '');
const ACCOUNT_FILE  = arg('account-file', process.env.ACCOUNT_FILE ?? '');

const MAX_ATTEMPTS  = Math.max(1, Number(process.env.MAX_ATTEMPTS ?? '3'));
const RETRY_DELAY_MS= Math.max(500, Number(process.env.RETRY_DELAY_MS ?? '8000')); // base backoff
const RETRY_CAP_MS  = Math.max(RETRY_DELAY_MS, Number(process.env.RETRY_CAP_MS ?? '60000'));

const PROXY_URL     = (process.env.PROXY_URL ?? '').trim(); 

const COOLDOWN_HOURS = Math.max(0, Number(process.env.COOLDOWN_HOURS ?? '24'));
const STATE_FILE     = process.env.STATE_FILE ?? 'faucetOne.state.json';

const sleep = ms => new Promise(r => setTimeout(r, ms));
const nowMs = () => Date.now();
const rand = (min, max) => Math.floor(Math.random() * (max - min + 1)) + min;

const sha256Bytes = u8 => new Uint8Array(createHash('sha256').update(Buffer.from(u8)).digest());
const ripemd160Bytes = u8 => new Uint8Array(createHash('ripemd160').update(Buffer.from(u8)).digest());
const isHex64 = s => /^0x?[0-9a-fA-F]{64}$/.test((s||'').trim());
const isBechWithPrefix = (a,p) => { try { return bech32.decode(a).prefix === p; } catch { return false; } };
const isValidBech = (a,p) => { try { const d=bech32.decode(a); return d.prefix===p && bech32.fromWords(d.words).length===20; } catch { return false; } };
const normalizeMnemonic = s => s.normalize('NFKD').replace(/[^\w\s]/g,' ').replace(/\s+/g,' ').trim().toLowerCase();

function safeRedactProxy(u) { try { return u.replace(/:\/\/([^:@]*):?([^@]*)@/,'://***:***@'); } catch { return '(invalid-proxy)'; } }

function makeAgent(targetUrl, proxyUrl) {
  if (!proxyUrl) return {};
  const isHttpsTarget = /^https:/i.test(targetUrl);
  const Agent = isHttpsTarget ? HttpsProxyAgent : HttpProxyAgent;
  const agent = new Agent(proxyUrl, { keepAlive: false });
  return isHttpsTarget ? { httpsAgent: agent } : { httpAgent: agent };
}

function axiosBase(target) {
  const agents = makeAgent(target, PROXY_URL);
  return axios.create({
    baseURL: target,
    timeout: 15000,
    proxy: false,
    ...agents,
    headers: {
      'Accept': '*/*',
      'Accept-Encoding': 'gzip, deflate, br',
      'User-Agent': 'FaucetOne/1.1',
      'Origin': BASE_URL,
      'Referer': BASE_URL + '/faucet'
    },
    validateStatus: s => s>=200 && s<600
  });
}

function deriveBech32FromPriv(privU8, hrp) {
  const pub = secp.getPublicKey(privU8, true);
  const h1 = sha256Bytes(pub);
  const h2 = ripemd160Bytes(h1);
  return bech32.encode(hrp, bech32.toWords(h2));
}

async function mnemonicToPriv(mn, path=HD_PATH) {
  if (!bip39.validateMnemonic(mn)) return null;
  const seed = await bip39.mnemonicToSeed(mn);
  const hd = HDKey.fromMasterSeed(seed);
  return hd.derive(path)?.privateKey ?? null;
}

function hexToU8(hex) {
  const h = hex.startsWith('0x') ? hex.slice(2) : hex;
  if (h.length !== 64) return null;
  return new Uint8Array(Buffer.from(h, 'hex'));
}

async function parseOneAccount(inputRaw) {
  const raw = (inputRaw||'').trim();
  if (!raw) throw new Error('ACCOUNT kosong. Isi --account atau ACCOUNT di .env');
  if (isBechWithPrefix(raw, HRP)) {
    if (!isValidBech(raw, HRP)) throw new Error('Bech32 tidak valid');
    return raw;
  }
  if (isHex64(raw)) {
    const u = hexToU8(raw);
    if (!u) throw new Error('Privkey hex tidak valid');
    return deriveBech32FromPriv(u, HRP);
  }
  const mn = normalizeMnemonic(raw);
  const wc = mn.split(' ').filter(Boolean).length;
  if (![12,15,18,21,24].includes(wc)) throw new Error('Format input tidak dikenali (bukan bech32/hex/mnemonic)');
  const pk = await mnemonicToPriv(mn);
  if (!pk) throw new Error('Mnemonic tidak valid');
  return deriveBech32FromPriv(pk, HRP);
}

function classify(status) {
  if (status === 429) return 'RateLimited';
  if (status === 405) return 'MethodNotAllowed';
  if (status === 404) return 'NotFound';
  if (status === 400) return 'BadRequest';
  if (status === 401) return 'Unauthorized';
  if (status === 403) return 'Forbidden';
  if (status >= 500) return 'ServerError';
  if (status >= 200 && status < 300) return 'Success';
  return 'Unexpected';
}

function getMsg(d) {
  try {
    if (d==null) return '';
    if (typeof d==='string') return d.trim();
    if (typeof d==='object') {
      const k = ['message','msg','error','detail','reason'];
      for (const x of k) if (d[x]) return String(d[x]);
      return JSON.stringify(d);
    }
    return String(d);
  } catch { return ''; }
}

function loadState() {
  try {
    if (!fs.existsSync(STATE_FILE)) return {};
    const raw = fs.readFileSync(STATE_FILE,'utf8');
    return JSON.parse(raw || '{}');
  } catch { return {}; }
}
function saveState(obj) {
  try {
    fs.writeFileSync(STATE_FILE, JSON.stringify(obj, null, 2));
  } catch {}
}
function isInCooldown(state, addr, hours) {
  if (!hours) return false;
  const rec = state[addr];
  if (!rec?.lastClaimMs) return false;
  const elapsed = nowMs() - Number(rec.lastClaimMs);
  return elapsed < hours * 3600 * 1000;
}
function markClaimed(state, addr, extra={}) {
  state[addr] = { lastClaimMs: nowMs(), ...extra };
  saveState(state);
}

async function fetchDenomIfNeeded(http) {
  if (DENOM_ENV) return DENOM_ENV;
  try {
    const r = await http.get(INFO_PATH);
    if (r.status === 200) {
      const info = r.data || {};
      return info.denom || info.token || info.unit || 'ugoai';
    }
  } catch {}
  return 'ugoai';
}

async function claimOnce(address, denom, http) {
  let attempt = 0;
  while (attempt < MAX_ATTEMPTS) {
    attempt++;
    const headers = { 'Content-Type': 'application/json' };
    if (CLAIM_TOKEN) headers['cf-turnstile-response'] = CLAIM_TOKEN;

    try {
      const r = await http.post(
        CLAIM_PATH,
        { address, denom, ...(CLAIM_TOKEN?{token:CLAIM_TOKEN}:{}) },
        { headers }
      );
      const kind = classify(r.status);
      const msg  = getMsg(r.data);

      if (kind === 'Success') {
        console.log(`✅ Sukses: ${address} — ${msg || 'OK'}`);
        return { ok: true, status: r.status, msg, data: r.data };
      }

      let waitMs = RETRY_DELAY_MS;
      if (kind === 'RateLimited') {
        const ra = r.headers?.['retry-after'];
        const raMs = ra ? Math.max(0, Math.floor(Number(ra)*1000)) : 0;
        waitMs = Math.max(waitMs, raMs);
      }
      if (kind === 'ServerError' || r.status === 502 || r.status === 504) {
        waitMs = Math.min(RETRY_CAP_MS, Math.round(RETRY_DELAY_MS * Math.pow(2, attempt - 1)));
      }
      waitMs += rand(0, 400); // jitter

      console.log(`⚠️ ${kind} ${r.status} (attempt ${attempt}/${MAX_ATTEMPTS}) — ${msg || ''} — retry ${waitMs}ms`);
      if (attempt >= MAX_ATTEMPTS) break;
      await sleep(waitMs);

    } catch (e) {
      const waitMs = Math.min(RETRY_CAP_MS, Math.round(RETRY_DELAY_MS * Math.pow(2, attempt - 1))) + rand(0, 400);
      console.log(`⚠️ Network error: ${e.message} (attempt ${attempt}/${MAX_ATTEMPTS}) — retry ${waitMs}ms`);
      if (attempt >= MAX_ATTEMPTS) break;
      await sleep(waitMs);
    }
  }
  console.log('❌ Gagal: mencapai batas percobaan.');
  return { ok: false };
}

async function main() {
  const http = axiosBase(BASE_URL);

  let input = ACCOUNT;
  if (!input && ACCOUNT_FILE) {
    if (!fs.existsSync(ACCOUNT_FILE)) throw new Error(`account-file tidak ditemukan: ${ACCOUNT_FILE}`);
    input = fs.readFileSync(ACCOUNT_FILE, 'utf8').split(/\r?\n/).find(Boolean)?.trim() ?? '';
  }
  const address = await parseOneAccount(input);
  if (!isValidBech(address, HRP)) throw new Error('Guard: alamat bech32 tidak valid / HRP mismatch');

  const denom = await fetchDenomIfNeeded(http);

  console.log(`→ Address: ${address}`);
  console.log(`→ HRP: ${HRP} | Denom: ${denom}`);
  if (PROXY_URL) console.log(`→ Proxy: ${safeRedactProxy(PROXY_URL)}`);

  const state = loadState();
  if (isInCooldown(state, address, COOLDOWN_HOURS)) {
    const last = new Date(Number(state[address].lastClaimMs)).toISOString();
    console.log(`⏸  Dalam cooldown (${COOLDOWN_HOURS} jam). Terakhir klaim: ${last}`);
    return;
  }

  const res = await claimOnce(address, denom, http);
  if (res.ok) {
    markClaimed(state, address, { lastMsg: res.msg ?? 'OK' });
  }
}

main().catch(e => { console.error('FATAL:', e?.message || e); process.exit(1); });
