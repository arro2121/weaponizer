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

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname === '/ws') {
      const room = (url.searchParams.get('room') || '').toLowerCase();
      if (!/^[a-z0-9][a-z0-9_.-]{0,47}$/.test(room)) return new Response('Bad room name', { status: 400 });
      return env.ROOMS.get(env.ROOMS.idFromName(room)).fetch(req);
    }
    if (url.pathname === '/api/status') return Response.json({ ai: !!(env.ANTHROPIC_API_KEY || env.AI), provider: env.ANTHROPIC_API_KEY ? 'claude' : env.AI ? 'cloudflare' : 'none' });
    if (url.pathname === '/api/claude' && req.method === 'POST') {
      if (!env.ANTHROPIC_API_KEY && !env.AI) return Response.json({ error: 'AI forge is not set up' }, { status: 404 });
      let body; try { body = await req.json(); } catch { return Response.json({ error: 'Bad request' }, { status: 400 }); }
      const prompt = typeof body.prompt === 'string' ? body.prompt.slice(0, 30000) : '';
      if (!prompt) return Response.json({ error: 'Empty prompt' }, { status: 400 });
      if (!env.ANTHROPIC_API_KEY) {
        // Free option: Cloudflare's own AI models (a daily free allowance, no key needed).
        const models = [env.WAI_MODEL || '@cf/zai-org/glm-4.7-flash', '@cf/meta/llama-4-scout-17b-16e-instruct'];
        for (const model of models) {
          try {
            const out = await env.AI.run(model, { messages: [{ role: 'user', content: prompt }], max_tokens: 8000 });
            let text = '';
            if (typeof out === 'string') text = out;
            else if (out && typeof out.response === 'string') text = out.response;
            else if (out && out.response && typeof out.response === 'object') text = JSON.stringify(out.response);
            else if (out && out.choices && out.choices[0]) text = (out.choices[0].message && out.choices[0].message.content) || out.choices[0].text || '';
            if (text) return Response.json({ text });
          } catch (e) { /* try the next model */ }
        }
        return Response.json({ error: 'The AI forge is busy or out of free uses for today. Try again later.' }, { status: 502 });
      }
      const r = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
        body: JSON.stringify({ model: env.MODEL || 'claude-sonnet-5-6', max_tokens: 12000, messages: [{ role: 'user', content: prompt }] }),
      });
      if (!r.ok) return Response.json({ error: 'The AI forge is busy. Try again.' }, { status: 502 });
      const j = await r.json();
      const text = (j.content || []).filter(c => c.type === 'text').map(c => c.text).join('');
      return Response.json({ text });
    }
    return env.ASSETS.fetch(req);
  },
};
