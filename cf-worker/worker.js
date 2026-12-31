// Воск ASMR: рассылка уведомлений. Cloudflare Worker, бесплатный тариф, карта не нужна.
// Секрет (Settings → Variables and Secrets): SA_JSON = всё содержимое ключа сервисного аккаунта Firebase.
// Расписание (Triggers → Cron): «* * * * *» (каждую минуту: проверить чат) и «0 7 * * *» (раз в день, 10:00 по Москве: напоминание про новый день).
// Что делает:
//  1) раз в минуту смотрит новые строки в чате (коллекция chat) и шлёт пуши:
//     обычное сообщение игрока: всем, кто включил «Сообщения», кроме автора;
//     событие обгона (в записи есть поле to): только тем, кого обогнали, если у них включено «Меня обогнали»;
//     v333: вызов (id начинается с ch_, поле to = «*» или uid через пробел; когда их много, в поле лежат только начала uid, не короче 6 знаков — сверяем по началу): «⚔️ Вызов от …» всем названным; попытка (cha_, to = >uid) — тому, кто бросил вызов;
//     отметка ёлки (id записи начинается с ny26_ и т.п.): всем, у кого включено «Отметки ёлки», кроме того, кто её написал.
//  2) раз в день напоминает про подарок дня тем, у кого включено «Напоминание», если они сегодня ещё не забрали подарок.
//  3) v325: каждый телефон сам по себе. Если один не принимает, остальные получают всё сразу, а ему воркер пробует ещё час (раз в минуту) и бросает.
// Всё остальное (адреса телефонов, переключатели) лежит в базе, в коллекции push; воркер ходит туда служебным ключом.

const PROJECT = 'wax-asmr';
const DB = 'https://firestore.googleapis.com/v1/projects/' + PROJECT + '/databases/(default)/documents';
const SCOPE = 'https://www.googleapis.com/auth/datastore https://www.googleapis.com/auth/firebase.messaging';
const HOUR = 3600000;
const LOOKBACK = 15 * 60000; // v334: how far back from the newest line the poll looks (a phone clock may lag; the rules allow 2 min)
const MAX_CALLS = 44; // на бесплатном тарифе один запуск может сделать 50 запросов: что не влезло, уйдёт через минуту
let TOK = { v: '', exp: 0 }, CALLS = 0;

const b64u = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const b64uS = (s) => b64u(new TextEncoder().encode(s));
const S = (f) => (f && f.stringValue) || '';
const I = (f) => (f && f.integerValue ? +f.integerValue : 0);
const clip = (s, n) => { s = String(s || ''); return s.length > n ? s.slice(0, n - 1) + '…' : s; };

async function accessToken(env) {
  if (TOK.v && TOK.exp - Date.now() > 120000) return TOK.v;
  const sa = JSON.parse(env.SA_JSON), now = Math.floor(Date.now() / 1000);
  const head = b64uS(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const body = b64uS(JSON.stringify({ iss: sa.client_email, scope: SCOPE, aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600 }));
  const der = Uint8Array.from(atob(sa.private_key.replace(/-----[^-]+-----/g, '').replace(/\s+/g, '')), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey('pkcs8', der, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(head + '.' + body));
  const r = await fetch('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion=' + head + '.' + body + '.' + b64u(sig) });
  const j = await r.json();
  if (!j.access_token) throw new Error('нет токена: ' + JSON.stringify(j).slice(0, 200));
  TOK = { v: j.access_token, exp: Date.now() + (j.expires_in || 3600) * 1000 };
  return TOK.v;
}
async function api(env, url, opt) {
  const t = await accessToken(env);
  CALLS++;
  const r = await fetch(url, Object.assign({ signal: AbortSignal.timeout(10000) }, opt, { headers: Object.assign({ Authorization: 'Bearer ' + t, 'Content-Type': 'application/json' }, (opt && opt.headers) || {}) }));
  let j = null; try { j = await r.json(); } catch (e) { }
  return { status: r.status, json: j };
}

// ---- состояние: одна запись push_cfg/state. ts и seen: до какого места чат уже просмотрен, wait: что кому не дошло и до какого времени пробовать.
// (Записи push_cfg/evt_… делала рассылка до v325. Больше они не нужны, их можно удалить, можно и не трогать.)
async function getState(env) {
  const r = await api(env, DB + '/push_cfg/state');
  if (r.status === 404) return null;
  if (r.status !== 200) throw new Error('state ' + r.status);
  const f = r.json.fields || {}; let wait = []; try { wait = JSON.parse(S(f.wait) || '[]'); } catch (e) { }
  return { ts: I(f.ts), seen: S(f.seen) ? S(f.seen).split(',') : [], wait: Array.isArray(wait) ? wait : [] };
}
async function saveState(env, o) { // записываются только переданные поля
  const fields = {};
  if (o.ts != null) fields.ts = { integerValue: String(o.ts) };
  if (o.seen) fields.seen = { stringValue: o.seen.join(',') };
  if (o.wait) fields.wait = { stringValue: JSON.stringify(o.wait) };
  const r = await api(env, DB + '/push_cfg/state?' + Object.keys(fields).map((k) => 'updateMask.fieldPaths=' + k).join('&'), { method: 'PATCH', body: JSON.stringify({ fields }) });
  if (r.status !== 200) throw new Error('save state ' + r.status + ' ' + JSON.stringify(r.json).slice(0, 200));
}
async function newChat(env, since) {
  const q = { structuredQuery: { from: [{ collectionId: 'chat' }], where: { fieldFilter: { field: { fieldPath: 'ts' }, op: 'GREATER_THAN', value: { integerValue: String(since) } } }, orderBy: [{ field: { fieldPath: 'ts' }, direction: 'ASCENDING' }], limit: 300 } }; // с запасом: в этом окне должны поместиться и уже разосланные строки, иначе до новых очередь не дойдёт
  const r = await api(env, DB + ':runQuery', { method: 'POST', body: JSON.stringify(q) });
  if (r.status !== 200 || !Array.isArray(r.json)) throw new Error('chat ' + r.status + ' ' + JSON.stringify(r.json).slice(0, 200));
  return r.json.filter((x) => x.document).map((x) => { const f = x.document.fields || {}; return { id: x.document.name.split('/').pop(), uid: S(f.uid), nick: S(f.nick), text: S(f.text), k: S(f.k), to: S(f.to), ts: I(f.ts) }; });
}
async function subscribers(env) {
  const r = await api(env, DB + '/push?pageSize=300');
  if (r.status !== 200) throw new Error('push ' + r.status);
  return (r.json.documents || []).map((d) => { const f = d.fields || {}; return { uid: d.name.split('/').pop(), tok: S(f.tok), nick: S(f.nick), c: I(f.pc), o: I(f.po), e: I(f.pe), g: I(f.pg), v: f.pv ? I(f.pv) : (I(f.pc) || I(f.po) ? 1 : 0) }; }).filter((s) => s.tok); // v333: pv = вызовы; без поля (старая игра или старые правила) — как 💬 или 🚀
}

// ---- отправка одному телефону: 'ok', 'later' (сбой, есть смысл попробовать ещё) или 'no' (не примет никогда)
async function send(env, sub, msg) {
  let r;
  try { r = await api(env, 'https://fcm.googleapis.com/v1/projects/' + PROJECT + '/messages:send', { method: 'POST', body: JSON.stringify({ message: { token: sub.tok, data: msg, android: { priority: 'HIGH' }, webpush: { headers: { Urgency: 'high', TTL: '86400' } } } }) }); }
  catch (e) { console.log('отправка не удалась', sub.nick, 'нет ответа: ' + (e && e.message)); return 'later'; }
  if (r.status === 200) return 'ok';
  const txt = JSON.stringify(r.json || {});
  console.log('отправка не удалась', sub.nick, r.status, txt.slice(0, 160));
  if (r.status === 404 || /UNREGISTERED|SENDER_ID_MISMATCH|registration token/i.test(txt)) { try { await api(env, DB + '/push/' + sub.uid, { method: 'DELETE' }); } catch (e) { } return 'no'; } // телефон больше не принимает: убираем адрес
  return r.status === 401 || r.status === 429 || r.status >= 500 ? 'later' : 'no';
}
// Рассылает список {u: кому, m: что, x: до какого времени пробовать} и возвращает то, что не дошло.
// Телефон, который не ответил, в этот запуск больше не трогаем: остальные его не ждут, а порядок сообщений у него сохраняется.
async function deliver(env, subs, jobs) {
  const by = new Map(subs.map((s) => [s.uid, s])), skip = new Set(), left = []; let sent = 0;
  for (const j of jobs) {
    const s = by.get(j.u); if (!s || Date.now() > j.x) continue; // выключил уведомления или прошёл час
    if (skip.has(j.u) || CALLS >= MAX_CALLS) { skip.add(j.u); left.push(j); continue; }
    const r = await send(env, s, j.m);
    if (r === 'ok') sent++; else if (r === 'later') { skip.add(j.u); left.push(j); } else by.delete(j.u);
  }
  return { sent, left: left.slice(-100) };
}
// «тебя обогнали»: в строке чата могут быть сразу несколько таблиц и имён, каждому пишем только про него
function ovtBody(d, nick) {
  const text = String(d.text || ''), i = text.lastIndexOf('🚀'), line = (i < 0 ? text : text.slice(i)).replace(/ё/g, 'е').replace(/Ё/g, 'Е'), me = String(nick || '').replace(/ё/g, 'е').replace(/Ё/g, 'Е'), all = [], mine = [];
  if (/в сборе елки/.test(line)) return clip(d.nick + ' теперь впереди тебя в сборе ёлки', 140);
  for (const part of line.split(';')) {
    const what = /по сломанным/.test(part) ? 'по сломанным предметам' : /монетам/.test(part) ? 'по заработанным монетам' : /по заказам/.test(part) ? 'по выполненным заказам' : ''; if (!what) continue;
    const who = part.slice(part.lastIndexOf(':') + 1).replace(/ оста[её]тся позади| остаются позади/, '').split(' и ').map((x) => x.trim());
    all.push(what); if ((me && who.includes(me)) || who.some((x) => /^еще \d+$/.test(x))) mine.push(what); // «и ещё 2»: имени не видно, но оно может быть там
  }
  const parts = mine.length ? mine : all;
  return clip(parts.length ? d.nick + ' теперь впереди тебя ' + parts.join(', ') : text.replace(/^🚀\s*/, ''), 140);
}
function chBody(text) { // «golden middle»: two lines — name + goal, then terms in one line separated by · (the old v333 one-line-to-v334 six-line versions are in the history)
  const lines = String(text || '').split('\n').map((x) => x.trim()).filter(Boolean);
  const nm = lines.length > 1 ? /«(.*)»\s*$/.exec(lines[0] || '') : null, need = lines.find((x) => x.indexOf('Нужно ') === 0);
  if (!nm || !need) return clip(String(text || '').replace(/^.*?бросает вызов: /, '').replace(/\s*\n\s*/g, '\n'), 140); // old one-line text (before the v334 lines): as it was
  const all = lines.join('\n'), trm = /(\d+) (попытка|попытки|попыток)/.exec(all), tries = trm ? trm[1] + ' ' + trm[2] : '';
  let hrs = /Срок (\d+) ч/.exec(all); if (!hrs) hrs = /(\d+) ч/.exec(lines.find((x) => x.indexOf('попытка') >= 0) || ''); // «Срок 1 ч» line, or the combined «… попытка на каждого · 1 ч»
  const parts = [];
  if (hrs) parts.push('⏱ ' + hrs[1] + ' ч');
  if (tries) parts.push(tries);
  if (all.indexOf('🎁 набор') >= 0) parts.push('🎁 набор'); // kit and prize often share one line: «🎁 набор · 🏆 приз 54 🪙»
  const prz = /приз (\d+) 🪙/.exec(all);
  if (prz) parts.push('🏆 ' + prz[1] + ' 🪙');
  return clip('«' + nm[1] + '» — нужно ' + need.slice(6) + (parts.length ? '\n' + parts.join(' · ') : ''), 140); // «кому: …» / «всем» last line is dropped: the push only goes to the invited
}
function attBody(text) { // two lines: the result first, then where and which attempt (the nick is in the title)
  const t = String(text || '').replace(/^⚔️\s*/, ''), m = /^.*?: (\d{1,3}) % в вызове (.*?) «(.*)» \((.*)\)$/.exec(t);
  if (!m) return clip(t, 140);
  const ps = m[4].split(', '), attempt = ps.find((x) => x.indexOf('попытка ') === 0) || '', outcome = ps.find((x) => x !== attempt) || 'не перебили';
  return clip(m[1] + ' % — ' + outcome + '\n«' + m[3] + '»' + (attempt ? ' · ' + attempt : ''), 140); // no «от {author}»: an attempt push goes only to the author, so the nick would always be the reader's own
}
async function poll(env) {
  CALLS = 0;
  const st = await getState(env), now = Date.now();
  if (!st) { await saveState(env, { ts: now, seen: [], wait: [] }); console.log('первый запуск, старые сообщения не трогаем'); return; }
  const fresh = (await newChat(env, Math.max(st.ts - LOOKBACK, now - HOUR))).filter((d) => st.seen.indexOf(d.id) < 0); // v334: окно 15 мин назад от последней строки (телефон может поставить время с опозданием, правила пускают до 2 мин); дальше часа назад не смотрим: если рассылка долго стояла, старое не досылаем; без обрезки по 10 — лишнее уйдёт в очередь
  if (!fresh.length && !st.wait.length) return;
  const subs = await subscribers(env), jobs = st.wait.slice(); // сначала то, что ждёт с прошлого раза
  for (const d of fresh) {
    const add = (to, f) => to.forEach((s) => jobs.push({ u: s.uid, m: f(s), x: d.ts + HOUR }));
    if (!d.k) add(subs.filter((s) => s.c && s.uid !== d.uid), () => ({ title: '💬 ' + clip(d.nick, 30), body: clip(d.text, 140), tag: 'chat' }));
    else if (d.to && /^ch_/.test(d.id)) { const all = d.to === '*', ids = d.to.split(/[ ,]+/); add(subs.filter((s) => s.uid !== d.uid && s.v && (all || ids.some((p) => p.length >= 6 && s.uid.indexOf(p) === 0))), () => ({ title: '⚔️ Вызов от ' + clip(d.nick, 30), body: chBody(d.text), tag: 'ch-' + d.id })); } // v333: вызов — всем (to = «*») или названным (uid через пробел); получают те, у кого включены «Сообщения» или «Меня обогнали»
    else if (d.to && /^cha_/.test(d.id)) { const uid = d.to.replace(/^>/, ''); add(subs.filter((s) => s.uid === uid && s.uid !== d.uid && s.v), () => ({ title: '⚔️ ' + clip(d.nick, 30) + ' — попытка', body: attBody(d.text), tag: 'cha-' + d.id })); } // v333: результат попытки — тому, кто бросил вызов
    else if (d.to) { const ids = d.to.split(','); add(subs.filter((s) => s.o && ids.indexOf(s.uid) >= 0 && s.uid !== d.uid), (s) => ({ title: '🚀 Тебя обогнали', body: ovtBody(d, s.nick), tag: 'ovt-' + d.id })); }
    else if (/^ny\d+_/.test(d.id)) add(subs.filter((s) => s.e && s.uid !== d.uid), () => ({ title: '🎄 Ёлка', body: clip(d.text.replace(/^🎄✨?\s*/, ''), 140), tag: 'ny-' + d.id }));
  }
  // сначала запоминаем, потом шлём: если запуск оборвётся посередине, лучше пропустить, чем прислать дважды
  await saveState(env, { ts: Math.max(st.ts, ...fresh.map((d) => Math.min(d.ts, now))), seen: st.seen.concat(fresh.map((d) => d.id)).slice(-300), wait: [] }); // now: у кого-то часы могут спешить
  const r = await deliver(env, subs, jobs);
  if (r.left.length) await saveState(env, { wait: r.left });
  console.log('новых строк: ' + fresh.length + ', пушей отправлено: ' + r.sent + (r.left.length ? ', попробую ещё: ' + r.left.length : ''));
}
async function daily(env) {
  CALLS = 0;
  const subs = (await subscribers(env)).filter((s) => s.g), today = new Date(Date.now() + 3 * HOUR).toISOString().slice(0, 10); let sent = 0;
  for (const s of subs) {
    try {
      const p = await api(env, DB + '/players/' + s.uid), gd = p.status === 200 && p.json.fields ? S(p.json.fields.gd) : '';
      if (gd === today) continue; // v309: подарок за сегодня уже забран
      if (await send(env, s, { title: '🎁 Воск ASMR', body: 'Подарок дня ещё не забран: заходи и выбери, что пополнить', tag: 'daily' }) === 'ok') sent++;
    } catch (e) { console.log('напоминание не ушло', s.nick, e && e.message); } // один сбой не мешает остальным
  }
  console.log('напоминаний отправлено: ' + sent);
}

export default {
  async scheduled(event, env, ctx) { ctx.waitUntil((event.cron === '0 7 * * *' ? daily(env) : poll(env)).catch((e) => console.log('ошибка: ' + (e && e.message)))); },
  async fetch() { return new Response('Воск ASMR: рассылка уведомлений работает'); }
};
