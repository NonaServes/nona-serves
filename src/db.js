// Database tables. Created automatically on first use.

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT)`,
  `CREATE TABLE IF NOT EXISTS people (id TEXT PRIMARY KEY, name TEXT, first_name TEXT, phone TEXT, email TEXT, photo TEXT, details_at INTEGER)`,
  `CREATE TABLE IF NOT EXISTS plans (id TEXT PRIMARY KEY, service_type_id TEXT, service_type_name TEXT, title TEXT, dates TEXT, sort_date TEXT, synced_at INTEGER)`,
  `CREATE TABLE IF NOT EXISTS plan_times (id TEXT PRIMARY KEY, plan_id TEXT, name TEXT, starts_at TEXT, ends_at TEXT, team_ids TEXT)`,
  `CREATE TABLE IF NOT EXISTS teams (id TEXT PRIMARY KEY, name TEXT, service_type_id TEXT, schedule_to TEXT, leader_ids TEXT, leaders_at INTEGER)`,
  `CREATE TABLE IF NOT EXISTS assignments (id TEXT PRIMARY KEY, plan_id TEXT, service_type_id TEXT, person_id TEXT, team_id TEXT, position TEXT, status TEXT, time_ids TEXT, needs_times INTEGER DEFAULT 0, synced_at INTEGER)`,
  `CREATE INDEX IF NOT EXISTS assignments_plan ON assignments(plan_id)`,
  `CREATE INDEX IF NOT EXISTS assignments_person ON assignments(person_id)`,
  `CREATE TABLE IF NOT EXISTS subscriptions (endpoint TEXT PRIMARY KEY, person_id TEXT, p256dh TEXT, auth TEXT, created_at INTEGER)`,
  `CREATE INDEX IF NOT EXISTS subs_person ON subscriptions(person_id)`,
  `CREATE TABLE IF NOT EXISTS messages (id INTEGER PRIMARY KEY AUTOINCREMENT, room TEXT, person_id TEXT, name TEXT, body TEXT, kind TEXT, created_at INTEGER)`,
  `CREATE INDEX IF NOT EXISTS messages_room ON messages(room, id)`,
  `CREATE TABLE IF NOT EXISTS scheduled (id INTEGER PRIMARY KEY AUTOINCREMENT, room TEXT, person_id TEXT, name TEXT, body TEXT, send_at INTEGER, sent INTEGER DEFAULT 0)`,
  `CREATE TABLE IF NOT EXISTS push_queue (id INTEGER PRIMARY KEY AUTOINCREMENT, person_id TEXT, title TEXT, body TEXT, url TEXT, created_at INTEGER, tries INTEGER DEFAULT 0)`,
  `CREATE TABLE IF NOT EXISTS reads (person_id TEXT, room TEXT, last_id INTEGER, PRIMARY KEY (person_id, room))`,
  `CREATE TABLE IF NOT EXISTS inbox (id INTEGER PRIMARY KEY AUTOINCREMENT, person_id TEXT, title TEXT, body TEXT, url TEXT, created_at INTEGER, read_at INTEGER)`,
  `CREATE INDEX IF NOT EXISTS inbox_person ON inbox(person_id, id)`,
  `CREATE TABLE IF NOT EXISTS reminder_log (key TEXT PRIMARY KEY, created_at INTEGER)`,
  `CREATE TABLE IF NOT EXISTS sync_log (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER, ok INTEGER, note TEXT)`,
];

let ready = false;
export async function ensureSchema(db) {
  if (ready) return;
  await db.batch(SCHEMA.map((s) => db.prepare(s)));
  ready = true;
}

export async function getSetting(db, key, fallback = null) {
  const row = await db.prepare('SELECT value FROM settings WHERE key = ?').bind(key).first();
  if (!row) return fallback;
  try { return JSON.parse(row.value); } catch { return fallback; }
}

export async function setSetting(db, key, value) {
  await db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .bind(key, JSON.stringify(value)).run();
}

export const DEFAULT_REMINDERS = {
  threeDay: { on: true, time: '18:00' },
  dayOf: { on: true, hoursBefore: 3 },
  notes: [
    'Merry Christmas Eve, {first name}! Today someone walks into Nona for the very first time, and your smile might be the first thing they see. Thank you!',
    'Today’s the day, {first name}! Grab a coffee, take a breath, and know we’re so glad you’re on this team. See you at {service}.',
    'Christmas Eve crowd incoming! Thanks for saying yes, {first name}. Someone will feel at home tonight because you showed up. See you at {service}!',
    'You’re not just holding a door today, {first name}. You’re holding space for someone who needs it. Thanks for serving at {service}.',
    'Name tag? Check. Kindness? Already packed. We can’t wait to serve with you at {service}, {first name}!',
    'Somebody is praying today that they’ll feel welcome. You get to be part of the answer, {first name}. See you at {service}.',
  ],
};
