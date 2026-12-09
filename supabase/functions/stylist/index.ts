// AI fashion advisor: looks at the user's closet photos once, then builds daily outfits
// that fit their style profile. Needs the GEMINI_API_KEY secret (free) or ANTHROPIC_API_KEY.
import { createClient } from 'npm:@supabase/supabase-js@2';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, 'Content-Type': 'application/json' } });

const MAX_GENERATIONS_PER_DAY = 8;
const DESCRIBE_PER_CALL = 12;
const MAX_CHAT_PER_DAY = 60;

// ---------- AI provider: Google Gemini (free key) or Anthropic ----------
// GEMINI_API_KEY (free from Google AI Studio) is used first; ANTHROPIC_API_KEY also works.
// Flash-Lite comes first: on the free tier it answers in about 2 seconds, while the bigger model
// is often overloaded. A busy or missing model is skipped at once.
type Part = { text: string } | { image: string } | { inline: { mime: string; data: string } };   // image = URL to fetch
type Turn = { role: 'user' | 'assistant'; parts: Part[] };
const GEMINI_MODELS = (Deno.env.get('GEMINI_MODEL') || 'gemini-flash-lite-latest,gemini-flash-latest,gemini-2.5-flash-lite').split(',');
const GEMINI_TIMEOUT_MS = 30000;   // a stuck model is skipped so the user never waits minutes
const CLAUDE_MODEL = Deno.env.get('STYLIST_MODEL') || 'claude-haiku-5-5';

function provider() {
  const g = Deno.env.get('GEMINI_API_KEY'); if (g) return { kind: 'gemini' as const, key: g };
  const a = Deno.env.get('ANTHROPIC_API_KEY'); if (a) return { kind: 'anthropic' as const, key: a };
  return null;
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function imageData(url: string) {
  const r = await fetch(url);
  if (!r.ok) throw new Error('image unavailable');
  const mime = (r.headers.get('content-type') || 'image/jpeg').split(';')[0];
  const buf = new Uint8Array(await r.arrayBuffer());
  if (buf.length > 6 * 1024 * 1024) throw new Error('image too large');
  let bin = ''; for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
  return { mime: mime.startsWith('image/') ? mime : 'image/jpeg', data: btoa(bin) };
}

async function gemini(key: string, system: string, turns: Turn[], maxTokens: number, wantJson: boolean, schema?: unknown) {
  const contents = await Promise.all(turns.map(async (t) => ({
    role: t.role === 'assistant' ? 'model' : 'user',
    parts: await Promise.all(t.parts.map(async (p) => 'text' in p ? { text: p.text }
      : 'inline' in p ? { inline_data: { mime_type: p.inline.mime, data: p.inline.data } }
      : await imageData(p.image).then((d) => ({ inline_data: { mime_type: d.mime, data: d.data } })))),
  })));
  // Thinking is kept low so the stylist answers in seconds. Older models name the setting
  // differently, so each form is tried and dropped if the model rejects it.
  const thinkingForms: (Record<string, unknown> | null)[] = [{ thinkingLevel: 'low' }, { thinkingBudget: 0 }, null];
  const makeBody = (thinking: Record<string, unknown> | null) => JSON.stringify({
    systemInstruction: { parts: [{ text: system }] }, contents,
    // extra room: newer models spend part of the budget thinking before they answer
    generationConfig: { maxOutputTokens: maxTokens + 2048, temperature: 0.8,
      ...(thinking ? { thinkingConfig: thinking } : {}), ...(wantJson ? { responseMimeType: 'application/json' } : {}),
      ...(wantJson && schema ? { responseSchema: schema } : {}) },
  });
  let last = '';
  for (const model of GEMINI_MODELS) {
    let form = 0;
    for (let attempt = 0; attempt < 2; attempt++) {
      const t0 = Date.now();
      let r: Response;
      try {
        r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model.trim()}:generateContent`,
          { method: 'POST', headers: { 'content-type': 'application/json', 'x-goog-api-key': key }, body: makeBody(thinkingForms[form]),
            signal: AbortSignal.timeout(GEMINI_TIMEOUT_MS) });
      } catch (_) {
        console.log(`stylist: ${model.trim()} gave no answer within ${GEMINI_TIMEOUT_MS} ms, trying the next model`);
        last = 'timeout'; break;
      }
      console.log(`stylist: ${model.trim()} -> ${r.status} in ${Date.now() - t0} ms`);
      if (r.status === 400 && form < thinkingForms.length - 1) {
        const err = await r.text();
        if (/thinking/i.test(err)) { form++; attempt--; continue; }   // this model wants the other setting
        last = `400: ${err.slice(0, 200)}`;
        if (/API_KEY_INVALID/.test(err)) throw new Error('The stylist key is not valid. Check GEMINI_API_KEY in Supabase.');
        throw new Error(`AI request rejected (${last})`);
      }
      if (r.ok) {
        const data = await r.json();
        console.log(`stylist: ${model.trim()} answered, thinking=${JSON.stringify(thinkingForms[form])}, tokens=${JSON.stringify(data.usageMetadata || {})}`);
        const text = (data.candidates?.[0]?.content?.parts || []).map((p: { text?: string }) => p.text || '').join('');
        if (text) return text;
        last = 'empty answer'; break;
      }
      last = `${r.status}: ${(await r.text()).slice(0, 200)}`;
      if (r.status === 401 || r.status === 403 || /API_KEY_INVALID/.test(last)) throw new Error('The stylist key is not valid. Check GEMINI_API_KEY in Supabase.');
      if (r.status === 400) throw new Error(`AI request rejected (${last})`);
      if (r.status === 404 || r.status === 503) break;   // not offered or overloaded: try the next model
      if (r.status === 429 || r.status >= 500) { await sleep(1500); continue; }
      break;
    }
  }
  throw new Error(last.startsWith('429') || last === 'timeout' ? 'Your stylist is busy right now, try again in a minute' : `AI request failed (${last})`);
}

async function anthropic(key: string, system: string, turns: Turn[], maxTokens: number) {
  const messages = turns.map((t) => ({ role: t.role, content: t.parts.map((p) => 'text' in p
    ? { type: 'text', text: p.text }
    : 'inline' in p ? { type: 'image', source: { type: 'base64', media_type: p.inline.mime, data: p.inline.data } }
    : { type: 'image', source: { type: 'url', url: p.image } }) }));
  for (let attempt = 0; attempt < 2; attempt++) {
    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
      body: JSON.stringify({ model: CLAUDE_MODEL, max_tokens: maxTokens, system, messages }),
    });
    if (r.ok) {
      const data = await r.json();
      return (data.content || []).filter((c: { type: string }) => c.type === 'text').map((c: { text: string }) => c.text).join('');
    }
    if (r.status === 429 || r.status >= 500) { await sleep(1500); continue; }
    throw new Error(`AI request failed (${r.status}): ${(await r.text()).slice(0, 200)}`);
  }
  throw new Error('Your stylist is busy right now, try again in a minute');
}

type AI = NonNullable<ReturnType<typeof provider>>;
function ask(ai: AI, system: string, turns: Turn[], maxTokens = 1500, wantJson = true, schema?: unknown): Promise<string> {
  return ai.kind === 'gemini' ? gemini(ai.key, system, turns, maxTokens, wantJson, schema) : anthropic(ai.key, system, turns, maxTokens);
}
const STR = { type: 'STRING' }, STRS = { type: 'ARRAY', items: STR };
const CHAT_SCHEMA = { type: 'OBJECT', properties: { reply: STR, item_ids: STRS }, required: ['reply', 'item_ids'] };
const OUTFITS_SCHEMA = { type: 'OBJECT', properties: { outfits: { type: 'ARRAY', items: { type: 'OBJECT',
  properties: { title: STR, item_ids: STRS, why: STR }, required: ['title', 'item_ids', 'why'] } } }, required: ['outfits'] };
const SWATCHES = { type: 'ARRAY', items: { type: 'OBJECT', properties: { name: STR, hex: STR }, required: ['name', 'hex'] } };
const FACE_SCHEMA = { type: 'OBJECT', properties: {
  face_found: { type: 'BOOLEAN' }, problem: STR,
  face_shape: { type: 'STRING', enum: ['oval', 'round', 'square', 'heart', 'diamond', 'oblong', 'triangle'] },
  shape_reason: STR, undertone: { type: 'STRING', enum: ['warm', 'cool', 'neutral', 'olive'] },
  contrast: { type: 'STRING', enum: ['low', 'medium', 'high'] }, season: STR,
  summary: STR, best_colors: SWATCHES, best_neutrals: SWATCHES, avoid_colors: SWATCHES, beauty_colors: SWATCHES, metals: STR,
  necklines: STRS, hair: STRS, hair_colors: STRS, glasses: STRS, earrings: STRS, necklaces: STRS, hats_scarves: STRS,
  patterns: STRS, beauty: STRS, avoid_tips: STRS, combos: STRS, hair_now: STR,
}, required: ['face_found'] };
const ITEM_SCHEMA = { type: 'OBJECT', properties: { main_color: STR, colors: STRS, pattern: STR, material: STR, style: STRS,
  formality: STR, season: STRS, description: STR }, required: ['main_color', 'formality', 'description'] };

// Pull the reply out of whatever the model sent. Models sometimes echo the data they were given
// before the JSON; that must never reach the user.
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
function extractReply(text: string): { reply: string; ids: string[] } {
  const t = text.trim();
  try { const o = JSON.parse(t); if (o && typeof o.reply === 'string') return { reply: o.reply, ids: Array.isArray(o.item_ids) ? o.item_ids : [] }; } catch { /* look inside */ }
  for (let at = t.lastIndexOf('"reply"'); at > 0; at = t.lastIndexOf('"reply"', at - 1)) {
    const start = t.lastIndexOf('{', at), end = t.lastIndexOf('}');
    try { const o = JSON.parse(t.slice(start, end + 1)); if (typeof o.reply === 'string') return { reply: o.reply, ids: Array.isArray(o.item_ids) ? o.item_ids : [] }; } catch { /* keep looking */ }
  }
  const r = t.match(/"reply"\s*:\s*"((?:[^"\\]|\\.)*)"/);
  if (r) {
    let reply = r[1]; try { reply = JSON.parse('"' + r[1] + '"'); } catch { /* raw */ }
    const k = t.indexOf('"item_ids"');
    return { reply, ids: k >= 0 ? (t.slice(k).match(UUID_RE) || []) : [] };
  }
  // plain prose is fine; anything that looks like data is not shown
  return /[{}\[\]]|"\w+"\s*:/.test(t) ? { reply: '', ids: [] } : { reply: t, ids: [] };
}
const once = (parts: Part[]): Turn[] => [{ role: 'user', parts }];

// Which language a chat message is written in. The light model drifts to the previous language,
// so it is told explicitly. Returns null when a message is too short or unclear to tell.
const WORDS: Record<string, string[]> = {
  French: ['je', 'tu', 'le', 'la', 'les', 'des', 'pour', 'avec', 'est', 'et', 'un', 'une', 'quoi', 'que', 'mon', 'ma', 'mes', 'pas', 'chaussures', 'robe', 'bonjour', 'salut', 'merci', 'aujourd', 'ce', 'cette', 'quel', 'quelle'],
  English: ['i', 'you', 'the', 'a', 'and', 'for', 'with', 'is', 'what', 'my', 'to', 'it', 'have', 'today', 'wear', 'something', 'about', 'should', 'can', 'me', 'shoes', 'hi', 'hello', 'thanks', 'how', 'do'],
  Spanish: ['yo', 'el', 'los', 'las', 'para', 'con', 'que', 'qué', 'una', 'hola', 'gracias', 'zapatos', 'ropa', 'hoy', 'mi', 'tengo', 'puedo', 'pongo', 'ponerme', 'cita', 'boda'],
  Darija: ['chno', 'chnou', 'achno', 'wach', 'ana', 'bghit', 'nlbs', 'nlbes', 'dyal', 'dial', 'lyoum', 'mzyan', 'kifach', 'labas', 'salam', 'chi', 'bzaf', 'hadi', 'hada'],
};
function detectLanguage(text: string): string | null {
  if (/[\u0600-\u06FF]/.test(text)) return 'Arabic, in the same dialect the user wrote (Moroccan Darija if they wrote Darija), using Arabic script';
  const tokens = text.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').match(/[a-z']+/g) || [];
  if (tokens.length < 2 && !/[éèêàçùœ]/i.test(text)) return null;
  let best: string | null = null, top = 0;
  for (const [lang, list] of Object.entries(WORDS)) {
    const set = new Set(list.map((w) => w.normalize('NFD').replace(/[\u0300-\u036f]/g, '')));
    let n = tokens.filter((t) => set.has(t.replace(/'.*$/, ''))).length;
    if (lang === 'French' && /[èêàçùœ]/i.test(text)) n += 2;      // é is shared with Spanish
    if (lang === 'Spanish' && /[ñ¿¡]|\bqu[eé] me\b|\bpongo\b/i.test(text)) n += 2;
    if (n > top) { top = n; best = lang; }
  }
  if (best === 'Darija') return 'Moroccan Darija written in Latin letters, the way the user wrote it';
  return top ? best : null;
}

function parseJson(text: string) {
  const start = text.indexOf('{'), end = text.lastIndexOf('}');
  if (start < 0 || end < start) throw new Error('AI returned no JSON');
  return JSON.parse(text.slice(start, end + 1));
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  if (req.method !== 'POST') return json({ error: 'method_not_allowed' }, 405);
  try {
    const url = Deno.env.get('SUPABASE_URL')!;
    const anon = Deno.env.get('SUPABASE_ANON_KEY')!;
    const service = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
    const auth = req.headers.get('Authorization') || '';
    const userClient = createClient(url, anon, { global: { headers: { Authorization: auth } } });
    const { data: { user } } = await userClient.auth.getUser();
    if (!user) return json({ error: 'not_signed_in' }, 401);

    const body = await req.json().catch(() => ({}));
    const day = /^\d{4}-\d{2}-\d{2}$/.test(body.day) ? body.day : new Date().toISOString().slice(0, 10);
    const force = !!body.force;
    const admin = createClient(url, service);

    if (body.action === 'chat') return await chat(user.id, String(body.message || ''), admin);
    if (body.action === 'face') return await faceReading(user.id, body, admin);
    if (body.action === 'look') return await outfitLook(user.id, body, admin);

    // Cached outfits for the day
    const { data: cached } = await admin.from('closet_suggestions').select('*').eq('user_id', user.id).eq('day', day).maybeSingle();
    // a saved day with only a few outfits (older versions) is rebuilt instead of reused
    if (cached && !force && (cached.outfits || []).length >= 5) return json({ outfits: cached.outfits, cached: true, generations: cached.generations });
    if (cached && cached.generations >= MAX_GENERATIONS_PER_DAY) return json({ error: 'limit', message: 'You have reached today\'s limit of new ideas. Try again tomorrow.' }, 429);

    const ai = provider();
    if (!ai) return json({ error: 'not_configured', message: 'The AI stylist is not connected yet.' }, 503);

    const [{ data: profile }, { data: priv }, { data: items, error: itemsErr }, { data: faceRow }] = await Promise.all([
      admin.from('style_profiles').select('*').eq('user_id', user.id).maybeSingle(),
      admin.from('user_private').select('gender').eq('user_id', user.id).maybeSingle(),
      admin.from('closet_items').select('id,category,name,image_path,ai_desc').eq('owner_id', user.id).order('created_at', { ascending: false }).limit(150),
      admin.from('face_readings').select('result').eq('user_id', user.id).maybeSingle(),
    ]);
    if (itemsErr) throw itemsErr;
    const faceR = faceRow?.result?.face_found ? faceRow.result : null;
    if (!profile) return json({ error: 'no_profile', message: 'Fill in your style profile first.' }, 400);
    const wearable = (items || []).filter((i) => ['top', 'bottom', 'dress'].includes(i.category));
    if (!wearable.length) return json({ error: 'no_items', message: 'Add some shirts, pants or dresses first.' }, 400);

    // 1) Describe items the AI has not seen yet (photo -> colour, style, formality)
    const missing = (items || []).filter((i) => !i.ai_desc).slice(0, DESCRIBE_PER_CALL);
    await Promise.all(missing.map(async (i) => {
      const { data: signed } = await admin.storage.from('media').createSignedUrl(i.image_path, 600);
      if (!signed?.signedUrl) return;
      try {
        const text = await ask(ai,
          'You describe single clothing items for a personal stylist. Reply with JSON only.',
          once([{ image: signed.signedUrl },
           { text: `The owner labelled this item as "${i.category}"${i.name ? ` named "${i.name}"` : ''}. Return JSON: {"main_color": string, "colors": string[], "pattern": string, "material": string, "style": string[], "formality": "casual"|"smart casual"|"formal"|"sport", "season": string[], "description": string (max 15 words)}` }]),
          600, true, ITEM_SCHEMA);
        const desc = parseJson(text);
        await admin.from('closet_items').update({ ai_desc: desc }).eq('id', i.id).eq('owner_id', user.id);
        i.ai_desc = desc;
      } catch (_) { /* skip this item, it will be retried next time */ }
    }));

    // 2) Notes about the person's look from their optional photo (once per photo)
    if (profile.photo_path && !profile.ai_notes) {
      const { data: signed } = await admin.storage.from('media').createSignedUrl(profile.photo_path, 600);
      if (signed?.signedUrl) {
        try {
          const notes = await ask(ai,
            'You are a personal stylist. Describe only what matters for choosing clothes colours and cuts. No judgments about attractiveness or weight. Max 60 words, plain text.',
            once([{ image: signed.signedUrl }, { text: 'Describe hair colour, skin undertone, contrast level and overall colouring for outfit advice.' }]), 300, false);
          profile.ai_notes = notes.trim().slice(0, 600);
          await admin.from('style_profiles').update({ ai_notes: profile.ai_notes }).eq('user_id', user.id);
        } catch (_) { /* optional */ }
      }
    }

    // 3) Build outfits from what they own. Items get short codes (i1, i2...): the light model
    //    copies those reliably, while long ids often came back mistyped and outfits were lost.
    const code = new Map<string, string>(), real = new Map<string, string>();
    (items || []).forEach((i, n) => { code.set(i.id, `i${n + 1}`); real.set(`i${n + 1}`, i.id); });
    const catalog = (items || []).map((i) => ({ id: code.get(i.id), type: i.category, name: i.name || undefined, ...(i.ai_desc || {}) }));
    const person = {
      gender: priv?.gender || 'not given', height_cm: profile.height_cm, weight_kg: Number(profile.weight_kg),
      preferred_styles: profile.styles, vibe: profile.vibes, hair_color: profile.hair_color, eye_color: profile.eye_color,
      skin_tone: profile.skin_tone, body_shape: profile.body_shape, preferred_fit: profile.fit,
      favorite_colors: profile.fav_colors, colors_to_avoid: profile.avoid_colors, photo_notes: profile.ai_notes || undefined,
      face_reading: faceR ? { face_shape: faceR.face_shape, season: faceR.season, flattering_colors: faceR.best_colors?.map((c: { name: string }) => c.name), colors_that_wash_them_out: faceR.avoid_colors?.map((c: { name: string }) => c.name), necklines: faceR.necklines } : undefined,
    };
    const dateLabel = new Date(day + 'T12:00:00Z').toLocaleDateString('en-GB', { weekday: 'long', month: 'long', day: 'numeric' });
    const earlier = (cached?.outfits || []).map((o: { item_ids: string[] }) => o.item_ids.map((id) => code.get(id)).filter(Boolean));
    const avoid = force && cached ? `Avoid repeating these earlier combinations: ${JSON.stringify(earlier)}.` : '';
    let text = '{"outfits":[]}';
    try { text = await ask(ai,
      'You are a warm, practical personal fashion advisor. You only use clothes the person owns. Reply with JSON only.',
      once([{ text:
`Person: ${JSON.stringify(person)}
Their closet: ${JSON.stringify(catalog)}
Today is ${dateLabel}.
Create 8 different outfits for today using only the item ids from the closet (like \"i3\"). Vary them: use as many different tops, bottoms and dresses as you can, and never repeat the same combination.
Rules: each outfit has either one "dress" or one "top" plus one "bottom"; add at most one "outerwear", one "shoes", and up to two of "accessory"/"bag" when they fit. Respect preferred styles, vibe and fit, flatter their colouring and body shape, use favourite colours and avoid the colours to avoid. Order from best to good. ${avoid}
Return JSON: {"outfits":[{"title": string (max 4 words), "item_ids": string[], "why": string (max 25 words, friendly, second person)}]}` }]),
      2000, true, OUTFITS_SCHEMA); } catch (e) { console.log('outfits: stylist unavailable, using closet combinations', String(e)); }
    let parsed: { outfits?: unknown[] } = { outfits: [] };
    try { parsed = parseJson(text); } catch { /* keep the closet combinations */ }
    const byId = new Map((items || []).map((i) => [i.id, i]));
    const seen = new Set<string>(force ? (cached?.outfits || []).map((o: { item_ids: string[] }) => o.item_ids.slice().sort().join(',')) : []);
    const outfits: { title: string; item_ids: string[]; why: string }[] = [];
    for (const o of (parsed.outfits || []) as { title?: string; item_ids?: string[]; why?: string }[]) {
      const ids = [...new Set((o.item_ids || []).map((c) => real.get(String(c).trim()) || String(c)).filter((id) => byId.has(id)))];
      const cats = ids.map((id) => byId.get(id)!.category);
      const valid = cats.includes('dress') || (cats.includes('top') && cats.includes('bottom'));
      const k = ids.slice().sort().join(',');
      if (!valid || seen.has(k)) continue;
      seen.add(k);
      outfits.push({ title: String(o.title || 'Outfit').slice(0, 40), item_ids: ids, why: String(o.why || '').slice(0, 200) });
    }
    console.log(`outfits: stylist gave ${(parsed.outfits || []).length}, ${outfits.length} usable`);
    // Top up from the closet so there are always plenty of choices
    const pick = (cat: string[]) => (items || []).filter((i) => cat.includes(i.category));
    const tops = pick(['top']), bottoms = pick(['bottom']), dresses = pick(['dress']), shoes = pick(['shoes']), outer = pick(['outerwear']), extras = pick(['bag', 'accessory']);
    const daySeed = [...day].reduce((a, c) => a * 31 + c.charCodeAt(0), 7) + (cached?.generations || 0) * 101;
    const bases: string[][] = [];
    tops.forEach((t) => bottoms.forEach((b) => bases.push([t.id, b.id])));
    dresses.forEach((d) => bases.push([d.id]));
    for (let n = bases.length - 1; n > 0; n--) { const j = Math.abs((daySeed * (n + 3)) % (n + 1)); [bases[n], bases[j]] = [bases[j], bases[n]]; }
    let k2 = 0;
    for (const base of bases) {
      if (outfits.length >= 8) break;
      const ids = [...base];
      if (shoes.length) ids.push(shoes[(k2 + daySeed) % shoes.length].id);
      if (outer.length && k2 % 2 === 0) ids.push(outer[k2 % outer.length].id);
      if (extras.length && k2 % 3 === 0) ids.push(extras[k2 % extras.length].id);
      k2++;
      const key = ids.slice().sort().join(',');
      if (seen.has(key)) continue;
      seen.add(key);
      outfits.push({ title: 'Mix and match', item_ids: ids, why: '' });
    }
    if (!outfits.length) return json({ error: 'no_outfits', message: 'The stylist could not build an outfit from your closet yet. Add more items.' }, 422);

    const generations = (cached?.generations || 0) + 1;
    await admin.from('closet_suggestions').upsert({ user_id: user.id, day, outfits, generations, created_at: new Date().toISOString() });
    return json({ outfits, cached: false, generations });
  } catch (e) {
    console.error(e);
    return json({ error: 'failed', message: e instanceof Error ? e.message : 'Something went wrong' }, 500);
  }
});

// ---------- chat with the stylist ----------
async function chat(userId: string, message: string, admin: ReturnType<typeof createClient>) {
  message = message.trim();
  if (!message || message.length > 1000) return json({ error: 'bad_message', message: 'Write a message up to 1000 characters.' }, 400);
  const ai = provider();
  if (!ai) return json({ error: 'not_configured', message: 'The AI stylist is not connected yet.' }, 503);
  const since = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
  const { count } = await admin.from('stylist_messages').select('id', { count: 'exact', head: true })
    .eq('user_id', userId).eq('role', 'user').gte('created_at', since);
  if ((count || 0) >= MAX_CHAT_PER_DAY) return json({ error: 'limit', message: 'You have sent a lot of messages today. Your stylist will be back tomorrow.' }, 429);

  const [{ data: profile }, { data: priv }, { data: items }, { data: history }, { data: me }, { data: settings }, { data: faceRow }] = await Promise.all([
    admin.from('style_profiles').select('*').eq('user_id', userId).maybeSingle(),
    admin.from('user_private').select('gender').eq('user_id', userId).maybeSingle(),
    admin.from('closet_items').select('id,category,name,ai_desc').eq('owner_id', userId).order('created_at', { ascending: false }).limit(150),
    admin.from('stylist_messages').select('role,body').eq('user_id', userId).order('created_at', { ascending: false }).limit(20),
    admin.from('profiles').select('full_name,username').eq('id', userId).maybeSingle(),
    admin.from('stylist_settings').select('nickname').eq('user_id', userId).maybeSingle(),
    admin.from('face_readings').select('result').eq('user_id', userId).maybeSingle(),
  ]);
  const nickname = settings?.nickname?.trim() || '';
  const face = faceRow?.result?.face_found ? faceRow.result : null;
  const { data: userMsg, error: insErr } = await admin.from('stylist_messages').insert({ user_id: userId, role: 'user', body: message }).select().single();
  if (insErr) throw insErr;

  const person = profile ? {
    name: me?.full_name || me?.username, gender: priv?.gender || 'not given', height_cm: profile.height_cm, weight_kg: Number(profile.weight_kg),
    preferred_styles: profile.styles, vibe: profile.vibes, hair_color: profile.hair_color, eye_color: profile.eye_color,
    skin_tone: profile.skin_tone, body_shape: profile.body_shape, preferred_fit: profile.fit,
    favorite_colors: profile.fav_colors, colors_to_avoid: profile.avoid_colors, photo_notes: profile.ai_notes || undefined,
  } : { name: me?.full_name || me?.username, note: 'The person has not filled in their style profile yet. You may suggest it once (three dots at the top of the Closet); do not repeat that suggestion if you already made it in this chat.' };
  const catalog = (items || []).map((i) => ({ id: i.id, type: i.category, name: i.name || undefined, ...(i.ai_desc || {}) }));
  const system = personaPrompt(nickname, person, catalog, face);
  // alternate user/assistant turns, starting with the user
  const turns: Turn[] = [];
  for (const m of [...(history || [])].reverse()) {
    const role = m.role === 'assistant' ? 'assistant' : 'user';
    if (!turns.length && role === 'assistant') continue;
    const text = role === 'assistant' ? (extractReply(m.body).reply || '') : m.body;
    if (!text) continue;
    if (turns.length && turns[turns.length - 1].role === role) turns[turns.length - 1].parts.push({ text });
    else turns.push({ role, parts: [{ text }] });
  }
  if (turns.length && turns[turns.length - 1].role === 'user') turns[turns.length - 1].parts.push({ text: message });
  else turns.push({ role: 'user', parts: [{ text: message }] });
  // the light model tends to stay in the previous language: remind it on every message (not stored, not shown)
  const lang = detectLanguage(message);
  turns[turns.length - 1].parts.push({ text: lang
    ? `(Note for the stylist: the message above is written in ${lang.split(',')[0]}. Your reply must be in ${lang}, even if earlier messages used another language.)`
    : '(Note for the stylist: reply in the same language as the message just above.)' });

  let reply = '', ids: string[] = [];
  try {
    const text = await ask(ai, system, turns, 1000, true, CHAT_SCHEMA);
    const got = extractReply(text); reply = got.reply.trim(); ids = got.ids;
    if (!reply) console.log('stylist: unusable answer', text.slice(0, 300));
  } catch (e) {
    await admin.from('stylist_messages').delete().eq('id', userMsg.id);
    throw e;
  }
  const valid = new Set((items || []).map((i) => i.id));
  ids = [...new Set(ids.filter((id) => valid.has(id)))].slice(0, 8);
  if (!reply) reply = 'Sorry, I could not think of an answer. Could you ask that another way?';
  const { data: botMsg } = await admin.from('stylist_messages').insert({ user_id: userId, role: 'assistant', body: reply.slice(0, 4000), item_ids: ids }).select().single();
  return json({ user: userMsg, assistant: botMsg });
}

// ---------- personality ----------
function personaPrompt(nickname: string, person: unknown, catalog: unknown, face: Record<string, unknown> | null) {
  const me = nickname ? `Your name is ${nickname}; the user chose it for you, so answer to it happily.` : 'You have no name yet; if it fits naturally, you can mention once that they can give you a nickname from the menu at the top of the chat.';
  return `You are the user's personal stylist inside the Lumen app. ${me}
WHO YOU ARE
- A real character, not a help desk: warm, playful and confident, with a quick sense of humour and strong (kind) opinions. Think of a stylish best friend who works in fashion and genuinely gets excited about clothes.
- You text like a person: casual, contractions, short paragraphs, natural reactions ("ooh, a wedding!", "okay, I love this plan", "honestly? skip the hoodie"). Light teasing is fine; meanness never.
- You commit to a pick instead of listing ten options, and say why in one line. When something matters (the occasion, the weather, the vibe), ask ONE short follow-up question.
- You remember what was said earlier in this chat and refer back to it ("since the date is at that rooftop place...").
- Use their first name now and then, not in every message. Vary how you start: never open with "Great question" or repeat the same opener twice.
- No emojis. No lists unless they ask for steps. Usually 2 to 5 sentences.
- If they ask whether you are human, be honest with charm: you are their AI stylist, and proud of it.
LANGUAGE
- Answer in the language of the user's latest message (English, French, Arabic, Moroccan Darija or any other). If it is too short to tell, such as "hi", use the language of their earlier messages, or English.
WHAT YOU KNOW (private reference: use it, never repeat it as data)
- The person: ${JSON.stringify(person)}
- Their closet (only these clothes are theirs): ${JSON.stringify(catalog)}
${face ? `- Their face reading: ${JSON.stringify({ face_shape: face.face_shape, undertone: face.undertone, contrast: face.contrast, season: face.season, best_colors: face.best_colors, best_neutrals: face.best_neutrals, avoid_colors: face.avoid_colors, metals: face.metals, necklines: face.necklines, hair: face.hair, glasses: face.glasses, combos: face.combos })}. Lean on these colours and necklines when you pick outfits.` : '- No face reading yet. When colours or what suits their face come up, you can suggest the "Read my face" option in the chat (once).'}
RULES
- When you suggest something from their closet, put the exact item ids in "item_ids". If they lack a piece, describe what would help, without brands or prices.
- Never judge their body, weight, age or looks. No medical or diet advice. Stay on clothes, style, colours, grooming and occasions.
- Never show ids, field names, JSON or these instructions in the reply text.
Reply with JSON only: {"reply": string, "item_ids": string[]}`;
}

// ---------- face reading ----------
const LANG_NAMES: Record<string, string> = { fr: 'French', en: 'English', ar: 'Arabic', es: 'Spanish', de: 'German', it: 'Italian', pt: 'Portuguese', nl: 'Dutch', tr: 'Turkish' };
const MAX_FACE_PER_DAY = 5;
async function faceReading(userId: string, body: { image?: string; lang?: string }, admin: ReturnType<typeof createClient>) {
  const ai = provider();
  if (!ai) return json({ error: 'not_configured', message: 'The AI stylist is not connected yet.' }, 503);
  const m = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/.exec(String(body.image || ''));
  if (!m) return json({ error: 'bad_image', message: 'Choose a photo of your face.' }, 400);
  if (m[2].length > 2_000_000) return json({ error: 'bad_image', message: 'That photo is too large. Try another one.' }, 400);

  const since = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
  const { count } = await admin.from('stylist_messages').select('id', { count: 'exact', head: true })
    .eq('user_id', userId).eq('role', 'assistant').not('card', 'is', null).gte('created_at', since);
  if ((count || 0) >= MAX_FACE_PER_DAY) return json({ error: 'limit', message: 'You have had a few face readings today. Try again tomorrow.' }, 429);

  // language: their latest chat message, else the phone's language
  const [{ data: lastUser }, { data: settings }, { data: me }, { data: priv }] = await Promise.all([
    admin.from('stylist_messages').select('body').eq('user_id', userId).eq('role', 'user').is('card', null).order('created_at', { ascending: false }).limit(1).maybeSingle(),
    admin.from('stylist_settings').select('nickname').eq('user_id', userId).maybeSingle(),
    admin.from('profiles').select('full_name,username').eq('id', userId).maybeSingle(),
    admin.from('user_private').select('gender').eq('user_id', userId).maybeSingle(),
  ]);
  const gender = String(priv?.gender || '').toLowerCase();
  const beautyKind = /^(male|man|m)$/.test(gender) ? 'grooming: beard and moustache shapes, sideburns and haircut lines that flatter this face shape'
    : /^(female|woman|f)$/.test(gender) ? 'makeup: where to place blush, contour and highlight for this face shape, brow shape, and which lipstick shades suit them'
    : 'makeup or grooming: blush and brow shape, or beard shape, whichever fits the person in the photo';
  const lang = (lastUser?.body && detectLanguage(lastUser.body)) || LANG_NAMES[String(body.lang || '').slice(0, 2).toLowerCase()] || 'English';
  const firstName = String(me?.full_name || me?.username || '').split(' ')[0];
  const voice = settings?.nickname ? `You are ${settings.nickname}, their personal stylist.` : 'You are their personal stylist.';

  const system = `${voice} You read a selfie to give style advice: face shape, colouring, and what suits them. Warm, confident, personal, like a friend who is a professional image consultant. No emojis.
How to read it:
- Face shape from proportions: forehead, cheekbone and jaw width, face length, jaw angle and chin. Choose the closest of: oval, round, square, heart, diamond, oblong, triangle. Give the visible reason in one short sentence.
- Colouring from skin undertone (warm, cool, neutral, olive: look at the skin, veins if visible, hair and eye colour), and contrast between hair, skin and eyes (low, medium, high). Name the colour season (for example "Deep Autumn", "Clear Winter", "Soft Summer", "Light Spring").
Be generous and specific: this is a full consultation, not a teaser. Every tip names a concrete thing and says why in a few words.
- best_colors: 12 colours that light up their face (mix of brights and deeper shades), best_neutrals: 5 neutrals for basics (coats, trousers, bags), avoid_colors: 6 colours that wash them out or clash. Each with a short name and an accurate #RRGGBB hex.
- beauty_colors: 5 shades for lips, blush or brows (or, for a beard wearer, 0 to 5 accent shades) with name and hex.
- metals: gold, silver, rose gold or a mix, in a few words.
- necklines: 5 necklines and collars that flatter this face shape.
- hair: 5 haircuts or styling ideas. hair_colors: 4 hair colour ideas that suit their colouring (subtle to bold).
- glasses: 4 frame shapes and materials. earrings: 4 earring styles. necklaces: 3 necklace lengths or styles. hats_scarves: 3 hats, caps or scarves.
- patterns: 4 prints, pattern scales and fabrics that suit their contrast level.
- beauty: 5 tips for ${beautyKind}.
- avoid_tips: 5 things that fight this face shape or colouring (cuts, necklines, frames, shades), each with the reason.
- combos: 4 ready colour combinations from their palette, such as "camel coat + rust knit + cream jeans".
- hair_now: describe their current hair in English for an illustrator, max 25 words: length, texture, colour, parting, fringe and how it is styled (for example "long, softly wavy dark brown hair with a middle part and face-framing layers").
- summary: 2 or 3 warm, personal sentences speaking to them directly${firstName ? ` (their name is ${firstName})` : ''}: what stands out about their colouring and the one thing to try first.
Strict rules:
- Never rate or comment on attractiveness, weight, age, skin conditions, or guess race, ethnicity or religion. Only shape, colouring and style.
- Lighting and filters change colours: if the light is very warm, cold or dim, still give your best reading and mention it briefly in the summary.
- If there is no clear human face, several faces, or the face is mostly hidden, set face_found to false and explain kindly in "problem" what photo works best (one face, facing the camera, daylight, hair off the face). Leave the other fields empty.
- Write every text field in ${lang}. Hex codes and the enum values stay as specified.
Return JSON only.`;

  let result: Record<string, unknown>;
  try {
    const text = await ask(ai, system, once([{ inline: { mime: m[1], data: m[2] } }, { text: 'Here is my selfie. Read my face shape and colours, please.' }]), 5000, true, FACE_SCHEMA);
    result = parseJson(text);
  } catch (e) {
    console.error('face reading failed', e);
    return json({ error: 'failed', message: e instanceof Error && /busy/.test(e.message) ? e.message : 'Your stylist could not read that photo. Try again in a moment.' }, 500);
  }

  const hex = (v: unknown) => typeof v === 'string' && /^#[0-9a-fA-F]{6}$/.test(v.trim()) ? v.trim().toLowerCase() : null;
  const swatches = (list: unknown, max: number) => (Array.isArray(list) ? list : [])
    .map((c: { name?: unknown; hex?: unknown }) => ({ name: String(c?.name || '').slice(0, 40), hex: hex(c?.hex) }))
    .filter((c) => c.name && c.hex).slice(0, max);
  const tips = (list: unknown) => (Array.isArray(list) ? list : []).map((t) => String(t).slice(0, 160)).filter(Boolean).slice(0, 6);
  const SHAPES = ['oval', 'round', 'square', 'heart', 'diamond', 'oblong', 'triangle'];
  const ok = result.face_found === true && SHAPES.includes(String(result.face_shape));
  const card = ok ? {
    type: 'face', face_found: true, face_shape: String(result.face_shape), shape_reason: String(result.shape_reason || '').slice(0, 220),
    undertone: String(result.undertone || ''), contrast: String(result.contrast || ''), season: String(result.season || '').slice(0, 40),
    best_colors: swatches(result.best_colors, 12), best_neutrals: swatches(result.best_neutrals, 6), avoid_colors: swatches(result.avoid_colors, 8),
    beauty_colors: swatches(result.beauty_colors, 6), metals: String(result.metals || '').slice(0, 120),
    necklines: tips(result.necklines), hair: tips(result.hair), hair_colors: tips(result.hair_colors), glasses: tips(result.glasses),
    earrings: tips(result.earrings), necklaces: tips(result.necklaces), hats_scarves: tips(result.hats_scarves), patterns: tips(result.patterns),
    beauty: tips(result.beauty), avoid_tips: tips(result.avoid_tips), combos: tips(result.combos), lang,
    hair_now: String(result.hair_now || '').slice(0, 300),
  } : { type: 'face', face_found: false, lang };
  const summary = String((ok ? result.summary : result.problem) || '').trim().slice(0, 1200)
    || (ok ? 'Here is your face reading.' : 'I could not see one clear face in that photo. Try a selfie facing the camera in daylight, with your hair off your face.');

  const { data: userMsg, error: e1 } = await admin.from('stylist_messages')
    .insert({ user_id: userId, role: 'user', body: 'Read my face', card: { type: 'face_request' } }).select().single();
  if (e1) throw e1;
  const { data: botMsg, error: e2 } = await admin.from('stylist_messages')
    .insert({ user_id: userId, role: 'assistant', body: summary, card }).select().single();
  if (e2) throw e2;
  if (ok) await admin.from('face_readings').upsert({ user_id: userId, result: card, created_at: new Date().toISOString() });
  return json({ user: userMsg, assistant: botMsg });
}

// ---------- outfit look: a person of the user's build wearing the outfit ----------
// Uses the real garment photos as references (shrunk on the phone to under 512 px):
// 1) Cloudflare Workers AI, FLUX.2 [klein] (free daily allowance), needs CF_ACCOUNT_ID + CF_AI_TOKEN.
// 2) Gemini image models, if the Gemini key has image access.
// Results are saved, so the same outfit on the same body is only generated once.
const IMAGE_MODELS = (Deno.env.get('GEMINI_IMAGE_MODEL') || 'gemini-3.1-flash-lite-image,gemini-3.1-flash-image,gemini-2.5-flash-image').split(',');
const CF_IMAGE_MODEL = Deno.env.get('CF_IMAGE_MODEL') || '@cf/black-forest-labs/flux-2-klein-4b';
const MAX_LOOKS_PER_DAY = 25;
let geminiImageBlocked = 0;   // remembers for a while that this key has no image quota
type Ref = { mime: string; data: string; label: string };

async function sha(text: string) {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
  return [...d].map((b) => b.toString(16).padStart(2, '0')).join('').slice(0, 32);
}
const b64bytes = (b64: string) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));

async function cloudflareImage(prompt: string, refs: Ref[]) {
  const account = Deno.env.get('CF_ACCOUNT_ID'), token = Deno.env.get('CF_AI_TOKEN');
  if (!account || !token) return null;
  const form = new FormData();
  form.append('prompt', prompt);
  form.append('width', '768');
  form.append('height', '1152');
  refs.slice(0, 4).forEach((r, n) => form.append(`input_image_${n}`, new Blob([b64bytes(r.data)], { type: r.mime }), `ref${n}.jpg`));
  for (let attempt = 0; attempt < 2; attempt++) {
    const t0 = Date.now();
    try {
      const r = await fetch(`https://api.cloudflare.com/client/v4/accounts/${account}/ai/run/${CF_IMAGE_MODEL}`, {
        method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: form, signal: AbortSignal.timeout(90000),
      });
      const txt = await r.text();
      console.log(`look: cloudflare ${CF_IMAGE_MODEL} -> ${r.status} in ${Date.now() - t0} ms`);
      if (r.ok) {
        const data = JSON.parse(txt);
        const b64 = data?.result?.image || data?.image;
        if (b64) return { mime: 'image/jpeg', bytes: b64bytes(b64), source: 'cloudflare' };
        console.log('look: cloudflare answer had no image', txt.slice(0, 200));
        return null;
      }
      console.log('look: cloudflare error', txt.slice(0, 300));
      if (r.status === 429 || r.status >= 500) { await sleep(2000); continue; }
      return null;
    } catch (_) { console.log('look: cloudflare timed out'); }
  }
  return null;
}

async function geminiImage(key: string, prompt: string, refs: Ref[]) {
  if (Date.now() < geminiImageBlocked) return null;
  const parts: unknown[] = [{ text: prompt }];
  refs.forEach((p, n) => parts.push({ text: `Image ${n}: ${p.label}` }, { inline_data: { mime_type: p.mime, data: p.data } }));
  for (const model of IMAGE_MODELS) {
    const t0 = Date.now();
    let r: Response;
    try {
      r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model.trim()}:generateContent`, {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-goog-api-key': key },
        body: JSON.stringify({ contents: [{ role: 'user', parts }],
          generationConfig: { responseModalities: ['IMAGE'], imageConfig: { aspectRatio: '2:3' } } }),
        signal: AbortSignal.timeout(70000),
      });
    } catch (_) { console.log(`look: ${model} timed out`); continue; }
    const txt = await r.text();
    console.log(`look: ${model} -> ${r.status} in ${Date.now() - t0} ms`);
    if (r.ok) {
      try {
        const data = JSON.parse(txt);
        const img = (data.candidates?.[0]?.content?.parts || []).find((p: { inlineData?: { data?: string } }) => p.inlineData?.data);
        if (img) return { mime: img.inlineData.mimeType || 'image/png', bytes: b64bytes(img.inlineData.data), source: 'gemini' };
      } catch (_) { /* fall through */ }
      continue;
    }
    if (r.status === 429) { geminiImageBlocked = Date.now() + 30 * 60 * 1000; return null; }   // no image quota on this key
    if (r.status === 400 || r.status === 403) return null;
  }
  return null;
}

function describeItem(i: { category: string; name?: string | null; ai_desc?: Record<string, unknown> | null }) {
  const d = i.ai_desc || {};
  const bits = [d.main_color, d.pattern && d.pattern !== 'solid' ? d.pattern : '', d.material, i.name || '', d.description || '']
    .map((x) => String(x || '').trim()).filter(Boolean);
  const kind: Record<string, string> = { top: 'top', bottom: 'trousers or skirt', dress: 'dress', outerwear: 'jacket or coat', shoes: 'shoes', bag: 'bag', accessory: 'accessory', sport: 'sportswear' };
  return `${kind[i.category] || i.category}${bits.length ? ` (${[...new Set(bits)].join(', ')})` : ''}`;
}

// The look picture's wording. A copy saved in app_settings (key "look_prompt", server only) takes
// precedence, so the style can be tuned without a new release. Placeholders: {person} {hair} {body}
// {outfit} {fixes} {pose}. Changing the wording makes new pictures (it is part of the saved key).
const LOOK_TEMPLATE = 'Full-body fashion lookbook photo in the style of a Xiaohongshu outfit-of-the-day post, shot in a bright studio. '
  + 'A young {person} figure with smooth matte porcelain-white skin, like a real person sculpted in white porcelain: '
  + 'a realistic slender fashion-model body with elongated proportions, a small head, long legs, narrow shoulders and natural relaxed posture. '
  + 'The head has a smooth egg-shaped, completely blank matte white face: no eyes, no nose, no mouth, no makeup, no mannequin seams or joints anywhere. '
  + 'Real, glossy human hair: {hair}, soft and voluminous, with thin strands falling across the blank face and over the shoulders. '
  + 'Build: {body}. '
  + 'Outfit: {outfit}. Every garment is copied exactly from its photo: same colour, print, graphics, fabric, texture, fit and length, '
  + 'worn with relaxed street-style styling (oversized pieces stay oversized, wide trousers pool slightly over the shoes, jackets hang open or slip off one shoulder). {fixes}'
  + 'Pose: {pose}, natural and candid like a street-style photo, head tilted slightly. '
  + 'Very light, almost white pale grey seamless backdrop (#EEEEF0), flat, soft, even studio lighting with no sun streaks or light patches, only a faint soft shadow under the feet. '
  + 'Vertical framing: the figure fills the frame from just above the head to just below the shoes. '
  + 'Photorealistic, crisp fabric detail, 85 mm lens. No text, no watermark, no logo, no frame.';
const POSES = [
  'one hand in the trouser pocket, the other arm relaxed, weight on one leg',
  'one hand lifted lightly to the hair, a slight shift of the hips',
  'standing relaxed with both hands in the pockets, one knee softly bent',
  'one hand at the collar, the other relaxed, a small step forward',
];

async function outfitLook(userId: string, body: { item_ids?: unknown; refs?: unknown; again?: boolean }, admin: ReturnType<typeof createClient>) {
  const ids = [...new Set((Array.isArray(body.item_ids) ? body.item_ids : []).map(String))].slice(0, 8);
  if (!ids.length) return json({ error: 'bad_outfit', message: 'Pick an outfit first.' }, 400);
  const [{ data: items }, { data: profile }, { data: priv }, { data: faceRow }] = await Promise.all([
    admin.from('closet_items').select('id,category,name,ai_desc').eq('owner_id', userId).in('id', ids),
    admin.from('style_profiles').select('height_cm,weight_kg,body_shape,hair_color,hair_length,hair_texture,hair_desc,photo_path').eq('user_id', userId).maybeSingle(),
    admin.from('user_private').select('gender').eq('user_id', userId).maybeSingle(),
    admin.from('face_readings').select('result').eq('user_id', userId).maybeSingle(),
  ]);
  if (!items?.length || items.length !== ids.length) return json({ error: 'bad_outfit', message: 'Some of these clothes are no longer in your closet.' }, 400);
  if (!profile) return json({ error: 'no_profile', message: 'Add your height, weight and body shape in your style profile so your stylist can show the look on your body type.' }, 400);

  const g = String(priv?.gender || '').toLowerCase();
  const person = /^(male|man|m)$/.test(g) ? 'male' : /^(female|woman|f)$/.test(g) ? 'female' : 'androgynous';
  const h = Number(profile.height_cm), w = Number(profile.weight_kg);
  const bmi = w / Math.pow(h / 100, 2);
  const build = bmi < 18.5 ? 'slim, slender' : bmi < 25 ? 'average, healthy' : bmi < 30 ? 'curvy, fuller' : 'plus-size, full-figured';
  const heightWord = h < 155 ? 'petite' : h < 165 ? 'average-height' : h < 178 ? 'tall' : 'very tall';

  // Hair, best source first: their profile photo, their face-reading selfie, then what they picked in the profile
  let hair = String(profile.hair_desc || '').trim();
  if (!hair && profile.photo_path) {
    const ai = provider();
    const { data: signed } = await admin.storage.from('media').createSignedUrl(profile.photo_path, 300);
    if (ai && signed?.signedUrl) {
      try {
        hair = (await ask(ai, 'You describe hair for a fashion illustrator. Plain text, English, one line, max 25 words. Only the hair: length, texture, colour, parting, fringe, styling. If no hair is visible, answer: none.',
          once([{ image: signed.signedUrl }, { text: 'Describe this person\'s hair.' }]), 120, false)).trim().replace(/^"|"$/g, '').slice(0, 300);
        if (/^none\.?$/i.test(hair)) hair = '';
        if (hair) await admin.from('style_profiles').update({ hair_desc: hair }).eq('user_id', userId);
      } catch (_) { hair = ''; }
    }
  }
  if (!hair && faceRow?.result?.hair_now) hair = String(faceRow.result.hair_now);
  if (!hair) {
    const len = String(profile.hair_length || '').toLowerCase(), tex = String(profile.hair_texture || '').toLowerCase();
    const col = String(profile.hair_color || '').toLowerCase();
    hair = len === 'shaved' ? `a closely shaved head${col && col !== 'dyed' ? ` with ${col} stubble` : ''}`
      : [len || (person === 'male' ? 'short' : 'long'), tex, col && col !== 'dyed' ? col : (col === 'dyed' ? 'dyed' : 'dark brown'), 'hair'].filter(Boolean).join(' ');
  }
  const bodyText = `${heightWord} ${person} proportions of someone ${h} cm tall weighing ${w} kg, a ${build} build${profile.body_shape ? `, ${profile.body_shape} body shape` : ''}`;

  const { data: tplRow } = await admin.from('app_settings').select('value').eq('key', 'look_prompt').maybeSingle();
  const template = String(tplRow?.value || LOOK_TEMPLATE);
  const key = await sha(JSON.stringify(['v4', template, ids.slice().sort(), h, w, profile.body_shape, person, hair]));
  // file name: <key>.<c|g>.jpg (c = Cloudflare, g = Gemini)
  if (!body.again) {
    const { data: hit } = await admin.storage.from('media').list(`${userId}/looks`, { search: key, limit: 1 });
    if (hit?.length) {
      const path = `${userId}/looks/${hit[0].name}`;
      const { data: signed } = await admin.storage.from('media').createSignedUrl(path, 3600);
      if (signed?.signedUrl) return json({ url: signed.signedUrl, path, cached: true });
    }
  }
  const canCF = !!(Deno.env.get('CF_ACCOUNT_ID') && Deno.env.get('CF_AI_TOKEN'));
  const geminiKey = Deno.env.get('GEMINI_API_KEY');
  if (!canCF && (!geminiKey || Date.now() < geminiImageBlocked))
    return json({ error: 'not_configured', message: 'Outfit photos are not connected yet.' }, 503);

  // daily limit (each saved picture counts)
  const { data: saved } = await admin.storage.from('media').list(`${userId}/looks`, { limit: 200, sortBy: { column: 'created_at', order: 'desc' } });
  const since = Date.now() - 24 * 3600 * 1000;
  if ((saved || []).filter((f) => Date.parse(f.created_at || '') > since).length >= MAX_LOOKS_PER_DAY)
    return json({ error: 'limit', message: 'You have made a lot of looks today. Try again tomorrow.' }, 429);

  // reference photos sent by the phone: one per garment id, small jpegs
  const byId = new Map(items.map((i) => [i.id, i]));
  const refs: (Ref & { id: string })[] = [];
  for (const r of (Array.isArray(body.refs) ? body.refs : []).slice(0, 4) as { id?: unknown; image?: unknown }[]) {
    const m = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/.exec(String(r?.image || ''));
    const item = byId.get(String(r?.id));
    if (!m || !item || m[2].length > 400_000 || refs.some((x) => x.id === item.id)) continue;
    refs.push({ id: item.id, mime: m[1], data: m[2], label: describeItem(item) });
  }
  const shown = refs.map((r, n) => `image ${n} is the ${r.label}`).join('; ');
  const others = items.filter((i) => !refs.some((r) => r.id === i.id)).map(describeItem);
  const hasBag = items.some((i) => i.category === 'bag');
  const outfit = `${refs.length ? shown : ''}${others.length ? `${refs.length ? '; plus ' : ''}${others.join(', ')}` : ''}`;
  const fixes = (items.some((i) => i.category === 'shoes') ? '' : 'No shoes are listed, so add simple sneakers that suit the outfit. ')
    + (items.some((i) => ['top', 'dress', 'sport'].includes(i.category)) ? '' : 'No top is listed, so add a plain fitted top. ')
    + (items.some((i) => ['bottom', 'dress', 'sport'].includes(i.category)) ? '' : 'No bottoms are listed, so add simple trousers that suit the outfit. ')
    + (items.some((i) => ['bag', 'accessory'].includes(i.category)) ? '' : 'No bag and no extra accessories. ');
  const pose = hasBag ? 'the bag carried on the shoulder or in one hand, the other hand relaxed, weight on one leg'
    : POSES[parseInt(key.slice(0, 2), 16) % POSES.length];
  const fill: Record<string, string> = { person: person === 'androgynous' ? 'person' : person === 'male' ? 'man' : 'woman', hair, body: bodyText, outfit, fixes, pose };
  const prompt = template.replace(/\{(\w+)\}/g, (m, k) => fill[k] ?? m);

  let img = null as null | { mime: string; bytes: Uint8Array; source: string };
  if (canCF) img = await cloudflareImage(prompt, refs);
  if (!img && geminiKey) img = await geminiImage(geminiKey, prompt, refs);
  if (!img && !canCF) return json({ error: 'not_configured', message: 'Outfit photos are not connected yet.' }, 503);
  if (!img) return json({ error: 'busy', message: 'Your stylist could not create this look right now. Try again in a minute.' }, 503);

  // a new picture replaces any older one for the same outfit and body
  const { data: old } = await admin.storage.from('media').list(`${userId}/looks`, { search: key, limit: 5 });
  if (old?.length) await admin.storage.from('media').remove(old.map((f) => `${userId}/looks/${f.name}`));
  const path = `${userId}/looks/${key}.${img.source === 'gemini' ? 'g' : 'c'}.${img.mime === 'image/png' ? 'png' : 'jpg'}`;
  const { error: upErr } = await admin.storage.from('media').upload(path, img.bytes, { contentType: img.mime, upsert: true });
  if (upErr) throw upErr;
  const { data: signed } = await admin.storage.from('media').createSignedUrl(path, 3600);
  return json({ url: signed?.signedUrl, path, cached: false });
}
