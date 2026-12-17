// Nona Serves: a simple team app on top of Planning Center Services.
import { ensureSchema, getSetting, setSetting, DEFAULT_REMINDERS } from './db.js';
import { json, parseCookies, randomId, b64url, unb64url, enc, dec, localDateKey, zonedToUtc, addDays, fmtTime, fmtWeekday } from './util.js';
import { Budget, runSync, listServiceTypes, churchOrgId } from './pco.js';
import { getVapid, queuePush, drainPushQueue } from './push.js';

const SESSION_DAYS = 60;
const PCO = 'https://api.planningcenteronline.com';

export default {
  async fetch(req, env, ctx) {
    await ensureSchema(env.DB);
    const url = new URL(req.url);
    try {
      if (url.pathname.startsWith('/auth/')) return await auth(req, env, url);
      if (url.pathname.startsWith('/api/')) return await api(req, env, url, ctx);
    } catch (e) {
      console.log('error', e.stack || e.message);
      return json({ error: e.message || 'Something went wrong' }, e.status || 500);
    }
    return env.ASSETS.fetch(req);
  },

  async scheduled(event, env, ctx) {
    await ensureSchema(env.DB);
    const budget = new Budget(45);
    await releaseScheduled(env);
    await queueReminders(env);
    budget.used += await drainPushQueue(env, 25);
    await runSync(env, budget);
  },
};

/* ---------------- sessions ---------------- */

async function hmacKey(env) {
  let secret = await getSetting(env.DB, 'session_secret');
  if (!secret) { secret = randomId(32); await setSetting(env.DB, 'session_secret', secret); }
  return crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}

async function makeSession(env, data) {
  const payload = b64url(enc.encode(JSON.stringify({ ...data, exp: Date.now() + SESSION_DAYS * 86400000 })));
  const sig = b64url(new Uint8Array(await crypto.subtle.sign('HMAC', await hmacKey(env), enc.encode(payload))));
  return `${payload}.${sig}`;
}

async function readSession(req, env) {
  const raw = parseCookies(req).ns_session;
  if (!raw) return null;
  const [payload, sig] = raw.split('.');
  if (!payload || !sig) return null;
  const ok = await crypto.subtle.verify('HMAC', await hmacKey(env), unb64url(sig), enc.encode(payload));
  if (!ok) return null;
  const data = JSON.parse(dec.decode(unb64url(payload)));
  if (data.exp < Date.now()) return null;
  return data;
}

function cookie(name, value, maxAge) {
  return `${name}=${encodeURIComponent(value)}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`;
}

/* ---------------- sign in with Planning Center ---------------- */

async function auth(req, env, url) {
  const redirectUri = `${url.origin}/auth/callback`;
  if (url.pathname === '/auth/login') {
    if (!env.OAUTH_CLIENT_ID) return new Response('Sign-in is not set up yet (OAUTH_CLIENT_ID missing).', { status: 500 });
    const state = randomId();
    const to = `${PCO}/oauth/authorize?` + new URLSearchParams({
      client_id: env.OAUTH_CLIENT_ID, redirect_uri: redirectUri, response_type: 'code', scope: 'people', state,
    });
    return new Response(null, { status: 302, headers: { Location: to, 'Set-Cookie': cookie('ns_state', state, 600) } });
  }
  if (url.pathname === '/auth/callback') {
    const state = url.searchParams.get('state');
    if (!state || state !== parseCookies(req).ns_state) return new Response('Sign-in expired. Please go back and try again.', { status: 400 });
    const tokenRes = await fetch(`${PCO}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code', code: url.searchParams.get('code') || '', redirect_uri: redirectUri,
        client_id: env.OAUTH_CLIENT_ID, client_secret: env.OAUTH_CLIENT_SECRET,
      }),
    });
    if (!tokenRes.ok) return new Response('Planning Center sign-in failed. Please try again.', { status: 400 });
    const { access_token } = await tokenRes.json();
    const h = { Authorization: `Bearer ${access_token}` };
    const me = await (await fetch(`${PCO}/people/v2/me?include=emails`, { headers: h })).json();
    const org = await (await fetch(`${PCO}/people/v2`, { headers: h })).json();
    const ourOrg = await churchOrgId(env);
    if (!me.data || (ourOrg && org.data?.id !== ourOrg)) {
      return new Response('This Planning Center account isn’t part of Nona Church.', { status: 403 });
    }
    const a = me.data.attributes;
    const email = ((me.included || []).find((e) => e.type === 'Email' && e.attributes.primary) || (me.included || [])[0])?.attributes?.address || null;
    await env.DB.prepare(`INSERT INTO people (id, name, first_name, email, photo) VALUES (?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET name=excluded.name, first_name=excluded.first_name, email=COALESCE(excluded.email, people.email), photo=COALESCE(excluded.photo, people.photo)`)
      .bind(me.data.id, a.name, a.first_name, email, a.avatar || null).run();
    const session = await makeSession(env, { pid: me.data.id, name: a.name, first: a.first_name, email });
    const headers = new Headers({ Location: '/' });
    headers.append('Set-Cookie', cookie('ns_session', session, SESSION_DAYS * 86400));
    headers.append('Set-Cookie', cookie('ns_state', '', 0));
    return new Response(null, { status: 302, headers });
  }
  if (url.pathname === '/auth/logout') {
    return new Response(null, { status: 302, headers: { Location: '/', 'Set-Cookie': cookie('ns_session', '', 0) } });
  }
  return new Response('Not found', { status: 404 });
}

/* ---------------- who can see what ---------------- */

function httpError(status, message) { const e = new Error(message); e.status = status; return e; }

async function loadContext(env, session) {
  const db = env.DB;
  const tz = env.TIMEZONE || 'America/New_York';
  const coordEmails = [
    ...(env.COORDINATOR_EMAILS || '').split(','),
    ...(await getSetting(db, 'coordinator_emails', [])),
  ].map((e) => e.trim().toLowerCase()).filter(Boolean);
  const person = await db.prepare('SELECT * FROM people WHERE id = ?').bind(session.pid).first();
  const email = (person?.email || session.email || '').toLowerCase();
  const isCoordinator = !!email && coordEmails.includes(email);

  const plans = (await db.prepare('SELECT * FROM plans ORDER BY sort_date').all()).results;
  const times = (await db.prepare('SELECT * FROM plan_times ORDER BY starts_at').all()).results;
  const teams = (await db.prepare('SELECT * FROM teams').all()).results.map((t) => ({ ...t, leaders: JSON.parse(t.leader_ids || '[]') }));
  const leadTeamIds = teams.filter((t) => t.leaders.includes(session.pid)).map((t) => t.id);
  const mine = (await db.prepare('SELECT * FROM assignments WHERE person_id = ?').bind(session.pid).all()).results
    .map((a) => ({ ...a, time_ids: JSON.parse(a.time_ids || '[]') }));
  const arriveMin = Number(await getSetting(db, 'arrival_minutes', 30)) || 0;
  const byPlan = await getSetting(db, 'arrival_by_plan', {});
  const minsFor = (planId) => (byPlan[planId] !== undefined && byPlan[planId] !== null && byPlan[planId] !== '' ? Number(byPlan[planId]) : arriveMin);
  const arrive = (iso, planId) => fmtTime(new Date(new Date(iso).getTime() - minsFor(planId) * 60000).toISOString(), tz);
  return { db, tz, session, person, isCoordinator, plans, times, teams, leadTeamIds, mine, arriveMin, arrive, minsFor };
}

function planTimes(ctx, planId) { return ctx.times.filter((t) => t.plan_id === planId); }

function canSeeRoster(ctx, planId, teamId) {
  if (ctx.isCoordinator) return true;
  return ctx.leadTeamIds.includes(teamId);
}

// Rooms: day:<planId>, time:<planTimeId>, team:<planId>:<teamId>
async function roomsFor(ctx) {
  const rooms = [];
  const all = (await ctx.db.prepare('SELECT plan_id, team_id, time_ids, status FROM assignments').all()).results;
  for (const plan of ctx.plans) {
    const inPlan = all.filter((a) => a.plan_id === plan.id && a.status !== 'D');
    const teamIdsInPlan = [...new Set(inPlan.map((a) => a.team_id))];
    const mineHere = ctx.mine.filter((a) => a.plan_id === plan.id && a.status !== 'D');
    const leadsHere = teamIdsInPlan.some((t) => ctx.leadTeamIds.includes(t));
    const label = planLabel(ctx, plan);
    if (ctx.isCoordinator || mineHere.length || leadsHere) {
      rooms.push({ id: `day:${plan.id}`, name: `${label} · Everyone`, short: 'Everyone serving', planLabel: label, startsAt: planTimes(ctx, plan.id)[0]?.starts_at || null, endsAt: planTimes(ctx, plan.id).slice(-1)[0]?.ends_at || null, kind: 'day', planId: plan.id, members: inPlan.length });
    }
    for (const t of planTimes(ctx, plan.id)) {
      const members = inPlan.filter((a) => JSON.parse(a.time_ids || '[]').includes(t.id));
      const iServe = mineHere.some((a) => a.time_ids.includes(t.id));
      if (ctx.isCoordinator || iServe || leadsHere) {
        rooms.push({ id: `time:${t.id}`, name: `${label} · ${fmtTime(t.starts_at, ctx.tz)} service`, short: `${fmtTime(t.starts_at, ctx.tz)} service`, arrive: ctx.arrive(t.starts_at, plan.id), planLabel: label, startsAt: t.starts_at, endsAt: t.ends_at, kind: 'time', planId: plan.id, timeId: t.id, members: members.length });
      }
    }
    for (const teamId of teamIdsInPlan) {
      const team = ctx.teams.find((x) => x.id === teamId);
      const onTeam = mineHere.some((a) => a.team_id === teamId);
      if (ctx.isCoordinator || onTeam || ctx.leadTeamIds.includes(teamId)) {
        rooms.push({ id: `team:${plan.id}:${teamId}`, name: `${label} · ${team?.name || 'Team'}`, short: team?.name || 'Team', planLabel: label, kind: 'team', planId: plan.id, teamId, members: inPlan.filter((a) => a.team_id === teamId).length });
      }
    }
  }
  return rooms;
}

async function roomMembers(db, roomId) {
  const [kind, a, b] = roomId.split(':');
  let rows = [];
  if (kind === 'day') rows = (await db.prepare("SELECT person_id FROM assignments WHERE plan_id = ? AND status != 'D'").bind(a).all()).results;
  if (kind === 'time') {
    rows = (await db.prepare("SELECT person_id, time_ids FROM assignments WHERE status != 'D' AND time_ids LIKE ?").bind(`%"${a}"%`).all()).results;
  }
  if (kind === 'team') rows = (await db.prepare("SELECT person_id FROM assignments WHERE plan_id = ? AND team_id = ? AND status != 'D'").bind(a, b).all()).results;
  const ids = rows.map((r) => r.person_id);
  // Team leaders always get their team's messages.
  if (kind === 'team') {
    const t = await db.prepare('SELECT leader_ids FROM teams WHERE id = ?').bind(b).first();
    ids.push(...JSON.parse(t?.leader_ids || '[]'));
  }
  return [...new Set(ids)];
}

function planLabel(ctx, plan) {
  const first = planTimes(ctx, plan.id)[0];
  const date = first ? new Intl.DateTimeFormat('en-US', { timeZone: ctx.tz, weekday: 'short', month: 'short', day: 'numeric' }).format(new Date(first.starts_at)) : plan.dates;
  return plan.title ? `${plan.title} (${date})` : date;
}

/* ---------------- API ---------------- */

async function api(req, env, url, ectx) {
  const db = env.DB;
  const path = url.pathname;
  const method = req.method;

  if (path === '/api/health') return json({ ok: true });

  const session = await readSession(req, env);
  if (!session) throw httpError(401, 'Please sign in.');
  const ctx = await loadContext(env, session);
  const body = method === 'POST' ? await req.json().catch(() => ({})) : {};
  const requireCoordinator = () => { if (!ctx.isCoordinator) throw httpError(403, 'Coordinators only.'); };

  if (path === '/api/me' && method === 'GET') {
    const vapid = await getVapid(db);
    const rooms = await roomsFor(ctx);
    const last = rooms.length
      ? (await db.prepare(`SELECT room, body, name, MAX(id) AS id, created_at FROM messages WHERE room IN (${rooms.map(() => '?').join(',')}) GROUP BY room`).bind(...rooms.map((r) => r.id)).all()).results
      : [];
    const subs = await db.prepare('SELECT COUNT(*) AS n FROM subscriptions WHERE person_id = ?').bind(session.pid).first();
    const unread = rooms.length
      ? (await db.prepare(`SELECT m.room, COUNT(*) AS n FROM messages m LEFT JOIN reads r ON r.room = m.room AND r.person_id = ?
          WHERE m.room IN (${rooms.map(() => '?').join(',')}) AND m.id > COALESCE(r.last_id, 0) AND m.person_id != ? GROUP BY m.room`)
          .bind(session.pid, ...rooms.map((r) => r.id), session.pid).all()).results
      : [];
    const inboxUnread = (await db.prepare('SELECT COUNT(*) AS n FROM inbox WHERE person_id = ? AND read_at IS NULL').bind(session.pid).first()).n;
    const serving = ctx.mine.map((a) => {
      const plan = ctx.plans.find((p) => p.id === a.plan_id);
      if (!plan) return null;
      const ts = planTimes(ctx, plan.id).filter((t) => a.time_ids.includes(t.id));
      const team = ctx.teams.find((t) => t.id === a.team_id);
      return {
        id: a.id, planId: plan.id, plan: planLabel(ctx, plan), serviceType: plan.service_type_name, team: team?.name || '', teamId: a.team_id,
        position: a.position, status: a.status,
        times: ts.map((t) => ({ id: t.id, label: fmtTime(t.starts_at, ctx.tz), arrive: ctx.arrive(t.starts_at, plan.id), startsAt: t.starts_at })),
      };
    }).filter(Boolean).sort((x, y) => (x.times[0]?.startsAt || '').localeCompare(y.times[0]?.startsAt || ''));
    const canLead = ctx.isCoordinator || ctx.leadTeamIds.length > 0;
    return json({
      me: { id: session.pid, name: session.name, first: session.first, email: ctx.person?.email || session.email },
      role: { coordinator: ctx.isCoordinator, leadTeamIds: ctx.leadTeamIds, canLead },
      vapidPublicKey: vapid.publicKey,
      pushDevices: subs?.n || 0,
      inboxUnread,
      serving,
      rooms: rooms.map((r) => ({ ...r, last: last.find((l) => l.room === r.id) || null, unread: unread.find((u) => u.room === r.id)?.n || 0 })),
      plans: canLead ? ctx.plans.map((p) => ({ id: p.id, label: planLabel(ctx, p), serviceType: p.service_type_name })) : [],
    });
  }

  if (path === '/api/roster' && method === 'GET') {
    const planId = url.searchParams.get('plan');
    const plan = ctx.plans.find((p) => p.id === planId);
    if (!plan) throw httpError(404, 'Plan not found');
    const rows = (await db.prepare(`SELECT a.*, p.name, p.first_name, p.phone, p.photo FROM assignments a LEFT JOIN people p ON p.id = a.person_id
      WHERE a.plan_id = ? ORDER BY a.position, p.name`).bind(planId).all()).results;
    const servingHere = ctx.mine.some((a) => a.plan_id === planId && a.status !== 'D');
    const leadsHere = rows.some((r) => ctx.leadTeamIds.includes(r.team_id));
    if (!ctx.isCoordinator && !servingHere && !leadsHere) throw httpError(403, 'You’re not scheduled for this plan.');
    // Everyone serving can see who else is serving; phone numbers only for coordinators and that team's leads.
    const visible = rows;
    const teams = {};
    for (const r of visible) {
      const team = ctx.teams.find((t) => t.id === r.team_id);
      const key = r.team_id;
      const contact = canSeeRoster(ctx, planId, r.team_id);
      teams[key] ||= { id: key, name: team?.name || 'Team', leaders: team?.leaders || [], canContact: contact, people: [] };
      teams[key].people.push({
        id: r.person_id, name: r.name, first: r.first_name, phone: contact ? r.phone : null, photo: r.photo, position: r.position,
        status: r.status, timeIds: JSON.parse(r.time_ids || '[]'), lead: (team?.leaders || []).includes(r.person_id),
      });
    }
    return json({
      plan: { id: plan.id, label: planLabel(ctx, plan), title: plan.title, serviceType: plan.service_type_name },
      times: planTimes(ctx, planId).map((t) => ({ id: t.id, label: fmtTime(t.starts_at, ctx.tz), arrive: ctx.arrive(t.starts_at, planId), endLabel: t.ends_at ? fmtTime(t.ends_at, ctx.tz) : '', startsAt: t.starts_at, name: t.name })),
      teams: Object.values(teams).sort((a, b) => a.name.localeCompare(b.name)),
      canLead: ctx.isCoordinator || ctx.leadTeamIds.length > 0,
    });
  }

  if (path === '/api/messages' && method === 'GET') {
    const room = url.searchParams.get('room');
    const rooms = await roomsFor(ctx);
    const r = rooms.find((x) => x.id === room);
    if (!r) throw httpError(403, 'You’re not in this chat.');
    const after = Number(url.searchParams.get('after') || 0);
    const rows = (await db.prepare('SELECT * FROM messages WHERE room = ? AND id > ? ORDER BY id DESC LIMIT 200').bind(room, after).all()).results.reverse();
    if (rows.length) {
      await db.prepare(`INSERT INTO reads (person_id, room, last_id) VALUES (?,?,?) ON CONFLICT(person_id, room) DO UPDATE SET last_id = MAX(reads.last_id, excluded.last_id)`)
        .bind(session.pid, room, rows[rows.length - 1].id).run();
      // Opening a chat also clears its notes in Updates.
      await db.prepare('UPDATE inbox SET read_at = ? WHERE person_id = ? AND read_at IS NULL AND url = ?').bind(Date.now(), session.pid, `/#/chat/${encodeURIComponent(room)}`).run();
    }
    return json({ room: r, messages: rows, me: session.pid });
  }

  if (path === '/api/messages' && method === 'POST') {
    const rooms = await roomsFor(ctx);
    const r = rooms.find((x) => x.id === body.room);
    if (!r) throw httpError(403, 'You’re not in this chat.');
    const text = String(body.body || '').trim().slice(0, 5000);
    if (!text) throw httpError(400, 'Message is empty.');
    const announce = !!body.announce && (ctx.isCoordinator || ctx.leadTeamIds.length > 0);
    if (body.sendAt && announce) {
      const at = Number(body.sendAt);
      if (at > Date.now() + 60000) {
        await db.prepare('INSERT INTO scheduled (room, person_id, name, body, send_at) VALUES (?,?,?,?,?)').bind(r.id, session.pid, session.name, text, at).run();
        return json({ scheduled: true });
      }
    }
    await postMessage(env, r.id, r.short || r.name, session.pid, session.name, text, announce ? 'announcement' : 'chat');
    ectx.waitUntil(drainPushQueue(env, 40));
    return json({ ok: true });
  }

  if (path === '/api/inbox' && method === 'GET') {
    const rows = (await db.prepare('SELECT * FROM inbox WHERE person_id = ? ORDER BY id DESC LIMIT 60').bind(session.pid).all()).results;
    return json({ items: rows });
  }
  if (path === '/api/inbox/read' && method === 'POST') {
    await db.prepare('UPDATE inbox SET read_at = ? WHERE person_id = ? AND read_at IS NULL').bind(Date.now(), session.pid).run();
    await db.prepare('DELETE FROM inbox WHERE person_id = ? AND id NOT IN (SELECT id FROM inbox WHERE person_id = ? ORDER BY id DESC LIMIT 200)').bind(session.pid, session.pid).run();
    return json({ ok: true });
  }
  if (path === '/api/scheduled' && method === 'GET') {
    const rows = (await db.prepare('SELECT * FROM scheduled WHERE sent = 0 ORDER BY send_at').all()).results;
    const rooms = await roomsFor(ctx);
    return json({ scheduled: rows.filter((s) => rooms.some((r) => r.id === s.room) && (ctx.isCoordinator || s.person_id === session.pid)) });
  }
  if (path === '/api/scheduled/cancel' && method === 'POST') {
    const row = await db.prepare('SELECT * FROM scheduled WHERE id = ?').bind(body.id).first();
    if (!row || (!ctx.isCoordinator && row.person_id !== session.pid)) throw httpError(403, 'Not allowed.');
    await db.prepare('DELETE FROM scheduled WHERE id = ?').bind(body.id).run();
    return json({ ok: true });
  }

  if (path === '/api/push/subscribe' && method === 'POST') {
    const s = body.subscription;
    if (!s?.endpoint || !s?.keys?.p256dh || !s?.keys?.auth) throw httpError(400, 'Bad subscription');
    await db.prepare(`INSERT INTO subscriptions (endpoint, person_id, p256dh, auth, created_at) VALUES (?,?,?,?,?)
      ON CONFLICT(endpoint) DO UPDATE SET person_id=excluded.person_id, p256dh=excluded.p256dh, auth=excluded.auth`)
      .bind(s.endpoint, session.pid, s.keys.p256dh, s.keys.auth, Date.now()).run();
    return json({ ok: true });
  }
  if (path === '/api/push/test' && method === 'POST') {
    await queuePush(db, [session.pid], 'Nona Serves', `Notifications are working, ${session.first || 'friend'}!`, '/');
    const used = await drainPushQueue(env, 10);
    return json({ ok: true, sent: used });
  }

  if (path === '/api/settings' && method === 'GET') {
    requireCoordinator();
    return json({
      serviceTypeIds: await getSetting(db, 'service_type_ids', []),
      teamNames: await getSetting(db, 'team_names', []),
      coordinatorEmails: await getSetting(db, 'coordinator_emails', []),
      envCoordinators: (env.COORDINATOR_EMAILS || '').split(',').map((s) => s.trim()).filter(Boolean),
      daysAhead: await getSetting(db, 'days_ahead', 14),
      arrivalMinutes: await getSetting(db, 'arrival_minutes', 30),
      arrivalByPlan: await getSetting(db, 'arrival_by_plan', {}),
      plans: ctx.plans.map((p) => ({ id: p.id, label: planLabel(ctx, p), serviceType: p.service_type_name })),
      reminders: await getSetting(db, 'reminders', DEFAULT_REMINDERS),
      lastSync: await getSetting(db, 'last_sync', 0),
      syncLog: (await db.prepare('SELECT * FROM sync_log ORDER BY id DESC LIMIT 5').all()).results,
      counts: {
        plans: ctx.plans.length,
        people: (await db.prepare('SELECT COUNT(DISTINCT person_id) AS n FROM assignments').first()).n,
        devices: (await db.prepare('SELECT COUNT(*) AS n FROM subscriptions').first()).n,
        phones: (await db.prepare('SELECT COUNT(*) AS n FROM people WHERE phone IS NOT NULL').first()).n,
      },
      setup: { pcoToken: !!(env.PCO_APP_ID && env.PCO_SECRET), oauth: !!(env.OAUTH_CLIENT_ID && env.OAUTH_CLIENT_SECRET) },
    });
  }
  if (path === '/api/settings' && method === 'POST') {
    requireCoordinator();
    if (Array.isArray(body.serviceTypeIds)) await setSetting(db, 'service_type_ids', body.serviceTypeIds.map(String));
    if (Array.isArray(body.teamNames)) await setSetting(db, 'team_names', body.teamNames.map(String).filter(Boolean));
    if (Array.isArray(body.coordinatorEmails)) await setSetting(db, 'coordinator_emails', body.coordinatorEmails.map(String).filter(Boolean));
    if (body.daysAhead) await setSetting(db, 'days_ahead', Math.max(1, Math.min(60, Number(body.daysAhead))));
    if (body.reminders) await setSetting(db, 'reminders', body.reminders);
    if (body.arrivalByPlan && typeof body.arrivalByPlan === 'object') await setSetting(db, 'arrival_by_plan', body.arrivalByPlan);
    if (body.arrivalMinutes !== undefined) await setSetting(db, 'arrival_minutes', Math.max(0, Math.min(180, Number(body.arrivalMinutes) || 0)));
    return json({ ok: true });
  }
  if (path === '/api/service-types' && method === 'GET') {
    requireCoordinator();
    return json({ serviceTypes: await listServiceTypes(env) });
  }
  if (path === '/api/sync' && method === 'POST') {
    requireCoordinator();
    const result = await runSync(env, new Budget(45), true);
    return json(result);
  }
  if (path === '/api/reminders/test' && method === 'POST') {
    requireCoordinator();
    const r = await getSetting(db, 'reminders', DEFAULT_REMINDERS);
    const notes = (r.notes || []).filter(Boolean);
    const note = notes[Math.floor(Math.random() * notes.length)] || 'Thanks for serving today!';
    const text = note.split('{first name}').join(session.first || 'friend').split('{service}').join('your service');
    await queuePush(db, [session.pid], 'Nona Serves', text, '/');
    await drainPushQueue(env, 10);
    return json({ ok: true, text });
  }

  throw httpError(404, 'Not found');
}

async function postMessage(env, roomId, roomName, pid, name, text, kind) {
  const db = env.DB;
  await db.prepare('INSERT INTO messages (room, person_id, name, body, kind, created_at) VALUES (?,?,?,?,?,?)')
    .bind(roomId, pid, name, text, kind, Date.now()).run();
  const members = (await roomMembers(db, roomId)).filter((id) => id !== pid);
  const preview = text.length > 160 ? text.slice(0, 157) + '…' : text;
  const title = kind === 'announcement' ? `${name} · ${roomName}` : `${name} in ${roomName}`;
  await queuePush(db, members, title, preview, `/#/chat/${encodeURIComponent(roomId)}`);
}

/* ---------------- scheduled work ---------------- */

async function releaseScheduled(env) {
  const db = env.DB;
  const due = (await db.prepare('SELECT * FROM scheduled WHERE sent = 0 AND send_at <= ?').bind(Date.now()).all()).results;
  for (const s of due) {
    await db.prepare('UPDATE scheduled SET sent = 1 WHERE id = ?').bind(s.id).run();
    await postMessage(env, s.room, roomTitleFallback(s.room), s.person_id, s.name, s.body, 'announcement');
  }
}

function roomTitleFallback(roomId) {
  if (roomId.startsWith('day:')) return 'Everyone';
  if (roomId.startsWith('time:')) return 'Your service';
  return 'Your team';
}

async function queueReminders(env) {
  const db = env.DB;
  const tz = env.TIMEZONE || 'America/New_York';
  const cfg = { ...DEFAULT_REMINDERS, ...(await getSetting(db, 'reminders', DEFAULT_REMINDERS)) };
  const now = Date.now();
  const WINDOW = 6 * 3600000; // never send a reminder more than 6 hours late
  const times = (await db.prepare('SELECT * FROM plan_times').all()).results;
  const rows = (await db.prepare(`SELECT a.*, p.first_name, t.name AS team_name FROM assignments a
    LEFT JOIN people p ON p.id = a.person_id LEFT JOIN teams t ON t.id = a.team_id WHERE a.status != 'D'`).all()).results;
  // One reminder per person per plan, using their earliest service time.
  const byKey = {};
  for (const r of rows) {
    const ids = JSON.parse(r.time_ids || '[]');
    const mine = times.filter((t) => t.plan_id === r.plan_id && ids.includes(t.id)).sort((a, b) => a.starts_at.localeCompare(b.starts_at));
    if (!mine.length) continue;
    const key = `${r.person_id}:${r.plan_id}`;
    const first = mine[0];
    if (!byKey[key] || first.starts_at < byKey[key].first.starts_at) byKey[key] = { r, first, all: mine };
  }
  const notes = (cfg.notes || []).filter((n) => n && n.trim());
  const arriveMin = Number(await getSetting(db, 'arrival_minutes', 30)) || 0;
  const byPlan = await getSetting(db, 'arrival_by_plan', {});
  for (const [key, { r, first, all }] of Object.entries(byKey)) {
    const serviceLabel = all.map((t) => fmtTime(t.starts_at, tz)).join(' & ');
    const mins = byPlan[r.plan_id] !== undefined && byPlan[r.plan_id] !== '' ? Number(byPlan[r.plan_id]) : arriveMin;
    const arriveLabel = fmtTime(new Date(new Date(first.starts_at).getTime() - mins * 60000).toISOString(), tz);
    const fill = (s) => s.split('{first name}').join(r.first_name || 'friend').split('{service}').join(serviceLabel).split('{arrive}').join(arriveLabel);
    const dayKey = localDateKey(new Date(first.starts_at), tz);

    if (cfg.threeDay?.on) {
      const at = zonedToUtc(addDays(dayKey, -3), cfg.threeDay.time || '18:00', tz).getTime();
      if (now >= at && now < at + WINDOW && await claim(db, `3d:${key}`)) {
        const pos = r.position ? ` as ${/^[aeiou]/i.test(r.position) ? 'an' : 'a'} ${r.position}` : '';
        const text = `Hi ${r.first_name || 'friend'}! You’re serving ${fmtWeekday(first.starts_at, tz)} at the ${serviceLabel} service${pos}. Please arrive by ${arriveLabel}.`;
        await queuePush(db, [r.person_id], 'Nona Serves', text, '/');
      }
    }
    if (cfg.dayOf?.on && notes.length) {
      const at = new Date(first.starts_at).getTime() - (Number(cfg.dayOf.hoursBefore) || 3) * 3600000;
      if (now >= at && now < new Date(first.starts_at).getTime() && await claim(db, `day:${key}`)) {
        const note = notes[Math.abs(hash(key)) % notes.length];
        await queuePush(db, [r.person_id], 'Nona Serves', fill(note), '/');
      }
    }
  }
}

async function claim(db, key) {
  const res = await db.prepare('INSERT OR IGNORE INTO reminder_log (key, created_at) VALUES (?, ?)').bind(key, Date.now()).run();
  return res.meta.changes > 0;
}

function hash(s) { let h = 0; for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0; return h; }
