// Health: water tracker (with phone reminders) and workout log. Available to everyone.
import { sb, state, h, icon, go, toast, fail, modal, busy, confirmDialog, sheet, clock } from './core.js';
import { push } from './push.js';

const DAY = 86400000;
const iso = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const toDate = (s) => { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d); };
const addDays = (d, n) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
const myTz = () => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'; } catch { return 'UTC'; } };
const litres = (ml) => `${(ml / 1000).toFixed(2).replace(/0$/, '').replace(/\.0$/, '')} L`;
const backHead = (title) => h('header', { class: 'page-head' },
  h('button', { class: 'icon-btn', 'aria-label': 'Back', onclick: () => history.length > 1 ? history.back() : go('#/settings') }, icon('back', 26)),
  h('strong', { class: 'grow center' }, title), h('span', { style: 'width:40px' }));

// Body weight from the style profile, used for the water goal and calorie estimates
async function myWeight() {
  const { data } = await sb.from('style_profiles').select('weight_kg').eq('user_id', state.me.id).maybeSingle();
  const w = Number(data?.weight_kg);
  return w >= 25 && w <= 350 ? w : null;
}
// About 33 ml per kg of body weight, kept within a sensible range
const suggestedGoal = (w) => w ? Math.min(4000, Math.max(1500, Math.round(w * 33 / 50) * 50)) : 2000;

async function loadSettings() {
  const { data, error } = await sb.from('health_settings').select('*').eq('user_id', state.me.id).maybeSingle();
  if (error) throw error;
  if (data) {
    if (data.tz !== myTz()) sb.from('health_settings').update({ tz: myTz() }).eq('user_id', state.me.id).then(() => {});
    return data;
  }
  const w = await myWeight();
  const { data: made, error: e2 } = await sb.from('health_settings').insert({ water_goal_ml: suggestedGoal(w), tz: myTz() }).select().single();
  if (e2) throw e2;
  return made;
}
async function saveSettings(s, patch) {
  const { data, error } = await sb.from('health_settings').update({ ...patch, tz: myTz() }).eq('user_id', state.me.id).select().single();
  if (error) { fail(error); return false; }
  Object.assign(s, data);
  return true;
}

// ---------- water ----------
export async function viewWater(root, cleanups) {
  root.append(backHead('Water'));
  const body = h('div', { class: 'hl pad col gap' }, h('div', { class: 'spinner' }));
  root.append(body);
  const s = await loadSettings();
  const today = iso(new Date());
  let logs = [];

  const ring = h('div', { class: 'hl-ring' });
  const quick = h('div', { class: 'hl-quick' });
  const todayList = h('div', { class: 'hl-list' });
  const week = h('div', { class: 'hl-week' });
  const stats = h('div', { class: 'hl-stats' });

  async function load() {
    const { data, error } = await sb.from('water_logs').select('id,day,amount_ml,created_at').gte('day', iso(addDays(new Date(), -29))).order('created_at', { ascending: false }).limit(1000);
    if (error) return fail(error);
    logs = data;
    draw();
  }
  const totalOn = (day) => logs.filter((l) => l.day === day).reduce((a, l) => a + l.amount_ml, 0);

  function draw() {
    const total = totalOn(today), goal = s.water_goal_ml, pct = Math.min(1, total / goal);
    const R = 74, C = 2 * Math.PI * R;
    ring.innerHTML = `<svg viewBox="0 0 180 180" aria-hidden="true"><circle cx="90" cy="90" r="${R}" class="hl-track"/>
      <circle cx="90" cy="90" r="${R}" class="hl-fill" stroke-dasharray="${C}" stroke-dashoffset="${C * (1 - pct)}" transform="rotate(-90 90 90)"/></svg>`;
    ring.append(h('div', { class: 'hl-ring-text' },
      h('div', { class: 'hl-big' }, litres(total)),
      h('div', { class: 'muted small' }, `of ${litres(goal)}`),
      h('div', { class: 'hl-pct' }, total >= goal ? 'Goal reached' : `${Math.round(pct * 100)}%`)));

    const sizes = [...new Set([s.glass_ml, 150, 330, 500])].slice(0, 4);
    quick.replaceChildren(...sizes.map((ml, n) => h('button', { class: 'hl-add' + (n === 0 ? ' main' : ''), onclick: (e) => add(ml, e.currentTarget) },
      icon('add', 18), n === 0 ? `Glass ${ml} ml` : `${ml} ml`)),
      h('button', { class: 'hl-add ghost', onclick: customAmount }, 'Other'));

    const mine = logs.filter((l) => l.day === today);
    todayList.replaceChildren(...(mine.length ? mine.map((l) => h('div', { class: 'hl-row' },
      h('span', { class: 'hl-dot' }), h('span', { class: 'grow' }, `${l.amount_ml} ml`), h('span', { class: 'muted small' }, clock(l.created_at)),
      h('button', { class: 'icon-btn', 'aria-label': `Remove ${l.amount_ml} ml`, onclick: () => remove(l) }, icon('x', 16))))
      : [h('p', { class: 'muted small center' }, 'Nothing logged today yet. Tap a glass above each time you drink.')]));

    // last 7 days
    const days = Array.from({ length: 7 }, (_, i) => iso(addDays(new Date(), i - 6)));
    week.replaceChildren(...days.map((d) => {
      const t = totalOn(d), hgt = Math.min(1, t / goal);
      return h('div', { class: 'hl-bar' + (t >= goal ? ' met' : '') + (d === today ? ' today' : ''), title: `${litres(t)}` },
        h('div', { class: 'hl-bar-col' }, h('i', { style: `height:${Math.max(hgt * 100, t ? 4 : 0)}%` })),
        h('span', {}, toDate(d).toLocaleDateString(undefined, { weekday: 'narrow' })));
    }));

    // streak: days in a row at the goal (today counts once it is reached)
    let streak = 0;
    for (let i = totalOn(today) >= goal ? 0 : 1; i < 30; i++) { if (totalOn(iso(addDays(new Date(), -i))) >= goal) streak++; else break; }
    const last7 = days.map(totalOn), avg = Math.round(last7.reduce((a, b) => a + b, 0) / 7);
    stats.replaceChildren(
      h('div', {}, h('strong', {}, String(streak)), h('span', { class: 'muted small' }, streak === 1 ? 'day streak' : 'day streak')),
      h('div', {}, h('strong', {}, litres(avg)), h('span', { class: 'muted small' }, '7-day average')),
      h('div', {}, h('strong', {}, `${last7.filter((t) => t >= goal).length}/7`), h('span', { class: 'muted small' }, 'goals met')));
  }

  async function add(ml, btn) {
    if (btn) btn.disabled = true;
    const { data, error } = await sb.from('water_logs').insert({ day: today, amount_ml: ml }).select().single();
    if (btn) btn.disabled = false;
    if (error) return fail(error);
    const before = totalOn(today);
    logs.unshift(data); draw();
    if (before < s.water_goal_ml && before + ml >= s.water_goal_ml) toast('Daily water goal reached');
  }
  async function remove(l) {
    const { error } = await sb.from('water_logs').delete().eq('id', l.id);
    if (error) return fail(error);
    logs = logs.filter((x) => x.id !== l.id); draw();
  }
  function customAmount() {
    const inp = h('input', { class: 'input', type: 'number', min: 10, max: 2000, step: 10, placeholder: 'Amount in ml', required: true });
    const btn = h('button', { class: 'btn primary block', type: 'submit' }, 'Add');
    const form = h('form', { class: 'col gap' }, inp, btn);
    const m = modal('Add water', form);
    setTimeout(() => inp.focus(), 50);
    form.onsubmit = async (e) => {
      e.preventDefault();
      const ml = Math.round(+inp.value);
      if (!(ml >= 10 && ml <= 2000)) return toast('Enter between 10 and 2000 ml', 'error');
      m.close(); add(ml);
    };
  }

  // goal and glass size
  const goalInp = h('input', { class: 'input hl-num', type: 'number', min: 500, max: 6000, step: 50, value: s.water_goal_ml });
  const glassSel = h('select', { class: 'input hl-num' }, [150, 200, 250, 300, 330, 350, 400, 500].map((v) => h('option', { value: v, selected: v === s.glass_ml }, `${v} ml`)));
  const suggestBtn = h('button', { class: 'btn ghost small', type: 'button' }, 'Use suggestion');
  const suggestNote = h('div', { class: 'muted small' });
  myWeight().then((w) => {
    suggestNote.textContent = w ? `Suggested for ${w} kg: ${litres(suggestedGoal(w))} a day (about 33 ml per kg). Drink more on hot days and workout days.`
      : 'Add your weight in your style profile (Closet) for a personal suggestion. 2 L is a common starting point.';
    suggestBtn.onclick = async () => { goalInp.value = suggestedGoal(w); if (await saveSettings(s, { water_goal_ml: suggestedGoal(w) })) { draw(); toast('Goal updated'); } };
  });
  goalInp.onchange = async () => {
    const v = Math.round(+goalInp.value / 50) * 50;
    if (!(v >= 500 && v <= 6000)) { goalInp.value = s.water_goal_ml; return toast('Choose between 500 and 6000 ml', 'error'); }
    goalInp.value = v;
    if (await saveSettings(s, { water_goal_ml: v })) draw();
  };
  glassSel.onchange = async () => { if (await saveSettings(s, { glass_ml: +glassSel.value })) draw(); };

  // reminders: phone notifications sent by the server, also when Lumen is closed
  const remSw = h('input', { type: 'checkbox', class: 'switch' }); remSw.checked = s.water_reminders;
  const every = h('select', { class: 'input hl-num' }, [[60, 'Every hour'], [90, 'Every 1.5 hours'], [120, 'Every 2 hours'], [180, 'Every 3 hours']]
    .map(([v, t]) => h('option', { value: v, selected: v === s.remind_every_min }, t)));
  const hourOpt = (v) => h('option', { value: v }, `${String(v % 24).padStart(2, '0')}:00`);
  const wake = h('select', { class: 'input hl-num' }, Array.from({ length: 24 }, (_, i) => hourOpt(i))); wake.value = s.wake_hour;
  const sleep = h('select', { class: 'input hl-num' }, Array.from({ length: 24 }, (_, i) => hourOpt(i + 1))); sleep.value = s.sleep_hour;
  const remNote = h('div', { class: 'muted small' });
  const remOpts = h('div', { class: 'col gap' },
    h('label', { class: 'hl-field' }, h('span', { class: 'grow' }, 'How often'), every),
    h('label', { class: 'hl-field' }, h('span', { class: 'grow' }, 'From'), wake),
    h('label', { class: 'hl-field' }, h('span', { class: 'grow' }, 'Until'), sleep));
  const drawRem = async () => {
    remOpts.hidden = !remSw.checked;
    const on = await push.enabled().catch(() => false);
    remNote.textContent = !remSw.checked ? 'Get a notification when it is time to drink. They stop once you reach your goal and never come at night.'
      : on ? `Reminders are on for this phone, ${every.selectedOptions[0].textContent.toLowerCase()} between ${wake.selectedOptions[0].textContent} and ${sleep.selectedOptions[0].textContent}, skipped right after you log a drink.`
      : 'Notifications are not allowed on this phone yet, so reminders cannot reach it. Turn them on again to allow them.';
  };
  remSw.onchange = async () => {
    remSw.disabled = true;
    try {
      if (remSw.checked && !(await push.enabled())) await push.enable();
      if (!(await saveSettings(s, { water_reminders: remSw.checked }))) remSw.checked = !remSw.checked;
      else toast(remSw.checked ? 'Water reminders are on' : 'Water reminders are off');
    } catch (e) { remSw.checked = false; toast(e.message, 'error'); }
    remSw.disabled = false; drawRem();
  };
  every.onchange = async () => { await saveSettings(s, { remind_every_min: +every.value }); drawRem(); };
  const hours = async () => {
    if (+sleep.value <= +wake.value) { toast('"Until" must be later than "From"', 'error'); wake.value = s.wake_hour; sleep.value = s.sleep_hour; return; }
    await saveSettings(s, { wake_hour: +wake.value, sleep_hour: +sleep.value }); drawRem();
  };
  wake.onchange = hours; sleep.onchange = hours;
  drawRem();

  body.replaceChildren(
    h('div', { class: 'card hl-hero' }, ring, quick,
      h('button', { class: 'btn ghost small hl-undo', onclick: () => { const last = logs.find((l) => l.day === today); if (last) remove(last); else toast('Nothing to undo today'); } }, 'Undo last')),
    h('div', { class: 'card col gap' }, h('strong', {}, 'This week'), week, stats),
    h('div', { class: 'card col gap' }, h('strong', {}, 'Today'), todayList),
    h('div', { class: 'card col gap' },
      h('label', { class: 'hl-field' }, h('span', { class: 'grow' }, h('strong', {}, 'Remind me to drink')), remSw), remNote, remOpts),
    h('div', { class: 'card col gap' }, h('strong', {}, 'Daily goal'),
      h('label', { class: 'hl-field' }, h('span', { class: 'grow' }, 'Goal (ml)'), goalInp),
      h('label', { class: 'hl-field' }, h('span', { class: 'grow' }, 'Glass size'), glassSel),
      suggestNote, h('div', {}, suggestBtn)));
  await load();
}

// ---------- workouts ----------
const KINDS = [['strength', 'Strength'], ['cardio', 'Cardio'], ['hiit', 'HIIT'], ['yoga', 'Yoga'], ['sport', 'Sport'], ['walk', 'Walk'], ['other', 'Other']];
const KIND_NAME = Object.fromEntries(KINDS);
const MET = { strength: 5, cardio: 8, hiit: 8, yoga: 2.5, sport: 7, walk: 3.5, other: 4.5 };
const EFFORT = { easy: 0.8, moderate: 1, hard: 1.25 };
const COMMON = ['Squat', 'Deadlift', 'Bench press', 'Overhead press', 'Barbell row', 'Pull-up', 'Push-up', 'Lunge', 'Hip thrust', 'Leg press',
  'Lat pulldown', 'Bicep curl', 'Tricep dip', 'Plank', 'Shoulder press', 'Romanian deadlift', 'Calf raise', 'Leg curl', 'Leg extension', 'Chest fly'];
// Calories from the activity's MET value, body weight and time (an estimate, shown only when the weight is known)
const kcal = (w, weight) => weight ? Math.round(MET[w.kind] * EFFORT[w.intensity] * weight * (w.duration_min / 60)) : null;
const mondayOf = (d) => addDays(d, -((d.getDay() + 6) % 7));
const setsText = (ex) => {
  const groups = [];
  for (const st of ex.sets) {
    const label = `${st.reps}${st.kg ? ` x ${st.kg} kg` : ''}`;
    const g = groups[groups.length - 1];
    if (g && g.label === label) g.n++; else groups.push({ label, n: 1 });
  }
  return `${ex.name}: ${groups.map((g) => (g.n > 1 ? `${g.n} sets of ${g.label}` : g.label)).join(', ')}`;
};

export async function viewWorkouts(root, cleanups) {
  root.append(backHead('Workouts'));
  const body = h('div', { class: 'hl pad col gap' }, h('div', { class: 'spinner' }));
  root.append(body);
  const [s, weight] = await Promise.all([loadSettings(), myWeight()]);
  let list = [];

  const weekCard = h('div', { class: 'card col gap' });
  const prCard = h('div', { class: 'card col gap' });
  const hist = h('div', { class: 'col gap' });

  async function load() {
    const { data, error } = await sb.from('workouts').select('*').order('day', { ascending: false }).order('created_at', { ascending: false }).limit(400);
    if (error) return fail(error);
    list = data; draw();
  }

  function draw() {
    const mon = mondayOf(new Date()), monIso = iso(mon), sunIso = iso(addDays(mon, 6));
    const thisWeek = list.filter((w) => w.day >= monIso && w.day <= sunIso);
    const mins = thisWeek.reduce((a, w) => a + w.duration_min, 0);
    const cal = weight ? thisWeek.reduce((a, w) => a + kcal(w, weight), 0) : null;
    // weeks in a row at the weekly goal (this week counts once it is reached)
    let streak = 0;
    for (let i = thisWeek.length >= s.weekly_workouts ? 0 : 1; i < 52; i++) {
      const a = iso(addDays(mon, -7 * i)), b = iso(addDays(mon, -7 * i + 6));
      if (list.filter((w) => w.day >= a && w.day <= b).length >= s.weekly_workouts) streak++; else break;
    }
    const goalSel = h('select', { class: 'input hl-num', 'aria-label': 'Weekly goal' }, Array.from({ length: 7 }, (_, i) => h('option', { value: i + 1, selected: i + 1 === s.weekly_workouts }, `${i + 1} per week`)));
    goalSel.onchange = async () => { if (await saveSettings(s, { weekly_workouts: +goalSel.value })) draw(); };
    const done = Math.min(thisWeek.length, s.weekly_workouts);
    weekCard.replaceChildren(
      h('div', { class: 'row' }, h('strong', { class: 'grow' }, 'This week'), goalSel),
      h('div', { class: 'hl-goalbar' }, ...Array.from({ length: s.weekly_workouts }, (_, i) => h('i', { class: i < done ? 'on' : '' }))),
      h('div', { class: 'hl-days' }, ...Array.from({ length: 7 }, (_, i) => {
        const d = iso(addDays(mon, i)), did = list.some((w) => w.day === d);
        return h('div', { class: 'hl-dayc' + (did ? ' on' : '') + (d === iso(new Date()) ? ' today' : '') }, toDate(d).toLocaleDateString(undefined, { weekday: 'narrow' }));
      })),
      h('div', { class: 'hl-stats' },
        h('div', {}, h('strong', {}, `${thisWeek.length}/${s.weekly_workouts}`), h('span', { class: 'muted small' }, 'workouts')),
        h('div', {}, h('strong', {}, mins >= 60 ? `${Math.floor(mins / 60)}h ${mins % 60}m` : `${mins}m`), h('span', { class: 'muted small' }, 'active time')),
        cal != null ? h('div', {}, h('strong', {}, `${cal}`), h('span', { class: 'muted small' }, 'kcal, estimated'))
          : h('div', {}, h('strong', {}, String(streak)), h('span', { class: 'muted small' }, 'week streak'))),
      cal != null ? h('p', { class: 'muted small' }, `${streak} week streak at your goal.`) : h('p', { class: 'muted small' }, 'Add your weight in your style profile to see estimated calories.'));

    // personal records: heaviest set for each exercise
    const best = new Map();
    for (const w of list) for (const ex of w.exercises || []) for (const st of ex.sets || []) {
      if (!(st.kg > 0)) continue;
      const key = ex.name.trim().toLowerCase(), cur = best.get(key);
      if (!cur || st.kg > cur.kg || (st.kg === cur.kg && st.reps > cur.reps)) best.set(key, { name: ex.name.trim(), kg: st.kg, reps: st.reps, day: w.day });
    }
    const prs = [...best.values()].sort((a, b) => b.day.localeCompare(a.day)).slice(0, 8);
    prCard.hidden = !prs.length;
    prCard.replaceChildren(h('strong', {}, 'Personal records'), ...prs.map((p) => h('div', { class: 'hl-row' },
      h('span', { class: 'grow' }, p.name), h('strong', {}, `${p.kg} kg`), h('span', { class: 'muted small' }, ` x ${p.reps}`),
      h('span', { class: 'muted small hl-when' }, toDate(p.day).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })))));

    hist.replaceChildren(...(list.length ? list.slice(0, 60).map((w) => h('button', { class: 'card hl-wk', onclick: () => openWorkout(w) },
      h('div', { class: 'row' },
        h('span', { class: 'hl-kind' }, KIND_NAME[w.kind]),
        h('strong', { class: 'grow ellipsis' }, w.title || KIND_NAME[w.kind]),
        h('span', { class: 'muted small' }, toDate(w.day).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' }))),
      h('div', { class: 'muted small' }, [`${w.duration_min} min`, w.intensity, weight ? `about ${kcal(w, weight)} kcal` : null].filter(Boolean).join(' · ')),
      ...(w.exercises || []).slice(0, 4).map((ex) => h('div', { class: 'small ellipsis' }, setsText(ex))),
      (w.exercises || []).length > 4 ? h('div', { class: 'muted small' }, `+${w.exercises.length - 4} more`) : null))
      : [h('div', { class: 'card center col gap' }, icon('calendar', 30), h('strong', {}, 'No workouts yet'),
        h('p', { class: 'muted small' }, 'Log your first session: the type, how long, and the exercises with sets and weights if you like.'))]));
  }

  function openWorkout(w) {
    sheet([
      { label: 'Edit', run: () => workoutForm(w) },
      { label: 'Repeat today', run: () => workoutForm({ ...w, id: null, day: iso(new Date()) }) },
      { label: 'Delete', danger: true, run: async () => {
        if (!await confirmDialog('Delete this workout?', 'Delete')) return;
        const { error } = await sb.from('workouts').delete().eq('id', w.id);
        if (error) return fail(error);
        list = list.filter((x) => x.id !== w.id); draw();
      } },
    ]);
  }

  function workoutForm(w = null) {
    let kind = w?.kind || 'strength', intensity = w?.intensity || 'moderate';
    const kindSeg = h('div', { class: 'hl-chips' });
    const drawKind = () => kindSeg.replaceChildren(...KINDS.map(([v, t]) => h('button', { type: 'button', class: 'cat-chip' + (kind === v ? ' on' : ''), onclick: () => { kind = v; drawKind(); } }, t)));
    drawKind();
    const effSeg = h('div', { class: 'seg-choice' });
    const drawEff = () => effSeg.replaceChildren(...[['easy', 'Easy'], ['moderate', 'Moderate'], ['hard', 'Hard']].map(([v, t]) =>
      h('button', { type: 'button', class: intensity === v ? 'on' : '', onclick: () => { intensity = v; drawEff(); } }, t)));
    drawEff();
    const title = h('input', { class: 'input', maxlength: 60, placeholder: 'Name (optional), for example Leg day', value: w?.title || '' });
    const day = h('input', { class: 'input', type: 'date', max: iso(new Date()), value: w?.day || iso(new Date()), required: true });
    const dur = h('input', { class: 'input', type: 'number', min: 1, max: 600, placeholder: 'Minutes', value: w?.duration_min || '', required: true });
    const note = h('textarea', { class: 'input', rows: 2, maxlength: 500, placeholder: 'Notes (optional)' }, w?.note || '');

    // exercises with sets
    const used = [...new Set(list.flatMap((x) => (x.exercises || []).map((e) => e.name.trim())))];
    const dl = h('datalist', { id: 'hl-ex-names' }, [...new Set([...used, ...COMMON])].map((n) => h('option', { value: n })));
    const exWrap = h('div', { class: 'col gap' });
    const exBlock = (ex = { name: '', sets: [{ reps: '', kg: '' }] }) => {
      const name = h('input', { class: 'input', list: 'hl-ex-names', maxlength: 50, placeholder: 'Exercise', value: ex.name });
      const sets = h('div', { class: 'col' });
      const setRow = (st = { reps: '', kg: '' }) => {
        const reps = h('input', { class: 'input hl-set', type: 'number', min: 1, max: 500, placeholder: 'Reps', value: st.reps ?? '' });
        const kg = h('input', { class: 'input hl-set', type: 'number', min: 0, max: 1000, step: 0.5, placeholder: 'kg', value: st.kg || '' });
        const row = h('div', { class: 'hl-setrow' }, h('span', { class: 'muted small hl-setn' }), reps, h('span', { class: 'muted' }, 'x'), kg,
          h('button', { type: 'button', class: 'icon-btn', 'aria-label': 'Remove set', onclick: () => { row.remove(); number(); } }, icon('x', 16)));
        row.read = () => ({ reps: Math.round(+reps.value), kg: kg.value === '' ? 0 : Math.round(+kg.value * 2) / 2 });
        sets.append(row); number();
      };
      const number = () => [...sets.children].forEach((r, i) => { r.querySelector('.hl-setn').textContent = `Set ${i + 1}`; });
      (ex.sets.length ? ex.sets : [{}]).forEach(setRow);
      const block = h('div', { class: 'hl-ex' },
        h('div', { class: 'row gap' }, name, h('button', { type: 'button', class: 'icon-btn', 'aria-label': 'Remove exercise', onclick: () => block.remove() }, icon('trash', 18))),
        sets,
        h('button', { type: 'button', class: 'btn ghost small', onclick: () => { const last = sets.lastElementChild?.read(); setRow(last && last.reps ? last : undefined); } }, 'Add set'));
      block.read = () => ({ name: name.value.trim(), sets: [...sets.children].map((r) => r.read()).filter((st) => st.reps >= 1 && st.reps <= 500 && st.kg >= 0 && st.kg <= 1000) });
      exWrap.append(block);
    };
    (w?.exercises || []).forEach(exBlock);
    const addEx = h('button', { type: 'button', class: 'btn ghost block', onclick: () => exBlock() }, icon('add', 18), 'Add exercise');

    const save = h('button', { class: 'btn primary block', type: 'submit' }, w?.id ? 'Save changes' : 'Save workout');
    const form = h('form', { class: 'col gap hl-form' },
      h('span', { class: 'muted small' }, 'Type'), kindSeg, title,
      h('div', { class: 'row gap' }, h('label', { class: 'col grow' }, h('span', { class: 'muted small' }, 'Date'), day),
        h('label', { class: 'col grow' }, h('span', { class: 'muted small' }, 'Duration (min)'), dur)),
      h('span', { class: 'muted small' }, 'Effort'), effSeg,
      h('span', { class: 'muted small' }, 'Exercises (optional)'), exWrap, addEx, dl, note, save);
    const m = modal(w?.id ? 'Edit workout' : 'Log a workout', form, { wide: true });
    form.onsubmit = async (e) => {
      e.preventDefault();
      const minutes = Math.round(+dur.value);
      if (!(minutes >= 1 && minutes <= 600)) return toast('Enter the duration in minutes (1 to 600)', 'error');
      if (!day.value || day.value > iso(new Date())) return toast('Choose a date up to today', 'error');
      const exercises = [...exWrap.children].map((b) => b.read()).filter((x) => x.name && x.sets.length);
      const row = { kind, intensity, title: title.value.trim() || null, day: day.value, duration_min: minutes, exercises, note: note.value.trim() || null };
      busy(save, true);
      const q = w?.id ? sb.from('workouts').update(row).eq('id', w.id) : sb.from('workouts').insert(row);
      const { error } = await q;
      busy(save, false);
      if (error) return fail(error);
      m.close(); toast(w?.id ? 'Workout updated' : 'Workout saved'); load();
    };
  }

  body.replaceChildren(
    h('button', { class: 'btn primary block', onclick: () => workoutForm() }, icon('add', 18), 'Log a workout'),
    weekCard, prCard, h('h3', { class: 'section-title' }, 'History'), hist);
  await load();
}
