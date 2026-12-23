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
async function freeAsk(env, prompt) {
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
        const out = await env.AI.run(model, { messages: [{ role: 'user', content: prompt }], max_tokens: 6000, temperature: 0.7 });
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
    if (url.pathname === '/api/status') return Response.json({ ai: !!(env.ANTHROPIC_API_KEY || env.AI), provider: env.ANTHROPIC_API_KEY ? 'claude' : env.AI ? 'cloudflare' : 'none' });
    if (url.pathname === '/api/claude' && req.method === 'POST') {
      if (!env.ANTHROPIC_API_KEY && !env.AI) return Response.json({ error: 'AI forge is not set up' }, { status: 404 });
      let body; try { body = await req.json(); } catch { return Response.json({ error: 'Bad request' }, { status: 400 }); }
      const prompt = typeof body.prompt === 'string' ? body.prompt.slice(0, 30000) : '';
      if (!prompt) return Response.json({ error: 'Empty prompt' }, { status: 400 });
      let why = '';
      if (env.ANTHROPIC_API_KEY) {
        const r = await claudeAsk(env, prompt, body.tier === 'quick' ? 'quick' : 'default');
        if (r.text) { const out = { text: r.text, via: 'claude' }; if (typeof body.lib === 'string' && body.lib) out.tk = await libTicket(env, libNorm(body.lib)); return Response.json(out); }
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
