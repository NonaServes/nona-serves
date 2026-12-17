// Nona Serves front end: a small single-page app, no build step.
const app = document.getElementById('app');
const nav = document.getElementById('nav');
let ME = null;
let pollTimer = null;

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const STATUS = { C: 'Confirmed', U: 'Pending', D: 'Declined' };
const isIOS = /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const standalone = window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;

const ICON = {
  phone: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M22 16.9v3a2 2 0 0 1-2.2 2 19.8 19.8 0 0 1-8.6-3.1 19.5 19.5 0 0 1-6-6A19.8 19.8 0 0 1 2.1 4.2 2 2 0 0 1 4.1 2h3a2 2 0 0 1 2 1.7c.1.9.4 1.8.7 2.7a2 2 0 0 1-.5 2.1L8 9.8a16 16 0 0 0 6 6l1.3-1.3a2 2 0 0 1 2.1-.4c.9.3 1.8.6 2.7.7a2 2 0 0 1 1.7 2z"/></svg>',
  text: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>',
  send: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M22 2L11 13"/><path d="M22 2l-7 20-4-9-9-4z"/></svg>',
  chev: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#9AA09F" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 18l6-6-6-6"/></svg>',
};

async function api(path, opts = {}) {
  const res = await fetch(path, {
    method: opts.method || 'GET',
    headers: opts.body ? { 'content-type': 'application/json' } : {},
    body: opts.body ? JSON.stringify(opts.body) : undefined,
    credentials: 'same-origin',
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401) { ME = null; renderSignIn(); throw new Error('signed out'); }
  if (!res.ok) throw new Error(data.error || `Error ${res.status}`);
  return data;
}

function phoneHref(num) {
  const d = String(num || '').replace(/[^\d+]/g, '');
  if (!d) return '';
  if (d.startsWith('+')) return d;
  if (d.length === 10) return '+1' + d;
  if (d.length === 11 && d.startsWith('1')) return '+' + d;
  return d;
}
function smsGroup(nums) {
  const list = nums.map(phoneHref).filter(Boolean);
  if (!list.length) return '';
  if (list.length === 1) return `sms:${list[0]}`;
  return isIOS ? `sms:/open?addresses=${list.join(',')}` : `sms:${list.join(',')}`;
}
function initials(name) { return esc((name || '?').trim().charAt(0).toUpperCase()); }
function avatar(p) { return `<div class="avatar">${p.photo && !/avatar|default/i.test(p.photo) ? `<img src="${esc(p.photo)}" alt="">` : initials(p.name)}</div>`; }

function setNav(active) {
  const links = [['#/', 'Home', 'home']];
  // short labels keep the bar on one line on phones
  if (ME?.role.canLead) links.push(['#/roster', 'Roster', 'roster'], ['#/compose', 'Message', 'compose']);
  if (ME?.role.coordinator) links.push(['#/reminders', 'Reminders', 'reminders'], ['#/setup', 'Setup', 'setup']);
  nav.innerHTML = links.map(([h, t, k]) => `<a href="${h}" class="${k === active ? 'on' : ''}">${t}</a>`).join('');
}

function renderSignIn() {
  nav.innerHTML = '';
  app.innerHTML = `
    <div class="hero">
      <img class="logo" src="/icons/icon-192.png" alt="">
      <h1>Nona Serves</h1>
      <p class="muted">See where you’re serving, chat with your team, and get reminders. Sign in with the same account you use for Planning Center.</p>
      <a class="btn" href="/auth/login" style="width:100%;max-width:360px">Sign in with Planning Center</a>
      ${isIOS && !standalone ? installHint() : ''}
    </div>`;
}

function installHint() {
  return `<div class="notice warn" style="text-align:left">
    <b>Add Nona Serves to your Home Screen</b><br>
    In Safari, tap the Share button, then <b>Add to Home Screen</b>, and open Nona Serves from there. iPhone only allows notifications for apps on your Home Screen.
  </div>`;
}

/* ---------------- Home ---------------- */

async function renderHome() {
  setNav('home');
  const me = ME;
  const pushOn = 'Notification' in window && Notification.permission === 'granted' && me.pushDevices > 0;
  const servingHtml = me.serving.length ? me.serving.map((s) => `
    <section class="card">
      <span class="small muted" style="font-weight:700;letter-spacing:.04em">YOU’RE SERVING</span>
      <h2 style="font-size:21px">${esc(s.position || s.team)}${s.times.length ? ' · ' + s.times.map((t) => esc(t.label)).join(' & ') : ''}</h2>
      <div class="stack muted" style="gap:2px">
        <span>${esc(s.plan)}</span>
        <span>${esc(s.team)}${s.serviceType ? ' · ' + esc(s.serviceType) : ''}</span>
        <span class="status-${esc(s.status)}" style="font-weight:700">${STATUS[s.status] || ''}</span>
      </div>
    </section>`).join('') : `<section class="card"><h2>No upcoming serving dates</h2><p class="muted" style="margin:0">When you’re scheduled in Planning Center, it will show up here.</p></section>`;

  const groups = {};
  for (const r of me.rooms) (groups[r.planId] ||= []).push(r);
  const roomsHtml = me.rooms.length ? Object.values(groups).map((rooms) => `<span class="small muted" style="font-weight:700;padding:4px 4px 0">${esc(rooms[0].planLabel)}</span>` + rooms.map((r) => `
    <a class="list-item" href="#/chat/${encodeURIComponent(r.id)}">
      <div class="avatar" style="border-radius:12px;background:${r.kind === 'team' ? 'var(--warm)' : 'var(--accent-soft)'};font-size:12px">${r.kind === 'day' ? 'ALL' : r.kind === 'time' ? 'SVC' : 'TEAM'}</div>
      <div class="grow stack" style="gap:0">
        <span style="font-weight:700">${esc(r.short)}</span>
        <span class="small muted" style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${r.last ? esc(r.last.name.split(' ')[0] + ': ' + r.last.body) : `${r.members} ${r.members === 1 ? "person" : "people"}`}</span>
      </div>${ICON.chev}
    </a>`).join('')).join('') : '<p class="muted small" style="margin:0">Chats appear when you’re scheduled.</p>';

  app.innerHTML = `
    <h1>Hi ${esc(me.me.first || me.me.name)}</h1>
    ${isIOS && !standalone ? installHint() : ''}
    ${pushOn ? '' : `<section class="card">
      <h2>Turn on notifications</h2>
      <p class="muted" style="margin:0">Get your serving reminders and team messages on this phone.</p>
      <button class="btn" id="pushBtn">Turn on notifications</button>
      <div id="pushMsg"></div>
    </section>`}
    ${servingHtml}
    <div class="section-head"><h2>Your chats</h2></div>
    <div class="stack">${roomsHtml}</div>
    ${pushOn ? '<button class="btn ghost small" id="testPush">Send me a test notification</button>' : ''}
    <a class="small muted" href="/auth/logout" style="text-align:center;padding:12px">Sign out</a>`;
  document.getElementById('pushBtn')?.addEventListener('click', enablePush);
  document.getElementById('testPush')?.addEventListener('click', async (e) => {
    e.target.disabled = true;
    try { await api('/api/push/test', { method: 'POST', body: {} }); e.target.textContent = 'Sent! Check your notifications.'; }
    catch (err) { e.target.textContent = err.message; }
  });
}

async function enablePush() {
  const out = document.getElementById('pushMsg');
  try {
    if (!('serviceWorker' in navigator) || !('PushManager' in window)) {
      out.innerHTML = `<div class="error">${isIOS ? 'Add Nona Serves to your Home Screen first, then open it from there.' : 'This browser can’t receive notifications.'}</div>`;
      return;
    }
    const perm = await Notification.requestPermission();
    if (perm !== 'granted') { out.innerHTML = '<div class="error">Notifications are blocked. You can turn them on in your phone’s Settings for Nona Serves.</div>'; return; }
    const reg = await navigator.serviceWorker.ready;
    const key = Uint8Array.from(atob(ME.vapidPublicKey.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((ME.vapidPublicKey.length + 3) % 4)), (c) => c.charCodeAt(0));
    let sub = await reg.pushManager.getSubscription();
    if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
    await api('/api/push/subscribe', { method: 'POST', body: { subscription: sub.toJSON() } });
    await api('/api/push/test', { method: 'POST', body: {} });
    ME = await api('/api/me');
    renderHome();
  } catch (e) { out.innerHTML = `<div class="error">${esc(e.message)}</div>`; }
}

/* ---------------- Roster ---------------- */

let rosterState = { plan: null, time: 'all' };

async function renderRoster(planId) {
  setNav('roster');
  if (!ME.plans.length) { app.innerHTML = '<section class="card"><h2>No upcoming plans</h2><p class="muted" style="margin:0">Plans show up here after they sync from Planning Center.</p></section>'; return; }
  rosterState.plan = planId || rosterState.plan || ME.plans[0].id;
  app.innerHTML = '<p class="muted">Loading roster…</p>';
  let data;
  try { data = await api(`/api/roster?plan=${encodeURIComponent(rosterState.plan)}`); }
  catch (e) { app.innerHTML = `<div class="error">${esc(e.message)}</div>`; return; }
  if (rosterState.time !== 'all' && !data.times.some((t) => t.id === rosterState.time)) rosterState.time = 'all';
  const inTime = (p) => rosterState.time === 'all' || p.timeIds.includes(rosterState.time);
  const teams = data.teams.map((t) => ({ ...t, people: t.people.filter(inTime) })).filter((t) => t.people.length);
  const everyone = teams.flatMap((t) => t.people);
  const count = (s) => everyone.filter((p) => p.status === s).length;
  const allNums = everyone.filter((p) => p.status !== 'D').map((p) => p.phone);

  app.innerHTML = `
    <section class="card">
      ${ME.plans.length > 1 ? `<label class="field">Plan<select id="planSel">${ME.plans.map((p) => `<option value="${esc(p.id)}" ${p.id === rosterState.plan ? 'selected' : ''}>${esc(p.label)}${p.serviceType ? ' · ' + esc(p.serviceType) : ''}</option>`).join('')}</select></label>` : ''}
      <h1>${esc(data.plan.label)}</h1>
      ${data.times.length > 1 ? `<div class="seg" role="group" aria-label="Service time">
        <button data-time="all" class="${rosterState.time === 'all' ? 'on' : ''}">All</button>
        ${data.times.map((t) => `<button data-time="${esc(t.id)}" class="${rosterState.time === t.id ? 'on' : ''}">${esc(t.label)}</button>`).join('')}
      </div>` : ''}
      <div class="row small" style="gap:16px">
        <span><b>${count('C')}</b> confirmed</span><span><b class="status-U">${count('U')}</b> pending</span><span><b class="status-D">${count('D')}</b> declined</span>
      </div>
      ${allNums.filter(Boolean).length ? `<a class="btn ghost small" href="${smsGroup(allNums)}">Text everyone shown (${allNums.filter(Boolean).length})</a>` : ''}
    </section>
    ${teams.map((t) => `
      <section class="stack">
        <div class="section-head"><h2>${esc(t.name)}</h2>
          ${t.people.some((p) => p.phone) ? `<a class="small" style="font-weight:700;padding:8px 0" href="${smsGroup(t.people.filter((p) => p.status !== 'D').map((p) => p.phone))}">Text team</a>` : ''}
        </div>
        ${t.people.map((p) => `
          <div class="list-item">
            ${avatar(p)}
            <div class="grow stack" style="gap:0">
              <span style="font-weight:700">${esc(p.name)}${p.lead ? ' <span class="pill" style="font-size:11px;padding:1px 8px">Lead</span>' : ''}</span>
              <span class="small"><span class="status-${esc(p.status)}">${STATUS[p.status] || ''}</span> · ${esc(p.position || 'Team member')}${data.times.length > 1 && rosterState.time === 'all' ? ' · ' + esc(data.times.filter((x) => p.timeIds.includes(x.id)).map((x) => x.label).join(' & ')) : ''}</span>
            </div>
            ${p.phone ? `<a class="icon-btn" href="sms:${esc(phoneHref(p.phone))}" aria-label="Text ${esc(p.name)}">${ICON.text}</a>
            <a class="icon-btn solid" href="tel:${esc(phoneHref(p.phone))}" aria-label="Call ${esc(p.name)}">${ICON.phone}</a>` : '<span class="small muted">No phone</span>'}
          </div>`).join('')}
      </section>`).join('') || '<p class="muted">No one is scheduled for this time yet.</p>'}
    <a class="btn dark" href="#/compose/${encodeURIComponent(rosterState.plan)}">Write a message to the team</a>`;

  document.getElementById('planSel')?.addEventListener('change', (e) => { rosterState.time = 'all'; location.hash = `#/roster/${encodeURIComponent(e.target.value)}`; });
  app.querySelectorAll('[data-time]').forEach((b) => b.addEventListener('click', () => { rosterState.time = b.dataset.time; renderRoster(rosterState.plan); }));
}

/* ---------------- Chat ---------------- */

async function renderChat(roomId) {
  setNav('home');
  const room = ME.rooms.find((r) => r.id === roomId);
  if (!room) { app.innerHTML = '<div class="error">You’re not in this chat.</div>'; return; }
  let lastId = 0;
  const canAnnounce = ME.role.canLead;
  app.innerHTML = `
    <div class="row"><a href="#/" class="small" style="font-weight:700">‹ Home</a></div>
    <div class="stack" style="gap:2px"><h1 style="font-size:21px">${esc(room.name)}</h1>
      <span class="small muted">Only the ${room.members} people scheduled ${room.kind === 'team' ? 'on this team' : room.kind === 'time' ? 'for this service' : 'that day'}${room.kind === 'team' ? ' and its leads' : ''} are in this chat.</span></div>
    <div class="chat" id="chat"><p class="muted small">Loading…</p></div>
    <form class="composer" id="form">
      <textarea id="text" rows="1" placeholder="Message" aria-label="Message"></textarea>
      <button class="icon-btn solid" style="border:0;width:48px;height:48px;border-radius:50%" aria-label="Send">${ICON.send}</button>
    </form>
    ${canAnnounce ? '<label class="check small"><input type="checkbox" id="announce"> Send as an announcement (highlighted)</label>' : ''}`;
  const box = document.getElementById('chat');
  let first = true;
  async function load() {
    try {
      const data = await api(`/api/messages?room=${encodeURIComponent(roomId)}&after=${lastId}`);
      if (first) { box.innerHTML = data.messages.length ? '' : '<p class="muted small" id="empty">No messages yet. Say hi!</p>'; first = false; }
      if (data.messages.length) document.getElementById('empty')?.remove();
      for (const m of data.messages) {
        lastId = Math.max(lastId, m.id);
        const mine = m.person_id === data.me;
        const when = new Date(m.created_at).toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' });
        box.insertAdjacentHTML('beforeend', `<div class="msg ${mine ? 'me' : ''} ${m.kind === 'announcement' ? 'announcement' : ''}">
          <span class="who">${esc(mine ? 'You' : m.name)}${m.kind === 'announcement' ? ' · Announcement' : ''} · ${esc(when)}</span>
          <div class="bubble">${esc(m.body)}</div></div>`);
      }
      if (data.messages.length) window.scrollTo(0, document.body.scrollHeight);
    } catch (e) { if (e.message !== 'signed out') console.log(e); }
  }
  await load();
  clearInterval(pollTimer);
  pollTimer = setInterval(() => { if (document.visibilityState === 'visible') load(); }, 4000);
  const text = document.getElementById('text');
  text.addEventListener('input', () => { text.style.height = 'auto'; text.style.height = Math.min(140, text.scrollHeight) + 'px'; });
  document.getElementById('form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const body = text.value.trim();
    if (!body) return;
    text.value = ''; text.style.height = 'auto';
    try { await api('/api/messages', { method: 'POST', body: { room: roomId, body, announce: document.getElementById('announce')?.checked } }); await load(); }
    catch (err) { text.value = body; alert(err.message); }
  });
}

/* ---------------- Compose (leader message) ---------------- */

const EMOJI = [[/greet/i, '👋'], [/usher/i, '🪑'], [/park/i, '🚗'], [/new|welcome|host|connect/i, '🎉'], [/coffee|cafe|café/i, '☕'], [/kid|child/i, '🧸'], [/prayer/i, '🙏'], [/security|safety/i, '🛡️'], [/info|guest/i, '💁']];
const emojiFor = (pos) => (EMOJI.find(([re]) => re.test(pos)) || [null, '⭐'])[1];

async function renderCompose(planId) {
  setNav('compose');
  if (!ME.plans.length) { app.innerHTML = '<section class="card"><h2>No upcoming plans</h2></section>'; return; }
  const pid = planId || rosterState.plan || ME.plans[0].id;
  app.innerHTML = '<p class="muted">Loading…</p>';
  let data;
  try { data = await api(`/api/roster?plan=${encodeURIComponent(pid)}`); } catch (e) { app.innerHTML = `<div class="error">${esc(e.message)}</div>`; return; }
  const rooms = ME.rooms.filter((r) => r.planId === pid && (ME.role.coordinator || r.kind !== 'day' || true));
  const teamOptions = data.teams;
  const firstStart = data.times[0]?.startsAt;
  const dayName = firstStart ? new Date(firstStart).toLocaleDateString([], { weekday: 'long' }) : '';
  const prevDay = firstStart ? new Date(new Date(firstStart).getTime() - 86400000).toLocaleDateString([], { weekday: 'long' }) : 'Saturday';
  const dateShort = firstStart ? new Date(firstStart).toLocaleDateString([], { month: 'numeric', day: 'numeric' }) : '';
  const state = {
    room: (rooms.find((r) => r.kind === 'team' && ME.role.leadTeamIds.includes(r.teamId)) || rooms.find((r) => r.kind === 'day') || rooms[0])?.id,
    greetDay: prevDay, from: ME.me.first || '', coordinator: '',
    teamIds: teamOptions.filter((t) => ME.role.coordinator || ME.role.leadTeamIds.includes(t.id)).map((t) => t.id),
    notes: Object.fromEntries(data.times.map((t) => [t.id, ''])),
    reminders: [''], when: 'now', sendAt: '',
  };

  function build() {
    const teamNames = teamOptions.filter((t) => state.teamIds.includes(t.id)).map((t) => t.name);
    let m = `☀️Happy ${state.greetDay}! ☀️\nIt’s ${state.from} from Nona Church${teamNames.length === 1 ? ' ' + teamNames[0] + ' team' : ''}.\n\n🗓️Schedule for ${dateShort}${dayName ? ' (' + dayName + ')' : ''}\n`;
    if (state.coordinator.trim()) m += `🫡 Coordinator: ${state.coordinator.trim()}\n`;
    for (const t of data.times) {
      m += `\n⏰${t.label}${t.endLabel ? '–' + t.endLabel : ''} service\n`;
      if (state.notes[t.id].trim()) m += `${state.notes[t.id].trim()}\n`;
      m += '\n';
      const byPos = {};
      for (const team of teamOptions.filter((x) => state.teamIds.includes(x.id))) {
        for (const p of team.people.filter((p) => p.status !== 'D' && p.timeIds.includes(t.id))) {
          const pos = p.position || team.name;
          (byPos[pos] ||= []).push(p.first + (p.lead ? ' (lead)' : ''));
        }
      }
      const lines = Object.entries(byPos).map(([pos, names]) => `${emojiFor(pos)}${pos}: ${names.join(', ')}`);
      m += lines.length ? lines.join('\n') + '\n' : '(no one scheduled yet)\n';
    }
    const rems = state.reminders.map((r) => r.trim()).filter(Boolean);
    if (rems.length) m += `\nReminders:\n\n${rems.join('\n\n')}`;
    return m.trim();
  }

  function draw() {
    app.innerHTML = `
      <h1>Team message</h1>
      <p class="muted small" style="margin:0">Names and positions fill in from Planning Center. ${esc(data.plan.label)}</p>
      <section class="card">
        <label class="field">Send to<select id="room">${rooms.map((r) => `<option value="${esc(r.id)}" ${r.id === state.room ? 'selected' : ''}>${esc(r.name)} (${r.members})</option>`).join('')}</select></label>
        <span class="small muted">Only people scheduled in that group get it, by push notification and in the chat.</span>
      </section>
      <section class="card">
        <h2>Greeting</h2>
        <label class="field">Happy…<input id="greetDay" value="${esc(state.greetDay)}"></label>
        <label class="field">From<input id="from" value="${esc(state.from)}"></label>
        <label class="field">Coordinator this weekend (optional)<input id="coordinator" value="${esc(state.coordinator)}"></label>
      </section>
      ${teamOptions.length > 1 ? `<section class="card"><h2>Teams to list</h2>${teamOptions.map((t) => `<label class="check"><input type="checkbox" data-team="${esc(t.id)}" ${state.teamIds.includes(t.id) ? 'checked' : ''}> ${esc(t.name)}</label>`).join('')}</section>` : ''}
      ${data.times.map((t) => `<section class="card"><div class="row"><h2 class="grow">${esc(t.label)} service</h2></div>
        <label class="field">Arrival instructions<textarea rows="3" data-note="${esc(t.id)}" placeholder="Please arrive at … for huddle">${esc(state.notes[t.id])}</textarea></label></section>`).join('')}
      <section class="card"><h2>Reminders</h2>
        ${state.reminders.map((r, i) => `<div class="row" style="align-items:flex-start"><textarea class="grow" rows="3" data-rem="${i}" aria-label="Reminder">${esc(r)}</textarea>
          <button class="icon-btn" data-remdel="${i}" aria-label="Remove reminder" style="border:1px solid #D6D1C4">✕</button></div>`).join('')}
        <button class="btn ghost small" id="addRem">+ Add reminder</button></section>
      <section class="card"><h2>Preview</h2><div class="preview"><div id="preview">${esc(build())}</div></div></section>
      <section class="card">
        <div class="seg" role="group" aria-label="When"><button data-when="now" class="${state.when === 'now' ? 'on' : ''}">Send now</button><button data-when="later" class="${state.when === 'later' ? 'on' : ''}">Schedule</button></div>
        ${state.when === 'later' ? `<label class="field">Send at<input type="datetime-local" id="sendAt" value="${esc(state.sendAt)}"></label>` : ''}
        <button class="btn" id="send">${state.when === 'later' ? 'Schedule message' : 'Send message'}</button>
        <div id="out"></div>
      </section>
      <section class="card" id="schedList" hidden></section>`;
    const upd = () => { document.getElementById('preview').textContent = build(); };
    const bind = (id, key) => document.getElementById(id).addEventListener('input', (e) => { state[key] = e.target.value; upd(); });
    bind('greetDay', 'greetDay'); bind('from', 'from'); bind('coordinator', 'coordinator');
    document.getElementById('room').addEventListener('change', (e) => { state.room = e.target.value; });
    app.querySelectorAll('[data-team]').forEach((c) => c.addEventListener('change', () => {
      state.teamIds = [...app.querySelectorAll('[data-team]:checked')].map((x) => x.dataset.team); upd();
    }));
    app.querySelectorAll('[data-note]').forEach((t) => t.addEventListener('input', () => { state.notes[t.dataset.note] = t.value; upd(); }));
    app.querySelectorAll('[data-rem]').forEach((t) => t.addEventListener('input', () => { state.reminders[+t.dataset.rem] = t.value; upd(); }));
    app.querySelectorAll('[data-remdel]').forEach((b) => b.addEventListener('click', () => { state.reminders.splice(+b.dataset.remdel, 1); draw(); }));
    document.getElementById('addRem').addEventListener('click', () => { state.reminders.push(''); draw(); });
    app.querySelectorAll('[data-when]').forEach((b) => b.addEventListener('click', () => { state.when = b.dataset.when; draw(); }));
    document.getElementById('sendAt')?.addEventListener('input', (e) => { state.sendAt = e.target.value; });
    document.getElementById('send').addEventListener('click', async (e) => {
      const out = document.getElementById('out');
      const body = { room: state.room, body: build(), announce: true };
      if (state.when === 'later') {
        if (!state.sendAt) { out.innerHTML = '<div class="error">Pick a date and time.</div>'; return; }
        body.sendAt = new Date(state.sendAt).getTime();
        if (body.sendAt < Date.now() + 60000) { out.innerHTML = '<div class="error">Pick a time in the future.</div>'; return; }
      }
      e.target.disabled = true;
      try {
        const r = await api('/api/messages', { method: 'POST', body });
        out.innerHTML = `<div class="notice">${r.scheduled ? `Scheduled for ${new Date(body.sendAt).toLocaleString([], { weekday: 'long', hour: 'numeric', minute: '2-digit' })}. It goes out within 5 minutes of that time.` : 'Sent! Your team is getting it now.'}</div>`;
        loadScheduled();
      } catch (err) { out.innerHTML = `<div class="error">${esc(err.message)}</div>`; }
      e.target.disabled = false;
    });
    loadScheduled();
  }

  async function loadScheduled() {
    const el = document.getElementById('schedList');
    try {
      const { scheduled } = await api('/api/scheduled');
      if (!scheduled.length) { el.hidden = true; return; }
      el.hidden = false;
      el.innerHTML = `<h2>Scheduled messages</h2>${scheduled.map((s) => `<div class="row"><div class="grow small"><b>${new Date(s.send_at).toLocaleString([], { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}</b><br><span class="muted">${esc(s.body.slice(0, 90))}…</span></div>
        <button class="btn ghost small" data-cancel="${s.id}">Cancel</button></div>`).join('')}`;
      el.querySelectorAll('[data-cancel]').forEach((b) => b.addEventListener('click', async () => { await api('/api/scheduled/cancel', { method: 'POST', body: { id: +b.dataset.cancel } }); loadScheduled(); }));
    } catch { el.hidden = true; }
  }

  if (!rooms.length) { app.innerHTML = '<div class="error">You don’t lead any chats for this plan.</div>'; return; }
  draw();
}

/* ---------------- Reminders (coordinators) ---------------- */

async function renderReminders() {
  setNav('reminders');
  const s = await api('/api/settings');
  const r = s.reminders;
  const hh = (t) => t || '18:00';
  app.innerHTML = `
    <h1>Automatic reminders</h1>
    <p class="muted small" style="margin:0">Sent by push to each person scheduled in Planning Center (people who have turned on notifications).</p>
    <section class="card">
      <label class="check"><input type="checkbox" id="on3" ${r.threeDay?.on ? 'checked' : ''}> <b>3 days before</b></label>
      <label class="field">Send at<input type="time" id="time3" value="${esc(hh(r.threeDay?.time))}"></label>
      <div class="preview"><div>Hi Gloria! You’re serving Thursday at the 3:30 PM service as a Greeter. Tap to see your team and arrival time.</div></div>
    </section>
    <section class="card">
      <label class="check"><input type="checkbox" id="onD" ${r.dayOf?.on ? 'checked' : ''}> <b>Day of: a kind note</b></label>
      <label class="field">Hours before their first service<input type="number" id="hrs" min="1" max="12" value="${esc(r.dayOf?.hoursBefore ?? 3)}"></label>
      <span class="small muted">Each person gets one of these. {first name} and {service} fill in automatically.</span>
      <div class="stack" id="notes">${(r.notes || []).map((n, i) => `<div class="row" style="align-items:flex-start"><textarea class="grow" rows="3" data-n="${i}" aria-label="Day-of message">${esc(n)}</textarea><button class="icon-btn" data-ndel="${i}" aria-label="Remove" style="border:1px solid #D6D1C4">✕</button></div>`).join('')}</div>
      <button class="btn ghost small" id="addNote">+ Add a message</button>
      <button class="btn ghost small" id="testNote">Send me one now</button>
    </section>
    <button class="btn" id="save">Save</button>
    <div id="out"></div>`;
  const notes = [...(r.notes || [])];
  const collect = () => ({
    threeDay: { on: document.getElementById('on3').checked, time: document.getElementById('time3').value || '18:00' },
    dayOf: { on: document.getElementById('onD').checked, hoursBefore: Number(document.getElementById('hrs').value) || 3 },
    notes: [...app.querySelectorAll('[data-n]')].map((t) => t.value),
  });
  app.querySelectorAll('[data-ndel]').forEach((b) => b.addEventListener('click', async () => {
    const c = collect(); c.notes.splice(+b.dataset.ndel, 1); await api('/api/settings', { method: 'POST', body: { reminders: c } }); renderReminders();
  }));
  document.getElementById('addNote').addEventListener('click', async () => {
    const c = collect(); c.notes.push(''); await api('/api/settings', { method: 'POST', body: { reminders: c } }); renderReminders();
  });
  document.getElementById('save').addEventListener('click', async () => {
    await api('/api/settings', { method: 'POST', body: { reminders: collect() } });
    document.getElementById('out').innerHTML = '<div class="notice">Saved.</div>';
  });
  document.getElementById('testNote').addEventListener('click', async () => {
    await api('/api/settings', { method: 'POST', body: { reminders: collect() } });
    const res = await api('/api/reminders/test', { method: 'POST', body: {} });
    document.getElementById('out').innerHTML = `<div class="notice">Sent to your phone: “${esc(res.text)}”</div>`;
  });
  void notes;
}

/* ---------------- Setup (coordinators) ---------------- */

async function renderSetup() {
  setNav('setup');
  const s = await api('/api/settings');
  let types = [];
  let typesErr = '';
  if (s.setup.pcoToken) { try { types = (await api('/api/service-types')).serviceTypes; } catch (e) { typesErr = e.message; } }
  const fmt = (t) => t ? new Date(t).toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' }) : 'never';
  app.innerHTML = `
    <h1>Setup</h1>
    <section class="card">
      <h2>Connection</h2>
      <div class="small">${s.setup.pcoToken ? '✅' : '❌'} Planning Center token ${s.setup.pcoToken ? 'connected' : 'missing (PCO_APP_ID / PCO_SECRET)'}</div>
      <div class="small">${s.setup.oauth ? '✅' : '❌'} Sign in with Planning Center ${s.setup.oauth ? 'connected' : 'missing (OAUTH_CLIENT_ID / OAUTH_CLIENT_SECRET)'}</div>
      <div class="small">Last sync: <b>${fmt(s.lastSync)}</b> · ${s.counts.plans} plans · ${s.counts.people} people · ${s.counts.phones} phone numbers · ${s.counts.devices} phones with notifications</div>
      ${s.syncLog[0] && !s.syncLog[0].ok ? `<div class="error">Last sync problem: ${esc(s.syncLog[0].note)}</div>` : ''}
      <button class="btn ghost small" id="sync">Sync now</button>
      <div id="syncOut"></div>
    </section>
    <section class="card">
      <h2>Service types to include</h2>
      ${typesErr ? `<div class="error">${esc(typesErr)}</div>` : ''}
      ${types.map((t) => `<label class="check"><input type="checkbox" data-st="${esc(t.id)}" ${s.serviceTypeIds.includes(t.id) ? 'checked' : ''}> ${esc(t.name)}</label>`).join('') || '<span class="muted small">Connect the Planning Center token to see service types.</span>'}
    </section>
    <section class="card">
      <h2>Teams</h2>
      <label class="field">Only these teams (comma separated; leave empty for all teams)<input id="teams" value="${esc(s.teamNames.join(', '))}" placeholder="Guest Services"></label>
      <label class="field">Days ahead to show<input type="number" id="days" min="1" max="60" value="${esc(s.daysAhead)}"></label>
    </section>
    <section class="card">
      <h2>Coordinators</h2>
      <span class="small muted">Coordinators see every roster and chat and manage reminders. Team leaders come from Planning Center automatically.</span>
      <div class="small">Always: ${esc(s.envCoordinators.join(', '))}</div>
      <label class="field">More coordinators (emails, comma separated)<input id="coords" value="${esc(s.coordinatorEmails.join(', '))}"></label>
    </section>
    <button class="btn" id="save">Save</button>
    <div id="out"></div>`;
  document.getElementById('save').addEventListener('click', async () => {
    const split = (v) => v.split(',').map((x) => x.trim()).filter(Boolean);
    await api('/api/settings', { method: 'POST', body: {
      serviceTypeIds: [...app.querySelectorAll('[data-st]:checked')].map((x) => x.dataset.st),
      teamNames: split(document.getElementById('teams').value),
      coordinatorEmails: split(document.getElementById('coords').value),
      daysAhead: Number(document.getElementById('days').value) || 14,
    } });
    document.getElementById('out').innerHTML = '<div class="notice">Saved. Tap “Sync now” to pull the schedule.</div>';
  });
  document.getElementById('sync').addEventListener('click', async (e) => {
    e.target.disabled = true; e.target.textContent = 'Syncing…';
    try {
      const r = await api('/api/sync', { method: 'POST', body: {} });
      document.getElementById('syncOut').innerHTML = `<div class="${r.ok ? 'notice' : 'error'}">${esc(r.note === 'ok' ? 'Synced.' : r.note)}</div>`;
      ME = await api('/api/me');
      setTimeout(renderSetup, 800);
    } catch (err) { document.getElementById('syncOut').innerHTML = `<div class="error">${esc(err.message)}</div>`; }
    e.target.disabled = false; e.target.textContent = 'Sync now';
  });
}

/* ---------------- router ---------------- */

async function route() {
  clearInterval(pollTimer);
  if (!ME) {
    try { ME = await api('/api/me'); } catch { return; }
  }
  const [, page, arg] = (location.hash || '#/').split('/');
  const a = arg ? decodeURIComponent(arg) : undefined;
  try {
    if (page === 'roster' && ME.role.canLead) return await renderRoster(a);
    if (page === 'compose' && ME.role.canLead) return await renderCompose(a);
    if (page === 'chat' && a) return await renderChat(a);
    if (page === 'reminders' && ME.role.coordinator) return await renderReminders();
    if (page === 'setup' && ME.role.coordinator) return await renderSetup();
    ME = await api('/api/me');
    return renderHome();
  } catch (e) {
    if (e.message !== 'signed out') app.innerHTML = `<div class="error">${esc(e.message)}</div>`;
  }
}

window.addEventListener('hashchange', route);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && (location.hash || '#/') === '#/') { ME = null; route(); }
});
if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js');
route();
