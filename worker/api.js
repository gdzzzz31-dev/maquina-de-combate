// Servidor do app Máquina de Combate (Cloudflare Worker + Durable Objects).
// Contas (usuário + senha), sincronização dos dados, ranking público e IA com limite diário.
// Bindings: STORE (Durable Object, armazenamento consistente), AI (Workers AI), SECRET (assina as sessões).
import { DurableObject } from 'cloudflare:workers';

const ORIGINS = ['https://gdzzzz31-dev.github.io', 'http://127.0.0.1:8765', 'http://localhost:8765'];
const LIMIT_DEVICE = 5, LIMIT_IP = 20, LIMIT_USER = 8;
const VISION_MODEL = '@cf/meta/llama-4-scout-17b-16e-instruct';
const TEXT_MODEL = '@cf/meta/llama-4-scout-17b-16e-instruct';

/* ---------- armazenamento: um objeto por pessoa, um para o ranking, um para os limites ---------- */
export class Store extends DurableObject {
  async fetch(req) {
    const st = this.ctx.storage, url = new URL(req.url), b = req.method === 'POST' ? await req.json() : {};
    const J = o => Response.json(o);
    switch (url.pathname) {
      case '/acct/get': return J((await st.get('acct')) || null);
      case '/acct/create': { if (await st.get('acct')) return J({ ok: false }); await st.put('acct', b); return J({ ok: true }); }
      case '/sync': {
        const items = (Array.isArray(b.items) ? b.items : []).filter(i => i && typeof i.id === 'string' && i.id.length <= 80 && JSON.stringify(i).length < 200000);
        for (let k = 0; k < items.length; k += 128) {
          const chunk = items.slice(k, k + 128), old = await st.get(chunk.map(i => 'i:' + i.id)), put = {};
          for (const i of chunk) { const o = old.get('i:' + i.id); if (!o || (+i.updated || 0) > (+o.updated || 0)) put['i:' + i.id] = i; }
          if (Object.keys(put).length) await st.put(put);
        }
        return J([...(await st.list({ prefix: 'i:' })).values()]);
      }
      case '/rank/put': await st.put('p:' + b.u, b); return J({ ok: true });
      case '/rank/list': return J([...(await st.list({ prefix: 'p:' })).values()].map(({ r, ...x }) => x));
      case '/rank/get': return J((await st.get('p:' + url.searchParams.get('u'))) || null);
      case '/count': {
        if ((await st.get('day')) !== b.day) { await st.deleteAll(); await st.put('day', b.day); }
        const cur = await st.get(b.keys.map(k => k[0]));
        const counts = b.keys.map(([k]) => cur.get(k) || 0);
        const ok = counts.every((c, i) => c < b.keys[i][1]);
        if (ok && b.inc) { const put = {}; b.keys.forEach(([k], i) => { put[k] = counts[i] + 1; }); await st.put(put); }
        return J({ ok, counts });
      }
    }
    return J({ error: 'not_found' });
  }
}
const obj = (env, name) => env.STORE.get(env.STORE.idFromName(name));
const call = async (env, name, path, data) => (await obj(env, name).fetch('https://do' + path, data === undefined ? {} : { method: 'POST', body: JSON.stringify(data) })).json();

export default {
  async fetch(req, env) {
    const origin = req.headers.get('Origin') || '';
    const cors = {
      'Access-Control-Allow-Origin': ORIGINS.includes(origin) ? origin : ORIGINS[0],
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'content-type, authorization, x-device',
      'Access-Control-Max-Age': '86400', 'Vary': 'Origin'
    };
    const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { ...cors, 'content-type': 'application/json; charset=utf-8' } });
    if (req.method === 'OPTIONS') return new Response(null, { headers: cors });
    if (origin && !ORIGINS.includes(origin)) return json({ error: 'forbidden' }, 403);
    const url = new URL(req.url), path = url.pathname.replace(/\/+$/, '') || '/';
    try {
      if (path === '/') return json({ ok: true, app: 'maquina-de-combate' });
      if (path === '/auth/register' && req.method === 'POST') return register(req, env, json);
      if (path === '/auth/login' && req.method === 'POST') return login(req, env, json);
      if (path === '/sync' && req.method === 'POST') return sync(req, env, json);
      if (path === '/ranking' && req.method === 'GET') return json({ pessoas: await call(env, 'rank', '/rank/list') });
      if (path.startsWith('/perfil/') && req.method === 'GET') {
        const u = normUser(decodeURIComponent(path.slice(8)));
        const p = okUser(u) ? await (await obj(env, 'rank').fetch('https://do/rank/get?u=' + encodeURIComponent(u))).json() : null;
        if (!p) return json({ error: 'not_found' }, 404);
        const { r, ...x } = p; return json({ ...x, recordes: r || [] });
      }
      if (path === '/ai' && req.method === 'POST') return ai(req, env, json);
      if (path === '/foto' && req.method === 'GET') return foto(url, json);
      return json({ error: 'not_found' }, 404);
    } catch (e) {
      return json({ error: 'server', detail: String(e && e.message || e).slice(0, 160) }, 500);
    }
  }
};

/* ---------- utilidades ---------- */
const enc = new TextEncoder();
const b64u = buf => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const fromB64u = s => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4)), c => c.charCodeAt(0));
const normUser = u => String(u || '').trim().toLowerCase();
const okUser = u => /^[a-z0-9_.]{3,20}$/.test(u);
async function body(req, max = 4_000_000) { const t = await req.text(); if (t.length > max) throw new Error('payload grande demais'); try { return JSON.parse(t || '{}'); } catch (e) { return {}; } }
async function hashPass(pass, salt) {
  const key = await crypto.subtle.importKey('raw', enc.encode(pass), 'PBKDF2', false, ['deriveBits']);
  return b64u(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: 100000 }, key, 256));
}
async function hmac(env, msg) {
  const key = await crypto.subtle.importKey('raw', enc.encode(env.SECRET), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return b64u(await crypto.subtle.sign('HMAC', key, enc.encode(msg)));
}
async function makeToken(env, u) { const exp = Date.now() + 180 * 86400e3, p = `${u}.${exp}`; return `${p}.${await hmac(env, p)}`; }
async function auth(req, env) {
  const t = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, ''), parts = t.split('.');
  if (parts.length !== 3 || !(+parts[1] > Date.now())) return null;
  return parts[2] === await hmac(env, `${parts[0]}.${parts[1]}`) ? parts[0] : null;
}
const num = x => Math.max(0, Math.round(+x || 0));

/* ---------- contas ---------- */
async function register(req, env, json) {
  const b = await body(req, 10000);
  const u = normUser(b.usuario), nome = String(b.nome || '').trim().slice(0, 30), senha = String(b.senha || '');
  if (!okUser(u)) return json({ error: 'usuario_invalido' }, 400);
  if (nome.length < 2) return json({ error: 'nome_invalido' }, 400);
  if (senha.length < 6) return json({ error: 'senha_curta' }, 400);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const r = await call(env, 'u:' + u, '/acct/create', { u, nome, salt: b64u(salt), hash: await hashPass(senha, salt), created: Date.now() });
  if (!r.ok) return json({ error: 'usuario_existe' }, 409);
  await call(env, 'rank', '/rank/put', { u, nome, m: 0, p: 0, v: 0, km: 0, s: 0, w: 0, t: Date.now(), r: [] });
  return json({ token: await makeToken(env, u), usuario: u, nome });
}
async function login(req, env, json) {
  const b = await body(req, 10000), u = normUser(b.usuario);
  const rec = okUser(u) ? await call(env, 'u:' + u, '/acct/get') : null;
  if (!rec || await hashPass(String(b.senha || ''), fromB64u(rec.salt)) !== rec.hash) return json({ error: 'login_invalido' }, 401);
  return json({ token: await makeToken(env, u), usuario: u, nome: rec.nome });
}

/* ---------- sincronização ---------- */
async function sync(req, env, json) {
  const u = await auth(req, env); if (!u) return json({ error: 'sem_login' }, 401);
  const b = await body(req);
  const items = await call(env, 'u:' + u, '/sync', { items: Array.isArray(b.items) ? b.items : [] });
  if (b.pub && typeof b.pub === 'object') {
    const acct = await call(env, 'u:' + u, '/acct/get'), p = b.pub;
    await call(env, 'rank', '/rank/put', { u, nome: (acct && acct.nome) || u, m: num(p.m), p: Math.min(14, num(p.p)), v: num(p.v), km: Math.round((+p.km || 0) * 10) / 10, s: num(p.s), w: num(p.w), t: Date.now(),
      r: (Array.isArray(p.r) ? p.r : []).slice(0, 5).map(x => ({ n: String(x.n || '').slice(0, 40), kg: Math.round((+x.kg || 0) * 10) / 10, reps: num(x.reps) })) });
  }
  return json({ items });
}

/* ---------- IA com limite diário ---------- */
async function ai(req, env, json) {
  const now = Date.now(), off = 3 * 3600e3, day = new Date(now - off).toISOString().slice(0, 10);
  const resetIn = Math.ceil((Date.parse(day + 'T00:00:00Z') + 86400e3 + off - now) / 1000);
  const user = await auth(req, env);
  const ip = req.headers.get('CF-Connecting-IP') || 'sem-ip';
  const dev = (req.headers.get('x-device') || 'sem').replace(/[^\w-]/g, '').slice(0, 64);
  const keys = [user ? ['u:' + user, LIMIT_USER] : ['d:' + dev, LIMIT_DEVICE], ['i:' + ip, LIMIT_IP]];
  const chk = await call(env, 'limits', '/count', { day, keys, inc: false });
  if (!chk.ok) return json({ error: 'limit', resetIn, limit: keys[0][1] }, 429);
  const b = await body(req);
  const prompt = String(b.prompt || '').slice(0, 12000);
  const img = (Array.isArray(b.images) ? b.images : []).find(i => i && typeof i.data === 'string' && i.data.length < 3_000_000);
  if (!prompt) return json({ error: 'bad_request' }, 400);
  const content = img ? [{ type: 'text', text: prompt }, { type: 'image_url', image_url: { url: `data:${/^image\/(jpeg|png|webp)$/.test(img.type) ? img.type : 'image/jpeg'};base64,${img.data}` } }] : prompt;
  const sys = 'Você responde somente com JSON válido, sem texto antes ou depois e sem blocos de código. Escreva em português do Brasil.';
  let out;
  try { out = await env.AI.run(img ? VISION_MODEL : TEXT_MODEL, { messages: [{ role: 'system', content: sys }, { role: 'user', content }], max_tokens: 2500, temperature: 0.2 }); }
  catch (e) { return json({ error: 'upstream' }, 502); }
  let text = typeof out?.response === 'string' ? out.response : (out?.response ? JSON.stringify(out.response) : (out?.choices?.[0]?.message?.content || ''));
  text = String(text).replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
  const inc = await call(env, 'limits', '/count', { day, keys, inc: true });
  return json({ text, left: Math.max(0, keys[0][1] - (inc.counts[0] + 1)), resetIn });
}

/* ---------- foto pública (Wikipédia, só imagens de licença livre) ---------- */
async function foto(url, json) {
  const q = (url.searchParams.get('q') || '').trim().slice(0, 80);
  if (q.length < 2) return json({ error: 'bad_request' }, 400);
  const cache = caches.default, key = new Request('https://cache.mdc/v2/foto?q=' + encodeURIComponent(q.toLowerCase()));
  const hit = await cache.match(key); if (hit) return json(await hit.json());
  let out = null; const why = [];
  for (const lang of ['pt', 'en']) {
    const u = `https://${lang}.wikipedia.org/w/api.php?` + new URLSearchParams({ action: 'query', format: 'json', generator: 'search', gsrsearch: q, gsrlimit: '1', prop: 'pageimages|description|info', piprop: 'thumbnail', pithumbsize: '480', pilicense: 'free', inprop: 'url' });
    try {
      const r = await fetch(u, { headers: { 'User-Agent': 'MaquinaDeCombate/1.0 (https://gdzzzz31-dev.github.io/maquina-de-combate/)' } });
      if (!r.ok) { why.push(lang + ':' + r.status); continue; }
      const j = await r.json(), pg = Object.values((j.query && j.query.pages) || {})[0];
      if (pg && pg.thumbnail && /^https:\/\/(upload|thumb)\.wikimedia\.org\//.test(pg.thumbnail.source)) { out = { img: pg.thumbnail.source, titulo: String(pg.title || '').slice(0, 80), desc: String(pg.description || '').slice(0, 140), url: /^https:\/\//.test(pg.fullurl || '') ? pg.fullurl : '' }; break; }
      why.push(lang + ':sem-foto:' + (pg && pg.thumbnail ? pg.thumbnail.source : 'nada'));
    } catch (e) { why.push(lang + ':erro'); }
  }
  if (!out) return json({ vazio: true, why });
  const body = out;
  await cache.put(key, new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json', 'cache-control': 'max-age=604800' } }));
  return json(body);
}
