#!/usr/bin/env node
/*
  Brainrot Lucky: Mini App API, Telegram bot, заявки и Brainrot Pay (Node 18+)

  Запуск:
    node server.js            (порт берётся из SERVER_PORT / PORT)

  Mini App: https://brainrotgamerework.onrender.com
*/
'use strict';
const http = require('http'), https = require('https'), fs = require('fs'), path = require('path'), crypto = require('crypto'), zlib = require('zlib');

// Load local .env when present (hosting environment variables take precedence).
try {
  const envFile = fs.readFileSync(path.join(__dirname, '.env'), 'utf8');
  for (const line of envFile.split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^['\"]|['\"]$/g, '');
  }
} catch (_) {}

const PORT = Number(process.env.SERVER_PORT || process.env.PORT || 3000);
const HOST = '0.0.0.0';
const BOT_TOKEN = process.env.BOT_TOKEN || '8921877967:AAG4NHPKMHjAIsoh8hl_axYEXFtmIXfS_YM';
const MINI_APP_DEFAULT = String(process.env.MINI_APP_URL || 'https://brainrotgamerework.onrender.com').replace(/\/$/, '');
function miniUrl() { return String((typeof DB !== 'undefined' && DB && DB.miniUrl) || MINI_APP_DEFAULT).replace(/\/$/, ''); }
const SUPPORT_USERNAME = String(process.env.SUPPORT_USERNAME || 'saintezz7').trim().replace(/^@/, '');
const SUPPORT_URL = 'https://t.me/' + SUPPORT_USERNAME;
const TG_CHANNEL_URL = String(process.env.TG_CHANNEL_URL || 'https://t.me/BrainGameTGK').trim();
const CHANNEL_ID = String(process.env.TG_CHANNEL_ID || '@BrainGameTGK').trim();   // канал для постов с промокодами (бот должен быть админом канала)
const OWNER = String(process.env.OWNER_USERNAME || 'saintezz7').trim().replace(/^@/, '').toLowerCase();
const INITIAL_OPS = (process.env.OPS || '').split(',').map(s => s.trim().replace(/^@/, '').toLowerCase()).filter(Boolean);

// Операторов по умолчанию нет. Ник в Roblox каждый оператор указывает сам при каждом принятии заявки.
const DEFAULT_OPS = {};
const NICK_RE = /^[A-Za-z0-9_]{3,20}$/;

const ALLOW_DEV = process.env.ALLOW_DEV === '1';
const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, 'data.json');
const ROOT = __dirname;
const TRADE_MS = 5 * 60 * 1000;          // 5 минут на трейд после принятия
const MAX_ACTIVE_PER_USER = 10;
let WD_MIN_DEP = Number(process.env.WD_MIN_DEP_BG || 50);   // сколько BG (монет) нужно пополнить за всё время, чтобы открыть вывод
const WD_MIN_LEAD = 10 * 60 * 1000;      // вывод можно запланировать не раньше чем через 10 минут
const WD_MAX_LEAD = 30 * 864e5;          // и не дальше чем на 30 дней вперёд
// Цены брейнротов (в BG = монетах игры) берём прямо из index.html, чтобы сервер и клиент не расходились.
const KINDS = {};   // название предмета -> brainrot | gear (берём из index.html вместе с ценами)
const PRICES = (() => {
  try {
    const L = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8').split('\n');
    const a0 = L.findIndex(l => l.startsWith('var SRC')), b0 = L.findIndex(l => l.startsWith('NEWSRC.forEach'));
    const vm = require('vm'), ctx = {}; vm.createContext(ctx);
    vm.runInContext(L.slice(a0, b0 + 1).join('\n') + '\n;this.RAW=RAW', ctx, { timeout: 2000 });
    const m = {}; ctx.RAW.forEach(r => { m[r[1]] = Number(r[0]) || 0; KINDS[r[1]] = String(r[2] || 'brainrot'); });
    console.log('Item prices loaded: ' + Object.keys(m).length);
    return m;
  } catch (e) { console.error('Item prices NOT loaded: ' + e.message); return {}; }
})();
const itemPrice = name => PRICES[String(name || '')] || 0;
// Оплата Telegram Stars (XTR): 1 звезда = STAR_RATE монет. Лимит одного счёта в Telegram: до 10 000 звёзд.
let STAR_RATE = Math.max(1, Math.floor(Number(process.env.STAR_RATE) || 5));
let STARS_MIN = Math.max(1, Math.floor(Number(process.env.STARS_MIN) || 1));
let STARS_MAX = Math.min(10000, Math.max(STARS_MIN, Math.floor(Number(process.env.STARS_MAX) || 10000)));
const STARS_INVOICE_TTL = 6 * 3600e3;   // счёт, созданный раньше, оплатить уже нельзя
const mskStr = ts => { const d = new Date(ts + 3 * 36e5), p = n => String(n).padStart(2, '0'); return p(d.getUTCDate()) + '.' + p(d.getUTCMonth() + 1) + ' ' + p(d.getUTCHours()) + ':' + p(d.getUTCMinutes()) + ' МСК'; };
// Бонус на первое пополнение: +20% монетами сверху (от 30 монет, максимум 300), один раз на аккаунт, бонус отыгрывается x2.
const FDB_MIN = 30, FDB_PCT = 20, FDB_CAP = 300, FDB_WAGER = 2;
let telegramStatus = BOT_TOKEN ? 'starting' : 'missing_token';
let telegramUsername = '';

/* ---------- хранилище ---------- */
function giveFirstDepBonus(user, coins, depId) {
  return 0;   // бонус на первое пополнение отключён (чтобы вернуть: убрать эту строку)
  if (!user || user.fdb || !(coins >= FDB_MIN)) return 0;
  const bonus = Math.min(FDB_CAP, Math.floor(coins * FDB_PCT / 100));
  if (bonus <= 0) return 0;
  user.fdb = Date.now(); user.credits = Array.isArray(user.credits) ? user.credits : [];
  const id = ++DB.cseq;
  user.credits.push({ id, coins: bonus, code: 'Бонус первого пополнения +' + FDB_PCT + '%', kind: 'fdb', wager: bonus * FDB_WAGER, dep: depId || undefined, key: DB.dbid + '_' + id });
  return bonus;
}
let DB = { users: {}, reqs: [], seq: 0, ops: [] };

function operators(){ return Array.from(new Set([OWNER, ...(DB.ops || [])])); }
function opRoblox(r){ return (r && r.opNick) || ''; }
function isOwner(me){ return !!me && (me.username || '').toLowerCase() === OWNER; }
/* Права оператора: владелец включает и выключает каждое отдельно (AP → Операторы). Владелец может всё всегда. */
const OP_PERM_KEYS = ['promo', 'locks', 'stats', 'giveaway', 'creators'];
const OP_MAX_REWARD = Math.max(1, Math.floor(Number(process.env.OP_MAX_REWARD) || 100000));   // максимум монет за активацию в промо оператора
/* Дополнительных прав у операторов нет: заявки на вывод и пополнение, баны и отчёт владельцу. Остальное (промо, замок, статистика, розыгрыши, креаторы) только у владельца. */
const can = (me, k) => !!me && isOwner(me);
const publicPerms = me => { const o = {}; OP_PERM_KEYS.forEach(k => { o[k] = can(me, k); }); return o; };
try { DB = Object.assign(DB, JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'))); }
catch (e) {
  // data.json пропал или повреждён: пробуем резервную копию
  try { DB = Object.assign(DB, JSON.parse(fs.readFileSync(DATA_FILE + '.bak', 'utf8'))); console.warn('data.json недоступен, загружена резервная копия'); } catch (e2) {}
}
// Обращения игроков: предложка и заявки на партнёрство
DB.feat = DB.feat && typeof DB.feat === 'object' ? DB.feat : { code: '', until: 0 };
DB.feedback = Array.isArray(DB.feedback) ? DB.feedback : [];
DB.fseq = Math.max(Number(DB.fseq) || 0, ...DB.feedback.map(x => Number(x.id) || 0));
// Операторы: сохранённые в базе (добавляет владелец в админ-панели) + заданные в переменной окружения OPS.
DB.ops = Array.from(new Set([...(Array.isArray(DB.ops) ? DB.ops : []).map(x => String(x || '').trim().replace(/^@/, '').toLowerCase()).filter(Boolean), ...Object.keys(DEFAULT_OPS), ...INITIAL_OPS]));
DB.ops = DB.ops.filter(x => x !== OWNER);
// Реферальные ссылки, которые владелец выдаёт игрокам: code(в нижнем регистре) -> { code, userId, username, name, createdAt, createdBy }
DB.refs = DB.refs && typeof DB.refs === 'object' && !Array.isArray(DB.refs) ? DB.refs : {};
const normUser = s => String(s || '').trim().replace(/^@/, '').toLowerCase();
const findUser = raw => Object.values(DB.users).find(x => String(x.id) === raw || String(x.username || '').toLowerCase() === raw);
const REF_CODE_RE = /^[A-Za-z0-9_]{3,24}$/;
const refUrl = code => 'https://t.me/' + BOT_USERNAME + '?start=ref_' + code;
// Привязка нового игрока к пригласившему: ref_<id игрока> (ссылка по умолчанию) или ref_<код> (ссылка, выданная владельцем).
function applyRef(user, raw) {
  const code = String(raw || '').trim();
  if (!user || user.refBy || !/^[A-Za-z0-9_]{1,32}$/.test(code)) return null;
  let refId = '', refCode = '';
  if (/^\d+$/.test(code)) { const u = DB.users[code]; if (u) { refId = u.id; refCode = String(u.id); } }
  else { const r = DB.refs[code.toLowerCase()]; if (r && DB.users[r.userId]) { refId = r.userId; refCode = r.code; } }
  if (!refId || String(refId) === String(user.id)) return null;
  user.refBy = String(refId); user.refCode = refCode; user.refAt = Date.now(); save();
  return DB.users[refId];
}
DB.drops = Array.isArray(DB.drops) ? DB.drops : [];
DB.theme = Object.assign({ ny: false, snow: false, garland: false, event: false }, DB.theme || {});   // оформление для всех игроков (меняет владелец)
// Уведомления админу в Telegram: владелец включает и выключает каждый тип в админ-панели (вкладка «Уведомления»).
const ALERT_KEYS = ['withdraw', 'deposit', 'cancel', 'status', 'newplayer', 'promo', 'feedback'];
DB.alerts = Object.assign({ withdraw: true, deposit: true, cancel: true, status: true, newplayer: true, promo: true, feedback: true }, DB.alerts || {});
function alertOn(k) { return !DB.alerts || DB.alerts[k] !== false; }
function publicFeat() {
  const f = DB.feat || {}, pp = f.code ? DB.promos[f.code] : null;
  if (!pp || pp.kind !== 'dep' || pp.disabled || !(f.until > Date.now())) return null;
  return { code: pp.code, pct: Number(pp.pct) || 0, until: f.until };
}
function publicTheme() { const t = DB.theme || {}; return { ny: t.ny !== false, snow: t.snow !== false, garland: t.garland !== false, event: t.event !== false }; }
// Server-authoritative promotional codes and per-user redemption records.
DB.promos = DB.promos && typeof DB.promos === 'object' ? DB.promos : {};
for (const [code, reward] of Object.entries({ LUCKY: 150, PANDA78: 78 })) {
  if (!DB.promos[code]) DB.promos[code] = { code, reward, limit: 1000000, uses: 0, redeemed: {}, createdAt: 0, createdBy: 'system' };
  DB.promos[code].redeemed = DB.promos[code].redeemed && typeof DB.promos[code].redeemed === 'object' ? DB.promos[code].redeemed : {};
  DB.promos[code].uses = Number(DB.promos[code].uses || Object.keys(DB.promos[code].redeemed).length);
}
DB.cseq = Number(DB.cseq) || 0;
DB.opPerms = DB.opPerms && typeof DB.opPerms === 'object' ? DB.opPerms : {};
OP_PERM_KEYS.forEach(k => { if (typeof DB.opPerms[k] !== 'boolean') DB.opPerms[k] = true; });
// Журнал платежей Stars: { id, userId, kind:'stars', stars, coins, status: invoice|paid|refunded, payload, chargeId, createdAt, paidAt }
DB.pays = Array.isArray(DB.pays) ? DB.pays.filter(x => x && typeof x === 'object') : [];
DB.pseq = Math.max(Number(DB.pseq) || 0, ...DB.pays.map(x => Number(x.id) || 0));   // счётчик начислений за промокоды из бота (ждут, пока игрок откроет игру)
// Максимальная награда промокода, который публикуется в канале. Промокоды «в личку» (без публикации) ограничены только общим пределом.
const CHANNEL_MAX_REWARD = 200;
// Эпоха базы: меняется при полной очистке; клиенты видят новое значение и очищают свои локальные данные.
DB.epoch = Number(DB.epoch) || 0;
DB.dbid = DB.dbid || (Date.now().toString(36) + Math.random().toString(36).slice(2, 8));   // уникальный id базы: защита от старых отметок «зачислено» на телефонах после пересоздания базы
// Баны игроков (хранятся на сервере): { name, keys: [username в нижнем регистре, Telegram ID], at, by }.
DB.bans = Array.isArray(DB.bans) ? DB.bans.filter(x => x && Array.isArray(x.keys)) : [];
function isBannedUser(u) {
  if (!u || u.owner || u.op) return false;
  const keys = [String(u.id || ''), String(u.username || '').toLowerCase()].filter(Boolean);
  return DB.bans.some(b => b.keys.some(k => keys.includes(k)));
}
// Временная блокировка выводов и депозитов (управляется владельцем из админ-панели).
DB.locks = DB.locks && typeof DB.locks === 'object' ? DB.locks : {};
for (const k of ['deposits', 'withdrawals', 'maintenance']) {
  const l = DB.locks[k] && typeof DB.locks[k] === 'object' ? DB.locks[k] : {};
  DB.locks[k] = { on: !!l.on, until: Number(l.until) || 0, reason: String(l.reason || '').slice(0, 120), by: String(l.by || ''), at: Number(l.at) || 0 };
}
const LOCK_KINDS = { deposit: 'deposits', withdraw: 'withdrawals' };
function rawLock(kind) {
  const l = DB.locks[kind]; if (!l || !l.on) return null;
  if (l.until && l.until <= Date.now()) { l.on = false; l.until = 0; l.reason = ''; save(); lockNotify(kind, false, l); if (kind === 'maintenance') setTimeout(() => syncBotMaint(), 0); return null; }   // срок вышел: открываем автоматически и пишем в канал
  return l;
}
// Технические работы закрывают и депозиты, и выводы.
function lockActive(kind) { return rawLock(kind) || (kind !== 'maintenance' ? rawLock('maintenance') : null); }
function publicLocks() {
  const out = {};
  for (const k of ['deposits', 'withdrawals', 'maintenance']) { const l = rawLock(k); out[k] = { on: !!l, until: l ? l.until : 0, reason: l ? l.reason : '' }; }
  return out;
}
/* ---------- посты в канал при открытии / закрытии выводов и депозитов ---------- */
const LOCK_TITLE = { deposits: 'ДЕПОЗИТЫ', withdrawals: 'ВЫВОДЫ' };
const LOCK_OPEN_TXT = { deposits: 'Можно снова пополнять баланс брейнротами.', withdrawals: 'Можно снова выводить брейнротов.', both: 'Можно снова пополнять баланс и выводить брейнротов.' };
let lockQueue = {}, lockTimer = null;
function lockLeftTxt(ms) {
  const m = Math.max(1, Math.ceil(ms / 60000)); if (m < 60) return m + ' мин';
  const hh = Math.floor(m / 60), r = m % 60; if (hh < 48) return hh + ' ч' + (r ? ' ' + r + ' мин' : '');
  return Math.ceil(hh / 24) + ' дн';
}
function lockWhenTxt(until) {
  if (!until) return '⏳ Откроем, как только всё будет готово. Следите за новостями в канале';
  let at = '';
  try {
    const d = new Date(until), long = until - Date.now() > 18 * 3600e3;
    at = ' (' + (long ? d.toLocaleDateString('ru-RU', { day: 'numeric', month: 'long', timeZone: 'Europe/Moscow' }) + ', ' : '')
       + d.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Moscow' }) + ' МСК)';
  } catch (_) {}
  return '⏳ Откроем примерно через <b>' + lockLeftTxt(until - Date.now()) + '</b>' + at;
}
/* Технические работы: бот полностью «пропадает» для игроков. Меню команд и кнопка «Играть» убираются, на любое сообщение приходит одна короткая заметка без кнопок.
   Владелец и операторы работают как обычно. Когда работы закончились, меню и кнопка возвращаются. */
const BOT_COMMANDS = [{ command: 'start', description: '🎮 Играть и меню' }, { command: 'status', description: '📋 Мои заявки' }, { command: 'promo', description: '🎟 Активировать промокод' }, { command: 'help', description: '❓ Помощь' }];
let botMaintShown = null;
function syncBotMaint(force) {
  if (!force && telegramStatus !== 'connected') return;
  const on = !!rawLock('maintenance');
  if (!force && on === botMaintShown) return;
  botMaintShown = on;
  if (on) {
    telegramCall('deleteMyCommands', {}, 15000).catch(() => {});
    telegramCall('setChatMenuButton', { menu_button: { type: 'default' } }, 15000).catch(() => {});
  } else {
    telegramCall('setMyCommands', { commands: BOT_COMMANDS }, 15000).catch(() => {});
    telegramCall('setChatMenuButton', { menu_button: { type: 'web_app', text: '🎮 Играть', web_app: { url: miniUrl() } } }, 15000).catch(() => {});
  }
}
function isMaintFor(user) { return !!rawLock('maintenance') && !(user && (user.owner || user.op)); }
function maintBotText() {
  const l = rawLock('maintenance');
  return '🛠 <b>Технические работы</b>\n' + '━━━━━━━━━━━━━━━━━━' + '\nБот и игра временно закрыты, мы улучшаем проект.'
    + (l && l.reason && l.reason !== 'Технические работы' ? '\n\n<blockquote>' + h(l.reason) + '</blockquote>' : '')
    + (l ? '\n\n' + lockWhenTxt(l.until).replace('Откроем', 'Вернёмся') : '')
    + '\n\n<i>Баланс и брейнроты в безопасности.</i>';
}
/* Изменения за ~1.5 сек склеиваются в один пост (например, «все сразу» или одновременное истечение срока). */
function lockNotify(kind, on, l) {
  lockQueue[kind] = { on: !!on, until: (l && l.until) || 0, reason: (l && l.reason) || '' };
  if (kind === 'maintenance') setTimeout(() => syncBotMaint(), 0);
  clearTimeout(lockTimer); lockTimer = setTimeout(flushLockNotes, 1500);
}
/* Картинка к постам в канале: берётся из папки covers/<имя>.jpg. Если файла нет или отправка не удалась, уходит обычный текстовый пост. */
const COVER_DIR = path.join(__dirname, 'covers');
const coverIds = {};   // имя -> file_id в Telegram (после первой загрузки картинка не заливается заново)
function coversOn() { return !(DB.cfg && DB.cfg.coverOff); }
function noBtnStyle(m) { try { return m && m.inline_keyboard ? { inline_keyboard: m.inline_keyboard.map(r => r.map(b => { const c = Object.assign({}, b); delete c.style; return c; })) } : m; } catch (_) { return m; } }
async function sendCover(name, payload, chatId) {
  chatId = chatId || CHANNEL_ID;
  const file = path.join(COVER_DIR, String(name).replace(/[^a-z_]/g, '') + '.jpg');
  const text = String(payload.text || ''), withCap = text.length <= 1000;
  const base = { chat_id: chatId, parse_mode: 'HTML' };
  if (withCap) base.caption = text;
  if (payload.reply_markup && withCap) base.reply_markup = payload.reply_markup;
  let res;
  if (coverIds[name]) {
    try { res = await telegramCall('sendPhoto', Object.assign({}, base, { photo: coverIds[name] }), 20000); }
    catch (e) { if (/wrong file|file_id|file identifier/i.test(e.message)) delete coverIds[name]; else throw e; }
  }
  if (!res) {
    const buf = fs.readFileSync(file);
    const up = (m) => { const f = { chat_id: base.chat_id, parse_mode: 'HTML' }; if (withCap) f.caption = text; if (m) f.reply_markup = JSON.stringify(m); return telegramUpload('sendPhoto', f, 'photo', name + '.jpg', buf, 'image/jpeg', 40000); };
    const mk = withCap ? payload.reply_markup : null;
    try { res = await up(mk); }
    catch (e) { if (mk && /style|button|reply markup|unsupported/i.test(e.message)) res = await up(noBtnStyle(mk)); else throw e; }
    try { const ph = res && res.photo; if (ph && ph.length) coverIds[name] = ph[ph.length - 1].file_id; } catch (_) {}
  }
  if (!withCap) await telegramCall('sendMessage', Object.assign({ chat_id: chatId, parse_mode: 'HTML', disable_web_page_preview: true }, payload), 15000);
  return res;
}
/* Личное сообщение игроку с картинкой (очередь и высокая загрузка). Не вышло с картинкой, уходит обычным текстом. */
async function tgPhoto(chatId, text, cover) {
  if (BOT_TOKEN && chatId && fs.existsSync(path.join(COVER_DIR, cover + '.jpg'))) {
    try { await sendCover(cover, { text }, chatId); return true; }
    catch (e) { console.error('Photo to ' + chatId + ' failed (' + cover + '): ' + e.message); }
  }
  return tgSend(chatId, text);
}
/* Один пост в канал: с картинкой (если включено в админке и файл есть), иначе обычным сообщением. Бросает ошибку, если не ушло совсем. */
async function channelPost(payload, cover) {
  if (cover && coversOn() && fs.existsSync(path.join(COVER_DIR, cover + '.jpg'))) {
    try { return await sendCover(cover, payload); }
    catch (e) {
      if (/chat not found|not enough rights|have no rights|forbidden|kicked|not a member|CHAT_WRITE_FORBIDDEN/i.test(e.message)) throw e;
      console.error('Cover post failed (' + cover + '), sending text only: ' + e.message);
    }
  }
  return telegramCall('sendMessage', Object.assign({ chat_id: CHANNEL_ID, parse_mode: 'HTML', disable_web_page_preview: true }, payload), 15000);
}
/* Пост в канал с повторами. Если не вышло, владелец получает личное сообщение с причиной (раньше ошибка была только в логе). */
async function channelSend(payload, label, warnOwner, cover) {
  let err = '';
  for (let i = 0; i < 3; i++) {
    try { await channelPost(payload, cover); return { ok: true }; }
    catch (e) { err = e.message; if (/chat not found|not enough rights|have no rights|forbidden|kicked|not a member|CHAT_WRITE_FORBIDDEN/i.test(err)) break; await sleep(1500 * (i + 1)); }
  }
  console.error(label + ' failed (' + CHANNEL_ID + '): ' + err);
  if (warnOwner) queueAdmin('owner', '⚠️ <b>Пост в канал не отправился</b> (' + h(label) + ')\nПричина: <i>' + h(err) + '</i>\n\nПроверь, что бот добавлен в канал ' + h(CHANNEL_ID) + ' администратором с правом публикации.');
  return { ok: false, error: err };
}
async function flushLockNotes() {
  const q = lockQueue; lockQueue = {}; lockTimer = null;
  const posts = [];
  const mk = (on, ks) => {
    const names = ks.map(k => LOCK_TITLE[k]).join(' И '), d = q[ks[0]];
    const key = ks.length > 1 ? 'both' : ks[0];
    if (on) return { text: '🟢 <b>' + names + ' ОТКРЫТЫ</b>\n' + LINE + '\n\n' + LOCK_OPEN_TXT[key] + ' 🚀', play: true, cover: 'open_' + (key === 'both' ? 'both' : key) };
    return { cover: 'closed_' + (key === 'both' ? 'both' : key), text: '🔴 <b>' + names + ' ЗАКРЫТЫ</b>\n' + LINE + '\n'
      + (d.reason ? '\n📝 Причина: <i>' + h(d.reason) + '</i>' : '')
      + '\n' + lockWhenTxt(d.until)
      + '\n\n<blockquote>Уже созданные заявки обрабатываются как обычно.</blockquote>' };
  };
  for (const on of [true, false]) {
    const ks = ['deposits', 'withdrawals'].filter(k => q[k] && q[k].on === !on);
    if (ks.length) posts.push(mk(on, ks));
  }
  if (q.maintenance) {
    const d = q.maintenance;
    posts.push(d.on
      ? { cover: 'maint_on', text: '🛠 <b>ТЕХНИЧЕСКИЕ РАБОТЫ</b>\n\nИгра временно закрыта, выводы и депозиты тоже.'
          + (d.reason && d.reason !== 'Технические работы' ? '\nПричина: <i>' + h(d.reason) + '</i>' : '')
          + '\n' + lockWhenTxt(d.until).replace('Откроем', 'Вернёмся') }
      : { cover: 'maint_off', text: '📢 <b>ТЕХНИЧЕСКИЕ РАБОТЫ ЗАВЕРШЕНЫ</b>\n\nИгра снова открыта, всем приятной игры!', play: true });
  }
  for (const po of posts) {
    const r = await channelSend({ text: po.text, ...(po.play ? { reply_markup: { inline_keyboard: [[{ text: '🎮 Играть', style: 'success', url: 'https://t.me/' + BOT_USERNAME }]] } } : {}) }, 'пост о выводах/депозитах', true, po.cover);
    if (r.ok) console.log('Lock post published to ' + CHANNEL_ID);
  }
}
// Срок вышел, а в игре никого нет: проверяем сами, чтобы пост «ОТКРЫТЫ» не ждал первого игрока.
setInterval(() => { for (const k of ['deposits', 'withdrawals', 'maintenance']) rawLock(k); }, 15000);
let saving = false, dirty = false, lastBak = 0;
function save() {
  dirty = true; if (saving) return; saving = true;
  setTimeout(() => {
    dirty = false;
    const tmp = DATA_FILE + '.tmp';
    fs.writeFile(tmp, JSON.stringify(DB), err => {
      if (!err) fs.rename(tmp, DATA_FILE, () => {
        saving = false;
        if (Date.now() - lastBak > 10 * 60e3) { lastBak = Date.now(); fs.copyFile(DATA_FILE, DATA_FILE + '.bak', () => {}); }
        if (dirty) save();
      }); else saving = false;
    });
  }, 150);
}

/* ---------- Telegram ---------- */
let lastTgError = '';
const OWNER_CHAT_ID = /^\d+$/.test(String(process.env.OWNER_CHAT_ID || '').trim()) ? Number(process.env.OWNER_CHAT_ID) : 0;   // необязательно: числовой Telegram id владельца, чтобы уведомления шли даже после потери data.json
const EXTRA_OP_CHATS = (process.env.TG_OPS_CHAT_IDS || '').split(',').map(x => x.trim()).filter(x => /^-?\d+$/.test(x)).map(Number);   // необязательно: доп. чаты для уведомлений о заявках
const sleep = ms => new Promise(r => setTimeout(r, ms));
function tgSendOnce(chatId, text) {
  const body = JSON.stringify({ chat_id: chatId, text, parse_mode: 'HTML', disable_web_page_preview: true });
  return new Promise(resolve => {
    const rq = https.request({ hostname: 'api.telegram.org', path: '/bot' + BOT_TOKEN + '/sendMessage', method: 'POST', timeout: 15000,
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } }, r => {
      let data = ''; r.setEncoding('utf8'); r.on('data', c => data += c); r.on('end', () => {
        let j = null; try { j = JSON.parse(data); } catch (_) {}
        if (j && j.ok) { lastTgError = ''; return resolve({ ok: true }); }
        const desc = String((j && j.description) || data.slice(0, 200) || ('HTTP ' + r.statusCode));
        lastTgError = desc; console.error('Telegram sendMessage failed (chat ' + chatId + '): ' + desc);
        const wait = j && j.parameters && j.parameters.retry_after ? Number(j.parameters.retry_after) * 1000 : 0;
        resolve({ ok: false, retry: r.statusCode === 429 || r.statusCode >= 500, wait });   // 4xx (бот заблокирован, чат не найден) повторять бессмысленно
      });
    });
    rq.on('timeout', () => rq.destroy(new Error('Telegram sendMessage timed out')));
    rq.on('error', e => { lastTgError = 'сеть: ' + e.message; console.error('Telegram sendMessage network error: ' + e.message); resolve({ ok: false, retry: true, wait: 0 }); });
    rq.end(body);
  });
}
/* Отправка с повторами: сетевые сбои, 429 и 5xx пробуем ещё до 3 раз. */
async function tgSend(chatId, text) {
  if (!BOT_TOKEN) { console.error('Telegram sendMessage skipped: BOT_TOKEN is missing'); return false; }
  if (!chatId) { console.error('Telegram sendMessage skipped: chat_id is missing'); return false; }
  for (let i = 0; i < 3; i++) {
    const r = await tgSendOnce(chatId, text);
    if (r.ok) return true;
    if (!r.retry) return false;
    await sleep(Math.min(r.wait || 1500 * (i + 1), 8000));
  }
  return false;
}

/* ---------- очередь уведомлений админам: не теряем сообщения, если Telegram или сеть отвалились ---------- */
DB.outbox = Array.isArray(DB.outbox) ? DB.outbox : [];
DB.oseq = Number(DB.oseq) || 0;
const OUTBOX_TTL = 2 * 3600e3, OUTBOX_MAX = 200;   // старше 2 часов не досылаем, чтобы не засыпать устаревшими заявками
let outboxBusy = false;
function queueAdmin(role, text) {   // role: 'ops' (владелец + операторы) или 'owner' (только владелец)
  DB.outbox.push({ id: ++DB.oseq, role, text, t: Date.now(), tries: 0, next: 0, done: [] });
  if (DB.outbox.length > OUTBOX_MAX) DB.outbox = DB.outbox.slice(-OUTBOX_MAX);
  save(); flushOutbox();
}
async function flushOutbox() {
  if (outboxBusy || !BOT_TOKEN || !DB.outbox.length) return;
  outboxBusy = true;
  try {
    const now = Date.now();
    DB.outbox = DB.outbox.filter(e => now - e.t < OUTBOX_TTL && e.tries < 30);
    for (const e of DB.outbox.slice()) {
      if (e.next > now) continue;
      const targets = e.role === 'owner' ? ownerChatIds() : opChatIds();
      const left = targets.filter(c => !e.done.includes(c));
      if (targets.length && !left.length) { e.fin = true; continue; }
      if (!targets.length) { e.tries++; e.next = now + Math.min(30e3 * Math.pow(2, e.tries), 600e3); continue; }   // некому слать: ждём, пока владелец/оператор откроет игру
      const res = await Promise.all(left.map(c => tgSend(c, e.text)));
      res.forEach((ok, i) => { if (ok) e.done.push(left[i]); });
      console.log('Notification #' + e.id + ' (' + e.role + '): ' + e.done.length + '/' + targets.length + ' delivered');
      if (res.every(Boolean)) e.fin = true;
      else { e.tries++; e.next = Date.now() + Math.min(30e3 * Math.pow(2, e.tries), 600e3); }
    }
    DB.outbox = DB.outbox.filter(e => !e.fin);
    save();
  } catch (err) { console.error('Outbox flush error: ' + err.message); }
  outboxBusy = false;
}
/* ---------- розыгрыши брейнротов ---------- */
DB.gws = Array.isArray(DB.gws) ? DB.gws : [];
DB.gseq = Number(DB.gseq) || 0;
const GW_MAX_ACTIVE = 3;
const mskDate = t => new Date(t).toLocaleString('ru-RU', { day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Moscow' }) + ' МСК';
function gwPub(g, meId) {
  return { id: g.id, title: g.title || '', prize: g.prize, endsAt: g.endsAt, status: g.status, count: Object.keys(g.entries || {}).length,
    joined: !!(g.entries && g.entries[meId]), winner: g.winner ? { name: g.winner.name, username: g.winner.username } : null, doneAt: g.doneAt || 0 };
}
function gwAnnounceText(g) {
  return '🎁 <b>РОЗЫГРЫШ БРЕЙНРОТА</b>\n' + LINE + '\n\n🧠 Приз: <b>' + h(g.prize) + '</b>' + (g.title ? '\n✨ ' + h(g.title) : '')
    + '\n⏰ Итоги: <b>' + mskDate(g.endsAt) + '</b>\n\n<blockquote>Как участвовать: открой игру, на главной нажми баннер «Розыгрыш» и «Участвовать». Победителя выбирает сервер случайно, приз придёт в инвентарь автоматически.</blockquote>\n\n🍀 Удачи!';
}
async function gwDraw(g) {
  if (!g || g.status !== 'active') return { ok: false };
  const ids = Object.keys(g.entries || {}).filter(id => { const u = DB.users[id]; return !(u && isBannedUser(u)); });
  g.status = 'done'; g.doneAt = Date.now();
  if (!ids.length) { save(); queueAdmin('owner', '🎁 Розыгрыш <b>' + h(g.prize) + '</b> завершён без участников. Приз никому не выдан.'); return { ok: true, winner: null }; }
  const wid = ids[crypto.randomInt(ids.length)], e = g.entries[wid];
  g.winner = { id: wid, name: e.name, username: e.username };
  const wu = DB.users[wid];
  if (wu) { wu.credits = Array.isArray(wu.credits) ? wu.credits : []; wu.credits.push({ id: ++DB.cseq, item: g.prize, gw: g.id, t: Date.now() }); }
  DB.gws = DB.gws.filter(x => x.status === 'active').concat(DB.gws.filter(x => x.status !== 'active').slice(-30));
  save();
  const who = h(e.name || 'Игрок') + (e.username ? ' (@' + h(e.username) + ')' : '');
  tgSend(wid, '🏆 <b>Ты победил в розыгрыше!</b>\n' + LINE + '\n🧠 Приз: <b>' + h(g.prize) + '</b>\n\n<blockquote>Открой игру: брейнрот уже ждёт в твоём инвентаре.</blockquote>');
  channelSend({ text: '🏆 <b>ИТОГИ РОЗЫГРЫША</b>\n' + LINE + '\n\n🧠 Приз: <b>' + h(g.prize) + '</b>\n👑 Победитель: <b>' + who + '</b>\n👥 Участников: <b>' + ids.length + '</b>\n\nПоздравляем! 🎉 Следующий розыгрыш уже скоро.', reply_markup: { inline_keyboard: [[{ text: '🎮 Играть', style: 'success', url: 'https://t.me/' + BOT_USERNAME }]] } }, 'итоги розыгрыша', true, 'giveaway');
  queueAdmin('owner', '🏆 Розыгрыш <b>' + h(g.prize) + '</b> завершён. Победитель: ' + who + ' (участников: ' + ids.length + ').');
  return { ok: true, winner: g.winner };
}
setInterval(() => { DB.gws.filter(g => g.status === 'active' && g.endsAt <= Date.now()).forEach(g => gwDraw(g).catch(err => console.error('Giveaway draw error: ' + err.message))); }, 15000);

function kickOutbox() { DB.outbox.forEach(e => { e.next = 0; }); flushOutbox(); }
setInterval(flushOutbox, 30000);

function stripBtnStyle(payload) {
  try {
    const m = payload && payload.reply_markup; if (!m || !Array.isArray(m.inline_keyboard)) return null;
    let had = false;
    const kb = m.inline_keyboard.map(row => row.map(b => { if (b && b.style) { had = true; const c = Object.assign({}, b); delete c.style; return c; } return b; }));
    return had ? Object.assign({}, payload, { reply_markup: Object.assign({}, m, { inline_keyboard: kb }) }) : null;
  } catch (e) { return null; }
}
function telegramCall(method, payload, timeoutMs = 35000) {
  return telegramCallRaw(method, payload, timeoutMs).catch(err => {
    const plain = /style|button|BUTTON|reply markup|unsupported/i.test(String(err && err.message)) ? stripBtnStyle(payload) : null;
    if (plain) return telegramCallRaw(method, plain, timeoutMs);
    throw err;
  });
}
function telegramCallRaw(method, payload, timeoutMs = 35000) {
  return new Promise((resolve, reject) => {
    if (!BOT_TOKEN) return resolve(null);
    const body = payload ? JSON.stringify(payload) : '';
    const req = https.request({ hostname: 'api.telegram.org', path: '/bot' + BOT_TOKEN + '/' + method,
      method: payload ? 'POST' : 'GET', timeout: timeoutMs,
      headers: payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } : {} }, res => {
      let data = ''; res.setEncoding('utf8'); res.on('data', c => data += c); res.on('end', () => {
        try { const parsed = JSON.parse(data); if (parsed.ok) resolve(parsed.result); else reject(new Error(parsed.description || method + ' failed')); }
        catch (e) { reject(e); }
      });
    });
    req.on('timeout', () => req.destroy(new Error('Telegram request timed out')));
    req.on('error', reject); if (payload) req.write(body); req.end();
  });
}


let BOT_USERNAME = String(process.env.BOT_USERNAME || 'BBrainGame_bot').replace(/^@/, '');   // для демо-бота подставится автоматически (ALLOW_ANY_BOT=1)
const ALLOW_ANY_BOT = process.env.ALLOW_ANY_BOT === '1';
/* Пост о промокоде в Telegram-канал. Бот должен быть администратором канала с правом публиковать сообщения. */
async function publishPromo(p) {
  if (!BOT_TOKEN) return { ok: false, error: 'BOT_TOKEN не задан' };
  const isDep = p.kind === 'dep';
  if (!isDep && Number(p.reward) > CHANNEL_MAX_REWARD) return { ok: false, error: 'в канал можно публиковать промокоды максимум на ' + CHANNEL_MAX_REWARD + ' монет' };
  const text = isDep
    ? '💸 <b>ПРОМОКОД НА ПОПОЛНЕНИЕ</b>\n' + LINE + '\n\n🔑 Код:  <code>' + h(p.code) + '</code>\n➕ Бонус:  <b>+' + Number(p.pct) + '% к пополнению</b>\n👥 Активаций:  <b>' + (Number(p.limit) > 0 ? Number(p.limit).toLocaleString('ru-RU') : '∞ без лимита') + '</b>' + (p.multi ? '\n🔁 Работает на каждое пополнение' : '') + '\n\n<blockquote>Введи код в игре при пополнении: шаг 2, поле «Промокод».\nБонус придёт монетами сразу после зачисления депозита.</blockquote>'
    : '🎁 <b>НОВЫЙ ПРОМОКОД</b>\n' + LINE + '\n\n🔑 Код:  <code>' + h(p.code) + '</code>\n🪙 Награда:  <b>+' + Number(p.reward).toLocaleString('ru-RU') + ' монет</b>\n👥 Активаций:  <b>' + Number(p.limit).toLocaleString('ru-RU') + '</b>\n\n<blockquote>Жми кнопку ниже или отправь боту <code>/promo ' + h(p.code) + '</code>.\nУспей, пока есть активации! ⚡</blockquote>';
  try {
    await channelPost({ text,
      reply_markup: { inline_keyboard: [[isDep ? { text: '🎮 Пополнить с бонусом', style: 'success', url: 'https://t.me/' + BOT_USERNAME } : { text: '🎁 Активировать', style: 'success', url: 'https://t.me/' + BOT_USERNAME + '?start=promo_' + p.code }]] } }, 'promo');
    p.published = Date.now(); save();
    console.log('Promo ' + p.code + ' published to ' + CHANNEL_ID);
    return { ok: true };
  } catch (e) {
    console.error('Promo publish failed (' + CHANNEL_ID + '): ' + e.message);
    return { ok: false, error: e.message };
  }
}
/* Активация промокода (в боте и в игре). Монеты кладутся в очередь начислений игрока и зачисляются в игру при следующей синхронизации. */
function redeemPromo(user, rawCode) {
  if (isBannedUser(user)) return { error: 'Аккаунт заблокирован' };
  const now = Date.now();
  if (user.promoTry && now - user.promoTry < 1500) return { error: 'Не так быстро, подожди секунду' };
  user.promoTry = now;
  const code = String(rawCode || '').trim().toUpperCase();
  if (!/^[A-Z0-9_]{3,32}$/.test(code)) return { error: 'Промокод: 3–32 символа, латиница, цифры или _' };
  const promo = DB.promos[code];
  if (!promo) return { error: 'Такого промокода нет' };
  if (promo.disabled) return { error: 'Этот промокод отключён' };
  if (promo.kind === 'dep') return { error: 'Этот код даёт бонус к пополнению. Введи его в игре: Пополнить → шаг 2 → Промокод' };
  promo.redeemed = promo.redeemed && typeof promo.redeemed === 'object' ? promo.redeemed : {};
  if (promo.redeemed[user.id]) return { error: 'Ты уже использовал этот промокод' };
  if (Number(promo.uses) >= Number(promo.limit)) return { error: 'Лимит активаций промокода исчерпан' };
  promo.redeemed[user.id] = now; promo.uses = Number(promo.uses || 0) + 1;
  user.credits = Array.isArray(user.credits) ? user.credits : [];
  user.credits.push({ id: ++DB.cseq, coins: Number(promo.reward), code, t: now });
  save();
  if (!user.owner) alertOwner('promo', `🎟 Промокод <b>${h(code)}</b> активирован: ${user.username ? '@' + h(user.username) : h(user.name || user.id)}\n🪙 +${Number(promo.reward).toLocaleString('ru-RU')} монет · активаций ${promo.uses}/${promo.limit}`);
  return { ok: true, code, reward: Number(promo.reward) };
}
/* ---------- креаторы: нажимает кнопку, когда начал стрим, и бот выдаёт промокод на монеты (1–30), в канал он не публикуется ---------- */
DB.creators = DB.creators && typeof DB.creators === 'object' ? DB.creators : {};
let CREATOR_MAX_REWARD = 30, STREAM_DEFAULT_LIMIT = 50, STREAM_MAX_LIMIT = 200, STREAM_COOLDOWN_MS = 60 * 60 * 1000;
const cleanUn = x => String(x || '').trim().replace(/^@/, '').toLowerCase();
const lcUn = u => String(u && u.username || '').toLowerCase();   // ник из Telegram бывает с заглавными буквами, а креаторы хранятся в нижнем регистре
const creatorOf = user => (user && user.username && DB.creators[lcUn(user)]) || null;
const creatorCodes = un => Object.values(DB.promos).filter(p => p.creator === un).sort((x, y) => Number(y.createdAt || 0) - Number(x.createdAt || 0));
const nf = n => Number(n || 0).toLocaleString('ru-RU');
function creatorText(un) {
  const list = creatorCodes(un), coins = list.reduce((a, p) => a + Number(p.uses || 0) * Number(p.reward || 0), 0);
  let t = '⭐ <b>Кабинет креатора</b>\n' + LINE + '\nНачал стрим? Жми кнопку ниже, выбери монеты (1–' + CREATOR_MAX_REWARD + '), и бот выдаст код. Назови его в эфире: игроки введут его в боте или в игре. В канал код не попадает.\n\n';
  if (list.length) {
    t += list.slice(0, 5).map(p => '🔑 <code>' + h(p.code) + '</code> · +' + Number(p.reward) + ' · ' + nf(p.uses) + '/' + nf(p.limit) + ' · ' + (p.disabled ? '⚪️ выкл' : '🟢 вкл')).join('\n') + '\n\n📊 Выдано игрокам: <b>' + nf(coins) + '</b> монет за ' + list.length + ' стрим(ов)\n\n';
  } else t += 'Кодов пока нет.\n\n';
  return t + '<blockquote>/stream 20  сразу выдать код на 20 монет\n/stream 20 100  и лимит активаций (до ' + STREAM_MAX_LIMIT + ')\n/offcode КОД  выключить код раньше</blockquote>';
}
const creatorKb = [[{ text: '🔴 Начал стрим', style: 'danger', callback_data: 'stream' }], [{ text: '◀️ Меню', callback_data: 'menu' }]];
const streamPickKb = () => [[5, 10, 15].map(n => ({ text: '+' + n, style: 'primary', callback_data: 'stream_' + n })), [20, 25, 30].map(n => ({ text: '+' + n, style: 'primary', callback_data: 'stream_' + n })), [{ text: '◀️ Назад', callback_data: 'creator' }]];

/* Возврат неиспользованных монет за промо «с баланса»: при отключении кода (креатором, владельцем, оператором, /offcode, /delcreator). Один раз. */
function setPromoDisabled(p, off) {
  if (!off) {
    if (p.funded && p.refunded) return { error: 'Этот код отключён с возвратом монет, включить его нельзя. Создай новый.' };
    p.disabled = false; return { ok: true };
  }
  const was = !!p.disabled; p.disabled = true;
  if (!was && p.funded && !p.refunded) {
    const left = Math.max(0, Number(p.limit) - Number(p.uses || 0)) * Number(p.reward || 0);
    if (left > 0) {
      const cu = Object.values(DB.users).find(x => x.username && x.username.toLowerCase() === p.creator);
      if (cu) { const id = ++DB.cseq; cu.credits = Array.isArray(cu.credits) ? cu.credits : []; cu.credits.push({ id, coins: left, code: p.code, t: Date.now(), kind: 'refund', key: DB.dbid + '_' + id }); p.refunded = left; }
    }
  }
  return { ok: true };
}
let CREATOR_FREE_PER_DAY = 5, CREATOR_MAX_ACTIVE = 10;
const CREATOR_BAL_MAX_REWARD = 1000, CREATOR_BAL_MAX_LIMIT = 1000, CREATOR_BAL_MAX_COST = 200000;

/* ---------- настройки, которые владелец меняет из админки (вкладка «Настройки») ---------- */
const CFG_DEF = { wdMinDep: WD_MIN_DEP, starRate: STAR_RATE, starMin: STARS_MIN, starMax: STARS_MAX, crMaxReward: CREATOR_MAX_REWARD, crStreamLimit: STREAM_DEFAULT_LIMIT, crFreePerDay: CREATOR_FREE_PER_DAY, crMaxActive: CREATOR_MAX_ACTIVE };
DB.cfg = DB.cfg && typeof DB.cfg === 'object' ? DB.cfg : {};
function applyCfg() {
  const c = DB.cfg || {};
  const g = k => (c[k] !== undefined && c[k] !== null && c[k] !== '' && Number.isFinite(Number(c[k]))) ? Math.floor(Number(c[k])) : CFG_DEF[k];
  WD_MIN_DEP = Math.max(0, g('wdMinDep'));
  STAR_RATE = Math.max(1, g('starRate'));
  STARS_MIN = Math.max(1, g('starMin'));
  STARS_MAX = Math.min(10000, Math.max(STARS_MIN, g('starMax')));
  CREATOR_MAX_REWARD = Math.max(1, g('crMaxReward'));
  STREAM_DEFAULT_LIMIT = Math.min(STREAM_MAX_LIMIT, Math.max(1, g('crStreamLimit')));
  CREATOR_FREE_PER_DAY = Math.max(1, g('crFreePerDay'));
  CREATOR_MAX_ACTIVE = Math.max(1, g('crMaxActive'));
}
const RULES_DEFAULT = [
  '1. Один игрок: один аккаунт. Мультиаккаунты и обход ограничений запрещены.',
  '2. Запрещены баги, скрипты, боты и любая накрутка. За нарушение аккаунт блокируется.',
  '3. Промокод активируется один раз на аккаунт. Лимиты и сроки кодов проверяет сервер.',
  '4. Заявки на вывод и пополнение обрабатываются вручную, нужно время. Не создавай дубли.',
  '5. Если брейнрота нет в наличии, заявку могут отклонить или предложить замену.',
  '6. Играй спокойно: будь вежлив с поддержкой и другими игроками.'
].join('\n');
function cfgPublic() {
  return { covers: coversOn(), cfg: { wdMinDep: WD_MIN_DEP, starRate: STAR_RATE, starMin: STARS_MIN, starMax: STARS_MAX, crMaxReward: CREATOR_MAX_REWARD, crStreamLimit: STREAM_DEFAULT_LIMIT, crFreePerDay: CREATOR_FREE_PER_DAY, crMaxActive: CREATOR_MAX_ACTIVE }, def: CFG_DEF, rules: String(DB.cfg.rules || ''), rulesDef: RULES_DEFAULT };
}
applyCfg();
/* ---------- загруженный режим: оператор включает, игроки видят предупреждение (сам выключится через 6 часов) ---------- */
DB.busy = DB.busy && typeof DB.busy === 'object' ? DB.busy : { on: false, eta: 30, until: 0, by: '', at: 0 };
const BUSY_MAX_MS = 6 * 3600e3;
/* Очередь: ждущие заявки (статус «pending») по порядку создания. Когда их набирается BUSY_AUTO и больше, загруженный режим включается сам. */
const BUSY_AUTO = Math.max(0, Number(process.env.BUSY_AUTO || 5));   // 0 = автовключение выключено
function queueList() { return DB.reqs.filter(r => r.status === 'pending' && (r.type === 'withdraw' || r.type === 'deposit')).sort((a, b) => a.id - b.id); }
function queueMap() { const m = new Map(), l = queueList(); l.forEach((r, i) => m.set(r.id, { qpos: i + 1, qlen: l.length })); return m; }
function busyManual() { return !!(DB.busy && DB.busy.on && Number(DB.busy.until) > Date.now()); }
function busyAuto() { return BUSY_AUTO > 0 && queueList().length >= BUSY_AUTO; }
function busyOn() { return busyManual() || busyAuto(); }
function publicBusy() { return { on: busyOn(), auto: !busyManual() && busyAuto(), q: queueList().length, eta: Number(DB.busy.eta) || 30, until: busyManual() ? Number(DB.busy.until) : 0 }; }
function busyLine() { return busyOn() ? '\n\n⏳ <b>Высокая загрузка:</b> в очереди заявок: <b>' + queueList().length + '</b>, обработка до ' + (Number(DB.busy.eta) || 30) + ' мин.' : ''; }
function queueLine(r) { const q = queueMap().get(r.id); return q ? '\n⏳ Твоё место в очереди: <b>' + q.qpos + ' из ' + q.qlen + '</b>' : ''; }
const randCode = () => 'C' + crypto.randomBytes(4).toString('hex').toUpperCase();
const creatorPub = p => ({ code: p.code, reward: Number(p.reward), limit: Number(p.limit), uses: Number(p.uses || 0), active: !p.disabled, mode: p.mode || (p.stream ? 'stream' : 'free'), funded: Number(p.funded) || 0, refunded: Number(p.refunded) || 0, createdAt: Number(p.createdAt) || 0 });
function creatorInfo(user) {
  const un = lcUn(user), c = creatorOf(user) || {}, list = creatorCodes(un), now = Date.now();
  const freeToday = list.filter(p => p.mode === 'free' && now - Number(p.createdAt || 0) < 864e5).length;
  return {
    creator: true,
    caps: { maxReward: CREATOR_MAX_REWARD, maxLimit: STREAM_MAX_LIMIT, defLimit: STREAM_DEFAULT_LIMIT, freeLeft: Math.max(0, CREATOR_FREE_PER_DAY - freeToday), freePerDay: CREATOR_FREE_PER_DAY, balMaxReward: CREATOR_BAL_MAX_REWARD, balMaxLimit: CREATOR_BAL_MAX_LIMIT, balMaxCost: CREATOR_BAL_MAX_COST, maxActive: CREATOR_MAX_ACTIVE },
    streamWaitMin: Math.max(0, Math.ceil((Number(c.lastStream || 0) + STREAM_COOLDOWN_MS - now) / 60000)),
    totals: { codes: list.length, given: list.reduce((a, p) => a + Number(p.uses || 0) * Number(p.reward || 0), 0), activations: list.reduce((a, p) => a + Number(p.uses || 0), 0), active: list.filter(p => !p.disabled).length },
    codes: list.slice(0, 40).map(creatorPub)
  };
}
/* Промо вне стрима: бесплатное (до 30 монет, лимит в сутки) или с баланса креатора (дороже, но оплачивает он сам). Баланс игры хранится на устройстве: списывает его клиент, сервер считает цену и ограничения. */
function makeCreatorPromo(user, o) {
  if (!creatorOf(user)) return { error: 'Раздел только для креаторов.' };
  const un = lcUn(user), mode = o.mode === 'balance' ? 'balance' : 'free';
  const reward = Math.floor(Number(o.reward)), limit = Math.floor(Number(o.limit)) || STREAM_DEFAULT_LIMIT;
  const code = o.code ? String(o.code).trim().toUpperCase() : randCode();
  if (!/^[A-Z0-9_]{3,32}$/.test(code)) return { error: 'Код: 3–32 символа, латиница, цифры или _' };
  if (code in DB.promos) return { error: 'Такой код уже существует, придумай другой' };
  if (creatorCodes(un).filter(p => !p.disabled).length >= CREATOR_MAX_ACTIVE) return { error: 'Одновременно может работать до ' + CREATOR_MAX_ACTIVE + ' твоих кодов. Выключи ненужные.' };
  let funded = 0;
  if (mode === 'free') {
    if (!(reward >= 1 && reward <= CREATOR_MAX_REWARD)) return { error: 'Бесплатный код: от 1 до ' + CREATOR_MAX_REWARD + ' монет. Больше можно с баланса.' };
    if (!(limit >= 1 && limit <= STREAM_MAX_LIMIT)) return { error: 'Бесплатный код: активаций от 1 до ' + STREAM_MAX_LIMIT };
    if (creatorInfo(user).caps.freeLeft < 1) return { error: 'Лимит бесплатных кодов на сутки (' + CREATOR_FREE_PER_DAY + ') исчерпан. Можно создать код с баланса.' };
  } else {
    if (!(reward >= 1 && reward <= CREATOR_BAL_MAX_REWARD)) return { error: 'Награда: от 1 до ' + nf(CREATOR_BAL_MAX_REWARD) + ' монет' };
    if (!(limit >= 1 && limit <= CREATOR_BAL_MAX_LIMIT)) return { error: 'Активаций: от 1 до ' + nf(CREATOR_BAL_MAX_LIMIT) };
    funded = reward * limit;
    if (funded > CREATOR_BAL_MAX_COST) return { error: 'Слишком дорого: максимум ' + nf(CREATOR_BAL_MAX_COST) + ' монет за код (награда × активации)' };
  }
  DB.promos[code] = Object.assign({ code, reward, limit, uses: 0, redeemed: {}, createdAt: Date.now(), createdBy: un, creator: un, mode }, funded ? { funded } : {});
  save();
  alertOwner('promo', '🎟 Креатор @' + h(un) + ' создал код <b>' + h(code) + '</b> (' + (mode === 'balance' ? 'с баланса, ' + nf(funded) + ' монет' : 'вне стрима') + '): +' + nf(reward) + ' × ' + nf(limit));
  return { ok: true, code, reward, limit, cost: funded, mode };
}
function makeStreamCode(user, reward, limit) {
  const c = creatorOf(user), un = lcUn(user);
  if (!c) return { error: 'Раздел только для креаторов.' };
  reward = Math.floor(Number(reward)); limit = Math.floor(Number(limit)) || STREAM_DEFAULT_LIMIT;
  if (!(reward >= 1 && reward <= CREATOR_MAX_REWARD)) return { error: 'Монет от 1 до ' + CREATOR_MAX_REWARD + '.' };
  if (!(limit >= 1 && limit <= STREAM_MAX_LIMIT)) return { error: 'Активаций от 1 до ' + STREAM_MAX_LIMIT + '.' };
  const wait = Number(c.lastStream || 0) + STREAM_COOLDOWN_MS - Date.now();
  if (wait > 0) return { error: 'Новый код можно выдать через ' + Math.ceil(wait / 60000) + ' мин. Текущий код ещё работает: /creator' };
  creatorCodes(un).filter(p => p.mode === 'stream' || p.stream).forEach(p => setPromoDisabled(p, true));
  let code; do { code = require('crypto').randomBytes(4).toString('hex').toUpperCase().slice(0, 6); } while (code in DB.promos);
  DB.promos[code] = { code, reward, limit, uses: 0, redeemed: {}, createdAt: Date.now(), createdBy: un, creator: un, stream: true, mode: 'stream' };
  c.lastStream = Date.now(); save();
  alertOwner('promo', '🔴 Креатор @' + h(un) + ' начал стрим: код <b>' + h(code) + '</b> (+' + reward + ' монет, ' + limit + ' активаций)');
  return { ok: true, code, reward, limit };
}
const streamDoneText = r => '🔴 <b>Стрим начался!</b>\n' + LINE + '\n🔑 Код: <code>' + h(r.code) + '</code>\n🪙 Награда: <b>+' + r.reward + ' монет</b>\n👥 Активаций: <b>' + r.limit + '</b>\n\n<blockquote>Назови код в эфире. Игроки вводят его в боте (/promo ' + h(r.code) + ') или в игре: Профиль → Промокоды. Предыдущий код выключен.</blockquote>';
async function creatorCommand(command, parts, user, reply) {
  const owner = can(user, 'creators'), cr = creatorOf(user), un = lcUn(user);
  if (owner && command === '/addcreator') {
    const who = cleanUn(parts[1]);
    if (!/^[a-z0-9_]{3,32}$/.test(who)) return reply('Формат: <code>/addcreator @username</code>');
    DB.creators[who] = Object.assign(DB.creators[who] || {}, { username: who, addedAt: (DB.creators[who] || {}).addedAt || Date.now(), by: un });
    save();
    const cu = Object.values(DB.users).find(x => String(x.username || '').toLowerCase() === who);
    if (cu && cu.chatId) tgSend(cu.chatId, '⭐ <b>Ты теперь креатор!</b>\nКогда начнёшь стрим, открой /creator и нажми «Начал стрим»: получишь промокод на монеты для зрителей.').catch(() => {});
    return reply('✅ @' + h(who) + ' теперь креатор.' + (cu ? '' : '\n\nОн ещё не заходил в бота: пусть нажмёт /start, чтобы получить уведомление.'));
  }
  if (owner && command === '/delcreator') {
    const who = cleanUn(parts[1]);
    if (!DB.creators[who]) return reply('Такого креатора нет. Список: /creators');
    delete DB.creators[who]; const off = creatorCodes(who); off.forEach(p => setPromoDisabled(p, true)); save();
    return reply('🗑 @' + h(who) + ' больше не креатор. Его коды (' + off.length + ') отключены.');
  }
  if (owner && command === '/creators') {
    const l = Object.values(DB.creators);
    if (!l.length) return reply('Креаторов пока нет.\nДобавить: <code>/addcreator @username</code>');
    return reply('⭐ <b>Креаторы</b>\n' + LINE + '\n' + l.map(c => { const cs = creatorCodes(c.username); return '@' + h(c.username) + ' · стримов ' + cs.length + ' · выдано ' + nf(cs.reduce((a, p) => a + Number(p.uses || 0) * Number(p.reward || 0), 0)) + ' монет'; }).join('\n') + '\n\n<blockquote>/addcreator @user\n/delcreator @user</blockquote>');
  }
  if (command === '/creator') return cr ? sendMenu(user.chatId, creatorText(un), creatorKb) : reply('⭐ Раздел только для креаторов. Хочешь стать креатором? Напиши в поддержку: @' + h(SUPPORT_USERNAME));
  if (command === '/stream') {
    if (!cr) return reply('⭐ Команда только для креаторов.');
    if (!parts[1]) return sendMenu(user.chatId, '🔴 <b>Начал стрим</b>\n' + LINE + '\nСколько монет дать за код?', streamPickKb());
    const r = makeStreamCode(user, parts[1], parts[2]);
    return r.ok ? sendMenu(user.chatId, streamDoneText(r), creatorKb) : reply('❌ ' + h(r.error));
  }
  if (command === '/offcode') {
    if (!cr) return reply('⭐ Команда только для креаторов.');
    const p = DB.promos[String(parts[1] || '').trim().toUpperCase()];
    if (!p || p.creator !== un) return reply('Такого кода среди твоих нет. Список: /creator');
    setPromoDisabled(p, true); save(); return reply('⚪️ Код <code>' + h(p.code) + '</code> выключен' + (p.refunded ? '\n↩️ Неиспользованные ' + nf(p.refunded) + ' монет вернулись на твой баланс.' : ''));
  }
  return null;
}

/* ---------- меню и команды внутри бота ---------- */
const ST_LABEL = { pending: '⏳ Ожидает', accepted: '✅ Принята', done: '🎉 Завершена', rejected: '❌ Отклонена', cancelled: '↩️ Отменена', expired: '⌛ Время вышло' };
function menuKeyboard(user) {
  const rows = [
    [{ text: '🎮 Играть', style: 'success', web_app: { url: miniUrl() } }],
    [{ text: '📋 Мои заявки', style: 'primary', callback_data: 'status' }],
    [{ text: '🎟 Промокод', style: 'primary', callback_data: 'promo' }, { text: '❓ Помощь', callback_data: 'help' }]
  ];
  rows.push([{ text: '📜 Правила', callback_data: 'rules' }, { text: '🛟 Поддержка', url: SUPPORT_URL }]);
  if (user && creatorOf(user)) rows.push([{ text: '🔴 Начал стрим', style: 'danger', callback_data: 'creator' }]);
  const r4 = [];
  if (TG_CHANNEL_URL) r4.push({ text: '📢 Канал', style: 'primary', url: TG_CHANNEL_URL });
  r4.push({ text: '👥 Позвать друга', url: 'https://t.me/share/url?url=' + encodeURIComponent('https://t.me/' + BOT_USERNAME) + '&text=' + encodeURIComponent('🎰 Brainrot Lucky: открывай кейсы и выводи брейнротов в Roblox!') });
  rows.push(r4);
  return rows;
}
const backRow = [[{ text: '🎮 Играть', style: 'success', get web_app() { return { url: miniUrl() }; } }, { text: '◀️ Меню', callback_data: 'menu' }]];
function menuText(name) { return '🎰 <b>BRAINROT LUCKY</b>\n' + LINE + '\nВыбери, что открыть' + (name ? ', <b>' + name + '</b>' : '') + ' 👇' + busyLine(); }
function rulesText() {
  const body = String((DB.cfg && DB.cfg.rules) || RULES_DEFAULT).split('\n').map(x => x.trim()).filter(Boolean).map(h).join('\n');
  return '📜 <b>Правила Brainrot Lucky</b>\n' + LINE + '\n'
    + '<blockquote>' + body + '</blockquote>\n\n'
    + 'Играя, ты соглашаешься с этими правилами.\n🛟 Вопросы и жалобы: @' + h(SUPPORT_USERNAME);
}
function supportKeyboard() { return [[{ text: '🛟 Написать в поддержку', style: 'primary', url: SUPPORT_URL }], [{ text: '🎮 Играть', style: 'success', web_app: { url: miniUrl() } }, { text: '◀️ Меню', callback_data: 'menu' }]]; }
function helpText() {
  return '❓ <b>Что умеет бот</b>\n' + LINE + '\n'
    + '<blockquote>/start  главное меню\n/status  мои заявки и замки\n/promo КОД  активировать промокод\n/creator  кабинет креатора\n/rules  правила\n/support  поддержка\n/help  эта справка</blockquote>\n\n'
    + '🎟 Промокод можно просто прислать сообщением.\n💸 Выводы и пополнения оформляются в игре: Профиль → Выводы. Статусы заявок бот пришлёт сюда.\n🛟 Поддержка: @' + h(SUPPORT_USERNAME);
}
function lockLine(label, l) { return (l && l.on ? '🔴 ' : '🟢 ') + label + ': <b>' + (l && l.on ? 'закрыты' : 'открыты') + '</b>' + (l && l.on && l.reason ? '  <i>' + h(l.reason) + '</i>' : ''); }
function statusText(user) {
  const lk = publicLocks();
  const mine = DB.reqs.filter(r => String(r.userId) === String(user.id) && !r.hidden).slice(-5).reverse(), qm = queueMap();
  const when = t => new Date(t).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Moscow' });
  let t = '📋 <b>Мои заявки</b>\n' + LINE + '\n';
  t += mine.length ? mine.map(r => (r.type === 'withdraw' ? '📤' : '📥') + ' <b>' + h(r.item) + '</b>  <code>№' + r.id + '</code>\n   ' + (ST_LABEL[r.status] || r.status) + (busyOn() && qm.get(r.id) ? ' · очередь ' + qm.get(r.id).qpos + ' из ' + qm.get(r.id).qlen : '') + (r.oos && (r.status === 'pending' || r.status === 'accepted') ? ' · ⚠️ нет в наличии' : '') + ' · ' + when(r.createdAt)).join('\n\n') : '<i>Заявок пока нет.</i>';
  t += '\n\n' + lockLine('Выводы', lk.withdrawals) + '\n' + lockLine('Пополнения', lk.deposits);
  if (lk.maintenance && lk.maintenance.on) t += '\n🛠 <b>Идут технические работы</b>';
  t += busyLine();
  return t;
}
function dropsText() {
  const day = DB.drops.filter(d => Date.now() - d.t < 864e5).sort((a, b) => Number(b.v) - Number(a.v)).slice(0, 5);
  const medals = ['🥇', '🥈', '🥉', '4️⃣', '5️⃣'];
  return '🔥 <b>Топ дропов за сутки</b>\n' + LINE + '\n' + (day.length ? day.map((d, i) => medals[i] + ' <b>' + h(d.item) + '</b>  🪙 ' + Number(d.v).toLocaleString('ru-RU') + '\n    ' + h(d.u)).join('\n\n') : '<i>Пока тихо. Открой кейс и стань первым в списке!</i>');
}
function sendMenu(chatId, text, kb) {
  return telegramCall('sendMessage', { chat_id: chatId, text, parse_mode: 'HTML', disable_web_page_preview: true, reply_markup: { inline_keyboard: kb || backRow } });
}
async function handleCallback(cq) {
  const id = String(cq.from && cq.from.id || ''), chatId = cq.message && cq.message.chat ? cq.message.chat.id : cq.from.id;
  telegramCall('answerCallbackQuery', { callback_query_id: cq.id }, 10000).catch(() => {});
  const user = DB.users[id] || (DB.users[id] = { id, username: String(cq.from.username || '').toLowerCase(), name: cq.from.first_name || 'Игрок', photo: '', chatId: cq.from.id, seen: Date.now() });
  user.seen = Date.now();
  if (isBannedUser(user)) return sendMenu(chatId, '🚫 Аккаунт заблокирован.', []);
  if (isMaintFor(Object.assign(user, { owner: String(user.username || '') === OWNER, op: String(user.username || '') === OWNER || (DB.ops || []).includes(user.username) }))) return sendMenu(chatId, maintBotText(), []);
  const name = h(String(cq.from.first_name || cq.from.username || 'Игрок').slice(0, 40));
  { const sm = /^stream_(\d+)$/.exec(String(cq.data || '')); if (sm) { if (!creatorOf(user)) return; const r = makeStreamCode(user, sm[1]); return r.ok ? sendMenu(chatId, streamDoneText(r), creatorKb) : sendMenu(chatId, '❌ ' + h(r.error), creatorKb); } }
  switch (cq.data) {
    case 'menu': return sendMenu(chatId, menuText(name), menuKeyboard(user));
    case 'creator': return creatorOf(user) ? sendMenu(chatId, creatorText(lcUn(user)), creatorKb) : sendMenu(chatId, '⭐ Раздел только для креаторов. Хочешь стать креатором? Напиши в поддержку: @' + h(SUPPORT_USERNAME));
    case 'stream': return creatorOf(user) ? sendMenu(chatId, '🔴 <b>Начал стрим</b>\n' + LINE + '\nСколько монет дать за код?', streamPickKb()) : undefined;
    case 'status': return sendMenu(chatId, statusText(user));
    case 'help': return sendMenu(chatId, helpText());
    case 'rules': return sendMenu(chatId, rulesText(), supportKeyboard());
    case 'promo': return sendMenu(chatId, '🎟 <b>Промокод</b>\n' + LINE + '\nОтправь код следующим сообщением, например:\n<code>/promo LUCKY</code>\n\nНовые коды выходят в канале' + (TG_CHANNEL_URL ? ': ' + h(TG_CHANNEL_URL) : '') + ' 🎁');
  }
}

/* ---------- оплата Telegram Stars ---------- */
const starsCfg = () => ({ rate: STAR_RATE, min: STARS_MIN, max: STARS_MAX, on: !!BOT_TOKEN });
const userPays = id => DB.pays.filter(p => p.userId === id && (p.status === 'paid' || p.status === 'refunded')).slice(-15).reverse()
  .map(p => ({ id: p.id, kind: p.kind, stars: p.stars, coins: p.coins, status: p.status, at: p.paidAt || p.createdAt }));
const findPayByPayload = payload => payload ? DB.pays.find(p => p.payload === payload) : null;
setInterval(() => {   // неоплаченные счета старше суток убираем
  const cut = Date.now() - 864e5, n = DB.pays.length;
  DB.pays = DB.pays.filter(p => p.status !== 'invoice' || p.createdAt > cut);
  if (DB.pays.length !== n) save();
}, 3600e3);

/* Telegram спрашивает «можно ли списать?» и ждёт ответ 10 секунд: проверяем, что счёт наш, свежий и сумма та же. */
async function handlePreCheckout(q) {
  const answer = (ok, msg) => telegramCall('answerPreCheckoutQuery', ok ? { pre_checkout_query_id: q.id, ok: true } : { pre_checkout_query_id: q.id, ok: false, error_message: String(msg).slice(0, 200) }, 10000)
    .catch(e => console.error('answerPreCheckoutQuery failed: ' + e.message));
  const p = findPayByPayload(String(q.invoice_payload || ''));
  if (!p || p.status !== 'invoice' || String(q.from && q.from.id) !== String(p.userId) || q.currency !== 'XTR' || Number(q.total_amount) !== p.stars) return answer(false, 'Счёт недействителен. Создай новый в игре.');
  if (Date.now() - p.createdAt > STARS_INVOICE_TTL) return answer(false, 'Счёт устарел. Создай новый в игре.');
  if (isBannedUser(DB.users[p.userId])) return answer(false, 'Аккаунт заблокирован.');
  if (lockActive('deposits')) return answer(false, 'Пополнения временно закрыты.');
  return answer(true);
}

/* Деньги списаны (successful_payment): кладём монеты в очередь начислений. Повторный апдейт ничего не удвоит (проверка по charge id). */
async function handleStarsPaid(msg) {
  const sp = msg.successful_payment, chargeId = String(sp.telegram_payment_charge_id || ''), fromId = String(msg.from && msg.from.id || '');
  if (!chargeId || DB.pays.some(x => x.chargeId === chargeId)) return;
  const p = findPayByPayload(String(sp.invoice_payload || ''));
  if (!p || p.status !== 'invoice' || sp.currency !== 'XTR' || p.userId !== fromId || Number(sp.total_amount) !== p.stars) {
    console.error('Stars payment does NOT match an invoice: charge ' + chargeId + ', user ' + fromId + ', ' + sp.total_amount + ' ' + sp.currency);
    queueAdmin('owner', '⚠️ <b>Платёж Stars без счёта</b>\n' + LINE + '\nИгрок: <code>' + h(fromId) + '</code>\nСумма: <b>' + h(sp.total_amount) + ' ' + h(sp.currency) + '</b>\nCharge ID: <code>' + h(chargeId) + '</code>\n\nМонеты НЕ начислены. Вернуть звёзды: <code>/refund ' + h(fromId) + ' ' + h(chargeId) + '</code>');
    return;
  }
  const user = DB.users[p.userId];
  p.status = 'paid'; p.chargeId = chargeId; p.paidAt = Date.now();
  if (user) {
    user.credits = Array.isArray(user.credits) ? user.credits : [];
    p.cr = ++DB.cseq;
    user.credits.push({ id: p.cr, coins: p.coins, code: 'Stars ★', kind: 'stars', pay: p.id, key: DB.dbid + '_' + p.cr });
    const fb = giveFirstDepBonus(user, p.coins, 0); if (fb) p.fdb = fb;
    const pp = p.promo ? DB.promos[p.promo] : null, pb = pp ? Math.floor(p.coins * Number(p.pct || 0) / 100) : 0;
    if (pp && pb > 0 && !pp.disabled) {
      pp.redeemed = pp.redeemed && typeof pp.redeemed === 'object' ? pp.redeemed : {};
      if (pp.multi || !pp.redeemed[p.userId]) {
        pp.redeemed[p.userId] = Date.now(); pp.uses = Number(pp.uses || 0) + 1; pp.depSum = Number(pp.depSum || 0) + p.coins; pp.bonusSum = Number(pp.bonusSum || 0) + pb; p.bonus = pb;
        const bid = ++DB.cseq; user.credits.push({ id: bid, coins: pb, code: 'Бонус ' + pp.code + ' +' + p.pct + '%', dep: 0, key: DB.dbid + '_' + bid });
      }
    }
  }
  save();
  console.log('Stars payment #' + p.id + ': ' + p.stars + ' XTR from ' + p.userId + ' -> ' + p.coins + ' coins');
  tgSend(p.userId, '⭐ <b>Оплата получена</b>  <code>№' + p.id + '</code>\n' + LINE + '\n⭐ Звёзды: <b>' + p.stars + '</b>\n🪙 Монеты: <b>+' + p.coins.toLocaleString('ru-RU') + '</b>\n\n<blockquote>Открой игру: монеты зачислятся на баланс автоматически.</blockquote>').catch(() => {});
  if (!(user && user.owner)) alertOwner('deposit', '⭐ <b>Депозит Stars</b>  <code>№' + p.id + '</code>\n' + LINE + '\n👤 Игрок: ' + (user && user.username ? '@' + h(user.username) : h(user ? user.name : p.userId)) + '\n⭐ Звёзды: <b>' + p.stars + '</b>  →  🪙 <b>' + p.coins.toLocaleString('ru-RU') + '</b> монет');
}

/* Команды владельца в боте: /stars (последние платежи) и /refund (вернуть звёзды). */
async function ownerStarsCmd(command, parts, reply) {
  if (command === '/stars') {
    const paid = DB.pays.filter(p => p.status === 'paid' || p.status === 'refunded'), ok = paid.filter(p => p.status === 'paid');
    const last = paid.slice(-10).reverse().map(p => { const u = DB.users[p.userId]; return '№' + p.id + ' · ' + (u && u.username ? '@' + h(u.username) : h(p.userId)) + ' · ' + p.stars + '★ · ' + (p.status === 'paid' ? '✅' : '↩️ возврат'); });
    return reply('⭐ <b>Платежи Stars</b>\n' + LINE + '\nПринято: <b>' + ok.reduce((s, p) => s + p.stars, 0) + ' ★</b> (' + ok.length + ' шт.)\n\n' + (last.length ? last.join('\n') : 'Пока пусто') + '\n\nВозврат: <code>/refund №</code>');
  }
  let userId = '', chargeId = '', p = null;   // /refund <№ платежа>  или  /refund <id игрока> <charge id>
  if (parts[1] && parts[2]) { userId = parts[1]; chargeId = parts[2]; p = DB.pays.find(x => x.chargeId === chargeId) || null; }
  else if (parts[1]) { p = DB.pays.find(x => String(x.id) === parts[1]) || null; if (p) { userId = p.userId; chargeId = p.chargeId || ''; } }
  if (!/^\d+$/.test(userId) || !chargeId) return reply('Формат: <code>/refund №</code> (номер из /stars) или <code>/refund ID_игрока CHARGE_ID</code>');
  if (p && p.status === 'refunded') return reply('Этот платёж уже возвращён.');
  try { await telegramCall('refundStarPayment', { user_id: Number(userId), telegram_payment_charge_id: chargeId }, 15000); }
  catch (e) { return reply('❌ Не получилось вернуть: ' + h(e.message)); }
  let note = '';
  if (p) {
    p.status = 'refunded'; p.refundedAt = Date.now();
    const u = DB.users[p.userId], had = u && Array.isArray(u.credits) ? u.credits.length : 0;
    if (u && had) u.credits = u.credits.filter(c => c.pay !== p.id);
    note = u && had !== (u.credits || []).length ? '\nМонеты ещё не успели зачислиться: начисление отменено.' : '\n⚠️ Монеты уже зачислены игроку в игре. Если нужно, очисти игрока (Админка → Игрок).';
    save();
  }
  return reply('↩️ Звёзды возвращены.' + note);
}

async function handleBotUpdate(update) {
  const msg = update && (update.message || update.edited_message);
  if (msg && msg.successful_payment && update.message) return handleStarsPaid(msg);
  if (!msg || !msg.chat || msg.chat.type !== 'private' || !msg.text) return;
  const from = msg.from || {};
  const username = String(from.username || '').trim().replace(/^@/, '').toLowerCase();
  const userId = String(from.id || msg.chat.id);
  const isNewBotUser = !DB.users[userId];
  const user = DB.users[userId] = Object.assign(DB.users[userId] || {}, {
    id: userId, username, name: from.first_name || username || 'Игрок', photo: '', chatId: msg.chat.id,
    seen: Date.now(), owner: username === OWNER, op: username === OWNER || (DB.ops || []).includes(username)
  });
  save();
  if ((user.owner || user.op) && DB.outbox.length) kickOutbox();
  if (isNewBotUser && !user.owner) alertOwner('newplayer', `👤 <b>Новый игрок</b> (через бота): ${username ? '@' + h(username) : h(user.name)}\nВсего игроков: ${Object.keys(DB.users).length}`);
  if (isMaintFor(user)) return sendMenu(msg.chat.id, maintBotText(), []);
  const text = msg.text.trim();
  const parts = text.split(/\s+/);
  const command = parts[0].split('@')[0].toLowerCase();
  const reply = t => telegramCall('sendMessage', { chat_id: msg.chat.id, text: t, parse_mode: 'HTML', disable_web_page_preview: true });
  const doPromo = async raw => {
    const r = redeemPromo(user, raw);
    if (r.ok) {
      console.log('Promo ' + r.code + ' redeemed in bot by ' + (username ? '@' + username : userId));
      return reply('✅ <b>Промокод активирован!</b>\n' + LINE + '\n🔑 Код: <code>' + h(r.code) + '</code>\n🪙 Награда: <b>+' + r.reward.toLocaleString('ru-RU') + ' монет</b>\n\n<blockquote>Открой игру: монеты зачислятся на баланс автоматически.</blockquote>');
    }
    return reply('❌ <b>Не получилось</b>\n' + h(r.error));
  };
  if (command === '/promo' || command === '/code') {
    if (!parts[1]) return reply('🎁 Отправь промокод так:\n<code>/promo КОД</code>\n\nИли просто пришли сам код сообщением.');
    return doPromo(parts[1]);
  }
  if (!text.startsWith('/') && /^[A-Za-z0-9_]{3,32}$/.test(text)) return doPromo(text);
  if (command === '/start' && parts[1]) { const m = /^promo_([A-Za-z0-9_]{3,32})$/.exec(parts[1]); if (m) await doPromo(m[1]); }
  if (command === '/start' && parts[1] && isNewBotUser && !user.owner) {
    const rm = /^ref_([A-Za-z0-9_]{1,32})$/.exec(parts[1]);
    const inviter = rm ? applyRef(user, rm[1]) : null;
    if (inviter) {
      console.log('Referral: ' + (username ? '@' + username : userId) + ' joined via ' + user.refCode + ' (inviter ' + (inviter.username ? '@' + inviter.username : inviter.id) + ')');
      if (inviter.chatId) tgSend(inviter.chatId, '👥 <b>Новый друг по твоей ссылке</b>: ' + (username ? '@' + h(username) : h(user.name)) + '\nВсего приглашено: <b>' + Object.values(DB.users).filter(x => x.refBy === inviter.id).length + '</b>').catch(() => {});
    }
  }
  const name = h(String(from.first_name || from.username || 'Игрок').slice(0, 40));
  if (isBannedUser(user)) return sendMenu(msg.chat.id, '🚫 Аккаунт заблокирован.', []);
  if (user.owner && (command === '/stars' || command === '/refund')) return ownerStarsCmd(command, parts, reply);
  if (['/addcreator', '/delcreator', '/creators', '/creator', '/stream', '/offcode'].includes(command)) { const cr = await creatorCommand(command, parts, Object.assign(user, { chatId: msg.chat.id }), reply); if (cr !== null) return cr; }
  if (command === '/help') return sendMenu(msg.chat.id, helpText());
  if (command === '/rules') return sendMenu(msg.chat.id, rulesText(), supportKeyboard());
  if (command === '/support') return sendMenu(msg.chat.id, '🛟 <b>Поддержка</b>\n' + LINE + '\nПо любым вопросам пиши: @' + h(SUPPORT_USERNAME), supportKeyboard());
  if (command === '/menu') return sendMenu(msg.chat.id, menuText(name), menuKeyboard(user));
  if (command === '/status') return sendMenu(msg.chat.id, statusText(user));
  if (command !== '/start' && command !== '/play') {
    if (!text.startsWith('/')) return sendMenu(msg.chat.id, '🙃 Не совсем понял. Если это промокод, пришли его одним словом (латиница и цифры).\n\nВыбери, что открыть 👇', menuKeyboard());
    return sendMenu(msg.chat.id, '🤔 Такой команды нет.\n\n' + helpText());
  }
  const buttons = menuKeyboard(user);
  console.log('Telegram command ' + command + ' received from ' + (username ? '@' + username : userId));
  const kind = await sendWelcome(msg.chat.id, welcomeText(name), { inline_keyboard: buttons });
  console.log('Telegram welcome sent to chat ' + msg.chat.id + (kind === 'photo' ? ' (with photo)' : ' (text only)'));
}


// ---------- приветствие бота: баннер + красивый текст ----------
const WELCOME_IMG = path.join(__dirname, 'welcome.jpg');
const LINE = '━━━━━━━━━━━━━━━━━━';
function welcomeText(name) {
  return '🎰 <b>BRAINROT LUCKY</b>\n<i>открывай · собирай · выигрывай</i>\n' + LINE + '\n\n'
    + 'Привет, <b>' + name + '</b>! 👋\nЗдесь брейнроты выпадают из кейсов, а редкие дропы можно вывести в Roblox.\n\n'
    + '<blockquote>🎁 Бесплатные кейсы каждый день\n🎲 Апгрейдер, мины, ракета и кубики\n👥 Рефералы: зови друзей и получай долю\n💸 Вывод брейнротов в Roblox</blockquote>\n\n'
    + '🎟 Есть промокод? Отправь <code>/promo КОД</code>\n'
    + '📜 Правила: /rules · 🛟 Поддержка: @' + h(SUPPORT_USERNAME) + '\n\n'
    + '👇 Жми <b>«Играть»</b> и забирай первый кейс!';
}
function telegramUpload(method, fields, fileField, fileName, fileBuf, mime, timeoutMs = 40000) {
  return new Promise((resolve, reject) => {
    if (!BOT_TOKEN) return resolve(null);
    const boundary = '----BL' + Date.now().toString(16) + Math.random().toString(16).slice(2, 10);
    const chunks = [];
    Object.keys(fields).forEach(k => chunks.push(Buffer.from('--' + boundary + '\r\nContent-Disposition: form-data; name="' + k + '"\r\n\r\n' + String(fields[k]) + '\r\n', 'utf8')));
    chunks.push(Buffer.from('--' + boundary + '\r\nContent-Disposition: form-data; name="' + fileField + '"; filename="' + fileName + '"\r\nContent-Type: ' + mime + '\r\n\r\n', 'utf8'), fileBuf, Buffer.from('\r\n--' + boundary + '--\r\n', 'utf8'));
    const body = Buffer.concat(chunks);
    const req = https.request({ hostname: 'api.telegram.org', path: '/bot' + BOT_TOKEN + '/' + method, method: 'POST', timeout: timeoutMs,
      headers: { 'Content-Type': 'multipart/form-data; boundary=' + boundary, 'Content-Length': body.length } }, res => {
      let data = ''; res.setEncoding('utf8'); res.on('data', c => data += c); res.on('end', () => {
        try { const j = JSON.parse(data); if (j.ok) resolve(j.result); else reject(new Error(j.description || method + ' failed')); }
        catch (e) { reject(e); }
      });
    });
    req.on('timeout', () => req.destroy(new Error(method + ' timed out')));
    req.on('error', reject);
    req.end(body);
  });
}
async function sendWelcome(chatId, caption, markup) {
  let st = null;
  try { st = fs.statSync(WELCOME_IMG); } catch (_) {}
  if (st) {
    const sig = st.size + ':' + Math.floor(st.mtimeMs);
    try {
      if (DB.welcomePhoto && DB.welcomePhoto.id && DB.welcomePhoto.sig === sig) {
        try { await telegramCall('sendPhoto', { chat_id: chatId, photo: DB.welcomePhoto.id, caption, parse_mode: 'HTML', reply_markup: markup }); return 'photo'; }
        catch (e) { DB.welcomePhoto = null; save(); }   // file_id мог устареть: загрузим заново
      }
      const res = await telegramUpload('sendPhoto', { chat_id: String(chatId), caption, parse_mode: 'HTML', reply_markup: JSON.stringify(markup) }, 'photo', 'welcome.jpg', fs.readFileSync(WELCOME_IMG), 'image/jpeg');
      const ph = res && Array.isArray(res.photo) ? res.photo[res.photo.length - 1] : null;
      if (ph && ph.file_id) { DB.welcomePhoto = { id: ph.file_id, sig }; save(); }
      return 'photo';
    } catch (e) { console.error('Welcome photo failed, sending text instead: ' + e.message); }
  }
  await telegramCall('sendMessage', { chat_id: chatId, text: caption, parse_mode: 'HTML', disable_web_page_preview: true, reply_markup: markup });
  return 'text';
}

async function telegramPolling() {
  if (!BOT_TOKEN) { telegramStatus = 'missing_token'; console.error('Telegram bot polling disabled: BOT_TOKEN is missing in hosting Variables'); return; }
  let offset = 0;
  console.log('Telegram bot token configured; validating token and preparing polling...');
  try {
    const botInfo = await telegramCall('getMe', null, 15000);
    telegramUsername = String(botInfo.username || '');
    console.log('Telegram token valid for bot @' + (botInfo.username || 'unknown'));
    if (ALLOW_ANY_BOT && telegramUsername) BOT_USERNAME = telegramUsername;
    if (!ALLOW_ANY_BOT && telegramUsername.toLowerCase() !== BOT_USERNAME.toLowerCase()) {
      telegramStatus = 'wrong_bot';
      console.error('BOT_TOKEN belongs to @' + telegramUsername + ', expected @' + BOT_USERNAME + '. Polling disabled. For a demo bot set variable ALLOW_ANY_BOT=1');
      return;
    }
    await telegramCall('deleteWebhook', { drop_pending_updates: false }, 15000);
    syncBotMaint(true);
    telegramCall('setMyShortDescription', { short_description: '🎰 Кейсы с брейнротами, апгрейды, мины и ракета. Вывод в Roblox!' }, 15000).catch(() => {});
    telegramCall('setMyDescription', { description: 'Brainrot Lucky: открывай кейсы, собирай редких брейнротов, играй в апгрейдер, мины, ракету и кубики. Выводи брейнротов в Roblox и лови промокоды в канале. Нажми «Старт», чтобы начать!' }, 15000).catch(() => {});
    telegramStatus = 'connected';
    console.log('Telegram webhook cleared; long polling is ready. Mini App: ' + miniUrl());
  } catch (e) {
    telegramStatus = 'error';
    console.error('Telegram startup check failed (getMe/webhook): ' + e.message);
    if (/401|Unauthorized|token/i.test(e.message)) return;
  }
  while (true) {
    try {
      const updates = await telegramCall('getUpdates', { offset, timeout: 25, allowed_updates: ['message', 'callback_query', 'pre_checkout_query'] }, 35000);
      telegramStatus = 'connected';
      for (const update of updates || []) if (update.pre_checkout_query) handlePreCheckout(update.pre_checkout_query).catch(e => console.error('Pre-checkout error: ' + e.message));   // отвечаем сразу, не дожидаясь остальных апдейтов
      for (const update of updates || []) {
        offset = Math.max(offset, Number(update.update_id || 0) + 1);
        if (update.pre_checkout_query) continue;
        try { if (update.callback_query) await handleCallback(update.callback_query); else await handleBotUpdate(update); } catch (e) { console.error('Telegram update handler error:', e.message); }
      }
    } catch (e) {
      telegramStatus = 'error';
      console.error('Telegram polling error (if bot is silent, check BOT_TOKEN and ensure only one bot instance is running):', e.message);
      await new Promise(resolve => setTimeout(resolve, 5000));
    }
  }
}

const h = s => String(s).replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));

function checkInitData(raw) {
  if (!BOT_TOKEN || !raw) return null;
  const p = new URLSearchParams(raw), hash = p.get('hash'); if (!hash) return null;
  p.delete('hash');
  const str = [...p.entries()].map(([k, v]) => k + '=' + v).sort().join('\n');
  const secret = crypto.createHmac('sha256', 'WebAppData').update(BOT_TOKEN).digest();
  const calc = crypto.createHmac('sha256', secret).update(str).digest('hex');
  let ok = false;
  try { ok = crypto.timingSafeEqual(Buffer.from(calc, 'hex'), Buffer.from(hash, 'hex')); } catch (e) {}
  if (!ok) return null;
  const authDate = +(p.get('auth_date') || 0);
  const age = Date.now() / 1000 - authDate;
  if (!authDate || age > 86400 || age < -60) return null;
  try { return JSON.parse(p.get('user')); } catch (e) { return null; }
}
function authUser(req) {
  const init = req.headers['x-init-data'];
  let u = checkInitData(init);
  if (!u && ALLOW_DEV) {
    const d = String(req.headers['x-dev-user'] || '').trim().replace(/^@/, '');
    if (/^[\w.-]{2,32}$/.test(d)) u = { id: 'dev_' + d.toLowerCase(), username: d, first_name: d };
  }
  if (!u) return null;
  const id = String(u.id);
  const isNewPlayer = !DB.users[id];
  const rec = DB.users[id] = Object.assign(DB.users[id] || {}, {
    id, username: u.username || '', name: u.first_name || u.username || 'Игрок', photo: u.photo_url || '', seen: Date.now() });
  if (!rec.chatId && /^\d+$/.test(id)) rec.chatId = Number(id);   // в личке с ботом chat_id равен id пользователя, писать боту первым не обязательно
  rec.owner = rec.username.toLowerCase() === OWNER;
  rec.op = rec.owner || !!rec.username && (DB.ops || []).includes(rec.username.toLowerCase());
  if ((rec.owner || rec.op) && DB.outbox.length && Date.now() - (rec.flushT || 0) > 60000) { rec.flushT = Date.now(); kickOutbox(); }   // владелец/оператор в сети: досылаем накопившееся
  if (isNewPlayer && !rec.owner && !id.startsWith('dev_')) alertOwner('newplayer', `👤 <b>Новый игрок</b>: ${rec.username ? '@' + h(rec.username) : h(rec.name)}\nВсего игроков: ${Object.keys(DB.users).length}`);
  return rec;
}

/* ---------- депозиты и выводы игроков в BG ---------- */
function userStats() {
  const m = {};
  DB.reqs.forEach(r => {
    if (r.status !== 'done') return;
    const x = m[r.userId] || (m[r.userId] = { dep: 0, wd: 0 });
    if (r.type === 'deposit') x.dep += itemPrice(r.item); else if (r.type === 'withdraw') x.wd += itemPrice(r.item);
  });
  DB.pays.forEach(p => { if (p.status !== 'paid') return; (m[p.userId] || (m[p.userId] = { dep: 0, wd: 0 })).dep += Number(p.coins) || 0; });   // Stars тоже считаются депозитом
  return m;
}
const userDep = id => (userStats()[id] || { dep: 0 }).dep;
function wdGate(me) { const dep = userDep(me.id); return { dep, need: WD_MIN_DEP, ok: !!me.owner || dep >= WD_MIN_DEP }; }

/* ---------- заявки ---------- */
function tick() {
  const now = Date.now();
  DB.reqs.forEach(r => {
    if (r.status === 'accepted' && r.deadline < now) { r.status = 'expired'; r.doneAt = now; save(); notifyUser(r, 'expired'); }
  });
}
setInterval(tick, 5000);

const TYPE = { withdraw: 'Вывод', deposit: 'Brainrot Pay' };
function notifyUser(r, what) {
  const wd = r.type === 'withdraw', t = wd ? 'Вывод' : 'Пополнение', ic = wd ? '📤' : '📥', nm = '<b>' + h(r.item) + '</b>';
  const head = (e, ttl) => e + ' <b>' + ttl + '</b>  <code>№' + r.id + '</code>\n' + LINE + '\n' + ic + ' ' + t + ': ' + nm + '\n';
  if (what === 'accepted') {
    const on = opRoblox(r);
    tgSend(r.userId, head('✅', 'Заявка принята') + '\n<blockquote>⏱ У тебя <b>5 минут</b>: '
      + (wd ? 'зайди в игру и прими трейд от оператора.' : 'отправь трейд оператору.') + '</blockquote>\n'
      + '🎮 Твой ник в Roblox: <b>' + h(r.roblox) + '</b>' + (on ? '\n🛠 Ник оператора: <b>' + h(on) + '</b>' : ''));
  } else if (what === 'done') {
    tgSend(r.userId, head('🎉', wd ? 'Вывод завершён' : 'Пополнение зачислено') + '\n' + (wd ? 'Брейнрот у тебя в Roblox. Приятной игры!' : 'Монеты зачислятся на баланс, когда откроешь игру. Удачи в кейсах! 🍀'));
  } else if (what === 'rejected') {
    tgSend(r.userId, head('❌', 'Заявка отклонена') + (wd ? '\nБрейнрот вернулся в инвентарь.' : ''));
  } else if (what === 'called') {
    const on = opRoblox(r);
    tgSend(r.userId, head('🔔', 'Заходи в игру!') + '\n<blockquote>⏱ У тебя <b>5 минут</b>: зайди в игру и прими трейд от оператора. Отменить вывод уже нельзя.</blockquote>\n'
      + '🎮 Твой ник в Roblox: <b>' + h(r.roblox) + '</b>' + (on ? '\n🛠 Ник оператора: <b>' + h(on) + '</b>' : ''));
  } else if (what === 'oos') {
    tgSend(r.userId, head('⚠️', 'Нет в наличии') + '\n<blockquote>Заявка остаётся в очереди, оператор примет её, когда брейнрот появится. Если не хочешь ждать, отмени заявку в игре.</blockquote>');
  } else if (what === 'instock') {
    tgSend(r.userId, head('✅', 'Снова в наличии') + '\nСкоро заявку примут.');
  } else if (what === 'expired') {
    tgSend(r.userId, head('⌛', 'Время вышло') + (wd ? '\nБрейнрот вернулся в инвентарь.' : ''));
  }
}
function opChatIds() {
  const ops = operators(), set = new Set();
  Object.values(DB.users).forEach(u => {
    const un = String(u.username || '').toLowerCase();
    if (!(u.owner || u.op || (un && ops.includes(un)))) return;
    const cid = u.chatId || (/^\d+$/.test(String(u.id)) ? Number(u.id) : 0);
    if (cid) set.add(cid);
  });
  EXTRA_OP_CHATS.forEach(c => set.add(c));
  if (OWNER_CHAT_ID) set.add(OWNER_CHAT_ID);
  return Array.from(set);
}
function ownerChatIds() {
  const set = new Set();
  Object.values(DB.users).forEach(u => { if (!u.owner) return; const cid = u.chatId || (/^\d+$/.test(String(u.id)) ? Number(u.id) : 0); if (cid) set.add(cid); });
  if (OWNER_CHAT_ID) set.add(OWNER_CHAT_ID);
  return Array.from(set);
}
function alertOwner(kind, text) {
  if (!alertOn(kind)) return;
  queueAdmin('owner', text);
}
function whoReq(r) { return r.username ? '@' + h(r.username) : h(r.name); }
function queueLine() {
  const p = DB.reqs.filter(r => r.status === 'pending' || r.status === 'accepted');
  return '📊 В очереди: выводов ' + p.filter(r => r.type === 'withdraw').length + ', депозитов ' + p.filter(r => r.type === 'deposit').length;
}
function notifyOpsCancel(r) {
  if (!alertOn('cancel')) return;
  const wd = r.type === 'withdraw';
  queueAdmin('ops', `↩️ <b>Заявка отменена</b>  <code>№${r.id}</code>\n${LINE}\n${wd ? '📤 Вывод' : '📥 Депозит'}: <b>${h(r.item)}</b>\n👤 Игрок: ${whoReq(r)}\n\n${queueLine()}`);
}
function alertStatus(r, what, me) {
  if (!me || me.owner) return;
  const act = { accepted: '✅ принял', done: '🎉 завершил', rejected: '❌ отклонил' }[what];
  if (!act) return;
  alertOwner('status', `🔧 <b>Оператор @${h(me.username || me.id)} ${act}</b>\n${LINE}\n${r.type === 'withdraw' ? '📤 Вывод' : '📥 Депозит'} <code>№${r.id}</code>: <b>${h(r.item)}</b>\n👤 Игрок: ${whoReq(r)}\n\n${queueLine()}`);
}
function notifyOps(r) {
  if (!alertOn(r.type)) return;
  if (!opChatIds().length) console.warn('No operator chats known yet: message is queued and will be sent when the owner/operator opens the game or sends /start (or set OWNER_CHAT_ID / TG_OPS_CHAT_IDS)');
  const text = `${r.type === 'withdraw' ? '📤 <b>Новый вывод' : '📥 <b>Новый депозит'}</b>  <code>№${r.id}</code>\n${LINE}\n${r.kind === 'gear' ? '⚙️ Гир' : '🧠 Брейнрот'}: <b>${h(r.item)}</b>\n👤 Игрок: ${whoReq(r)}\n🎮 Ник в Roblox: <b>${h(r.roblox)}</b>${r.schedAt ? '\n🗓 Выдать: <b>' + mskStr(r.schedAt) + '</b>' : ''}\n\n${queueLine()}\n\n<blockquote>Открой игру → Админка → Выводы, чтобы вызвать игрока.</blockquote>`;
  queueAdmin('ops', text);
}

const pub = r => ({ id: r.id, type: r.type, kind: r.kind || 'brainrot', item: r.item, roblox: r.roblox, ref: r.ref, status: r.status, createdAt: r.createdAt, promo: r.promo || '', pct: r.pct || 0, bonus: r.bonus || 0,
  acceptedAt: r.acceptedAt || 0, deadline: r.deadline || 0, doneAt: r.doneAt || 0, acked: !!r.acked,
  oos: !!r.oos && (r.status === 'pending' || r.status === 'accepted'), schedAt: r.schedAt || 0, called: !!r.called, cr: r.cr || 0, opNick: r.status === 'accepted' || r.status === 'expired' ? opRoblox(r) : '' });
const opView = (r, st) => Object.assign(pub(r), { dep: ((st || userStats())[r.userId] || {}).dep || 0, wd: ((st || userStats())[r.userId] || {}).wd || 0, userId: r.userId, username: r.username, name: r.name, by: r.by || '', byRoblox: opRoblox(r) });
/* ---------- HTTP ---------- */
function send(res, code, obj) {
  const b = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(b);
}
function readBody(req, max) {
  return new Promise(ok => {
    let s = ''; req.on('data', c => { s += c; if (s.length > (max || 20000)) req.destroy(); });
    req.on('end', () => { try { ok(JSON.parse(s || '{}')); } catch (e) { ok({}); } });
  });
}
const cleanNick = s => String(s || '').trim();
const okRoblox = s => /^[A-Za-z0-9_]{3,20}$/.test(s);

async function api(req, res, url) {
  tick();
  if (url.pathname === '/api/health') return send(res, 200, { ok: true, app: 'Brainrot Lucky', tokenConfigured: !!BOT_TOKEN, telegram: telegramStatus, botUsername: telegramUsername || null, owner: OWNER });
  if (url.pathname === '/api/rules') return send(res, 200, { rules: String((DB.cfg && DB.cfg.rules) || RULES_DEFAULT) });
  const me = authUser(req);
  if (!me) return send(res, 401, { error: 'auth' });
  const route = url.pathname.slice(5);
  const b = req.method === 'POST' ? await readBody(req, route === 'state' ? 700000 : 20000) : {};

  if (route === 'auth') return send(res, 200, { bot: BOT_USERNAME, busy: publicBusy(), me: { id: me.id, username: me.username, name: me.name, photo: me.photo }, op: me.op, owner: me.owner, perms: publicPerms(me), creator: !!creatorOf(me), ops: operators(), banned: isBannedUser(me), locks: publicLocks(), theme: publicTheme(), fdb: !!me.fdb, feat: publicFeat(), dep: wdGate(me).dep, depNeed: WD_MIN_DEP, now: Date.now(), stars: starsCfg() });
  if (isBannedUser(me)) return send(res, 403, { error: 'Аккаунт заблокирован', banned: true });

  /* ----- баны игроков: владелец и операторы ----- */
  if (route === 'admin/bans') {
    if (!me.op) return send(res, 403, { error: 'Нет доступа' });
    return send(res, 200, { bans: DB.bans.map(x => x.name) });
  }
  if (route === 'admin/ban') {
    if (!me.op) return send(res, 403, { error: 'Нет доступа' });
    const raw = String(b.user || '').trim().replace(/^@/, '').toLowerCase();
    if (!/^[a-z0-9_]{3,32}$/.test(raw)) return send(res, 400, { error: 'Укажи Telegram username или ID игрока' });
    const target = Object.values(DB.users).find(x => String(x.id) === raw || String(x.username || '').toLowerCase() === raw);
    if (b.action === 'add') {
      if (raw === OWNER || (DB.ops || []).includes(raw) || (target && (target.owner || target.op))) return send(res, 400, { error: 'Владельца и операторов банить нельзя' });
      const keys = Array.from(new Set([raw].concat(target ? [String(target.id), String(target.username || '').toLowerCase()] : []).filter(Boolean)));
      if (!DB.bans.some(x => x.keys.includes(raw))) DB.bans.push({ name: target && target.username ? target.username.toLowerCase() : raw, keys, at: Date.now(), by: me.username || me.id });
    } else if (b.action === 'remove') {
      DB.bans = DB.bans.filter(x => !x.keys.includes(raw) && x.name !== raw);
    } else return send(res, 400, { error: 'action: add/remove' });
    save(); return send(res, 200, { bans: DB.bans.map(x => x.name) });
  }


  /* ----- операторы: список, добавление и удаление (только владелец) ----- */
  if (route === 'admin/ops') {
    if (!isOwner(me)) return send(res, 403, { error: 'Только владелец' });
    const opsList = () => (DB.ops || []).map(n => { const u = findUser(n); return { name: n, fixed: INITIAL_OPS.includes(n) || n in DEFAULT_OPS, known: !!u, seen: u ? u.seen || 0 : 0 }; });
    if (b.action === 'add') {
      const name = normUser(b.user);
      if (!/^[a-z0-9_]{3,32}$/.test(name)) return send(res, 400, { error: 'Укажи Telegram username оператора (без @)' });
      if (name === OWNER) return send(res, 400, { error: 'Владелец и так имеет все права' });
      if (isBannedUser({ id: '', username: name })) return send(res, 400, { error: 'Игрок в бане: сначала разбань его' });
      if (!DB.ops.includes(name)) DB.ops.push(name);
      const u = findUser(name); if (u) u.op = true;
      save();
      console.log('Operator @' + name + ' added by @' + (me.username || me.id));
      if (u && u.chatId) tgSend(u.chatId, '🛠 <b>Тебя назначили оператором</b>\nОткрой игру: в профиле появится панель заявок на вывод и пополнение.').catch(() => {});
      return send(res, 200, { ok: true, ops: opsList() });
    }
    if (b.action === 'remove') {
      const name = normUser(b.user);
      if (INITIAL_OPS.includes(name) || name in DEFAULT_OPS) return send(res, 400, { error: 'Этот оператор задан в переменной OPS на хостинге: убери его оттуда и перезапусти сервер' });
      DB.ops = DB.ops.filter(x => x !== name);
      const u = findUser(name); if (u && !u.owner) u.op = false;
      save();
      console.log('Operator @' + name + ' removed by @' + (me.username || me.id));
      return send(res, 200, { ok: true, ops: opsList() });
    }
    return send(res, 200, { ops: opsList() });
  }

  /* ----- реферальные ссылки: владелец выдаёт игроку личную ссылку, игрок раздаёт её друзьям ----- */
  if (route === 'admin/refs') {
    if (!isOwner(me)) return send(res, 403, { error: 'Только владелец' });
    const users = Object.values(DB.users);
    const refsList = () => Object.values(DB.refs).sort((a, b2) => (b2.createdAt || 0) - (a.createdAt || 0)).map(r => ({ code: r.code, url: refUrl(r.code), userId: r.userId, username: r.username || '', name: r.name || '', createdAt: r.createdAt || 0, invited: users.filter(x => x.refCode === r.code).length }));
    if (b.action === 'create') {
      const raw = normUser(b.user);
      if (!/^[a-z0-9_]{3,32}$/.test(raw)) return send(res, 400, { error: 'Укажи Telegram username или ID игрока' });
      const target = findUser(raw);
      if (!target) return send(res, 404, { error: 'Игрок не найден: он ещё не заходил в игру' });
      if (Object.values(DB.refs).filter(r => r.userId === target.id).length >= 10) return send(res, 400, { error: 'У игрока уже 10 ссылок, удали ненужные' });
      let code = String(b.code || '').trim();
      if (!code) { code = String(target.username || '').replace(/[^A-Za-z0-9_]/g, '').slice(0, 24); if (code.length < 3 || /^\d+$/.test(code)) code = 'p' + crypto.randomBytes(3).toString('hex'); if (DB.refs[code.toLowerCase()]) code += crypto.randomBytes(2).toString('hex'); }
      if (!REF_CODE_RE.test(code)) return send(res, 400, { error: 'Код ссылки: 3–24 символа, латиница, цифры и _' });
      if (/^\d+$/.test(code)) return send(res, 400, { error: 'Код не может состоять только из цифр' });
      code = code.toLowerCase();
      if (DB.refs[code]) return send(res, 409, { error: 'Такой код уже занят' });
      DB.refs[code] = { code, userId: target.id, username: target.username || '', name: target.name || '', createdAt: Date.now(), createdBy: me.username || me.id };
      save();
      console.log('Referral link ' + code + ' created for ' + (target.username ? '@' + target.username : target.id) + ' by @' + (me.username || me.id));
      if (target.chatId) tgSend(target.chatId, '🔗 <b>Тебе выдали личную реферальную ссылку</b>\n<code>' + h(refUrl(code)) + '</code>\n\n<blockquote>Раздавай её друзьям: каждый, кто впервые запустит бота по ссылке, засчитается тебе. Статистика есть в игре: Профиль → Рефералы.</blockquote>').catch(() => {});
      return send(res, 200, { ok: true, refs: refsList() });
    }
    if (b.action === 'remove') {
      const code = String(b.code || '').trim().toLowerCase();
      if (!DB.refs[code]) return send(res, 404, { error: 'Такой ссылки нет' });
      delete DB.refs[code]; save();
      return send(res, 200, { ok: true, refs: refsList() });
    }
    return send(res, 200, { refs: refsList() });
  }

  /* ----- мои реферальные ссылки и приглашённые (любой игрок) ----- */
  if (route === 'ref/my') {
    const users = Object.values(DB.users);
    const mine = users.filter(x => x.refBy === me.id);
    const links = [{ code: String(me.id), url: refUrl(me.id), invited: mine.filter(x => x.refCode === String(me.id)).length, main: true }]
      .concat(Object.values(DB.refs).filter(r => r.userId === me.id).map(r => ({ code: r.code, url: refUrl(r.code), invited: users.filter(x => x.refCode === r.code).length, main: false })));
    return send(res, 200, { links, total: mine.length, recent: mine.sort((a, b2) => (b2.refAt || 0) - (a.refAt || 0)).slice(0, 15).map(x => ({ name: x.username ? '@' + x.username : x.name || 'Игрок', at: x.refAt || 0 })) });
  }

  /* ----- рассылка сообщения всем игрокам через бота (только владелец) ----- */
  if (route === 'admin/broadcast') {
    if (!isOwner(me)) return send(res, 403, { error: 'Только владелец' });
    if (req.method !== 'POST') return send(res, 200, { last: DB.bcast || null });
    if (!BOT_TOKEN) return send(res, 400, { error: 'На хостинге не задан BOT_TOKEN' });
    const text = String(b.text || '').trim().slice(0, 1500);
    if (!text) return send(res, 400, { error: 'Напиши текст сообщения' });
    const body = '📢 <b>Brainrot Lucky</b>\n\n' + h(text);
    if (b.test) {
      const cid = me.chatId || (/^\d+$/.test(String(me.id)) ? Number(me.id) : 0);
      const ok = cid ? await tgSend(cid, body) : false;
      return send(res, 200, ok ? { ok: true, test: true } : { error: 'Не удалось отправить тест: открой бота и нажми /start' });
    }
    if (DB.bcast && !DB.bcast.done) return send(res, 409, { error: 'Предыдущая рассылка ещё идёт' });
    const targets = Object.values(DB.users).filter(u => u.chatId && !isBannedUser(u));
    const job = DB.bcast = { at: Date.now(), by: me.username || me.id, total: targets.length, sent: 0, failed: 0, done: false };
    save();
    console.log('Broadcast started by @' + (me.username || me.id) + ' to ' + targets.length + ' players');
    (async () => {
      for (const u of targets) {
        let ok = false; try { ok = await tgSend(u.chatId, body); } catch (_) {}
        if (ok) job.sent++; else job.failed++;
        await new Promise(r => setTimeout(r, 60));   // не упираемся в лимиты Telegram (около 30 сообщений в секунду)
      }
      job.done = true; save();
      console.log('Broadcast finished: sent ' + job.sent + ', failed ' + job.failed);
    })();
    return send(res, 200, { ok: true, last: job });
  }

  // Блокировка выводов/депозитов: только владелец. kind: deposits | withdrawals | all; on: true/false; minutes: 0 = до ручного снятия.
  if (route === 'admin/locks') {
    if (!can(me, 'locks')) return send(res, 403, { error: 'Нет доступа' });
    if (req.method !== 'POST') return send(res, 200, { locks: publicLocks() });
    const kinds = b.kind === 'all' ? ['deposits', 'withdrawals'] : (b.kind === 'deposits' || b.kind === 'withdrawals' || b.kind === 'maintenance') ? [b.kind] : null;
    if (!kinds) return send(res, 400, { error: 'kind: deposits / withdrawals / maintenance / all' });
    if (kinds.includes('maintenance') && !isOwner(me)) return send(res, 403, { error: 'Технические работы включает только владелец' });
    const on = !!b.on;
    const minutes = Math.floor(Number(b.minutes) || 0);
    if (on && !(minutes >= 0 && minutes <= 60 * 24 * 30)) return send(res, 400, { error: 'Срок: от 0 до 43 200 минут (0 = до ручного снятия)' });
    const reason = String(b.reason || '').replace(/\s+/g, ' ').trim().slice(0, 120);
    const silent = !!b.silent;
    for (const k of kinds) {
      const was = !!rawLock(k);
      DB.locks[k] = on ? { on: true, until: minutes ? Date.now() + minutes * 60000 : 0, reason, by: me.username || me.id, at: Date.now() }
                       : { on: false, until: 0, reason: '', by: me.username || me.id, at: Date.now() };
      if (!silent && was !== on) lockNotify(k, on, DB.locks[k]);   // пишем в канал только если состояние реально поменялось
    }
    save();
    if (kinds.includes('maintenance')) syncBotMaint();
    console.log('Locks changed by @' + (me.username || me.id) + ': ' + kinds.join(',') + ' -> ' + (on ? 'LOCKED' + (minutes ? ' for ' + minutes + ' min' : ' until manual unlock') : 'unlocked'));
    return send(res, 200, { ok: true, locks: publicLocks() });
  }

  // Server-side promo management and redemption. All code uses are persisted and deduplicated by Telegram user ID.
  if (route === 'giveaway/list') {
    const act = DB.gws.filter(g => g.status === 'active').sort((a, b) => a.endsAt - b.endsAt);
    const done = DB.gws.filter(g => g.status === 'done' && g.winner).sort((a, b) => b.doneAt - a.doneAt).slice(0, 5);
    return send(res, 200, { now: Date.now(), active: act.map(g => gwPub(g, me.id)), done: done.map(g => gwPub(g, me.id)) });
  }
  if (route === 'giveaway/join') {
    if (req.method !== 'POST') return send(res, 405, { error: 'method' });
    const g = DB.gws.find(x => x.id === +b.id);
    if (!g) return send(res, 404, { error: 'Розыгрыш не найден' });
    if (g.status !== 'active' || g.endsAt <= Date.now()) return send(res, 409, { error: 'Розыгрыш уже завершён' });
    if (g.entries[me.id]) return send(res, 200, { ok: true, already: true, count: Object.keys(g.entries).length });
    g.entries[me.id] = { name: String(me.name || me.username || 'Игрок').slice(0, 40), username: me.username || '', t: Date.now() };
    save();
    return send(res, 200, { ok: true, count: Object.keys(g.entries).length });
  }
  if (route === 'giveaway/create') {
    if (!can(me, 'giveaway')) return send(res, 403, { error: 'Нет доступа' });
    if (req.method !== 'POST') return send(res, 405, { error: 'method' });
    const prize = String(b.prize || '').trim().slice(0, 40), minutes = Math.floor(Number(b.minutes)), title = String(b.title || '').trim().slice(0, 60);
    if (!prize) return send(res, 400, { error: 'Выбери брейнрота-приз' });
    if (!(minutes >= 5 && minutes <= 43200)) return send(res, 400, { error: 'Длительность: от 5 минут до 30 дней' });
    if (DB.gws.filter(g => g.status === 'active').length >= GW_MAX_ACTIVE) return send(res, 409, { error: 'Одновременно можно запустить до ' + GW_MAX_ACTIVE + ' розыгрышей' });
    const g = { id: ++DB.gseq, prize, title, createdAt: Date.now(), endsAt: Date.now() + minutes * 60000, status: 'active', entries: {}, winner: null };
    DB.gws.push(g); save();
    const pr = b.noPublish ? null : await channelSend({ text: gwAnnounceText(g), reply_markup: { inline_keyboard: [[{ text: '🎁 Участвовать', style: 'success', url: 'https://t.me/' + BOT_USERNAME }]] } }, 'анонс розыгрыша', false, 'giveaway');
    return send(res, 200, { ok: true, giveaway: gwPub(g, me.id), published: !!(pr && pr.ok), publishError: pr && !pr.ok ? pr.error : '' });
  }
  if (route === 'giveaway/draw' || route === 'giveaway/cancel') {
    if (!can(me, 'giveaway')) return send(res, 403, { error: 'Нет доступа' });
    if (req.method !== 'POST') return send(res, 405, { error: 'method' });
    const g = DB.gws.find(x => x.id === +b.id);
    if (!g || g.status !== 'active') return send(res, 404, { error: 'Активный розыгрыш не найден' });
    if (route === 'giveaway/cancel') { g.status = 'cancelled'; g.doneAt = Date.now(); save(); return send(res, 200, { ok: true }); }
    const r = await gwDraw(g);
    return send(res, 200, { ok: true, winner: r.winner ? { name: r.winner.name, username: r.winner.username } : null });
  }
  /* ----- права оператора (только владелец) ----- */
  if (route === 'admin/opperms') {
    if (!isOwner(me)) return send(res, 403, { error: 'Только владелец' });
    if (req.method === 'POST' && b.reset === true) { OP_PERM_KEYS.forEach(k => { DB.opPerms[k] = true; }); save(); console.log('Operator permissions reset to standard by @' + (me.username || me.id)); }
    else if (req.method === 'POST' && b.only === 'requests') { OP_PERM_KEYS.forEach(k => { DB.opPerms[k] = false; }); save(); console.log('Operator permissions set to requests-only by @' + (me.username || me.id)); }
    else if (req.method === 'POST' && OP_PERM_KEYS.includes(b.key) && typeof b.on === 'boolean') { DB.opPerms[b.key] = b.on; save(); console.log('Operator permission ' + b.key + ' -> ' + b.on + ' by @' + (me.username || me.id)); }
    return send(res, 200, { perms: DB.opPerms });
  }
  /* ----- кабинет креатора (профиль в Mini App) ----- */
  if (route === 'creator/info') {
    if (!creatorOf(me)) return send(res, 403, { error: 'Раздел только для креаторов' });
    return send(res, 200, creatorInfo(me));
  }
  if (route === 'creator/promo') {   // mode: stream (кнопка «Начал стрим») | free (вне стрима, бесплатно) | balance (с баланса креатора)
    if (req.method !== 'POST') return send(res, 405, { error: 'method' });
    if (!creatorOf(me)) return send(res, 403, { error: 'Раздел только для креаторов' });
    if (b.mode === 'stream') {
      const r = makeStreamCode(me, b.reward, b.limit);
      return r.ok ? send(res, 200, Object.assign({ ok: true, mode: 'stream' }, r, { info: creatorInfo(me) })) : send(res, 400, { error: r.error });
    }
    const r = makeCreatorPromo(me, b);
    return r.ok ? send(res, 200, Object.assign({}, r, { info: creatorInfo(me) })) : send(res, 400, { error: r.error });
  }
  if (route === 'creator/toggle') {
    if (req.method !== 'POST') return send(res, 405, { error: 'method' });
    if (!creatorOf(me)) return send(res, 403, { error: 'Раздел только для креаторов' });
    const p = DB.promos[String(b.code || '').trim().toUpperCase()];
    if (!p || p.creator !== lcUn(me)) return send(res, 404, { error: 'Такого кода среди твоих нет' });
    const r = setPromoDisabled(p, !b.active);
    if (r.error) return send(res, 409, { error: r.error });
    if (b.active && creatorCodes(lcUn(me)).filter(x => !x.disabled).length > CREATOR_MAX_ACTIVE) { p.disabled = true; return send(res, 409, { error: 'Одновременно может работать до ' + CREATOR_MAX_ACTIVE + ' кодов' }); }
    save();
    return send(res, 200, { ok: true, code: p.code, active: !p.disabled, refunded: Number(p.refunded) || 0, info: creatorInfo(me) });
  }
  if (route === 'creator/list' || route === 'creator/add' || route === 'creator/del') {   // управление креаторами: владелец и оператор с правом «creators»
    if (!can(me, 'creators')) return send(res, 403, { error: 'Нет доступа' });
    if (route === 'creator/add') {
      const who = cleanUn(b.user);
      if (!/^[a-z0-9_]{3,32}$/.test(who)) return send(res, 400, { error: 'Укажи Telegram username креатора' });
      DB.creators[who] = Object.assign(DB.creators[who] || {}, { username: who, addedAt: (DB.creators[who] || {}).addedAt || Date.now(), by: me.username || me.id }); save();
      const cu = Object.values(DB.users).find(x => x.username && x.username.toLowerCase() === who);
      if (cu && cu.chatId) tgSend(cu.chatId, '⭐ <b>Ты теперь креатор!</b>\nОткрой игру: Профиль → Кабинет креатора. Там можно выдать код на стрим, создать промо вне стрима или с твоего баланса.').catch(() => {});
    }
    if (route === 'creator/del') {
      const who = cleanUn(b.user);
      if (!DB.creators[who]) return send(res, 404, { error: 'Такого креатора нет' });
      delete DB.creators[who]; creatorCodes(who).forEach(p => setPromoDisabled(p, true)); save();
    }
    return send(res, 200, { owner: isOwner(me), creators: Object.values(DB.creators).map(c => { const cs = creatorCodes(c.username); return { name: c.username, codes: cs.length, given: cs.reduce((a, p) => a + Number(p.uses || 0) * Number(p.reward || 0), 0), known: !!Object.values(DB.users).find(x => x.username && x.username.toLowerCase() === c.username), op: (DB.ops || []).includes(c.username), fixed: INITIAL_OPS.includes(c.username) || c.username in DEFAULT_OPS }; }) });
  }
  if (route === 'promo/list') {
    if (!can(me, 'promo')) return send(res, 403, { error: 'Нет доступа' });
    return send(res, 200, { promos: Object.values(DB.promos).sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0)).map(p => ({ code: p.code, kind: p.kind === 'dep' ? 'dep' : 'coin', pct: Number(p.pct) || 0, multi: !!p.multi, creator: p.creator || '', depSum: Number(p.depSum) || 0, bonusSum: Number(p.bonusSum) || 0, reward: p.reward, limit: p.limit, uses: p.uses, remaining: (p.kind === 'dep' && !Number(p.limit)) ? null : Math.max(0, Number(p.limit) - Number(p.uses)), createdAt: p.createdAt, createdBy: p.createdBy, active: !p.disabled, published: Number(p.published) || 0 })) });
  }
  if (route === 'promo/create') {
    if (!can(me, 'promo')) return send(res, 403, { error: 'Нет доступа' });
    if (req.method !== 'POST') return send(res, 405, { error: 'method' });
    const code = String(b.code || '').trim().toUpperCase();
    const isDep = b.kind === 'dep';
    const pct = isDep ? Math.floor(Number(b.pct)) : 0;
    const reward = isDep ? 0 : Math.floor(Number(b.reward));
    const limit = isDep ? Math.max(0, Math.floor(Number(b.limit)) || 0) : Math.floor(Number(b.limit));
    if (!/^[A-Z0-9_]{3,32}$/.test(code)) return send(res, 400, { error: 'Код: 3–32 символа, латиница, цифры или _' });
    if (code in DB.promos) return send(res, 409, { error: 'Такой промокод уже существует' });
    if (isDep && !(pct >= 1 && pct <= 100)) return send(res, 400, { error: 'Бонус к пополнению от 1 до 100 %' });
    if (!isDep && !(reward >= 1 && reward <= 1000000000)) return send(res, 400, { error: 'Награда от 1 до 1 000 000 000 монет' });
    if (!isDep && !isOwner(me) && reward > OP_MAX_REWARD) return send(res, 400, { error: 'Оператор может создавать промокоды максимум на ' + OP_MAX_REWARD.toLocaleString('ru-RU') + ' монет за активацию' });
    if (!(isDep ? (limit >= 0 && limit <= 1000000) : (limit >= 1 && limit <= 1000000))) return send(res, 400, { error: isDep ? 'Лимит активаций: 0 (без лимита) или до 1 000 000' : 'Лимит активаций от 1 до 1 000 000' });
    const skipped = !!b.noPublish;
    if (!isDep && !skipped && reward > CHANNEL_MAX_REWARD) return send(res, 400, { error: 'В канал можно публиковать промокоды максимум на ' + CHANNEL_MAX_REWARD + ' монет. Для большей награды поставь галочку «Не публиковать в канале» и выдай код в личку.' });
    DB.promos[code] = Object.assign({ code, reward, limit, uses: 0, redeemed: {}, createdAt: Date.now(), createdBy: isOwner(me) ? OWNER : String(me.username || me.id).toLowerCase() }, isDep ? { kind: 'dep', pct, multi: !!b.multi } : {});
    save();
    if (!isOwner(me)) alertOwner('promo', '🎟 Оператор @' + h(me.username || me.id) + ' создал промокод <b>' + h(code) + '</b> (' + (isDep ? '+' + pct + '% к пополнению' : '+' + reward.toLocaleString('ru-RU') + ' монет') + ', лимит ' + (limit || '∞') + ')');
    const pubRes = skipped ? null : await publishPromo(DB.promos[code]);
    return send(res, 200, { ok: true, promo: { code, kind: isDep ? 'dep' : 'coin', pct, reward, limit, uses: 0, remaining: limit || null }, published: !!(pubRes && pubRes.ok), skipped, publishError: pubRes && !pubRes.ok ? pubRes.error : '' });
  }
  if (route === 'promo/publish') {
    if (!can(me, 'promo')) return send(res, 403, { error: 'Нет доступа' });
    if (req.method !== 'POST') return send(res, 405, { error: 'method' });
    const promo = DB.promos[String(b.code || '').trim().toUpperCase()];
    if (!promo) return send(res, 404, { error: 'Такого промокода нет' });
    if (promo.disabled) return send(res, 409, { error: 'Промокод отключён, сначала включи его' });
    if (promo.kind !== 'dep' && Number(promo.reward) > CHANNEL_MAX_REWARD) return send(res, 400, { error: 'В канал можно публиковать промокоды максимум на ' + CHANNEL_MAX_REWARD + ' монет. Этот код выдавай в личку.' });
    const r = await publishPromo(promo);
    return r.ok ? send(res, 200, { ok: true }) : send(res, 502, { error: 'Не удалось опубликовать: ' + r.error });
  }
  if (route === 'promo/toggle') {
    if (!can(me, 'promo')) return send(res, 403, { error: 'Нет доступа' });
    if (req.method !== 'POST') return send(res, 405, { error: 'method' });
    const code = String(b.code || '').trim().toUpperCase();
    const promo = DB.promos[code];
    if (!promo) return send(res, 404, { error: 'Такого промокода нет' });
    const tg = setPromoDisabled(promo, !b.active); if (tg.error) return send(res, 409, { error: tg.error }); save();
    return send(res, 200, { ok: true, code, active: !promo.disabled, refunded: promo.refunded || 0 });
  }
  // Ввод промокода прямо в игре. Награда уходит в ту же очередь начислений, что и при вводе в боте.
  if (route === 'promo/redeem') {
    if (req.method !== 'POST') return send(res, 405, { error: 'method' });
    const r = redeemPromo(me, b.code);
    if (!r.ok) return send(res, 400, { error: r.error });
    console.log('Promo ' + r.code + ' redeemed in game by ' + (me.username ? '@' + me.username : me.id));
    return send(res, 200, { ok: true, code: r.code, reward: r.reward });
  }

  // Live drops and online counter used by the game's side rail.
  if (route === 'feed') {
    const recent = DB.drops.filter(d => Date.now() - d.t < 24 * 60 * 60 * 1000).slice(-60).reverse();
    const top = recent.reduce((best, d) => !best || Number(d.v) > Number(best.v) ? d : best, null);
    const online = Object.values(DB.users).filter(u => Date.now() - Number(u.seen || 0) < 120000).length;
    return send(res, 200, { drops: recent, top, online, busy: publicBusy() });
  }
  if (route === 'drop') {
    if (req.method !== 'POST') return send(res, 405, { error: 'method' });
    const items = Array.isArray(b.items) ? b.items.slice(0, 10) : [];
    const saved = [];
    for (const item of items) {
      const name = String(item && item.item || '').trim().slice(0, 40);
      if (!name) continue;
      const value = Math.max(0, Math.min(1e12, Number(item.v) || 0));
      const d = { item: name, v: value, u: me.username ? '@' + me.username : me.name, uid: me.id, t: Date.now() };
      DB.drops.push(d); saved.push(d);
    }
    DB.drops = DB.drops.slice(-300); save();
    return send(res, 200, { ok: true, added: saved.length });
  }

  if (route === 'my') return send(res, 200, { dep: wdGate(me).dep, depNeed: WD_MIN_DEP, reqs: (qm => DB.reqs.filter(r => r.userId === me.id && !(r.acked && Date.now() - (r.doneAt || 0) > 36e5)).slice(-60).map(r => Object.assign(pub(r), qm.get(r.id) || {})))(queueMap()), now: Date.now(), locks: publicLocks(), theme: publicTheme(), fdb: !!me.fdb, feat: publicFeat(), wipe: me.wipe || 0, epoch: DB.epoch || 0, credits: (Array.isArray(me.credits) ? me.credits : []).slice(0, 50).map(c => ({ id: c.id, coins: c.coins, code: c.code, item: c.item, gw: c.gw, dep: c.dep, key: c.key, kind: c.kind, wager: c.wager || 0 })), pays: userPays(me.id), stars: starsCfg() });

  if (route === 'credit/ack') {   // клиент зачислил монеты за промокод из бота
    me.credits = (Array.isArray(me.credits) ? me.credits : []).filter(c => c.id !== +b.id); save();
    return send(res, 200, { ok: 1 });
  }

  if (route === 'stars/invoice') {   // счёт на оплату звёздами: клиент откроет ссылку через WebApp.openInvoice
    if (!BOT_TOKEN) return send(res, 503, { error: 'Оплата звёздами сейчас недоступна' });
    const lk = lockActive('deposits');
    if (lk) return send(res, 423, { error: 'Пополнения временно закрыты' + (lk.reason ? ': ' + lk.reason : ''), locks: publicLocks() });
    if (!/^\d+$/.test(String(me.id))) return send(res, 400, { error: 'Оплата доступна только из Telegram' });
    const stars = Math.floor(Number(b.stars));
    if (!(stars >= STARS_MIN && stars <= STARS_MAX)) return send(res, 400, { error: 'Сумма: от ' + STARS_MIN + ' до ' + STARS_MAX + ' ★' });
    const now = Date.now();
    if (DB.pays.filter(p => p.userId === me.id && p.status === 'invoice' && now - p.createdAt < 10 * 60e3).length >= 5) return send(res, 429, { error: 'Слишком много неоплаченных счетов, подожди несколько минут' });
    const p = { id: ++DB.pseq, userId: me.id, kind: 'stars', stars, coins: stars * STAR_RATE, status: 'invoice', createdAt: now };
    const pc = String(b.promo || '').trim().toUpperCase();
    if (pc) {
      const pp = DB.promos[pc];
      if (!pp || pp.kind !== 'dep') return send(res, 400, { error: 'Такого кода партнёра нет' });
      if (pp.disabled) return send(res, 409, { error: 'Этот код отключён' });
      pp.redeemed = pp.redeemed && typeof pp.redeemed === 'object' ? pp.redeemed : {};
      if (pp.redeemed[me.id] && !pp.multi) return send(res, 409, { error: 'Ты уже использовал этот код' });
      if (Number(pp.limit) > 0 && Number(pp.uses || 0) >= Number(pp.limit)) return send(res, 409, { error: 'Лимит активаций кода исчерпан' });
      p.promo = pp.code; p.pct = Number(pp.pct) || 0;
    }
    p.payload = 'bl' + p.id + '_' + crypto.randomBytes(6).toString('hex');
    try {
      const link = await telegramCall('createInvoiceLink', { title: 'Монеты Brainrot Lucky', description: stars + ' ★ = ' + p.coins + ' игровых монет', payload: p.payload, provider_token: '', currency: 'XTR', prices: [{ label: p.coins + ' монет', amount: stars }] }, 15000);
      DB.pays.push(p); save();
      return send(res, 200, { link, id: p.id, stars, coins: p.coins });
    } catch (e) { console.error('createInvoiceLink failed: ' + e.message); return send(res, 502, { error: 'Не удалось создать счёт: ' + e.message }); }
  }


  /* ----- сохранение прогресса игрока на сервере (вместо localStorage) ----- */
  if (route === 'state') {
    if (req.method !== 'POST') return send(res, 200, { rev: me.state ? me.state.rev : 0, data: me.state ? me.state.data : null, at: me.state ? me.state.at : 0 });
    const d = b.data;
    if (!d || typeof d !== 'object' || Array.isArray(d)) return send(res, 400, { error: 'bad state' });
    const cur = me.state;
    if (cur && cur.data && Number(b.rev) !== cur.rev) return send(res, 409, { conflict: true, rev: cur.rev, data: cur.data });
    const rev = (cur ? cur.rev : 0) + 1;
    me.state = { rev, data: d, at: Date.now() };
    const sm = b.sum && typeof b.sum === 'object' ? b.sum : {};
    me.sum = { bal: Math.max(0, Math.floor(Number(sm.bal) || 0)), invN: Math.max(0, Math.floor(Number(sm.invN) || 0)), invV: Math.max(0, Math.floor(Number(sm.invV) || 0)), cases: Math.max(0, Math.floor(Number(sm.cases) || 0)), ups: Math.max(0, Math.floor(Number(sm.ups) || 0)), wag: Math.max(0, Math.floor(Number(sm.wag) || 0)), at: Date.now() };
    save();
    return send(res, 200, { ok: 1, rev });
  }

  /* ----- предложка и заявки на партнёрство ----- */
  const FB_TYPES = { suggest: 'Предложка', partner: 'Партнёрство' }, FB_ST = { new: 'На рассмотрении', seen: 'Просмотрено', accepted: 'Принято', rejected: 'Отклонено' };
  const fbPub = f => ({ id: f.id, type: f.type, text: f.text, link: f.link || '', audience: f.audience || '', status: f.status, reply: f.reply || '', createdAt: f.createdAt, handledAt: f.handledAt || 0 });
  if (route === 'feedback/my') return send(res, 200, { items: DB.feedback.filter(f => f.userId === me.id).slice(-30).reverse().map(fbPub) });
  if (route === 'feedback/send') {
    const type = b.type === 'partner' ? 'partner' : 'suggest';
    const text = String(b.text || '').trim().slice(0, 1500), link = String(b.link || '').trim().slice(0, 200), audience = String(b.audience || '').trim().slice(0, 60);
    if (text.length < 10) return send(res, 400, { error: 'Опиши подробнее (минимум 10 символов)' });
    if (type === 'partner' && link.length < 3) return send(res, 400, { error: 'Укажи ссылку на свой канал или аккаунт' });
    const now = Date.now(), mine = DB.feedback.filter(f => f.userId === me.id && f.type === type);
    if (type === 'partner' && mine.some(f => f.status === 'new' || f.status === 'seen')) return send(res, 429, { error: 'Твоя прошлая заявка ещё рассматривается' });
    if (mine.filter(f => now - f.createdAt < 864e5).length >= (type === 'partner' ? 1 : 3)) return send(res, 429, { error: type === 'partner' ? 'Заявку можно подавать раз в сутки' : 'Не больше 3 предложений в сутки' });
    const f = { id: ++DB.fseq, type, userId: me.id, username: me.username || '', name: me.name || '', text, link, audience, status: 'new', reply: '', createdAt: now };
    DB.feedback.push(f); if (DB.feedback.length > 3000) DB.feedback.splice(0, DB.feedback.length - 3000);
    save();
    alertOwner('feedback', `${type === 'partner' ? '🤝 <b>Заявка на партнёрство</b>' : '💡 <b>Новое предложение</b>'}  <code>№${f.id}</code>\n${LINE}\n👤 ${whoReq(f)}${link ? '\n🔗 ' + h(link) : ''}${audience ? '\n👥 Аудитория: ' + h(audience) : ''}\n\n${h(text.slice(0, 700))}\n\n<blockquote>Открой игру → Админка → Предложка и партнёры.</blockquote>`);
    return send(res, 200, { ok: true, item: fbPub(f) });
  }

  if (route === 'withdraw' || route === 'pay') {
    const type = route === 'pay' ? 'deposit' : 'withdraw', item = String(b.item || '').trim().slice(0, 40), roblox = cleanNick(b.roblox);
    const lk = lockActive(LOCK_KINDS[type]);
    if (lk) return send(res, 423, { error: (type === 'withdraw' ? 'Выводы' : 'Пополнения') + ' временно закрыты' + (lk.reason ? ': ' + lk.reason : '') + (lk.until ? '. Откроются примерно в ' + new Date(lk.until).toISOString().slice(11, 16) + ' UTC' : ''), locks: publicLocks() });
    if (!item) return send(res, 400, { error: 'Не выбран брейнрот' });
    if (type === 'deposit' && /\bslap\b/i.test(item)) return send(res, 400, { error: 'Slap нельзя депнуть' });
    if (type === 'deposit' && !(itemPrice(item) > 0 && (KINDS[item] === 'brainrot' || KINDS[item] === 'gear'))) return send(res, 400, { error: 'Такого предмета нет в списке' });
    if (!okRoblox(roblox)) return send(res, 400, { error: 'Ник Roblox: 3–20 символов, буквы, цифры, _' });
    const act = DB.reqs.filter(r => r.userId === me.id && (r.status === 'pending' || r.status === 'accepted')).length;
    if (act >= MAX_ACTIVE_PER_USER) return send(res, 429, { error: 'Слишком много активных заявок' });
    if (type === 'withdraw') {
      const ref = String(b.ref || '').slice(0, 40);
      if (!ref) return send(res, 400, { error: 'Нет предмета' });
      if (DB.reqs.some(r => r.type === 'withdraw' && r.ref === ref && (r.status === 'pending' || r.status === 'accepted'))) return send(res, 409, { error: 'Этот брейнрот уже на выводе' });
      const gate = wdGate(me);
      if (!gate.ok) return send(res, 403, { error: 'Для вывода нужен депозит от ' + WD_MIN_DEP + ' BG. Сейчас пополнено: ' + gate.dep + ' BG. Пополни баланс во вкладке «Пополнить»: брейнротами, гирсами или звёздами.', dep: gate.dep, need: WD_MIN_DEP });
    }
    let dpr = null;
    if (type === 'deposit') {
      const pc = String(b.promo || '').trim().toUpperCase(), pp = pc ? DB.promos[pc] : null;
      if (pp && pp.kind === 'dep') {
        pp.redeemed = pp.redeemed && typeof pp.redeemed === 'object' ? pp.redeemed : {};
        if (pp.disabled) return send(res, 409, { error: 'Этот промокод отключён' });
        if (pp.redeemed[me.id] && !pp.multi) return send(res, 409, { error: 'Ты уже использовал этот промокод' });
        if (Number(pp.limit) > 0 && Number(pp.uses || 0) >= Number(pp.limit)) return send(res, 409, { error: 'Лимит активаций промокода исчерпан' });
        if (DB.reqs.some(x => x.userId === me.id && x.promo === pc && (x.status === 'pending' || x.status === 'accepted'))) return send(res, 409, { error: 'Этот промокод уже привязан к твоей активной заявке' });
        dpr = pp;
      }
    }
    const r = { id: ++DB.seq, type, userId: me.id, username: me.username, name: me.name, item, roblox, ref: type === 'withdraw' ? String(b.ref).slice(0, 40) : '',
      status: 'pending', createdAt: Date.now() };
    if (type === 'deposit') r.kind = KINDS[item];
    if (dpr) { r.promo = dpr.code; r.pct = Number(dpr.pct); }
    if (type === 'withdraw') r.schedAt = 0;   // время вывода назначает только оператор
    DB.reqs.push(r); save(); notifyOps(r);
    if (type === 'withdraw') { const wdText = `📤 <b>Заявка на вывод принята</b>  <code>№${r.id}</code>\n${LINE}\n🧠 <b>${h(r.item)}</b>\n\n<blockquote>Оператор сам назначит дату и время вывода (МСК) и пришлёт сообщение сюда.</blockquote>${busyLine()}${busyOn() ? queueLine(r) : ''}`;
      busyOn() ? tgPhoto(r.userId, wdText, 'busy') : tgSend(r.userId, wdText); }
    else if (busyOn()) tgPhoto(r.userId, '📥 <b>Заявка на пополнение принята</b>  <code>№' + r.id + '</code>\n' + LINE + '\n🧾 ' + h(r.item) + busyLine() + queueLine(r), 'busy');
    return send(res, 200, { req: pub(r), promo: dpr ? { code: dpr.code, pct: Number(dpr.pct) } : null });
  }

  if (route === 'cancel') {
    const r = DB.reqs.find(x => x.id === +b.id && x.userId === me.id);
    if (!r || !(r.status === 'pending' || r.status === 'accepted')) return send(res, 400, { error: 'Нельзя отменить' });
    if (r.called) return send(res, 400, { error: 'Тебя уже вызвали на вывод, отменить нельзя. Зайди в игру и прими трейд' });
    r.status = 'cancelled'; r.doneAt = Date.now(); save(); notifyOpsCancel(r);
    return send(res, 200, { req: pub(r) });
  }

  if (route === 'ack') {   // клиент подтверждает, что применил результат (убрал/выдал брейнрота)
    const r = DB.reqs.find(x => x.id === +b.id && x.userId === me.id);
    if (!r) return send(res, 404, { error: 'нет' });
    r.acked = true; save(); return send(res, 200, { ok: 1 });
  }

  /* ----- статистика и полная очистка базы: только владелец ----- */
  if (route === 'admin/alerts') {   // уведомления админу: только владелец; withdraw / deposit / cancel / status / newplayer / promo = true|false
    if (!isOwner(me)) return send(res, 403, { error: 'Только владелец' });
    for (const k of ALERT_KEYS) if (typeof b[k] === 'boolean') DB.alerts[k] = b[k];
    save();
    return send(res, 200, { ok: true, alerts: DB.alerts });
  }
  if (route === 'admin/featured') {   // акция на главной: код с бонусом к пополнению и таймером (только владелец)
    if (!isOwner(me)) return send(res, 403, { error: 'Только владелец' });
    if (req.method !== 'POST') return send(res, 200, { feat: publicFeat() });
    const mins = Math.floor(Number(b.minutes)), code = String(b.code || '').trim().toUpperCase();
    if (!(mins > 0)) { DB.feat = { code: '', until: 0 }; save(); return send(res, 200, { ok: true, feat: null }); }
    const pp = DB.promos[code];
    if (!pp || pp.kind !== 'dep') return send(res, 400, { error: 'Нужен промокод с бонусом к пополнению (% к депу)' });
    if (mins > 43200) return send(res, 400, { error: 'Не больше 30 дней' });
    DB.feat = { code: pp.code, until: Date.now() + mins * 60000 }; save();
    return send(res, 200, { ok: true, feat: publicFeat() });
  }
  if (route === 'admin/miniurl') {   // адрес Mini App для кнопок бота (игроки и админы): только владелец
    if (!isOwner(me)) return send(res, 403, { error: 'Только владелец' });
    if (req.method !== 'POST') return send(res, 200, { url: miniUrl(), def: MINI_APP_DEFAULT, custom: !!DB.miniUrl });
    let u = String(b.url || '').trim().replace(/\/+$/, '');
    if (u && !/^https:\/\/[^\s\/$.?#][^\s]*$/i.test(u)) return send(res, 400, { error: 'Нужна ссылка вида https://...' });
    if (u.length > 300) return send(res, 400, { error: 'Слишком длинная ссылка' });
    if (!u || u === MINI_APP_DEFAULT) delete DB.miniUrl; else DB.miniUrl = u;
    save();
    console.log('Mini App URL changed by @' + (me.username || me.id) + ': ' + miniUrl());
    try { syncBotMaint(true); } catch (e) {}
    return send(res, 200, { ok: true, url: miniUrl(), def: MINI_APP_DEFAULT, custom: !!DB.miniUrl });
  }
  if (route === 'admin/cfg') {   // правила, пополнения и лимиты партнёров (креаторов): только владелец
    if (!isOwner(me)) return send(res, 403, { error: 'Только владелец' });
    if (req.method === 'POST') {
      const n = (v, lo, hi) => { const x = Math.floor(Number(v)); return (v === '' || v === null || !Number.isFinite(x)) ? null : Math.min(hi, Math.max(lo, x)); };
      const lim = { wdMinDep: [0, 1000000], starRate: [1, 1000], starMin: [1, 10000], starMax: [1, 10000], crMaxReward: [1, 1000], crStreamLimit: [1, STREAM_MAX_LIMIT], crFreePerDay: [1, 100], crMaxActive: [1, 100] };
      for (const k of Object.keys(lim)) {
        if (!(k in b)) continue;
        const v = n(b[k], lim[k][0], lim[k][1]);
        if (v === null) continue;
        if (v === CFG_DEF[k]) delete DB.cfg[k]; else DB.cfg[k] = v;
      }
      if ('rules' in b) {
        const rr = String(b.rules || '').replace(/\r/g, '').split('\n').map(x => x.trim()).filter(Boolean).join('\n').slice(0, 3000);
        if (!rr || rr === RULES_DEFAULT) delete DB.cfg.rules; else DB.cfg.rules = rr;
      }
      if (typeof b.covers === 'boolean') { if (b.covers) delete DB.cfg.coverOff; else DB.cfg.coverOff = true; }
      applyCfg(); save();
      console.log('Config changed by @' + (me.username || me.id));
    }
    return send(res, 200, cfgPublic());
  }
  if (route === 'admin/theme') {   // новогоднее оформление: только владелец; ny / snow / garland / event = true|false
    if (!isOwner(me)) return send(res, 403, { error: 'Только владелец' });
    if (req.method !== 'POST') return send(res, 200, { theme: publicTheme() });
    for (const k of ['ny', 'snow', 'garland', 'event']) if (typeof b[k] === 'boolean') DB.theme[k] = b[k];
    save();
    console.log('Theme changed by @' + (me.username || me.id) + ': ' + JSON.stringify(publicTheme()));
    return send(res, 200, { ok: true, theme: publicTheme() });
  }
  if (route === 'admin/stats') {
    if (!can(me, 'stats')) return send(res, 403, { error: 'Нет доступа' });
    const users = Object.values(DB.users), now = Date.now();
    return send(res, 200, {
      players: users.length,
      active24h: users.filter(u => now - (u.seen || 0) < 864e5).length,
      active7d: users.filter(u => now - (u.seen || 0) < 7 * 864e5).length,
      requests: DB.reqs.length, bans: DB.bans.length, promos: Object.keys(DB.promos).length
    });
  }
  if (route === 'admin/wipe-all') {
    if (!isOwner(me)) return send(res, 403, { error: 'Только владелец' });
    if (req.method !== 'POST' || b.confirm !== 'WIPE_ALL') return send(res, 400, { error: 'Нужно подтверждение' });
    const before = Object.keys(DB.users).length, keep = {};
    // Владелец и операторы остаются (нужны их чаты для уведомлений), остальные игроки удаляются.
    Object.values(DB.users).forEach(u => { if (u.owner || u.op) keep[u.id] = { id: u.id, username: u.username, name: u.name, photo: u.photo || '', chatId: u.chatId, seen: u.seen, owner: !!u.owner, op: !!u.op }; });
    DB.users = keep; DB.reqs = []; DB.drops = [];
    DB.epoch = Date.now();   // клиенты увидят новую эпоху и обнулят баланс, инвентарь и статистику на своих устройствах
    save();
    console.log('FULL DATABASE WIPE by ' + (me.username || me.id) + ': removed ' + (before - Object.keys(keep).length) + ' players');
    return send(res, 200, { ok: true, removed: before - Object.keys(keep).length });
  }

  /* ----- очистка игрока (баланс, инвентарь, статистика и всё остальное): только владелец ----- */
  if (route === 'admin/wipe') {
    if (!isOwner(me)) return send(res, 403, { error: 'Только владелец' });
    const raw = String(b.user || '').trim().replace(/^@/, '').toLowerCase();
    if (!/^[a-z0-9_]{3,32}$/.test(raw)) return send(res, 400, { error: 'Укажи Telegram username или ID игрока' });
    const target = Object.values(DB.users).find(x => String(x.id) === raw || String(x.username || '').toLowerCase() === raw);
    if (!target) return send(res, 404, { error: 'Игрок не найден: он ещё не заходил в игру' });
    if (target.owner) return send(res, 400, { error: 'Владельца очистить нельзя' });
    const now = Date.now();
    DB.reqs.forEach(r => {
      if (r.userId !== target.id) return;
      if (r.status === 'pending' || r.status === 'accepted') { r.status = 'cancelled'; r.doneAt = now; }
      r.acked = true;   // игрок больше не применяет результаты старых заявок (вывод/пополнение)
    });
    target.credits = [];   // не зачисляем монеты за промокоды из бота, ожидавшие в очереди
    target.wipe = ++DB.cseq; target.state = null; target.sum = null;
    save();
    console.log('Wipe of ' + (target.username ? '@' + target.username : target.id) + ' requested by ' + (me.username || me.id));
    return send(res, 200, { ok: true, name: target.username || target.id });
  }
  if (route === 'wipe/ack') {   // клиент применил очистку
    if (me.wipe && me.wipe === +b.id) { me.wipe = 0; save(); }
    return send(res, 200, { ok: 1 });
  }

  /* ----- операторы ----- */
  if (route.startsWith('ops/')) {
    if (!me.op) return send(res, 403, { error: 'Нет доступа' });
    if (route === 'ops/busy') {   // загруженный режим: любой оператор включает и выключает
      if (req.method === 'POST') {
        const on = !!b.on, eta = Math.min(720, Math.max(5, Math.floor(Number(b.eta)) || 30));
        DB.busy = { on, eta, until: on ? Date.now() + BUSY_MAX_MS : 0, by: me.username || String(me.id), at: Date.now() };
        save();
        console.log('Busy mode ' + (on ? 'ON (' + eta + ' min)' : 'OFF') + ' by @' + (me.username || me.id));
        try { queueAdmin('ops', (on ? '⏳ <b>Включён загруженный режим</b>' : '✅ <b>Загруженный режим выключен</b>') + '\n' + LINE + '\nОператор: ' + h(me.username ? '@' + me.username : String(me.id)) + (on ? '\nИгрокам: ответ до ' + eta + ' мин. Выключится сам через 6 ч.' : '')); } catch (e) {}
      }
      return send(res, 200, publicBusy());
    }
    if (route === 'ops/notify-test') {   // проверка: дойдёт ли уведомление этому оператору
      if (!BOT_TOKEN) return send(res, 200, { ok: false, error: 'На хостинге не задан BOT_TOKEN' });
      const cid = me.chatId || (/^\d+$/.test(String(me.id)) ? Number(me.id) : 0);
      const ok = cid ? await tgSend(cid, '🔔 Тест уведомлений: сюда будут приходить новые заявки на вывод.') : false;
      return send(res, 200, ok ? { ok: true, targets: opChatIds().length } : { ok: false, error: /can't initiate|blocked|chat not found|forbidden/i.test(lastTgError) ? 'Telegram не даёт боту писать тебе: открой @BrainrotLuckybot и нажми /start' : (lastTgError || 'Не удалось отправить') });
    }
    if (route === 'ops/report') {   // отчёт владельцу: выводы и депозиты за выбранное время (оператор видит свои, владелец все)
      const hrs = Math.floor(Number(b.hours));
      if (!(hrs >= 1 && hrs <= 720)) return send(res, 400, { error: 'Время от 1 до 720 часов' });
      const since = Date.now() - hrs * 3600000, mine = !isOwner(me), who = me.username || '';
      const tOf = r => r.doneAt || r.acceptedAt || r.createdAt || 0;
      const l = DB.reqs.filter(r => r.status !== 'pending' && tOf(r) >= since && (!mine || (r.by || '') === who)).sort((x, y) => tOf(x) - tOf(y));
      if (!l.length) return send(res, 409, { error: 'За это время обработанных заявок нет' });
      const msk = t => { const d = new Date(t + 3 * 3600000).toISOString(); return d.slice(8, 10) + '.' + d.slice(5, 7) + ' ' + d.slice(11, 16); };
      const per = hrs % 24 === 0 ? (hrs / 24) + ' дн' : hrs + ' ч';
      const dep = l.filter(r => r.type === 'deposit'), wd = l.filter(r => r.type === 'withdraw');
      const done = a => a.filter(r => r.status === 'done'), val = a => a.reduce((s, r) => s + itemPrice(r.item), 0);
      const head = '📤 <b>Отчёт' + (mine ? ' оператора @' + h(who) : ' владельца') + ' за ' + per + '</b>\n' + LINE + '\n'
        + '💸 Выводы: завершено <b>' + done(wd).length + '</b> на <b>' + val(done(wd)).toLocaleString('ru-RU') + '</b>, всего заявок ' + wd.length + '\n'
        + '📥 Депозиты: завершено <b>' + done(dep).length + '</b> на <b>' + val(done(dep)).toLocaleString('ru-RU') + '</b>, всего заявок ' + dep.length + '\n'
        + '<i>Время по МСК, до ' + msk(Date.now()) + '</i>\n\n';
      const lines = l.map(r => msk(tOf(r)) + ' · №' + r.id + ' · ' + (r.type === 'withdraw' ? 'вывод ' : 'депозит ') + h(r.item) + ' · ' + (r.username ? '@' + h(r.username) : h(r.name || r.userId)) + ' · ' + (ST_LABEL[r.status] || r.status));
      const chunks = []; let cur = head;
      for (const ln of lines) { if (cur.length + ln.length > 3700) { chunks.push(cur); cur = ''; } cur += ln + '\n'; }
      chunks.push(cur);
      chunks.slice(0, 6).forEach(c => queueAdmin('owner', c));
      return send(res, 200, { ok: true, count: l.length });
    }
    if (route === 'ops/board') {   // всё для новой админки: активные выводы и пополнения вместе со статистикой игроков в BG
      const st = userStats();
      const reqs = DB.reqs.filter(r => !r.hidden && (r.status === 'pending' || r.status === 'accepted' || r.status === 'expired')).slice(-1500)
        .map(r => Object.assign(opView(r), { v: itemPrice(r.item), dep: (st[r.userId] || {}).dep || 0, wd: (st[r.userId] || {}).wd || 0 }));
      return send(res, 200, { reqs, now: Date.now(), depNeed: WD_MIN_DEP });
    }
    if (route === 'ops/feedback' || route === 'ops/feedback/set') { if (!isOwner(me)) return send(res, 403, { error: 'Только владелец' }); }
    if (route === 'ops/feedback') {
      const items = DB.feedback.slice(-300).reverse().map(f => Object.assign(fbPub(f), { userId: f.userId, username: f.username, name: f.name, by: f.by || '' }));
      return send(res, 200, { items, news: DB.feedback.filter(f => f.status === 'new').length });
    }
    if (route === 'ops/feedback/set') {
      const f = DB.feedback.find(x => x.id === +b.id);
      if (!f) return send(res, 404, { error: 'Не найдено' });
      if (!FB_ST[b.status]) return send(res, 400, { error: 'Неверный статус' });
      f.status = b.status; f.reply = String(b.reply || '').trim().slice(0, 500); f.by = me.username || String(me.id); f.handledAt = Date.now(); save();
      const u = DB.users[f.userId], cid = u && (u.chatId || (/^\d+$/.test(String(u.id)) ? Number(u.id) : 0));
      if (cid && (b.status === 'accepted' || b.status === 'rejected')) tgSend(cid, `${f.type === 'partner' ? '🤝 Заявка на партнёрство' : '💡 Твоё предложение'} <code>№${f.id}</code>: <b>${FB_ST[f.status]}</b>${f.reply ? '\n\n' + h(f.reply) : ''}`);
      return send(res, 200, { ok: true });
    }
    if (route === 'ops/player') {   // история игрока: депозиты, выводы, заявки, сводка
      const raw = String(b.id || b.user || '').trim().replace(/^@/, '').toLowerCase();
      const u = Object.values(DB.users).find(x => String(x.id) === raw || String(x.username || '').toLowerCase() === raw);
      if (!u) return send(res, 404, { error: 'Игрок не найден' });
      const rq = DB.reqs.filter(r => r.userId === u.id).slice(-200).reverse();
      const row = r => ({ id: r.id, type: r.type, item: r.item, v: itemPrice(r.item), status: r.status, at: r.doneAt || r.acceptedAt || r.createdAt, roblox: r.roblox || '', by: r.by || '' });
      const depDone = rq.filter(r => r.type === 'deposit' && r.status === 'done'), wdDone = rq.filter(r => r.type === 'withdraw' && r.status === 'done');
      const stars = DB.pays.filter(p => p.userId === u.id && p.status === 'paid').slice(-100).reverse().map(p => ({ id: p.id, stars: p.stars, coins: p.coins, at: p.paidAt || p.createdAt }));
      const promos = Object.values(DB.promos).filter(p => p.redeemed && p.redeemed[u.id]).map(p => ({ code: p.code, reward: p.reward }));
      const sumv = a => a.reduce((s, r) => s + itemPrice(r.item), 0);
      const starsCoins = stars.reduce((s, p) => s + (Number(p.coins) || 0), 0);
      return send(res, 200, {
        user: { id: u.id, username: u.username || '', name: u.name || '', seen: u.seen || 0, banned: isBannedUser(u), op: !!(u.owner || u.op) },
        sum: u.sum || null,
        dep: { total: sumv(depDone) + starsCoins, items: sumv(depDone), itemsN: depDone.length, stars: starsCoins, starsN: stars.length, starsRaw: stars.reduce((s, p) => s + (Number(p.stars) || 0), 0) },
        wd: { total: sumv(wdDone), n: wdDone.length },
        deposits: depDone.slice(0, 60).map(row), withdrawals: wdDone.slice(0, 60).map(row), starsList: stars.slice(0, 40), promos,
        recent: rq.slice(0, 40).map(row),
        feedback: !isOwner(me) ? [] : DB.feedback.filter(f => f.userId === u.id).slice(-10).reverse().map(fbPub)
      });
    }
    if (route === 'ops/players') {
      if (!isOwner(me)) return send(res, 403, { error: 'Только владелец' });
      const st = userStats(), pend = {};
      DB.reqs.forEach(r => { if (r.status === 'pending' || r.status === 'accepted') pend[r.userId] = (pend[r.userId] || 0) + 1; });
      const list = Object.values(DB.users).sort((a, b2) => (b2.seen || 0) - (a.seen || 0)).slice(0, 1000).map(u => ({
        id: u.id, username: u.username || '', name: u.name || '', seen: u.seen || 0, dep: (st[u.id] || {}).dep || 0, wd: (st[u.id] || {}).wd || 0,
        pend: pend[u.id] || 0, banned: isBannedUser(u), op: !!(u.owner || u.op), bal: (u.sum || {}).bal || 0, invV: (u.sum || {}).invV || 0 }));
      return send(res, 200, { players: list, total: Object.keys(DB.users).length, now: Date.now() });
    }
    if (route === 'ops/call') {   // «Вызвать выбранных»: игрокам приходит «заходи в игру», отменить вывод они больше не смогут
      const nick = String(b.nick || '').trim();
      if (!NICK_RE.test(nick)) return send(res, 400, { error: 'Укажи свой ник в Roblox (3–20 символов: буквы, цифры, _)' });
      const ids = (Array.isArray(b.ids) ? b.ids : []).map(Number).filter(Boolean).slice(0, 100);
      if (!ids.length) return send(res, 400, { error: 'Никто не выбран' });
      let called = 0, skipped = 0; const now = Date.now();
      ids.forEach(id => {
        const r = DB.reqs.find(x => x.id === id);
        if (!r || r.type !== 'withdraw' || r.status !== 'pending') { skipped++; return; }
        r.status = 'accepted'; r.oos = false; r.called = true; r.acceptedAt = now; r.deadline = now + TRADE_MS; r.by = me.username; r.opNick = nick;
        called++; notifyUser(r, 'called');
      });
      save();
      if (called && !me.owner) alertOwner('status', `🔔 <b>Оператор @${h(me.username || me.id)} вызвал игроков</b>: ${called}\n\n${queueLine()}`);
      return send(res, 200, { ok: true, called, skipped });
    }
    if (route === 'ops/list') { const st = userStats(); return send(res, 200, { reqs: DB.reqs.filter(r => !r.hidden).slice(-200).reverse().map(r => opView(r, st)), now: Date.now() }); }
    const r = DB.reqs.find(x => x.id === +b.id);
    if (!r) return send(res, 404, { error: 'Заявка не найдена' });
    const act = route.slice(4);
    if (act === 'accept') {
      if (r.status !== 'pending') return send(res, 409, { error: 'Уже обработано' });
      const nick = String(b.nick || '').trim();
      if (!NICK_RE.test(nick)) return send(res, 400, { error: 'Укажи свой ник в Roblox (3–20 символов: буквы, цифры, _)' });
      r.status = 'accepted'; r.oos = false; r.acceptedAt = Date.now(); r.deadline = r.acceptedAt + TRADE_MS; r.by = me.username; r.opNick = nick; save(); notifyUser(r, 'accepted'); alertStatus(r, 'accepted', me);
    } else if (act === 'resched') {   // оператор подбирает время вывода
      if (r.type !== 'withdraw' || r.status !== 'pending') return send(res, 409, { error: 'Время можно менять только у нового вывода' });
      const at = Math.floor(Number(b.at)), nowT = Date.now();
      if (!(at >= nowT + 60e3) || at > nowT + 30 * 864e5) return send(res, 400, { error: 'Время: от 1 минуты до 30 дней вперёд' });
      r.schedAt = at; r.schedBy = me.username || String(me.id); save();
      const d = new Date(at + 10800000), z = n => String(n).padStart(2, '0');
      tgSend(r.userId, `🗓 <b>Время вывода назначено</b>  <code>№${r.id}</code>\n${LINE}\n📤 Вывод: <b>${h(r.item)}</b>\n⏰ <b>${z(d.getUTCDate())}.${z(d.getUTCMonth() + 1)} в ${z(d.getUTCHours())}:${z(d.getUTCMinutes())} МСК</b>\n\n<blockquote>В это время оператор вызовет тебя: у тебя будет 5 минут, чтобы зайти в игру и принять трейд.</blockquote>`);
      return send(res, 200, { ok: true, schedAt: at });
    } else if (act === 'finish') {
      if (r.status !== 'accepted' && r.status !== 'expired') return send(res, 409, { error: 'Сначала прими заявку' });
      r.status = 'done'; r.doneAt = Date.now(); r.by = me.username;
      if (r.type === 'deposit' && !r.cr) {   // монеты за пополнение кладём игроку в очередь начислений: они не потеряются, пока он не откроет игру
        const du = DB.users[r.userId], dv = itemPrice(r.item);
        if (du && dv) { du.credits = Array.isArray(du.credits) ? du.credits : []; r.cr = ++DB.cseq; du.credits.push({ id: r.cr, coins: dv, code: 'Пополнение №' + r.id, dep: r.id, key: DB.dbid + '_' + r.cr });
          const fb = giveFirstDepBonus(du, dv, r.id); if (fb) r.fdb = fb;
          const pp = r.promo ? DB.promos[r.promo] : null, bonus = pp ? Math.floor(dv * Number(r.pct || 0) / 100) : 0;
          if (pp && bonus > 0 && !r.bonusCr) {
            pp.redeemed = pp.redeemed && typeof pp.redeemed === 'object' ? pp.redeemed : {};
            if (pp.multi || !pp.redeemed[r.userId]) {
              pp.redeemed[r.userId] = Date.now(); pp.uses = Number(pp.uses || 0) + 1;
              r.bonus = bonus; r.bonusCr = ++DB.cseq; pp.depSum = Number(pp.depSum || 0) + dv; pp.bonusSum = Number(pp.bonusSum || 0) + bonus;
              if (pp.creator) { const cu = Object.values(DB.users).find(x => String(x.username || '').toLowerCase() === pp.creator); if (cu && cu.chatId) tgSend(cu.chatId, '⭐ По твоему коду <b>' + h(pp.code) + '</b> пополнили: ' + whoReq(r) + '\n🪙 На ' + nf(dv) + ' монет, бонус игроку +' + nf(bonus)).catch(() => {}); }
              du.credits.push({ id: r.bonusCr, coins: bonus, code: 'Бонус ' + pp.code + ' +' + r.pct + '%', dep: r.id, key: DB.dbid + '_' + r.bonusCr });
            }
          }
        }
      }
      save(); notifyUser(r, 'done'); alertStatus(r, 'done', me);
    } else if (act === 'reject') {
      if (r.status !== 'pending' && r.status !== 'accepted') return send(res, 409, { error: 'Уже закрыто' });
      r.status = 'rejected'; r.doneAt = Date.now(); r.by = me.username; save(); notifyUser(r, 'rejected'); alertStatus(r, 'rejected', me);
    } else if (act === 'oos') {   // метка «Нет в наличии»: включить / выключить
      if (r.type !== 'withdraw') return send(res, 400, { error: 'Метка только для выводов' });
      if (r.status !== 'pending' && r.status !== 'accepted') return send(res, 409, { error: 'Заявка уже закрыта' });
      const on = (b.on === undefined || b.on === null) ? !r.oos : !!b.on;
      if (on !== !!r.oos) {
        r.oos = on; r.oosBy = me.username || ''; r.oosAt = Date.now(); save();
        notifyUser(r, on ? 'oos' : 'instock');
      }
    } else if (act === 'remove') {
      if (r.status === 'pending' || r.status === 'accepted') return send(res, 409, { error: 'Сначала заверши или отклони' });
      r.hidden = true; save();
    } else return send(res, 404, { error: 'нет такого действия' });
    return send(res, 200, { req: opView(r) });
  }
  send(res, 404, { error: 'not found' });
}

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.webp': 'image/webp',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.svg': 'image/svg+xml', '.ico': 'image/x-icon' };

http.createServer((req, res) => {
  const url = new URL(req.url, 'https://brainrotgamerework.onrender.com/');
  if (url.pathname.startsWith('/api/')) return api(req, res, url).catch(e => { console.error(e); send(res, 500, { error: 'server' }); });
  let p = decodeURIComponent(url.pathname);
  if (p === '/' || p === '') p = '/index.html';
  const f = path.join(ROOT, path.normalize(p));
  const base = path.basename(f).toLowerCase();
  if (!f.startsWith(ROOT + path.sep) || base === 'server.js' || base.startsWith('data.json') || base.startsWith('.')) { res.writeHead(404); return res.end('404'); }
  fs.readFile(f, (err, data) => {
    if (err) { res.writeHead(404); return res.end('404'); }
    const ext = path.extname(f).toLowerCase();
    const headers = { 'Content-Type': MIME[ext] || 'application/octet-stream', 'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=86400' };
    const compressible = ['.html', '.js', '.css', '.json', '.svg'].includes(ext);
    if (compressible && /\bgzip\b/.test(req.headers['accept-encoding'] || '')) {
      headers['Content-Encoding'] = 'gzip'; headers['Vary'] = 'Accept-Encoding';
      res.writeHead(200, headers); return zlib.gzip(data, (e, out) => { if (e) return res.end(data); res.end(out); });
    }
    res.writeHead(200, headers); res.end(data);
  });
}).listen(PORT, HOST, () => { save(); console.log('BrainrotLucky server listening on ' + HOST + ':' + PORT + '; owner @' + OWNER + '; operators: ' + (DB.ops.map(x => '@' + x).join(', ') || 'none')); if (BOT_TOKEN) telegramPolling().catch(e => { telegramStatus = 'error'; console.error('Telegram polling stopped:', e.message); }); else console.error('Telegram bot is NOT started: set BOT_TOKEN in Bot-Hosting Variables.'); });

/* ---------- graceful shutdown (Render шлёт SIGTERM при деплое) ---------- */
function saveOnExit(sig) {
  console.log(sig + ': saving DB and exiting');
  try { fs.writeFileSync(DATA_FILE, JSON.stringify(DB)); console.log('DB saved to ' + DATA_FILE); }
  catch (e) { console.error('save on exit failed: ' + e.message); }
  process.exit(0);
}
process.on('SIGTERM', () => saveOnExit('SIGTERM'));
process.on('SIGINT',  () => saveOnExit('SIGINT'));
