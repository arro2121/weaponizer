// Weaponizer on Cloudflare: serves the game, relays 1v1 matches, and (optionally) runs the AI forge.
export class Room {
  constructor(state, env) { this.state = state; this.peers = new Map(); }
  async fetch(req) {
    if (req.headers.get('Upgrade') !== 'websocket') return new Response('Expected a WebSocket', { status: 426 });
    if (this.peers.size >= 4) return new Response('This match is full', { status: 403 });
    const pair = new WebSocketPair(); const [client, server] = Object.values(pair); server.accept();
    const id = crypto.randomUUID().replace(/-/g, '').slice(0, 12);
    // tell the newcomer who is here, and everyone else that someone joined
    server.send(JSON.stringify({ t: 'hello', id, list: [...this.peers].map(([peer, v]) => ({ peer, presence: v.p })) }));
    this.others(id, { t: 'j', peer: id });
    this.peers.set(id, { ws: server, p: {} });
    server.addEventListener('message', ev => {
      if (typeof ev.data !== 'string' || ev.data.length > 6000) return;
      let m; try { m = JSON.parse(ev.data); } catch { return; }
      if (!m || m.t !== 'p' || !m.s || typeof m.s !== 'object') return;
      const me = this.peers.get(id); if (!me) return;
      for (const k in m.s) { if (m.s[k] === null) delete me.p[k]; else me.p[k] = m.s[k]; }
      this.others(id, { t: 'u', peer: id, s: m.s }); // forward only what changed, straight away
    });
    const bye = () => { if (this.peers.delete(id)) this.others(id, { t: 'l', peer: id }); };
    server.addEventListener('close', bye); server.addEventListener('error', bye);
    return new Response(null, { status: 101, webSocket: client });
  }
  others(from, obj) { const msg = JSON.stringify(obj); for (const [k, v] of this.peers) if (k !== from) { try { v.ws.send(msg); } catch {} } }
}

// ---------- daily AI forge limit ----------
// One counter per player per day, plus one for the whole game per day (a safety net for your Anthropic bill).
// A "forge" is one new idea: the design call and its picture calls all share the same idea, so they count once.
export class Limits {
  constructor(state) { this.state = state; }
  async fetch(req) {
    const { key, max, calls, peek } = await req.json();
    const st = this.state.storage;
    let m = (await st.get('m')) || {};
    const used = Object.keys(m).length;
    if (peek) return Response.json({ used });
    if (m[key] != null) {
      if (m[key] >= calls) return Response.json({ ok: false, why: 'calls', used, max });
      m[key]++; await st.put('m', m); return Response.json({ ok: true, used, max, left: max - used });
    }
    if (used >= max) return Response.json({ ok: false, why: 'limit', used, max, left: 0 });
    m[key] = 1; await st.put('m', m);
    if (!(await st.getAlarm())) await st.setAlarm(Date.now() + 26 * 3600 * 1000); // tidy up after the day
    return Response.json({ ok: true, used: used + 1, max, left: max - used - 1 });
  }
  async alarm() { await this.state.storage.deleteAll(); }
}

/* ---------- ranked ladder: ratings change only when both players report the same result ---------- */
const BADNAME=/(fuck|shit|bitch|cunt|dick|cock|pussy|nigg|fag|slut|whore|rape|nazi|hitler|porn|sex|penis|vagina|retard|kike|spic|chink)/i;
const PID=/^[a-z0-9]{10,16}$/;
function cleanName(n){n=String(n||'').replace(/[^A-Za-z0-9 _.-]/g,'').trim().slice(0,16);if(n.length<3||BADNAME.test(n.replace(/[^a-z]/gi,'')))return '';return n}
const LRANKS=[[0,'Bronze'],[1050,'Silver'],[1150,'Gold'],[1275,'Platinum'],[1400,'Diamond'],[1550,'Champion']];
const lrank=r=>{let k=LRANKS[0][1];for(const x of LRANKS)if(r>=x[0])k=x[1];return k};
/* seasons last one calendar month; Season 1 is December 2026 */
function seasonNow(){const d=new Date();const n=(d.getUTCFullYear()-2026)*12+d.getUTCMonth()-11+1;const end=Date.UTC(d.getUTCFullYear(),d.getUTCMonth()+1,1);return{n:Math.max(1,n),ends:end}}
export class Ladder {
  constructor(state) { this.state = state; this.sql = state.storage.sql;
    this.sql.exec('CREATE TABLE IF NOT EXISTS p(id TEXT PRIMARY KEY, n TEXT, r INTEGER, w INTEGER, l INTEGER, t INTEGER)');
    this.sql.exec('CREATE TABLE IF NOT EXISTS m(k TEXT PRIMARY KEY, a TEXT, win INTEGER, opp TEXT, ip TEXT, t INTEGER)');
    this.sql.exec('CREATE TABLE IF NOT EXISTS pr(k TEXT PRIMARY KEY, c INTEGER, d TEXT)');
    this.sql.exec('CREATE TABLE IF NOT EXISTS ws(n TEXT PRIMARY KEY, p INTEGER, v INTEGER, b INTEGER)');
    for (const q of ["ALTER TABLE p ADD COLUMN s INTEGER DEFAULT 0", "ALTER TABLE p ADD COLUMN pk INTEGER DEFAULT 1000", "ALTER TABLE p ADD COLUMN ti TEXT DEFAULT ''", "ALTER TABLE m ADD COLUMN x TEXT DEFAULT ''"]) { try { this.sql.exec(q) } catch (e) { } } }
  /* a new season: keep half of the gap to 1000, record last season's best rank as a title */
  season(id) { const S = seasonNow().n; const p = [...this.sql.exec('SELECT id,r,w,l,s,pk,ti FROM p WHERE id=?', id)][0]; if (!p || (p.s || 0) >= S) return;
    let ti = p.ti || ''; if ((p.w + p.l) > 0 && p.s) ti = (ti ? ti + ',' : '') + 'S' + p.s + ' ' + lrank(p.pk || p.r);
    const r = Math.round(1000 + (p.r - 1000) * .5); this.sql.exec('UPDATE p SET r=?, w=0, l=0, s=?, pk=?, ti=? WHERE id=?', r, S, r, ti.split(',').slice(-6).join(','), id) }
  stat(n, f) { if (!n || typeof n !== 'string') return; n = n.toLowerCase().slice(0, 48); this.sql.exec('INSERT OR IGNORE INTO ws(n,p,v,b) VALUES(?,0,0,0)', n); this.sql.exec(`UPDATE ws SET ${f}=${f}+1 WHERE n=?`, n) }
  get(id) { this.season(id); const r = [...this.sql.exec('SELECT id,n,r,w,l,pk,ti FROM p WHERE id=?', id)]; return r[0] || null }
  ensure(id, n) { let p = this.get(id); if (!p) { this.sql.exec('INSERT INTO p(id,n,r,w,l,t,s,pk,ti) VALUES(?,?,1000,0,0,?,?,1000,?)', id, n || ('Player ' + id.slice(0, 4).toUpperCase()), Date.now(), seasonNow().n, ''); p = this.get(id) } else if (n && n !== p.n) { this.sql.exec('UPDATE p SET n=? WHERE id=?', n, id); p.n = n } return p }
  me(id) { const p = this.get(id); if (!p) return null; const sx = 0; const pos = [...this.sql.exec('SELECT COUNT(*) AS c FROM p WHERE r>? AND (w+l)>0 AND s=?', p.r, seasonNow().n)][0].c + 1; return { ...p, pos } }
  async fetch(req) {
    const b = await req.json().catch(() => ({}));
    this.sql.exec('DELETE FROM m WHERE t<?', Date.now() - 86400000);
    if (b.op === 'top') { const sn = seasonNow(); const top = [...this.sql.exec('SELECT n,r,w,l,ti FROM p WHERE (w+l)>0 AND s=? ORDER BY r DESC, w DESC LIMIT 50', sn.n)]; const total = [...this.sql.exec('SELECT COUNT(*) AS c FROM p WHERE (w+l)>0 AND s=?', sn.n)][0].c; return Response.json({ top, total, season: sn, me: PID.test(b.pid || '') ? this.me(b.pid) : null }) }
    if (b.op === 'meta') { const pick = [...this.sql.exec('SELECT n,p,v,b FROM ws WHERE p>0 ORDER BY p DESC LIMIT 25')]; const ban = [...this.sql.exec('SELECT n,p,v,b FROM ws WHERE b>0 ORDER BY b DESC LIMIT 10')]; const games = [...this.sql.exec('SELECT COALESCE(SUM(p),0)/2 AS g FROM ws')][0].g; return Response.json({ pick, ban, games }) }
    if (b.op === 'name') { if (!PID.test(b.pid || '')) return Response.json({ ok: false }); const n = cleanName(b.name); if (!n) return Response.json({ ok: false, why: 'name' }); this.ensure(b.pid, n); return Response.json({ ok: true, me: this.me(b.pid) }) }
    if (b.op === 'report') {
      const { pid, opp, k, ip } = b, win = b.win ? 1 : 0;
      if (!PID.test(pid || '') || !PID.test(opp || '') || pid === opp || typeof k !== 'string' || k.length > 140) return Response.json({ ok: false });
      this.ensure(pid, cleanName(b.name)); this.ensure(opp, '');
      const row = [...this.sql.exec('SELECT * FROM m WHERE k=?', k)][0];
      const X = JSON.stringify({ w: String(b.mine || '').slice(0, 48), b: (Array.isArray(b.bans) ? b.bans : []).slice(0, 2).map(x => String(x).slice(0, 48)) });
      if (!row) { this.sql.exec('INSERT OR IGNORE INTO m(k,a,win,opp,ip,t,x) VALUES(?,?,?,?,?,?,?)', k, pid, win, opp, ip || '', Date.now(), X); return Response.json({ ok: true, pending: true, me: this.me(pid) }) }
      if (row.a === pid) return Response.json({ ok: true, pending: true, me: this.me(pid) });
      this.sql.exec('DELETE FROM m WHERE k=?', k);
      if (row.a !== opp || row.opp !== pid || row.win === win) return Response.json({ ok: false, why: 'mismatch', me: this.me(pid) });
      if (row.ip && ip && row.ip === ip) return Response.json({ ok: false, why: 'same', me: this.me(pid) });
      /* the same two players count at most 5 times a day */
      const day = new Date().toISOString().slice(0, 10), pk = [pid, opp].sort().join('|'); const pc = [...this.sql.exec('SELECT c,d FROM pr WHERE k=?', pk)][0];
      const c = pc && pc.d === day ? pc.c : 0; if (c >= 5) return Response.json({ ok: false, why: 'cap', me: this.me(pid) });
      this.sql.exec('INSERT OR REPLACE INTO pr(k,c,d) VALUES(?,?,?)', pk, c + 1, day);
      const A = this.get(pid), B = this.get(opp), W = win ? A : B, L = win ? B : A;
      const ex = 1 / (1 + Math.pow(10, (L.r - W.r) / 400)), kW = (W.w + W.l) < 10 ? 40 : 32, kL = (L.w + L.l) < 10 ? 40 : 32;
      const dW = Math.max(1, Math.round(kW * (1 - ex))), dL = Math.max(1, Math.round(kL * (1 - ex)));
      this.sql.exec('UPDATE p SET r=r+?, w=w+1, t=? WHERE id=?', dW, Date.now(), W.id);
      this.sql.exec('UPDATE p SET r=MAX(0,r-?), l=l+1, t=? WHERE id=?', dL, Date.now(), L.id);
      this.sql.exec('UPDATE p SET pk=MAX(COALESCE(pk,1000),r) WHERE id=?', W.id);
      /* weapon stats from ranked draft games */
      try { const a = JSON.parse(X), o = JSON.parse(row.x || '{}'); const mine = a.w, theirs = o.w;
        if (mine) { this.stat(mine, 'p'); if (win) this.stat(mine, 'v') } if (theirs) { this.stat(theirs, 'p'); if (!win) this.stat(theirs, 'v') }
        for (const n of [...(a.b || []), ...(o.b || [])]) this.stat(n, 'b') } catch (e) { }
      return Response.json({ ok: true, applied: true, delta: win ? dW : -dL, me: this.me(pid) })
    }
    return Response.json({ ok: false })
  }
}
async function ladder(env, body) { if (!env.LADDER) return { ok: false, why: 'off' }; const st = env.LADDER.get(env.LADDER.idFromName('main')); return st.fetch('https://ladder/', { method: 'POST', body: JSON.stringify(body) }).then(r => r.json()) }
async function limitCheck(env, req, ideaKey) {
  if (!env.LIMITS) return { ok: true, left: -1 };
  const day = new Date().toISOString().slice(0, 10);
  const ip = req.headers.get('cf-connecting-ip') || 'unknown';
  const perPlayer = +env.DAILY_FORGES || 10, total = +env.DAILY_TOTAL || 200;
  const ask = (name, key, max) => env.LIMITS.get(env.LIMITS.idFromName(name)).fetch('https://limits/', { method: 'POST', body: JSON.stringify({ key, max, calls: 8 }) }).then(r => r.json());
  const me = await ask('p:' + day + ':' + ip, ideaKey, perPlayer);
  if (!me.ok) return me;
  const all = await ask('all:' + day, ip + '|' + ideaKey, total);
  if (!all.ok) return { ...all, why: all.why === 'limit' ? 'total' : all.why };
  return me;
}

const sleep = ms => new Promise(r => setTimeout(r, ms));
async function claudeAsk(env, prompt, tier) {
  // Cheap and fast: Haiku for drawings and quick calls, Sonnet for designing the weapon.
  const models = (tier === 'quick' ? [env.QUICK_MODEL, 'claude-haiku-5-5', 'claude-sonnet-5-6'] : [env.MODEL, 'claude-sonnet-5-6', 'claude-haiku-5-5']).filter(Boolean);
  let code = 'busy', detail = '';
  for (const model of models) {
    for (let attempt = 0; attempt < 2; attempt++) {
      let r;
      try {
        r = await fetch('https://api.anthropic.com/v1/messages', {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-api-key': String(env.ANTHROPIC_API_KEY).trim(), 'anthropic-version': '2023-06-01' },
          body: JSON.stringify({ model, max_tokens: tier === 'quick' ? 5000 : 7000, messages: [{ role: 'user', content: prompt }] }),
        });
      } catch (e) { detail = String(e); await sleep(800); continue; }
      if (r.ok) {
        const j = await r.json();
        const text = (j.content || []).filter(c => c.type === 'text').map(c => c.text).join('');
        if (text) return { text };
        detail = 'empty reply'; break;
      }
      const body = await r.text(); detail = r.status + ' ' + body.slice(0, 300);
      if (r.status === 401 || r.status === 403) return { code: 'bad_key', detail };
      if (/credit balance|billing|purchase credits/i.test(body)) return { code: 'no_credit', detail };
      if (r.status === 404 || /model/i.test(body) && r.status === 400) break; // try next model
      if (r.status === 429 || r.status >= 500) { await sleep(1500); continue; }
      break;
    }
  }
  return { code, detail };
}
async function freeAsk(env, prompt, maxTok) {
  if (!env.AI) return { code: 'busy', detail: 'no AI binding' };
  const models = [env.WAI_MODEL, '@cf/meta/llama-4-scout-17b-16e-instruct', '@cf/meta/llama-3.3-70b-instruct-fp8-fast', '@cf/zai-org/glm-4.7-flash'].filter(Boolean);
  const pick = out => {
    if (typeof out === 'string') return out;
    if (!out) return '';
    if (typeof out.response === 'string') return out.response;
    if (out.response && typeof out.response === 'object') return JSON.stringify(out.response);
    const c = out.choices && out.choices[0];
    if (c) return (c.message && (c.message.content || '')) || c.text || '';
    if (typeof out.output_text === 'string') return out.output_text;
    return '';
  };
  let detail = '';
  for (const model of models) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const out = await env.AI.run(model, { messages: [{ role: 'user', content: prompt }], max_tokens: maxTok || 6000, temperature: 0.7 });
        const text = pick(out);
        if (text && text.trim()) return { text };
        detail = 'empty reply from ' + model; break;
      } catch (e) {
        detail = String((e && e.message) || e);
        if (/allocation|4006|quota|neurons/i.test(detail)) return { code: 'free_limit', detail };
        if (/capacity|3040|overloaded|timeout|503|429/i.test(detail) && attempt === 0) { await sleep(1200); continue; }
        break;
      }
    }
  }
  return { code: 'busy', detail: detail.slice(0, 300) };
}

// ---------- shared weapon library ----------
// Every finished AI weapon is saved once (moves + picture). Anyone who types the same idea gets it free.
// Saves need a ticket that the server only hands out with a real, paid forge, so nobody can fill it with junk.
const libNorm = s => String(s || '').toLowerCase().replace(/[“”"'`.,!?;:]+/g, ' ').replace(/\s+/g, ' ').trim().replace(/^(a|an|the|my|some) /, '').slice(0, 200);
const enc = new TextEncoder();
const hex = buf => [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
async function libId(norm) { return 'w:' + hex(await crypto.subtle.digest('SHA-256', enc.encode(norm))).slice(0, 40); }
async function libTicket(env, norm) {
  const key = await crypto.subtle.importKey('raw', enc.encode('weapon-library:' + String(env.ANTHROPIC_API_KEY || env.LIB_SECRET || 'x')), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return hex(await crypto.subtle.sign('HMAC', key, enc.encode(norm))).slice(0, 32);
}
const libCacheReq = id => new Request('https://weapon-library.internal/' + id);
async function libGet(env, norm) {
  if (!norm) return null;
  const id = await libId(norm), cache = caches.default;
  const c = await cache.match(libCacheReq(id)); if (c) return c.text();
  if (!env.LIB) return null;
  const v = await env.LIB.get(id); if (!v) return null;
  await cache.put(libCacheReq(id), new Response(v, { headers: { 'cache-control': 'max-age=86400' } }));
  return v;
}
async function libPut(env, norm, rec) {
  const id = await libId(norm), body = JSON.stringify(rec);
  if (env.LIB) { if (await env.LIB.get(id)) return 'exists'; await env.LIB.put(id, body, { metadata: { k: norm.slice(0, 100), t: Date.now() } }); }
  await caches.default.put(libCacheReq(id), new Response(body, { headers: { 'cache-control': 'max-age=86400' } }));
  return env.LIB ? 'saved' : 'cached';
}
const okPic = s => s === '' || (typeof s === 'string' && /^data:image\/(png|webp|jpeg);base64,[A-Za-z0-9+/=]+$/.test(s) && s.length < 1500000);

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname === '/ws') {
      const room = (url.searchParams.get('room') || '').toLowerCase();
      if (!/^[a-z0-9][a-z0-9_.-]{0,47}$/.test(room)) return new Response('Bad room name', { status: 400 });
      return env.ROOMS.get(env.ROOMS.idFromName(room)).fetch(req);
    }
    if (url.pathname === '/api/aitest') {
      const out = { claude_key_set: !!env.ANTHROPIC_API_KEY };
      if (env.ANTHROPIC_API_KEY) { const r = await claudeAsk(env, 'Reply with the word ready.'); out.claude = r.text ? 'OK: ' + r.text.slice(0, 40) : 'ERROR ' + r.code + ': ' + r.detail; }
      if (!env.AI) { out.cloudflare_ai = 'No AI binding'; return Response.json(out); }
      for (const m of ['@cf/meta/llama-4-scout-17b-16e-instruct', '@cf/meta/llama-3.3-70b-instruct-fp8-fast', '@cf/zai-org/glm-4.7-flash']) {
        try { const r = await env.AI.run(m, { messages: [{ role: 'user', content: 'Reply with the word ready.' }], max_tokens: 20 }); out[m] = JSON.stringify(r).slice(0, 160); }
        catch (e) { out[m] = 'ERROR: ' + String((e && e.message) || e).slice(0, 200); }
      }
      return Response.json(out);
    }
    if (url.pathname === '/api/lib' && req.method === 'GET') {
      const v = await libGet(env, libNorm(url.searchParams.get('q')));
      return v ? new Response(v, { headers: { 'content-type': 'application/json' } }) : Response.json({ miss: true }, { status: 404 });
    }
    if (url.pathname === '/api/lib' && req.method === 'POST') {
      let b; try { b = await req.json(); } catch { return Response.json({ error: 'Bad request' }, { status: 400 }); }
      const norm = libNorm(b.q);
      if (!norm || typeof b.tk !== 'string' || b.tk !== await libTicket(env, norm)) return Response.json({ error: 'No ticket' }, { status: 403 });
      if (!b.v || typeof b.v !== 'object' || JSON.stringify(b.v).length > 60000 || !okPic(b.a) || !b.a || !okPic(b.b || '')) return Response.json({ error: 'Bad weapon' }, { status: 400 });
      return Response.json({ ok: await libPut(env, norm, { k: norm, v: b.v, a: b.a, b: b.b || '', t: Date.now() }) });
    }
    if (url.pathname === '/api/libinfo') {
      let n = 0, cur, more = true;
      if (env.LIB) { while (more && n < 20000) { const l = await env.LIB.list({ prefix: 'w:', cursor: cur }); n += l.keys.length; cur = l.cursor; more = !l.list_complete; } }
      return Response.json({ library: !!env.LIB, weapons: n });
    }
    if (url.pathname === '/api/smart' && req.method === 'POST') {
      // the free Cloudflare AI reads words the database doesn't know; the database draws the result
      let body = {}; try { body = await req.json(); } catch (e) {}
      const prompt = String(body.prompt || '').slice(0, 6000);
      if (!prompt) return Response.json({ error: 'empty' }, { status: 400 });
      const w2 = await freeAsk(env, prompt, 1400);
      if (w2.text) return Response.json({ text: w2.text });
      return Response.json({ error: w2.code, detail: w2.detail }, { status: w2.code === 'free_limit' ? 429 : 502 });
    }
    if (url.pathname === '/api/forgesleft') {
      if (!env.LIMITS) return Response.json({ left: -1 });
      const day = new Date().toISOString().slice(0, 10), ip = req.headers.get('cf-connecting-ip') || 'unknown', max = +env.DAILY_FORGES || 10;
      const used = (await env.LIMITS.get(env.LIMITS.idFromName('p:' + day + ':' + ip)).fetch('https://limits/', { method: 'POST', body: JSON.stringify({ peek: true }) }).then(r => r.json())).used;
      return Response.json({ left: Math.max(0, max - used), max });
    }
    if (url.pathname === '/api/ladder') {
      const pid = url.searchParams.get('pid') || '';
      if (req.method === 'GET') return Response.json(await ladder(env, { op: url.searchParams.get('meta') ? 'meta' : 'top', pid }));
      const b = await req.json().catch(() => ({}));
      const ip = req.headers.get('cf-connecting-ip') || '';
      if (b.op === 'report') return Response.json(await ladder(env, { op: 'report', pid: b.pid, opp: b.opp, win: !!b.win, k: b.k, name: b.name, ip, mine: b.mine, bans: b.bans }));
      if (b.op === 'name') return Response.json(await ladder(env, { op: 'name', pid: b.pid, name: b.name }));
      return Response.json({ ok: false });
    }
    if (url.pathname === '/api/status') return Response.json({ ai: !!(env.ANTHROPIC_API_KEY || env.AI), provider: env.ANTHROPIC_API_KEY ? 'claude' : env.AI ? 'cloudflare' : 'none' });
    if (url.pathname === '/api/claude' && req.method === 'POST') {
      if (!env.ANTHROPIC_API_KEY && !env.AI) return Response.json({ error: 'AI forge is not set up' }, { status: 404 });
      let body; try { body = await req.json(); } catch { return Response.json({ error: 'Bad request' }, { status: 400 }); }
      const prompt = typeof body.prompt === 'string' ? body.prompt.slice(0, 30000) : '';
      if (!prompt) return Response.json({ error: 'Empty prompt' }, { status: 400 });
      let why = '', left;
      const idea = typeof body.lib === 'string' ? libNorm(body.lib) : '';
      if (env.ANTHROPIC_API_KEY && idea) {
        const lim = await limitCheck(env, req, idea);
        if (!lim.ok) return Response.json({ error: 'limit', why: lim.why, max: lim.max }, { status: 429 });
        left = lim.left;
      }
      if (env.ANTHROPIC_API_KEY && idea) {
        const r = await claudeAsk(env, prompt, body.tier === 'quick' ? 'quick' : 'default');
        if (r.text) return Response.json({ text: r.text, via: 'claude', tk: await libTicket(env, idea), left });
        why = r.code;
        if (!env.AI) return Response.json({ error: why, detail: r.detail }, { status: 502 });
      }
      const w = await freeAsk(env, prompt);
      if (w.text) return Response.json({ text: w.text, via: 'cloudflare' });
      return Response.json({ error: why || w.code, detail: w.detail }, { status: (why || w.code) === 'free_limit' ? 429 : 502 });
    }
    return env.ASSETS.fetch(req);
  },
};
