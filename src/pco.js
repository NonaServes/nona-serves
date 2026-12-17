// Planning Center: reading the schedule with the church's personal access token.
// Read-only. It only calls Services and People.
import { getSetting, setSetting } from './db.js';

const API = 'https://api.planningcenteronline.com';

export class Budget {
  constructor(max) { this.max = max; this.used = 0; }
  take() { if (this.used >= this.max) throw new BudgetSpent(); this.used++; }
  get left() { return this.max - this.used; }
}
export class BudgetSpent extends Error { constructor() { super('budget spent'); } }

export async function pco(env, path, budget) {
  if (!env.PCO_APP_ID || !env.PCO_SECRET) throw new Error('Planning Center token is not set up yet (PCO_APP_ID / PCO_SECRET).');
  budget?.take();
  const res = await fetch(path.startsWith('http') ? path : API + path, {
    headers: { Authorization: 'Basic ' + btoa(`${env.PCO_APP_ID}:${env.PCO_SECRET}`), Accept: 'application/json' },
  });
  if (!res.ok) throw new Error(`Planning Center ${res.status} on ${path.split('?')[0]}`);
  return res.json();
}

// Follows "next" links while the budget allows.
async function pcoAll(env, path, budget, maxPages = 5) {
  let url = path; const data = []; const included = [];
  for (let i = 0; i < maxPages && url; i++) {
    const page = await pco(env, url, budget);
    data.push(...(page.data || []));
    included.push(...(page.included || []));
    url = page.links?.next || null;
  }
  return { data, included };
}

export async function listServiceTypes(env) {
  const { data } = await pcoAll(env, '/services/v2/service_types?per_page=100', new Budget(5));
  return data.map((s) => ({ id: s.id, name: s.attributes.name }));
}

export async function churchOrgId(env) {
  let id = await getSetting(env.DB, 'org_id');
  if (!id) {
    const org = await pco(env, '/people/v2');
    id = org.data?.id;
    if (id) await setSetting(env.DB, 'org_id', id);
  }
  return id;
}

const DAY = 86400000;

// One pass of syncing. Safe to call often: each step saves its progress.
export async function syncSchedule(env, budget) {
  const db = env.DB;
  const serviceTypeIds = await getSetting(db, 'service_type_ids', []);
  const teamFilter = (await getSetting(db, 'team_names', [])).map((t) => t.trim().toLowerCase()).filter(Boolean);
  const daysAhead = await getSetting(db, 'days_ahead', 14);
  const now = Date.now();
  const horizon = new Date(now + daysAhead * DAY).toISOString();
  const keepPlanIds = [];

  for (const stId of serviceTypeIds) {
    const plansRes = await pco(env, `/services/v2/service_types/${stId}/plans?filter=future&order=sort_date&per_page=10&include=service_type`, budget);
    const stName = (plansRes.included || []).find((x) => x.type === 'ServiceType')?.attributes?.name || '';
    for (const plan of plansRes.data || []) {
      const a = plan.attributes;
      if (a.sort_date && a.sort_date > horizon) continue;
      keepPlanIds.push(plan.id);
      await db.prepare(`INSERT INTO plans (id, service_type_id, service_type_name, title, dates, sort_date, synced_at) VALUES (?,?,?,?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET service_type_name=excluded.service_type_name, title=excluded.title, dates=excluded.dates, sort_date=excluded.sort_date, synced_at=excluded.synced_at`)
        .bind(plan.id, stId, stName, a.title || '', a.dates || '', a.sort_date || '', now).run();

      // Service times and which teams are assigned to each.
      const times = await pco(env, `/services/v2/service_types/${stId}/plans/${plan.id}/plan_times?per_page=50&include=assigned_teams`, budget);
      const serviceTimes = (times.data || []).filter((t) => t.attributes.time_type === 'service');
      const timeStmts = [db.prepare('DELETE FROM plan_times WHERE plan_id = ?').bind(plan.id)];
      for (const t of serviceTimes) {
        const teamIds = (t.relationships?.assigned_teams?.data || []).map((x) => x.id);
        timeStmts.push(db.prepare('INSERT INTO plan_times (id, plan_id, name, starts_at, ends_at, team_ids) VALUES (?,?,?,?,?,?)')
          .bind(t.id, plan.id, t.attributes.name || '', t.attributes.starts_at, t.attributes.ends_at, JSON.stringify(teamIds)));
      }
      await db.batch(timeStmts);
      const allTimeIds = serviceTimes.map((t) => t.id);

      // Who is scheduled.
      const members = await pcoAll(env, `/services/v2/service_types/${stId}/plans/${plan.id}/team_members?per_page=100&include=person,team,declined_plan_times`, budget);
      const teams = Object.fromEntries(members.included.filter((x) => x.type === 'Team').map((t) => [t.id, t]));
      const persons = Object.fromEntries(members.included.filter((x) => x.type === 'Person').map((p) => [p.id, p]));
      const stmts = [];
      const seen = [];
      for (const m of members.data) {
        const teamId = m.relationships?.team?.data?.id;
        const team = teams[teamId];
        const teamName = team?.attributes?.name || '';
        if (teamFilter.length && !teamFilter.includes(teamName.toLowerCase())) continue;
        const personId = m.relationships?.person?.data?.id;
        if (!personId) continue;
        seen.push(m.id);
        const split = team?.attributes?.schedule_to === 'time';
        const declined = new Set((m.relationships?.declined_plan_times?.data || []).map((x) => x.id));
        let timeIds = allTimeIds;
        const assigned = serviceTimes.filter((t) => (t.relationships?.assigned_teams?.data || []).some((x) => x.id === teamId)).map((t) => t.id);
        if (assigned.length) timeIds = assigned;
        timeIds = timeIds.filter((id) => !declined.has(id));

        const p = persons[personId];
        const name = p?.attributes?.full_name || m.attributes.name || '';
        const first = p?.attributes?.first_name || name.split(' ')[0];
        stmts.push(db.prepare(`INSERT INTO people (id, name, first_name, photo) VALUES (?,?,?,?)
          ON CONFLICT(id) DO UPDATE SET name=excluded.name, first_name=excluded.first_name, photo=COALESCE(excluded.photo, people.photo)`)
          .bind(personId, name, first, p?.attributes?.photo_thumbnail_url || m.attributes.photo_thumbnail || null));
        if (team) {
          stmts.push(db.prepare(`INSERT INTO teams (id, name, service_type_id, schedule_to) VALUES (?,?,?,?)
            ON CONFLICT(id) DO UPDATE SET name=excluded.name, schedule_to=excluded.schedule_to`)
            .bind(teamId, teamName, stId, team.attributes.schedule_to || 'plan'));
        }
        stmts.push(db.prepare(`INSERT INTO assignments (id, plan_id, service_type_id, person_id, team_id, position, status, time_ids, needs_times, synced_at)
          VALUES (?,?,?,?,?,?,?,?,?,?)
          ON CONFLICT(id) DO UPDATE SET person_id=excluded.person_id, team_id=excluded.team_id, position=excluded.position, status=excluded.status,
            time_ids=CASE WHEN assignments.needs_times = 0 AND excluded.needs_times = 1 THEN assignments.time_ids ELSE excluded.time_ids END,
            synced_at=excluded.synced_at`)
          .bind(m.id, plan.id, stId, personId, teamId || '', m.attributes.team_position_name || '', m.attributes.status || 'U',
            JSON.stringify(timeIds), split ? 1 : 0, now));
      }
      if (stmts.length) await db.batch(stmts);
      // Remove people who were taken off this plan.
      if (seen.length) {
        await db.prepare(`DELETE FROM assignments WHERE plan_id = ? AND id NOT IN (${seen.map(() => '?').join(',')})`).bind(plan.id, ...seen).run();
      } else {
        await db.prepare('DELETE FROM assignments WHERE plan_id = ?').bind(plan.id).run();
      }
    }
  }
  // Forget plans that are past or no longer included.
  const old = (await db.prepare('SELECT id FROM plans').all()).results.map((r) => r.id).filter((id) => !keepPlanIds.includes(id));
  for (const id of old) {
    const last = await db.prepare('SELECT MAX(ends_at) AS e FROM plan_times WHERE plan_id = ?').bind(id).first();
    if (last?.e && new Date(last.e).getTime() > now - DAY) continue; // keep today's plan through the day
    await db.batch([
      db.prepare('DELETE FROM assignments WHERE plan_id = ?').bind(id),
      db.prepare('DELETE FROM plan_times WHERE plan_id = ?').bind(id),
      db.prepare('DELETE FROM plans WHERE id = ?').bind(id),
    ]);
  }
  await setSetting(db, 'last_sync', now);
}

// Split teams: each person can be on different times, so ask per person.
export async function syncSplitTimes(env, budget) {
  const db = env.DB;
  const rows = (await db.prepare('SELECT id, plan_id, service_type_id FROM assignments WHERE needs_times = 1 LIMIT 20').all()).results;
  for (const r of rows) {
    let ids = null;
    try {
      const res = await pco(env, `/services/v2/service_types/${r.service_type_id}/plans/${r.plan_id}/team_members/${r.id}/plan_times?per_page=50`, budget);
      ids = (res.data || []).map((t) => t.id);
    } catch (e) {
      if (e instanceof BudgetSpent) throw e;
      console.log('split times', e.message);
    }
    if (ids) await db.prepare('UPDATE assignments SET time_ids = ?, needs_times = 0 WHERE id = ?').bind(JSON.stringify(ids), r.id).run();
    else await db.prepare('UPDATE assignments SET needs_times = 0 WHERE id = ?').bind(r.id).run();
  }
}

// Phone numbers and emails, refreshed weekly.
export async function syncPeopleDetails(env, budget) {
  const db = env.DB;
  const stale = Date.now() - 7 * DAY;
  const rows = (await db.prepare(`SELECT DISTINCT p.id FROM people p JOIN assignments a ON a.person_id = p.id
    WHERE p.details_at IS NULL OR p.details_at < ? LIMIT 20`).bind(stale).all()).results;
  for (const r of rows) {
    let phone = null; let email = null;
    try {
      const res = await pco(env, `/people/v2/people/${r.id}?include=phone_numbers,emails`, budget);
      const phones = (res.included || []).filter((x) => x.type === 'PhoneNumber').map((x) => x.attributes);
      const pick = phones.find((p) => p.primary) || phones.find((p) => /mobile|cell/i.test(p.location || '')) || phones[0];
      phone = pick?.number || null;
      const emails = (res.included || []).filter((x) => x.type === 'Email').map((x) => x.attributes);
      email = (emails.find((e) => e.primary) || emails[0])?.address || null;
    } catch (e) {
      if (e instanceof BudgetSpent) throw e;
      console.log('person details', r.id, e.message);
    }
    await db.prepare('UPDATE people SET phone = COALESCE(?, phone), email = COALESCE(?, email), details_at = ? WHERE id = ?')
      .bind(phone, email, Date.now(), r.id).run();
  }
}

export async function syncTeamLeaders(env, budget) {
  const db = env.DB;
  const rows = (await db.prepare('SELECT id FROM teams WHERE leaders_at IS NULL OR leaders_at < ? LIMIT 10').bind(Date.now() - DAY).all()).results;
  for (const r of rows) {
    let ids = [];
    try {
      const res = await pco(env, `/services/v2/teams/${r.id}/team_leaders?per_page=50`, budget);
      ids = (res.data || []).map((l) => l.relationships?.person?.data?.id || l.relationships?.people?.data?.id).filter(Boolean);
    } catch (e) {
      if (e instanceof BudgetSpent) throw e;
      console.log('team leaders', r.id, e.message);
    }
    await db.prepare('UPDATE teams SET leader_ids = ?, leaders_at = ? WHERE id = ?').bind(JSON.stringify(ids), Date.now(), r.id).run();
  }
}

export async function runSync(env, budget, force = false) {
  const db = env.DB;
  const last = await getSetting(db, 'last_sync', 0);
  let note = 'ok';
  let ok = 1;
  try {
    if (force || Date.now() - last > 10 * 60000) await syncSchedule(env, budget);
    await syncSplitTimes(env, budget);
    await syncTeamLeaders(env, budget);
    await syncPeopleDetails(env, budget);
  } catch (e) {
    if (!(e instanceof BudgetSpent)) { ok = 0; note = e.message; console.log('sync error', e.message); }
    else note = 'partial (continues next run)';
  }
  await db.prepare('INSERT INTO sync_log (at, ok, note) VALUES (?,?,?)').bind(Date.now(), ok, note).run();
  await db.prepare('DELETE FROM sync_log WHERE id NOT IN (SELECT id FROM sync_log ORDER BY id DESC LIMIT 30)').run();
  return { ok: !!ok, note };
}
