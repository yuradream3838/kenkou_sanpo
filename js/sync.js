// ☁️ ConoHa 同期：記録と写真をサーバ（server/sync.php）に預け、ほかの端末（PC など）で受け取る。
// - 1 件ずつ、変わったものだけ送る。同じ記録が両方で変わっていたら、更新時刻（updatedAt）が新しいほうを残す。
// - 写真は 1 枚ずつ（長い辺 1600px と一覧用 360px。位置情報などは保存時に消してある）。原寸は送らない。
// - サーバは記録を読める形で持つ（AI 用の窓口 ai.php から読むため）。守りは合言葉（書き込み用）と AI 用トークン（読むだけ）。
import * as db from './db.js';
import { getCategory, getFeeling, GROUPS } from './categories.js';

const SETTINGS_KEY = 'sync-settings';
const SALT = 'kenkou_sanpo-sync-v1';
const PBKDF2_ITER = 250000;
const CHECK_MS = 3 * 60 * 1000; // 開いている間、ほかの端末の変更を見に行く間隔
const PUSH_DELAY_MS = 10 * 1000; // 変更してから送るまで待つ時間
const CHUNK = 100;

export const DEFAULT_URL = 'https://nuts024.com/sanpo/sync.php';

// ---------- 設定 ----------
// URL がフォルダで終わっていたら sync.php を足す（"https://…/sanpo/" や "https://…/sanpo" でも動くように）
export function normalizeUrl(u) {
  const text = String(u || '').trim();
  if (!text) return text;
  try {
    const x = new URL(text);
    if (!/\.php$/i.test(x.pathname)) x.pathname = x.pathname.replace(/\/?$/, '/') + 'sync.php';
    x.search = '';
    x.hash = '';
    return x.href;
  } catch {
    return text;
  }
}

export function loadSettings() {
  try {
    const s = JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}') || {};
    if (s.url) s.url = normalizeUrl(s.url);
    return s;
  } catch {
    return {};
  }
}
export function saveSettings(s) {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(s));
  } catch {
    /* 保存できない環境では同期は使えない */
  }
}
export function isConfigured(s = loadSettings()) {
  return !!(s.url && s.auth);
}
export function defaultDeviceName() {
  return /iPhone|iPad|Android/.test(navigator.userAgent) ? 'スマホ' : 'PC';
}

const toHex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
export async function sha256Hex(text) {
  return toHex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
}

// 合言葉から、サーバに送る値（auth）と、サーバに貼る値（authHash）を作る。合言葉そのものは保存しない。
export async function deriveAuth(passphrase) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(passphrase), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt: new TextEncoder().encode(SALT), iterations: PBKDF2_ITER },
    key,
    256
  );
  const auth = toHex(bits);
  return { auth, authHash: await sha256Hex(auth) };
}

// AI 用（読み取り専用）トークン
export async function newReadToken() {
  const token = toHex(crypto.getRandomValues(new Uint8Array(32)));
  return { readToken: token, readHash: await sha256Hex(token) };
}
export function aiUrl(s = loadSettings()) {
  if (!s.url || !s.readToken) return '';
  return s.url.replace(/sync\.php(\?.*)?$/, 'ai.php') + '?t=' + s.readToken;
}

// ---------- 状態 ----------
let status = { running: false, lastSyncAt: null, error: null, pending: 0 };
const statusListeners = new Set();
export function onStatus(fn) {
  statusListeners.add(fn);
  return () => statusListeners.delete(fn);
}
function setStatus(patch) {
  status = { ...status, ...patch };
  const s = loadSettings();
  saveSettings({ ...s, lastSyncAt: status.lastSyncAt, lastError: status.error });
  statusListeners.forEach((fn) => fn(status));
}
export function getStatus() {
  const s = loadSettings();
  return { ...status, lastSyncAt: status.lastSyncAt || s.lastSyncAt || null, error: status.error ?? s.lastError ?? null };
}

// ---------- 送っていない変更（IndexedDB の meta に保存） ----------
let pendingChain = Promise.resolve();
function withPending(fn) {
  // 読んで書く処理が重ならないよう、順番に実行する
  pendingChain = pendingChain.then(async () => {
    const p = (await db.metaGet('pending')) || {};
    const r = await fn(p);
    await db.metaSet('pending', p);
    status.pending = Object.keys(p).length;
    return r;
  });
  return pendingChain;
}
export async function pendingCount() {
  return Object.keys((await db.metaGet('pending')) || {}).length;
}

// 全部を「送っていない変更」にする（初めて同期を設定したとき）
export async function markAllPending() {
  const [items, trips] = await Promise.all([db.getAll(), db.getTrips()]);
  const now = new Date().toISOString();
  await withPending((p) => {
    for (const it of items) p['d:' + it.id] = it.updatedAt || now;
    for (const t of trips) p['t:' + t.id] = t.updatedAt || now;
  });
}

// ---------- サーバとのやりとり ----------
// ConoHa の WAF は、送る中身に攻撃に似たバイトの並びがあると通信を止める（文章だけでなく、写真や圧縮したデータでも偶然起きる。
// 本物のサーバで写真 30 枚中 8 枚が止められた）。そのため中身を「B64:」＋ base64url（英数字と - _ だけ）にして送る。
// 記録の JSON は gzip で圧縮してから変換する（使えないブラウザでは圧縮しない）。サーバ（sync.php）が元に戻す。
async function toBase64Url(blob) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
async function packBlob(blob) {
  return { body: 'B64:' + (await toBase64Url(blob)), type: 'text/plain' };
}
async function gzipJson(obj) {
  let blob = new Blob([JSON.stringify(obj)]);
  if (typeof CompressionStream !== 'undefined') blob = await new Response(blob.stream().pipeThrough(new CompressionStream('gzip'))).blob();
  return packBlob(blob);
}

async function api(a, { params = {}, method = 'GET', json, body, blob = false } = {}) {
  const s = loadSettings();
  const url = new URL(s.url);
  url.searchParams.set('a', a);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  const headers = { 'X-Sync-Auth': s.auth, 'X-Device': encodeURIComponent(s.device || defaultDeviceName()) };
  if (json || body instanceof Blob) {
    const packed = json ? await gzipJson(json) : await packBlob(body);
    body = packed.body;
    headers['Content-Type'] = packed.type;
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 60000);
  let res;
  try {
    res = await fetch(url, { method, headers, body, signal: ctrl.signal, cache: 'no-store' });
  } catch (e) {
    const where = { pmissing: '写真の確認', pput: '写真を送る', put: '記録を送る', changes: '記録を受け取る', photo: '写真を受け取る', meta: '接続の確認' }[a] || a;
    if (e.name === 'AbortError') throw new Error(`サーバの応答がありません（時間切れ・${where}）`);
    throw new Error(`${await diagnose(s.url)}【止まったところ：${where}】`);
  } finally {
    clearTimeout(timer);
  }
  if (!res.ok) {
    let code = '';
    let detail = '';
    try {
      const j = await res.json();
      code = j.error || '';
      detail = j.message || '';
    } catch {
      /* noop */
    }
    const msg = {
      auth: '合言葉が違います（config.php の SANPO_AUTH_HASH に「サーバに貼る値」が貼ってあるか確認）',
      origin: 'このサイトからの接続がサーバで許可されていません（config.php の SANPO_ALLOWED_ORIGINS を確認）',
      config: 'サーバに config.php がありません（config.php.example を config.php という名前でコピーして、sync.php と同じフォルダに置く）',
      config_syntax: 'サーバの config.php に書き間違いがあります（貼った値を \' \' で囲んでいるか、行の最後の ; があるか確認）',
      php: `サーバの PHP でエラーが出ています：${detail}`,
      too_large: '大きすぎて送れませんでした',
      gzip: 'サーバで圧縮したデータを読めませんでした（サーバの PHP に zlib が必要）',
      base64: 'サーバが送ったデータを読めませんでした（サーバの sync.php を最新の版に置き直してください）',
      format: 'サーバが送ったデータを読めませんでした（サーバの sync.php を最新の版に置き直してください）',
      write: 'サーバに保存できませんでした（ConoHa のフォルダの書き込み権限・空き容量を確認）',
      mkdir: 'サーバに保存用のフォルダを作れませんでした（ConoHa のフォルダの書き込み権限を確認）',
    }[code];
    const err = new Error(msg || `サーバのエラー（${res.status}${code ? ' ' + code : ''}）`);
    err.status = res.status;
    err.code = code;
    throw err;
  }
  return blob ? res.blob() : res.json();
}

export async function testConnection() {
  return api('meta');
}

// つながらないときの調べ（結果を文字でまとめる。合言葉の値は出さない）
export async function diagnoseDetail() {
  const s = loadSettings();
  const lines = [];
  const add = (k, v) => lines.push(`${k}: ${v}`);
  add('アプリ', location.href.split('#')[0]);
  add('ブラウザ', navigator.userAgent);
  add('オンライン', navigator.onLine ? 'はい' : 'いいえ');
  add('保存されたURL', JSON.stringify(s.url || ''));
  if (!s.url) return lines.join('\n');
  const url = new URL(s.url);
  url.searchParams.set('a', 'meta');
  const step = async (label, fn) => {
    try {
      const r = await fn();
      let body = '';
      try {
        body = r.type === 'opaque' ? '(中身は読めない形)' : (await r.text()).slice(0, 120);
      } catch (e) {
        body = '(読めない: ' + e.message + ')';
      }
      add(label, `${r.type} ${r.status} ${body}`);
    } catch (e) {
      add(label, `失敗 ${e.name}: ${e.message}`);
    }
  };
  await step('1 届くか(no-cors)', () => fetch(url, { mode: 'no-cors', cache: 'no-store' }));
  await step('2 読めるか(ヘッダなし)', () => fetch(url, { cache: 'no-store' }));
  await step('3 本番と同じ(ヘッダつき)', () =>
    fetch(url, { cache: 'no-store', headers: { 'X-Sync-Auth': s.auth || '0'.repeat(64), 'X-Device': encodeURIComponent(s.device || '') } })
  );
  const post = new URL(s.url);
  post.searchParams.set('a', 'pmissing');
  const packed = await gzipJson({ ids: [] });
  await step('4 送れるか(POST・圧縮)', () =>
    fetch(post, {
      method: 'POST',
      cache: 'no-store',
      headers: { 'X-Sync-Auth': s.auth || '0'.repeat(64), 'X-Device': encodeURIComponent(s.device || ''), 'Content-Type': packed.type },
      body: packed.body,
    })
  );
  // この端末とサーバの記録の数を比べる
  try {
    const [items, trips] = await Promise.all([db.getAll(), db.getTrips()]);
    const noPhoto = items.filter((it) => (it.photos || []).some((p) => !p.photo)).length;
    add('この端末', `発見 ${items.length} 件（写真が届いていない ${noPhoto} 件）・おでかけ ${trips.length} 件`);
    add('送っていない変更', `${await pendingCount()} 件`);
    add('最後に受け取った番号', String((await db.metaGet('lastRev')) || 0));
    const st = getStatus();
    add('最後の同期', st.lastSyncAt || 'まだ');
    add('最後のエラー', st.error || 'なし');
  } catch (e) {
    add('この端末', '数えられませんでした: ' + e.message);
  }
  try {
    const res = await api('changes', { params: { since: 0 } });
    const live = res.items.filter((r) => !r.deleted);
    add('サーバ', `発見 ${live.filter((r) => r.kind === 'd').length} 件・おでかけ ${live.filter((r) => r.kind === 't').length} 件（消した印 ${res.items.length - live.length} 件）・番号 ${res.rev}`);
    const devices = {};
    for (const r of res.items) devices[r.device || '?'] = (devices[r.device || '?'] || 0) + 1;
    add('サーバの記録を送った端末', Object.entries(devices).map(([k, v]) => `${k} ${v}件`).join('・') || 'なし');
  } catch (e) {
    add('サーバ', '数えられませんでした: ' + e.message);
  }
  return lines.join('\n');
}

// つながらなかった理由をできるだけ見分ける
async function diagnose(url) {
  let u;
  try {
    u = new URL(url);
  } catch {
    return 'サーバの URL の書き方が正しくありません';
  }
  if (location.protocol === 'https:' && u.protocol !== 'https:') {
    return 'サーバの URL を https:// で始めてください（http:// だとブラウザが接続を止めます）';
  }
  if (!navigator.onLine) return '電波がありません（オフライン）';
  // 中身は読めなくても、サーバまで届くかだけを確かめる
  try {
    await fetch(u.href, { mode: 'no-cors', cache: 'no-store' });
    return 'サーバには届いていますが、返事を読めませんでした。sync.php が古い（置き直す）、URL のフォルダ名の違い、ConoHa の WAF に止められた、などが考えられます。「🔍 つながらない原因を調べる」の結果を確かめてください';
  } catch {
    return 'サーバにつながりません。URL のドメイン・フォルダ名と電波を確認してください';
  }
}

// ---------- 記録の形をそろえる ----------
const isIso = (v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?Z$/.test(v);
const DISCOVERY_FIELDS = ['id', 'title', 'category', 'foundAt', 'location', 'noticed', 'hypothesis', 'findings', 'sources',
  'confidence', 'feelings', 'tripId', 'createdAt', 'updatedAt', 'hideFromAi'];

function photosOf(it) {
  if (Array.isArray(it.photos) && it.photos.length) return it.photos;
  return it.photo ? [{ id: 'p0', photo: it.photo, thumb: it.thumb || it.photo }] : [];
}
const newPhotoId = () => (crypto.randomUUID ? crypto.randomUUID() : 'ph-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 10));

// 写真の ID がほかの記録とぶつからないようにする（以前の形式の 'p0' などを付け直す）
async function normalizePhotos(it) {
  const ps = photosOf(it);
  let changedIds = !Array.isArray(it.photos) && ps.length > 0;
  const fixed = ps.map((ph) => {
    if (ph.id && /^[0-9A-Za-z_-]{8,64}$/.test(ph.id)) return ph;
    changedIds = true;
    return { ...ph, id: newPhotoId() };
  });
  if (!changedIds) return it;
  const next = { ...it, photos: fixed, photo: fixed[0]?.photo || null, thumb: fixed[0]?.thumb || null };
  await db.put(next, { fromSync: true });
  return next;
}

function confidenceLabel(v) {
  return { guess: '推測', likely: 'ほぼ確実', sourced: '出典あり' }[v] || '';
}

function discoveryToServer(it) {
  const data = {};
  for (const k of DISCOVERY_FIELDS) if (it[k] !== undefined) data[k] = it[k];
  data.photos = photosOf(it).map((p) => p.id);
  const c = getCategory(it.category);
  data.labels = {
    category: c.name,
    group: GROUPS.find((g) => g.id === c.group)?.name || '',
    feelings: (it.feelings || []).map(getFeeling).filter(Boolean).map((f) => f.name),
    confidence: confidenceLabel(it.confidence),
  };
  return data;
}

function tripToServer(t) {
  const data = { ...t };
  data.labels = { goal: t.goal ? getCategory(t.goal).name : '' };
  return data;
}

// サーバは JPEG だけを受け取るので、それ以外（読み込んだ PNG など）は JPEG にしてから送る
async function toJpeg(blob) {
  const head = new Uint8Array(await blob.slice(0, 2).arrayBuffer());
  if (head[0] === 0xff && head[1] === 0xd8) return blob;
  const bmp = await createImageBitmap(blob);
  const canvas = document.createElement('canvas');
  canvas.width = bmp.width;
  canvas.height = bmp.height;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff'; // 透明な部分は白にする
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(bmp, 0, 0);
  return new Promise((resolve, reject) =>
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('写真を変換できませんでした'))), 'image/jpeg', 0.85)
  );
}

// ---------- 送る ----------
async function push() {
  const snapshot = { ...((await db.metaGet('pending')) || {}) };
  const keys = Object.keys(snapshot);
  if (!keys.length) return 0;

  const records = [];
  const photoBlobs = new Map(); // 写真ID → {photo, thumb}
  const trips = await db.getTrips();
  for (const key of keys) {
    const i = key.indexOf(':');
    const kind = key.slice(0, i);
    const id = key.slice(i + 1);
    const at = isIso(snapshot[key]) ? snapshot[key] : new Date().toISOString();
    if (kind === 'd') {
      let it = await db.get(id);
      if (!it) {
        records.push({ kind, id, updatedAt: at, deleted: true });
        continue;
      }
      it = await normalizePhotos(it);
      for (const p of photosOf(it)) photoBlobs.set(p.id, p);
      records.push({ kind, id, updatedAt: isIso(it.updatedAt) ? it.updatedAt : at, data: discoveryToServer(it) });
    } else if (kind === 't') {
      const t = trips.find((x) => x.id === id);
      if (!t) records.push({ kind, id, updatedAt: at, deleted: true });
      else records.push({ kind, id, updatedAt: isIso(t.updatedAt) ? t.updatedAt : at, data: tripToServer(t) });
    }
  }

  // 写真を先に送る（記録だけ届いて写真が無い、という状態を作らない）
  if (photoBlobs.size) {
    const { missing } = await api('pmissing', { method: 'POST', json: { ids: [...photoBlobs.keys()] } });
    for (const id of missing) {
      const p = photoBlobs.get(id);
      if (!p?.photo) continue;
      await api('pput', { method: 'POST', params: { id, size: 'photo' }, body: await toJpeg(p.photo) });
      await api('pput', { method: 'POST', params: { id, size: 'thumb' }, body: await toJpeg(p.thumb || p.photo) });
    }
  }

  const done = new Set();
  const rejected = [];
  for (let i = 0; i < records.length; i += CHUNK) {
    const res = await api('put', { method: 'POST', json: { items: records.slice(i, i + CHUNK) } });
    res.accepted.forEach((k) => done.add(k));
    rejected.push(...res.rejected);
  }
  // サーバのほうが新しかったものは、サーバの内容をこの端末に入れる
  for (const rec of rejected) {
    await applyRemote(rec);
    done.add(rec.kind + ':' + rec.id);
  }
  // 送っている間にまた変わったものは残す
  await withPending((p) => {
    for (const k of done) if (p[k] === snapshot[k]) delete p[k];
  });
  return done.size;
}

// ---------- 受け取る ----------
// 写真がまだサーバに無い（送った端末で写真だけ届いていない）ときは null を返す。
// 受け取りを止めず、その写真だけ「まだ届いていない」にして、次の同期で取り直す。
async function fetchPhoto(id, size) {
  try {
    return await api('photo', { params: { id, size }, blob: true });
  } catch (e) {
    if (e.status === 404) return null;
    throw e;
  }
}

// 「まだ届いていない」写真を取り直す
async function refetchMissingPhotos() {
  let fixed = 0;
  for (const it of await db.getAll()) {
    const ps = Array.isArray(it.photos) ? it.photos : [];
    if (!ps.some((p) => !p.photo)) continue;
    let changed = false;
    const next = [];
    for (const p of ps) {
      if (p.photo) {
        next.push(p);
        continue;
      }
      const photo = await fetchPhoto(p.id, 'photo');
      const thumb = photo ? (await fetchPhoto(p.id, 'thumb')) || photo : null;
      if (photo) {
        changed = true;
        fixed++;
      }
      next.push({ ...p, photo, thumb });
    }
    if (changed) {
      const first = next.find((p) => p.photo);
      await db.put({ ...it, photos: next, photo: first?.photo || null, thumb: first?.thumb || null }, { fromSync: true });
    }
  }
  return fixed;
}

async function applyRemote(rec) {
  if (rec.kind === 'd') {
    if (rec.deleted) return db.remove(rec.id, { fromSync: true });
    const d = rec.data || {};
    const local = await db.get(rec.id);
    const have = new Map(local ? photosOf(local).map((p) => [p.id, p]) : []);
    const photos = [];
    for (const pid of d.photos || []) {
      if (have.get(pid)?.photo) photos.push(have.get(pid));
      else {
        const photo = await fetchPhoto(pid, 'photo');
        const thumb = photo ? (await fetchPhoto(pid, 'thumb')) || photo : null;
        photos.push({ id: pid, photo, thumb });
      }
    }
    const item = {};
    for (const k of DISCOVERY_FIELDS) if (d[k] !== undefined) item[k] = d[k];
    item.id = rec.id;
    item.updatedAt = rec.updatedAt;
    item.photos = photos;
    const cover = photos.find((p) => p.photo);
    item.photo = cover?.photo || null;
    item.thumb = cover?.thumb || null;
    return db.put(item, { fromSync: true });
  }
  if (rec.kind === 't') {
    if (rec.deleted) return db.removeTrip(rec.id, { fromSync: true });
    const t = { ...(rec.data || {}) };
    delete t.labels;
    t.id = rec.id;
    t.updatedAt = rec.updatedAt;
    return db.putTrip(t, { fromSync: true });
  }
}

async function pull() {
  const since = (await db.metaGet('lastRev')) || 0;
  const res = await api('changes', { params: { since } });
  // サーバがバックアップなどで巻き戻ったかを見る：
  //  - サーバの番号がこの端末の覚えている番号より小さい
  //  - 覚えている番号の変更に付いていた印（token）が、今のサーバでは違う（巻き戻ったあと番号が増えて追い越していても分かる）
  // このままだと、消えた記録を送り直さず、これからの変更も受け取れないので、全部を突き合わせる。
  const sinceToken = await db.metaGet('lastRevToken');
  const tokenChanged = since > 0 && typeof sinceToken === 'string' && sinceToken !== '' && typeof res.sinceToken === 'string' && res.sinceToken !== sinceToken;
  if (res.rev < since || tokenChanged) {
    serverRewound = true;
    return 0;
  }
  const pending = (await db.metaGet('pending')) || {};
  let applied = 0;
  for (const rec of res.items) {
    const key = rec.kind + ':' + rec.id;
    // この端末で後から変えたもの（まだ送っていない）は、こちらを残す（次に送る）
    if (pending[key] && String(pending[key]) > String(rec.updatedAt)) continue;
    await applyRemote(rec);
    applied++;
    if (pending[key]) await withPending((p) => { if (p[key] === pending[key]) delete p[key]; });
  }
  await db.metaSet('lastRev', res.rev);
  if (typeof res.revToken === 'string') await db.metaSet('lastRevToken', res.revToken);
  const fixed = await refetchMissingPhotos();
  return applied + fixed;
}

// ---------- 突き合わせ ----------
// サーバの全記録とこの端末の全記録を比べて、食い違いを直す（1日1回・「今すぐ同期」では毎回・サーバが巻き戻ったとき）。
//  - この端末にしかない記録／この端末のほうが新しい記録 → 送る予定に入れる
//  - サーバにしかない記録／サーバのほうが新しい記録 → この端末に入れる
// サーバがバックアップから戻されたり、送ったはずの記録が消えていたりしても、ここで元どおりになる。
let serverRewound = false;
const RECONCILE_MS = 24 * 60 * 60 * 1000;
async function reconcile(force = false) {
  const last = (await db.metaGet('reconcileAt')) || 0;
  if (!force && Date.now() - last < RECONCILE_MS) return { toSend: 0, got: 0 };
  const res = await api('changes', { params: { since: 0 } });
  const server = new Map(res.items.map((r) => [r.kind + ':' + r.id, r]));
  const [items, trips] = await Promise.all([db.getAll(), db.getTrips()]);
  const local = new Map([...items.map((x) => ['d:' + x.id, x]), ...trips.map((x) => ['t:' + x.id, x])]);
  const pending = (await db.metaGet('pending')) || {};
  const now = new Date().toISOString();
  let got = 0;
  // サーバ → この端末
  for (const [key, rec] of server) {
    if (pending[key]) continue; // この端末で変えて、まだ送っていないものは送るほうを優先
    const mine = local.get(key);
    if (!mine) {
      if (rec.deleted) continue;
    } else if (!(String(rec.updatedAt) > String(mine.updatedAt || ''))) continue;
    await applyRemote(rec);
    got++;
  }
  // この端末 → サーバ
  let toSend = 0;
  await withPending((p) => {
    for (const [key, mine] of local) {
      const rec = server.get(key);
      const mineAt = isIso(mine.updatedAt) ? mine.updatedAt : now;
      if (!rec || String(mineAt) > String(rec.updatedAt)) {
        if (!p[key]) {
          p[key] = mineAt;
          toSend++;
        }
      }
    }
  });
  await db.metaSet('lastRev', res.rev);
  if (typeof res.revToken === 'string') await db.metaSet('lastRevToken', res.revToken);
  await db.metaSet('reconcileAt', Date.now());
  return { toSend, got };
}

// この端末にある写真が全部サーバにあるか、1日に1回たしかめて、無いものを送り直す
// （記録だけ届いて写真が届いていない状態を直す）
const AUDIT_MS = 24 * 60 * 60 * 1000;
async function auditPhotos(force = false) {
  const last = (await db.metaGet('photoAuditAt')) || 0;
  if (!force && Date.now() - last < AUDIT_MS) return 0;
  const map = new Map();
  for (const it of await db.getAll()) for (const p of photosOf(it)) if (p.photo && /^[0-9A-Za-z_-]{1,64}$/.test(p.id)) map.set(p.id, p);
  let sent = 0;
  const ids = [...map.keys()];
  for (let i = 0; i < ids.length; i += 1000) {
    const { missing } = await api('pmissing', { method: 'POST', json: { ids: ids.slice(i, i + 1000) } });
    for (const id of missing) {
      const p = map.get(id);
      await api('pput', { method: 'POST', params: { id, size: 'photo' }, body: await toJpeg(p.photo) });
      await api('pput', { method: 'POST', params: { id, size: 'thumb' }, body: await toJpeg(p.thumb || p.photo) });
      sent++;
    }
  }
  await db.metaSet('photoAuditAt', Date.now());
  return sent;
}

// ---------- まとめて同期 ----------
let running = null;
let againOpts = null; // 同期中にまた頼まれたら、終わってからもう一度（頼まれた内容をまとめて）
let againWaiters = [];
export async function syncNow(opts = {}) {
  if (!isConfigured()) return null;
  if (running) {
    againOpts = { ...(againOpts || {}), ...opts, auditPhotos: !!(againOpts?.auditPhotos || opts.auditPhotos) };
    return new Promise((resolve, reject) => againWaiters.push({ resolve, reject }));
  }
  running = (async () => {
    setStatus({ running: true });
    try {
      let sent = await push();
      let got = await pull();
      // 突き合わせ（1日1回。「今すぐ同期」とサーバが巻き戻ったときは必ず）
      const rewound = serverRewound;
      serverRewound = false;
      const r = await reconcile(rewound || !!opts.auditPhotos);
      got += r.got;
      if (r.toSend) sent += await push();
      const resent = await auditPhotos(rewound || !!opts.auditPhotos);
      setStatus({ running: false, error: null, lastSyncAt: new Date().toISOString(), pending: await pendingCount() });
      if (got) window.dispatchEvent(new CustomEvent('sync:applied', { detail: { count: got } }));
      return { sent, got, resent };
    } catch (e) {
      setStatus({ running: false, error: e.message, pending: await pendingCount() });
      throw e;
    } finally {
      running = null;
      if (againOpts) {
        const o = againOpts;
        const waiters = againWaiters;
        againOpts = null;
        againWaiters = [];
        setTimeout(() => {
          syncNow(o).then(
            (r) => waiters.forEach((w) => w.resolve(r)),
            (e) => waiters.forEach((w) => w.reject(e))
          );
        }, 300);
      }
    }
  })();
  return running;
}

// ---------- 自動 ----------
let pushTimer = null;
let started = false;
export function initSync() {
  db.setChangeListener((kind, id, at) => {
    if (!isConfigured()) return;
    withPending((p) => {
      p[kind + ':' + id] = at;
    }).then(() => {
      setStatus({});
      const s = loadSettings();
      if (!s.on) return;
      clearTimeout(pushTimer);
      pushTimer = setTimeout(() => syncNow().catch(() => {}), PUSH_DELAY_MS);
    });
  });
  if (started) return;
  started = true;
  const auto = () => {
    const s = loadSettings();
    if (isConfigured(s) && s.on && document.visibilityState === 'visible') syncNow().catch(() => {});
  };
  setTimeout(auto, 1500);
  document.addEventListener('visibilitychange', () => {
    const s = loadSettings();
    if (!isConfigured(s) || !s.on) return;
    if (document.visibilityState === 'visible') syncNow().catch(() => {});
    else if (status.pending) syncNow().catch(() => {}); // 閉じるとき、送っていない変更があれば送る
  });
  setInterval(auto, CHECK_MS);
}
