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
// Backup free AI with no key (Pollinations). Used when Cloudflare's daily free allowance is used up.
async function pollAsk(prompt) {
  try {
    const ctl = new AbortController(), to = setTimeout(() => ctl.abort(), 25000);
    const r = await fetch('https://text.pollinations.ai/openai', { method: 'POST', signal: ctl.signal, headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'openai', messages: [{ role: 'user', content: prompt }], referrer: 'weaponizer', private: true }) });
    clearTimeout(to);
    if (!r.ok) return null;
    const ct = r.headers.get('content-type') || '';
    if (ct.includes('json')) { const j = await r.json(); const c = j.choices && j.choices[0]; return (c && c.message && c.message.content) || null; }
    return (await r.text()) || null;
  } catch (e) { return null; }
}
// Free picture making: Cloudflare's image models first (inside the free daily allowance), then Pollinations (no key).
// Read width/height from PNG, JPEG or WebP bytes so "busy" placeholder pictures are never accepted.
function imgSize(b) {
  try {
    if (b[0] === 0x89 && b[1] === 0x50) return [(b[16] << 24 | b[17] << 16 | b[18] << 8 | b[19]) >>> 0, (b[20] << 24 | b[21] << 16 | b[22] << 8 | b[23]) >>> 0];
    if (b[0] === 0xFF && b[1] === 0xD8) { let i = 2; while (i < b.length) { if (b[i] !== 0xFF) { i++; continue; } const m = b[i + 1], len = b[i + 2] << 8 | b[i + 3]; if (m >= 0xC0 && m <= 0xCF && m !== 0xC4 && m !== 0xC8 && m !== 0xCC) return [b[i + 7] << 8 | b[i + 8], b[i + 5] << 8 | b[i + 6]]; i += 2 + len; } }
    if (b[0] === 0x52 && b[8] === 0x57) { const v = String.fromCharCode(b[12], b[13], b[14], b[15]); if (v === 'VP8 ') return [(b[26] | b[27] << 8) & 0x3fff, (b[28] | b[29] << 8) & 0x3fff]; if (v === 'VP8L') { const n = b[21] | b[22] << 8 | b[23] << 16 | b[24] << 24; return [(n & 0x3fff) + 1, ((n >> 14) & 0x3fff) + 1]; } if (v === 'VP8X') return [1 + (b[24] | b[25] << 8 | b[26] << 16), 1 + (b[27] | b[28] << 8 | b[29] << 16)]; }
  } catch (e) {}
  return [0, 0];
}
const b64bytes = s => Uint8Array.from(atob(s), ch => ch.charCodeAt(0));
async function freeImage(env, prompt, seed) {
  if (env.AI) {
    try {
      const form = new FormData(); form.append('prompt', prompt); form.append('width', '512'); form.append('height', '512'); form.append('seed', String(seed));
      const fr = new Response(form);
      const out = await env.AI.run('@cf/black-forest-labs/flux-2-klein-4b', { multipart: { body: fr.body, contentType: fr.headers.get('content-type') } });
      if (out && out.image) return { bytes: b64bytes(out.image), type: 'image/jpeg', src: 'cloudflare' };
    } catch (e) { if (/allocation|4006|neurons/i.test(String(e && e.message))) env.__imgLimit = true; }
    if (!env.__imgLimit) try {
      const out = await env.AI.run('@cf/black-forest-labs/flux-1-schnell', { prompt, steps: 4, seed });
      if (out && out.image) return { bytes: b64bytes(out.image), type: 'image/jpeg', src: 'cloudflare' };
    } catch (e) {}
  }
  for (let i = 0; i < 2; i++) {
    try {
      const ctl = new AbortController(), to = setTimeout(() => ctl.abort(), 30000);
      const r = await fetch('https://image.pollinations.ai/prompt/' + encodeURIComponent(prompt) + '?width=512&height=512&nologo=true&private=true&referrer=weaponizer&seed=' + seed, { signal: ctl.signal });
      clearTimeout(to);
      const ct = r.headers.get('content-type') || '';
      if (r.ok && ct.startsWith('image/')) { const by = new Uint8Array(await r.arrayBuffer()); const [w, h] = imgSize(by); if (w === 512 && h === 512) return { bytes: by, type: ct, src: 'pollinations' }; }
    } catch (e) {}
    await sleep(2500);
  }
  return null;
}
async function freeAsk(env, prompt, maxTok) {
  if (!env.AI) return { code: 'busy', detail: 'no AI binding' };
  // Small ~3B model first (IBM Granite micro): about 4 neurons a forge, so the free 10,000/day lasts for hundreds of forges.
  const models = [env.WAI_MODEL, '@cf/ibm-granite/granite-4.0-h-micro', '@cf/google/gemma-4-26b-a4b-it', '@cf/zai-org/glm-4.7-flash'].filter(Boolean);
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
        const out = await env.AI.run(model, { messages: [{ role: 'user', content: prompt }], max_tokens: maxTok || 500, temperature: 0.5 });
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

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname === '/ws') {
      const room = (url.searchParams.get('room') || '').toLowerCase();
      if (!/^[a-z0-9][a-z0-9_.-]{0,47}$/.test(room)) return new Response('Bad room name', { status: 400 });
      return env.ROOMS.get(env.ROOMS.idFromName(room)).fetch(req);
    }
    // Online, the forge uses the built-in database plus Cloudflare's FREE AI (Workers AI) to read descriptions.
    // No Anthropic/Claude key is ever used here.
    if (url.pathname === '/api/status') return Response.json({ ai: false, smart: !!env.AI, provider: 'database' });
    if (url.pathname === '/api/aitest') return Response.json({ error: 'off' }, { status: 410 });
    if (url.pathname === '/api/smart' && req.method === 'POST') {
      let body = {}; try { body = await req.json(); } catch (e) {}
      const prompt = String(body.prompt || '').slice(0, 6000);
      if (!prompt) return Response.json({ error: 'empty' }, { status: 400 });
      // Same description again = saved answer, no AI used.
      const hash = [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(prompt)))].map(b => b.toString(16).padStart(2, '0')).join('');
      const ck = new Request('https://cache.weaponizer/smart/' + hash);
      try { const hit = await caches.default.match(ck); if (hit) return Response.json({ text: await hit.text(), cached: true }); } catch (e) {}
      let w2 = await freeAsk(env, prompt, 700);
      if (!w2.text) { const pt = await pollAsk(prompt); if (pt && pt.trim()) w2 = { text: pt }; }
      if (w2.text) { try { await caches.default.put(ck, new Response(w2.text, { headers: { 'cache-control': 'public, max-age=2592000' } })); } catch (e) {} return Response.json({ text: w2.text }); }
      return Response.json({ error: w2.code, detail: w2.detail }, { status: w2.code === 'free_limit' ? 429 : 502 });
    }
    if (url.pathname === '/api/img' && req.method === 'POST') {
      let body = {}; try { body = await req.json(); } catch (e) {}
      const prompt = String(body.prompt || '').replace(/\s+/g, ' ').slice(0, 500);
      if (prompt.length < 3) return Response.json({ error: 'empty' }, { status: 400 });
      const hash = [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode('img4|' + prompt)))].map(b => b.toString(16).padStart(2, '0')).join('');
      const ck = new Request('https://cache.weaponizer/img/' + hash);
      try { const hit = await caches.default.match(ck); if (hit) return hit; } catch (e) {}
      // Shared picture library: once anyone's item is painted, everyone gets it for free.
      if (env.PICS) { try { const got = await env.PICS.getWithMetadata(hash, { type: 'arrayBuffer' }); if (got && got.value) { const res = new Response(got.value, { headers: { 'content-type': (got.metadata && got.metadata.type) || 'image/jpeg', 'cache-control': 'public, max-age=2592000', 'x-wz': 'library' } }); try { await caches.default.put(ck, res.clone()); } catch (e) {} return res; } } catch (e) {} }
      const img = await freeImage(env, prompt, parseInt(hash.slice(0, 6), 16) % 100000);
      if (!img) return Response.json({ error: 'busy' }, { status: 503 });
      const res = new Response(img.bytes, { headers: { 'content-type': img.type, 'cache-control': 'public, max-age=2592000', 'x-src': img.src || '' } });
      try { await caches.default.put(ck, res.clone()); } catch (e) {}
      if (env.PICS) { try { await env.PICS.put(hash, img.bytes, { metadata: { type: img.type } }); } catch (e) {} }
      return res;
    }
    if (url.pathname === '/api/claude') return Response.json({ error: 'off' }, { status: 410 });
    return env.ASSETS.fetch(req);
  },
};
