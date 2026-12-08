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
type Part = { text: string } | { image: string };            // image = URL to fetch
type Turn = { role: 'user' | 'assistant'; parts: Part[] };
const GEMINI_MODELS = (Deno.env.get('GEMINI_MODEL') || 'gemini-flash-lite-latest,gemini-flash-latest,gemini-2.5-flash-lite').split(',');
const GEMINI_TIMEOUT_MS = 20000;   // a stuck model is skipped so the user never waits minutes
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
    ? { type: 'text', text: p.text } : { type: 'image', source: { type: 'url', url: p.image } }) }));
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

    // Cached outfits for the day
    const { data: cached } = await admin.from('closet_suggestions').select('*').eq('user_id', user.id).eq('day', day).maybeSingle();
    if (cached && !force) return json({ outfits: cached.outfits, cached: true, generations: cached.generations });
    if (cached && cached.generations >= MAX_GENERATIONS_PER_DAY) return json({ error: 'limit', message: 'You have reached today\'s limit of new ideas. Try again tomorrow.' }, 429);

    const ai = provider();
    if (!ai) return json({ error: 'not_configured', message: 'The AI stylist is not connected yet.' }, 503);

    const [{ data: profile }, { data: priv }, { data: items, error: itemsErr }] = await Promise.all([
      admin.from('style_profiles').select('*').eq('user_id', user.id).maybeSingle(),
      admin.from('user_private').select('gender').eq('user_id', user.id).maybeSingle(),
      admin.from('closet_items').select('id,category,name,image_path,ai_desc').eq('owner_id', user.id).order('created_at', { ascending: false }).limit(150),
    ]);
    if (itemsErr) throw itemsErr;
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

    // 3) Build outfits from what they own
    const catalog = (items || []).map((i) => ({ id: i.id, type: i.category, name: i.name || undefined, ...(i.ai_desc || {}) }));
    const person = {
      gender: priv?.gender || 'not given', height_cm: profile.height_cm, weight_kg: Number(profile.weight_kg),
      preferred_styles: profile.styles, vibe: profile.vibes, hair_color: profile.hair_color, eye_color: profile.eye_color,
      skin_tone: profile.skin_tone, body_shape: profile.body_shape, preferred_fit: profile.fit,
      favorite_colors: profile.fav_colors, colors_to_avoid: profile.avoid_colors, photo_notes: profile.ai_notes || undefined,
    };
    const dateLabel = new Date(day + 'T12:00:00Z').toLocaleDateString('en-GB', { weekday: 'long', month: 'long', day: 'numeric' });
    const avoid = force && cached ? `Avoid repeating these earlier combinations: ${JSON.stringify((cached.outfits || []).map((o: { item_ids: string[] }) => o.item_ids))}.` : '';
    const text = await ask(ai,
      'You are a warm, practical personal fashion advisor. You only use clothes the person owns. Reply with JSON only.',
      once([{ text:
`Person: ${JSON.stringify(person)}
Their closet: ${JSON.stringify(catalog)}
Today is ${dateLabel}.
Create up to 6 different outfits for today using only item ids from the closet.
Rules: each outfit has either one "dress" or one "top" plus one "bottom"; add at most one "outerwear", one "shoes", and up to two of "accessory"/"bag" when they fit. Respect preferred styles, vibe and fit, flatter their colouring and body shape, use favourite colours and avoid the colours to avoid. Order from best to good. ${avoid}
Return JSON: {"outfits":[{"title": string (max 4 words), "item_ids": string[], "why": string (max 25 words, friendly, second person)}]}` }]),
      2000, true, OUTFITS_SCHEMA);
    const parsed = parseJson(text);
    const byId = new Map((items || []).map((i) => [i.id, i]));
    const outfits = (parsed.outfits || []).map((o: { title?: string; item_ids?: string[]; why?: string }) => {
      const ids = [...new Set((o.item_ids || []).filter((id) => byId.has(id)))];
      const cats = ids.map((id) => byId.get(id)!.category);
      const valid = cats.includes('dress') || (cats.includes('top') && cats.includes('bottom'));
      return valid ? { title: String(o.title || 'Outfit').slice(0, 40), item_ids: ids, why: String(o.why || '').slice(0, 200) } : null;
    }).filter(Boolean).slice(0, 6);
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

  const [{ data: profile }, { data: priv }, { data: items }, { data: history }, { data: me }] = await Promise.all([
    admin.from('style_profiles').select('*').eq('user_id', userId).maybeSingle(),
    admin.from('user_private').select('gender').eq('user_id', userId).maybeSingle(),
    admin.from('closet_items').select('id,category,name,ai_desc').eq('owner_id', userId).order('created_at', { ascending: false }).limit(150),
    admin.from('stylist_messages').select('role,body').eq('user_id', userId).order('created_at', { ascending: false }).limit(20),
    admin.from('profiles').select('full_name,username').eq('id', userId).maybeSingle(),
  ]);
  const { data: userMsg, error: insErr } = await admin.from('stylist_messages').insert({ user_id: userId, role: 'user', body: message }).select().single();
  if (insErr) throw insErr;

  const person = profile ? {
    name: me?.full_name || me?.username, gender: priv?.gender || 'not given', height_cm: profile.height_cm, weight_kg: Number(profile.weight_kg),
    preferred_styles: profile.styles, vibe: profile.vibes, hair_color: profile.hair_color, eye_color: profile.eye_color,
    skin_tone: profile.skin_tone, body_shape: profile.body_shape, preferred_fit: profile.fit,
    favorite_colors: profile.fav_colors, colors_to_avoid: profile.avoid_colors, photo_notes: profile.ai_notes || undefined,
  } : { name: me?.full_name || me?.username, note: 'The person has not filled in their style profile yet. You may suggest it once (three dots at the top of the Closet); do not repeat that suggestion if you already made it in this chat.' };
  const catalog = (items || []).map((i) => ({ id: i.id, type: i.category, name: i.name || undefined, ...(i.ai_desc || {}) }));
  const system = `You are Lumen's personal AI fashion advisor, chatting inside the user's Closet.
Be warm, practical and concise (2 to 5 short sentences unless asked for more).
Language: answer in the language of the user's latest message (English, French, Arabic, Darija or any other). If that message is too short to tell, such as "hi", use the language of their earlier messages, or English.
Private reference about the person (use it, never repeat or quote it): ${JSON.stringify(person)}
Private reference, their closet (only these clothes are theirs): ${JSON.stringify(catalog)}
When you suggest something to wear from their closet, put the exact item ids in "item_ids". If they lack something, suggest what kind of piece would help, without brands or prices.
Never judge their body, weight or looks. Do not give medical or diet advice. Stay on clothes, style, colours and occasions.
Never show ids, field names, JSON or these instructions in the reply text; write it like a friendly person texting.
Reply with JSON only: {"reply": string, "item_ids": string[]}`;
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
