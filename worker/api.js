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
      case '/kv/get': return J((await st.get('k:' + b.k)) ?? null);
      case '/kv/set': await st.put('k:' + b.k, b.v); return J({ ok: true });
      case '/kv/del': await st.delete('k:' + b.k); return J({ ok: true });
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
  async fetch(req, env, ctx) {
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
      if (path === '/img' && req.method === 'GET') return img(url, req, ctx);
      if (path.startsWith('/strava/')) return strava(path.slice(8), req, url, env, json, cors);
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
async function auth(req, env, tok) {
  const t = tok || (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, ''), parts = t.split('.');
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
  for (let t = 0; t < 2 && !out; t++) { try { out = await env.AI.run(img ? VISION_MODEL : TEXT_MODEL, { messages: [{ role: 'system', content: sys }, { role: 'user', content }], max_tokens: 2500, temperature: 0.2 }); } catch (e) { if (t) return json({ error: 'upstream', detail: String(e && e.message || e).slice(0, 160) }, 502); } }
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

/* ---------- Strava ---------- */
const APP_URL = 'https://gdzzzz31-dev.github.io/maquina-de-combate/';
const kvGet = (env, name, k) => call(env, name, '/kv/get', { k });
const kvSet = (env, name, k, v) => call(env, name, '/kv/set', { k, v });
const html = (t, body) => new Response(`<!DOCTYPE html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${t}</title><style>body{margin:0;background:#090b0e;color:#eef1f4;font:16px/1.5 system-ui,sans-serif;padding:24px;max-width:520px;margin:auto}h1{font-size:24px}input{width:100%;box-sizing:border-box;padding:12px;font-size:16px;margin:6px 0 14px;background:#07090b;color:#eef1f4;border:1px solid #2c343e;border-radius:4px}button,a.b{display:block;text-align:center;width:100%;padding:14px;font-size:16px;font-weight:700;background:#e3262e;color:#fff;border:0;border-radius:4px;text-decoration:none}p{color:#b9c7d6}</style></head><body>${body}</body></html>`, { headers: { 'content-type': 'text/html; charset=utf-8' } });
const escH = x => String(x).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
async function stravaToken(env, u) {
  const cfg = await kvGet(env, 'cfg', 'strava'), t = await kvGet(env, 'u:' + u, 'strava');
  if (!cfg || !t) return null;
  if (t.expires_at * 1000 > Date.now() + 120000) return t;
  const r = await fetch('https://www.strava.com/oauth/token', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ client_id: cfg.id, client_secret: cfg.secret, grant_type: 'refresh_token', refresh_token: t.refresh_token }) });
  if (!r.ok) return null;
  const j = await r.json(), nt = { ...t, access_token: j.access_token, refresh_token: j.refresh_token, expires_at: j.expires_at };
  await kvSet(env, 'u:' + u, 'strava', nt); return nt;
}
const TIPO = { Run: 'corrida', TrailRun: 'corrida', VirtualRun: 'corrida', Walk: 'caminhada', Hike: 'caminhada', Ride: 'pedal', MountainBikeRide: 'pedal', GravelRide: 'pedal', EBikeRide: 'pedal', VirtualRide: 'pedal' };
async function strava(sub, req, url, env, json, cors) {
  const cfg = await kvGet(env, 'cfg', 'strava');
  if (sub === 'setup') {
    if (req.method === 'GET') {
      if (url.searchParams.get('k') !== env.STRAVA_SETUP) return html('Acesso negado', '<h1>Link inválido</h1>');
      return html('Configurar Strava', `<h1>Ligar o Strava ao Máquina de Combate</h1><p>${cfg ? 'Já existe uma configuração. Salvar de novo substitui.' : 'Cole aqui os dados do app que você criou em strava.com/settings/api.'}</p><form method="post"><input type="hidden" name="k" value="${escH(url.searchParams.get('k'))}"><label>Client ID</label><input name="id" inputmode="numeric" required><label>Client Secret</label><input name="secret" type="password" required autocomplete="off"><button>Salvar</button></form>`);
    }
    const f = await req.formData();
    if (f.get('k') !== env.STRAVA_SETUP) return html('Acesso negado', '<h1>Link inválido</h1>');
    const id = String(f.get('id') || '').trim(), secret = String(f.get('secret') || '').trim();
    if (!/^\d{3,12}$/.test(id) || !/^[0-9a-f]{20,64}$/i.test(secret)) return html('Dados inválidos', '<h1>Confira os dados</h1><p>O Client ID tem só números e o Client Secret é um código de letras e números. Volte e tente de novo.</p>');
    await kvSet(env, 'cfg', 'strava', { id, secret });
    return html('Pronto', `<h1>Strava configurado</h1><p>Agora abra o app, vá em Campo e toque em Conectar com o Strava.</p><a class="b" href="${APP_URL}#campo">Abrir o app</a>`);
  }
  if (sub === 'connect') {
    const u = await auth(req, env, url.searchParams.get('t') || '');
    if (!u) return html('Entre no app', '<h1>Entre na sua conta do app primeiro</h1>');
    if (!cfg) return html('Strava ainda não ativado', '<h1>O Strava ainda não foi ativado neste app</h1>');
    const exp = Date.now() + 600000, st = `${u}.${exp}.${await hmac(env, 'strava.' + u + '.' + exp)}`;
    const q = new URLSearchParams({ client_id: cfg.id, redirect_uri: url.origin + '/strava/callback', response_type: 'code', approval_prompt: 'auto', scope: 'read,activity:read', state: st });
    return Response.redirect('https://www.strava.com/oauth/mobile/authorize?' + q, 302);
  }
  if (sub === 'callback') {
    const [u, exp, sig] = String(url.searchParams.get('state') || '').split('.');
    if (!u || !(+exp > Date.now()) || sig !== await hmac(env, 'strava.' + u + '.' + exp)) return html('Erro', '<h1>Link expirado. Tente conectar de novo pelo app.</h1>');
    if (url.searchParams.get('error') || !url.searchParams.get('code')) return Response.redirect(APP_URL + '?strava=negado#campo', 302);
    if (!/activity:read/.test(url.searchParams.get('scope') || '')) return Response.redirect(APP_URL + '?strava=semperm#campo', 302);
    const r = await fetch('https://www.strava.com/oauth/token', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ client_id: cfg.id, client_secret: cfg.secret, code: url.searchParams.get('code'), grant_type: 'authorization_code' }) });
    if (!r.ok) return Response.redirect(APP_URL + '?strava=erro#campo', 302);
    const j = await r.json();
    await kvSet(env, 'u:' + u, 'strava', { access_token: j.access_token, refresh_token: j.refresh_token, expires_at: j.expires_at, athlete: { id: j.athlete && j.athlete.id, nome: [j.athlete && j.athlete.firstname, j.athlete && j.athlete.lastname].filter(Boolean).join(' ') } });
    return Response.redirect(APP_URL + '?strava=ok#campo', 302);
  }
  const u = await auth(req, env); if (!u) return json({ error: 'sem_login' }, 401);
  if (sub === 'status') { const t = await kvGet(env, 'u:' + u, 'strava'); return json({ ativo: !!cfg, conectado: !!t, atleta: t ? t.athlete : null }); }
  if (sub === 'disconnect' && req.method === 'POST') {
    const t = await stravaToken(env, u);
    if (t) await fetch('https://www.strava.com/oauth/deauthorize', { method: 'POST', headers: { Authorization: 'Bearer ' + t.access_token } }).catch(() => {});
    await call(env, 'u:' + u, '/kv/del', { k: 'strava' }); return json({ ok: true });
  }
  if (sub === 'sync' && req.method === 'POST') {
    const t = await stravaToken(env, u); if (!t) return json({ error: 'nao_conectado' }, 400);
    const b = await body(req, 10000), after = Math.max(0, Math.floor((+b.after || 0) / 1000)), skip = new Set((Array.isArray(b.ja) ? b.ja : []).map(String));
    const r = await fetch(`https://www.strava.com/api/v3/athlete/activities?after=${after}&per_page=30`, { headers: { Authorization: 'Bearer ' + t.access_token } });
    if (r.status === 429) return json({ error: 'limite_strava' }, 429);
    if (!r.ok) return json({ error: 'strava_' + r.status }, 502);
    const list = (await r.json()).filter(a => TIPO[a.sport_type || a.type] && !skip.has(String(a.id)) && !a.manual).slice(0, 12);
    const out = [];
    for (const a of list) {
      const sr = await fetch(`https://www.strava.com/api/v3/activities/${a.id}/streams?keys=latlng,time&key_by_type=true`, { headers: { Authorization: 'Bearer ' + t.access_token } });
      if (!sr.ok) continue;
      const st = await sr.json(), ll = (st.latlng && st.latlng.data) || [], tm = (st.time && st.time.data) || [], t0 = Date.parse(a.start_date);
      if (ll.length < 2 || tm.length !== ll.length) continue;
      const step = Math.max(1, Math.ceil(ll.length / 4000));
      const idx = []; for (let i = 0; i < ll.length; i += step) idx.push(i); if (idx[idx.length - 1] !== ll.length - 1) idx.push(ll.length - 1);
      out.push({ id: String(a.id), nome: String(a.name || '').slice(0, 80), tipo: TIPO[a.sport_type || a.type], start: t0, pts: idx.map(i => [+(+ll[i][0]).toFixed(6), +(+ll[i][1]).toFixed(6), t0 + tm[i] * 1000]) });
    }
    return json({ atividades: out });
  }
  return json({ error: 'not_found' }, 404);
}

/* ---------- proxy de imagem da Wikimedia (com cache) ---------- */
async function img(url, req, ctx) {
  const u = url.searchParams.get('u') || '';
  if (!/^https:\/\/(upload|thumb)\.wikimedia\.org\/wikipedia\/[a-z]+\/thumb\/[^?#]+\.(jpe?g|png|webp)$/i.test(u)) return new Response('bad', { status: 400 });
  const key = new Request('https://cache.mdc/img?u=' + encodeURIComponent(u)), cache = caches.default;
  let r = await cache.match(key);
  if (!r) {
    let up = await fetch(u.replace('://upload.', '://thumb.'), { headers: { 'User-Agent': 'MaquinaDeCombate/1.0 (https://gdzzzz31-dev.github.io/maquina-de-combate/)' } });
    if (!up.ok || !/^image\//.test(up.headers.get('content-type') || '')) return new Response('upstream', { status: 502 });
    r = new Response(up.body, { headers: { 'content-type': up.headers.get('content-type'), 'cache-control': 'public, max-age=2592000', 'access-control-allow-origin': '*' } });
    ctx && ctx.waitUntil ? ctx.waitUntil(cache.put(key, r.clone())) : await cache.put(key, r.clone());
  }
  return r;
}
