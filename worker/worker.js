// Servidor intermediário de IA do app Máquina de Combate (Cloudflare Worker).
// Guarda a chave da IA em segredo e limita o uso por dia, por aparelho e por IP.
// Configuração (Cloudflare › Worker › Settings):
//   Secret   AI_KEY          chave da IA (Gemini por padrão)
//   KV       LIMITS          namespace KV para os contadores
//   Variável PROVIDER        "gemini" (padrão) ou "anthropic"
//   Variável MODEL           nome do modelo (opcional)
//   Variável LIMIT_DEVICE    leituras por aparelho por dia (padrão 5)
//   Variável LIMIT_IP        leituras por IP por dia (padrão 20)
//   Variável ALLOWED_ORIGINS sites que podem usar (padrão https://gdzzzz31-dev.github.io)

export default {
  async fetch(req, env) {
    const origin = req.headers.get('Origin') || '';
    const allowed = (env.ALLOWED_ORIGINS || 'https://gdzzzz31-dev.github.io').split(',').map(s => s.trim());
    const cors = {
      'Access-Control-Allow-Origin': allowed.includes(origin) ? origin : allowed[0],
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
      'Access-Control-Allow-Headers': 'content-type, x-device',
      'Access-Control-Max-Age': '86400',
      'Vary': 'Origin'
    };
    const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { ...cors, 'content-type': 'application/json' } });
    if (req.method === 'OPTIONS') return new Response(null, { headers: cors });
    if (req.method !== 'POST' || !allowed.includes(origin)) return json({ error: 'forbidden' }, 403);
    if (!env.AI_KEY || !env.LIMITS) return json({ error: 'not_configured' }, 500);

    // O dia vira à meia-noite de Brasília (UTC-3).
    const now = Date.now(), off = 3 * 3600e3;
    const day = new Date(now - off).toISOString().slice(0, 10);
    const resetIn = Math.ceil((Date.parse(day + 'T00:00:00Z') + 86400e3 + off - now) / 1000);
    const ip = req.headers.get('CF-Connecting-IP') || 'sem-ip';
    const dev = (req.headers.get('x-device') || 'sem-aparelho').replace(/[^\w-]/g, '').slice(0, 64);
    const devLim = +env.LIMIT_DEVICE || 5, ipLim = +env.LIMIT_IP || 20;
    const kd = `d:${day}:${dev}`, ki = `i:${day}:${ip}`;
    const [cd, ci] = (await Promise.all([env.LIMITS.get(kd), env.LIMITS.get(ki)])).map(v => +v || 0);
    if (cd >= devLim || ci >= ipLim) return json({ error: 'limit', resetIn, limit: devLim }, 429);

    let body;
    try { body = await req.json(); } catch (e) { return json({ error: 'bad_request' }, 400); }
    const prompt = String(body.prompt || '').slice(0, 12000);
    const images = (Array.isArray(body.images) ? body.images : []).slice(0, 2)
      .filter(i => i && typeof i.data === 'string' && i.data.length < 2500000)
      .map(i => ({ type: /^image\/(jpeg|png|webp)$/.test(i.type) ? i.type : 'image/jpeg', data: i.data }));
    if (!prompt) return json({ error: 'bad_request' }, 400);

    let text;
    try { text = env.PROVIDER === 'anthropic' ? await anthropic(env, prompt, images) : await gemini(env, prompt, images); }
    catch (e) { return json({ error: 'upstream' }, 502); }

    const ttl = { expirationTtl: resetIn + 3600 };
    await Promise.all([env.LIMITS.put(kd, String(cd + 1), ttl), env.LIMITS.put(ki, String(ci + 1), ttl)]);
    return json({ text, left: Math.max(0, devLim - cd - 1), resetIn });
  }
};

async function gemini(env, prompt, images) {
  const model = env.MODEL || 'gemini-2.5-flash';
  const parts = [...images.map(i => ({ inline_data: { mime_type: i.type, data: i.data } })), { text: prompt }];
  const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-goog-api-key': env.AI_KEY },
    body: JSON.stringify({ contents: [{ role: 'user', parts }], generationConfig: { responseMimeType: 'application/json' } })
  });
  if (!r.ok) throw new Error('gemini ' + r.status);
  const j = await r.json();
  return (j.candidates?.[0]?.content?.parts || []).map(p => p.text || '').join('');
}

async function anthropic(env, prompt, images) {
  const content = [...images.map(i => ({ type: 'image', source: { type: 'base64', media_type: i.type, data: i.data } })), { type: 'text', text: prompt }];
  const r = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': env.AI_KEY, 'anthropic-version': '2026-10-21', 'anthropic-beta': 'server-side-fallback-2026-07-01' },
    body: JSON.stringify({ model: env.MODEL || 'claude-opus-5-5', max_tokens: 16000, output_config: { effort: 'medium' }, fallbacks: 'default', messages: [{ role: 'user', content }] })
  });
  if (!r.ok) throw new Error('anthropic ' + r.status);
  const j = await r.json();
  if (j.stop_reason === 'refusal') throw new Error('refusal');
  return (j.content || []).filter(c => c.type === 'text').map(c => c.text).join('');
}
