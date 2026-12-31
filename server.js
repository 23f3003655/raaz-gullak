const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const QRCode = require('qrcode');

const PORT = process.env.PORT || 3000;
const UPI_ID = (process.env.UPI_ID || '').trim();
const UPI_NAME = (process.env.UPI_NAME || '').trim();
const UPI_AMOUNT = (Number(process.env.UPI_AMOUNT) || 5).toFixed(2);
const PAGE = fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8');
const IST = 5.5 * 3600e3;
const DAY = 86400e3;

// ---------- storage: Postgres if DATABASE_URL is set, otherwise memory (testing only) ----------
function memoryStore() {
  const jars = new Map();
  let notes = [];
  const pays = new Map();
  return {
    init: async () => console.warn('DATABASE_URL nahi hai: notes sirf memory mein hain, restart par mit jayenge.'),
    addJar: async (j) => void jars.set(j.id, j),
    getJar: async (id) => jars.get(id) || null,
    isPaid: async (id) => [...pays.values()].includes(id),
    addPay: async (utr, id) => !pays.has(utr) && !!pays.set(utr, id),
    addNote: async (n) => void notes.push(n),
    count: async (id) => notes.filter((n) => n.jar === id).length,
    list: async (id) => notes.filter((n) => n.jar === id),
    delNote: async (id, nid) => { notes = notes.filter((n) => !(n.jar === id && n.id === nid)); },
  };
}
function pgStore() {
  const { Pool } = require('pg');
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 5 });
  pool.on('error', (e) => console.error('db:', e.message));
  const q = (s, p) => pool.query(s, p).then((r) => r.rows);
  return {
    init: async () => {
      await q(`CREATE TABLE IF NOT EXISTS jars(id text PRIMARY KEY, name text NOT NULL, keyhash text NOT NULL, unlock bigint NOT NULL)`);
      await q(`CREATE TABLE IF NOT EXISTS notes(id text PRIMARY KEY, jar text NOT NULL REFERENCES jars(id), body text NOT NULL, sender text NOT NULL, at bigint NOT NULL)`);
      await q(`CREATE TABLE IF NOT EXISTS payments(utr text PRIMARY KEY, jar text NOT NULL REFERENCES jars(id), at bigint NOT NULL)`);
      await q(`CREATE INDEX IF NOT EXISTS notes_jar ON notes(jar)`);
    },
    addJar: (j) => q('INSERT INTO jars VALUES($1,$2,$3,$4)', [j.id, j.name, j.keyhash, j.unlock]),
    getJar: async (id) => {
      const r = (await q('SELECT * FROM jars WHERE id=$1', [id]))[0];
      return r ? { ...r, unlock: Number(r.unlock) } : null;
    },
    isPaid: async (id) => (await q('SELECT 1 FROM payments WHERE jar=$1 LIMIT 1', [id])).length > 0,
    addPay: async (utr, id) => (await q('INSERT INTO payments VALUES($1,$2,$3) ON CONFLICT DO NOTHING RETURNING utr', [utr, id, Date.now()])).length > 0,
    addNote: (n) => q('INSERT INTO notes VALUES($1,$2,$3,$4,$5)', [n.id, n.jar, n.body, n.sender, n.at]),
    count: async (id) => Number((await q('SELECT count(*) c FROM notes WHERE jar=$1', [id]))[0].c),
    list: (id) => q('SELECT id, body, sender FROM notes WHERE jar=$1 ORDER BY at', [id]),
    delNote: (id, nid) => q('DELETE FROM notes WHERE jar=$1 AND id=$2', [id, nid]),
  };
}
const db = process.env.DATABASE_URL ? pgStore() : memoryStore();

// ---------- helpers ----------
const hash = (s) => crypto.createHash('sha256').update(s).digest('hex');
const esc = (s) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const clean = (s, max) => String(s ?? '').replace(/\0/g, '').trim().slice(0, max);
const fail = (code, msg) => Object.assign(new Error(msg), { code });

function unlockTime(when, now = Date.now()) {
  const midnight = (Math.floor((now + IST) / DAY) + 1) * DAY - IST; // next 12:00 AM, India
  if (when === 'week') return midnight + 6 * DAY;
  if (when === 'newyear') return Date.UTC(new Date(now + IST).getUTCFullYear() + 1, 0, 1) - IST;
  return midnight;
}

const hits = new Map();
setInterval(() => hits.clear(), 10 * 60e3).unref();
function limit(req, kind, max) {
  const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress).split(',')[0].trim();
  const k = kind + ip;
  hits.set(k, (hits.get(k) || 0) + 1);
  if (hits.get(k) > max) throw fail(429, 'Thoda ruko, bahut zyada ho gaya. 10 minute baad try karo.');
}
function readBody(req) {
  return new Promise((ok, no) => {
    let size = 0;
    const parts = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > 10000) { no(fail(413, 'Note bahut bada hai.')); req.destroy(); } else parts.push(c);
    });
    req.on('end', () => {
      try {
        const v = JSON.parse(Buffer.concat(parts).toString('utf8'));
        if (!v || typeof v !== 'object') throw 0;
        ok(v);
      } catch { no(fail(400, 'Galat data.')); }
    });
    req.on('error', no);
  });
}
function isOwner(req, jar) {
  const a = Buffer.from(hash(String(req.headers['x-key'] || '')));
  return crypto.timingSafeEqual(a, Buffer.from(jar.keyhash));
}

const upiLink = UPI_ID
  ? `upi://pay?pa=${encodeURIComponent(UPI_ID).replace('%40', '@')}&pn=${encodeURIComponent(UPI_NAME || UPI_ID)}&am=${UPI_AMOUNT}&cu=INR`
  : '';
let upiInfo = null;

// ---------- routes ----------
async function api(req, url) {
  const p = url.pathname.split('/').filter(Boolean); // api, jars, id, notes, nid
  if (url.pathname === '/api/upi' && req.method === 'GET') return { upi: upiInfo };
  if (p[1] !== 'jars') throw fail(404, 'Nahi mila.');

  if (p.length === 2 && req.method === 'POST') {
    limit(req, 'jar', 10);
    const b = await readBody(req);
    const name = clean(b.name, 40);
    if (!name) throw fail(400, 'Apna naam likho.');
    const id = crypto.randomBytes(6).toString('hex');
    const key = crypto.randomBytes(18).toString('base64url');
    await db.addJar({ id, name, keyhash: hash(key), unlock: unlockTime(b.when) });
    return { id, key };
  }

  const jar = p[2] && (await db.getJar(p[2]));
  if (!jar) throw fail(404, 'Yeh gullak nahi mili. Link check karo.');
  const open = Date.now() >= jar.unlock;
  const owner = isOwner(req, jar);

  if (p.length === 3 && req.method === 'GET') {
    const out = { name: jar.name, unlock: jar.unlock, now: Date.now(), open, owner, count: await db.count(jar.id) };
    // Notes leave the server only for the owner, and only after unlock time.
    if (open && owner && UPI_ID && out.count > 0 && !(await db.isPaid(jar.id))) out.pay = true;
    else if (open && owner) out.notes = (await db.list(jar.id)).map((n) => ({ id: n.id, body: n.body, sender: n.sender }));
    return out;
  }
  if (p.length === 4 && p[3] === 'pay' && req.method === 'POST') {
    if (!owner || !open) throw fail(403, 'Allowed nahi hai.');
    limit(req, 'pay', 10);
    const utr = String((await readBody(req)).utr || '').replace(/\s/g, '');
    if (!/^\d{12}$/.test(utr) || /^(\d)\1+$/.test(utr)) throw fail(400, 'UPI transaction number 12 digit ka hota hai. Dobara dekho.');
    if (!(await db.addPay(utr, jar.id))) throw fail(409, 'Yeh transaction number pehle use ho chuka hai.');
    // Format and reuse are checked here; the bank is not. Match these lines with your UPI history.
    console.log(`PAYMENT utr=${utr} gullak=${jar.id}`);
    return { ok: true };
  }
  if (p.length === 4 && p[3] === 'notes' && req.method === 'POST') {
    if (open) throw fail(403, 'Yeh gullak phoot chuki hai, ab note nahi ja sakta.');
    limit(req, 'note', 20);
    const b = await readBody(req);
    const body = clean(b.body, 500);
    if (!body) throw fail(400, 'Kuch toh likho.');
    if ((await db.count(jar.id)) >= 500) throw fail(403, 'Gullak full ho gayi hai.');
    await db.addNote({ id: crypto.randomUUID(), jar: jar.id, body, sender: clean(b.sender, 40), at: Date.now() });
    return { ok: true };
  }
  if (p.length === 5 && p[3] === 'notes' && req.method === 'DELETE') {
    if (!owner || !open) throw fail(403, 'Allowed nahi hai.');
    await db.delNote(jar.id, p[4]);
    return { ok: true };
  }
  throw fail(404, 'Nahi mila.');
}

const server = http.createServer(async (req, res) => {
  const send = (code, type, body) => {
    res.writeHead(code, {
      'Content-Type': type, 'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY',
    });
    res.end(body);
  };
  const isApi = req.url.startsWith('/api/');
  try {
    const url = new URL(req.url, 'http://x');
    if (isApi) return send(200, 'application/json', JSON.stringify(await api(req, url)));
    if (url.pathname === '/healthz') return send(200, 'text/plain', 'ok');
    const m = url.pathname.match(/^\/g\/([a-f0-9]{12})$/);
    if (url.pathname !== '/' && !m) return send(404, 'text/plain; charset=utf-8', 'Page nahi mila.');
    const jar = m && (await db.getJar(m[1]));
    const title = jar ? `${jar.name} ki gullak mein ek raaz daalo` : 'Raaz Gullak';
    const desc = 'Naam batao ya chhupao. Gullak time aane par hi phootegi.';
    send(200, 'text/html; charset=utf-8', PAGE.replace(/__TITLE__/g, () => esc(title)).replace(/__DESC__/g, () => esc(desc)));
  } catch (e) {
    if (!e.code || typeof e.code !== 'number') console.error(e);
    const known = typeof e.code === 'number';
    send(known ? e.code : 500, 'application/json', JSON.stringify({ error: known ? e.message : 'Server mein dikkat hai, dobara try karo.' }));
  }
});

(async () => {
  await db.init();
  if (UPI_ID) upiInfo = { id: UPI_ID, name: UPI_NAME, link: upiLink, amount: Number(UPI_AMOUNT), qr: await QRCode.toString(upiLink, { type: 'svg', margin: 2 }) };
  server.listen(PORT, () => console.log(`Raaz Gullak: http://localhost:${PORT}`));
})().catch((e) => { console.error(e); process.exit(1); });
