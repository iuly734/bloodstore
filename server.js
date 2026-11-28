'use strict';
// BLOOD STORE — serveur de commandes (Node.js 18+, aucune dépendance npm)
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');

try { // lecture simple du fichier .env
  for (const l of fs.readFileSync(path.join(__dirname, '.env'), 'utf8').split(/\r?\n/)) {
    const m = l.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^(["'])(.*)\1$/, '$2');
  }
} catch {}
const E = process.env, PORT = +E.PORT || 3000;
const TW = E.TWILIO_API_BASE || 'https://api.twilio.com', TV = E.TWILIO_VERIFY_BASE || 'https://verify.twilio.com';
const DATA = E.DATA_DIR || path.join(__dirname, 'data');
fs.mkdirSync(DATA, { recursive: true });
const OF = path.join(DATA, 'orders.json');
let orders = [];
try { orders = JSON.parse(fs.readFileSync(OF, 'utf8')); } catch {}
const save = () => { fs.writeFileSync(OF + '.tmp', JSON.stringify(orders, null, 1)); fs.renameSync(OF + '.tmp', OF); };
const catalog = () => JSON.parse(fs.readFileSync(path.join(__dirname, 'products.json'), 'utf8'));

const PASS = E.ADMIN_PASSWORD || '';
if (!PASS) console.warn('ATTENTION : ADMIN_PASSWORD manquant, l\'espace admin est désactivé.');
const SECRET = E.SESSION_SECRET || crypto.randomBytes(32).toString('hex');
const sign = v => crypto.createHmac('sha256', SECRET).update(v).digest('hex');
const h256 = s => crypto.createHash('sha256').update(String(s)).digest();
const same = (a, b) => crypto.timingSafeEqual(h256(a), h256(b));
function authed(req) {
  const m = /(?:^|;\s*)bs_admin=(\d+)\.([a-f0-9]+)/.exec(req.headers.cookie || '');
  return !!(PASS && m && +m[1] > Date.now() && same(m[2], sign(m[1])));
}
const hits = new Map();
function limited(key, max, win) {
  const n = Date.now(), a = (hits.get(key) || []).filter(t => n - t < win);
  a.push(n); hits.set(key, a); return a.length > max;
}
const ipOf = r => (r.headers['x-forwarded-for'] || r.socket.remoteAddress || '').split(',')[0].trim();

// ---------- Notifications (e-mail + WhatsApp/SMS) ----------
const fmt = n => (Number.isInteger(n) ? n : n.toFixed(2)) + ' DH';
const orderText = o => [
  `Nouvelle commande ${o.id}`,
  `Client : ${o.customer.first} ${o.customer.last}`,
  `Tél : ${o.customer.phone}`,
  `Adresse : ${o.customer.address}`,
  'Articles :',
  ...o.items.map(i => `- ${i.qty} x ${i.name} = ${fmt(i.price * i.qty)}`),
  `Total : ${fmt(o.total)} (paiement à la livraison)`
].join('\n');
async function post(url, opt) {
  const r = await fetch(url, { ...opt, signal: AbortSignal.timeout(12000) });
  if (!r.ok) throw new Error(r.status + ' ' + (await r.text()).slice(0, 200));
}
const channels = {
  email: { // Resend : https://resend.com
    on: () => E.RESEND_API_KEY && E.OWNER_EMAIL,
    run: (s, t) => post('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + E.RESEND_API_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: E.EMAIL_FROM || 'BLOOD STORE <onboarding@resend.dev>', to: [E.OWNER_EMAIL], subject: s, text: t })
    })
  },
  twilio: { // WhatsApp ou SMS via Twilio : https://www.twilio.com
    on: () => E.TWILIO_SID && E.TWILIO_TOKEN && E.TWILIO_FROM && E.TWILIO_TO,
    run: (s, t) => post(`${TW}/2010-04-01/Accounts/${E.TWILIO_SID}/Messages.json`, {
      method: 'POST',
      headers: { Authorization: 'Basic ' + Buffer.from(E.TWILIO_SID + ':' + E.TWILIO_TOKEN).toString('base64'), 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ From: E.TWILIO_FROM, To: E.TWILIO_TO, Body: t.slice(0, 1500) })
    })
  },
  callmebot: { // WhatsApp gratuit (numéro perso) : https://www.callmebot.com
    on: () => E.CALLMEBOT_PHONE && E.CALLMEBOT_APIKEY,
    run: (s, t) => post(`https://api.callmebot.com/whatsapp.php?phone=${encodeURIComponent(E.CALLMEBOT_PHONE)}&text=${encodeURIComponent(t)}&apikey=${encodeURIComponent(E.CALLMEBOT_APIKEY)}`, {})
  }
};
async function notify(subject, text) {
  const out = {};
  await Promise.all(Object.entries(channels).map(async ([k, c]) => {
    if (!c.on()) { out[k] = 'non configuré'; return; }
    try { await c.run(subject, text); out[k] = 'envoyé'; }
    catch (e) { out[k] = 'erreur : ' + e.message; console.error('notification', k, e.message); }
  }));
  return out;
}

// ---------- Helpers HTTP ----------
const json = (res, code, obj, extra) => {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...extra });
  res.end(JSON.stringify(obj));
};
const body = req => new Promise((ok, ko) => {
  let s = ''; req.on('data', c => { s += c; if (s.length > 20000) { ko(new Error('big')); req.destroy(); } });
  req.on('end', () => { try { ok(JSON.parse(s || '{}')); } catch (e) { ko(e); } });
});
const clean = (v, max) => String(v ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, max);
const STATUSES = ['new', 'confirmed', 'shipped', 'delivered', 'cancelled'];

async function api(req, res, url) {
  const m = req.method, p = url.pathname;
  if (p.startsWith('/api/auth/') || p.startsWith('/api/me')) return custApi(req, res, url);
  if (m === 'GET' && p === '/api/health') return json(res, 200, { ok: true });
  if (m === 'GET' && p === '/api/products')
    return json(res, 200, catalog().map(x => ({ id: x.id, p: x.oldPrice || x.price, o: x.oldPrice ? x.price : 0, s: x.status === 'in' ? 1 : 0, out: x.status === 'out' })));

  if (m === 'POST' && p === '/api/orders') {
    if (limited('o' + ipOf(req), 20, 3600e3)) return json(res, 429, { error: 'rate' });
    let b; try { b = await body(req); } catch { return json(res, 400, { error: 'invalid' }); }
    const c = { first: clean(b.first, 60), last: clean(b.last, 60), phone: clean(b.phone, 20), address: clean(b.address, 300) };
    if (!c.first || !c.last || c.address.length < 5) return json(res, 400, { error: 'invalid' });
    if (!/^[+0-9 ()\-.]+$/.test(c.phone) || c.phone.replace(/\D/g, '').length < 8) return json(res, 400, { error: 'invalid_phone' });
    if (!Array.isArray(b.items) || !b.items.length || b.items.length > 30) return json(res, 400, { error: 'invalid' });
    const cat = new Map(catalog().map(x => [x.id, x])), merged = new Map();
    for (const i of b.items) {
      const q = Math.floor(+i.q), id = String(i.id);
      if (!cat.has(id) || !(q >= 1 && q <= 20)) return json(res, 400, { error: 'unknown_product' });
      merged.set(id, Math.min(20, (merged.get(id) || 0) + q));
    }
    const items = [...merged].map(([id, qty]) => ({ id, name: cat.get(id).name, price: cat.get(id).price, qty }));
    if (items.some(i => cat.get(i.id).status === 'out')) return json(res, 400, { error: 'out_of_stock' });
    const total = Math.round(items.reduce((s, i) => s + i.price * i.qty, 0) * 100) / 100;
    const n = orders.reduce((mx, o) => Math.max(mx, parseInt(o.id.slice(3)) || 0), 0) + 1;
    const o = { id: 'BS-' + String(n).padStart(4, '0'), createdAt: new Date().toISOString(), status: 'new', customer: c, items, total, payment: 'cod', lang: b.lang === 'ar' ? 'ar' : 'fr', customerPhone: (custOf(req) || {}).phone || null, notify: {} };
    orders.push(o); save();
    json(res, 201, { id: o.id, total: o.total, items: o.items });
    notify('Nouvelle commande ' + o.id + ' - ' + fmt(o.total), orderText(o)).then(r => { o.notify = r; save(); }).catch(() => {});
    return;
  }

  if (p === '/api/admin/login' && m === 'POST') {
    if (!PASS) return json(res, 503, { error: 'disabled' });
    if (limited('l' + ipOf(req), 10, 900e3)) return json(res, 429, { error: 'rate' });
    let b; try { b = await body(req); } catch { return json(res, 400, { error: 'invalid' }); }
    if (!same(b.password || '', PASS)) return json(res, 401, { error: 'bad_password' });
    const exp = String(Date.now() + 7 * 864e5), sec = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
    return json(res, 200, { ok: true }, { 'Set-Cookie': `bs_admin=${exp}.${sign(exp)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=604800${sec}` });
  }
  if (p === '/api/admin/logout' && m === 'POST') return json(res, 200, { ok: true }, { 'Set-Cookie': 'bs_admin=; HttpOnly; Path=/; Max-Age=0' });
  if (p.startsWith('/api/admin/')) {
    if (!authed(req)) return json(res, 401, { error: 'auth' });
    if (m === 'GET' && p === '/api/admin/orders') return json(res, 200, [...orders].reverse());
    const mm = /^\/api\/admin\/orders\/(BS-\d+)$/.exec(p);
    if (m === 'PATCH' && mm) {
      let b; try { b = await body(req); } catch { return json(res, 400, { error: 'invalid' }); }
      const o = orders.find(x => x.id === mm[1]);
      if (!o) return json(res, 404, { error: 'not_found' });
      if (!STATUSES.includes(b.status)) return json(res, 400, { error: 'invalid' });
      o.status = b.status; save(); return json(res, 200, o);
    }
    if (m === 'GET' && p === '/api/admin/status') return json(res, 200, {
      sms: smsMode() === 'dev' ? 'MODE TEST (aucun SMS réel envoyé)' : smsMode() === 'verify' ? 'Twilio Verify' : smsMode() === 'sms' ? 'Twilio SMS' : 'NON CONFIGURÉ',
      derniereErreurSms: lastSmsError, email: channels.email.on() ? 'configuré' : 'non configuré',
      whatsapp: channels.twilio.on() || channels.callmebot.on() ? 'configuré' : 'non configuré', commandes: orders.length, clients: customers.length });
    if (m === 'POST' && p === '/api/admin/test-sms') {
      let b; try { b = await body(req); } catch { return json(res, 400, { error: 'invalid' }); }
      const ph = normPhone(b.phone); if (!ph) return json(res, 400, { error: 'invalid_phone' });
      try { await smsStart(ph, '123456'); lastSmsError = null; return json(res, 200, { ok: true, vers: ph, mode: smsMode() }); }
      catch (e) { lastSmsError = e.message; return json(res, 502, { error: e.message }); }
    }
    if (m === 'POST' && p === '/api/admin/test-notify')
      return json(res, 200, await notify('Test BLOOD STORE', 'Test de notification BLOOD STORE : si vous lisez ce message, ce canal fonctionne.'));
  }
  json(res, 404, { error: 'not_found' });
}


// ---------- Clients : inscription / connexion par téléphone + code SMS ----------
const CF = path.join(DATA, 'customers.json');
let customers = [];
try { customers = JSON.parse(fs.readFileSync(CF, 'utf8')); } catch {}
const saveC = () => { fs.writeFileSync(CF + '.tmp', JSON.stringify(customers, null, 1)); fs.renameSync(CF + '.tmp', CF); };
function normPhone(raw) { // 06..., 07..., +212..., 00212... -> +212XXXXXXXXX
  const s0 = String(raw || '').trim(), d = s0.replace(/\D/g, ''); let r = null;
  if (s0.startsWith('+')) r = '+' + d;
  else if (d.startsWith('00')) r = '+' + d.slice(2);
  else if (d.length === 10 && d[0] === '0') r = '+212' + d.slice(1);
  else if (d.startsWith('212')) r = '+' + d;
  else if (d.length === 9 && /^[5-9]/.test(d)) r = '+212' + d;
  return r && /^\+\d{8,15}$/.test(r) ? r : null;
}
function custOf(req) {
  const m = /(?:^|;\s*)bs_cust=([\w-]+)\.(\d+)\.([a-f0-9]+)/.exec(req.headers.cookie || '');
  if (!m || +m[2] < Date.now() || !same(m[3], sign('c' + m[1] + '.' + m[2]))) return null;
  const ph = Buffer.from(m[1], 'base64url').toString();
  return customers.find(c => c.phone === ph) || null;
}
const pubC = c => ({ first: c.first, last: c.last, phone: c.phone, address: c.address });
function setCust(req, c) {
  const exp = String(Date.now() + 30 * 864e5), pl = Buffer.from(c.phone).toString('base64url');
  const sec = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
  return { 'Set-Cookie': `bs_cust=${pl}.${exp}.${sign('c' + pl + '.' + exp)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=2592000${sec}` };
}
let lastSmsError = null;
function smsMode() {
  if (E.SMS_DEV_MODE === '1') return 'dev';
  if (E.TWILIO_SID && E.TWILIO_TOKEN && E.TWILIO_VERIFY_SID) return 'verify'; // Twilio Verify (recommandé)
  if (E.TWILIO_SID && E.TWILIO_TOKEN && (E.SMS_FROM || E.TWILIO_MESSAGING_SID)) return 'sms'; // SMS Twilio classique
  return null;
}
async function twPost(url, params) { // appel Twilio (formulaire + authentification Basic)
  const r = await fetch(url, {
    method: 'POST', signal: AbortSignal.timeout(12000),
    headers: { Authorization: 'Basic ' + Buffer.from(E.TWILIO_SID + ':' + E.TWILIO_TOKEN).toString('base64'), 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(params)
  });
  let j = {}; try { j = await r.json(); } catch {}
  if (!r.ok) throw Object.assign(new Error(`Twilio ${r.status} : ${j.message || 'erreur'}${j.code ? ' (code ' + j.code + ')' : ''}`), { status: r.status });
  return j;
}
async function smsStart(phone, code) { // envoie le code (ou démarre la vérification) vers CE numéro
  const mode = smsMode();
  if (!mode) throw Object.assign(new Error('sms_not_configured'), { code: 'sms_not_configured' });
  if (mode === 'dev') { console.log(`[SMS TEST] ${phone} : votre code de vérification est ${code}`); return; } // jamais en production
  if (mode === 'verify') return twPost(`${TV}/v2/Services/${E.TWILIO_VERIFY_SID}/Verifications`, { To: phone, Channel: 'sms', Locale: 'fr' });
  const f = { To: phone, Body: `BLOOD STORE : votre code de vérification est ${code}. Valable 10 minutes.` };
  if (E.TWILIO_MESSAGING_SID) f.MessagingServiceSid = E.TWILIO_MESSAGING_SID; else f.From = E.SMS_FROM;
  return twPost(`${TW}/2010-04-01/Accounts/${E.TWILIO_SID}/Messages.json`, f);
}
async function smsCheck(phone, rec, code) { // true si le code saisi est bon
  if (rec.verify) {
    try { const j = await twPost(`${TV}/v2/Services/${E.TWILIO_VERIFY_SID}/VerificationCheck`, { To: phone, Code: code }); return j.status === 'approved'; }
    catch (e) { if (e.status === 404) throw Object.assign(new Error('expired'), { code: 'code_expired' }); throw e; }
  }
  return same(rec.h, sign('code' + phone + code));
}
const codes = new Map();
async function custApi(req, res, url) {
  const m = req.method, p = url.pathname;
  if (m === 'GET' && p === '/api/me') { const c = custOf(req); return json(res, 200, c ? pubC(c) : null); }
  if (m === 'POST' && p === '/api/auth/logout') return json(res, 200, { ok: true }, { 'Set-Cookie': 'bs_cust=; HttpOnly; Path=/; Max-Age=0' });
  if (m === 'GET' && p === '/api/me/orders') {
    const c = custOf(req); if (!c) return json(res, 401, { error: 'auth' });
    return json(res, 200, orders.filter(o => o.customerPhone === c.phone).reverse().map(o => ({ id: o.id, createdAt: o.createdAt, status: o.status, total: o.total, items: o.items })));
  }
  let b; try { b = await body(req); } catch { return json(res, 400, { error: 'invalid' }); }
  if (m === 'POST' && p === '/api/auth/request') {
    if (limited('r' + ipOf(req), 10, 3600e3)) return json(res, 429, { error: 'rate' });
    const phone = normPhone(b.phone); if (!phone) return json(res, 400, { error: 'invalid_phone' });
    if (limited('p' + phone, 5, 3600e3)) return json(res, 429, { error: 'rate' });
    const ex = customers.find(c => c.phone === phone), reg = b.mode === 'reg'; let profile = null;
    if (!reg && !ex) return json(res, 404, { error: 'no_account' });
    if (reg && ex) return json(res, 409, { error: 'exists' });
    if (reg) {
      profile = { first: clean(b.first, 60), last: clean(b.last, 60), address: clean(b.address, 300) };
      if (!profile.first || !profile.last || profile.address.length < 5) return json(res, 400, { error: 'invalid' });
    }
    const prev = codes.get(phone);
    if (prev && Date.now() - prev.at < 30e3) return json(res, 429, { error: 'wait' });
    const code = String(crypto.randomInt(0, 1e6)).padStart(6, '0'); // code unique, aléatoire, par demande
    try { await smsStart(phone, code); lastSmsError = null; }
    catch (e) { console.error('SMS :', e.message); const nc = e.code === 'sms_not_configured'; if (!nc) lastSmsError = e.message; return json(res, nc ? 503 : 502, { error: nc ? 'sms_not_configured' : 'sms_failed' }); }
    codes.set(phone, { h: sign('code' + phone + code), verify: smsMode() === 'verify', exp: Date.now() + 600e3, at: Date.now(), tries: 0, profile });
    return json(res, 200, { ok: true });
  }
  if (m === 'POST' && p === '/api/auth/verify') {
    if (limited('v' + ipOf(req), 30, 3600e3)) return json(res, 429, { error: 'rate' });
    const phone = normPhone(b.phone), rec = phone && codes.get(phone);
    if (!rec || rec.exp < Date.now()) return json(res, 400, { error: 'code_expired' });
    if (++rec.tries > 5) { codes.delete(phone); return json(res, 429, { error: 'too_many' }); }
    let good = false;
    try { good = await smsCheck(phone, rec, String(b.code || '').trim()); }
    catch (e) { if (e.code === 'code_expired') { codes.delete(phone); return json(res, 400, { error: 'code_expired' }); } console.error('SMS :', e.message); return json(res, 502, { error: 'sms_failed' }); }
    if (!good) return json(res, 400, { error: 'bad_code' });
    codes.delete(phone);
    let c = customers.find(x => x.phone === phone);
    if (!c) { if (!rec.profile) return json(res, 400, { error: 'invalid' }); c = { phone, ...rec.profile, createdAt: new Date().toISOString() }; customers.push(c); saveC(); }
    return json(res, 200, { ok: true, customer: pubC(c) }, setCust(req, c));
  }
  if (m === 'PATCH' && p === '/api/me') {
    const c = custOf(req); if (!c) return json(res, 401, { error: 'auth' });
    const a = clean(b.address, 300); if (a.length < 5) return json(res, 400, { error: 'invalid' });
    c.address = a; saveC(); return json(res, 200, pubC(c));
  }
  json(res, 404, { error: 'not_found' });
}

const PAGES = { '/': 'index.html', '/admin': 'admin.html' };
http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://x');
    if (url.pathname.startsWith('/api/')) return await api(req, res, url);
    const f = PAGES[url.pathname];
    if (!f) { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin' });
    res.end(fs.readFileSync(path.join(__dirname, 'public', f)));
  } catch (e) { console.error(e); if (!res.headersSent) json(res, 500, { error: 'server' }); }
}).listen(PORT, () => console.log(`BLOOD STORE : http://localhost:${PORT}  (admin : /admin)`));
