// Web Push (RFC 8030/8291/8292) using only WebCrypto, so no outside service is needed.
import { b64url, unb64url, concat, enc } from './util.js';
import { getSetting, setSetting } from './db.js';

export async function getVapid(db) {
  let v = await getSetting(db, 'vapid');
  if (!v) {
    const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    const priv = await crypto.subtle.exportKey('jwk', kp.privateKey);
    const pub = new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey));
    v = { privateJwk: priv, publicKey: b64url(pub) };
    await setSetting(db, 'vapid', v);
  }
  return v;
}

async function vapidHeader(endpoint, vapid, contact) {
  const aud = new URL(endpoint).origin;
  const header = b64url(enc.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const claims = b64url(enc.encode(JSON.stringify({ aud, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: contact })));
  const key = await crypto.subtle.importKey('jwk', vapid.privateJwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, enc.encode(`${header}.${claims}`)));
  return `vapid t=${header}.${claims}.${b64url(sig)}, k=${vapid.publicKey}`;
}

async function hkdf(salt, ikm, info, length) {
  const key = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, key, length * 8));
}

export async function encrypt(sub, payload) {
  const uaPublic = unb64url(sub.p256dh);
  const authSecret = unb64url(sub.auth);
  const asKeys = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const asPublic = new Uint8Array(await crypto.subtle.exportKey('raw', asKeys.publicKey));
  const uaKey = await crypto.subtle.importKey('raw', uaPublic, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: uaKey }, asKeys.privateKey, 256));

  const keyInfo = concat(enc.encode('WebPush: info\0'), uaPublic, asPublic);
  const ikm = await hkdf(authSecret, shared, keyInfo, 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, enc.encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(salt, ikm, enc.encode('Content-Encoding: nonce\0'), 12);

  const aes = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const plain = concat(enc.encode(payload), new Uint8Array([2]));
  const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, aes, plain));

  const rs = new Uint8Array([0, 0, 16, 0]); // 4096
  return concat(salt, rs, new Uint8Array([asPublic.length]), asPublic, cipher);
}

// Returns 'ok' | 'gone' | 'error'
export async function sendPush(env, sub, message) {
  const vapid = await getVapid(env.DB);
  const body = await encrypt(sub, JSON.stringify(message));
  const res = await fetch(sub.endpoint, {
    method: 'POST',
    headers: {
      Authorization: await vapidHeader(sub.endpoint, vapid, env.PUSH_CONTACT || 'mailto:admin@example.com'),
      'Content-Encoding': 'aes128gcm',
      'Content-Type': 'application/octet-stream',
      TTL: '86400',
      Urgency: 'high',
    },
    body,
  });
  if (res.status === 404 || res.status === 410) return 'gone';
  if (!res.ok) {
    console.log('push failed', res.status, await res.text().catch(() => ''));
    return 'error';
  }
  return 'ok';
}

export async function queuePush(db, personIds, title, body, url) {
  const now = Date.now();
  const unique = [...new Set(personIds)];
  if (!unique.length) return;
  await db.batch(unique.flatMap((pid) => [
    db.prepare('INSERT INTO push_queue (person_id, title, body, url, created_at) VALUES (?, ?, ?, ?, ?)').bind(pid, title, body, url, now),
    // The same note goes in the person's Updates list, so it shows with a red dot in the app too.
    db.prepare('INSERT INTO inbox (person_id, title, body, url, created_at) VALUES (?, ?, ?, ?, ?)').bind(pid, title, body, url, now),
  ]));
}

// Sends queued pushes, spending at most `budget` network calls. Returns calls used.
export async function drainPushQueue(env, budget) {
  const db = env.DB;
  let used = 0;
  const rows = (await db.prepare('SELECT * FROM push_queue WHERE tries < 3 ORDER BY id LIMIT 60').all()).results;
  for (const item of rows) {
    const subs = (await db.prepare('SELECT * FROM subscriptions WHERE person_id = ?').bind(item.person_id).all()).results;
    if (used + subs.length > budget) break;
    let failed = false;
    for (const sub of subs) {
      used++;
      try {
        const r = await sendPush(env, sub, { title: item.title, body: item.body, url: item.url });
        if (r === 'gone') await db.prepare('DELETE FROM subscriptions WHERE endpoint = ?').bind(sub.endpoint).run();
        if (r === 'error') failed = true;
      } catch (e) { console.log('push error', e.message); failed = true; }
    }
    if (failed) await db.prepare('UPDATE push_queue SET tries = tries + 1 WHERE id = ?').bind(item.id).run();
    else await db.prepare('DELETE FROM push_queue WHERE id = ?').bind(item.id).run();
  }
  // Drop anything stale (over a day old) so old notifications never arrive late.
  await db.prepare('DELETE FROM push_queue WHERE created_at < ? OR tries >= 3').bind(Date.now() - 86400000).run();
  return used;
}
