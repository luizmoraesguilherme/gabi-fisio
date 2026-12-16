// API do site da Gabi — Node 22, sem dependências externas.
// Banco: SQLite embutido (node:sqlite), arquivo em DATA_DIR.
'use strict';

const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const PORT = Number(process.env.PORT || 3000);
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
const SESSION_SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');
const COOKIE_SECURE = process.env.COOKIE_SECURE === 'true';

if (!ADMIN_PASSWORD) console.warn('[aviso] ADMIN_PASSWORD vazio: o painel fica bloqueado.');

// ---------- Agenda (horário de Brasília, UTC-3 fixo) ----------
const SCHEDULE = {
  // 0 = domingo ... 6 = sábado
  days: { 1: ['08:00', '18:00'], 2: ['08:00', '18:00'], 3: ['08:00', '18:00'], 4: ['08:00', '18:00'], 5: ['08:00', '18:00'], 6: ['08:00', '12:00'] },
  stepMinutes: 90, // 60 min de atendimento + 30 de deslocamento
  minLeadHours: 12,
  bookUntil: '2027-12-31', // a agenda do site fica aberta até o fim de dezembro de 2027
};

// Pacotes: todas as sessões precisam caber em 30 dias a partir da primeira.
const PLANS = { avulso: 1, pacote4: 4, pacote8: 8 };
const PACKAGE_WINDOW_DAYS = 30;

const SERVICES = [
  { id: 'idosos', name: 'Fisioterapia para idosos', group: 'reabilitacao', minutes: 60, blurb: 'Força, equilíbrio e prevenção de quedas, com exercícios adaptados à casa.' },
  { id: 'reabilitacao', name: 'Reabilitação', group: 'reabilitacao', minutes: 60, blurb: 'Recuperação de lesões, dores e limitações de movimento.' },
  { id: 'pos-cirurgico', name: 'Pós-operatório', group: 'reabilitacao', minutes: 60, blurb: 'Retomada dos movimentos depois de cirurgias ortopédicas e outras.' },
  { id: 'pos-plastica', name: 'Pós-operatório de cirurgia plástica', group: 'reabilitacao', minutes: 60, blurb: 'Drenagem e cuidados para reduzir inchaço e fibrose.' },
  { id: 'gestantes', name: 'Fisioterapia para gestantes', group: 'reabilitacao', minutes: 60, blurb: 'Alívio de dores, postura e preparo do corpo para o parto.' },
  { id: 'drenagem', name: 'Drenagem linfática', group: 'bem-estar', minutes: 60, blurb: 'Reduz retenção de líquido e sensação de peso nas pernas.' },
  { id: 'massagem', name: 'Massagem relaxante', group: 'bem-estar', minutes: 60, blurb: 'Solta a musculatura e alivia a tensão do dia a dia.' },
  { id: 'pedras-quentes', name: 'Massagem com pedras quentes', group: 'bem-estar', minutes: 75, blurb: 'Calor das pedras somado à massagem para relaxamento profundo.' },
];
const SERVICE_IDS = new Set(SERVICES.map((s) => s.id));

const STATUSES = ['pendente', 'confirmado', 'recusado', 'concluido', 'cancelado', 'faltou'];
const BLOCKING = ['pendente', 'confirmado'];
const PACKAGE_STATUSES = ['pendente', 'ativo', 'concluido', 'recusado', 'cancelado'];
const PAY_METHODS = ['pix', 'dinheiro', 'cartao', 'outro'];
// Ajustes do negócio que a Gabriela muda pelo app (valores padrão quando ainda não mexeu)
const SETTINGS_DEFAULT = { nome: 'Gabriela', crefito: '', pix: '', meta: '', falta_conta: '1', antecedencia: '24', intervalo: '30' };

// ---------- Banco ----------
fs.mkdirSync(DATA_DIR, { recursive: true });
const db = new DatabaseSync(path.join(DATA_DIR, 'gabi.db'));
db.exec(`
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS bookings (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    created_at TEXT NOT NULL,
    name TEXT NOT NULL,
    phone TEXT NOT NULL,
    service TEXT NOT NULL,
    slot TEXT NOT NULL,
    address TEXT NOT NULL,
    for_whom TEXT,
    notes TEXT,
    status TEXT NOT NULL DEFAULT 'pendente',
    updated_at TEXT
  );
  CREATE INDEX IF NOT EXISTS bookings_slot ON bookings(slot);
  CREATE TABLE IF NOT EXISTS packages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    created_at TEXT NOT NULL,
    name TEXT NOT NULL,
    phone TEXT NOT NULL,
    service TEXT NOT NULL,
    sessions INTEGER NOT NULL,
    start_day TEXT NOT NULL,
    end_day TEXT NOT NULL,
    address TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pendente',
    price REAL,
    paid INTEGER NOT NULL DEFAULT 0,
    paid_at TEXT,
    updated_at TEXT
  );
  CREATE TABLE IF NOT EXISTS prices (
    service TEXT NOT NULL,
    plan TEXT NOT NULL,
    price REAL,
    PRIMARY KEY (service, plan)
  );
  CREATE TABLE IF NOT EXISTS products (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    created_at TEXT NOT NULL,
    name TEXT NOT NULL,
    category TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    price REAL NOT NULL,
    stock INTEGER NOT NULL DEFAULT 0,
    active INTEGER NOT NULL DEFAULT 1,
    ml_url TEXT,
    shopee_url TEXT
  );
  CREATE TABLE IF NOT EXISTS orders (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    created_at TEXT NOT NULL,
    name TEXT NOT NULL,
    phone TEXT NOT NULL,
    delivery TEXT NOT NULL,
    address TEXT,
    notes TEXT,
    items TEXT NOT NULL,
    total REAL NOT NULL,
    status TEXT NOT NULL DEFAULT 'novo',
    updated_at TEXT
  );
  CREATE TABLE IF NOT EXISTS blocks (
    day TEXT PRIMARY KEY,
    reason TEXT
  );
  CREATE TABLE IF NOT EXISTS expenses (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    created_at TEXT NOT NULL,
    day TEXT NOT NULL,
    description TEXT NOT NULL,
    category TEXT NOT NULL DEFAULT 'outros',
    amount REAL NOT NULL
  );
  CREATE INDEX IF NOT EXISTS expenses_day ON expenses(day);
  CREATE TABLE IF NOT EXISTS form_links (
    token_hash TEXT PRIMARY KEY,
    key TEXT NOT NULL,
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    used_at TEXT
  );
  CREATE TABLE IF NOT EXISTS contacts (
    key TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    phone TEXT NOT NULL,
    address TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS client_notes (
    key TEXT PRIMARY KEY,
    notes TEXT NOT NULL DEFAULT '',
    updated_at TEXT
  );
  CREATE TABLE IF NOT EXISTS payments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    created_at TEXT NOT NULL,
    day TEXT NOT NULL,
    amount REAL NOT NULL,
    method TEXT NOT NULL DEFAULT 'pix',
    booking_id INTEGER,
    package_id INTEGER,
    client_key TEXT,
    name TEXT,
    note TEXT
  );
  CREATE INDEX IF NOT EXISTS payments_day ON payments(day);
  CREATE INDEX IF NOT EXISTS payments_pkg ON payments(package_id);
  CREATE INDEX IF NOT EXISTS payments_bk ON payments(booking_id);
  CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT
  );
`);

// Migração: sessões podem pertencer a um pacote.
if (!db.prepare(`PRAGMA table_info(bookings)`).all().some((c) => c.name === 'package_id')) {
  db.exec(`ALTER TABLE bookings ADD COLUMN package_id INTEGER REFERENCES packages(id)`);
}

if (!db.prepare(`PRAGMA table_info(client_notes)`).all().some((c) => c.name === 'anamnese')) {
  db.exec(`ALTER TABLE client_notes ADD COLUMN anamnese TEXT`);
}

if (!db.prepare(`PRAGMA table_info(bookings)`).all().some((c) => c.name === 'price')) {
  db.exec(`ALTER TABLE bookings ADD COLUMN price REAL`);
}
// Evolução da sessão (prontuário) e dor antes/depois, de 0 a 10
for (const [col, type] of [['evolution', 'TEXT'], ['pain_before', 'INTEGER'], ['pain_after', 'INTEGER']]) {
  if (!db.prepare(`PRAGMA table_info(bookings)`).all().some((c) => c.name === col)) db.exec(`ALTER TABLE bookings ADD COLUMN ${col} ${type}`);
}

// ---------- Ajustes ----------
const cfg = (k) => { const r = db.prepare(`SELECT value FROM settings WHERE key = ?`).get(k); return r ? r.value : (SETTINGS_DEFAULT[k] ?? ''); };
const cfgSet = (k, v) => db.prepare(`INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(k, String(v));
const faltaConta = () => cfg('falta_conta') !== '0';
const intervalo = () => { const n = Number(cfg('intervalo')); return Number.isFinite(n) && n >= 0 && n <= 180 ? n : 30; };
const settingsPublic = () => Object.fromEntries(Object.keys(SETTINGS_DEFAULT).map((k) => [k, cfg(k)]));

// ---------- Loja: categorias e produtos de exemplo ----------
const CATEGORIES = [
  { id: 'oleos', name: 'Óleos essenciais' },
  { id: 'acessorios', name: 'Acessórios para massagem' },
  { id: 'fitas', name: 'Fitas e faixas' },
  { id: 'autocuidado', name: 'Autocuidado em casa' },
];
const ORDER_STATUSES = ['novo', 'confirmado', 'pago', 'enviado', 'entregue', 'cancelado'];
if (db.prepare(`SELECT COUNT(*) AS n FROM products`).get().n === 0) {
  const seed = db.prepare(`INSERT INTO products (created_at, name, category, description, price, stock) VALUES (?,?,?,?,?,?)`);
  const now = new Date().toISOString();
  [
    ['Óleo essencial de lavanda 10 ml', 'oleos', 'Aroma calmante, usado nas massagens relaxantes. Diluir antes de aplicar na pele.', 39.9, 14],
    ['Óleo essencial de eucalipto 10 ml', 'oleos', 'Aroma fresco e revigorante. Ótimo para difusor no fim do dia.', 34.9, 10],
    ['Óleo de massagem de amêndoas 120 ml', 'oleos', 'Óleo neutro e leve, base das massagens e da drenagem.', 29.9, 20],
    ['Rolo de espuma para alongamento', 'acessorios', 'Rolo firme de 33 cm para soltar a musculatura das costas e das pernas.', 89.9, 8],
    ['Bola de massagem com cravos', 'acessorios', 'Libera pontos de tensão nos pés, ombros e glúteos. Cabe na bolsa.', 24.9, 25],
    ['Fita kinesio azul 5 cm x 5 m', 'fitas', 'Fita elástica adesiva, a mesma das sessões. Resiste ao banho.', 32.9, 18],
    ['Faixa elástica de resistência leve', 'fitas', 'Para os exercícios que a Gabriela passa para fazer entre as visitas.', 27.9, 16],
    ['Bolsa térmica de gel quente e frio', 'autocuidado', 'Alivia dores e inchaço. Serve para compressa quente ou fria.', 44.9, 12],
  ].forEach((r) => seed.run(now, ...r));
}

const q = {
  slotTaken: db.prepare(`SELECT 1 FROM bookings WHERE slot = ? AND status IN ('pendente','confirmado') LIMIT 1`),
  insert: db.prepare(`INSERT INTO bookings (created_at, name, phone, service, slot, address, for_whom, notes, package_id) VALUES (?,?,?,?,?,?,?,?,?)`),
  insertPackage: db.prepare(`INSERT INTO packages (created_at, name, phone, service, sessions, start_day, end_day, address) VALUES (?,?,?,?,?,?,?,?)`),
  packages: db.prepare(`SELECT * FROM packages ORDER BY end_day ASC`),
  packagesByStatus: db.prepare(`SELECT * FROM packages WHERE status = ? ORDER BY end_day ASC`),
  getPackage: db.prepare(`SELECT * FROM packages WHERE id = ?`),
  packageSessions: db.prepare(`SELECT * FROM bookings WHERE package_id = ? ORDER BY slot`),
  setPackage: db.prepare(`UPDATE packages SET status = ?, price = ?, paid = ?, paid_at = ?, updated_at = ? WHERE id = ?`),
  setPackageSessions: db.prepare(`UPDATE bookings SET status = ?, updated_at = ? WHERE package_id = ? AND status = ?`),
  list: db.prepare(`SELECT * FROM bookings ORDER BY slot ASC`),
  get: db.prepare(`SELECT * FROM bookings WHERE id = ?`),
  setStatus: db.prepare(`UPDATE bookings SET status = ?, updated_at = ? WHERE id = ?`),
  blocks: db.prepare(`SELECT day, reason FROM blocks WHERE day >= ? ORDER BY day`),
  addBlock: db.prepare(`INSERT OR REPLACE INTO blocks (day, reason) VALUES (?, ?)`),
  delBlock: db.prepare(`DELETE FROM blocks WHERE day = ?`),
};

// ---------- Horários ----------
const pad = (n) => String(n).padStart(2, '0');
// "Agora" em Brasília como objeto Date cujos campos UTC representam a hora local.
const nowLocal = () => new Date(Date.now() - 3 * 3600 * 1000);
const fmtDay = (d) => `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
const toMin = (hhmm) => { const [h, m] = hhmm.split(':').map(Number); return h * 60 + m; };
const durOf = (service) => (SERVICES.find((s) => s.id === service) || { minutes: 60 }).minutes;
const slotMin = (slot) => Date.parse(`${slot}:00Z`) / 60000; // minutos desde 1970, em hora local
const hhmm = (min) => { const d = new Date(min * 60000); return `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`; };
// Primeiro nome (com "Dona Maria", "Seu João" e afins, leva o título junto)
const firstName = (n) => { const w = String(n || '').trim().split(/\s+/); return /^(dona|seu|sr\.?|sra\.?|dr\.?|dra\.?)$/i.test(w[0]) && w[1] ? `${w[0]} ${w[1]}` : w[0]; };

// Conflito de horário: atendimentos não podem se sobrepor e precisam respeitar o intervalo de deslocamento.
// extra = sessões novas do mesmo pedido, que ainda não estão no banco.
function conflictFor(slot, minutes, excludeIds = [], extra = []) {
  const buf = intervalo();
  const start = slotMin(slot), end = start + minutes, day = slot.slice(0, 10);
  const rows = db.prepare(`SELECT id, slot, name, service FROM bookings WHERE slot >= ? AND slot < ? AND status IN ('pendente','confirmado')`).all(addDays(day, -1), addDays(day, 2));
  for (const r of [...rows.filter((x) => !excludeIds.includes(x.id)), ...extra]) {
    const s = slotMin(r.slot), e = s + durOf(r.service);
    if (start < e + buf && s < end + buf) {
      return { id: r.id || null, slot: r.slot, name: r.name, until: hhmm(e), exact: r.slot === slot, after: s < start, gap: Math.max(start - e, s - end), buffer: buf };
    }
  }
  return null;
}
function conflictMsg(c) {
  const quem = c.name ? `de ${firstName(c.name)}` : 'marcado';
  const quando = `${c.slot.slice(8, 10)}/${c.slot.slice(5, 7)} (${c.slot.slice(11)} às ${c.until})`;
  if (c.exact) return `Já tem atendimento ${quem} em ${c.slot.slice(8, 10)}/${c.slot.slice(5, 7)} às ${c.slot.slice(11)}.`;
  if (c.gap < 0) return `Esse horário bate com o atendimento ${quem} em ${quando}.`;
  if (c.gap === 0) return `Fica colado ${c.after ? 'depois do' : 'antes do'} atendimento ${quem} em ${quando}, sem tempo para o deslocamento (o combinado é ${c.buffer} min).`;
  return `Fica apertado: sobram só ${c.gap} min ${c.after ? 'depois' : 'antes'} do atendimento ${quem} em ${quando}. O intervalo combinado é de ${c.buffer} min.`;
}

function availableSlots(until = SCHEDULE.bookUntil) {
  const now = nowLocal();
  const earliest = new Date(now.getTime() + SCHEDULE.minLeadHours * 3600 * 1000);
  const today = fmtDay(now);
  const last = until < SCHEDULE.bookUntil ? until : SCHEDULE.bookUntil;
  // Horários ocupados com a duração real de cada atendimento + intervalo de deslocamento
  const busy = new Map();
  for (const r of db.prepare(`SELECT slot, service FROM bookings WHERE slot >= ? AND status IN ('pendente','confirmado')`).all(today)) {
    const k = r.slot.slice(0, 10), st = slotMin(r.slot);
    if (!busy.has(k)) busy.set(k, []);
    busy.get(k).push([st, st + durOf(r.service)]);
  }
  const buf = intervalo();
  const blocked = new Set(q.blocks.all(today).map((r) => r.day));
  const out = [];
  for (let i = 0; i < 800; i++) {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + i));
    const day = fmtDay(d);
    if (day > last) break;
    const hours = SCHEDULE.days[d.getUTCDay()];
    if (!hours || blocked.has(day)) continue;
    const times = [];
    for (let m = toMin(hours[0]); m + 60 <= toMin(hours[1]); m += SCHEDULE.stepMinutes) {
      const time = `${pad(Math.floor(m / 60))}:${pad(m % 60)}`;
      const at = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), Math.floor(m / 60), m % 60));
      const st = slotMin(`${day}T${time}`), en = st + 60;
      if (at < earliest || (busy.get(day) || []).some(([s, e]) => st < e + buf && s < en + buf)) continue;
      times.push(time);
    }
    if (times.length) out.push({ day, weekday: d.getUTCDay(), times });
  }
  return out;
}

function addDays(day, n) {
  const d = new Date(`${day}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return fmtDay(d);
}

function validateSlots(slots, need) {
  if (slots.length !== need) return need === 1 ? 'Escolha um dia e um horário.' : `Escolha as ${need} sessões do pacote (faltam ${need - slots.length}).`;
  if (!slots.every((s) => /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(s))) return 'Horário inválido.';
  const days = slots.map((s) => s.slice(0, 10));
  if (new Set(days).size !== days.length) return 'Escolha no máximo uma sessão por dia.';
  if (need > 1 && days[days.length - 1] > addDays(days[0], PACKAGE_WINDOW_DAYS - 1)) {
    return `Todas as sessões precisam ficar dentro de ${PACKAGE_WINDOW_DAYS} dias a partir da primeira.`;
  }
  const free = availableSlots(days[days.length - 1]);
  const bad = slots.find((s) => {
    const entry = free.find((d) => d.day === s.slice(0, 10));
    return !(entry && entry.times.includes(s.slice(11)));
  });
  return bad ? `O horário de ${bad.replace('T', ' às ')} não está mais livre. Escolha outro.` : '';
}

const round2 = (n) => Math.round(n * 100) / 100;
const qp = {
  byPkg: db.prepare(`SELECT * FROM payments WHERE package_id = ? ORDER BY day, id`),
  byBooking: db.prepare(`SELECT * FROM payments WHERE booking_id = ? ORDER BY day, id`),
  insert: db.prepare(`INSERT INTO payments (created_at, day, amount, method, booking_id, package_id, client_key, name, note) VALUES (?,?,?,?,?,?,?,?,?)`),
};
const sumOf = (rows) => round2(rows.reduce((t, x) => t + x.amount, 0));

// Uso do pacote: feitas, faltas (contam como sessão se o ajuste mandar) e marcadas
function pkgUsage(sessions) {
  const count = (st) => sessions.filter((s) => s.status === st).length;
  const done = count('concluido'), missed = count('faltou'), scheduled = count('confirmado') + count('pendente');
  const used = done + (faltaConta() ? missed : 0);
  return { done, missed, scheduled, used, occupied: used + scheduled, canceled: count('cancelado') + count('recusado') };
}

// Pago = soma dos pagamentos cobre o valor do pacote
function syncPaid(pkgId) {
  const pkg = q.getPackage.get(pkgId);
  if (!pkg) return;
  const pays = qp.byPkg.all(pkgId), total = sumOf(pays);
  const full = pkg.price != null && pays.length > 0 && total >= pkg.price - 0.005;
  if (full && !pkg.paid) db.prepare(`UPDATE packages SET paid = 1, paid_at = ? WHERE id = ?`).run(pays[pays.length - 1].created_at, pkgId);
  if (!full && pkg.paid) db.prepare(`UPDATE packages SET paid = 0, paid_at = NULL WHERE id = ?`).run(pkgId);
}

// Pacote termina sozinho quando usa todas as sessões (e volta a ativo se uma sessão for desfeita)
function syncPackage(pkgId, now = new Date().toISOString()) {
  const pkg = q.getPackage.get(pkgId);
  if (!pkg) return;
  const u = pkgUsage(q.packageSessions.all(pkgId));
  if (pkg.status === 'ativo' && u.used >= pkg.sessions) db.prepare(`UPDATE packages SET status = 'concluido', updated_at = ? WHERE id = ?`).run(now, pkgId);
  if (pkg.status === 'concluido' && u.used < pkg.sessions) db.prepare(`UPDATE packages SET status = 'ativo', updated_at = ? WHERE id = ?`).run(now, pkgId);
}

function packageSummary(pkg) {
  const sessions = q.packageSessions.all(pkg.id);
  const u = pkgUsage(sessions);
  const pays = qp.byPkg.all(pkg.id), paidAmount = sumOf(pays);
  const today = fmtDay(nowLocal());
  const totalDays = Math.max(1, Math.round((Date.parse(`${pkg.end_day}T12:00:00Z`) - Date.parse(`${pkg.start_day}T12:00:00Z`)) / 86400000) + 1);
  const elapsed = Math.min(totalDays, Math.max(0, Math.round((Date.parse(`${today}T12:00:00Z`) - Date.parse(`${pkg.start_day}T12:00:00Z`)) / 86400000) + 1));
  return {
    ...pkg,
    paid: Boolean(pkg.paid),
    sessionsList: sessions.map((s) => ({ id: s.id, slot: s.slot, status: s.status })),
    done: u.done,
    missed: u.missed,
    used: u.used,
    scheduled: u.scheduled,
    canceled: u.canceled,
    remaining: Math.max(0, pkg.sessions - u.used),
    unscheduled: Math.max(0, pkg.sessions - u.occupied),
    progress: Math.min(100, Math.round((u.used / pkg.sessions) * 100)),
    paidAmount,
    balance: pkg.price != null ? Math.max(0, round2(pkg.price - paidAmount)) : null,
    payments: pays.map((x) => ({ id: x.id, day: x.day, amount: x.amount, method: x.method, note: x.note })),
    daysElapsed: elapsed,
    daysLeft: Math.max(0, Math.round((Date.parse(`${pkg.end_day}T12:00:00Z`) - Date.parse(`${today}T12:00:00Z`)) / 86400000)),
    timeProgress: Math.round((elapsed / totalDays) * 100),
    expired: today > pkg.end_day,
  };
}

// ---------- Consultas do painel ----------
const fold = (t) => String(t ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
const digits = (t) => String(t ?? '').replace(/\D/g, '');
const FORM_DAYS = 7;
const hashToken = (t) => crypto.createHash('sha256').update(String(t)).digest('hex');
function cleanAnamnese(obj) {
  const an = {};
  if (obj && typeof obj === 'object' && !Array.isArray(obj)) for (const [k, v] of Object.entries(obj).slice(0, 60)) if (/^[a-z_]{1,30}$/.test(k)) an[k] = Array.isArray(v) ? v.slice(0, 30).map((x) => String(x).slice(0, 60)) : typeof v === 'boolean' || typeof v === 'number' ? v : String(v ?? '').slice(0, 2000);
  return an;
}
const clientKey = (phone) => digits(phone).slice(-11);
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
function matchesQuery(row, term) {
  const t = fold(term).trim();
  if (!t) return true;
  if (fold(`${row.name} ${row.phone} ${row.address} ${row.for_whom || ''}`).includes(t)) return true;
  const d = digits(term);
  return d.length >= 3 && digits(row.phone).includes(d);
}

function withPackageInfo(rows) {
  const info = new Map();
  for (const id of new Set(rows.map((r) => r.package_id).filter(Boolean))) {
    const pkg = q.getPackage.get(id);
    if (!pkg) continue;
    const paidAmount = sumOf(qp.byPkg.all(id));
    info.set(id, { id, sessions: pkg.sessions, status: pkg.status, paid: Boolean(pkg.paid), price: pkg.price, balance: pkg.price != null ? Math.max(0, round2(pkg.price - paidAmount)) : null, order: q.packageSessions.all(id).filter((x) => !['cancelado', 'recusado'].includes(x.status)).map((x) => x.id) });
  }
  return rows.map((r) => {
    const i = r.package_id ? info.get(r.package_id) : null;
    const out = { ...r, pkg: i ? { id: i.id, sessions: i.sessions, status: i.status, paid: i.paid, price: i.price, balance: i.balance, n: i.order.indexOf(r.id) + 1 || null } : null };
    if (!r.package_id) {
      const pays = qp.byBooking.all(r.id);
      out.paidAmount = sumOf(pays);
      out.payments = pays.map((x) => ({ id: x.id, day: x.day, amount: x.amount, method: x.method }));
      out.balance = r.price != null ? Math.max(0, round2(r.price - out.paidAmount)) : null;
    }
    return out;
  });
}

function listBookings(sp) {
  const where = [], args = [];
  const statuses = (sp.get('status') || '').split(',').filter((x) => STATUSES.includes(x));
  if (statuses.length) { where.push(`status IN (${statuses.map(() => '?').join(',')})`); args.push(...statuses); }
  const service = sp.get('service');
  if (service && SERVICE_IDS.has(service)) { where.push('service = ?'); args.push(service); }
  const kind = sp.get('kind');
  if (kind === 'avulsa') where.push('package_id IS NULL');
  if (kind === 'pacote') where.push('package_id IS NOT NULL');
  const pkgId = Number(sp.get('package'));
  if (pkgId) { where.push('package_id = ?'); args.push(pkgId); }
  const from = sp.get('from'), to = sp.get('to');
  if (DAY_RE.test(from || '')) { where.push('slot >= ?'); args.push(from); }
  if (DAY_RE.test(to || '')) { where.push('slot < ?'); args.push(addDays(to, 1)); } // "to" inclusivo
  const order = sp.get('order') === 'desc' ? 'DESC' : 'ASC';
  let rows = db.prepare(`SELECT * FROM bookings${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY slot ${order}`).all(...args);
  const term = sp.get('q');
  if (term) rows = rows.filter((r) => matchesQuery(r, term));
  return rows;
}

function buildClients() {
  const now = nowLocal();
  const today = fmtDay(now);
  const nowStr = `${today}T${pad(now.getUTCHours())}:${pad(now.getUTCMinutes())}`;
  const map = new Map();
  const get = (r) => {
    const k = clientKey(r.phone);
    if (!map.has(k)) map.set(k, { key: k, name: r.name, phone: r.phone, address: r.address, seen: '', sessions: 0, done: 0, missed: 0, upcoming: 0, pending: 0, canceled: 0, nextSlot: null, lastSlot: null, packagesActive: 0, packagesTotal: 0, paidTotal: 0, toReceive: 0, birthday: null, daysSince: null });
    return map.get(k);
  };
  const bookings = q.list.all(), packages = q.packages.all();
  const paidBk = new Map(), paidPk = new Map();
  for (const x of db.prepare(`SELECT booking_id, package_id, amount FROM payments`).all()) {
    if (x.package_id) paidPk.set(x.package_id, (paidPk.get(x.package_id) || 0) + x.amount);
    else if (x.booking_id) paidBk.set(x.booking_id, (paidBk.get(x.booking_id) || 0) + x.amount);
  }
  for (const b of bookings) {
    const c = get(b);
    if (b.created_at >= c.seen) { c.seen = b.created_at; c.name = b.name; c.phone = b.phone; c.address = b.address; }
    if (!b.package_id && paidBk.has(b.id)) c.paidTotal += paidBk.get(b.id);
    if (b.status === 'cancelado' || b.status === 'recusado') { c.canceled++; continue; }
    if (b.status === 'faltou') { c.missed++; continue; }
    c.sessions++;
    if (b.status === 'concluido') {
      c.done++;
      if (!c.lastSlot || b.slot > c.lastSlot) c.lastSlot = b.slot;
      if (!b.package_id && b.price != null) c.toReceive += Math.max(0, b.price - (paidBk.get(b.id) || 0));
    }
    if (b.status === 'pendente') c.pending++;
    if (b.status === 'pendente' || b.status === 'confirmado') {
      c.upcoming++;
      if (b.slot >= nowStr && (!c.nextSlot || b.slot < c.nextSlot)) c.nextSlot = b.slot;
    }
  }
  for (const pk of packages) {
    const c = get(pk);
    c.packagesTotal++;
    if (pk.status === 'ativo') c.packagesActive++;
    c.paidTotal += paidPk.get(pk.id) || 0;
    if ((pk.status === 'ativo' || pk.status === 'concluido') && pk.price != null) c.toReceive += Math.max(0, pk.price - (paidPk.get(pk.id) || 0));
  }
  // Contatos importados que ainda não têm atendimento aparecem como clientes "só cadastro"
  for (const ct of db.prepare(`SELECT * FROM contacts`).all()) {
    if (map.has(ct.key)) continue;
    const c = get(ct);
    c.contactOnly = true;
  }
  for (const n of db.prepare(`SELECT key, anamnese FROM client_notes WHERE anamnese IS NOT NULL`).all()) {
    const c = map.get(n.key);
    if (!c) continue;
    try { const a = JSON.parse(n.anamnese); if (DAY_RE.test(a.nascimento || '')) c.birthday = a.nascimento; } catch {}
  }
  for (const c of map.values()) {
    c.paidTotal = round2(c.paidTotal); c.toReceive = round2(c.toReceive);
    if (c.lastSlot) c.daysSince = Math.round((Date.parse(`${today}T12:00:00Z`) - Date.parse(`${c.lastSlot.slice(0, 10)}T12:00:00Z`)) / 86400000);
  }
  return [...map.values()];
}

// ---------- Migração: pagamentos antigos (pacote pago / avulso feito) viram lançamentos ----------
if (!db.prepare(`SELECT 1 FROM settings WHERE key = '_migr_payments'`).get()) {
  const localDay = (iso) => fmtDay(new Date(Date.parse(iso) - 3 * 3600 * 1000));
  const now = new Date().toISOString();
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const x of db.prepare(`SELECT * FROM packages WHERE paid = 1 AND price > 0`).all()) {
      qp.insert.run(x.paid_at || now, x.paid_at ? localDay(x.paid_at) : x.start_day, x.price, 'outro', null, x.id, clientKey(x.phone), x.name, 'Registrado antes dos pagamentos parciais');
    }
    for (const b of db.prepare(`SELECT * FROM bookings WHERE status = 'concluido' AND package_id IS NULL AND price > 0`).all()) {
      qp.insert.run(now, b.slot.slice(0, 10), b.price, 'outro', b.id, null, clientKey(b.phone), b.name, 'Registrado antes dos pagamentos parciais');
    }
    db.prepare(`INSERT INTO settings (key, value) VALUES ('_migr_payments', ?)`).run(now);
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
}

// ---------- Backup diário do banco (fica no volume de dados, guarda 14 dias) ----------
const BACKUP_DIR = path.join(DATA_DIR, 'backups');
function backupDaily() {
  try {
    fs.mkdirSync(BACKUP_DIR, { recursive: true });
    const file = path.join(BACKUP_DIR, `gabi-${fmtDay(nowLocal())}.db`);
    if (fs.existsSync(file)) return;
    db.exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`);
    const old = fs.readdirSync(BACKUP_DIR).filter((f) => /^gabi-\d{4}-\d{2}-\d{2}\.db$/.test(f)).sort().slice(0, -14);
    for (const f of old) fs.rmSync(path.join(BACKUP_DIR, f), { force: true });
    console.log(`[backup] ${path.basename(file)}`);
  } catch (e) { console.error('[backup] falhou:', e.message); }
}
setTimeout(backupDaily, 5000).unref();
setInterval(backupDaily, 3600 * 1000).unref();

// ---------- Sessão (cookie assinado com HMAC) ----------
const sign = (v) => crypto.createHmac('sha256', SESSION_SECRET).update(v).digest('base64url');
function makeSession() {
  const exp = Date.now() + 7 * 24 * 3600 * 1000;
  const payload = `admin.${exp}`;
  return `${payload}.${sign(payload)}`;
}
function validSession(token) {
  if (!token) return false;
  const i = token.lastIndexOf('.');
  if (i < 0) return false;
  const payload = token.slice(0, i);
  const sig = token.slice(i + 1);
  const expected = sign(payload);
  if (sig.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return false;
  const exp = Number(payload.split('.')[1]);
  return Number.isFinite(exp) && exp > Date.now();
}
function cookies(req) {
  const out = {};
  for (const part of (req.headers.cookie || '').split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k) out[k] = decodeURIComponent(v.join('='));
  }
  return out;
}
function passwordOk(given) {
  if (!ADMIN_PASSWORD || typeof given !== 'string') return false;
  const a = crypto.createHash('sha256').update(given).digest();
  const b = crypto.createHash('sha256').update(ADMIN_PASSWORD).digest();
  return crypto.timingSafeEqual(a, b);
}

// ---------- Limite simples por IP ----------
const hits = new Map();
function limited(key, max, windowMs) {
  const now = Date.now();
  const arr = (hits.get(key) || []).filter((t) => now - t < windowMs);
  arr.push(now);
  hits.set(key, arr);
  return arr.length > max;
}
setInterval(() => hits.clear(), 3600 * 1000).unref();

// ---------- HTTP ----------
function send(res, status, body, headers = {}) {
  const data = body === undefined ? '' : JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
  res.end(data);
}
function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > 20_000) { reject(new Error('too_large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); }
      catch { reject(new Error('bad_json')); }
    });
    req.on('error', reject);
  });
}

// ---------- Fotos do site (ficam no volume de dados, a Gabriela troca pelo painel) ----------
const PHOTO_SLOTS = ['retrato', 'atendimento'];
const PHOTO_DIR = path.join(DATA_DIR, 'fotos');
fs.mkdirSync(PHOTO_DIR, { recursive: true });
function sniffImage(buf) {
  if (buf.length > 12 && buf[0] === 0xff && buf[1] === 0xd8) return 'image/jpeg';
  if (buf.length > 12 && buf.subarray(1, 4).toString() === 'PNG') return 'image/png';
  if (buf.length > 12 && buf.subarray(0, 4).toString() === 'RIFF' && buf.subarray(8, 12).toString() === 'WEBP') return 'image/webp';
  return null;
}
function readRaw(req, max) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > max) { reject(new Error('too_large')); req.destroy(); return; } chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

// ---------- Preços por atendimento ----------
const getPrice = db.prepare(`SELECT price FROM prices WHERE service = ? AND plan = ?`);
const priceOf = (service, plan) => { const r = getPrice.get(service, plan); return r && r.price != null ? r.price : null; };
const pricesMap = () => {
  const out = {};
  for (const sv of SERVICES) out[sv.id] = { avulso: null, pacote4: null, pacote8: null };
  for (const r of db.prepare(`SELECT service, plan, price FROM prices`).all()) if (out[r.service]) out[r.service][r.plan] = r.price;
  return out;
};
const parseMoney = (v) => {
  if (v === null || v === undefined || String(v).trim() === '') return null;
  let t = String(v).trim().replace(/[^\d.,]/g, '');
  if (t.includes(',')) t = t.replace(/\./g, '').replace(',', '.');
  else if (/^\d{1,3}(\.\d{3})+$/.test(t)) t = t.replace(/\./g, ''); // "6.000" = seis mil
  const n = Number(t);
  return Number.isFinite(n) && n >= 0 && n < 100000 ? Math.round(n * 100) / 100 : NaN;
};
const productPublic = (r) => ({ id: r.id, name: r.name, category: r.category, description: r.description, price: r.price, stock: r.stock, photo: photoVersion(`p${r.id}`) });
const photoVersion = (slot) => { const f = path.join(PHOTO_DIR, slot); return fs.existsSync(f) ? Math.round(fs.statSync(f).mtimeMs) : 0; };
const slotOk = (slot) => PHOTO_SLOTS.includes(slot) || (/^p\d+$/.test(slot) && db.prepare(`SELECT 1 FROM products WHERE id = ?`).get(Number(slot.slice(1))));
const clean = (v, max) => (typeof v === 'string' ? v.trim().replace(/\s+/g, ' ').slice(0, max) : '');
const ipOf = (req) => (req.headers['x-real-ip'] || req.socket.remoteAddress || '').toString();

async function handle(req, res) {
  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname.replace(/\/+$/, '') || '/';
  const m = req.method;

  if (p === '/api/health') return send(res, 200, { ok: true });
  if (p === '/api/services' && m === 'GET') {
    const pm = pricesMap();
    return send(res, 200, { services: SERVICES.map((sv) => ({ ...sv, prices: pm[sv.id] })) });
  }
  if (p === '/api/products' && m === 'GET') {
    const rows = db.prepare(`SELECT * FROM products WHERE active = 1 ORDER BY category, name`).all();
    return send(res, 200, { categories: CATEGORIES, products: rows.map(productPublic) });
  }
  if (p === '/api/orders' && m === 'POST') {
    if (limited(`order:${ipOf(req)}`, 10, 3600 * 1000)) return send(res, 429, { error: 'Muitos pedidos seguidos. Tente de novo em uma hora ou chame no WhatsApp.' });
    const b = await readJson(req);
    if (b.website) return send(res, 201, { ok: true });
    const data = { name: clean(b.name, 80), phone: clean(b.phone, 30), delivery: b.delivery === 'entrega' ? 'entrega' : 'retirada', address: clean(b.address, 200), notes: clean(b.notes, 400) };
    const errors = {};
    if (data.name.length < 2) errors.name = 'Escreva seu nome.';
    if (data.phone.replace(/\D/g, '').length < 10) errors.phone = 'Informe um telefone com DDD.';
    if (data.delivery === 'entrega' && data.address.length < 5) errors.address = 'Informe o endereço de entrega.';
    const wanted = new Map();
    for (const it of Array.isArray(b.items) ? b.items.slice(0, 40) : []) {
      const id = Number(it.id), qty = Math.floor(Number(it.qty));
      if (Number.isInteger(id) && qty > 0) wanted.set(id, Math.min(99, (wanted.get(id) || 0) + qty));
    }
    if (!wanted.size) errors.items = 'A sacola está vazia.';
    if (Object.keys(errors).length) return send(res, 422, { errors });
    db.exec('BEGIN IMMEDIATE');
    try {
      const lines = [];
      let total = 0;
      for (const [id, qty] of wanted) {
        const pr = db.prepare(`SELECT * FROM products WHERE id = ? AND active = 1`).get(id);
        if (!pr) { db.exec('ROLLBACK'); return send(res, 409, { errors: { items: 'Um dos produtos não está mais disponível. Atualize a página.' } }); }
        if (pr.stock < qty) { db.exec('ROLLBACK'); return send(res, 409, { errors: { items: pr.stock > 0 ? `Só temos ${pr.stock} de "${pr.name}".` : `"${pr.name}" acabou.` } }); }
        lines.push({ id, name: pr.name, qty, price: pr.price });
        total += pr.price * qty;
      }
      for (const l of lines) db.prepare(`UPDATE products SET stock = stock - ? WHERE id = ?`).run(l.qty, l.id);
      const r = db.prepare(`INSERT INTO orders (created_at, name, phone, delivery, address, notes, items, total) VALUES (?,?,?,?,?,?,?,?)`)
        .run(new Date().toISOString(), data.name, data.phone, data.delivery, data.address, data.notes, JSON.stringify(lines), Math.round(total * 100) / 100);
      db.exec('COMMIT');
      return send(res, 201, { ok: true, id: Number(r.lastInsertRowid), total: Math.round(total * 100) / 100 });
    } catch (e) { db.exec('ROLLBACK'); throw e; }
  }
  const photoPublic = p.match(/^\/api\/fotos\/([a-z0-9]+)$/);
  if (photoPublic && m === 'GET') {
    const slot = photoPublic[1];
    const file = path.join(PHOTO_DIR, slot);
    if (!slotOk(slot) || !fs.existsSync(file)) return send(res, 404, { error: 'Sem foto.' });
    const buf = fs.readFileSync(file);
    res.writeHead(200, { 'Content-Type': sniffImage(buf) || 'application/octet-stream', 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff' });
    return res.end(buf);
  }
  if (p === '/api/fotos' && m === 'GET') {
    return send(res, 200, { fotos: Object.fromEntries(PHOTO_SLOTS.map((k) => [k, fs.existsSync(path.join(PHOTO_DIR, k)) ? fs.statSync(path.join(PHOTO_DIR, k)).mtimeMs : 0])) });
  }
  if (p === '/api/slots' && m === 'GET') {
    return send(res, 200, { slots: availableSlots(), today: fmtDay(nowLocal()), until: SCHEDULE.bookUntil });
  }

  if (p === '/api/bookings' && m === 'POST') {
    if (limited(`book:${ipOf(req)}`, 12, 3600 * 1000)) return send(res, 429, { error: 'Muitos pedidos seguidos. Tente de novo em uma hora ou chame no WhatsApp.' });
    const b = await readJson(req);
    if (b.website) return send(res, 201, { ok: true }); // campo-isca para robôs
    const plan = Object.hasOwn(PLANS, b.plan) ? b.plan : 'avulso';
    const need = PLANS[plan];
    const rawSlots = Array.isArray(b.slots) ? b.slots : [b.slot];
    const slots = [...new Set(rawSlots.map((x) => clean(x, 16)).filter(Boolean))].sort();
    const data = {
      name: clean(b.name, 80),
      phone: clean(b.phone, 30),
      service: clean(b.service, 40),
      address: clean(b.address, 200),
      forWhom: clean(b.forWhom, 80),
      notes: clean(b.notes, 600),
      plan,
    };
    const errors = {};
    if (data.name.length < 2) errors.name = 'Escreva seu nome.';
    if (data.phone.replace(/\D/g, '').length < 10) errors.phone = 'Informe um telefone com DDD.';
    if (!SERVICE_IDS.has(data.service)) errors.service = 'Escolha um atendimento.';
    if (data.address.length < 5) errors.address = 'Informe o endereço do atendimento.';
    const slotError = validateSlots(slots, need);
    if (slotError) errors.slot = slotError;
    if (Object.keys(errors).length) return send(res, 422, { errors });

    // Revalida dentro de uma transação para evitar dois pedidos no mesmo horário.
    db.exec('BEGIN IMMEDIATE');
    try {
      const busy = slots.find((s) => q.slotTaken.get(s));
      if (busy) { db.exec('ROLLBACK'); return send(res, 409, { errors: { slot: `O horário de ${busy.replace('T', ' às ')} acabou de ser reservado. Escolha outro.` } }); }
      const now = new Date().toISOString();
      let packageId = null;
      if (need > 1) {
        const startDay = slots[0].slice(0, 10);
        const r = q.insertPackage.run(now, data.name, data.phone, data.service, need, startDay, addDays(startDay, PACKAGE_WINDOW_DAYS - 1), data.address);
        packageId = Number(r.lastInsertRowid);
        const pp = priceOf(data.service, data.plan);
        if (pp != null) db.prepare(`UPDATE packages SET price = ? WHERE id = ?`).run(pp, packageId);
      }
      for (const s of slots) {
        const r = q.insert.run(now, data.name, data.phone, data.service, s, data.address, data.forWhom, data.notes, packageId);
        if (!packageId) { const sp = priceOf(data.service, 'avulso'); if (sp != null) db.prepare(`UPDATE bookings SET price = ? WHERE id = ?`).run(sp, Number(r.lastInsertRowid)); }
      }
      db.exec('COMMIT');
      return send(res, 201, { ok: true, packageId, slots });
    } catch (e) { db.exec('ROLLBACK'); throw e; }
  }

  // ----- Painel -----
  if (p === '/api/admin/login' && m === 'POST') {
    if (limited(`login:${ipOf(req)}`, 8, 15 * 60 * 1000)) return send(res, 429, { error: 'Muitas tentativas. Espere 15 minutos.' });
    const b = await readJson(req);
    if (!passwordOk(b.password)) return send(res, 401, { error: 'Senha incorreta.' });
    const flags = `HttpOnly; SameSite=Strict; Path=/; Max-Age=${7 * 24 * 3600}${COOKIE_SECURE ? '; Secure' : ''}`;
    return send(res, 200, { ok: true }, { 'Set-Cookie': `gabi_session=${makeSession()}; ${flags}` });
  }
  if (p === '/api/admin/logout' && m === 'POST') {
    return send(res, 200, { ok: true }, { 'Set-Cookie': 'gabi_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0' });
  }
  if (p.startsWith('/api/admin/')) {
    if (!validSession(cookies(req).gabi_session)) return send(res, 401, { error: 'Entre com a senha do painel.' });

    const photoAdmin = p.match(/^\/api\/admin\/fotos\/([a-z0-9]+)$/);
    if (photoAdmin) {
      const slot = photoAdmin[1];
      if (!slotOk(slot)) return send(res, 404, { error: 'Foto desconhecida.' });
      const file = path.join(PHOTO_DIR, slot);
      if (m === 'PUT') {
        let buf;
        try { buf = await readRaw(req, 3_000_000); } catch { return send(res, 413, { error: 'A foto passou de 3 MB.' }); }
        if (!sniffImage(buf)) return send(res, 422, { error: 'Envie uma foto JPG, PNG ou WebP.' });
        fs.writeFileSync(file, buf);
        return send(res, 200, { ok: true });
      }
      if (m === 'DELETE') { fs.rmSync(file, { force: true }); return send(res, 200, { ok: true }); }
    }

    if (p === '/api/admin/prices' && m === 'GET') return send(res, 200, { services: SERVICES.map((sv) => ({ id: sv.id, name: sv.name, group: sv.group, minutes: sv.minutes })), prices: pricesMap() });

    // Ajustes do negócio (nome na assinatura, CREFITO, Pix, meta, regras de falta e intervalo)
    if (p === '/api/admin/settings' && m === 'GET') return send(res, 200, { settings: settingsPublic(), methods: PAY_METHODS });
    if (p === '/api/admin/settings' && m === 'PUT') {
      const b = await readJson(req);
      const before = faltaConta();
      const errs = [];
      for (const [k, v] of Object.entries(b || {})) {
        if (!Object.hasOwn(SETTINGS_DEFAULT, k)) continue;
        if (k === 'meta') { const n = parseMoney(v); if (Number.isNaN(n)) { errs.push('Meta inválida.'); continue; } cfgSet(k, n == null ? '' : n); continue; }
        if (k === 'intervalo') { const n = Math.round(Number(v)); if (!(n >= 0 && n <= 180)) { errs.push('Intervalo entre 0 e 180 minutos.'); continue; } cfgSet(k, n); continue; }
        if (k === 'antecedencia') { const n = Math.round(Number(v)); if (!(n >= 0 && n <= 168)) { errs.push('Antecedência entre 0 e 168 horas.'); continue; } cfgSet(k, n); continue; }
        if (k === 'falta_conta') { cfgSet(k, v === true || v === '1' || v === 1 ? '1' : '0'); continue; }
        cfgSet(k, clean(String(v ?? ''), k === 'pix' ? 120 : 80));
      }
      if (errs.length) return send(res, 422, { error: errs[0] });
      if (before !== faltaConta()) for (const x of q.packages.all()) if (x.status === 'ativo' || x.status === 'concluido') syncPackage(x.id);
      return send(res, 200, { settings: settingsPublic() });
    }

    // Pagamentos: parcial ou total, de um pacote ou de um atendimento avulso
    if (p === '/api/admin/payments' && m === 'GET') {
      const sp = url.searchParams, where = [], args = [];
      const month = sp.get('month') || '';
      if (/^\d{4}-\d{2}$/.test(month)) { where.push('day >= ? AND day < ?'); args.push(`${month}-01`, `${month}-32`); }
      if (Number(sp.get('package'))) { where.push('package_id = ?'); args.push(Number(sp.get('package'))); }
      if (Number(sp.get('booking'))) { where.push('booking_id = ?'); args.push(Number(sp.get('booking'))); }
      const rows = db.prepare(`SELECT * FROM payments${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY day DESC, id DESC LIMIT 1000`).all(...args);
      return send(res, 200, { payments: rows, total: sumOf(rows) });
    }
    if (p === '/api/admin/payments' && m === 'POST') {
      const b = await readJson(req);
      const amount = parseMoney(b.amount), method = PAY_METHODS.includes(b.method) ? b.method : 'pix';
      const day = b.day ? clean(b.day, 10) : fmtDay(nowLocal());
      if (!DAY_RE.test(day)) return send(res, 422, { error: 'Data inválida.' });
      if (amount == null || Number.isNaN(amount) || amount <= 0) return send(res, 422, { error: 'Informe quanto recebeu.' });
      let pkg = null, bk = null;
      if (b.packageId) pkg = q.getPackage.get(Number(b.packageId));
      else if (b.bookingId) { bk = q.get.get(Number(b.bookingId)); if (bk?.package_id) { pkg = q.getPackage.get(bk.package_id); bk = null; } }
      if (!pkg && !bk) return send(res, 404, { error: 'Não achei o pacote ou atendimento desse pagamento.' });
      const owner = pkg || bk;
      let price = owner.price;
      if (b.price !== undefined && b.price !== null && b.price !== '') {
        const v = parseMoney(b.price);
        if (v == null || Number.isNaN(v)) return send(res, 422, { error: 'Valor total inválido.' });
        price = v;
      }
      const paidBefore = sumOf(pkg ? qp.byPkg.all(pkg.id) : qp.byBooking.all(bk.id));
      if (price != null && amount > round2(price - paidBefore) + 0.005) {
        const falta = Math.max(0, round2(price - paidBefore));
        return send(res, 422, { error: falta ? `Isso passa do que falta receber (R$ ${falta.toFixed(2).replace('.', ',')}).` : 'Isso já está todo pago.' });
      }
      const now = new Date().toISOString();
      db.exec('BEGIN IMMEDIATE');
      try {
        if (price !== owner.price) db.prepare(`UPDATE ${pkg ? 'packages' : 'bookings'} SET price = ?, updated_at = ? WHERE id = ?`).run(price, now, owner.id);
        const r = qp.insert.run(now, day, amount, method, bk ? bk.id : null, pkg ? pkg.id : null, clientKey(owner.phone), owner.name, clean(b.note, 120));
        if (pkg) syncPaid(pkg.id);
        db.exec('COMMIT');
        const pay = db.prepare(`SELECT * FROM payments WHERE id = ?`).get(Number(r.lastInsertRowid));
        return send(res, 201, { payment: pay, package: pkg ? packageSummary(q.getPackage.get(pkg.id)) : null, booking: bk ? withPackageInfo([q.get.get(bk.id)])[0] : null });
      } catch (e) { db.exec('ROLLBACK'); throw e; }
    }
    const paym = p.match(/^\/api\/admin\/payments\/(\d+)$/);
    if (paym && m === 'DELETE') {
      const pay = db.prepare(`SELECT * FROM payments WHERE id = ?`).get(Number(paym[1]));
      if (!pay) return send(res, 404, { error: 'Pagamento não encontrado.' });
      db.prepare(`DELETE FROM payments WHERE id = ?`).run(pay.id);
      if (pay.package_id) syncPaid(pay.package_id);
      return send(res, 200, { ok: true });
    }
    if (p === '/api/admin/prices' && m === 'PUT') {
      const b = await readJson(req);
      if (!SERVICE_IDS.has(b.service) || !Object.hasOwn(PLANS, b.plan)) return send(res, 422, { error: 'Atendimento ou plano inválido.' });
      const v = parseMoney(b.price);
      if (Number.isNaN(v)) return send(res, 422, { error: 'Valor inválido.' });
      db.prepare(`INSERT INTO prices (service, plan, price) VALUES (?,?,?) ON CONFLICT(service, plan) DO UPDATE SET price = excluded.price`).run(b.service, b.plan, v);
      return send(res, 200, { ok: true });
    }

    if (p === '/api/admin/products' && m === 'GET') {
      const rows = db.prepare(`SELECT * FROM products ORDER BY active DESC, category, name`).all();
      return send(res, 200, { categories: CATEGORIES, products: rows.map((r) => ({ ...productPublic(r), active: !!r.active, ml_url: r.ml_url || '', shopee_url: r.shopee_url || '' })) });
    }
    if (p === '/api/admin/products' && m === 'POST') {
      const b = await readJson(req);
      const price = parseMoney(b.price);
      if (clean(b.name, 90).length < 2 || price === null || Number.isNaN(price)) return send(res, 422, { error: 'Informe nome e preço do produto.' });
      const cat = CATEGORIES.some((c) => c.id === b.category) ? b.category : CATEGORIES[0].id;
      const r = db.prepare(`INSERT INTO products (created_at, name, category, description, price, stock, active) VALUES (?,?,?,?,?,?,1)`)
        .run(new Date().toISOString(), clean(b.name, 90), cat, clean(b.description, 400), price, Math.max(0, Math.floor(Number(b.stock) || 0)));
      return send(res, 201, { id: Number(r.lastInsertRowid) });
    }
    const prodM = p.match(/^\/api\/admin\/products\/(\d+)$/);
    if (prodM) {
      const id = Number(prodM[1]);
      const cur = db.prepare(`SELECT * FROM products WHERE id = ?`).get(id);
      if (!cur) return send(res, 404, { error: 'Produto não encontrado.' });
      if (m === 'DELETE') { db.prepare(`DELETE FROM products WHERE id = ?`).run(id); fs.rmSync(path.join(PHOTO_DIR, `p${id}`), { force: true }); return send(res, 200, { ok: true }); }
      if (m === 'PATCH') {
        const b = await readJson(req);
        const next = { ...cur };
        if (b.name !== undefined) { next.name = clean(b.name, 90); if (next.name.length < 2) return send(res, 422, { error: 'Nome muito curto.' }); }
        if (b.category !== undefined && CATEGORIES.some((c) => c.id === b.category)) next.category = b.category;
        if (b.description !== undefined) next.description = clean(b.description, 400);
        if (b.price !== undefined) { const v = parseMoney(b.price); if (v === null || Number.isNaN(v)) return send(res, 422, { error: 'Preço inválido.' }); next.price = v; }
        if (b.stock !== undefined) next.stock = Math.max(0, Math.floor(Number(b.stock) || 0));
        if (b.active !== undefined) next.active = b.active ? 1 : 0;
        if (b.ml_url !== undefined) next.ml_url = clean(b.ml_url, 300);
        if (b.shopee_url !== undefined) next.shopee_url = clean(b.shopee_url, 300);
        db.prepare(`UPDATE products SET name=?, category=?, description=?, price=?, stock=?, active=?, ml_url=?, shopee_url=? WHERE id=?`)
          .run(next.name, next.category, next.description, next.price, next.stock, next.active, next.ml_url, next.shopee_url, id);
        return send(res, 200, { ok: true });
      }
    }

    if (p === '/api/admin/orders' && m === 'GET') {
      const st = url.searchParams.get('status') || '';
      const term = fold(url.searchParams.get('q') || '');
      let rows = db.prepare(`SELECT * FROM orders ORDER BY id DESC`).all();
      const counts = {};
      for (const r of rows) counts[r.status] = (counts[r.status] || 0) + 1;
      if (st) rows = rows.filter((r) => st.split(',').includes(r.status));
      if (term) rows = rows.filter((r) => fold(`${r.name} ${r.phone}`).includes(term));
      return send(res, 200, { orders: rows.map((r) => ({ ...r, items: JSON.parse(r.items) })), counts });
    }
    const ordM = p.match(/^\/api\/admin\/orders\/(\d+)$/);
    if (ordM && m === 'PATCH') {
      const b = await readJson(req);
      const cur = db.prepare(`SELECT * FROM orders WHERE id = ?`).get(Number(ordM[1]));
      if (!cur) return send(res, 404, { error: 'Pedido não encontrado.' });
      if (!ORDER_STATUSES.includes(b.status)) return send(res, 422, { error: 'Situação inválida.' });
      db.exec('BEGIN IMMEDIATE');
      try {
        // Cancelar devolve os itens ao estoque; reabrir um cancelado tira de novo.
        const items = JSON.parse(cur.items);
        if (b.status === 'cancelado' && cur.status !== 'cancelado') for (const l of items) db.prepare(`UPDATE products SET stock = stock + ? WHERE id = ?`).run(l.qty, l.id);
        if (cur.status === 'cancelado' && b.status !== 'cancelado') for (const l of items) db.prepare(`UPDATE products SET stock = MAX(0, stock - ?) WHERE id = ?`).run(l.qty, l.id);
        db.prepare(`UPDATE orders SET status = ?, updated_at = ? WHERE id = ?`).run(b.status, new Date().toISOString(), cur.id);
        db.exec('COMMIT');
      } catch (e) { db.exec('ROLLBACK'); throw e; }
      return send(res, 200, { ok: true });
    }

    if (p === '/api/admin/me') return send(res, 200, { ok: true });

    if (p === '/api/admin/bookings' && m === 'GET') {
      const all = listBookings(url.searchParams);
      const limit = Math.min(Number(url.searchParams.get('limit')) || 500, 1000);
      const counts = {};
      for (const r of all) counts[r.status] = (counts[r.status] || 0) + 1;
      return send(res, 200, { bookings: withPackageInfo(all.slice(0, limit)), total: all.length, counts });
    }

    if (p === '/api/admin/clients' && m === 'GET') {
      const term = url.searchParams.get('q') || '';
      let list = buildClients().filter((c) => matchesQuery(c, term));
      const sort = url.searchParams.get('sort') || 'next';
      if (sort === 'name') list.sort((a, b) => fold(a.name).localeCompare(fold(b.name)));
      else if (sort === 'sessions') list.sort((a, b) => b.sessions - a.sessions || fold(a.name).localeCompare(fold(b.name)));
      else list.sort((a, b) => (a.nextSlot ? 0 : 1) - (b.nextSlot ? 0 : 1) || (a.nextSlot || '').localeCompare(b.nextSlot || '') || fold(a.name).localeCompare(fold(b.name)));
      return send(res, 200, { clients: list });
    }
    const cm = p.match(/^\/api\/admin\/clients\/(\d+)$/);
    if (cm && m === 'GET') {
      const client = buildClients().find((c) => c.key === cm[1]);
      if (!client) return send(res, 404, { error: 'Cliente não encontrado.' });
      const rows = q.list.all().filter((r) => clientKey(r.phone) === client.key).reverse();
      const pkgs = q.packages.all().filter((x) => clientKey(x.phone) === client.key).reverse().map(packageSummary);
      const note = db.prepare(`SELECT notes, anamnese FROM client_notes WHERE key = ?`).get(client.key);
      let anamnese = null; try { anamnese = note?.anamnese ? JSON.parse(note.anamnese) : null; } catch {}
      return send(res, 200, { client, bookings: withPackageInfo(rows), packages: pkgs, notes: note ? note.notes : '', anamnese });
    }
    // Financeiro: dinheiro entra quando um pagamento é registrado (Pix, dinheiro, cartão…), parcial ou total.
    if (p === '/api/admin/finance' && m === 'GET') {
      const month = /^\d{4}-\d{2}$/.test(url.searchParams.get('month') || '') ? url.searchParams.get('month') : fmtDay(nowLocal()).slice(0, 7);
      const today = fmtDay(nowLocal());
      const pays = db.prepare(`SELECT * FROM payments`).all();
      const exps = db.prepare(`SELECT * FROM expenses`).all();
      const bookings = q.list.all(), pkgs = q.packages.all();
      const pkById = new Map(pkgs.map((x) => [x.id, x])), bkById = new Map(bookings.map((b) => [b.id, b]));
      const paidBk = new Map(), paidPk = new Map();
      for (const x of pays) {
        if (x.package_id) paidPk.set(x.package_id, (paidPk.get(x.package_id) || 0) + x.amount);
        else if (x.booking_id) paidBk.set(x.booking_id, (paidBk.get(x.booking_id) || 0) + x.amount);
      }
      const months = [];
      for (let i = 5; i >= 0; i--) { const d = new Date(`${month}-15T12:00:00Z`); d.setUTCMonth(d.getUTCMonth() - i); months.push(fmtDay(d).slice(0, 7)); }
      const calc = (mo) => {
        const pm = pays.filter((x) => x.day.slice(0, 7) === mo);
        const received = sumOf(pm), pacotes = sumOf(pm.filter((x) => x.package_id));
        const expenses = round2(exps.filter((e) => e.day.slice(0, 7) === mo).reduce((t, e) => t + e.amount, 0));
        return { month: mo, received, pacotes, avulsos: round2(received - pacotes), expenses, profit: round2(received - expenses) };
      };
      const cur = calc(month);
      const pm = pays.filter((x) => x.day.slice(0, 7) === month);
      const byMethod = {};
      for (const x of pm) byMethod[x.method] = round2((byMethod[x.method] || 0) + x.amount);
      const byService = {};
      for (const x of pm) {
        const o = x.package_id ? pkById.get(x.package_id) : bkById.get(x.booking_id);
        const k = (byService[o?.service || 'outro'] ||= { service: o?.service || 'outro', total: 0, count: 0 });
        k.total = round2(k.total + x.amount); k.count++;
      }
      const inMonth = bookings.filter((b) => b.slot.slice(0, 7) === month);
      const done = inMonth.filter((b) => b.status === 'concluido');
      const missed = inMonth.filter((b) => b.status === 'faltou').length, canceled = inMonth.filter((b) => b.status === 'cancelado').length;
      // Valor do que foi atendido no mês (sessão de pacote vale o pacote dividido pelas sessões)
      let produced = 0, priced = 0;
      for (const b of done) {
        const pk = b.package_id ? pkById.get(b.package_id) : null;
        const v = pk ? (pk.price != null ? pk.price / pk.sessions : null) : b.price;
        if (v != null) { produced += v; priced++; }
      }
      const upcoming = inMonth.filter((b) => (b.status === 'confirmado' || b.status === 'pendente') && b.slot.slice(0, 10) >= today);
      const scheduledValue = round2(upcoming.filter((b) => !b.package_id && b.price != null).reduce((t, b) => t + Math.max(0, b.price - (paidBk.get(b.id) || 0)), 0));
      const toReceiveList = [];
      for (const x of pkgs) {
        if (!(x.status === 'ativo' || x.status === 'concluido') || x.price == null) continue;
        const bal = round2(x.price - (paidPk.get(x.id) || 0));
        if (bal > 0.005) toReceiveList.push({ kind: 'pacote', id: x.id, name: x.name, phone: x.phone, service: x.service, price: x.price, paid: round2(paidPk.get(x.id) || 0), balance: bal, day: x.start_day, sessions: x.sessions, status: x.status });
      }
      for (const b of bookings) {
        if (b.package_id || b.status !== 'concluido' || b.price == null) continue;
        const bal = round2(b.price - (paidBk.get(b.id) || 0));
        if (bal > 0.005) toReceiveList.push({ kind: 'avulso', id: b.id, name: b.name, phone: b.phone, service: b.service, price: b.price, paid: round2(paidBk.get(b.id) || 0), balance: bal, day: b.slot.slice(0, 10), slot: b.slot });
      }
      toReceiveList.sort((a, b) => a.day.localeCompare(b.day));
      const noPrice = bookings.filter((b) => !b.package_id && b.status === 'concluido' && b.price == null).length + pkgs.filter((x) => (x.status === 'ativo' || x.status === 'concluido') && x.price == null).length;
      const metaN = Number(cfg('meta')), meta = metaN > 0 ? metaN : null;
      const expByCat = {};
      for (const e of exps.filter((e) => e.day.slice(0, 7) === month)) expByCat[e.category] = round2((expByCat[e.category] || 0) + e.amount);
      return send(res, 200, {
        ...cur, byMethod, byService: Object.values(byService).sort((a, b) => b.total - a.total), paymentsCount: pm.length,
        sessionsDone: done.length, missed, canceled, missRate: done.length + missed ? Math.round((missed / (done.length + missed)) * 100) : 0,
        produced: round2(produced), ticket: priced ? round2(produced / priced) : null, scheduledValue, upcomingCount: upcoming.length,
        toReceive: round2(toReceiveList.reduce((t, x) => t + x.balance, 0)), toReceiveList, noPrice,
        meta, metaPct: meta ? Math.round((cur.received / meta) * 100) : null, isCurrent: month === today.slice(0, 7),
        expensesByCategory: expByCat, history: months.map(calc),
      });
    }
    if (p === '/api/admin/expenses' && m === 'GET') {
      const month = url.searchParams.get('month') || '';
      const rows = /^\d{4}-\d{2}$/.test(month) ? db.prepare(`SELECT * FROM expenses WHERE day >= ? AND day < ? ORDER BY day DESC, id DESC`).all(`${month}-01`, `${month}-32`) : db.prepare(`SELECT * FROM expenses ORDER BY day DESC, id DESC LIMIT 200`).all();
      return send(res, 200, { expenses: rows });
    }
    if (p === '/api/admin/expenses' && m === 'POST') {
      const b = await readJson(req);
      const day = clean(b.day, 10), description = clean(b.description, 120), category = clean(b.category, 30) || 'outros', amount = parseMoney(b.amount);
      if (!DAY_RE.test(day)) return send(res, 422, { error: 'Data inválida.' });
      if (description.length < 2) return send(res, 422, { error: 'Descreva o gasto.' });
      if (amount == null || Number.isNaN(amount) || amount <= 0) return send(res, 422, { error: 'Valor inválido.' });
      const r = db.prepare(`INSERT INTO expenses (created_at, day, description, category, amount) VALUES (?,?,?,?,?)`).run(new Date().toISOString(), day, description, category, amount);
      return send(res, 201, { expense: db.prepare(`SELECT * FROM expenses WHERE id = ?`).get(Number(r.lastInsertRowid)) });
    }
    const em = p.match(/^\/api\/admin\/expenses\/(\d+)$/);
    if (em && m === 'DELETE') { db.prepare(`DELETE FROM expenses WHERE id = ?`).run(Number(em[1])); return send(res, 200, { ok: true }); }

    // Link de anamnese para a cliente preencher sem login: token aleatório, guardado só o hash, 7 dias, uso único
    const flm = p.match(/^\/api\/admin\/clients\/(\d+)\/form-link$/);
    if (flm && m === 'POST') {
      const key = flm[1];
      const client = buildClients().find((c) => c.key === key);
      if (!client) return send(res, 404, { error: 'Cliente não encontrada.' });
      const token = crypto.randomBytes(24).toString('base64url');
      const now = new Date(), expires = new Date(now.getTime() + FORM_DAYS * 86400000).toISOString();
      db.prepare(`DELETE FROM form_links WHERE key = ? AND used_at IS NULL`).run(key);
      db.prepare(`DELETE FROM form_links WHERE expires_at < ?`).run(now.toISOString());
      db.prepare(`INSERT INTO form_links (token_hash, key, created_at, expires_at) VALUES (?,?,?,?)`).run(hashToken(token), key, now.toISOString(), expires);
      return send(res, 201, { token, expiresAt: expires });
    }
    const fm = p.match(/^\/api\/admin\/forms\/([A-Za-z0-9_-]{20,64})$/);
    if (fm) {
      const link = db.prepare(`SELECT * FROM form_links WHERE token_hash = ?`).get(hashToken(fm[1]));
      if (!link || link.expires_at < new Date().toISOString()) return send(res, 404, { error: 'Esse link expirou. Peça um novo para a Gabriela.' });
      if (link.used_at) return send(res, 410, { error: 'Essa ficha já foi enviada. Obrigada!' });
      const client = buildClients().find((c) => c.key === link.key);
      if (!client) return send(res, 404, { error: 'Esse link expirou. Peça um novo para a Gabriela.' });
      // Só o primeiro nome: nada da ficha atual sai pelo link
      if (m === 'GET') return send(res, 200, { firstName: firstName(client.name), expiresAt: link.expires_at, profissional: cfg('nome') });
      if (m === 'POST') {
        const b = await readJson(req);
        const novo = cleanAnamnese(b.anamnese);
        for (const k of ['pressao', 'conduta', 'observacoes']) delete novo[k]; // campos da avaliação dela
        if (!Object.keys(novo).length) return send(res, 422, { error: 'Preencha pelo menos um campo.' });
        const now = new Date().toISOString();
        db.exec('BEGIN IMMEDIATE');
        try {
          const old = db.prepare(`SELECT anamnese FROM client_notes WHERE key = ?`).get(link.key);
          let atual = {}; try { atual = old?.anamnese ? JSON.parse(old.anamnese) : {}; } catch {}
          for (const [k, v] of Object.entries(novo)) if (!(v === '' || v === null || (Array.isArray(v) && !v.length))) atual[k] = v;
          atual.atualizado_em = now; atual.preenchida_pela_cliente_em = now;
          db.prepare(`INSERT INTO client_notes (key, notes, anamnese, updated_at) VALUES (?,'',?,?) ON CONFLICT(key) DO UPDATE SET anamnese = excluded.anamnese, updated_at = excluded.updated_at`).run(link.key, JSON.stringify(atual), now);
          db.prepare(`UPDATE form_links SET used_at = ? WHERE token_hash = ?`).run(now, link.token_hash);
          db.exec('COMMIT');
        } catch (e) { db.exec('ROLLBACK'); throw e; }
        return send(res, 200, { ok: true });
      }
    }

    // Importar contatos (vCard da agenda do celular): cadastra quem ainda não é cliente, pulando telefone repetido
    if (p === '/api/admin/clients/import' && m === 'POST') {
      const b = await readJson(req);
      const list = Array.isArray(b.contacts) ? b.contacts.slice(0, 100) : [];
      if (!list.length) return send(res, 422, { error: 'Nenhum contato para importar.' });
      const known = new Set(buildClients().map((c) => c.key));
      const now = new Date().toISOString();
      let added = 0, skipped = 0, invalid = 0;
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const x of list) {
          const name = clean(x?.name, 80), phone = clean(x?.phone, 30), address = clean(x?.address, 200);
          if (name.length < 2 || digits(phone).length < 10) { invalid++; continue; }
          const key = clientKey(phone);
          if (known.has(key)) { skipped++; continue; }
          db.prepare(`INSERT INTO contacts (key, name, phone, address, created_at) VALUES (?,?,?,?,?)`).run(key, name, phone, address, now);
          known.add(key); added++;
        }
        db.exec('COMMIT');
      } catch (e) { db.exec('ROLLBACK'); throw e; }
      return send(res, 200, { added, skipped, invalid });
    }

    // Editar a cliente: muda nome, telefone e endereço em todos os atendimentos e pacotes dela
    const cpm = p.match(/^\/api\/admin\/clients\/(\d+)$/);
    if (cpm && m === 'PATCH') {
      const b = await readJson(req);
      const key = cpm[1];
      const rows = q.list.all().filter((r) => clientKey(r.phone) === key), pk = q.packages.all().filter((x) => clientKey(x.phone) === key);
      const ct = db.prepare(`SELECT * FROM contacts WHERE key = ?`).get(key);
      if (!rows.length && !pk.length && !ct) return send(res, 404, { error: 'Cliente não encontrada.' });
      const name = b.name !== undefined ? clean(b.name, 80) : null, phone = b.phone !== undefined ? clean(b.phone, 30) : null, address = b.address !== undefined ? clean(b.address, 200) : null;
      if (name !== null && name.length < 2) return send(res, 422, { error: 'Escreva o nome.' });
      if (phone !== null && phone.replace(/\D/g, '').length < 10) return send(res, 422, { error: 'Informe um telefone com DDD.' });
      const now = new Date().toISOString();
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const r of rows) db.prepare(`UPDATE bookings SET name = ?, phone = ?, address = ?, updated_at = ? WHERE id = ?`).run(name ?? r.name, phone ?? r.phone, address ?? r.address, now, r.id);
        for (const x of pk) db.prepare(`UPDATE packages SET name = ?, phone = ?, address = ?, updated_at = ? WHERE id = ?`).run(name ?? x.name, phone ?? x.phone, address ?? x.address, now, x.id);
        if (phone && clientKey(phone) !== key) db.prepare(`UPDATE OR REPLACE client_notes SET key = ? WHERE key = ?`).run(clientKey(phone), key);
        if (ct) db.prepare(`UPDATE OR REPLACE contacts SET key = ?, name = ?, phone = ?, address = ? WHERE key = ?`).run(phone ? clientKey(phone) : key, name ?? ct.name, phone ?? ct.phone, address ?? ct.address, key);
        if (name !== null || phone !== null) {
          for (const r of rows) db.prepare(`UPDATE payments SET client_key = ?, name = ? WHERE booking_id = ?`).run(clientKey(phone ?? r.phone), name ?? r.name, r.id);
          for (const x of pk) db.prepare(`UPDATE payments SET client_key = ?, name = ? WHERE package_id = ?`).run(clientKey(phone ?? x.phone), name ?? x.name, x.id);
        }
        if (b.anamnese !== undefined) {
          const an = cleanAnamnese(b.anamnese);
          an.atualizado_em = now;
          db.prepare(`INSERT INTO client_notes (key, notes, anamnese, updated_at) VALUES (?,'',?,?) ON CONFLICT(key) DO UPDATE SET anamnese = excluded.anamnese, updated_at = excluded.updated_at`).run(phone ? clientKey(phone) : key, JSON.stringify(an), now);
        }
        if (b.notes !== undefined) db.prepare(`INSERT INTO client_notes (key, notes, updated_at) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET notes = excluded.notes, updated_at = excluded.updated_at`).run(phone ? clientKey(phone) : key, String(b.notes).slice(0, 4000), now);
        db.exec('COMMIT');
      } catch (e) { db.exec('ROLLBACK'); throw e; }
      return send(res, 200, { ok: true, key: phone ? clientKey(phone) : key });
    }
    // Excluir a cliente: apaga atendimentos, pacotes e anotações dela
    if (cpm && m === 'DELETE') {
      const key = cpm[1];
      const ids = q.list.all().filter((r) => clientKey(r.phone) === key).map((r) => r.id), pk = q.packages.all().filter((x) => clientKey(x.phone) === key).map((x) => x.id);
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const id of ids) { db.prepare(`DELETE FROM payments WHERE booking_id = ?`).run(id); db.prepare(`DELETE FROM bookings WHERE id = ?`).run(id); }
        for (const id of pk) { db.prepare(`DELETE FROM payments WHERE package_id = ?`).run(id); db.prepare(`DELETE FROM packages WHERE id = ?`).run(id); }
        db.prepare(`DELETE FROM client_notes WHERE key = ?`).run(key);
        db.prepare(`DELETE FROM contacts WHERE key = ?`).run(key);
        db.exec('COMMIT');
      } catch (e) { db.exec('ROLLBACK'); throw e; }
      return send(res, 200, { ok: true, bookings: ids.length, packages: pk.length });
    }
    // Excluir um atendimento (some do histórico; para só liberar o horário, use cancelar)
    const bdm = p.match(/^\/api\/admin\/bookings\/(\d+)$/);
    if (bdm && m === 'DELETE') {
      const row = q.get.get(Number(bdm[1]));
      if (!row) return send(res, 404, { error: 'Atendimento não encontrado.' });
      db.exec('BEGIN IMMEDIATE');
      try {
        db.prepare(`DELETE FROM payments WHERE booking_id = ?`).run(row.id);
        db.prepare(`DELETE FROM bookings WHERE id = ?`).run(row.id);
        if (row.package_id) syncPackage(row.package_id);
        db.exec('COMMIT');
      } catch (e) { db.exec('ROLLBACK'); throw e; }
      return send(res, 200, { ok: true });
    }
    // Excluir um pacote com as sessões dele
    const pdm = p.match(/^\/api\/admin\/packages\/(\d+)$/);
    if (pdm && m === 'DELETE') {
      const pkg = q.getPackage.get(Number(pdm[1]));
      if (!pkg) return send(res, 404, { error: 'Pacote não encontrado.' });
      db.exec('BEGIN IMMEDIATE');
      try { db.prepare(`DELETE FROM payments WHERE package_id = ?`).run(pkg.id); db.prepare(`DELETE FROM bookings WHERE package_id = ?`).run(pkg.id); db.prepare(`DELETE FROM packages WHERE id = ?`).run(pkg.id); db.exec('COMMIT'); }
      catch (e) { db.exec('ROLLBACK'); throw e; }
      return send(res, 200, { ok: true });
    }

    // Horários de um dia para quem agenda pelo painel/app: grade padrão, ocupados (com até que horas), folga
    // e quais horários da grade batem com outro atendimento (considerando a duração e o intervalo de deslocamento).
    if (p === '/api/admin/day-slots' && m === 'GET') {
      const day = url.searchParams.get('day') || '';
      if (!DAY_RE.test(day)) return send(res, 422, { error: 'Data inválida.' });
      const service = SERVICE_IDS.has(url.searchParams.get('service')) ? url.searchParams.get('service') : null;
      const exclude = (url.searchParams.get('exclude') || '').split(',').map(Number).filter(Boolean);
      const wd = new Date(`${day}T12:00:00Z`).getUTCDay(), hours = SCHEDULE.days[wd];
      const times = [];
      if (hours) for (let mm = toMin(hours[0]); mm + 60 <= toMin(hours[1]); mm += SCHEDULE.stepMinutes) times.push(`${pad(Math.floor(mm / 60))}:${pad(mm % 60)}`);
      const taken = db.prepare(`SELECT id, slot, name, service FROM bookings WHERE slot >= ? AND slot < ? AND status IN ('pendente','confirmado') ORDER BY slot`).all(day, addDays(day, 1))
        .filter((r) => !exclude.includes(r.id)).map((r) => ({ id: r.id, time: r.slot.slice(11), until: hhmm(slotMin(r.slot) + durOf(r.service)), name: r.name }));
      const conflicts = {};
      for (const t of times) { const c = conflictFor(`${day}T${t}`, service ? durOf(service) : 60, exclude); if (c) conflicts[t] = { name: c.name, exact: c.exact, gap: c.gap, slot: c.slot, until: c.until }; }
      const block = q.blocks.all(day).find((x) => x.day === day) || null;
      return send(res, 200, { day, times, taken, conflicts, blocked: block, open: Boolean(hours), buffer: intervalo(), minutes: service ? durOf(service) : 60 });
    }

    // Agendar pelo painel/app: já entra confirmado. Pode criar avulso, criar pacote ou encaixar sessões num pacote.
    // Horário que encosta em outro atendimento volta 409 com "forcar"; o app pergunta e reenvia com force.
    if (p === '/api/admin/bookings' && m === 'POST') {
      const b = await readJson(req);
      const slots = [...new Set((Array.isArray(b.slots) ? b.slots : [b.slot]).map((x) => clean(x, 16)).filter(Boolean))].sort();
      if (!slots.length) return send(res, 422, { error: 'Escolha pelo menos um dia e horário.' });
      if (slots.length > 30) return send(res, 422, { error: 'Sessões demais de uma vez.' });
      if (!slots.every((x) => /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(x))) return send(res, 422, { error: 'Horário inválido.' });
      let pkg = null;
      if (b.packageId) {
        pkg = q.getPackage.get(Number(b.packageId));
        if (!pkg) return send(res, 404, { error: 'Pacote não encontrado.' });
        if (['cancelado', 'recusado'].includes(pkg.status)) return send(res, 409, { error: 'Esse pacote foi encerrado.' });
        const u = pkgUsage(q.packageSessions.all(pkg.id));
        if (u.occupied + slots.length > pkg.sessions) return send(res, 409, { error: `Esse pacote só tem mais ${Math.max(0, pkg.sessions - u.occupied)} sessão(ões) para agendar.` });
      }
      const data = pkg ? { name: pkg.name, phone: pkg.phone, service: pkg.service, address: pkg.address } : { name: clean(b.name, 80), phone: clean(b.phone, 30), service: clean(b.service, 40), address: clean(b.address, 200) };
      const forWhom = clean(b.forWhom, 80), notes = clean(b.notes, 600);
      const sessions = pkg ? pkg.sessions : Math.max(1, Math.min(30, Math.floor(Number(b.sessions) || 1)));
      if (!pkg) {
        if (data.name.length < 2) return send(res, 422, { error: 'Escreva o nome da cliente.' });
        if (data.phone.replace(/\D/g, '').length < 10) return send(res, 422, { error: 'Informe um telefone com DDD.' });
        if (!SERVICE_IDS.has(data.service)) return send(res, 422, { error: 'Escolha o atendimento.' });
        if (sessions > 1 && slots.length > sessions) return send(res, 422, { error: `O pacote tem ${sessions} sessões.` });
      }
      const price = pkg ? null : b.price != null && b.price !== '' ? parseMoney(b.price) : priceOf(data.service, sessions > 1 ? `pacote${sessions}` : 'avulso');
      if (Number.isNaN(price)) return send(res, 422, { error: 'Valor inválido.' });
      // Pagamento já recebido na hora de agendar (pacote novo ou um avulso)
      const pay = b.payment && b.payment.amount ? { amount: parseMoney(b.payment.amount), method: PAY_METHODS.includes(b.payment.method) ? b.payment.method : 'pix' } : null;
      if (pay && (pay.amount == null || Number.isNaN(pay.amount) || pay.amount <= 0)) return send(res, 422, { error: 'Valor recebido inválido.' });
      if (pay && pkg) return send(res, 422, { error: 'Registre o pagamento pelo pacote.' });
      if (pay && sessions === 1 && slots.length > 1) return send(res, 422, { error: 'Registre o pagamento em cada atendimento.' });
      if (pay && price != null && pay.amount > price + 0.005) return send(res, 422, { error: 'O valor recebido passa do valor combinado.' });
      // Histórico: com "done", as sessões com horário já passado entram como feitas (consomem o pacote) e não disputam horário
      const nl = nowLocal(), agora = `${fmtDay(nl)}T${pad(nl.getUTCHours())}:${pad(nl.getUTCMinutes())}`;
      const feita = (x) => Boolean(b.done) && x < agora;
      if (pay && b.payment.day !== undefined && b.payment.day !== '') {
        pay.day = clean(b.payment.day, 10);
        if (!DAY_RE.test(pay.day) || pay.day > fmtDay(nl)) return send(res, 422, { error: 'Data do pagamento inválida.' });
      }
      db.exec('BEGIN IMMEDIATE');
      try {
        const extra = [];
        for (const x of slots) {
          if (feita(x)) continue;
          const c = conflictFor(x, durOf(data.service), [], extra);
          if (c && (c.exact || !b.force)) { db.exec('ROLLBACK'); return send(res, 409, { error: conflictMsg(c), conflito: { ...c, novo: x }, forcar: !c.exact }); }
          extra.push({ slot: x, service: data.service, name: data.name });
        }
        const now = new Date().toISOString();
        let packageId = pkg ? pkg.id : null;
        if (!pkg && sessions > 1) {
          const start = slots[0].slice(0, 10), last = slots[slots.length - 1].slice(0, 10);
          const end = addDays(start, PACKAGE_WINDOW_DAYS - 1) > last ? addDays(start, PACKAGE_WINDOW_DAYS - 1) : last;
          const r = q.insertPackage.run(now, data.name, data.phone, data.service, sessions, start, end, data.address);
          packageId = Number(r.lastInsertRowid);
          db.prepare(`UPDATE packages SET status = 'ativo', price = ?, updated_at = ? WHERE id = ?`).run(price, now, packageId);
        }
        if (pkg) {
          const last = slots[slots.length - 1].slice(0, 10);
          if (last > pkg.end_day) db.prepare(`UPDATE packages SET end_day = ?, updated_at = ? WHERE id = ?`).run(last, now, pkg.id);
          if (pkg.status === 'pendente') db.prepare(`UPDATE packages SET status = 'ativo', updated_at = ? WHERE id = ?`).run(now, pkg.id);
          if (pkg.status === 'concluido') db.prepare(`UPDATE packages SET status = 'ativo', updated_at = ? WHERE id = ?`).run(now, pkg.id);
        }
        const ids = [];
        for (const x of slots) {
          const r = q.insert.run(now, data.name, data.phone, data.service, x, data.address, forWhom, notes, packageId);
          const id = Number(r.lastInsertRowid); ids.push(id);
          db.prepare(`UPDATE bookings SET status = ?, updated_at = ? WHERE id = ?`).run(feita(x) ? 'concluido' : 'confirmado', now, id);
          if (!packageId && price != null) db.prepare(`UPDATE bookings SET price = ? WHERE id = ?`).run(price, id);
        }
        if (pay) {
          qp.insert.run(now, pay.day || fmtDay(nowLocal()), pay.amount, pay.method, packageId ? null : ids[0], packageId, clientKey(data.phone), data.name, '');
          if (packageId) syncPaid(packageId);
        }
        if (packageId) syncPackage(packageId, now);
        db.exec('COMMIT');
        return send(res, 201, { ok: true, packageId, bookings: withPackageInfo(ids.map((id) => q.get.get(id))), package: packageId ? packageSummary(q.getPackage.get(packageId)) : null });
      } catch (e) { db.exec('ROLLBACK'); throw e; }
    }

    // Editar um atendimento: detalhes, valor, evolução, horário (remarcar) e situação, tudo numa chamada só.
    const bm = p.match(/^\/api\/admin\/bookings\/(\d+)$/);
    if (bm && m === 'PATCH') {
      const b = await readJson(req);
      const row = q.get.get(Number(bm[1]));
      if (!row) return send(res, 404, { error: 'Atendimento não encontrado.' });
      const set = {};
      if (b.service !== undefined) { if (!SERVICE_IDS.has(b.service)) return send(res, 422, { error: 'Escolha o atendimento.' }); set.service = b.service; }
      if (b.address !== undefined) set.address = clean(b.address, 200);
      if (b.forWhom !== undefined) set.for_whom = clean(b.forWhom, 80);
      if (b.notes !== undefined) set.notes = clean(b.notes, 600);
      if (b.evolution !== undefined) set.evolution = String(b.evolution ?? '').trim().slice(0, 4000);
      for (const [k, col] of [['painBefore', 'pain_before'], ['painAfter', 'pain_after']]) {
        if (b[k] === undefined) continue;
        const v = b[k] === null || b[k] === '' ? null : Math.round(Number(b[k]));
        if (v !== null && !(v >= 0 && v <= 10)) return send(res, 422, { error: 'A dor vai de 0 a 10.' });
        set[col] = v;
      }
      if (b.price !== undefined && !row.package_id) {
        const v = parseMoney(b.price);
        if (Number.isNaN(v)) return send(res, 422, { error: 'Valor inválido.' });
        set.price = v;
      }
      let slot = row.slot;
      if (b.slot !== undefined) {
        slot = clean(b.slot, 16);
        if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(slot)) return send(res, 422, { error: 'Horário inválido.' });
        if (slot !== row.slot) set.slot = slot;
      }
      let status = row.status;
      if (b.status !== undefined) {
        if (!STATUSES.includes(b.status)) return send(res, 422, { error: 'Status inválido.' });
        status = b.status;
        if (status !== row.status) set.status = status;
      }
      // Quem volta a ocupar a agenda (ou muda de horário/atendimento) não pode bater com outro atendimento
      if (BLOCKING.includes(status) && (set.slot || !BLOCKING.includes(row.status) || (set.service && set.service !== row.service))) {
        const c = conflictFor(slot, durOf(set.service || row.service), [row.id]);
        if (c && (c.exact || !b.force)) return send(res, 409, { error: conflictMsg(c), conflito: c, forcar: !c.exact });
      }
      // Pacote: não dá para reativar sessão se o pacote já está cheio
      if (row.package_id && set.status && !['cancelado', 'recusado'].includes(status) && ['cancelado', 'recusado'].includes(row.status)) {
        const pk = q.getPackage.get(row.package_id), u = pkgUsage(q.packageSessions.all(pk.id));
        if (u.occupied >= pk.sessions) return send(res, 409, { error: `O pacote já tem as ${pk.sessions} sessões marcadas ou feitas.` });
      }
      if (!Object.keys(set).length) return send(res, 200, { booking: withPackageInfo([row])[0] });
      const now = new Date().toISOString();
      set.updated_at = now;
      db.exec('BEGIN IMMEDIATE');
      try {
        const cols = Object.keys(set);
        db.prepare(`UPDATE bookings SET ${cols.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`).run(...cols.map((k) => set[k]), row.id);
        if (row.package_id) {
          const pk = q.getPackage.get(row.package_id);
          if (set.slot && slot.slice(0, 10) > pk.end_day) db.prepare(`UPDATE packages SET end_day = ?, updated_at = ? WHERE id = ?`).run(slot.slice(0, 10), now, pk.id);
          if (set.status) syncPackage(pk.id, now);
        }
        db.exec('COMMIT');
      } catch (e) { db.exec('ROLLBACK'); throw e; }
      return send(res, 200, { booking: withPackageInfo([q.get.get(row.id)])[0] });
    }

    if (p === '/api/admin/packages' && m === 'GET') {
      const sp = url.searchParams;
      const all = q.packages.all().map(packageSummary);
      const money = all.filter((x) => (x.status === 'ativo' || x.status === 'concluido') && !x.paid);
      const summary = {
        active: all.filter((x) => x.status === 'ativo').length,
        pending: all.filter((x) => x.status === 'pendente').length,
        toReceive: round2(money.reduce((t, x) => t + (x.balance || 0), 0)),
        noPrice: money.filter((x) => x.price == null).length,
        endingSoon: all.filter((x) => x.status === 'ativo' && x.daysLeft <= 7).length,
        expired: all.filter((x) => x.status === 'ativo' && x.expired && x.remaining > 0).length,
      };
      let rows = all;
      const st = sp.get('status');
      if (st === 'encerrados') rows = rows.filter((x) => ['concluido', 'cancelado', 'recusado'].includes(x.status));
      else if (PACKAGE_STATUSES.includes(st)) rows = rows.filter((x) => x.status === st);
      const paid = sp.get('paid');
      if (paid === '1') rows = rows.filter((x) => x.paid);
      if (paid === '0') rows = rows.filter((x) => !x.paid && (x.status === 'ativo' || x.status === 'concluido'));
      const ending = Number(sp.get('ending'));
      if (ending) rows = rows.filter((x) => x.status === 'ativo' && x.daysLeft <= ending);
      const client = sp.get('client');
      if (client) rows = rows.filter((x) => clientKey(x.phone) === client);
      const term = sp.get('q');
      if (term) rows = rows.filter((x) => matchesQuery(x, term));
      const open = st === 'ativo' || st === 'pendente';
      rows.sort((a, b) => (open ? a.end_day.localeCompare(b.end_day) : b.id - a.id));
      return send(res, 200, { packages: rows, summary });
    }
    const pm = p.match(/^\/api\/admin\/packages\/(\d+)$/);
    if (pm && m === 'PATCH') {
      const b = await readJson(req);
      const pkg = q.getPackage.get(Number(pm[1]));
      if (!pkg) return send(res, 404, { error: 'Pacote não encontrado.' });
      const now = new Date().toISOString();
      let status = pkg.status;
      if (b.status !== undefined) {
        if (!PACKAGE_STATUSES.includes(b.status)) return send(res, 422, { error: 'Status inválido.' });
        status = b.status;
      }
      let price = pkg.price;
      if (b.price !== undefined) {
        const v = parseMoney(b.price);
        if (Number.isNaN(v)) return send(res, 422, { error: 'Valor inválido.' });
        price = v;
      }
      if (b.sessions !== undefined) {
        const n = Math.floor(Number(b.sessions));
        const used = pkgUsage(q.packageSessions.all(pkg.id)).occupied;
        if (!(n >= 1 && n <= 60)) return send(res, 422, { error: 'Número de sessões inválido.' });
        if (n < used) return send(res, 409, { error: `Já tem ${used} sessões marcadas ou feitas nesse pacote.` });
        db.prepare(`UPDATE packages SET sessions = ? WHERE id = ?`).run(n, pkg.id);
      }
      if (b.service !== undefined) {
        if (!SERVICE_IDS.has(b.service)) return send(res, 422, { error: 'Escolha o atendimento.' });
        db.prepare(`UPDATE packages SET service = ? WHERE id = ?`).run(b.service, pkg.id);
        db.prepare(`UPDATE bookings SET service = ? WHERE package_id = ?`).run(b.service, pkg.id);
      }
      if (b.endDay !== undefined) {
        if (!DAY_RE.test(b.endDay || '') || b.endDay < pkg.start_day) return send(res, 422, { error: 'Data final inválida.' });
        db.prepare(`UPDATE packages SET end_day = ? WHERE id = ?`).run(b.endDay, pkg.id);
      }
      db.exec('BEGIN IMMEDIATE');
      try {
        q.setPackage.run(status, price, pkg.paid, pkg.paid_at, now, pkg.id);
        // Atalho antigo do painel: "marcar pago" registra o que falta; "desfazer" apaga os pagamentos do pacote
        if (b.paid === true) {
          const falta = price != null ? round2(price - sumOf(qp.byPkg.all(pkg.id))) : 0;
          if (falta > 0.005) qp.insert.run(now, fmtDay(nowLocal()), falta, PAY_METHODS.includes(b.method) ? b.method : 'pix', null, pkg.id, clientKey(pkg.phone), pkg.name, '');
          else if (price == null) { db.exec('ROLLBACK'); return send(res, 422, { error: 'Defina o valor do pacote antes de marcar como pago.' }); }
        }
        if (b.paid === false) db.prepare(`DELETE FROM payments WHERE package_id = ?`).run(pkg.id);
        syncPaid(pkg.id);
        // Confirmar o pacote confirma todas as sessões pedidas; recusar/cancelar libera os horários.
        if (status !== pkg.status) {
          if (status === 'ativo') q.setPackageSessions.run('confirmado', now, pkg.id, 'pendente');
          if (status === 'recusado') q.setPackageSessions.run('recusado', now, pkg.id, 'pendente');
          if (status === 'cancelado') { q.setPackageSessions.run('cancelado', now, pkg.id, 'pendente'); q.setPackageSessions.run('cancelado', now, pkg.id, 'confirmado'); }
        }
        if (b.sessions !== undefined && (status === 'ativo' || status === 'concluido')) syncPackage(pkg.id, now);
        db.exec('COMMIT');
      } catch (e) { db.exec('ROLLBACK'); throw e; }
      return send(res, 200, { package: packageSummary(q.getPackage.get(pkg.id)) });
    }

    if (p === '/api/admin/blocks' && m === 'GET') return send(res, 200, { blocks: q.blocks.all(fmtDay(nowLocal())) });
    if (p === '/api/admin/blocks' && m === 'POST') {
      const b = await readJson(req);
      const day = clean(b.day, 10);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return send(res, 422, { error: 'Data inválida.' });
      q.addBlock.run(day, clean(b.reason, 80));
      return send(res, 201, { ok: true });
    }
    const blk = p.match(/^\/api\/admin\/blocks\/(\d{4}-\d{2}-\d{2})$/);
    if (blk && m === 'DELETE') { q.delBlock.run(blk[1]); return send(res, 200, { ok: true }); }
  }

  return send(res, 404, { error: 'Não encontrado.' });
}

const server = http.createServer((req, res) => {
  handle(req, res).catch((err) => {
    if (err.message === 'bad_json' || err.message === 'too_large') return send(res, 400, { error: 'Requisição inválida.' });
    console.error(err);
    send(res, 500, { error: 'Erro no servidor. Tente de novo em instantes.' });
  });
});
server.listen(PORT, () => console.log(`API ouvindo na porta ${PORT}`));
process.on('SIGTERM', () => server.close(() => { db.close(); process.exit(0); }));
