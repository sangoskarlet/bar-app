// =====================================================================
//  ИНТЕРФЕЙС ПРИЛОЖЕНИЯ
//
//  Экраны:
//    Вход        — выбор имени и PIN (нужен интернет только в первый раз)
//    Главная     — 4 плитки + полоска статуса отправки
//    Переносы    — направление, позиции из справочника, количество
//    Списания    — причина, позиции, количество
//    Фото уборки — зона, фото с камеры (сжимаются на телефоне)
//    ТТК         — список коктейлей с поиском, карточка с фото (работает офлайн)
//    Инвентаризация — место → категория → вид → позиция → полные + остаток
//    Переработка — акты: простые (было/стало) и по рецепту (ключевое → пересчёт)
//    Викторина   — 10 вопросов, таймер, разбор ответа, обжалование вопроса
//    Дуэль       — комната по коду, 10 HP, 30 секунд на раунд, опрос состояния
//    Очередь     — что ещё не отправлено, что отклонено, история
// =====================================================================

import { SYNC_INTERVAL_MS, PHOTO_MAX_SIDE, PHOTO_QUALITY } from '../config.js';
import { db } from './db.js';
import { apiGet, apiPost, ApiError, NetworkError } from './api.js';
import {
  enqueue, startAutoSync, onSyncChange, getStatus, syncNow,
  listQueue, listSent, removeFromQueue, retryRejected, newId,
} from './sync.js';
import { voiceSupported, listenOnce, voiceErrorText, parseInventoryPhrase, confident, parseCustomPhrase } from './voice.js';
import { icon } from './icons.js';
import { splitPair, displayGrams, pairSumOk } from './pair-calc.js';
import {
  buildLabel, buildContainerLabel, labelDataUrl, labelFileName, canShareFiles, shareLabel, saveLabel, printLabel,
} from './label.js';

const app = document.getElementById('app');
const statusEl = document.getElementById('status');

let config = null;   // справочник, списки, ТТК — с сервера (и копия на телефоне)
let session = null;  // { name, pin, role } — кто сейчас работает

// ---------------------------------------------------------------------
//  Имена листов таблицы для подсказок. Вес тары вводится в таблице один раз,
//  в приложении вводится только брутто. Сервер понимает и старые имена
//  («Тара», «Ёмкости») — здесь только то, что видит бармен.
// ---------------------------------------------------------------------
const SHEET_TARE = 'Тара бутылок';
const SHEET_CONTAINERS = 'Ёмкости (банки, гастро)';

// ---------------------------------------------------------------------
//  Маленький помощник для создания HTML-элементов.
//  h('button', { class: 'big', onclick: fn }, 'Текст')
//  Текст всегда вставляется как текст (не HTML) — так безопаснее.
// ---------------------------------------------------------------------
// Встроенные append/replaceChildren превращают null в текст «null».
// Убираем пустые элементы, чтобы можно было писать: условие ? кнопка : null
for (const m of ['append', 'replaceChildren']) {
  const orig = Element.prototype[m];
  Element.prototype[m] = function (...kids) {
    return orig.apply(this, kids.filter(k => k !== null && k !== undefined && k !== false));
  };
}

function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className = v;
    else if (k === 'value') el.value = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

function toast(text, kind = 'ok') {
  document.querySelectorAll('.toast').forEach(old => old.remove()); // не копим сообщения
  const t = h('div', { class: 'toast ' + kind }, text);
  document.body.append(t);
  setTimeout(() => t.classList.add('show'), 10);
  setTimeout(() => { t.classList.remove('show'); setTimeout(() => t.remove(), 300); }, 2600);
}

function fmtTime(iso) {
  const d = new Date(iso);
  return d.toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
}

/** «1,5» → 1.5; пустое или неправильное → NaN */
function parseQty(s) {
  const clean = String(s || '').replace(/\s/g, '').replace(',', '.');
  if (!/^\d+(\.\d+)?$/.test(clean)) return NaN;
  return Number(clean);
}

// ---------------------------------------------------------------------
//  Навигация: стек экранов + поддержка кнопки «Назад» на Android
// ---------------------------------------------------------------------
const stack = [];
// Уборка за экраном: таймеры и опросы должны останавливаться при уходе.
// Экраны регистрируют здесь функции очистки (clearInterval, stop-функции).
let screenCleanups = [];
function registerCleanup(fn) { if (typeof fn === 'function') screenCleanups.push(fn); }
function runScreenCleanups() {
  while (screenCleanups.length) {
    const fn = screenCleanups.pop();
    try { fn(); } catch (e) { console.warn('cleanup', e); }
  }
}
function go(screen, ...args) {
  stack.push([screen, args]);
  history.pushState({ depth: stack.length }, '');
  render();
}
function back() {
  if (stack.length > 1) history.back();
}
window.addEventListener('popstate', () => {
  if (stack.length > 1) { stack.pop(); render(); }
});
function resetTo(screen, ...args) {
  stack.length = 0;
  stack.push([screen, args]);
  render();
}
function render() {
  runScreenCleanups();
  guardSection(); // выключенный раздел — на главную, даже если пришли из истории
  const [screen, args] = stack[stack.length - 1];
  app.replaceChildren(screen(...args));
  window.scrollTo(0, 0);
}

function header(title, { showBack = true } = {}) {
  return h('header', { class: 'top' },
    showBack ? h('button', { class: 'back', onclick: back, 'aria-label': 'Назад' }, '‹') : h('span'),
    h('h1', {}, title),
    h('span'),
  );
}

// ---------------------------------------------------------------------
//  РАЗДЕЛЫ ПРИЛОЖЕНИЯ: включение и выключение из таблицы
//
//  Владелец правит лист «Настройки»: раздел_викторина = выкл и т. п.
//  Сервер отдаёт config.features = {quiz:true, duel:false, ...}.
//  Нет поля или нет ключа — раздел включён: нельзя случайно оставить бар
//  без приложения. Выключенный раздел не рисуем плиткой; прямой вход
//  (история, ?duel=КОД) возвращает на главную с сообщением.
//
//  Синк это не трогает: записи из очереди отправляются как раньше,
//  выключается только вход в раздел.
// ---------------------------------------------------------------------
const FEATURE_DEFAULT = {
  quiz: true, duel: true, checklists: true, acts: true, photo: true,
  stoplist: true, inventory: true, ttk: true, transfer: true, writeoff: true,
};

/** {quiz:true, ...}: всё, чего нет в config.features, считаем включённым. */
function featuresMap() {
  const src = (config && config.features) || {};
  const out = { ...FEATURE_DEFAULT };
  for (const key of Object.keys(out)) if (src[key] === false) out[key] = false;
  return out;
}

function sectionOn(key) {
  if (!key) return true;
  return featuresMap()[key] !== false;
}

/** К какому разделу относится экран ('' — служебный, входит всегда). */
function screenFeature(screen, args) {
  if (!screen) return '';
  if (screen === screenHome || screen === screenLogin || screen === screenQueue) return '';
  if (screen === screenItemsForm) return args && args[0] === 'transfer' ? 'transfer' : 'writeoff';
  if (screen === screenActs || screen === screenAct || screen === screenActDone ||
      screen === screenLabel || screen === screenCloseAct) return 'acts';
  if (screen === screenPhoto || screen === screenPhotoShoot || screen === screenPhotoChecking ||
      screen === screenPhotoSent || screen === screenPhotoRunSummary ||
      screen === screenPhotoHistory) return 'photo';
  if (screen === screenStopList || screen === screenStopListPhoto ||
      screen === screenStopListResult || screen === screenStopListManual) return 'stoplist';
  if (screen === screenChecklists || screen === screenChecklistRun || screen === screenChecklistDone) return 'checklists';
  if (screen === screenTtkList || screen === screenTtkCard) return 'ttk';
  if (screen === screenInventory || screen === screenInvItems || screen === screenInvCount ||
      screen === screenInvCustom || screen === screenContainers) return 'inventory';
  if (screen === screenQuizStart || screen === screenQuizQuestion || screen === screenQuizResult) return 'quiz';
  if (screen === screenDuelStart || screen === screenDuelWait || screen === screenDuelBattle ||
      screen === screenDuelResult) return 'duel';
  return '';
}

/**
 * Прямой переход в выключенный раздел не открываем: на главную и сообщение.
 * Возвращает true, если пришлось вернуть.
 */
function guardSection() {
  const top = stack[stack.length - 1];
  if (!top) return false;
  const [screen, args] = top;
  const key = screenFeature(screen, args);
  if (!key || sectionOn(key)) return false;
  stack.length = 0;
  stack.push([screenHome, []]);
  history.replaceState({ depth: 1 }, '');
  toast('Раздел временно недоступен', 'bad');
  return true;
}

// ---------------------------------------------------------------------
//  Загрузка справочника и ТТК
// ---------------------------------------------------------------------
// ---------------------------------------------------------------------
//  Оформление: обычное (чёрное ESSE) или зимнее (бордо + золото).
//  Берём из таблицы («Списки», F2: обычное / зимнее / авто).
//  «авто» или пусто: зимнее с 1 декабря по 15 января.
// ---------------------------------------------------------------------
function applyTheme() {
  const t = String((config && config.theme) || 'авто').toLowerCase();
  const now = new Date(), m = now.getMonth(), d = now.getDate();
  const winterSeason = m === 11 || (m === 0 && d <= 15);
  const winter = t.startsWith('зим') || (!t.startsWith('обыч') && winterSeason);
  document.documentElement.dataset.theme = winter ? 'winter' : '';
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.content = winter ? '#3d0712' : '#0b0b0c';
}

let configLoading = null;
/** Один запрос справочника на всех: старт, deep-link и обновление не дублируются. */
function loadConfig() {
  if (!configLoading) {
    configLoading = loadConfigOnce_().finally(() => { configLoading = null; });
  }
  return configLoading;
}

async function loadConfigOnce_() {
  const cached = await db.get('kv', 'config');
  if (cached) config = cached;
  const before = JSON.stringify(featuresMap());
  try {
    const fresh = await apiGet({ action: 'config' });
    config = fresh;
    applyTheme();
    await db.put('kv', fresh, 'config');
    prefetchTtkPhotos(); // в фоне докачиваем фото ТТК для офлайна
    // Раздел выключили, пока приложение было открыто: главную перерисовываем,
    // из выключенного раздела — на главную. Включённый экран не трогаем,
    // чтобы не стереть введённое.
    if (JSON.stringify(featuresMap()) !== before && stack.length) {
      const [screen, args] = stack[stack.length - 1];
      if (screen === screenHome || !sectionOn(screenFeature(screen, args))) render();
    }
  } catch (e) {
    console.warn('Справочник не обновлён:', e.message);
  }
  return config;
}

let prefetching = false;
async function prefetchTtkPhotos() {
  if (prefetching || !config) return;
  prefetching = true;
  try {
    const have = new Set(await db.keys('ttkPhotos'));
    for (const t of config.ttk) {
      if (!t.photoId || have.has(t.photoId)) continue;
      try { await fetchTtkPhoto(t.photoId); } catch (e) { /* попробуем в другой раз */ }
    }
  } finally {
    prefetching = false;
  }
}

async function fetchTtkPhoto(id) {
  const res = await apiGet({ action: 'ttkPhoto', id }, 60000);
  const dataUrl = `data:${res.mime};base64,${res.data}`;
  await db.put('ttkPhotos', dataUrl, id);
  return dataUrl;
}

// ---------------------------------------------------------------------
//  Полоска статуса внизу экрана
// ---------------------------------------------------------------------
function renderStatus(s) {
  let text, kind;
  if (s.rejected > 0) { text = `⚠ Отклонено: ${s.rejected}. Нажмите, чтобы посмотреть`; kind = 'bad'; }
  else if (s.syncing && s.pending > 0) { text = `Отправка… осталось ${s.pending}`; kind = 'wait'; }
  else if (s.pending > 0 && !s.online) { text = `Нет сети · ждут отправки: ${s.pending}`; kind = 'wait'; }
  else if (s.pending > 0) { text = `Ждут отправки: ${s.pending}. Нажмите, чтобы отправить`; kind = 'wait'; }
  else { text = s.online ? '✓ Всё отправлено' : 'Нет сети · очередь пуста'; kind = 'ok'; }
  statusEl.className = 'status ' + kind;
  statusEl.textContent = text;
  statusEl.hidden = !session;
}
statusEl.addEventListener('click', () => {
  if (!session) return;
  syncNow();
  go(screenQueue);
});

// =====================================================================
//  ЭКРАН: ВХОД
// =====================================================================
function screenLogin() {
  const wrap = h('main', { class: 'screen' },
    h('div', { class: 'logo login-logo', role: 'img', 'aria-label': 'ESSE Jazz Club' }),
    h('p', { class: 'hint' }, 'Журнал бара'));

  if (!config) {
    wrap.append(
      h('p', { class: 'hint' }, 'Для первого запуска нужен интернет: приложение скачает справочник и список сотрудников.'),
      h('button', { class: 'primary', onclick: async () => { await loadConfig(); resetTo(screenLogin); } }, 'Повторить'),
    );
    return wrap;
  }

  let chosen = null;
  const pinInput = h('input', { type: 'password', inputmode: 'numeric', autocomplete: 'off', maxlength: '6', placeholder: 'PIN', class: 'pin' });
  const loginBtn = h('button', { class: 'primary', disabled: true }, 'Войти');
  const names = h('div', { class: 'chips' }, config.employees.map(name =>
    h('button', {
      class: 'chip',
      onclick: (e) => {
        chosen = name;
        names.querySelectorAll('.chip').forEach(c => c.classList.remove('on'));
        e.currentTarget.classList.add('on');
        loginBtn.disabled = false;
        pinInput.focus();
      },
    }, name)));

  async function doLogin() {
    if (!chosen || !pinInput.value) return toast('Выберите имя и введите PIN', 'bad');
    loginBtn.disabled = true;
    try {
      const res = await apiPost({ action: 'login', name: chosen, pin: pinInput.value });
      session = { name: res.name, pin: pinInput.value, role: res.role };
      await db.put('kv', session, 'session');
      renderStatus(await getStatus());
      resetTo(screenHome);
      handleDuelEntry(); // если приложение открыли по ссылке ?duel=КОД
    } catch (e) {
      toast(e instanceof ApiError ? e.message : 'Нет связи. Для входа нужен интернет.', 'bad');
      loginBtn.disabled = false;
    }
  }
  loginBtn.addEventListener('click', doLogin);
  pinInput.addEventListener('keydown', e => { if (e.key === 'Enter') doLogin(); });

  wrap.append(h('p', { class: 'label' }, 'Кто вы?'), names, pinInput, loginBtn);
  return wrap;
}

// =====================================================================
//  ЭКРАН: ГЛАВНАЯ
// =====================================================================
// =====================================================================
//  РОЛИ (лист «Сотрудники», столбец «Роль»)
//  бармен   — всё, кроме инвентаризации Gift-shop
//  админ    — только перенос, списание и инвентаризация Gift-shop (Кабинет / Витрина)
//  менеджер — всё, включая Gift-shop
//  Места Gift-shop задаются в таблице: «Списки», столбец E.
// =====================================================================
const GIFT = 'Gift-shop';
const roleOf = () => String((session && session.role) || 'бармен').toLowerCase();
const isAdmin = () => roleOf().startsWith('админ');
const isManager = () => roleOf().startsWith('менедж');

const giftLocs = () => (config.inventory && config.inventory.giftLocations) || ['Кабинет', 'Витрина'];

/** Что показывать в инвентаризации этому сотруднику: позиции и места. */
function invScope() {
  const inv = config.inventory || { locations: [], items: [] };
  const gift = giftLocs();
  if (isAdmin()) return { items: inv.items.filter(it => it.category === GIFT), locations: gift };
  if (isManager()) return { items: inv.items, locations: [...inv.locations, ...gift] };
  return { items: inv.items.filter(it => it.category !== GIFT), locations: inv.locations };
}

function screenHome() {
  // Плитка в стиле «Афиша»: тонкая иконка, название заглавными, короткая подпись
  const tile = (ico, title, sub, onclick) =>
    h('button', { class: 'tile', onclick }, icon(ico), h('span', { class: 't-name' }, title), h('span', { class: 't-sub' }, sub));

  // Выключенные в таблице разделы не рисуем вовсе: ни плитки, ни серых кнопок.
  const tiles = isAdmin()
    ? [ // Админ: только эти плитки
      sectionOn('transfer') ? tile('transfer', 'Перенос', 'между точками', () => go(screenItemsForm, 'transfer')) : null,
      sectionOn('writeoff') ? tile('writeoff', 'Списание', 'бой, порча, брак', () => go(screenItemsForm, 'writeoff')) : null,
      sectionOn('inventory') ? tile('gift', 'Gift-shop', 'инвентаризация', openInventory) : null,
      sectionOn('quiz') ? tile('quiz', 'Викторина', 'вопросы смены', () => go(screenQuizStart)) : null,
      sectionOn('duel') ? tile('duel', 'Дуэль', 'два игрока', openDuel) : null,
    ]
    : [
      sectionOn('transfer') ? tile('transfer', 'Перенос', 'кухня ⇄ бар', () => go(screenItemsForm, 'transfer')) : null,
      sectionOn('writeoff') ? tile('writeoff', 'Списание', 'бой, порча, проливы', () => go(screenItemsForm, 'writeoff')) : null,
      sectionOn('photo') ? tile('photo', 'Фото уборки', 'этаж и три кадра', () => go(screenPhoto)) : null,
      sectionOn('stoplist') ? tile('stoplist', 'Стоп-лист', 'что закончилось', () => go(screenStopList)) : null,
      sectionOn('checklists') ? tile('checklist', 'Чек-листы', 'смены и заготовки', () => go(screenChecklists)) : null,
      sectionOn('ttk') ? tile('ttk', 'ТТК', 'рецептуры', () => go(screenTtkList)) : null,
      sectionOn('inventory') ? tile('inv', 'Инвентаризация', 'подсчёт остатков', openInventory) : null,
      sectionOn('quiz') ? tile('quiz', 'Викторина', 'вопросы смены', () => go(screenQuizStart)) : null,
      sectionOn('duel') ? tile('duel', 'Дуэль', 'два игрока', openDuel) : null,
      sectionOn('acts') ? actsTile() : null,
    ];
  const shown = tiles.filter(Boolean);

  return h('main', { class: 'screen' },
    h('header', { class: 'top' }, h('span'), h('div', { class: 'logo', role: 'img', 'aria-label': 'ESSE Jazz Club' }), h('span')),
    h('div', { class: 'who' },
      h('span', {}, 'Смена: ', h('b', {}, session.name)),
      h('button', {
        class: 'link',
        onclick: async () => {
          const s = await getStatus();
          if (s.pending > 0 && !confirm('В очереди есть неотправленные записи. Они всё равно отправятся. Сменить пользователя?')) return;
          session = null;
          await db.del('kv', 'session');
          renderStatus(s);
          resetTo(screenLogin);
        },
      }, 'Сменить'),
    ),
    factLine(config && config.factOfDay),
    shown.length
      ? h('div', { class: 'tiles' }, shown)
      : h('p', { class: 'hint' }, 'Все разделы выключены. Включите нужные в таблице — лист «Настройки».'),
  );
}

/**
 * Факт дня: одна строка мелким шрифтом под «Смена: …», без фона и анимации.
 * Если сервер прислал null — строки нет вообще, плитки не сдвигаются.
 * С источником — по нажатию раскрывается маленькая панель с полным текстом
 * и источником (без модалки поверх экрана).
 */
function factLine(fact) {
  if (!fact || !fact.text) return null;
  const text = h('span', { class: 'fact-text' }, fact.text);
  if (!fact.source) return h('p', { class: 'fact-line' }, text);
  return h('details', { class: 'fact' },
    h('summary', {}, text),
    h('p', { class: 'fact-source' }, 'Источник: ' + fact.source),
  );
}

/** Плитка «Переработка» со значком «⏳ N в работе» (число подтягивается в фоне). */
function actsTile() {
  const badge = h('span', { class: 'badge hidden' });
  const btn = h('button', { class: 'tile', onclick: () => go(screenActs) },
    icon('acts'), h('span', { class: 't-name' }, 'Переработка'), h('span', { class: 't-sub' }, 'заготовки и выход'), badge);
  const show = list => {
    const n = list.length;
    badge.textContent = n ? `⏳ ${n} в работе` : '';
    badge.classList.toggle('hidden', !n);
    badge.classList.toggle('late', list.some(isLate));
  };
  getOpenActs(false).then(show);
  getOpenActs(true).then(show).catch(() => {});
  return btn;
}

// =====================================================================
//  АКТЫ «В РАБОТЕ»: выход запишем позже
//  Список берём с сервера (его видят все бармены) + свои ещё не отправленные.
// =====================================================================
const LATE_HOURS = 24; // через сколько часов незакрытый акт подсвечивается красным
const isLate = a => a.date && (Date.now() - new Date(a.date).getTime()) > LATE_HOURS * 3600e3;

async function getOpenActs(fresh) {
  let server = (await db.get('kv', 'openActs')) || [];
  if (fresh) {
    try {
      server = (await apiGet({ action: 'openActs' })).acts || [];
      await db.put('kv', server, 'openActs');
    } catch (e) { /* нет связи — показываем то, что было */ }
  }
  const queue = await listQueue();
  const closing = new Set(queue.filter(r => r.type === 'processingClose').map(r => r.actId));
  // свои акты «в работе», которые ещё в очереди (нет связи) — тоже показываем
  const local = queue.filter(r => r.type === 'processing' && r.pending && !server.some(a => a.id === r.id))
    .map(r => {
      const out = (r.lines || []).find(l => l.role === 'Результат') || {};
      return { id: r.id, act: r.act, name: r.name, date: r.createdAt, item: out.item, unit: out.unit,
        inputs: (r.lines || []).filter(l => l.role === 'Сырьё' && l.qty > 0), expected: r.expected || null,
        basis: r.expected ? 'по рецепту' : '', local: true };
    });
  return [...server, ...local].filter(a => !closing.has(a.id))
    .sort((a, b) => String(a.date).localeCompare(String(b.date)));
}

function fmtDateTime(iso) {
  const d = new Date(iso);
  if (isNaN(d)) return '';
  const p = n => String(n).padStart(2, '0');
  return `${p(d.getDate())}.${p(d.getMonth() + 1)} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

// =====================================================================
//  ЭТИКЕТКА 30×20 КАК ИЗ АКТА ПЕРЕРАБОТКИ
//
//  Блок появляется, когда акт готов: вписан выход (или акт закрыли).
//  Картинку рисует js/label.js — ровно 240×160 точек (30×20 мм при
//  203 dpi), чёрно-белая, безопасная зона 2 мм.
//
//  Срок хранения берём из справочника «Сроки хранения» (config.shelfLife).
//  Позиции нет в справочнике — подставляем 24 часа и пишем об этом
//  мелким текстом под превью; на самой этикетке только срок.
//
//  Название пустое (акт без рецепта/позиций) — спрашиваем тут же,
//  обычным полем ввода; срок по умолчанию 24 ч, его можно поменять.
//
//  Android: главная кнопка — «Поделиться» (navigator.share с файлом), в меню
//  выбирают Label Expert — проверено владельцем.
//  iOS: Label Expert из «Поделиться» открывается пустым (нет приёма картинки),
//  поэтому главная кнопка — «Сохранить в Фото» (Save Image → альбом).
//  Ниже — «Сохранить PNG»/«Сохранить JPG». Системная «Печать» убрана в
//  «Ещё» → «PDF (30 × 20 мм)»: диалог печати iOS/Android не видит
//  Bluetooth-принтер этикеток B21, он виден только Label Expert по BLE.
// =====================================================================
const LABEL_DEFAULT_HOURS = 24;

/** Телефон: там «Поделиться» действительно сохраняет картинку в Фото/Галерею. */
function isPhoneLike() {
  const ua = navigator.userAgent || '';
  if (/Android|iPhone|iPod/i.test(ua)) return true;
  return /Macintosh/i.test(ua) && (navigator.maxTouchPoints || 0) > 1; // iPadOS притворяется Mac
}

/**
 * iOS/iPadOS. Полевой тест 21.11.2026: Android принимает PNG из «Поделиться»
 * и печатает, а на iPhone Label Expert открывается, но картинку не берёт.
 * Поэтому на iOS главная кнопка — «Сохранить в Фото» (Save Image), а не
 * «Поделиться → Label Expert».
 */
function isIOSLike() {
  const ua = navigator.userAgent || '';
  return /iPhone|iPod/i.test(ua) || (/Macintosh/i.test(ua) && (navigator.maxTouchPoints || 0) > 1);
}

/** Подпись главной кнопки: на iOS — «Сохранить в Фото», на Android — «Поделиться». */
function shareButtonText() {
  return isIOSLike() ? 'Сохранить в Фото' : 'Поделиться';
}

/** Ключ сравнения названий: регистр, «ё», лишние пробелы. */
function nameKey(s) {
  return String(s || '').toLowerCase().replace(/ё/g, 'е').replace(/\s+/g, ' ').trim();
}

/** Строка справочника «Сроки хранения» для названия (или null). */
function shelfLifeFor(name) {
  const key = nameKey(name);
  if (!key) return null;
  const list = (config && config.shelfLife) || [];
  return list.find(x => nameKey(x.name) === key) || null;
}

function shelfLifeHours(name) {
  const hit = shelfLifeFor(name);
  return hit && Number(hit.hours) > 0 ? Number(hit.hours) : LABEL_DEFAULT_HOURS;
}

/**
 * Блок этикетки: превью 2×, название (если его надо спрашивать),
 * срок хранения, «Поделиться» (Android) / «Сохранить в Фото» (iOS),
 * «Сохранить PNG/JPG», инструкция для Label Expert и «Ещё» → PDF.
 * @returns {{el:HTMLElement, madeAt:Date, refresh:Function}}
 */
function createLabelBox(opts = {}) {
  const state = {
    name: String(opts.name || ''),
    madeAt: opts.madeAt instanceof Date && !isNaN(opts.madeAt) ? opts.madeAt : new Date(),
    hoursTouched: false,
  };
  const shareOk = canShareFiles();
  const ios = isIOSLike();
  let info = null;

  const preview = h('img', { class: 'label-preview', alt: 'Превью этикетки 30×20 мм' });
  const note = h('p', { class: 'label-note' });
  const nameInput = opts.nameEditable
    ? h('input', { type: 'text', class: 'label-name', placeholder: 'Например: Имбирная заготовка', value: state.name })
    : null;
  const hoursInput = h('input', {
    type: 'text', inputmode: 'decimal', class: 'label-hours',
    value: String(shelfLifeHours(state.name)).replace('.', ','),
  });

  /** Перерисовать превью и подписи. Возвращает актуальную этикетку. */
  function refresh() {
    const name = state.name.trim();
    const hours = parseQty(hoursInput.value);
    const hoursOk = hours > 0;
    const hit = shelfLifeFor(name);
    // Короткое имя из справочника: владелец сам решает, что печатать
    const printName = (hit && hit.short) ? hit.short.trim() : name;
    info = buildLabel({ name: printName, madeAt: state.madeAt, hours: hoursOk ? hours : LABEL_DEFAULT_HOURS });
    preview.src = labelDataUrl(info.canvas);
    const parts = [];
    if (!name) parts.push('Название не заполнено — картинка не напечатается');
    if (!hoursOk) parts.push('Срок хранения: впишите число часов');
    else if (hit && hit.hours === hours) parts.push(`Срок ${fmtNum(hours)} ч (справочник)`);
    else if (hit) parts.push(`Срок ${fmtNum(hours)} ч (правили вручную; в справочнике ${fmtNum(hit.hours)} ч)`);
    else parts.push(`Срок ${fmtNum(hours)} ч (по умолчанию) — позиции нет в справочнике`);
    if (printName && printName !== name) parts.push(`на этикетке: «${printName}»`);
    if (info.truncated) parts.push('название не помещается целиком — сократите его или заполните «короткое_имя»');
    note.textContent = parts.join(' · ');
    note.classList.toggle('bad', !name || !hoursOk || info.truncated);
    return info;
  }

  let timer = 0;
  const schedule = () => { clearTimeout(timer); timer = setTimeout(refresh, 120); };

  if (nameInput) {
    nameInput.addEventListener('input', () => {
      state.name = nameInput.value;
      if (!state.hoursTouched) hoursInput.value = String(shelfLifeHours(state.name)).replace('.', ',');
      schedule();
    });
  }
  hoursInput.addEventListener('input', () => { state.hoursTouched = true; schedule(); });

  /** Перед действием: проверки и гарантированно свежая картинка. */
  function prepare() {
    const cur = refresh();
    if (!state.name.trim()) {
      if (nameInput) nameInput.focus();
      toast('Впишите название заготовки', 'bad');
      return null;
    }
    if (!(parseQty(hoursInput.value) > 0)) {
      hoursInput.focus();
      toast('Срок хранения: нужно число часов больше нуля', 'bad');
      return null;
    }
    return cur;
  }

  /** PDF/офисная печать: спрятана в «Ещё», чтобы её не путали с печатью на B21. */
  async function onPdf() {
    const cur = prepare();
    if (cur) await printLabel(cur.canvas);
  }

  async function onShare() {
    const cur = prepare();
    if (!cur) return;
    // На iOS отдаём только files (без title/text): там нужен один image-item,
    // а Label Expert всё равно не принимает картинку из «Поделиться» — путь
    // через «Сохранить изображение» → Image Print из альбома.
    const res = await shareLabel(cur.canvas, labelFileName(cur, 'png'), 'png', { filesOnly: ios });
    if (!res.ok && res.error !== 'Отменено') toast(res.error, 'bad');
  }

  /** Сохранить файл: формат 'png' (основной) или 'jpg' (если нужен только JPG). */
  async function onDownload(format) {
    const cur = prepare();
    if (!cur) return;
    try {
      await saveLabel(cur.canvas, labelFileName(cur, format), format);
      toast(format === 'jpg' ? 'JPG сохраняется в загрузки' : 'PNG сохраняется в загрузки');
    } catch (e) {
      toast('Не удалось сохранить файл', 'bad');
    }
  }

  // Android: «Поделиться» → Label Expert работает (проверено владельцем).
  // iOS: Label Expert из «Поделиться» открывается пустым (нет приёма картинки),
  // поэтому там главная кнопка — «Сохранить в Фото» (Save Image → альбом).
  const buttons = h('div', { class: 'label-btns' },
    shareOk ? h('button', { class: 'primary wide', onclick: onShare }, shareButtonText()) : null,
    h('button', { class: 'secondary', onclick: () => onDownload('png') }, 'Сохранить PNG'),
    h('button', { class: 'secondary', onclick: () => onDownload('jpg') }, 'Сохранить JPG'),
  );

  const howto = h('p', { class: 'label-howto' },
    ios
      ? h('span', { class: 'line' }, 'Печатать через Label Expert: «Сохранить в Фото» → «Сохранить изображение» → Label Expert → Image Print → 30×20, Original.')
      : h('span', { class: 'line' }, 'Печатать через приложение Label Expert: Поделиться → Label Expert → Image Print → 30×20, Original.'),
    ios
      ? h('span', { class: 'line' }, 'Если Label Expert открылся пустым из «Поделиться» — так и должно быть: у него нет приёма картинки из меню. Сохраняйте в «Фото» и импортируйте из альбома.')
      : h('span', { class: 'line' }, 'Нет Label Expert в меню? «Сохранить PNG» → Label Expert → Image Print → из файлов/альбома.'));

  const shareHint = !shareOk
    ? h('p', { class: 'label-hint' },
      'Меню «Поделиться» картинкой в этом браузере недоступно: сохраните PNG (или JPG) и откройте файл в Label Expert → Image Print → из файлов/альбома.')
    : ios
      ? h('p', { class: 'label-hint' },
        'В меню выберите «Сохранить изображение». Если открыть Label Expert прямо из «Поделиться», он останется на главном экране — у него нет приёма картинки из меню.')
      : !isPhoneLike()
        ? h('p', { class: 'label-hint' },
          'На компьютере «Поделиться» открывает системное меню. Этикетку печатают с телефона: сохраните файл и откройте его в Label Expert.')
        : null;

  const more = h('details', { class: 'label-more' },
    h('summary', {}, 'Ещё'),
    h('button', { class: 'secondary', onclick: onPdf }, 'PDF (30 × 20 мм)'),
    h('p', { class: 'label-hint' },
      'Для офисного принтера или PDF. Системное окно печати не видит Bluetooth-принтер B21 — этикетку печатает только Label Expert / AiYin.'));

  const help = h('a', { class: 'label-help', href: './docs/labels/test.html', target: '_blank', rel: 'noopener' },
    'Label Expert не видит файл? Проверка и инструкция →');

  const el = h('div', { class: 'label-box' },
    h('p', { class: 'group' }, 'Этикетка 30×20'),
    h('div', { class: 'label-frame' }, preview),
    note,
    nameInput ? h('div', {}, h('p', { class: 'label' }, 'Название'), nameInput) : null,
    h('div', { class: 'label-hours-row' }, h('span', { class: 'label' }, 'Срок хранения'), hoursInput, h('span', { class: 'unit' }, 'ч')),
    buttons,
    howto,
    shareHint,
    more,
    help,
  );

  refresh();
  return { el, madeAt: state.madeAt, refresh };
}

/** Экран «Акт сохранён / закрыт»: сразу с этикеткой, отдать в Label Expert. */
function screenActDone(opts = {}) {
  const name = String(opts.name || '');
  const root = h('main', { class: 'screen' }, header(opts.title || 'Акт сохранён'));
  const box = createLabelBox({ name, madeAt: opts.madeAt, nameEditable: !name });
  root.append(
    name ? h('p', { class: 'total' }, name) : h('p', { class: 'label' }, 'Название заготовки'),
    opts.note ? h('p', { class: 'hint left' }, opts.note) : null,
    box.el,
    h('button', { class: 'secondary', onclick: () => resetTo(screenActs) }, 'Готово'),
  );
  return root;
}

/** Пустая заготовка: акта нет, название вводится руками. */
function screenLabel() {
  const root = h('main', { class: 'screen' }, header('Этикетка 30×20'));
  const box = createLabelBox({ name: '', madeAt: new Date(), nameEditable: true });
  root.append(
    h('p', { class: 'hint left' }, 'Пустая заготовка: впишите название и срок хранения — этикетка напечатается так же, как из акта.'),
    box.el,
  );
  setTimeout(() => box.el.querySelector('input.label-name')?.focus(), 80);
  return root;
}

/** Закрыть акт: вписать, сколько получилось. Может любой бармен. */
function screenCloseAct(a) {
  const root = h('main', { class: 'screen' }, header('Закрыть акт'));
  // Выход может быть позицией-парой (мята): общий вес уже в акте,
  // листья и ветки считаются вычитанием из него.
  const rawTotal = Number((a.inputs && a.inputs[0] && a.inputs[0].qty) || 0);
  const closePair = makePairBlock(a.item, {
    big: true, unit: a.unit,
    ...(rawTotal > 0 ? { total: () => rawTotal } : {}),
    onChange: () => { recalcInfo(); syncLabel(); },
  });
  const qty = closePair ? closePair.input : h('input', { type: 'text', inputmode: 'decimal', placeholder: '0', class: 'qty big' });
  const outVal = () => (closePair ? closePair.value() : parseQty(qty.value));
  const info = h('p', { class: 'total' });
  const comment = h('textarea', { rows: '2', placeholder: 'Комментарий (необязательно)' });
  const saveBtn = h('button', { class: 'primary' }, '✅ Закрыть акт');
  const dev = v => (a.expected > 0 ? (v - a.expected) / a.expected * 100 : 0);

  // Этикетка: акт закрыт = выход есть. Дата производства — начало акта:
  // времени закрытия в таблице нет, а заготовка сделана, когда акт начали.
  const startedAt = a.date ? new Date(a.date) : new Date();
  const labelSlot = h('div', {});
  let labelBox = null;
  const syncLabel = () => {
    if (!(outVal() > 0)) {
      if (labelBox) { labelSlot.replaceChildren(); labelBox = null; }
      return;
    }
    if (labelBox) return;
    const name = a.item || '';
    labelBox = createLabelBox({ name, madeAt: startedAt, nameEditable: !name });
    labelSlot.replaceChildren(labelBox.el);
  };

  const recalcInfo = () => {
    const v = outVal();
    if (!(v > 0) || !(a.expected > 0)) { info.textContent = ''; return; }
    const d = dev(v);
    info.textContent = Math.abs(d) < 1 ? 'Точно как ожидалось' : `${d > 0 ? '+' : ''}${fmtNum(d)}% от ожидаемого`;
    info.classList.toggle('warn', Math.abs(d) >= 15);
  };
  qty.addEventListener('input', () => { recalcInfo(); syncLabel(); });
  if (closePair) closePair.otherInput.addEventListener('input', () => { recalcInfo(); syncLabel(); });
  saveBtn.addEventListener('click', async () => {
    const v = outVal();
    if (!(v > 0)) return toast('Введите, сколько получилось', 'bad');
    const pair = closePair ? closePair.meta() : null;
    if (closePair && !pair) return toast(closePair.error() || 'Проверьте листья и ветки', 'bad');
    // Выход сильно отличается от ожидаемого — переспрашиваем и просим комментарий
    if (a.expected > 0 && Math.abs(dev(v)) >= 15) {
      if (!confirm(`Выход ${fmtNum(v)} ${a.unit}, а ожидалось ≈ ${fmtNum(a.expected)} ${a.unit}. Всё верно?`)) return;
      if (!comment.value.trim()) { comment.focus(); return toast('Напишите в комментарии, почему выход другой', 'bad'); }
    }
    saveBtn.disabled = true;
    const madeAt = labelBox ? labelBox.madeAt : startedAt;
    const pairNote = closePair ? closePair.summary() : '';
    await enqueue({ type: 'processingClose', name: session.name, pin: session.pin, actId: a.id, act: a.act,
      qty: v, unit: a.unit, comment: comment.value.trim(), pair });
    toast('Акт закрыт');
    stack.pop(); // экран закрытия в истории заменяем на «Акт закрыт» + этикетка
    go(screenActDone, {
      title: 'Акт закрыт',
      name: a.item || '',
      madeAt,
      note: 'Дата производства — время начала акта: время закрытия в таблице не хранится.' +
        (pairNote ? ' ' + pairNote : ''),
    });
  });
  root.append(
    h('p', { class: 'label' }, a.act),
    h('p', { class: 'muted' }, `Начат ${fmtDateTime(a.date)} · ${a.name}${a.local ? ' · ещё не отправлен' : ''}`),
    h('div', { class: 'act-summary' }, ...(a.inputs || []).map(i =>
      h('div', { class: 'act-line' }, h('span', {}, i.item), h('span', {}, `${fmtNum(i.qty)} ${i.unit}` +
        (i.clean ? ` (чистый ${fmtNum(i.clean)})` : ''))))),
    a.comment ? h('p', { class: 'muted' }, '💬 ' + a.comment) : null,
    h('p', { class: 'label' }, `Получилось: ${a.item}, ${a.unit}`),
    a.expected > 0 ? h('p', { class: 'hint left' }, `Ожидается ≈ ${fmtNum(a.expected)} ${a.unit} · ${a.basis}`) : null,
    closePair ? closePair.el : qty,
    info, labelSlot, comment, saveBtn);
  setTimeout(() => (closePair ? closePair.focus() : qty.focus()), 50);
  return root;
}

// =====================================================================
//  ЭКРАН: ПЕРЕНОС / СПИСАНИЕ (одна форма на оба случая)
// =====================================================================
function screenItemsForm(type) {
  const isTransfer = type === 'transfer';
  const form = { direction: '', reason: '', comment: '', lines: [{ item: null, qty: '' }] };

  const root = h('main', { class: 'screen' }, header(isTransfer ? 'Перенос' : 'Списание'));

  // --- Направление или причина: выбор кнопками ---
  const choices = isTransfer ? config.directions : config.reasons;
  const choiceBox = h('div', { class: 'chips' }, choices.map(c =>
    h('button', {
      class: 'chip',
      onclick: (e) => {
        if (isTransfer) form.direction = c; else form.reason = c;
        choiceBox.querySelectorAll('.chip').forEach(x => x.classList.remove('on'));
        e.currentTarget.classList.add('on');
      },
    }, c)));

  // --- Строки с позициями ---
  const linesBox = h('div', { class: 'lines' });
  function drawLines() {
    linesBox.replaceChildren(...form.lines.map((line, i) => {
      const qty = h('input', {
        type: 'text', inputmode: 'decimal', placeholder: '0', class: 'qty', value: line.qty,
        oninput: (e) => { line.qty = e.target.value; },
      });
      return h('div', { class: 'line' },
        h('button', {
          class: 'pick' + (line.item ? '' : ' empty'),
          onclick: () => openItemPicker(item => { line.item = item; drawLines(); qtyFocus(i); }),
        }, line.item ? line.item.name : 'Выбрать позицию'),
        qty,
        h('span', { class: 'unit' }, line.item ? line.item.unit : ''),
        form.lines.length > 1
          ? h('button', { class: 'x', 'aria-label': 'Удалить строку', onclick: () => { form.lines.splice(i, 1); drawLines(); } }, '✕')
          : h('span', { class: 'x-space' }),
      );
    }));
  }
  function qtyFocus(i) { setTimeout(() => linesBox.querySelectorAll('.qty')[i]?.focus(), 50); }
  drawLines();

  const comment = h('textarea', { rows: '2', placeholder: 'Комментарий (необязательно)', oninput: e => { form.comment = e.target.value; } });
  const saveBtn = h('button', { class: 'primary' }, 'Сохранить');

  saveBtn.addEventListener('click', async () => {
    // Проверки до сохранения — чтобы в таблицу не попадал мусор
    if (isTransfer && !form.direction) return toast('Выберите направление', 'bad');
    if (!isTransfer && !form.reason) return toast('Выберите причину', 'bad');
    const filled = form.lines.filter(l => l.item || l.qty);
    if (filled.length === 0) return toast('Добавьте хотя бы одну позицию', 'bad');
    for (const l of filled) {
      if (!l.item) return toast('В одной из строк не выбрана позиция', 'bad');
      const q = parseQty(l.qty);
      if (!(q > 0)) return toast(`Проверьте количество: ${l.item.name}`, 'bad');
    }

    saveBtn.disabled = true; // защита от двойного нажатия
    for (const l of filled) {
      await enqueue({
        type,
        name: session.name,
        pin: session.pin,
        item: l.item.name,
        unit: l.item.unit,
        qty: parseQty(l.qty),
        direction: isTransfer ? form.direction : undefined,
        reason: isTransfer ? undefined : form.reason,
        comment: form.comment.trim(),
      });
    }
    toast(`Сохранено: ${filled.length} поз.`);
    resetTo(screenHome);
  });

  root.append(
    h('p', { class: 'label' }, isTransfer ? 'Направление' : 'Причина'), choiceBox,
    h('p', { class: 'label' }, 'Позиции'), linesBox,
    h('button', { class: 'secondary', onclick: () => { form.lines.push({ item: null, qty: '' }); drawLines(); } }, '+ Ещё позиция'),
    comment, saveBtn,
  );
  return root;
}

/** Выбор позиции: поиск + список по категориям + «нет в списке». */
function openItemPicker(onPick) {
  const overlay = h('div', { class: 'overlay' });
  const close = () => overlay.remove();
  const search = h('input', { type: 'search', placeholder: 'Поиск позиции…', class: 'search' });
  const list = h('div', { class: 'picker-list' });

  function draw() {
    const q = search.value.trim().toLowerCase();
    const items = config.items.filter(it => !q || it.name.toLowerCase().includes(q));
    const groups = {};
    items.forEach(it => { (groups[it.category] = groups[it.category] || []).push(it); });
    list.replaceChildren(
      ...Object.entries(groups).map(([cat, arr]) => h('div', {},
        h('p', { class: 'group' }, cat),
        ...arr.map(it => h('button', { class: 'row', onclick: () => { close(); onPick(it); } },
          h('span', {}, it.name), h('span', { class: 'muted' }, it.unit))),
      )),
      customItemBlock(),
    );
  }

  // Позиции нет в справочнике — можно ввести вручную (менеджер потом добавит её в справочник)
  function customItemBlock() {
    const name = h('input', { type: 'text', placeholder: 'Название', value: search.value.trim() });
    const unit = h('select', {}, config.units.map(u => h('option', { value: u }, u)));
    return h('div', { class: 'custom' },
      h('p', { class: 'group' }, 'Нет в списке?'),
      h('div', { class: 'custom-row' }, name, unit,
        h('button', {
          class: 'secondary',
          onclick: () => {
            const n = name.value.trim();
            if (!n) return toast('Введите название', 'bad');
            close();
            onPick({ name: n, unit: unit.value, category: 'Вручную' });
          },
        }, 'OK')));
  }

  search.addEventListener('input', draw);
  overlay.append(h('div', { class: 'sheet' },
    h('div', { class: 'sheet-head' }, search, h('button', { class: 'x', onclick: close, 'aria-label': 'Закрыть' }, '✕')),
    list));
  document.body.append(overlay);
  draw();
  setTimeout(() => search.focus(), 50);
}


// =====================================================================
//  ЭКРАН: ФОТО УБОРКИ — этаж → съёмка до трёх кадров → одна отправка
// =====================================================================
//  Поток по просьбе владельца: «просто 1 этаж, три фото, а нейронка сама
//  разделит их по категориям и проверит». Поэтому выбора зоны в основном
//  пути больше нет:
//    1. бармен выбирает ЭТАЖ;
//    2. снимает до трёх кадров (счётчик «1 из 3», переснять можно любой);
//    3. жмёт «Отправить» один раз — все кадры уходят в очередь пачкой с
//       общим id прохода (runId), чтобы в истории это была одна смена;
//    4. сервер сам определяет зону каждого кадра из списка зон ЭТОГО этажа
//       и проверяет по критериям найденной зоны;
//    5. если зона не определена (уверенность ниже 0.6) — вердикт не
//       выдумывается: бармен выбирает зону вручную на экране результата,
//       и снимок перепроверяется по критериям выбранной зоны.
//  Стоп-лист остаётся отдельным режимом: он по-прежнему снимается вручную
//  и не идёт в проверку чистоты.
const PHOTO_RUN_MAX = 3;                 // кадров за один проход
const PHOTO_ZONE_UNKNOWN = 'зона не определена';

//  Сервер отдаёт config.photoZones: [{zone, floor}] и config.photoRefs:
//  [{zone, floor, active, total}]. Список зон фиксированный и все зоны
//  размечены по этажам, поэтому группы «Без этажа» на экране нет.
function photoZoneGroups() {
  const src = (config && Array.isArray(config.photoZones) && config.photoZones.length)
    ? config.photoZones
    : ((config && config.zones) || []).map(zone => ({ zone: zone, floor: '1' }));
  const groups = new Map();
  src.forEach(item => {
    const zone = String((item && item.zone) || '').trim();
    if (!zone) return;
    // Пустой этаж не показываем как «Без этажа»: относим зону к 1 этажу,
    // чтобы бармен её не потерял, даже если в таблице забыли этаж.
    const floor = String((item && item.floor) || '').trim() || '1';
    if (!groups.has(floor)) groups.set(floor, []);
    if (!groups.get(floor).includes(zone)) groups.get(floor).push(zone);
  });
  // Этажи: числа по возрастанию, потом текст.
  const floors = [...groups.keys()];
  floors.sort((a, b) => {
    const na = parseInt(a, 10), nb = parseInt(b, 10);
    const fa = isFinite(na), fb = isFinite(nb);
    if (fa && fb && na !== nb) return na - nb;
    if (fa !== fb) return fa ? -1 : 1;
    return a.localeCompare(b, 'ru');
  });
  return { groups: groups, floors: floors };
}

function floorLabel(floor) {
  const f = String(floor || '').trim();
  if (!f) return 'Без этажа';
  return /^\d+$/.test(f) ? f + ' этаж' : f;
}

function zonesWord(n) {
  const d = n % 10, dd = n % 100;
  if (d === 1 && dd !== 11) return 'зона';
  if (d >= 2 && d <= 4 && (dd < 12 || dd > 14)) return 'зоны';
  return 'зон';
}

function screenPhoto(initialArg) {
  // Можно войти объектом {stop, floor} — так приходит стоп-лист с этажа.
  const opts = (initialArg && typeof initialArg === 'object') ? initialArg : {};
  const form = {
    mode: opts.stop === true ? 'stop' : 'zone',
    stopFloor: String(opts.floor || '1'),
    comment: '',
    photos: [],
  };
  if (STOP_FLOORS_UI.indexOf(form.stopFloor) < 0) form.stopFloor = '1';
  const all = photoZoneGroups();

  const root = h('main', { class: 'screen' }, header('Фото уборки'));

  // Переключатель «фото зоны / стоп-лист». Стоп-лист — отдельный режим:
  // зона и проверка чистоты ему не нужны, но этаж обязателен.
  const modeZoneBtn = h('button', { class: 'chip', type: 'button', 'aria-pressed': 'false', onclick: () => setMode('zone') }, '📷 Фото зоны');
  const modeStopBtn = h('button', { class: 'chip', type: 'button', 'aria-pressed': 'false', onclick: () => setMode('stop') }, '📋 Стоп-лист');
  const modeBox = h('div', { class: 'chips photo-mode' }, modeZoneBtn, modeStopBtn);

  // Этаж — единственный выбор основного пути.
  const floorBox = h('div', { class: 'photo-floors' });
  const floorsStep = h('section', { class: 'photo-step' },
    h('p', { class: 'label' }, 'Этаж'),
    h('p', { class: 'muted photo-floor-hint' }, 'Выберите этаж — снимете до трёх кадров. Зоны ИИ определит сам.'),
    floorBox);

  const stopFloorBox = h('div', { class: 'chips stop-floor-chips' });
  const stopFloorStep = h('section', { class: 'photo-step', hidden: true },
    h('p', { class: 'label' }, 'Этаж стоп-листа'),
    h('p', { class: 'muted photo-floor-hint' }, 'Стоп-лист свой на каждом этаже — выберите этаж до снимка.'),
    stopFloorBox);
  const stopHint = h('section', { class: 'photo-step photo-stop-hint', hidden: true },
    h('p', { class: 'label' }, 'Стоп-лист'),
    h('p', { class: 'muted' }, 'Сфотографируйте экран планшета с двумя колонками — «Блюда на остатке» и «СТОП-ЛИСТ». В стоп пойдёт объединение: позиции из правой колонки и всё, где слева остаток 0. Кухня и служебные строки отсекаются по листу «Кухня».'));

  function drawFloors() {
    floorBox.replaceChildren(...all.floors.map(f => {
      const count = (all.groups.get(f) || []).length;
      return h('button', {
        class: 'floor-btn',
        type: 'button',
        onclick: () => { if (form.mode === 'zone') go(screenPhotoShoot, f); },
      },
        h('span', { class: 'floor-name' }, floorLabel(f)),
        h('span', { class: 'floor-sub' }, `${count} ${zonesWord(count)}`));
    }));
  }

  function drawStopFloors() {
    stopFloorBox.replaceChildren(...STOP_FLOORS_UI.map(f => {
      const on = f === form.stopFloor;
      return h('button', {
        class: 'chip' + (on ? ' on' : ''), type: 'button', 'aria-pressed': on ? 'true' : 'false',
        onclick: () => { form.stopFloor = f; drawStopFloors(); },
      }, stopFloorText(f));
    }));
  }

  // Фото стоп-листа — как раньше: камера/галерея, превью, комментарий.
  const previews = h('div', { class: 'previews' });
  function drawPreviews() {
    previews.replaceChildren(...form.photos.map((src, i) =>
      h('div', { class: 'preview' }, h('img', { src, alt: '' }),
        h('button', { class: 'x', onclick: () => { form.photos.splice(i, 1); drawPreviews(); } }, '✕'))));
  }
  const camInput = h('input', { type: 'file', accept: 'image/*', capture: 'environment', hidden: true });
  const galInput = h('input', { type: 'file', accept: 'image/*', multiple: true, hidden: true });
  async function onFiles(e) {
    const files = [...e.target.files];
    e.target.value = '';
    for (const f of files) {
      try { form.photos.push(await compressImage(f)); } catch (err) { toast('Не удалось обработать фото', 'bad'); }
    }
    drawPreviews();
  }
  camInput.addEventListener('change', onFiles);
  galInput.addEventListener('change', onFiles);

  const comment = h('textarea', { rows: '2', placeholder: 'Комментарий (необязательно)', oninput: e => { form.comment = e.target.value; } });
  const saveBtn = h('button', { class: 'primary' }, 'Сохранить');
  saveBtn.addEventListener('click', async () => {
    if (form.photos.length === 0) return toast('Добавьте фото стоп-листа', 'bad');
    saveBtn.disabled = true;
    const records = [];
    try {
      for (const image of form.photos) {
        records.push(await enqueue({
          type: 'photo', name: session.name, pin: session.pin,
          zone: STOP_ZONE_NAME, image, comment: form.comment.trim(),
          stopList: true, floor: form.stopFloor,
        }));
      }
    } catch (e) {
      saveBtn.disabled = false;
      return toast('Не удалось сохранить фото', 'bad');
    }
    if (!navigator.onLine) {
      toast('Снимок сохранён — распознаем, когда появится связь');
      resetTo(screenStopList);
      return;
    }
    resetTo(screenStopListPhoto, records);
  });

  const stopForm = h('section', { class: 'photo-step photo-form', hidden: true },
    h('p', { class: 'label' }, 'Фото стоп-листа'),
    h('div', { class: 'two' },
      h('button', { class: 'secondary', onclick: () => camInput.click() }, '📷 Камера'),
      h('button', { class: 'secondary', onclick: () => galInput.click() }, '🖼 Галерея')),
    camInput, galInput, previews, comment, saveBtn);

  function setMode(m) {
    if (form.mode === m) return;
    form.mode = m;
    drawMode();
  }
  function drawMode() {
    const stop = form.mode === 'stop';
    modeZoneBtn.classList.toggle('on', !stop);
    modeStopBtn.classList.toggle('on', stop);
    modeZoneBtn.setAttribute('aria-pressed', stop ? 'false' : 'true');
    modeStopBtn.setAttribute('aria-pressed', stop ? 'true' : 'false');
    floorsStep.hidden = stop;
    stopFloorStep.hidden = !stop;
    stopHint.hidden = !stop;
    stopForm.hidden = !stop;
  }

  root.append(
    h('section', { class: 'photo-step' },
      h('p', { class: 'label' }, 'Что фотографируем'),
      modeBox),
    floorsStep, stopFloorStep, stopHint, stopForm,
    h('button', { class: 'link photo-history-link', onclick: () => go(screenPhotoHistory) }, 'История снимков'),
  );
  drawFloors();
  drawStopFloors();
  drawPreviews();
  drawMode();
  return root;
}

/**
 * Съёмка прохода: до трёх кадров и ОДНА отправка.
 * opts.zone — режим «переснять конкретный кадр» (зону уже знаем, кадр один).
 *
 * Здесь же блок «Стоп-лист»: один снимок экрана планшета, свой этаж и свой
 * путь обработки (распознавание текста, дни в стопе). Он не входит в три
 * кадра зон и не проверяется на чистоту; уходит тем же `runId`, что и кадры,
 * чтобы в истории проход был одной сменой.
 */
function screenPhotoShoot(floor, opts = {}) {
  const groups = photoZoneGroups();
  const floors = groups.floors.length ? groups.floors : ['1'];
  const form = {
    floor: String(floor || '1'),
    zone: String(opts.zone || ''),
    photos: [],
    retake: -1,
    comment: '',
    sending: false,
    stop: '',                 // data-URL снимка стоп-листа
    stopFloor: String(opts.stopFloor || floor || '1'),
    stopFloorOpen: false,
  };
  if (floors.indexOf(form.stopFloor) < 0) form.stopFloor = floors[0];
  const max = form.zone ? 1 : PHOTO_RUN_MAX;
  const root = h('main', { class: 'screen' }, header(form.zone ? 'Переснять кадр' : 'Фото уборки'));
  const counter = h('p', { class: 'photo-shot-counter' });
  const hint = h('p', { class: 'muted photo-shot-hint' });
  const slots = h('div', { class: 'photo-shot-grid' });
  const sendBtn = h('button', { class: 'primary photo-shot-send' }, 'Отправить');
  const retakeBtn = h('button', { class: 'secondary photo-shot-retake' }, 'Переснять');
  const shutter = h('button', { class: 'photo-shutter', type: 'button', onclick: () => openCamera(-1) },
    h('span', { class: 'photo-shutter-ico', 'aria-hidden': 'true' }, '📷'),
    h('span', { class: 'photo-shutter-label' }, 'Снять'));

  const camInput = h('input', { type: 'file', accept: 'image/*', capture: 'environment', hidden: true });
  const galInput = h('input', { type: 'file', accept: 'image/*', multiple: true, hidden: true });

  /** Открыть камеру: index ≥ 0 — переснять этот кадр, -1 — добавить новый. */
  function openCamera(index) {
    form.retake = index;
    camInput.click();
  }

  async function addFiles(files) {
    for (const f of files) {
      let image;
      try { image = await compressImage(f); } catch (e) { toast('Не удалось обработать фото', 'bad'); continue; }
      if (form.retake >= 0 && form.retake < form.photos.length) {
        form.photos[form.retake] = image;
        form.retake = -1;
      } else if (form.photos.length < max) {
        form.photos.push(image);
      }
    }
    form.retake = -1;
    draw();
  }
  camInput.addEventListener('change', e => { const files = [...e.target.files]; e.target.value = ''; addFiles(files); });
  galInput.addEventListener('change', e => { const files = [...e.target.files]; e.target.value = ''; addFiles(files); });

  // ---------- стоп-лист: отдельный снимок, свой путь обработки ----------
  const stopCamInput = h('input', { type: 'file', accept: 'image/*', capture: 'environment', hidden: true });
  const stopGalInput = h('input', { type: 'file', accept: 'image/*', hidden: true });
  const stopCard = h('section', { class: 'photo-stop-block', hidden: !!form.zone });
  const stopPreview = h('div', { class: 'photo-stop-preview' });
  const stopChoose = h('div', { class: 'photo-stop-choose' },
    h('button', { class: 'secondary', type: 'button', onclick: () => { stopCamInput.click(); } }, '📷 Снять'),
    h('button', { class: 'secondary', type: 'button', onclick: () => { stopGalInput.click(); } }, '🖼 Из галереи'));
  const stopFloorLine = h('p', { class: 'photo-stop-floor' });
  const stopFloorChips = h('div', { class: 'chips photo-stop-floors' });
  const stopHead = h('div', { class: 'photo-stop-head' },
    h('div', {},
      h('p', { class: 'label' }, 'Стоп-лист'),
      stopFloorLine),
    h('span', { class: 'photo-stop-badge' }, 'не входит в 3 кадра'));

  async function addStopFiles(files) {
    const file = files && files[0];
    if (!file) return;
    try { form.stop = await compressImage(file); } catch (e) { toast('Не удалось обработать фото', 'bad'); return; }
    draw();
  }
  stopCamInput.addEventListener('change', e => { const files = [...e.target.files]; e.target.value = ''; addStopFiles(files); });
  stopGalInput.addEventListener('change', e => { const files = [...e.target.files]; e.target.value = ''; addStopFiles(files); });

  function drawStop() {
    const on = !!form.stop;
    stopPreview.replaceChildren(...(on ? [
      h('div', { class: 'photo-shot-slot' },
        h('img', { src: form.stop, alt: 'Снимок стоп-листа' }),
        h('div', { class: 'photo-shot-tools' },
          h('button', {
            class: 'photo-shot-tool', type: 'button', 'aria-label': 'Переснять стоп-лист',
            onclick: () => { stopCamInput.click(); },
          }, '↻'),
          h('button', {
            class: 'photo-shot-tool', type: 'button', 'aria-label': 'Убрать снимок стоп-листа',
            onclick: () => { form.stop = ''; draw(); },
          }, '✕'))),
    ] : []));
    stopChoose.hidden = on;
    stopFloorLine.replaceChildren(
      'Этаж: ', h('b', {}, floorLabel(form.stopFloor)), ' · ',
      h('button', {
        class: 'link photo-stop-floor-change', type: 'button',
        onclick: () => { form.stopFloorOpen = !form.stopFloorOpen; draw(); },
      }, 'изменить'));
    stopFloorChips.replaceChildren(...floors.map(f =>
      h('button', {
        class: 'chip' + (f === form.stopFloor ? ' on' : ''), type: 'button',
        onclick: () => { form.stopFloor = f; form.stopFloorOpen = false; draw(); },
      }, floorLabel(f))));
    stopFloorChips.hidden = !form.stopFloorOpen;
  }

  function draw() {
    const n = form.photos.length;
    counter.textContent = n + ' из ' + max;
    hint.textContent = form.zone
      ? 'Проверим по этой же зоне: ' + form.zone
      : (n >= max ? 'Все кадры сняты — отправляйте.' : 'Зоны определит ИИ — выбирать вручную не нужно.');
    slots.replaceChildren(...form.photos.map((src, i) =>
      h('div', { class: 'photo-shot-slot' },
        h('img', { src, alt: 'Кадр ' + (i + 1) }),
        h('span', { class: 'photo-shot-no' }, String(i + 1)),
        h('div', { class: 'photo-shot-tools' },
          h('button', { class: 'photo-shot-tool', type: 'button', 'aria-label': 'Переснять кадр ' + (i + 1), onclick: () => openCamera(i) }, '↻'),
          h('button', { class: 'photo-shot-tool', type: 'button', 'aria-label': 'Убрать кадр ' + (i + 1), onclick: () => { form.photos.splice(i, 1); draw(); } }, '✕')))));
    shutter.hidden = n >= max;
    retakeBtn.disabled = n === 0;
    sendBtn.disabled = (n === 0 && !form.stop) || form.sending;
    sendBtn.textContent = form.sending ? 'Отправляем…' : 'Отправить';
    drawStop();
  }

  retakeBtn.addEventListener('click', () => { if (form.photos.length) openCamera(form.photos.length - 1); });

  sendBtn.addEventListener('click', async () => {
    if ((!form.photos.length && !form.stop) || form.sending) return;
    form.sending = true;
    draw();
    const runId = newId();
    const records = [];
    try {
      for (const image of form.photos) {
        const rec = {
          type: 'photo', name: session.name, pin: session.pin,
          runId, floor: form.floor, image, comment: form.comment.trim(),
        };
        if (form.zone) rec.zone = form.zone; else rec.autoZone = true;
        records.push(await enqueue(rec));
      }
      // Снимок стоп-листа идёт существующим путём: stopList + свой этаж.
      if (form.stop) {
        records.push(await enqueue({
          type: 'photo', name: session.name, pin: session.pin,
          runId, floor: form.stopFloor, zone: STOP_ZONE_NAME, stopList: true,
          image: form.stop, comment: form.comment.trim(),
        }));
      }
    } catch (e) {
      form.sending = false;
      draw();
      return toast('Не удалось сохранить фото', 'bad');
    }
    const meta = {
      floor: form.floor, runId, zone: form.zone || '',
      stop: !!form.stop, stopFloor: form.stopFloor,
    };
    if (!navigator.onLine) { resetTo(screenPhotoSent, records, meta, { offline: true }); return; }
    resetTo(screenPhotoChecking, records, meta);
  });

  const comment = h('textarea', { rows: '2', placeholder: 'Комментарий ко всем кадрам (необязательно)', oninput: e => { form.comment = e.target.value; } });

  root.append(
    h('section', { class: 'photo-shot-top' },
      h('p', { class: 'label' }, form.zone ? 'Зона: ' + form.zone : floorLabel(form.floor)),
      counter,
      hint),
    shutter,
    h('div', { class: 'photo-shot-actions' },
      retakeBtn,
      h('button', { class: 'secondary', type: 'button', onclick: () => galInput.click() }, '🖼 Из галереи')),
    slots,
    camInput, galInput,
    h('div', { class: 'photo-stop-wrap', hidden: !!form.zone },
      stopCard,
      h('p', { class: 'muted photo-stop-hint' },
        'Сфотографируйте экран планшета с колонками «Блюда на остатке» и «СТОП-ЛИСТ»: распознаем позиции и дни в стопе. Проверка чистоты не запускается.')),
    stopCamInput, stopGalInput,
    comment,
    sendBtn,
  );
  stopCard.append(stopHead, stopChoose, stopPreview, stopFloorChips);
  draw();
  return root;
}


// ---------------------------------------------------------------------
//  Проверка прохода: «Проверяем…» → сводка по трём кадрам.
//  Вердикт приходит с сервера в ответе submit (sync кладёт его в sent)
//  или отдельным GET photoVerdict по ID записи.
// ---------------------------------------------------------------------
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/** Ждём вердикты по своим записям, но не дольше timeoutMs. */
async function waitPhotoVerdicts_(records, timeoutMs, onProgress) {
  const byId = new Map();
  const nextTry = new Map();
  const started = Date.now();
  const report = () => {
    if (typeof onProgress !== 'function') return;
    try { onProgress(byId.size); } catch (e) { /* прогресс не должен мешать */ }
  };
  while (Date.now() - started < timeoutMs && byId.size < records.length) {
    for (const rec of records) {
      if (byId.has(rec.id)) continue;
      let v = null;
      const sent = await db.get('sent', rec.id);
      if (sent && sent.server && sent.server.level) v = sent.server;
      if (!v) {
        const q = await db.get('queue', rec.id);
        if (q && q.status === 'rejected') {
          v = { level: 'unclear', verdict: 'не проверено', notes: q.error || 'запись отклонена', error: q.error || '', items: [] };
        } else if (!q) {
          // Запись ушла, но вердикта в sent нет (например, duplicate после обрыва) —
          // спрашиваем сервер по ID, не чаще раза в 1,5 секунды.
          const now = Date.now();
          if (navigator.onLine && now >= (nextTry.get(rec.id) || 0)) {
            nextTry.set(rec.id, now + 1500);
            try {
              const res = await apiGet({ action: 'photoVerdict', id: rec.id }, 10000);
              if (res.photo && res.photo.level) v = res.photo;
            } catch (e) { /* нет связи — попробуем ещё раз */ }
          }
        }
      }
      if (v) {
        v.id = rec.id;
        if (!v.zone && rec.zone) v.zone = rec.zone;
        if (!v.floor && rec.floor) v.floor = rec.floor;
        if (!v.runId && rec.runId) v.runId = rec.runId;
        byId.set(rec.id, v);
      }
    }
    report();
    if (byId.size >= records.length) break;
    if (!navigator.onLine) break;
    await sleep(400);
  }
  report();
  return records.map(r => byId.get(r.id)).filter(Boolean);
}

function screenPhotoChecking(records, meta) {
  const progress = h('p', { class: 'muted' }, 'Проверяем зоны и чистоту…');
  const root = h('main', { class: 'screen' }, header('Фото уборки', { showBack: false }),
    h('div', { class: 'photo-checking' },
      h('div', { class: 'photo-spinner', 'aria-hidden': 'true' }),
      h('p', { class: 'photo-checking-title' }, 'Проверяем…'),
      progress));
  (async () => {
    const total = records.length;
    const started = Date.now();
    // Три кадра проверяются по очереди: на кадр уходит ~10–20 с (зона + проверка),
    // поэтому ждём до двух минут и показываем, сколько уже проверено.
    const verdicts = await waitPhotoVerdicts_(records, 120000, n => {
      if (n > 0 && n < total) progress.textContent = 'Проверено ' + n + ' из ' + total + '…';
    });
    const elapsed = Date.now() - started;
    if (elapsed < 900) await sleep(900 - elapsed);
    if (!document.body.contains(root)) return;
    if (!verdicts.length) { resetTo(screenPhotoSent, records, meta, { slow: true }); return; }
    resetTo(screenPhotoRunSummary, records, verdicts, meta);
  })();
  return root;
}

/** «Кадры сохранены»: нет сети или проверка не успела за отведённое время. */
function screenPhotoSent(records, meta, opts = {}) {
  meta = meta || {};
  const slow = !!opts.slow;
  const offline = !!opts.offline || !navigator.onLine;
  const title = slow ? 'Проверка идёт дольше обычного' : (offline ? 'Кадры сохранены' : 'Кадры отправлены');
  const lead = slow
    ? 'Кадры сохранены. Вердикты появятся в истории, как только будут готовы.'
    : (offline
      ? 'Проверим, когда появится связь. Вердикты появятся в истории — все кадры прохода уйдут вместе.'
      : 'Проверка займёт ещё немного времени. Вердикты появятся в истории.');
  return h('main', { class: 'screen' }, header('Фото уборки', { showBack: false }),
    h('section', { class: 'photo-verdict unclear' },
      h('h2', { class: 'photo-verdict-head' },
        h('span', { class: 'photo-verdict-icon', 'aria-hidden': 'true' }, '📶'), title),
      h('p', { class: 'photo-verdict-lead' }, lead),
      h('p', { class: 'photo-verdict-meta' }, `${floorLabel(meta.floor || '1')} · кадров: ${records.length}`),
    ),
    h('div', { class: 'photo-verdict-actions' },
      h('button', { class: 'primary', onclick: () => go(screenPhotoHistory) }, 'История снимков'),
      h('button', { class: 'link photo-close-anyway', onclick: () => resetTo(screenHome) }, 'На главную'),
    ));
}

// ---------------------------------------------------------------------
//  СВОДКА ПРОХОДА: три строки (кадр, зона, вердикт) и общий итог.
//  Зону можно изменить вручную — снимок перепроверится вторым запросом.
// ---------------------------------------------------------------------
const PHOTO_LEVEL_WORD = {
  ok: 'чисто', warn: 'замечания', crit: 'критично',
  unclear: 'не проверено', unchecked: 'не проверено', pending: 'проверяется', stoplist: 'стоп-лист',
};
const PHOTO_LEVEL_SIGN = { ok: '✓', warn: '⚠', crit: '⛔', unclear: '?', unchecked: '?', pending: '…', stoplist: '📋' };
const PHOTO_HIST_BADGE = {
  ok: 'чисто', warn: 'замечания', crit: 'критично', unclear: 'не проверено',
  unchecked: 'не проверено', pending: 'ждёт отправки', stoplist: 'стоп-лист', '': 'без вердикта',
};
// Сколько проходов показывать в истории. Обрезка идёт ПОСЛЕ сортировки по
// дате, поэтому остаются последние по времени, а не «самые плохие».
const PHOTO_HIST_RUNS = 30;

/** «1 замечание», «2 замечания», «5 замечаний». */
function remarksWord(n) {
  const d = n % 10, dd = n % 100;
  if (d === 1 && dd !== 11) return 'замечание';
  if (d >= 2 && d <= 4 && (dd < 12 || dd > 14)) return 'замечания';
  return 'замечаний';
}

/** «1 позиция», «2 позиции», «5 позиций». */
function stopPositionsWord(n) {
  const d = n % 10, dd = n % 100;
  if (d === 1 && dd !== 11) return 'позиция';
  if (d >= 2 && d <= 4 && (dd < 12 || dd > 14)) return 'позиции';
  return 'позиций';
}

function screenPhotoRunSummary(records, verdicts, meta) {
  meta = meta || {};
  const byId = new Map((verdicts || []).map(v => [v.id, v]));
  const items = records.map(rec => ({ rec, v: byId.get(rec.id) || null, picker: false, busy: false }));
  // Стоп-лист идёт своим путём: не входит в три кадра и не считается в итоге
  // по чистоте, поэтому показываем его отдельной карточкой.
  const stopItems = items.filter(it => it.rec.stopList === true);
  const zoneItems = items.filter(it => it.rec.stopList !== true);
  const floorZones = photoZoneGroups().groups.get(String(meta.floor)) || [];
  const root = h('main', { class: 'screen' }, header('Результат проверки', { showBack: false }));
  const list = h('div', { class: 'photo-run-list' });
  const totalBox = h('section', { class: 'photo-run-total' });
  const noteBox = h('div', { class: 'photo-run-notes' });
  const stopBox = h('div', { class: 'photo-stop-results' });

  const levelOf = it => (it.v ? (it.v.zone === PHOTO_ZONE_UNKNOWN ? 'unclear' : (it.v.level || 'unclear')) : 'pending');
  const hasZone = it => !!(it.v && it.v.zone && it.v.zone !== PHOTO_ZONE_UNKNOWN);
  // Для строки «зона не определена» бейдж говорит именно это, а не «не проверено».
  const levelWord = it => (it.v && !hasZone(it) ? 'зона не определена' : (PHOTO_LEVEL_WORD[levelOf(it)] || levelOf(it)));

  async function changeZone(it, zone) {
    if (it.busy) return;
    if (!navigator.onLine) return toast('Нужна связь, чтобы перепроверить снимок', 'bad');
    it.busy = true;
    it.picker = false;
    draw();
    try {
      const res = await apiPost({
        action: 'photoRecheck', id: it.rec.id, zone: zone,
        name: session.name, pin: session.pin, floor: meta.floor, runId: it.rec.runId || meta.runId || '',
      }, 90000);
      if (!res || !res.ok || !res.photo) throw new Error((res && res.error) || 'пустой ответ сервера');
      const v = res.photo;
      v.id = it.rec.id;
      if (!v.runId) v.runId = it.rec.runId || meta.runId || '';
      if (!v.floor) v.floor = meta.floor || '';
      it.v = v;
      // Обновляем и локальную копию вердикта, чтобы история видела новую зону.
      try {
        const sent = await db.get('sent', it.rec.id);
        if (sent) await db.put('sent', { ...sent, zone: v.zone || zone, server: v });
      } catch (e) { /* история обновится со следующего чтения */ }
      toast('Зона изменена — снимок перепроверен');
    } catch (e) {
      toast('Не удалось перепроверить: ' + e.message, 'bad');
    } finally {
      it.busy = false;
      draw();
    }
  }

  function retake(it) {
    const zone = hasZone(it) ? it.v.zone : '';
    go(screenPhotoShoot, meta.floor, zone ? { zone: zone } : {});
  }

  function zonePicker(it) {
    return h('div', { class: 'photo-run-picker' },
      h('p', { class: 'label' }, 'Зона этого этажа'),
      floorZones.length
        ? h('div', { class: 'chips' }, floorZones.map(z =>
            h('button', {
              class: 'chip' + (hasZone(it) && it.v.zone === z ? ' on' : ''),
              type: 'button', disabled: it.busy,
              onclick: () => changeZone(it, z),
            }, z)))
        : h('p', { class: 'muted' }, 'На этом этаже нет зон в таблице — проверьте «Эталоны уборки».'),
      h('button', { class: 'link', type: 'button', onclick: () => { it.picker = false; draw(); } }, 'Отмена'));
  }

  function rowEl(it, index) {
    const level = levelOf(it);
    const cls = level === 'unchecked' ? 'unclear' : level;
    const zoneName = hasZone(it) ? it.v.zone : (it.v ? 'не определена' : '—');
    const notes = it.v && it.v.notes ? String(it.v.notes) : '';
    return h('article', { class: 'photo-run-row ' + cls },
      h('div', { class: 'photo-run-thumb' },
        h('img', { src: it.rec.image, alt: 'Кадр ' + (index + 1) }),
        h('span', { class: 'photo-run-thumb-no' }, String(index + 1))),
      h('div', { class: 'photo-run-body' },
        h('div', { class: 'photo-run-zone' },
          h('span', { class: 'photo-run-zone-label' }, 'Зона: '),
          h('b', {}, zoneName),
          it.busy
            ? h('span', { class: 'muted' }, ' · перепроверяем…')
            : [
                h('span', { class: 'photo-run-zone-sep' }, ' · '),
                h('button', {
                  class: 'link photo-zone-change', type: 'button',
                  onclick: () => { it.picker = !it.picker; draw(); },
                }, hasZone(it) ? 'изменить' : 'выбрать зону'),
              ]),
        hasZone(it) && it.v.zoneAuto === false
          ? h('p', { class: 'photo-run-auto' }, 'зону выбрали вручную') : null,
        h('div', { class: 'photo-run-verdict' },
          h('span', { class: 'photo-run-badge ' + cls },
            h('span', { 'aria-hidden': 'true' }, PHOTO_LEVEL_SIGN[level] || '?'),
            ' ' + levelWord(it)),
          it.v && it.v.zoneConfidence !== null && it.v.zoneConfidence !== undefined && hasZone(it) && it.v.zoneAuto
            ? h('span', { class: 'muted photo-run-conf' }, '· уверенность зоны ' + Math.round(Number(it.v.zoneConfidence) * 100) + '%')
            : null),
        notes && (level === 'crit' || level === 'warn')
          ? h('p', { class: 'photo-run-notes-row' }, notes) : null,
        !hasZone(it) && it.v
          ? h('p', { class: 'photo-run-notes-row' }, 'Зона не определена — выберите её, и снимок перепроверится по критериям этой зоны.')
          : null,
        level === 'crit'
          ? h('button', { class: 'secondary photo-run-retake', type: 'button', onclick: () => retake(it) }, 'Переснять этот кадр')
          : null,
        it.picker ? zonePicker(it) : null));
  }

  function stopCardEl() {
    const it = stopItems[0];
    if (!it) return null;
    const v = it.v;
    const sl = v && v.stoplist;
    const pending = !v;
    const ok = !!(sl && sl.ok);
    const positions = sl && Array.isArray(sl.stop) ? sl.stop.length : 0;
    const zeroStock = sl && Array.isArray(sl.stop) ? sl.stop.filter(x => x.origin === 'stock').length : 0;
    const kitchen = sl && Array.isArray(sl.excluded) ? sl.excluded.length : 0;
    const reason = (sl && sl.reason) || (v && v.error) || 'неизвестная причина';
    return h('section', { class: 'photo-stop-result' + (pending ? ' pending' : ok ? ' ok' : ' bad') },
      h('div', { class: 'photo-stop-result-head' },
        h('b', {}, 'Стоп-лист · ' + floorLabel(it.rec.floor || meta.stopFloor || '1')),
        h('span', { class: 'photo-hist-badge ' + (pending ? 'pending' : ok ? 'stoplist' : 'unclear') },
          pending ? 'распознаём' : ok ? 'распознан' : 'не распознан')),
      pending
        ? h('p', { class: 'photo-stop-result-text' }, 'Распознаём позиции…')
        : null,
      ok
        ? h('p', { class: 'photo-stop-result-text' },
            'распознано ' + positions + ' ' + stopPositionsWord(positions) + ', из них по нулевому остатку ' +
            zeroStock + ', кухня отсечена ' + kitchen + '.')
        : (!pending ? h('p', { class: 'photo-stop-result-text' }, 'Не удалось распознать: ' + reason) : null),
      h('div', { class: 'photo-stop-result-actions' },
        !pending && !ok
          ? h('button', {
              class: 'secondary', type: 'button',
              onclick: () => go(screenStopListManual, it.rec.floor || meta.stopFloor || '1'),
            }, 'Ввести позицию вручную')
          : null,
        h('button', { class: 'link', type: 'button', onclick: () => go(screenStopList) }, 'Открыть стоп-лист')));
  }

  function draw() {
    list.replaceChildren(...zoneItems.map(rowEl));
    // Проход без кадров зон (только стоп-лист): итог по чистоте не показываем.
    totalBox.hidden = zoneItems.length === 0;
    noteBox.hidden = zoneItems.length === 0;
    const crit = zoneItems.filter(it => levelOf(it) === 'crit').length;
    const warn = zoneItems.filter(it => levelOf(it) === 'warn').length;
    const pending = zoneItems.filter(it => !it.v).length;
    const unknown = zoneItems.filter(it => it.v && !hasZone(it)).length;

    totalBox.className = 'photo-run-total ' + (crit ? 'crit' : warn ? 'warn' : 'ok');
    let totalText;
    if (pending) {
      totalText = 'Проверяем ещё ' + pending + ' ' + (pending === 1 ? 'кадр' : 'кадра') + ' — итог появится в истории.';
    } else if (crit || warn) {
      totalText = [crit ? 'Критично: ' + crit : '', warn ? 'замечания: ' + warn : ''].filter(Boolean).join(', ');
    } else if (unknown) {
      totalText = 'Зона не определена — выберите её вручную.';
    } else {
      totalText = 'Замечаний нет';
    }
    totalBox.replaceChildren(
      h('p', { class: 'photo-run-total-title' }, totalText),
      h('p', { class: 'photo-run-total-meta' },
        floorLabel(meta.floor || '1') + ' · кадров: ' + zoneItems.length +
        (stopItems.length ? ' · стоп-лист: ' + stopItems.length : '') +
        (zoneItems.filter(it => it.v && it.v.zoneAuto).length ? ' · зоны определил ИИ' : '')));

    // Две фотографии одной зоны: обе сохраняются, но бармен должен знать.
    const counts = new Map();
    zoneItems.forEach(it => {
      if (!hasZone(it)) return;
      counts.set(it.v.zone, (counts.get(it.v.zone) || 0) + 1);
    });
    const dup = [...counts.entries()].filter(([, n]) => n > 1);
    noteBox.replaceChildren(...dup.map(([zone, n]) =>
      h('p', { class: 'photo-run-note' },
        (n === 2 ? 'две фотографии одной зоны' : n + ' фотографии одной зоны') + ': ' + zone)));
    const card = stopCardEl();
    stopBox.replaceChildren(...(card ? [card] : []));
  }

  draw();
  root.append(
    h('section', { class: 'photo-step' }, totalBox, noteBox),
    list,
    stopBox,
    h('div', { class: 'photo-verdict-actions' },
      h('button', { class: 'primary', onclick: () => resetTo(screenHome) }, 'Готово'),
      h('button', { class: 'link', onclick: () => go(screenPhotoHistory) }, 'История снимков')));
  return root;
}

/** Последние снимки: одна смена = одна запись с кадрами прохода. */
function screenPhotoHistory() {
  const list = h('div', { class: 'photo-hist-list' }, h('p', { class: 'photo-hist-empty' }, 'Загрузка…'));
  let run = () => {};
  const root = h('main', { class: 'screen' }, header('История фото'),
    h('div', { class: 'photo-hist-tools' },
      h('button', { class: 'link', onclick: () => run(true) }, 'Обновить')),
    list);

  async function load(fresh) {
    let server = (await db.get('kv', 'photoHistory')) || [];
    if (fresh && navigator.onLine) {
      try {
        const res = await apiGet({ action: 'photos', limit: 50 }, 15000);
        server = res.photos || [];
        await db.put('kv', server, 'photoHistory');
      } catch (e) { /* нет сети — показываем кэш */ }
    }
    const queue = (await listQueue()).filter(r => r.type === 'photo');
    const local = queue.map(r => ({
      id: r.id, at: r.createdAt, zone: r.zone || '', level: 'pending', notes: '', local: true,
      runId: r.runId || '', floor: r.floor || '', zoneAuto: !!r.autoZone,
    }));
    const byId = new Map();
    server.forEach(p => byId.set(p.id, p));
    local.forEach(p => { if (!byId.has(p.id)) byId.set(p.id, p); });
    const groups = photoRuns([...byId.values()]);
    if (!document.body.contains(root)) return;
    if (!groups.length) {
      list.replaceChildren(h('p', { class: 'photo-hist-empty' },
        navigator.onLine ? 'Пока нет снимков' : 'Нет сети и нет сохранённой истории'));
    } else {
      // Лимит — только по времени: photoRuns уже отсортировал новые сверху,
      // поэтому в обрезку попадают последние снимки, а не «самые плохие».
      list.replaceChildren(...photoHistoryDays(groups.slice(0, PHOTO_HIST_RUNS)));
    }
  }

  // Сначала кэш, потом свежие данные — строго по очереди, без гонки.
  let chain = Promise.resolve();
  run = fresh => { chain = chain.then(() => load(fresh)).catch(() => {}); };
  run(false);
  if (navigator.onLine) run(true);
  return root;
}

/**
 * Собирает снимки в проходы: один runId = одна смена с тремя кадрами.
 * Старые снимки без runId остаются отдельными строками, как раньше.
 *
 * Порядок — только по времени снимка: новые сверху. Вердикт (критично /
 * замечания / чисто) на порядок не влияет — просьба владельца: «нужно чтобы
 * они шли по датам, а не по качеству уборки». Внутри прохода кадры идут в
 * порядке съёмки (по времени кадра), а не по вердикту.
 */
function photoRuns(items) {
  const rank = { crit: 3, warn: 2, unclear: 1, unchecked: 1, pending: 0, ok: 0, stoplist: 0, '': 0 };
  const map = new Map();
  const groups = [];
  (items || []).forEach(p => {
    const key = p.runId ? 'run:' + p.runId : 'id:' + p.id;
    let g = map.get(key);
    if (!g) {
      g = { key: key, runId: p.runId || '', floor: p.floor || '', at: p.at || '', photos: [] };
      map.set(key, g);
      groups.push(g);
    }
    g.photos.push(p);
    if (!g.floor && p.floor) g.floor = p.floor;
    if (comparePhotoAt(p.at, g.at) > 0) g.at = p.at || '';
  });
  groups.forEach(g => {
    // Кадры одного прохода — в порядке съёмки (от раннего к позднему).
    g.photos.sort((a, b) => comparePhotoAt(a.at, b.at));
    g.level = g.photos.reduce(
      (acc, p) => ((rank[p.level] || 0) > (rank[acc] || 0) ? p.level : acc),
      g.photos[0].level || '');
    g.crit = g.photos.filter(p => p.level === 'crit').length;
    g.warn = g.photos.filter(p => p.level === 'warn').length;
  });
  // Проходы — от новых к старым; вердикт на место в списке не влияет.
  groups.sort((a, b) => comparePhotoAt(b.at, a.at));
  return groups;
}

/** Время снимка в миллисекундах; пустое или битое — 0 (уходит вниз). */
function photoAtMs(at) {
  const t = Date.parse(String(at || ''));
  return isNaN(t) ? 0 : t;
}

/** Сравнение по времени снимка: отрицательное — a раньше b. */
function comparePhotoAt(a, b) {
  const ta = photoAtMs(a), tb = photoAtMs(b);
  if (ta !== tb) return ta - tb;
  return String(a || '').localeCompare(String(b || ''));
}

/** Ключ дня снимка по местному времени: «2026-11-27». Нет даты — ''. */
function photoHistDay(at) {
  const t = photoAtMs(at);
  return t ? dayKey(new Date(t)) : '';
}

/** Заголовок дня: «Сегодня», «Вчера», «24 ноября» (год — если не текущий). */
function photoHistDayLabel(day, now = new Date()) {
  if (!day) return 'Без даты';
  if (day === dayKey(now)) return 'Сегодня';
  const yest = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  if (day === dayKey(yest)) return 'Вчера';
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!m) return 'Без даты';
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  const opts = { day: 'numeric', month: 'long' };
  if (d.getFullYear() !== now.getFullYear()) opts.year = 'numeric';
  return d.toLocaleDateString('ru-RU', opts);
}

/** Проходы (уже от новых к старым) → строки с заголовками дней. */
function photoHistoryDays(groups) {
  const out = [];
  let lastDay = null;
  groups.forEach(g => {
    const day = photoHistDay(g.at);
    if (day !== lastDay) {
      lastDay = day;
      out.push(h('p', { class: 'photo-hist-day' }, photoHistDayLabel(day)));
    }
    out.push(photoRunRow(g));
  });
  return out;
}

function photoRunRow(g) {
  const cls = g.level === 'unchecked' ? 'unclear' : (g.level || 'unclear');
  const grouped = g.photos.length > 1;
  const first = g.photos[0] || {};
  const title = grouped
    ? 'Смена · ' + floorLabel(g.floor || '1')
    : (first.zone || floorLabel(first.floor || ''));
  const badge = PHOTO_HIST_BADGE[g.level] || g.level;
  const inner = grouped
    ? h('div', { class: 'photo-run-group' }, g.photos.map((p, i) =>
        h('div', { class: 'photo-run-group-row' },
          h('span', { class: 'photo-run-group-no' }, String(i + 1)),
          h('span', { class: 'photo-run-group-zone' }, p.zone || PHOTO_ZONE_UNKNOWN),
          h('span', { class: 'photo-hist-badge ' + (p.level === 'unchecked' ? 'unclear' : (p.level || 'unclear')) },
            PHOTO_LEVEL_SIGN[p.level] || '', ' ', PHOTO_LEVEL_WORD[p.level] || PHOTO_HIST_BADGE[p.level] || ''))))
    : null;
  const summary = grouped && (g.crit || g.warn)
    ? h('p', { class: 'photo-run-meta' },
        [g.crit ? 'критично: ' + g.crit : '', g.warn ? 'замечания: ' + g.warn : ''].filter(Boolean).join(', '))
    : null;
  const notes = !grouped && first.notes ? h('p', { class: 'photo-hist-notes' }, first.notes) : null;
  return h('div', { class: 'photo-hist-row ' + cls },
    h('div', { class: 'photo-hist-head' },
      h('b', {}, title),
      h('span', { class: 'photo-hist-badge ' + cls }, badge)),
    h('p', { class: 'photo-hist-date' }, fmtDateTime(g.at) + (first.local ? ' · ждёт отправки' : '')),
    summary,
    inner,
    notes);
}

// =====================================================================
//  ЭКРАН: СТОП-ЛИСТ — по этажам, дни в стопе, остатки, недочёты
// =====================================================================
//  Сервер отдаёт по каждому этажу: текущий список с днями, долгожителей,
//  «убрано преждевременно», «нет в справочнике», недочёты по остаткам
//  (остаток 0.00, а в стопе нет; в стопе, а остаток есть) и «нет данных».
//  Ответ: config.stopList (без истории) и ?action=stopList (с историей).
//  Старый кэш до этажей приводим к тому же виду одной «плоскостью».
const STOP_HISTORY_CACHE = 'stopList';
// Имя зоны для снимка стоп-листа: так он и записывается в «Фото уборки».
// Совпадает с STOP_ZONE на сервере — сервер понимает и флаг stopList, и зону.
const STOP_ZONE_NAME = 'Стоп-лист';
const STOP_FLOORS_UI = ['1', '2'];
const STOP_ALL_FLOORS = 'all';

function stopFloorText(floor) {
  const f = String(floor || '').trim();
  if (!f) return 'Без этажа';
  return /^\d+$/.test(f) ? f + ' этаж' : f;
}

/** «2026-11-24» → «24.11». */
function fmtDay(day) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(day || ''));
  return m ? `${m[3]}.${m[2]}` : '';
}

/** «2026-11-24» → «24.11.2026». */
function fmtDayFull(day) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(day || ''));
  return m ? `${m[3]}.${m[2]}.${m[1]}` : '';
}

function daysWord(n) {
  const d = n % 10, dd = n % 100;
  if (d === 1 && dd !== 11) return 'день';
  if (d >= 2 && d <= 4 && (dd < 12 || dd > 14)) return 'дня';
  return 'дней';
}

/** «3 дня», «1 день», «12 дней». */
function daysLabel(n) {
  const v = Number(n) || 0;
  return `${v} ${daysWord(v)}`;
}

/** Старое состояние (без этажей) приводим к виду с этажами. */
function stopNormalizeState(raw) {
  if (!raw || !raw.ok) return null;
  if (Array.isArray(raw.floors)) return raw;
  const legacy = {
    floor: '', label: 'Без этажа',
    current: raw.current || [], long: raw.long || [], premature: raw.premature || [],
    missingCatalog: raw.missingCatalog || [], returned: raw.returned || [],
    noData: raw.noData || [], stockIssues: [],
    issuesCount: (raw.long || []).length + (raw.missingCatalog || []).length,
    totals: raw.totals || {},
  };
  return Object.assign({}, raw, {
    floors: [legacy],
    summary: [{ floor: '', label: 'Без этажа', inStop: legacy.current.length, long: legacy.long.length, issues: legacy.issuesCount }],
  });
}

function stopListStateNow() {
  return stopNormalizeState(config && config.stopList);
}

/** Теги позиции: по остатку, долго, нет в справочнике, возврат. */
function stopTags(p) {
  const tags = [];
  if (p.fromStock) tags.push(['stock', 'по остатку 0']);
  if (p.long) tags.push(['long', 'долго в стопе']);
  if (!p.inCatalog) tags.push(['catalog', 'нет в справочнике']);
  if (p.premature) tags.push(['premature', 'убрано преждевременно']);
  else if (p.returned) tags.push(['returned', 'была в стопе раньше']);
  return tags;
}

/** Строки недочётов по этажу: дни, справочник, данные. Остатки не сравниваем. */
function stopFloorIssues(f, settings) {
  const checks = (settings && settings.checks) || {};
  const out = [];
  // Долгожители и «нет в справочнике» — сводкой: иначе на большом списке
  // это стена строк, а те же сведения есть в тегах у каждой позиции.
  if (checks.long) {
    const long = f.long || [];
    if (long.length) {
      const names = long.slice(0, 4).map(p => p.name).join(', ');
      out.push(['long', `${long.length} ${positionsWord(long.length)} в стопе ≥ ${(settings && settings.longDays) || 3} дн.: ${names}${long.length > 4 ? '…' : ''}`]);
    }
  }
  if (checks.premature) {
    (f.premature || []).forEach(p => out.push(['premature',
      `${p.name} — убрали ${fmtDay(p.premature.removedAt)} и вернули ${fmtDay(p.premature.returnedAt)}`]));
  }
  if (checks.catalog) {
    const missing = f.missingCatalog || [];
    if (missing.length) {
      const names = missing.slice(0, 4).map(p => p.name).join(', ');
      out.push(['catalog', `Нет в справочнике: ${missing.length} — ${names}${missing.length > 4 ? '…' : ''}`]);
    }
  }
  if (checks.data) {
    (f.noData || []).forEach(n => out.push(['data',
      `${fmtDay(n.day)} — снимок не распознан${n.reason ? ': ' + n.reason : ''}`]));
  }
  return out;
}

function positionsWord(n) {
  const d = n % 10, dd = n % 100;
  if (d === 1 && dd !== 11) return 'позиция';
  if (d >= 2 && d <= 4 && (dd < 12 || dd > 14)) return 'позиции';
  return 'позиций';
}

function fmtQty(v) {
  const n = Number(v);
  if (!isFinite(n)) return String(v);
  return n.toLocaleString('ru-RU', { maximumFractionDigits: 3 });
}

function screenStopList() {
  const root = h('main', { class: 'screen stop-screen' }, header('Стоп-лист'));
  const tools = h('div', { class: 'photo-hist-tools' },
    h('button', { class: 'link', onclick: () => load(true) }, 'Обновить'));
  const body = h('div', { class: 'stop-body' }, h('p', { class: 'muted' }, 'Загрузка…'));
  let data = stopListStateNow();
  let picked = STOP_ALL_FLOORS;

  async function load(fresh) {
    if (fresh && navigator.onLine) {
      try {
        const res = await apiGet({ action: 'stopList' }, 20000);
        const norm = stopNormalizeState(res);
        if (norm) {
          data = norm;
          await db.put('kv', res, STOP_HISTORY_CACHE);
        }
      } catch (e) { /* нет сети — останемся на кэше */ }
    }
    if (!data) data = stopNormalizeState(await db.get('kv', STOP_HISTORY_CACHE));
    if (!document.body.contains(root)) return;
    draw();
  }

  function draw() {
    const s = data;
    const footer = h('div', { class: 'stop-actions' },
      h('button', { class: 'primary', onclick: () => go(screenPhoto, { stop: true, floor: picked === STOP_ALL_FLOORS ? '1' : picked }) }, '📷 Снять стоп-лист'),
      h('button', { class: 'secondary', onclick: () => go(screenStopListManual, picked === STOP_ALL_FLOORS ? '1' : picked) }, '✏️ Ввести позицию'),
      h('button', { class: 'link stop-history-link', onclick: () => go(screenPhotoHistory) }, 'История фото'));

    if (!s) {
      body.replaceChildren(
        h('p', { class: 'hint' }, navigator.onLine
          ? 'Стоп-лист пока пуст: снимите фото в конце смены или введите позицию руками.'
          : 'Нет сети и нет сохранённых данных стоп-листа.'),
        footer);
      return;
    }

    const settings = s.settings || {};
    const floors = (s.floors || []).slice();
    // Если выбранного этажа в данных нет — показываем «Оба этажа».
    const shown = picked === STOP_ALL_FLOORS ? floors : floors.filter(f => f.floor === picked);
    const allIssues = [];
    floors.forEach(f => stopFloorIssues(f, settings).forEach(i => allIssues.push(i)));
    const inStop = picked === STOP_ALL_FLOORS
      ? floors.reduce((a, f) => a + (f.current || []).length, 0)
      : (shown[0] ? (shown[0].current || []).length : 0);
    const longCount = picked === STOP_ALL_FLOORS
      ? floors.reduce((a, f) => a + (f.long || []).length, 0)
      : (shown[0] ? (shown[0].long || []).length : 0);
    const issuesCount = picked === STOP_ALL_FLOORS
      ? allIssues.length
      : (shown[0] ? stopFloorIssues(shown[0], settings).length : 0);

    const summary = h('div', { class: 'stop-summary' },
      h('span', { class: 'stop-count' }, h('b', {}, String(inStop)), ' в стопе'),
      h('span', { class: 'stop-count' + (longCount ? ' alert' : '') }, h('b', {}, String(longCount)), ' долго'),
      h('span', { class: 'stop-count' + (issuesCount ? ' warn' : '') }, h('b', {}, String(issuesCount)),
        ' недочёт' + (issuesCount === 1 ? '' : (issuesCount >= 2 && issuesCount <= 4 ? 'а' : 'ов'))));

    const floorChips = h('div', { class: 'chips stop-floors' },
      h('button', {
        class: 'chip' + (picked === STOP_ALL_FLOORS ? ' on' : ''), type: 'button',
        onclick: () => { picked = STOP_ALL_FLOORS; draw(); },
      }, 'Оба этажа'),
      floors.map(f => h('button', {
        class: 'chip' + (picked === f.floor ? ' on' : ''), type: 'button',
        onclick: () => { picked = f.floor; draw(); },
      }, f.label)));

    const blocks = [];
    shown.forEach(f => {
      const issues = stopFloorIssues(f, settings);
      const current = f.current || [];
      const list = h('div', { class: 'stop-list' });
      if (!current.length) list.append(h('p', { class: 'stop-empty' }, 'Сейчас в стопе ничего нет'));
      else current.forEach(p => list.append(stopRow(p, f, s)));

      blocks.push(h('section', { class: 'stop-floor-block' },
        h('div', { class: 'stop-floor-head' },
          h('p', { class: 'label stop-floor-label' }, f.label),
          (f.totals && f.totals.lastDay ? h('span', { class: 'stop-floor-day' }, 'данные: ' + fmtDayFull(f.totals.lastDay)) : null)),
        issues.length
          ? h('div', { class: 'stop-issue-list' }, issues.map(([kind, text]) =>
            h('div', { class: 'stop-issue ' + kind }, h('span', { class: 'stop-issue-dot' }), h('span', {}, text))))
          : null,
        list));
    });

    // Позиции, которые были в стопе, а сейчас нет: вход в историю.
    const history = s.history || {};
    const past = [];
    shown.forEach(f => {
      const hist = history[f.floor] || {};
      Object.keys(hist).forEach(name => {
        if ((f.current || []).some(p => p.name === name)) return;
        const rows = hist[name] || [];
        if (rows.length) past.push({ floor: f.floor, name: name, last: rows[rows.length - 1].day });
      });
    });
    past.sort((a, b) => String(b.last).localeCompare(String(a.last)));
    const pastSection = past.length
      ? h('section', { class: 'stop-past' },
        h('p', { class: 'label' }, 'Были в стопе раньше'),
        h('div', { class: 'chips' }, past.slice(0, 12).map(x =>
          h('button', {
            class: 'chip', type: 'button',
            onclick: () => openStopHistory(x.name, null, history[x.floor] || null, x.floor),
          }, `${x.name} · ${fmtDay(x.last)}`))))
      : null;

    body.replaceChildren(
      summary,
      floorChips,
      h('p', { class: 'muted stop-updated' }, s.updatedAt ? 'Обновлено ' + fmtDateTime(s.updatedAt) : ''),
      ...blocks,
      pastSection,
      footer);
  }

  function stopRow(p, f, s) {
    const tags = stopTags(p);
    const sub = [];
    if (p.since) sub.push('с ' + fmtDay(p.since));
    if (p.gaps) sub.push(`без данных ${p.gaps}`);
    if (p.totalDays > p.days) sub.push(`всего ${daysLabel(p.totalDays)}`);
    return h('button', {
      class: 'stop-row' + (p.long ? ' long' : '') + (p.inCatalog ? '' : ' unknown'),
      type: 'button',
      onclick: () => openStopHistory(p.name, p, (s.history || {})[f.floor] || null, f.floor),
    },
      h('span', { class: 'stop-row-main' },
        h('span', { class: 'stop-row-name' }, p.name),
        sub.length ? h('span', { class: 'stop-row-sub' }, sub.join(' · ')) : null,
        tags.length ? h('span', { class: 'stop-row-tags' },
          tags.map(([kind, text]) => h('span', { class: 'stop-tag ' + kind }, text))) : null),
      h('span', { class: 'stop-days' + (p.long ? ' long' : '') },
        h('span', { class: 'stop-days-num' }, String(p.days)),
        h('span', { class: 'stop-days-word' }, daysWord(p.days))));
  }

  load(false);
  if (navigator.onLine) load(true);
  root.append(tools, body);
  return root;
}

/** История одной позиции: отрезки в стопе, когда убрали, записи по дням. */
function openStopHistory(name, position, historyMap, floor) {
  const overlay = h('div', { class: 'overlay' });
  const close = () => overlay.remove();
  const rows = (historyMap && historyMap[name]) || [];
  const p = position || null;
  const parts = [];

  parts.push(h('p', { class: 'stop-hist-lead' }, floor ? stopFloorText(floor) : ''));
  if (p) {
    parts.push(h('p', { class: 'stop-hist-lead' },
      p.days ? `Сейчас в стопе ${daysLabel(p.days)}${p.since ? ', с ' + fmtDayFull(p.since) : ''}.`
        : `Сейчас не в стопе${p.lastSeen ? ', последний раз ' + fmtDayFull(p.lastSeen) : ''}.`));
    if (p.premature) {
      parts.push(h('p', { class: 'stop-hist-warn' },
        `Убрали ${fmtDayFull(p.premature.removedAt)}, вернули ${fmtDayFull(p.premature.returnedAt)} — преждевременно.`));
    }
    if (!p.inCatalog) {
      parts.push(h('p', { class: 'stop-hist-warn' }, 'Этой позиции нет в справочнике — добавьте её в лист «Справочник».'));
    }
    const streaks = p.streaks || [];
    if (streaks.length) {
      parts.push(h('p', { class: 'label' }, 'Отрезки в стопе'));
      parts.push(h('ul', { class: 'stop-hist-streaks' }, streaks.slice().reverse().map(st =>
        h('li', {},
          h('b', {}, st.days === 1 ? fmtDayFull(st.from) : `${fmtDayFull(st.from)} — ${fmtDayFull(st.to)}`),
          h('span', {}, `${daysLabel(st.days)}${st.gaps ? ` · без данных ${st.gaps}` : ''}`)))));
    }
    parts.push(h('p', { class: 'stop-hist-total' },
      `Всего: ${daysLabel(p.totalDays)} в стопе, отрезков: ${streaks.length}.`));
  }

  if (rows.length) {
    parts.push(h('p', { class: 'label' }, 'Записи по дням'));
    parts.push(h('div', { class: 'stop-hist-days' }, rows.slice().reverse().map(r =>
      h('div', { class: 'stop-hist-day' + (r.crossed ? ' crossed' : '') },
        h('span', { class: 'stop-hist-day-date' }, fmtDayFull(r.day)),
        h('span', { class: 'stop-hist-day-what' }, r.crossed ? 'перечёркнута' : 'в стопе'),
        h('span', { class: 'stop-hist-day-src' }, r.source === 'ручной ввод' ? 'руками' : 'фото')))));
  } else if (!p) {
    parts.push(h('p', { class: 'hint' }, 'Нет записей за выбранный период.'));
  }

  overlay.append(h('div', { class: 'sheet sheet-auto' },
    h('div', { class: 'sheet-head' },
      h('p', { class: 'label stop-hist-title' }, name),
      h('button', { class: 'x', onclick: close, 'aria-label': 'Закрыть' }, '✕')),
    h('div', { class: 'stop-hist-body' }, parts)));
  overlay.addEventListener('click', e => { if (e.target === overlay) close(); });
  document.body.append(overlay);
}

/** «Распознаём стоп-лист…» — ждём ответ сервера по нашим записям. */
function screenStopListPhoto(records) {
  const root = h('main', { class: 'screen' }, header('Стоп-лист', { showBack: false }),
    h('div', { class: 'photo-checking' },
      h('div', { class: 'photo-spinner', 'aria-hidden': 'true' }),
      h('p', { class: 'photo-checking-title' }, 'Распознаём стоп-лист…'),
      h('p', { class: 'muted' }, 'Обычно занимает 2–5 секунд'),
    ));
  (async () => {
    const results = await waitStopListResults_(records, 25000);
    if (!document.body.contains(root)) return;
    resetTo(screenStopListResult, results, records.length);
  })();
  return root;
}

/** Ответы по снимкам стоп-листа: из истории отправки (server.stoplist). */
async function waitStopListResults_(records, timeoutMs) {
  const out = [];
  const pending = new Set(records.map(r => r.id));
  const started = Date.now();
  while (pending.size && Date.now() - started < timeoutMs) {
    for (const id of [...pending]) {
      const sent = await db.get('sent', id);
      const srv = sent && sent.server;
      if (srv && srv.stoplist) {
        out.push(srv.stoplist);
        pending.delete(id);
        continue;
      }
      const q = await db.get('queue', id);
      if (q && q.status === 'rejected') {
        out.push({ ok: false, reason: q.error || 'запись отклонена', stop: [], stock: [] });
        pending.delete(id);
      }
    }
    if (!pending.size) break;
    if (!navigator.onLine) break;
    await sleep(600);
  }
  return out;
}

/** Что попало в активный стоп: объединение колонки и нулевых остатков. */
function screenStopListResult(results, photoCount) {
  const ok = results.filter(r => r && r.ok);
  const bad = results.filter(r => !r || !r.ok);
  const stopItems = ok.flatMap(r => r.stop || []);
  const stockItems = ok.flatMap(r => r.stock || []);
  const excluded = ok.flatMap(r => r.excluded || []);
  const unknown = stopItems.filter(i => !i.inCatalog);
  const fromStock = stopItems.filter(i => i.origin === 'stock');
  const floors = [...new Set(ok.map(r => r.floor).filter(Boolean))];

  const stopRowEl = (it) => h('div', { class: 'stop-result-item' },
    h('span', { class: 'stop-result-name' }, it.name),
    it.canonical && it.canonical !== it.name
      ? h('span', { class: 'stop-result-canon' }, '→ ' + it.canonical) : null,
    it.origin === 'stock' ? h('span', { class: 'stop-tag stock' }, 'по остатку 0') : null,
    it.inCatalog ? null : h('span', { class: 'stop-tag catalog' }, 'нет в справочнике'));

  const stockRowEl = (it) => h('div', { class: 'stop-result-item' },
    h('span', { class: 'stop-result-name' }, it.name),
    h('span', { class: 'stop-result-qty' + (it.qty === 0 ? ' zero' : '') },
      it.qty === null || it.qty === undefined ? 'кол-во ?' : fmtQty(it.qty)));

  const card = results.length
    ? h('section', { class: 'photo-verdict ' + (ok.length ? 'ok' : 'unclear') },
      h('h2', { class: 'photo-verdict-head' },
        h('span', { class: 'photo-verdict-icon', 'aria-hidden': 'true' }, ok.length ? '📋' : '?'),
        ok.length ? (floors.length ? floors.map(stopFloorText).join(' · ') + ': распознано' : 'Стоп-лист распознан') : 'Не удалось распознать'),
      h('p', { class: 'photo-verdict-lead' },
        ok.length
          ? `В стопе: ${stopItems.length}${fromStock.length ? ` (из них по остатку 0: ${fromStock.length})` : ''}; остатки: ${stockItems.length}${excluded.length ? `; кухня отсечена: ${excluded.length}` : ''}${unknown.length ? `; нет в справочнике: ${unknown.length}` : ''}.`
          : 'Снимок сохранён. Позиции можно добавить руками — они попадут в тот же учёт.'),
      stopItems.length
        ? h('div', { class: 'stop-result-list' },
          h('p', { class: 'label' }, 'В стопе'),
          stopItems.map(stopRowEl))
        : (ok.length ? h('p', { class: 'photo-verdict-meta' }, 'Барных позиций в стопе нет.') : null),
      stockItems.length
        ? h('div', { class: 'stop-result-list' },
          h('p', { class: 'label' }, 'Блюда на остатке'),
          stockItems.map(stockRowEl))
        : null,
      excluded.length
        ? h('div', { class: 'stop-result-list' },
          h('p', { class: 'label' }, 'Кухня и служебные — не в стоп-лист бара'),
          excluded.map(name => h('div', { class: 'stop-result-item muted-item' },
            h('span', { class: 'stop-result-name' }, name))))
        : null,
      bad.map(r => h('p', { class: 'photo-verdict-meta' },
        'Не распознано: ' + (r && r.reason ? r.reason : 'причина неизвестна'))),
      ok.map(r => (r.unreadable
        ? h('p', { class: 'photo-verdict-meta' }, 'Не прочитано: ' + r.unreadable) : null)))
    : h('section', { class: 'photo-verdict unclear' },
      h('h2', { class: 'photo-verdict-head' },
        h('span', { class: 'photo-verdict-icon', 'aria-hidden': 'true' }, '⏳'),
        'Проверка идёт дольше обычного'),
      h('p', { class: 'photo-verdict-lead' }, 'Снимок сохранён. Результат появится в стоп-листе, как только будет готов.'),
      h('p', { class: 'photo-verdict-meta' }, `Снимков: ${photoCount}`));

  return h('main', { class: 'screen' }, header('Стоп-лист', { showBack: false }),
    card,
    h('div', { class: 'photo-verdict-actions' },
      h('button', { class: 'primary', onclick: () => resetTo(screenStopList) }, 'К стоп-листу'),
      h('button', { class: 'secondary', onclick: () => go(screenStopListManual, (ok[0] && ok[0].floor) || '1') }, '✏️ Добавить позицию'),
      h('button', { class: 'link', onclick: () => resetTo(screenHome) }, 'На главную')));
}

/** Ручной ввод позиции: когда фото не читается — иначе учёт развалится. */
function screenStopListManual(initialFloor) {
  const root = h('main', { class: 'screen' }, header('Позиция в стоп-листе'));
  const input = h('input', { type: 'text', placeholder: 'Например: 0,3 Курпфайц нефильтрованное', autocomplete: 'off' });
  const sugg = h('div', { class: 'stop-suggest' });
  const crossed = h('input', { type: 'checkbox', class: 'check-box' });
  const saveBtn = h('button', { class: 'primary' }, 'Добавить в стоп-лист');
  const items = (config && Array.isArray(config.items)) ? config.items : [];
  let floor = String(initialFloor || '1');
  if (STOP_FLOORS_UI.indexOf(floor) < 0) floor = '1';

  const floorChips = h('div', { class: 'chips' }, STOP_FLOORS_UI.map(f =>
    h('button', {
      class: 'chip' + (f === floor ? ' on' : ''), type: 'button',
      onclick: (e) => {
        floor = f;
        [...floorChips.children].forEach(c => c.classList.remove('on'));
        e.currentTarget.classList.add('on');
      },
    }, stopFloorText(f))));

  function drawSuggest() {
    const q = input.value.trim().toLowerCase();
    const found = items
      .filter(it => it && it.name && (!q || it.name.toLowerCase().includes(q)))
      .slice(0, 8);
    sugg.replaceChildren(...found.map(it =>
      h('button', {
        class: 'chip', type: 'button',
        onclick: () => { input.value = it.name; drawSuggest(); },
      }, it.name)));
  }
  input.addEventListener('input', drawSuggest);

  saveBtn.addEventListener('click', async () => {
    const item = input.value.trim();
    if (!item) return toast('Введите позицию', 'bad');
    saveBtn.disabled = true;
    try {
      await enqueue({
        type: 'stoplist', name: session.name, pin: session.pin,
        item, crossedOut: crossed.checked, floor: floor,
      });
      if (navigator.onLine) await syncNow();
    } catch (e) {
      saveBtn.disabled = false;
      return toast('Не удалось сохранить', 'bad');
    }
    toast(crossed.checked ? 'Позиция отмечена как убранная' : 'Добавлено: ' + stopFloorText(floor));
    back();
  });

  root.append(
    h('p', { class: 'muted' }, 'Если на фото ничего не разобрать — впишите позицию руками. Она попадёт в тот же учёт дней.'),
    h('p', { class: 'label' }, 'Этаж'),
    floorChips,
    h('p', { class: 'label' }, 'Позиция'),
    input,
    h('p', { class: 'muted stop-suggest-hint' }, 'Подсказки из справочника:'),
    sugg,
    h('label', { class: 'stop-crossed' }, crossed, h('span', {}, 'Её уже убрали со стопа (перечёркнута)')),
    saveBtn,
  );
  drawSuggest();
  return root;
}

/**
 * Сжатие фото на телефоне: длинная сторона до 1600 px, JPEG ~72%.
 * Было 3–5 МБ, становится ~200–400 КБ. Отправка быстрее, Диск не забивается.
 */
async function compressImage(file) {
  let source;
  try {
    source = await createImageBitmap(file, { imageOrientation: 'from-image' });
  } catch (e) {
    source = await new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = reject;
      img.src = URL.createObjectURL(file);
    });
  }
  const w0 = source.width, h0 = source.height;
  const scale = Math.min(1, PHOTO_MAX_SIDE / Math.max(w0, h0));
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(w0 * scale);
  canvas.height = Math.round(h0 * scale);
  canvas.getContext('2d').drawImage(source, 0, 0, canvas.width, canvas.height);
  return canvas.toDataURL('image/jpeg', PHOTO_QUALITY);
}

// =====================================================================
//  ЧЕК-ЛИСТЫ
//
//  Списки и пункты приходят с сервера в config.checklists — отдельного
//  запроса на старте нет. Всё, что бармен отметил, сразу ложится в
//  IndexedDB: незаконченный прогон — в «kv», отправка — в «queue»
//  (type: 'checklist'). Поэтому перезагрузка и потеря сети не стирают
//  чек-лист: на экране списка будет «Продолжить», а очередь дослает
//  отметки, когда появится связь.
//
//  runId придумывается при старте прогона и переживает повторные
//  отправки: сервер не задваивает строки (runId + пункт).
// =====================================================================
const CHECKLIST_RUN_PREFIX = 'checklistRun:';
const checklistRunKey = name => CHECKLIST_RUN_PREFIX + name;
const checklistChecked = v => v === true || v === 1 ||
  String(v).toLowerCase() === 'да' || String(v).toLowerCase() === 'true';

/** Ключ сегодняшнего дня по местному времени телефона (yyyy-mm-dd). */
function dayKey(d = new Date()) {
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** «1 пункт», «2 пункта», «5 пунктов». */
function pointsWord(n) {
  const d = n % 10, dd = n % 100;
  if (d === 1 && dd !== 11) return 'пункт';
  if (d >= 2 && d <= 4 && (dd < 12 || dd > 14)) return 'пункта';
  return 'пунктов';
}

function fmtShortDate(iso) {
  const d = new Date(iso);
  if (isNaN(d)) return '';
  return d.toLocaleDateString('ru-RU', { day: '2-digit', month: '2-digit' });
}

async function loadChecklistRun(name) {
  const run = await db.get('kv', checklistRunKey(name));
  if (!run || !run.runId || !Array.isArray(run.items)) return null;
  return run;
}

async function saveChecklistRun(run) {
  await db.put('kv', { ...run, savedAt: new Date().toISOString() }, checklistRunKey(run.list));
}

async function deleteChecklistRun(name) {
  await db.del('kv', checklistRunKey(name));
}

/** Новый прогон: копируем пункты из config, чтобы правка листа не ломала начатый чек-лист. */
function newChecklistRun(list) {
  return {
    runId: newId(),
    list: list.name,
    startedAt: new Date().toISOString(),
    items: list.items.map(it => ({
      text: it.text,
      hint: it.hint || '',
      photo: !!it.photo,
      checked: false,
      comment: '',
      photoData: '',
    })),
  };
}

/**
 * Сколько пунктов списка закрыто за сегодня на этом телефоне.
 * Считаем объединение: отправленные прогоны + очередь + незаконченный прогон.
 * Это не «замок», а подсказка: пройти список второй раз можно всегда.
 */
async function todayChecklistDone(list, activeRun, records) {
  const today = dayKey();
  if (!records) records = [...await listQueue(), ...await listSent()];
  const marked = new Set();
  for (const r of records) {
    if (r.type !== 'checklist' || r.list !== list.name || r.status === 'rejected') continue;
    const started = r.startedAt ? new Date(r.startedAt) : null;
    if (!started || isNaN(started) || dayKey(started) !== today) continue;
    const marks = Array.isArray(r.marked)
      ? r.marked
      : (r.items || []).filter(checklistChecked).map(i => i['пункт'] || i.text);
    marks.forEach(t => marked.add(t));
  }
  if (activeRun && activeRun.startedAt && dayKey(new Date(activeRun.startedAt)) === today) {
    activeRun.items.filter(i => i.checked).forEach(i => marked.add(i.text));
  }
  const current = new Set(list.items.map(i => i.text));
  return [...marked].filter(t => current.has(t)).length;
}

// ---------- Экран 1: выбор списка ----------

function screenChecklists() {
  const root = h('main', { class: 'screen' }, header('Чек-листы'));
  const lists = (config && Array.isArray(config.checklists))
    ? config.checklists.filter(l => l && l.name && Array.isArray(l.items) && l.items.length)
    : [];

  if (!lists.length) {
    root.append(
      h('p', { class: 'hint' }, 'Списки чек-листов пока не настроены.'),
      h('p', { class: 'hint left' },
        'Владелец добавляет пункты в Google-таблице на листе «Чек-листы». Если лист только что создан — нажмите «Обновить».'),
      h('button', {
        class: 'primary',
        onclick: async () => {
          await loadConfig();
          render();
        },
      }, 'Обновить'),
    );
    return root;
  }

  root.append(
    h('p', { class: 'hint left' },
      'Отмечайте пункты по порядку. Отметки сохраняются на телефоне сразу: без сети они уйдут, когда появится связь.'),
  );

  const body = h('div', { class: 'checklist-list' });
  root.append(body);

  // Очередь и история читаем один раз на весь экран, а не по разу на список
  const recordsPromise = Promise.all([listQueue(), listSent()]).then(([q, s]) => [...q, ...s]);

  lists.forEach(list => {
    const card = h('div', { class: 'checklist-card' });
    const meta = h('p', { class: 'checklist-meta' },
      `${list.items.length} ${pointsWord(list.items.length)}`);
    const bar = h('div', { class: 'checklist-bar' }, h('span'));
    const actions = h('div', { class: 'checklist-card-actions' },
      h('button', { class: 'primary', disabled: true }, 'Загрузка…'));
    card.append(
      h('p', { class: 'checklist-name' }, list.name),
      meta,
      bar,
      actions,
    );
    body.append(card);

    (async () => {
      const [run, records] = await Promise.all([loadChecklistRun(list.name), recordsPromise]);
      const done = await todayChecklistDone(list, run, records);
      if (!document.body.contains(root)) return; // экран уже закрыли

      const total = list.items.length;
      const parts = [`${total} ${pointsWord(total)}`, `пройдено ${done} из ${total} за сегодня`];
      if (run && run.startedAt && dayKey(new Date(run.startedAt)) !== dayKey()) {
        parts.push(`незаконченный от ${fmtShortDate(run.startedAt)}`);
      } else if (!run && done >= total) {
        parts.push('уже пройден, можно ещё раз');
      }
      meta.textContent = parts.join(' · ');
      bar.firstChild.style.width = total ? `${Math.round(done / total * 100)}%` : '0%';

      if (run) {
        const cont = h('button', {
          class: 'primary',
          onclick: () => go(screenChecklistRun, list, run),
        }, 'Продолжить');
        const restart = h('button', {
          class: 'link',
          onclick: async (e) => {
            if (e.currentTarget.disabled) return;
            if (!confirm('Начать список заново? Неотправленные отметки этого прогона пропадут.')) return;
            e.currentTarget.disabled = true;
            try {
              const fresh = newChecklistRun(list);
              await saveChecklistRun(fresh);
              go(screenChecklistRun, list, fresh);
            } catch (err) {
              e.currentTarget.disabled = false;
              toast('Не удалось начать чек-лист', 'bad');
            }
          },
        }, 'Начать заново');
        actions.replaceChildren(cont, restart);
      } else {
        const start = h('button', {
          class: 'primary',
          onclick: async (e) => {
            if (e.currentTarget.disabled) return;
            e.currentTarget.disabled = true;
            try {
              const fresh = newChecklistRun(list);
              await saveChecklistRun(fresh);
              go(screenChecklistRun, list, fresh);
            } catch (err) {
              e.currentTarget.disabled = false;
              toast('Не удалось начать чек-лист', 'bad');
            }
          },
        }, 'Начать');
        actions.replaceChildren(start);
      }
    })().catch(e => {
      console.warn('Чек-лист: не прочитан сохранённый прогон', e);
      if (document.body.contains(root)) {
        actions.replaceChildren(h('p', { class: 'muted' }, 'Не удалось прочитать сохранённый прогон'));
      }
    });
  });

  root.append(h('button', {
    class: 'link checklist-refresh',
    onclick: async () => {
      await loadConfig();
      render();
    },
  }, 'Обновить списки'));
  return root;
}

// ---------- Экран 2: прохождение ----------

function screenChecklistRun(list, passedRun) {
  const run = passedRun || newChecklistRun(list);
  const root = h('main', { class: 'screen checklist-run' }, header(list.name));
  let finished = false;   // прогон отправлен: cleanup не должен сохранять его снова
  let saveTimer = 0;

  function saveNow() {
    if (saveTimer) { clearTimeout(saveTimer); saveTimer = 0; }
    if (finished) return Promise.resolve();
    return saveChecklistRun(run).catch(e => console.warn('Чек-лист: не сохранён', e));
  }
  function scheduleSave() {
    if (finished) return;
    clearTimeout(saveTimer);
    saveTimer = setTimeout(saveNow, 350);
  }

  const progressLabel = h('p', { class: 'checklist-progress-head' });
  const progressBar = h('div', { class: 'checklist-progress' }, h('span'));
  const itemsBox = h('div', { class: 'checklist-items' });
  const warns = [];

  function counts() {
    const done = run.items.filter(i => i.checked).length;
    return { done, total: run.items.length };
  }

  function updateProgress() {
    const { done, total } = counts();
    progressLabel.replaceChildren(
      h('b', {}, `${done} из ${total}`),
      h('span', {}, total && done === total ? 'всё отмечено' : 'отмечено'),
    );
    progressBar.firstChild.style.width = total ? `${Math.round(done / total * 100)}%` : '0%';
    progressBar.classList.toggle('done', total > 0 && done === total);
  }

  function updateWarnings() {
    warns.forEach(({ it, el }) => {
      const missing = it.photo && it.checked && !it.photoData;
      el.classList.toggle('hidden', !missing);
      el.textContent = missing
        ? 'Нужно фото. Без него пункт уйдёт с пометкой «нет фото» — владелец увидит.'
        : '';
    });
  }

  function photoBlock(it) {
    if (!it.photo) return null;
    const camInput = h('input', { type: 'file', accept: 'image/*', capture: 'environment', hidden: true });
    const galInput = h('input', { type: 'file', accept: 'image/*', hidden: true });
    const view = h('div', { class: 'checklist-photo-view' });
    let busy = false;

    async function onFiles(e) {
      const file = e.target.files && e.target.files[0];
      e.target.value = '';
      if (!file || busy) return;
      busy = true;
      try {
        it.photoData = await compressImage(file); // то же сжатие, что у фото уборки
        scheduleSave();
        draw();
        updateWarnings();
      } catch (err) {
        toast('Не удалось обработать фото', 'bad');
      } finally {
        busy = false;
      }
    }

    function draw() {
      if (it.photoData) {
        view.replaceChildren(
          h('img', { src: it.photoData, alt: 'Фото пункта', class: 'checklist-thumb' }),
          h('div', { class: 'checklist-photo-actions' },
            h('button', { class: 'secondary', onclick: () => camInput.click() }, '📷 Заменить'),
            h('button', { class: 'secondary', onclick: () => galInput.click() }, '🖼 Галерея'),
            h('button', {
              class: 'link',
              onclick: () => {
                it.photoData = '';
                scheduleSave();
                draw();
                updateWarnings();
              },
            }, 'Удалить')),
        );
      } else {
        view.replaceChildren(h('div', { class: 'two' },
          h('button', { class: 'secondary', onclick: () => camInput.click() }, '📷 Камера'),
          h('button', { class: 'secondary', onclick: () => galInput.click() }, '🖼 Галерея')));
      }
    }

    camInput.addEventListener('change', onFiles);
    galInput.addEventListener('change', onFiles);
    draw();
    return h('div', { class: 'checklist-photo' },
      h('p', { class: 'checklist-photo-label' }, 'Фото обязательно'),
      view, camInput, galInput);
  }

  run.items.forEach(it => {
    const checkbox = h('input', { type: 'checkbox', class: 'check-box' });
    checkbox.checked = !!it.checked;

    const itemEl = h('div', { class: 'checklist-item' + (it.checked ? ' done' : '') });
    checkbox.addEventListener('change', () => {
      it.checked = checkbox.checked;
      itemEl.classList.toggle('done', it.checked);
      updateProgress();
      updateWarnings();
      scheduleSave();
    });

    const warn = h('p', { class: 'checklist-warn hidden' });
    warns.push({ it, el: warn });

    const ta = h('textarea', {
      rows: '2', placeholder: 'Комментарий (необязательно)', class: 'checklist-comment-input',
    });
    ta.value = it.comment || '';
    ta.addEventListener('input', () => {
      it.comment = ta.value;
      if (commentWrap.classList.contains('hidden')) toggle.textContent = commentLabel();
      scheduleSave();
    });

    const commentWrap = h('div', { class: 'checklist-comment' + (it.comment ? '' : ' hidden') }, ta);
    const commentLabel = () => (String(it.comment || '').trim() ? 'Комментарий' : '+ Комментарий');
    const toggle = h('button', { class: 'link checklist-comment-toggle' }, commentLabel());
    toggle.addEventListener('click', () => {
      const hidden = commentWrap.classList.toggle('hidden');
      toggle.textContent = hidden ? commentLabel() : 'Комментарий';
      if (!hidden) setTimeout(() => ta.focus(), 30);
    });

    itemEl.append(
      h('label', { class: 'check-row' },
        checkbox,
        h('span', { class: 'check-text' }, it.text)),
      it.hint ? h('p', { class: 'check-hint' }, it.hint) : null,
      photoBlock(it),
      warn,
      h('div', { class: 'checklist-item-actions' }, toggle),
      commentWrap,
    );
    itemsBox.append(itemEl);
  });

  const submitBtn = h('button', { class: 'primary checklist-submit' }, 'Отправить');
  submitBtn.addEventListener('click', async () => {
    if (submitBtn.disabled) return;
    const { done, total } = counts();
    if (!done) return toast('Отметьте хотя бы один пункт', 'bad');

    const missing = run.items.filter(i => i.photo && i.checked && !i.photoData);
    if (missing.length && !confirm(
      `Без фото: ${missing.length} ${pointsWord(missing.length)}. Отправить с пометкой «нет фото»?`)) {
      const idx = run.items.findIndex(i => i.photo && i.checked && !i.photoData);
      const el = itemsBox.children[idx];
      if (el && el.scrollIntoView) el.scrollIntoView({ block: 'center' });
      return;
    }

    submitBtn.disabled = true;
    submitBtn.textContent = 'Сохраняем…';
    await saveNow();
    finished = true;
    clearTimeout(saveTimer);
    saveTimer = 0;

    const items = run.items.map(i => ({
      'пункт': i.text,
      'отмечено': !!i.checked,
      'комментарий': (i.comment || '').trim(),
      'фото': i.checked ? (i.photoData || '') : '',
    }));

    try {
      await enqueue({
        type: 'checklist',
        name: session.name,
        pin: session.pin,
        runId: run.runId,
        list: list.name,
        startedAt: run.startedAt,
        items,
        marked: items.filter(i => i['отмечено']).map(i => i['пункт']),
        done,
        total,
      });
    } catch (e) {
      finished = false;
      submitBtn.disabled = false;
      submitBtn.textContent = 'Отправить';
      return toast('Не удалось сохранить на телефоне: ' + (e.message || 'ошибка'), 'bad');
    }

    try {
      await deleteChecklistRun(list.name);
    } catch (e) {
      console.warn('Чек-лист: не удалён локальный прогон', e);
    }
    const unmarked = run.items.filter(i => !i.checked).map(i => i.text);
    const noPhoto = missing.map(i => i.text);
    const queued = !navigator.onLine;
    stack.pop(); // экран прохождения заменяем на «Готово»
    go(screenChecklistDone, {
      listName: list.name, total, done, unmarked, noPhoto, queued,
    });
  });

  root.append(progressLabel, progressBar, itemsBox, submitBtn);
  updateProgress();
  updateWarnings();

  const onPageHide = () => { if (!finished) saveNow(); };
  window.addEventListener('pagehide', onPageHide);
  registerCleanup(() => {
    window.removeEventListener('pagehide', onPageHide);
    if (finished) {
      clearTimeout(saveTimer);
      saveTimer = 0;
      return;
    }
    saveNow();
  });
  return root;
}

// ---------- Экран 3: готово ----------

function screenChecklistDone({ listName, total, done, unmarked, noPhoto, queued }) {
  const root = h('main', { class: 'screen' }, header('Готово'));
  root.append(
    h('p', { class: 'checklist-done-score' }, `Готово: ${done} из ${total}`),
    h('p', { class: 'muted checklist-done-list' }, listName),
  );

  if (unmarked.length) {
    root.append(
      h('p', { class: 'label' }, `Не отмечено: ${unmarked.length} ${pointsWord(unmarked.length)}`),
      h('ul', { class: 'checklist-unmarked' }, ...unmarked.map(t => h('li', {}, t))),
    );
  } else {
    root.append(h('p', { class: 'hint' }, 'Все пункты отмечены.'));
  }

  if (noPhoto && noPhoto.length) {
    root.append(h('p', { class: 'checklist-warn done-warn' },
      `Без фото: ${noPhoto.length} ${pointsWord(noPhoto.length)}. В таблице у них будет пометка «нет фото» — владелец увидит.`));
  }

  const netNote = h('p', { class: 'hint left' },
    queued
      ? 'Нет сети — отметки сохранены на телефоне и уйдут, когда появится связь.'
      : 'Отметки сохранены и отправляются в таблицу. Очередь видна внизу экрана.');

  root.append(
    netNote,
    h('button', { class: 'primary', onclick: () => resetTo(screenChecklists) }, 'К спискам'),
    h('button', { class: 'secondary', onclick: () => resetTo(screenHome) }, 'На главную'),
  );

  // Если экран «Готово» открыт, а сеть вернулась — обновляем подпись, не уходя с экрана
  if (queued) {
    const off = onSyncChange(s => {
      if (!s.pending) {
        netNote.textContent = 'Отметки отправлены в таблицу.';
        off();
      } else if (s.online) {
        netNote.textContent = `Отправляем… осталось ${s.pending}`;
      }
    });
    registerCleanup(off);
  }
  return root;
}

// =====================================================================
//  ЭКРАН: ТТК — список и карточка
// =====================================================================
function screenTtkList() {
  const root = h('main', { class: 'screen' }, header('ТТК'));
  const search = h('input', { type: 'search', placeholder: 'Поиск по названию или ингредиенту…', class: 'search' });
  const list = h('div', {});

  function draw() {
    const q = search.value.trim().toLowerCase();
    const items = config.ttk.filter(t => !q ||
      t.name.toLowerCase().includes(q) || t.ingredients.some(i => i.toLowerCase().includes(q)));
    if (items.length === 0) { list.replaceChildren(h('p', { class: 'hint' }, 'Ничего не найдено')); return; }
    const groups = {};
    items.forEach(t => { (groups[t.category] = groups[t.category] || []).push(t); });
    list.replaceChildren(...Object.entries(groups).map(([cat, arr]) => h('div', {},
      h('p', { class: 'group' }, cat),
      ...arr.map(t => h('button', { class: 'row', onclick: () => go(screenTtkCard, t) },
        h('span', {}, t.name), h('span', { class: 'muted' }, t.glass || ''))))));
  }
  search.addEventListener('input', draw);
  draw();
  root.append(search, list);
  return root;
}

function screenTtkCard(t) {
  const photo = h('div', { class: 'ttk-photo' }, t.photoId ? 'Загрузка фото…' : 'Нет фото');
  if (t.photoId) {
    (async () => {
      let src = await db.get('ttkPhotos', t.photoId);
      if (!src) {
        try { src = await fetchTtkPhoto(t.photoId); } catch (e) { /* нет сети */ }
      }
      photo.replaceChildren(src ? h('img', { src, alt: t.name }) : 'Фото загрузится, когда появится интернет');
    })();
  }

  const field = (label, value) => value ? h('div', { class: 'field' }, h('p', { class: 'label' }, label), h('p', {}, value)) : null;
  return h('main', { class: 'screen' },
    header(t.name),
    h('div', { class: 'card' },
      field('Категория', t.category),
      field('Бокал', t.glass),
      field('Метод', t.method),
      t.ingredients.length ? h('div', { class: 'field' }, h('p', { class: 'label' }, 'Ингредиенты'),
        h('ul', { class: 'ingredients' }, t.ingredients.map(i => h('li', {}, i)))) : null,
      field('Гарнир', t.garnish),
      field('Подача и заметки', t.notes),
    ),
    t.photoId ? photo : null, // фото — после рецепта (если фото нет, блок не показываем)
  );
}

// =====================================================================
//  ИНВЕНТАРИЗАЦИЯ
//  Экран 1: место + поиск по всей описи + категории.
//  Экран 2: виды / позиции (поиск тоже по всей описи).
//  Экран 3: ввод количества, объёма закрытой бутылки и остатка.
// =====================================================================

// =====================================================================
//  ЁМКОСТИ (ТАРА): РЕЕСТР, ВЫБОР В ПОДСЧЁТЕ, ЭТИКЕТКА С НОМЕРОМ
//
//  Владелец: чай лежит и в заводских пакетах, и в пересыпанных банках.
//  Банки разной формы и веса, поэтому тара привязана к ЁМКОСТИ, а не к
//  позиции: у каждой банки свой номер на стикере и свой вес пустой.
//
//  Данные — лист «Ёмкости (банки, гастро)» (читает сервер, приложение не
//  пишет в таблицу напрямую): код | название | тип | вес_г | объём_мл | фото |
//  заметка | активен.
//  Код не блокируем: при дубле подсвечиваем, а в подсчёте берём ПЕРВУЮ
//  активную запись с этим кодом.
//
//  История: какие ёмкости уже брали для этой позиции и что выбирали недавно.
//  Храним на телефоне (IndexedDB) + выводим из своих записей подсчёта —
//  поэтому «недавние» работают и офлайн.
// =====================================================================

const CONTAINER_HISTORY_KEY = 'containerHistory';
const CONTAINER_RECENT_MAX = 10;
const CONTAINER_TYPES_DEFAULT = ['банка', 'гастро 1/6', 'контейнер', 'пакет'];

/** Код ёмкости как ключ: строка, без пробелов и регистра. */
function containerCodeKey(c) {
  const raw = c && typeof c === 'object' ? c.code : c;
  return String(raw === null || raw === undefined ? '' : raw).trim().toLowerCase();
}

/** «банка №3» — короткая подпись для строки итога. */
function containerShort(c) {
  if (!c) return 'ёмкость';
  return `${c.type || 'ёмкость'} №${c.code}`;
}

/** «320 г» или «вес не задан». */
function containerWeightText(c) {
  return c && Number(c.weightG) > 0 ? `${fmtNum(c.weightG)} г` : 'вес не задан';
}

/** Порядок в списке: числовые коды по возрастанию, потом текстовые. */
function containerSort(a, b) {
  const na = parseInt(String(a.code), 10), nb = parseInt(String(b.code), 10);
  const aNum = isFinite(na) && String(na) === String(a.code).trim();
  const bNum = isFinite(nb) && String(nb) === String(b.code).trim();
  if (aNum && bNum && na !== nb) return na - nb;
  if (aNum !== bNum) return aNum ? -1 : 1;
  return String(a.code).localeCompare(String(b.code), 'ru');
}

/** Запись очереди/истории → объект ёмкости. */
function containerFromRecord(r) {
  return {
    code: String(r.code || '').trim(),
    name: String(r.containerName || r.label || '').trim(),
    type: String(r.containerType || '').trim(),
    weightG: Number(r.weightG) > 0 ? Number(r.weightG) : 0,
    volumeMl: Number(r.volumeMl) > 0 ? Number(r.volumeMl) : 0,
    photo: String(r.photo || '').trim(),
    note: String(r.note || '').trim(),
    active: r.active !== false,
    id: r.id || '',
    local: true,
  };
}

/**
 * Все ёмкости: из справочника + только что добавленные на этом телефоне
 * (очередь и отправленные). Так «Новая ёмкость» видна сразу, даже офлайн.
 */
async function containersAll() {
  const base = ((config && config.containers) || []).map(c => ({ ...c }));
  const seen = new Set(base.map(c => c.id).filter(Boolean));
  const extra = [];
  const add = r => {
    if (!r || r.type !== 'container' || !r.code) return;
    if (r.id && seen.has(r.id)) return;
    if (r.id) seen.add(r.id);
    extra.push(containerFromRecord(r));
  };
  [...await listQueue(), ...await listSent()].forEach(add);
  return base.concat(extra);
}

/**
 * Ёмкости для выбора: только активные, по одной на код — ПЕРВАЯ активная.
 * Дубли в реестре показываем отдельно (containerFlags).
 */
function containerPickable(list) {
  const seen = new Set();
  const out = [];
  (list || []).forEach(c => {
    if (!c || c.active === false) return;
    const key = containerCodeKey(c);
    if (!key || seen.has(key)) return;
    seen.add(key);
    out.push(c);
  });
  return out.sort(containerSort);
}

/** Первая активная ёмкость по коду (null — нет). */
function containerByCodeFor(list, code) {
  const key = containerCodeKey(code);
  if (!key) return null;
  return (list || []).find(c => c.active !== false && containerCodeKey(c) === key) || null;
}

/** Какие строки реестра повторяют код: dup=true у второй и следующих. */
function containerFlags(list) {
  const seen = new Set();
  return (list || []).map(c => {
    const key = containerCodeKey(c);
    const dup = !!key && seen.has(key);
    if (key) seen.add(key);
    return { ...c, dup };
  });
}

/** Следующий номер: максимум числовых кодов + 1 (нет чисел — 1). */
function nextContainerCode(list) {
  let max = 0;
  (list || []).forEach(c => {
    const n = parseInt(String(c.code), 10);
    if (isFinite(n) && String(n) === String(c.code).trim()) max = Math.max(max, n);
  });
  return String(max + 1);
}

/** Ключ позиции для истории ёмкостей. */
function containerItemKey(item) {
  return nameKey(item.category) + '|' + nameKey(item.name);
}

/** Запомнить, что для позиции взяли ёмкость с этим кодом. */
async function rememberContainer(item, code) {
  const key = containerCodeKey(code);
  if (!key) return;
  const hist = (await db.get('kv', CONTAINER_HISTORY_KEY)) || {};
  const recent = Array.isArray(hist.recent) ? hist.recent : [];
  const byItem = hist.byItem && typeof hist.byItem === 'object' ? hist.byItem : {};
  const ik = containerItemKey(item);
  hist.recent = [key, ...recent.filter(x => x !== key)].slice(0, CONTAINER_RECENT_MAX);
  hist.byItem = byItem;
  byItem[ik] = [key, ...((byItem[ik] || []).filter(x => x !== key))].slice(0, CONTAINER_RECENT_MAX);
  await db.put('kv', hist, CONTAINER_HISTORY_KEY);
}

/**
 * История ёмкостей: forItem — для этой позиции (сначала «свои» записи
 * подсчёта, потом сохранённая история), recent — что брали последним.
 * Коды — в порядке «сначала свежие».
 */
async function containerHistoryFor(item) {
  const hist = (await db.get('kv', CONTAINER_HISTORY_KEY)) || {};
  const ik = containerItemKey(item);
  const forItem = [...((hist.byItem || {})[ik] || [])];
  const records = [...await listQueue(), ...await listSent()]
    .filter(r => r.type === 'inventory' && r.item === item.name && r.category === item.category)
    .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
  for (const r of records) {
    for (const p of r.parties || []) {
      if (p && p.kind === 'container' && p.container) {
        const key = containerCodeKey(p.container);
        if (key && !forItem.includes(key)) forItem.push(key);
      }
    }
  }
  return {
    forItem: forItem.slice(0, 10),
    recent: (Array.isArray(hist.recent) ? hist.recent : []).slice(0, CONTAINER_RECENT_MAX),
  };
}

/** Нетто по ёмкости: (брутто − вес). Ошибки — словами, без подстановки нуля. */
function containerNetCalc(item, c, grossText) {
  if (!c) return { has: false, error: 'Выберите ёмкость' };
  const tare = Number(c.weightG) > 0 ? Number(c.weightG) : 0;
  if (!(tare > 0)) {
    return { has: false, error: `У ёмкости №${c.code} не задан вес пустой — вычитать нечего`, tare: 0 };
  }
  if (grossText === '' || grossText === null || grossText === undefined) {
    return { has: false, error: '', tare };
  }
  const gross = parseQty(grossText);
  if (!isFinite(gross)) return { has: true, error: 'Впишите вес числом', tare, gross: null };
  if (!(gross > tare)) {
    return { has: true, error: 'Брутто меньше веса ёмкости — больше похоже на пустую ёмкость', tare, gross };
  }
  const netG = Math.round((gross - tare) * 10) / 10;
  let net = netG, density = 0;
  if (item.unit === 'мл') {
    density = Number(item.density) > 0 ? Number(item.density) : 0;
    if (!(density > 0)) {
      return {
        has: true, error: `Нет плотности: ёмкость даёт граммы, а позиция в мл — впишите «плотность_вручную» в «${SHEET_TARE}»`,
        tare, gross, netG,
      };
    }
    net = Math.round((netG / density) * 10) / 10;
  }
  return { has: true, error: '', tare, gross, netG, net, density };
}

/** Сколько нетто даст запись «В упаковке». */
function packNetCalc(item, packsText) {
  const netG = Number(item.packNetG) > 0 ? Number(item.packNetG) : 0;
  if (!(netG > 0)) return { has: false, error: 'У позиции не заполнено «нетто_упаковки_г»' };
  if (packsText === '' || packsText === null || packsText === undefined) {
    return { has: false, error: '', netG };
  }
  const packs = parseQty(packsText);
  if (!isFinite(packs)) return { has: true, error: 'Впишите число пачек', netG };
  if (item.unit === 'мл') {
    const d = Number(item.density) || 0;
    if (!(d > 0)) {
      return {
        has: true, packs, netG, net: null,
        error: `Нет плотности: упаковка даёт граммы, а позиция в мл — впишите «плотность_вручную» в «${SHEET_TARE}»`,
      };
    }
    return { has: true, error: '', packs, netG, net: Math.round((packs * netG / d) * 10) / 10 };
  }
  return { has: true, error: '', packs, netG, net: Math.round(packs * netG * 10) / 10 };
}

// ---------------------------------------------------------------------
//  Экран «Ёмкости»: реестр, поиск/фильтр, этикетки, новая ёмкость
// ---------------------------------------------------------------------
function screenContainers() {
  const root = h('main', { class: 'screen' }, header('Ёмкости'));
  if (!config || !Array.isArray(config.containers)) {
    root.append(
      h('p', { class: 'hint' }, `Реестр ёмкостей появится после обновления приложения: сервер пока не отдаёт лист «${SHEET_CONTAINERS}».`),
      h('button', { class: 'secondary', onclick: async () => { await loadConfig(); resetTo(screenHome); go(screenContainers); } }, 'Обновить'),
    );
    return root;
  }
  const body = h('div', {});
  const search = h('input', {
    type: 'search', class: 'search', autocomplete: 'off',
    placeholder: 'Поиск: номер, название или тип',
  });
  const typeBox = h('div', { class: 'chips cont-types' });
  const top = h('div', { class: 'cont-top' });
  let query = '';
  let type = '';
  let showOff = false;

  async function refreshFromServer() {
    try {
      const res = await apiGet({ action: 'containers' });
      if (Array.isArray(res.containers)) {
        config.containers = res.containers;
        await db.put('kv', config, 'config');
        draw();
      }
    } catch (e) { /* нет сети — остаёмся на том, что на телефоне */ }
  }

  async function draw() {
    const all = await containersAll();
    const rows = containerFlags(all);
    const active = rows.filter(c => c.active !== false);
    const types = [...new Set(active.map(c => c.type).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'ru'));
    typeBox.replaceChildren(
      h('button', { class: 'chip' + (type === '' ? ' on' : ''), onclick: () => { type = ''; draw(); } }, 'Все'),
      ...types.map(t => h('button', {
        class: 'chip' + (type === t ? ' on' : ''),
        onclick: () => { type = t; draw(); },
      }, t)),
    );
    const q = nameKey(query);
    const list = rows.filter(c => {
      if (!showOff && c.active === false) return false;
      if (q && !(nameKey(c.code).includes(q) || nameKey(c.name).includes(q) || nameKey(c.type).includes(q))) return false;
      if (type && c.type !== type) return false;
      return true;
    }).sort((a, b) => containerSort(a, b) || (a.dup === b.dup ? 0 : (a.dup ? 1 : -1)));
    const off = rows.filter(c => c.active === false).length;
    const dupCodes = new Set(rows.filter(c => c.dup).map(c => containerCodeKey(c)));

    const kids = [];
    if (!rows.length) {
      kids.push(h('p', { class: 'hint left' },
        `Ёмкостей пока нет. Нажмите «Новая ёмкость» — или заполните лист «${SHEET_CONTAINERS}» в таблице.`));
    } else if (!list.length) {
      kids.push(h('p', { class: 'hint left' }, 'Ничего не найдено — проверьте номер или тип.'));
    } else {
      kids.push(...list.map(c => containerRegistryRow(c)));
    }
    if (dupCodes.size) {
      kids.push(h('p', { class: 'cont-note warn' },
        `Номер повторяется: ${[...dupCodes].join(', ')}. В подсчёте берётся первая активная запись — подсвеченные строки проверьте в таблице.`));
    }
    if (off) {
      kids.push(h('button', {
        class: 'secondary cont-off-toggle',
        onclick: () => { showOff = !showOff; draw(); },
      }, showOff ? `Скрыть выключенные (${off})` : `Показать выключенные (${off})`));
    }
    body.replaceChildren(...kids);
  }

  function containerRegistryRow(c) {
    const warn = !(Number(c.weightG) > 0);
    return h('div', {
      class: 'row cont-row' + (c.dup ? ' cont-dup' : '') + (c.active === false ? ' cont-off' : ''),
    },
      h('span', { class: 'cont-code' }, String(c.code)),
      h('div', { class: 'cont-text' },
        h('span', { class: 'cont-name' }, c.name || `ёмкость №${c.code}`),
        h('span', { class: 'cont-meta' },
          [c.type, containerWeightText(c), c.volumeMl > 0 ? `${fmtNum(c.volumeMl)} мл` : '']
            .filter(Boolean).join(' · ')),
        c.dup ? h('span', { class: 'cont-dup-note' }, 'код повторяется — в подсчёте первая строка') : null,
        c.active === false ? h('span', { class: 'cont-dup-note' }, 'выключена') : null,
        c.note ? h('span', { class: 'cont-note-line' }, c.note) : null,
        warn ? h('span', { class: 'cont-dup-note bad' }, 'вес не задан — вычитание не работает') : null),
      c.photo ? h('img', { class: 'cont-photo', src: c.photo, alt: '', loading: 'lazy',
        onerror: e => { e.target.classList.add('hidden'); } }) : null,
      h('button', { class: 'secondary cont-label-btn', onclick: () => openContainerLabel(c) }, 'Этикетка'),
    );
  }

  top.append(
    h('button', { class: 'primary', onclick: async () => {
      const list = await containersAll();
      openContainerQuickAdd({
        item: null,
        list,
        onCreated: () => { draw(); refreshFromServer(); },
      });
    } }, 'Новая ёмкость'),
    search,
  );
  root.append(
    h('p', { class: 'hint left' },
      'Номер на стикере — главное: по нему выбирают ёмкость в подсчёте. Вес — пустой ёмкости, разовый замер.'),
    top, typeBox, body,
  );
  search.addEventListener('input', () => { query = search.value; draw(); });
  draw();
  refreshFromServer();
  return root;
}

// ---------------------------------------------------------------------
//  Выбор ёмкости в подсчёте: недавние, для этой позиции, поиск и тип
// ---------------------------------------------------------------------
async function openContainerPicker({ item, onPick }) {
  const overlay = h('div', { class: 'overlay' });
  const close = () => overlay.remove();
  const all = await containersAll();
  const hist = await containerHistoryFor(item);
  const pickable = containerPickable(all);
  let query = '';
  let type = '';
  const body = h('div', { class: 'picker-list' });
  const search = h('input', { type: 'search', class: 'search', placeholder: 'Номер, название или тип', autocomplete: 'off' });
  const typeBox = h('div', { class: 'chips cont-types cont-types-picker' });

  const title = h('p', { class: 'label' }, item ? `Ёмкость для «${item.name}»` : 'Ёмкость');

  function pick(c) {
    rememberContainer(item, c.code);
    close();
    onPick(c);
  }

  function row(c, badge) {
    const noWeight = !(Number(c.weightG) > 0);
    return h('button', { class: 'row cont-pick' + (noWeight ? ' cont-pick-noweight' : ''), onclick: () => pick(c) },
      h('span', { class: 'cont-code' }, String(c.code)),
      h('span', { class: 'row-main' },
        h('span', { class: 'row-title' }, c.name || `ёмкость №${c.code}`),
        h('span', { class: 'row-sub' },
          [c.type, containerWeightText(c), badge].filter(Boolean).join(' · ')),
        noWeight ? h('span', { class: 'cont-pick-warn' }, 'вес не задан — вычитание не сработает') : null),
      h('span', { class: 'cont-chev' }, '›'));
  }

  function draw() {
    const types = [...new Set(pickable.map(c => c.type).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'ru'));
    typeBox.replaceChildren(
      h('button', { class: 'chip' + (type === '' ? ' on' : ''), onclick: () => { type = ''; draw(); } }, 'Все'),
      ...types.map(t => h('button', {
        class: 'chip' + (type === t ? ' on' : ''),
        onclick: () => { type = t; draw(); },
      }, t)),
    );
    const q = nameKey(query);
    const match = c => {
      if (type && c.type !== type) return false;
      if (!q) return true;
      return nameKey(c.code).includes(q) || nameKey(c.name).includes(q) || nameKey(c.type).includes(q);
    };
    const byCode = list => list.map(code => pickable.find(c => containerCodeKey(c) === containerCodeKey(code)))
      .filter(Boolean);
    const forItem = byCode(hist.forItem).filter(match);
    const forItemKeys = new Set(forItem.map(containerCodeKey));
    const recent = byCode(hist.recent).filter(c => !forItemKeys.has(containerCodeKey(c))).filter(match);
    const recentKeys = new Set(recent.map(containerCodeKey));
    const rest = pickable.filter(c => !forItemKeys.has(containerCodeKey(c)) &&
      !recentKeys.has(containerCodeKey(c)) && match(c));
    const kids = [];
    if (!pickable.length) {
      kids.push(h('p', { class: 'hint left' },
        'Ёмкостей пока нет. Добавьте первую — это три поля: номер, тип и вес.'));
    } else {
      if (forItem.length) {
        kids.push(h('p', { class: 'group' }, 'Для этой позиции'), ...forItem.map(c => row(c, 'уже брали')));
      }
      if (recent.length) {
        kids.push(h('p', { class: 'group' }, 'Недавние'), ...recent.map(c => row(c, 'недавно')));
      }
      if (rest.length) {
        kids.push(h('p', { class: 'group' }, 'Все ёмкости'));
        kids.push(...rest.map(c => row(c)));
      }
      if (!kids.length) kids.push(h('p', { class: 'hint left' }, 'Ничего не найдено — проверьте номер или тип.'));
    }
    body.replaceChildren(...kids);
  }

  const newBtn = h('button', { class: 'primary cont-new-inline', onclick: () => {
    openContainerQuickAdd({
      item,
      list: all,
      onCreated: c => { close(); onPick(c); },
    });
  } }, '+ Новая ёмкость');

  const sheet = h('div', { class: 'sheet' },
    h('div', { class: 'sheet-head' }, title, h('button', { class: 'x', onclick: close }, '✕')),
    h('p', { class: 'cont-picker-hint' }, `Вес банки задаётся в листе «${SHEET_CONTAINERS}».`),
    h('div', { class: 'cont-picker-top' }, search, typeBox, newBtn),
    body);
  overlay.append(sheet);
  document.body.append(overlay);
  search.addEventListener('input', () => { query = search.value; draw(); });
  draw();
}

// ---------------------------------------------------------------------
//  Быстрое добавление ёмкости: номер, тип, вес — не больше трёх полей
// ---------------------------------------------------------------------
function openContainerQuickAdd({ item, list, onCreated }) {
  const overlay = h('div', { class: 'overlay' });
  const close = () => overlay.remove();
  const existingTypes = [...new Set((list || []).map(c => c.type).filter(Boolean))];
  const types = [...new Set([...CONTAINER_TYPES_DEFAULT, ...existingTypes])];
  const codeInput = h('input', {
    type: 'text', inputmode: 'numeric', class: 'cont-code-input', maxlength: '20',
    placeholder: 'номер', value: nextContainerCode(list),
  });
  const typeInput = h('input', {
    type: 'text', class: 'cont-type-input', maxlength: '60', list: 'container-types',
    placeholder: 'тип: банка, гастро 1/6, контейнер, пакет',
    value: existingTypes[0] || CONTAINER_TYPES_DEFAULT[0],
  });
  const datalist = h('datalist', { id: 'container-types' }, ...types.map(t => h('option', { value: t })));
  const weightInput = h('input', {
    type: 'text', inputmode: 'decimal', class: 'cont-weight-input', placeholder: 'вес пустой, г',
  });
  const dupNote = h('p', { class: 'cont-quick-note' });
  const saveBtn = h('button', { class: 'primary' }, 'Сохранить и выбрать');

  function checkDup() {
    const code = codeInput.value.trim();
    const same = (list || []).filter(c => containerCodeKey(c) === containerCodeKey(code));
    if (!code) {
      dupNote.textContent = '';
      return;
    }
    dupNote.textContent = same.length
      ? `Номер «${code}» уже есть. Сохраним — в подсчёте возьмётся первая запись, новую выделим в реестре.`
      : '';
    dupNote.className = 'cont-quick-note' + (same.length ? ' warn' : '');
  }
  codeInput.addEventListener('input', checkDup);
  checkDup();

  saveBtn.addEventListener('click', async () => {
    const code = codeInput.value.trim();
    const type = typeInput.value.trim();
    if (!code) { codeInput.focus(); return toast('Впишите номер ёмкости', 'bad'); }
    const weightRaw = weightInput.value.trim();
    const weightG = weightRaw === '' ? 0 : parseQty(weightRaw);
    if (weightRaw !== '' && !isFinite(weightG)) {
      weightInput.focus();
      return toast('Вес — число в граммах', 'bad');
    }
    const name = `${type || 'ёмкость'} №${code}`;
    saveBtn.disabled = true;
    try {
      const rec = await enqueue({
        type: 'container', name: session.name, pin: session.pin,
        code, containerName: name, containerType: type, weightG,
        active: true,
      });
      const created = { code, name, type, weightG, volumeMl: 0, photo: '', note: '', active: true, id: rec.id, local: true };
      if (item) await rememberContainer(item, code);
      close();
      toast(weightG > 0 ? `Ёмкость №${code} добавлена` : `Ёмкость №${code} добавлена без веса`);
      if (onCreated) onCreated(created);
    } catch (e) {
      saveBtn.disabled = false;
      toast('Не удалось сохранить ёмкость', 'bad');
    }
  });

  overlay.append(h('div', { class: 'sheet short cont-quick' },
    h('div', { class: 'sheet-head' },
      h('p', { class: 'label' }, item ? `Новая ёмкость для «${item.name}»` : 'Новая ёмкость'),
      h('button', { class: 'x', onclick: close }, '✕')),
    h('p', { class: 'hint left' }, 'Три поля: номер на стикере, тип и вес пустой. Вес можно вписать позже — тогда вычитание не работает.'),
    h('div', { class: 'cont-quick-grid' },
      h('label', { class: 'cont-quick-field' }, h('span', { class: 'label' }, 'Номер'), codeInput),
      h('label', { class: 'cont-quick-field' }, h('span', { class: 'label' }, 'Тип'), typeInput),
      h('label', { class: 'cont-quick-field' }, h('span', { class: 'label' }, 'Вес пустой, г'), weightInput)),
    datalist, dupNote, saveBtn,
  ));
  document.body.append(overlay);
  setTimeout(() => weightInput.focus(), 50);
}

// ---------------------------------------------------------------------
//  Этикетка ёмкости: крупный номер, тип мелким шрифтом
//  Тот же путь печати, что у этикетки заготовки: PNG → «Поделиться» →
//  Label Expert / «Сохранить в Фото»; «Ещё» → PDF 30 × 20.
// ---------------------------------------------------------------------
function openContainerLabel(c) {
  const info = buildContainerLabel({ code: c.code, type: c.type, name: c.name });
  const overlay = h('div', { class: 'overlay' });
  const close = () => overlay.remove();
  const preview = h('img', { class: 'label-preview', alt: `Этикетка ёмкости №${c.code}`, src: labelDataUrl(info.canvas) });
  const ios = isIOSLike();
  const shareOk = canShareFiles();
  const fileName = `emkost-${String(c.code).replace(/[^\w.-]+/g, '')}-30x20`;

  async function onShare() {
    const res = await shareLabel(info.canvas, fileName + '.png', 'png', { filesOnly: ios });
    if (!res.ok && res.error !== 'Отменено') toast(res.error, 'bad');
  }
  async function onDownload(format) {
    try {
      await saveLabel(info.canvas, `${fileName}.${format}`, format);
      toast(format === 'jpg' ? 'JPG сохраняется в загрузки' : 'PNG сохраняется в загрузки');
    } catch (e) { toast('Не удалось сохранить файл', 'bad'); }
  }
  async function onPdf() { await printLabel(info.canvas); }

  const buttons = h('div', { class: 'label-btns' },
    shareOk ? h('button', { class: 'primary wide', onclick: onShare }, shareButtonText()) : null,
    h('button', { class: 'secondary', onclick: () => onDownload('png') }, 'Сохранить PNG'),
    h('button', { class: 'secondary', onclick: () => onDownload('jpg') }, 'Сохранить JPG'),
  );
  const howto = h('p', { class: 'label-howto' },
    ios
      ? h('span', { class: 'line' }, 'Печатать через Label Expert: «Сохранить в Фото» → «Сохранить изображение» → Label Expert → Image Print → 30×20, Original.')
      : h('span', { class: 'line' }, 'Печатать через Label Expert: Поделиться → Label Expert → Image Print → 30×20, Original.'),
    h('span', { class: 'line' }, 'На этой этикетке — только номер и тип: их видно на банке с любого расстояния.'));
  const more = h('details', { class: 'label-more' },
    h('summary', {}, 'Ещё'),
    h('button', { class: 'secondary', onclick: onPdf }, 'PDF (30 × 20 мм)'),
    h('p', { class: 'label-hint' }, 'Для офисного принтера или PDF.'));
  const box = h('div', { class: 'label-box cont-label-box' },
    h('div', { class: 'label-frame' }, preview),
    h('p', { class: 'label-note' }, `Ёмкость №${c.code}${c.name ? ' · ' + c.name : ''}${c.type ? ' · ' + c.type : ''}`),
    buttons, howto, more);
  overlay.append(h('div', { class: 'sheet short cont-label-sheet' },
    h('div', { class: 'sheet-head' }, h('p', { class: 'label' }, `Этикетка ёмкости №${c.code}`),
      h('button', { class: 'x', onclick: close }, '✕')),
    box));
  document.body.append(overlay);
}

/**
 * Подсчёт итога — та же формула, что на сервере (сервер всё равно пересчитает сам).
 * volumeMl — выбранный объём закрытой бутылки в мл; null — берём объём из Описи.
 */
function invTotal(item, full, openMl, weight, volumeMl = null, tare = item.tare, density = item.density) {
  if (item.unit === 'шт') return full;
  let open = 0;
  if (openMl !== null) open = openMl;
  else if (weight !== null) {
    const d = item.unit === 'г' ? 1 : density;
    open = tare && d ? Math.max(0, (weight - tare) / d) : 0;
  }
  const bottle = volumeMl !== null && volumeMl !== undefined ? volumeMl : (item.volume || 0);
  return Math.round((full * bottle + open) * 10) / 10;
}

/**
 * Объём тары → миллилитры. Сервер уже отдаёт число в мл, но клиент должен
 * понимать и «0,75», «0.75», «750 мл», «0,75 л» — на случай старого кэша,
 * ручной подстановки и демо-данных. Явно литры (< 10) умножаем на 1000.
 */
const TARE_VOLUME_TOLERANCE_ML = 5;
function tareVolumeMl(v) {
  const numMl = n => (!isFinite(n) || !(n > 0) ? 0 : Math.round(n < 10 ? n * 1000 : n));
  if (typeof v === 'number') return numMl(v);
  const s = String(v === null || v === undefined ? '' : v).toLowerCase().trim();
  if (!s) return 0;
  const m = /(\d+(?:[.,]\d+)?)/.exec(s.replace(/\s+/g, ''));
  if (!m) return 0;
  const n = Number(m[1].replace(',', '.'));
  if (!isFinite(n) || !(n > 0)) return 0;
  const unit = s.replace(/[\d.,\s]/g, '');
  const liters = /^(л|литр\w*|l|lt|liter\w*)$/.test(unit);
  return Math.round(liters || n < 10 ? n * 1000 : n);
}

/** Тара позиции для объёма: ближайший ±5 мл →通用-строка → null. */
function pickTareVariant(variants, volumeMl) {
  const list = Array.isArray(variants) ? variants : [];
  const ml = Math.max(0, Math.round(Number(volumeMl) || 0));
  if (ml > 0) {
    let best = null, bestDiff = Infinity;
    for (const v of list) {
      const vMl = tareVolumeMl(v.volumeMl);
      if (!(vMl > 0) || !(Number(v.tare) > 0)) continue;
      const diff = Math.abs(vMl - ml);
      if (diff <= TARE_VOLUME_TOLERANCE_ML && diff < bestDiff) {
        best = v;
        bestDiff = diff;
      }
    }
    if (best) return best;
  }
  return list.find(v => !(tareVolumeMl(v.volumeMl) > 0) && Number(v.tare) > 0) || null;
}

function invTareVariant(item, volumeMl) {
  return pickTareVariant(item && item.tareVariants, volumeMl);
}

/** Итог записи инвентаризации: упаковка, партии ёмкостей/бутылок, иначе как раньше. */
function invRecordTotal(item, r) {
  // «В упаковке»: пачек × нетто. Нетто запоминаем в записи, но если её нет —
  // берём из Описи (старая запись/другой телефон).
  const packs = Number(r.packs);
  const recNetG = Number(r.packNetG);
  const packNetG = recNetG > 0 ? recNetG : (Number(item.packNetG) > 0 ? Number(item.packNetG) : 0);
  if ((r.mode === 'упаковка' || (isFinite(packs) && packNetG > 0)) && isFinite(packs) && packNetG > 0) {
    let total = packs * packNetG;
    if (item.unit === 'мл') {
      const d = Number(item.density) || 0;
      if (!(d > 0)) return 0;
      total = total / d;
    }
    return Math.round(total * 10) / 10;
  }

  if (Array.isArray(r.parties) && r.parties.length) {
    let total = 0;
    for (const p of r.parties) {
      if (p && p.kind === 'container') {
        const net = Number(p.net);
        total += isFinite(net) ? net : Math.max(0, (Number(p.gross) || 0) - (Number(p.tare) || 0));
        continue;
      }
      const ml = p.volumeL > 0 ? Math.round(Number(p.volumeL) * 1000)
        : (item.bottleL > 0 ? Math.round(item.bottleL * 1000) : (item.volume || 0));
      if (p.weight !== null && p.weight !== undefined) {
        const tv = invTareVariant(item, ml);
        if (tv && tv.tare > 0 && tv.density > 0) {
          total += Math.max(0, (Number(p.weight) - tv.tare) / tv.density);
        }
      } else {
        total += (Number(p.full) || 0) * ml + (Number(p.openMl) || 0);
      }
    }
    return Math.round(total * 10) / 10;
  }

  // Одна ёмкость без массива партий (старая/ручная запись): вес из реестра.
  if (r.mode === 'ёмкость' && r.container) {
    const c = containerByCodeFor((config && config.containers) || [], r.container);
    if (c && Number(c.weightG) > 0 && Number(r.gross) > Number(c.weightG)) {
      const netG = Number(r.gross) - Number(c.weightG);
      if (item.unit === 'мл') {
        const d = Number(item.density) || 0;
        return d > 0 ? Math.round((netG / d) * 10) / 10 : 0;
      }
      return Math.round(netG * 10) / 10;
    }
  }

  const v = r.volumeL !== null && r.volumeL !== undefined && r.volumeL !== ''
    ? Number(r.volumeL) * 1000 : null;
  const tv = v !== null ? invTareVariant(item, v) : null;
  return invTotal(item, r.full || 0, r.openMl ?? null, r.weight ?? null, v,
    tv && tv.tare > 0 ? tv.tare : item.tare,
    tv && tv.density > 0 ? tv.density : item.density);
}

/** «0.7×1; 0.5×1» для истории/очереди из массива parties. */
function invPartiesText(r) {
  if (!Array.isArray(r.parties) || !r.parties.length) return '';
  return r.parties.map(p => {
    if (p && p.kind === 'container') {
      return `№${p.container}: ${fmtNum(p.gross)} − ${fmtNum(p.tare)} = ${fmtNum(p.net)} ${r.unit || 'г'}`;
    }
    const vol = p.volumeL > 0 ? String(Number(p.volumeL)).replace('.', ',') + ' л' : 'любой';
    if (p.kind === 'weight') return `${vol} × ${fmtNum(p.ml)} мл`;
    let s = `${vol} × ${fmtNum(p.full || 0)}`;
    if (p.openMl !== null && p.openMl !== undefined) s += ` + ${fmtNum(p.openMl)} мл`;
    if (p.ml && p.kind !== 'full') s += ` = ${fmtNum(p.ml)} мл`;
    return s;
  }).join('; ');
}

/** «0.7» → «0,7», «1» → «1»: объём бутылки в литрах, точность до миллилитра. */
function volumeText(litres) {
  const v = Math.round(Number(litres) * 1000) / 1000;
  return String(isFinite(v) ? v : 0).replace('.', ',');
}

function invSummary(r) {
  if (r.category === 'Нет в описи') return `нет в описи, ${r.unit === 'шт' ? r.full : r.openMl} ${r.unit}`;
  // «В упаковке»: пачек × нетто.
  if (r.mode === 'упаковка' && r.packs !== null && r.packs !== undefined && r.packs !== '') {
    return `упаковка: ${fmtNum(r.packs)} × ${fmtNum(r.packNetG || 0)} г`;
  }
  // «В ёмкости»: номер, брутто, тара и нетто — видно, откуда цифра.
  if (r.mode === 'ёмкость' || (Array.isArray(r.parties) && r.parties.some(p => p && p.kind === 'container'))) {
    return `ёмкости: ${invPartiesText(r)}`;
  }
  if (Array.isArray(r.parties) && r.parties.length) {
    return `партии: ${invPartiesText(r)}`;
  }
  // «Россыпью»: вес/объём как есть, без вычитания тары.
  if (r.mode === 'россыпь' || (r.mode === 'мл' && r.unit === 'г')) {
    return `россыпью ${fmtNum(r.openMl ?? 0)} ${r.unit}`;
  }
  // Запись «по весу»: полных 0, зато есть вес и плотность — показываем их.
  if (r.weight !== null && r.weight !== undefined &&
      (r.full || 0) === 0 && (r.openMl === null || r.openMl === undefined)) {
    const parts = [`по весу ${r.weight} г`];
    if (r.density !== null && r.density !== undefined && r.density !== '') {
      parts.push(`ρ ${volumeText(r.density)}${r.densitySource ? ' (' + r.densitySource + ')' : ''}`);
    }
    if (r.measuredMl !== null && r.measuredMl !== undefined && r.measuredMl !== '') {
      parts.push(`= ${r.measuredMl} мл`);
    }
    return parts.join(', ');
  }
  const parts = [`полных ${r.full || 0}`];
  if (r.volumeL !== null && r.volumeL !== undefined && r.volumeL !== '') {
    parts.push(`бутылка ${volumeText(r.volumeL)} л`);
  }
  if (r.openMl !== null && r.openMl !== undefined) parts.push(`открытая ${r.openMl} мл`);
  if (r.weight !== null && r.weight !== undefined) parts.push(`вес ${r.weight} г`);
  return parts.join(', ');
}
const fmtNum = n => Number(n).toLocaleString('ru-RU', { maximumFractionDigits: 1 });

/** Вход в инвентаризацию с главной: поиск начинается с чистого листа. */
function openInventory() {
  invSearchUi.root = '';
  invSearchUi.section = null;
  invSearchUi.query = '';
  go(screenInventory);
}

/** Что Я уже посчитал в этой инвентаризации на этом месте (из очереди и истории). */
async function myCounts(location) {
  const inv = config.inventory;
  const all = [...await listSent(), ...await listQueue()]
    .filter(r => r.type === 'inventory' && r.session === inv.active && r.location === location && r.name === session.name)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const map = new Map();
  for (const r of all) {
    const item = inv.items.find(it => it.category === r.category && it.name === r.item);
    if (item) map.set(r.category + '|' + r.item, invRecordTotal(item, r));
  }
  return map;
}

// ---------------------------------------------------------------------
//  ПОИСК ПО ВСЕЙ ОПИСИ (не только по открытому разделу)
//
//  Владелец: «сделать чтобы поиск работал по всем разделам, а не только
//  по тому, в котором ты находишься». Поэтому строка поиска ищет по всем
//  позициям, которые можно считать на этом месте, а под названием каждой
//  находки стоит раздел («Алкоголь · Виски») — иначе непонятно, почему
//  «Джин» нашёлся, когда открыт раздел «Вино».
//
//  Сравнение — nameKey(): регистр, «ё»→«е», лишние пробелы. Сначала
//  совпадения с началом названия, потом подстрока в названии, потом
//  раздел/вид. Пустой запрос — обычный список разделов (ничего не ищем).
//  Данные инвентаризации уже на телефоне, сеть не нужна.
// ---------------------------------------------------------------------
const INV_SEARCH_LIMIT = 50;

/** Что показывает строка поиска: запрос на главном экране и внутри раздела. */
const invSearchUi = { root: '', section: null, query: '' };

/** Позиции, которые можно считать на этом месте: роль + Gift-shop. */
function invItemsAt(location) {
  const isGiftPlace = giftLocs().includes(location);
  return invScope().items.filter(it => isGiftPlace === (it.category === GIFT));
}

/** Раздел позиции одной строкой: «Алкоголь · Виски». */
function invPlace(it) {
  return [it.category, it.kind].filter(Boolean).join(' · ');
}

/**
 * Совпадения по всей описи. Возвращает { list, total, limited }.
 * list уже обрезан до INV_SEARCH_LIMIT, total — сколько нашлось всего.
 */
function invSearch(items, query) {
  const q = nameKey(query);
  if (!q) return { list: [], total: 0, limited: false };
  const byNameStart = [], byNamePart = [], bySection = [];
  for (const it of items) {
    const n = nameKey(it.name);
    if (n.startsWith(q)) byNameStart.push(it);
    else if (n.includes(q)) byNamePart.push(it);
    else if (nameKey(it.category).includes(q) || nameKey(it.kind).includes(q) ||
      nameKey(invPlace(it)).includes(q)) bySection.push(it);
  }
  const byName = (a, b) => nameKey(a.name).localeCompare(nameKey(b.name), 'ru');
  const all = [...byNameStart.sort(byName), ...byNamePart.sort(byName), ...bySection.sort(byName)];
  return { list: all.slice(0, INV_SEARCH_LIMIT), total: all.length, limited: all.length > INV_SEARCH_LIMIT };
}

/** Строка позиции: название, под ним раздел, справа — уже посчитанное. */
function invItemRow(it, counts, { place = false } = {}) {
  const key = it.category + '|' + it.name;
  return h('button', { class: 'row', onclick: () => go(screenInvCount, it) },
    h('span', { class: 'row-main' },
      h('span', { class: 'row-title' }, it.name),
      place ? h('span', { class: 'row-sub' }, invPlace(it)) : null),
    counts.has(key) ? h('span', { class: 'ok-text' }, `✓ ${fmtNum(counts.get(key))} ${it.unit}`)
      : h('span', { class: 'muted' }, '—'));
}

/** Блок результатов поиска: «найдено N», строки с разделом, пустой ответ словами. */
function invSearchBlock(items, query, counts) {
  const res = invSearch(items, query);
  if (!res.total) {
    return [h('p', { class: 'hint left' },
      `По запросу «${query.trim()}» ничего нет. Проверьте название — искать можно по слову из названия или по разделу.`)];
  }
  return [
    h('p', { class: 'muted inv-found' }, res.limited
      ? `Найдено: ${res.total} · показаны первые ${INV_SEARCH_LIMIT}, уточните запрос`
      : `Найдено: ${res.total}`),
    ...res.list.map(it => invItemRow(it, counts, { place: true })),
  ];
}

// ---------------------------------------------------------------------
//  Голос в инвентаризации: «Бомбей, две полных, открытая триста пятьдесят»
// ---------------------------------------------------------------------
function voiceButton(onclick, text = '🎤 Сказать позицию и количество') {
  if (!voiceSupported()) {
    // Браузер не умеет распознавать речь (Firefox, Яндекс Браузер, Opera, некоторые встроенные браузеры)
    return h('p', { class: 'hint left' }, '🎤 Голосовой ввод в этом браузере не работает. ' +
      'Откройте приложение в Chrome, Safari или Edge — или пользуйтесь микрофоном на клавиатуре телефона.');
  }
  return h('button', { class: 'secondary voice-btn', onclick }, text);
}

/** Показывает «Слушаю…», ждёт фразу. Возвращает варианты распознавания или null. */
async function listenWithUi() {
  if (!voiceSupported()) {
    toast('Голос здесь не поддерживается — нажмите микрофон на клавиатуре', 'bad');
    return null;
  }
  const overlay = h('div', { class: 'overlay center' },
    h('div', { class: 'listen' }, h('div', { class: 'mic-pulse' }, '🎤'), h('p', {}, 'Слушаю…'),
      h('p', { class: 'muted' }, 'Например: «Бомбей, две полных, открытая триста»')));
  document.body.append(overlay);
  try {
    return await listenOnce();
  } catch (e) {
    toast(voiceErrorText(e), 'bad');
    return null;
  } finally {
    overlay.remove();
  }
}

/** Голосовой поиск позиции среди scopeItems и переход к вводу с подставленными цифрами. */
async function voiceInventory(scopeItems) {
  const alts = await listenWithUi();
  if (!alts) return;
  // Берём вариант распознавания, где позиция нашлась увереннее всего
  let best = null;
  for (const text of alts) {
    const r = parseInventoryPhrase(text, { items: scopeItems });
    if (r.candidates.length && (!best || r.candidates[0].score > best.r.candidates[0].score)) best = { text, r };
  }
  const heard = alts[0];
  if (!best) {
    // Ничего похожего в Описи — предлагаем записать как новую позицию
    return offerCustom(heard, scopeItems);
  }
  const open = (item) => {
    const q = parseInventoryPhrase(best.text, { item });
    go(screenInvCount, item, { full: q.full, open: q.open, weight: q.weight, heard: best.text });
  };
  if (confident(best.r.candidates)) return open(best.r.candidates[0].item);

  // Не уверены — даём выбрать из похожих
  const overlay = h('div', { class: 'overlay' });
  const close = () => overlay.remove();
  overlay.append(h('div', { class: 'sheet short' },
    h('div', { class: 'sheet-head' }, h('p', { class: 'label' }, `Услышал: «${best.text}». Что именно?`),
      h('button', { class: 'x', onclick: close }, '✕')),
    h('div', { class: 'picker-list' },
      ...best.r.candidates.map(c => h('button', { class: 'row', onclick: () => { close(); open(c.item); } },
        h('span', {}, c.item.name), h('span', { class: 'muted' }, c.item.kind || c.item.category))),
      h('button', { class: 'secondary', onclick: () => {
        close();
        go(screenInvCustom, { ...parseCustomPhrase(best.text), heard: best.text });
      } }, '+ Нет в списке — новая позиция'),
      h('button', { class: 'secondary', onclick: () => { close(); voiceInventory(scopeItems); } }, '🎤 Сказать ещё раз'))));
  document.body.append(overlay);
}

/** Позиция не нашлась голосом: добавить как новую или сказать ещё раз. */
function offerCustom(heard, scopeItems) {
  const overlay = h('div', { class: 'overlay' });
  const close = () => overlay.remove();
  overlay.append(h('div', { class: 'sheet short' },
    h('div', { class: 'sheet-head' }, h('p', { class: 'label' }, `Услышал: «${heard}». В описи такого нет.`),
      h('button', { class: 'x', onclick: close }, '✕')),
    h('div', { class: 'picker-list' },
      h('button', { class: 'primary', onclick: () => {
        close();
        go(screenInvCustom, { ...parseCustomPhrase(heard), heard });
      } }, '+ Добавить как новую позицию'),
      h('button', { class: 'secondary', onclick: () => { close(); voiceInventory(scopeItems); } }, '🎤 Сказать ещё раз'))));
  document.body.append(overlay);
}

/**
 * Позиция, которой нет в Описи (новая или забыли добавить).
 * Бармен пишет название, выбирает единицу и вводит ОБЩЕЕ количество.
 * В таблице такие строки собираются на листе «Нет в описи» — менеджер добавит их в Опись.
 */
function screenInvCustom(prefill = {}) {
  const inv = config.inventory;
  const root = h('main', { class: 'screen' }, header('Нет в описи'));
  const cap = s => s ? s.charAt(0).toUpperCase() + s.slice(1) : '';
  const nameInput = h('input', { type: 'text', placeholder: 'Название, например: Джин Монки 47 0,5', value: cap(prefill.name || '') });
  let unit = prefill.unit || 'мл';
  const unitBox = h('div', { class: 'chips' });
  const qtyLabel = h('p', { class: 'label' });
  const qty = h('input', { type: 'text', inputmode: 'decimal', placeholder: '0', class: 'qty big',
    value: prefill.amount !== null && prefill.amount !== undefined ? String(prefill.amount).replace('.', ',') : '' });
  function drawUnits() {
    unitBox.replaceChildren(...['мл', 'г', 'шт'].map(u => h('button', {
      class: 'chip' + (u === unit ? ' on' : ''), onclick: () => { unit = u; drawUnits(); },
    }, u)));
    qtyLabel.textContent = unit === 'шт' ? 'Сколько штук всего' : `Сколько всего, ${unit} (все бутылки вместе)`;
  }
  drawUnits();
  const comment = h('textarea', { rows: '2', placeholder: 'Комментарий: объём бутылки, где стоит, сколько полных…' });
  const saveBtn = h('button', { class: 'primary' }, 'Сохранить');
  saveBtn.addEventListener('click', async () => {
    const name = nameInput.value.trim();
    const q = parseQty(qty.value);
    if (!name) return toast('Введите название', 'bad');
    if (!(q >= 0)) return toast('Введите количество (можно 0)', 'bad');
    if (unit === 'шт' && !Number.isInteger(q)) return toast('Штуки — целое число', 'bad');
    const loc = await db.get('kv', 'invLocation');
    saveBtn.disabled = true;
    await enqueue({
      type: 'inventory', name: session.name, pin: session.pin,
      session: inv.active, location: loc, category: 'Нет в описи', kind: '', item: name, unit,
      full: unit === 'шт' ? q : 0, openMl: unit === 'шт' ? null : q, weight: null,
      comment: comment.value.trim(),
    });
    toast('Записано. Менеджер добавит позицию в опись');
    back();
  });
  root.append(
    prefill.heard ? h('p', { class: 'heard' }, `🎤 «${prefill.heard}» — проверьте название и цифры`) : null,
    h('p', { class: 'hint left' }, 'Позиции нет в описи? Запишите её здесь — цифра не потеряется, а менеджер потом добавит позицию в опись.'),
    h('p', { class: 'label' }, 'Название'), nameInput,
    h('p', { class: 'label' }, 'Единица'), unitBox,
    qtyLabel, qty, comment, saveBtn);
  if (!prefill.name) setTimeout(() => nameInput.focus(), 50);
  return root;
}

function screenInventory() {
  const inv = config.inventory || { active: '', locations: [], items: [] };
  const root = h('main', { class: 'screen' }, header('Инвентаризация'));
  // Реестр ёмкостей показываем только если бэкенд его отдаёт: со старым
  // бэкендом кнопка вела бы к пустому экрану и отклонённым записям.
  const containersBtn = Array.isArray(config.containers) ? h('button', {
    class: 'secondary inv-containers-btn',
    onclick: () => go(screenContainers),
  }, 'Ёмкости · реестр и этикетки') : null;
  if (!inv.active) {
    if (containersBtn) root.append(containersBtn);
    root.append(
      h('p', { class: 'hint' }, 'Сейчас нет активной инвентаризации. Менеджер включает её в таблице: лист «Списки», ячейка C2.'),
      h('button', { class: 'secondary', onclick: async () => { await loadConfig(); resetTo(screenHome); go(screenInventory); } }, 'Обновить'));
    return root;
  }
  root.append(h('p', { class: 'who' }, h('span', {}, 'Идёт: ', h('b', {}, inv.active))));

  const body = h('div', {});
  const locBox = h('div', { class: 'chips' });
  const scope = invScope();
  // Строка поиска на главном экране инвентаризации: ищет по ВСЕЙ описи,
  // а не только внутри раздела, в который зашли. Запрос запоминается в
  // invSearchUi, чтобы вернуться к результатам после подсчёта позиции.
  const search = h('input', {
    type: 'search', class: 'search', autocomplete: 'off',
    placeholder: 'Поиск по всей описи: название или раздел',
    value: invSearchUi.root,
  });
  // Если место одно — не спрашиваем, выбираем сразу
  if (scope.locations.length > 1) root.append(h('p', { class: 'label' }, 'Где считаете?'), locBox);
  root.append(search, ...(containersBtn ? [containersBtn] : []), body);

  async function draw() {
    let loc = await db.get('kv', 'invLocation');
    if (scope.locations.length === 1 && loc !== scope.locations[0]) {
      loc = scope.locations[0];
      await db.put('kv', loc, 'invLocation');
    }
    locBox.replaceChildren(...scope.locations.map(l => h('button', {
      class: 'chip' + (l === loc ? ' on' : ''),
      onclick: async () => { await db.put('kv', l, 'invLocation'); draw(); },
    }, l)));
    if (!loc || !scope.locations.includes(loc)) { body.replaceChildren(h('p', { class: 'hint' }, 'Выберите место')); return; }

    const counts = await myCounts(loc);
    // В Кабинете и на Витрине считаем только Gift-shop, на барах и складах — всё остальное
    const here = invItemsAt(loc);
    const voice = voiceButton(() => voiceInventory(here));
    const custom = q => h('button', { class: 'secondary', onclick: () => go(screenInvCustom, { name: q }) }, '+ Нет в описи');

    // Непустой запрос — результаты по всей описи с подписью раздела.
    if (invSearchUi.root.trim()) {
      body.replaceChildren(...invSearchBlock(here, invSearchUi.root, counts),
        custom(invSearchUi.root.trim()),
        h('button', { class: 'secondary', onclick: () => { invSearchUi.root = ''; search.value = ''; draw(); } }, 'Очистить поиск'));
      return;
    }

    const cats = {};
    here.forEach(it => {
      const c = (cats[it.category] = cats[it.category] || { total: 0, done: 0 });
      c.total++;
      if (counts.has(it.category + '|' + it.name)) c.done++;
    });
    const catNames = Object.keys(cats);
    if (catNames.length === 1) {
      // Одна категория (Gift-shop у админа) — сразу показываем её разделы: CD, Книги, Сувениры…
      const cat = catNames[0];
      const kinds = {};
      here.forEach(it => {
        const k = (kinds[it.kind || ''] = kinds[it.kind || ''] || { total: 0, done: 0 });
        k.total++;
        if (counts.has(it.category + '|' + it.name)) k.done++;
      });
      body.replaceChildren(voice, h('p', { class: 'label' }, cat),
        ...Object.entries(kinds).map(([kind, k]) => h('button', { class: 'row', onclick: () => go(screenInvItems, cat, kind || null) },
          h('span', {}, kind || 'Без раздела'), h('span', { class: k.done === k.total ? 'ok-text' : 'muted' }, `${k.done} / ${k.total}`))),
        custom());
      return;
    }
    body.replaceChildren(voice, h('p', { class: 'label' }, 'Категория'),
      ...Object.entries(cats).map(([cat, c]) => h('button', { class: 'row', onclick: () => go(screenInvItems, cat, null) },
        h('span', {}, cat), h('span', { class: c.done === c.total ? 'ok-text' : 'muted' }, `${c.done} / ${c.total}`))),
      custom());
  }
  search.addEventListener('input', () => { invSearchUi.root = search.value; draw(); });
  draw();
  return root;
}

/**
 * Список видов внутри категории (если они есть) или сразу позиции.
 * Строка поиска здесь тоже ищет по ВСЕЙ описи: владелец ищет «Джин», стоя
 * в «Вине», и видит раздел каждой находки. Пустой запрос — прежний список.
 */
function screenInvItems(category, kind) {
  const inv = config.inventory;
  const inCat = inv.items.filter(it => it.category === category);
  const kinds = [...new Set(inCat.map(it => it.kind).filter(Boolean))];
  const title = kind ? `${category} · ${kind}` : category;
  // Запрос живёт в invSearchUi, пока мы в том же разделе: после подсчёта
  // позиции и возврата строка поиска и результаты остаются на месте.
  if (!invSearchUi.section || invSearchUi.section.category !== category ||
      invSearchUi.section.kind !== (kind || '')) {
    invSearchUi.section = { category, kind: kind || '' };
    invSearchUi.query = '';
  }
  const root = h('main', { class: 'screen' }, header(title));
  const body = h('div', {});
  const search = h('input', {
    type: 'search', class: 'search', autocomplete: 'off',
    placeholder: 'Поиск по всей описи: название или раздел',
    value: invSearchUi.query,
  });
  const scope = inCat.filter(it => !kind || it.kind === kind);
  root.append(voiceButton(() => voiceInventory(scope)), search, body);

  async function draw() {
    const loc = await db.get('kv', 'invLocation');
    const counts = await myCounts(loc);
    const q = invSearchUi.query.trim();
    const here = invItemsAt(loc);
    const custom = h('button', { class: 'secondary', onclick: () => go(screenInvCustom, { name: q }) }, '+ Нет в описи');

    // Поиск — по всем позициям, доступным на этом месте, независимо от раздела.
    if (q) {
      body.replaceChildren(...invSearchBlock(here, q, counts), custom,
        h('button', { class: 'secondary', onclick: () => { invSearchUi.query = ''; search.value = ''; draw(); } }, 'Очистить поиск'));
      return;
    }

    // Если в категории есть виды и вид ещё не выбран (и нет поиска) — показываем виды
    if (!kind && kinds.length > 1) {
      body.replaceChildren(...kinds.map(k => {
        const list = inCat.filter(it => it.kind === k);
        const done = list.filter(it => counts.has(it.category + '|' + it.name)).length;
        return h('button', { class: 'row', onclick: () => go(screenInvItems, category, k) },
          h('span', {}, k), h('span', { class: done === list.length ? 'ok-text' : 'muted' }, `${done} / ${list.length}`));
      }), ...inCat.filter(it => !it.kind).map(it => invItemRow(it, counts)));
      return;
    }
    const list = inCat.filter(it => !kind || it.kind === kind);
    body.replaceChildren(...(list.length ? list.map(it => invItemRow(it, counts)) : [h('p', { class: 'hint' }, 'Ничего не найдено')]),
      custom);
  }
  search.addEventListener('input', () => { invSearchUi.query = search.value; draw(); });
  draw();
  return root;
}

/**
 * =====================================================================
 *  Ввод количества позиции. Три способа (как просил владелец):
 *    «Бутылками» — полные × объём + остаток открытой (в мл или весом);
 *    «В мл»      — сразу общее количество миллилитров;
 *    «По весу»   — взвесил бутылку на кухонных весах, ввёл граммы; приложение
 *                  вычитает вес пустой тары и делит на плотность.
 *
 *  Объём закрытой бутылки 1 / 0,7 / 0,5 — из Описи (см. прошлую доработку).
 *  Вес и плотность — из листа «Тара бутылок», его ведёт владелец. Нет веса
 *  пустой тары — «По весу» для позиции недоступен: поле неактивно и подсказка.
 *  Введённый вес не теряется при переключении способов.
 * ===================================================================== */
function screenInvCount(item, prefill = null) {
  const isPiece = item.unit === 'шт';
  const volumeUnit = item.unit === 'г' ? 'кг' : 'л';
  // Варианты тары из «Тара бутылок»: строка на каждый объём, volumeMl = 0 —
  //通用-строка «любой объём». Плотность посчитана сервером для каждой
  // строки; клиент только выбирает нужную строку по объёму.
  const tareVariants = Array.isArray(item.tareVariants) ? item.tareVariants : [];
  // Список объёмов — ТОЛЬКО из данных: объём из Описи + все конкретные
  // объёмы активных строк «Тара бутылок». Никакого захардкоженного 1/0,7/0,5/0,2.
  const ownVolumes = [];
  if (!isPiece && item.bottleL > 0) ownVolumes.push(tareVolumeMl(item.bottleL));
  if (!isPiece && item.unit !== 'г' && item.volume > 0) ownVolumes.push(tareVolumeMl(item.volume));
  const tareVolumes = Array.isArray(item.tareVolumes) ? item.tareVolumes : [];
  // Дубли по объёму склеиваем с допуском: 750 и 749,9 — один объём.
  const allVolumeMl = [];
  ownVolumes.concat(tareVolumes).map(tareVolumeMl).filter(v => v > 0).forEach(v => {
    if (!allVolumeMl.some(x => Math.abs(x - v) <= TARE_VOLUME_TOLERANCE_ML)) allVolumeMl.push(v);
  });
  allVolumeMl.sort((a, b) => b - a);
  // Есть ли у позиции своя строка «Тара бутылок» на конкретный объём (не通用).
  const hasSpecificTare = tareVariants.some(v => tareVolumeMl(v.volumeMl) > 0);
  let defaultL = item.bottleL > 0 ? Number(item.bottleL)
    : (item.volume > 0 ? Math.round((item.volume / 1000) * 1000) / 1000 : 0);
  // Объём из Описи мог не попасть в список (например, там только 1 л и 0,75):
  // выбираем самый большой из фактических, чтобы расчёт был валиден сразу.
  if (allVolumeMl.length &&
      (defaultL <= 0 || !allVolumeMl.some(v => Math.abs(v - defaultL * 1000) <= TARE_VOLUME_TOLERANCE_ML))) {
    defaultL = allVolumeMl[0] / 1000;
  }
  // Штуки и «объём не применяется» — без переключателя. Если объёмов нет
  // вообще — тоже: пишем «объём не задан» и не считаем по объёму/весу.
  const volumeAllowed = !isPiece && item.noVolume !== true && allVolumeMl.length > 0;
  const weightAllowed = !isPiece && item.noVolume !== true && allVolumeMl.length > 0;
  const numOr0 = v => (Number(v) > 0 ? Number(v) : 0);
  /** «расчётная: 1058 − 402 на 700 мл», «ручная», «справочная». */
  function densitySourceText(v) {
    if (v && v.densitySource === 'расчётная' &&
        numOr0(v.densityFullG) > 0 && numOr0(v.densityVolumeMl) > 0) {
      const show = x => String(Math.round(Number(x) * 10) / 10).replace('.', ',');
      return `расчётная: ${show(v.densityFullG)} − ${show(v.densityEmptyG)} на ${show(v.densityVolumeMl)} мл`;
    }
    return (v && v.densitySource) || 'справочная';
  }
  /** «0,7 л» у точной строки; у通用-строки — «тара по умолчанию». */
  function appliedVolumeText(v) {
    const ml = v ? tareVolumeMl(v.volumeMl) : 0;
    return ml > 0 ? `${volumeText(ml / 1000)} ${volumeUnit}` : 'тара по умолчанию';
  }
  const modes = [];
  const packAllowed = !isPiece && Number(item.packNetG) > 0;
  // Ёмкости — общий реестр «Ёмкости (банки, гастро)». Старый бэкенд их не
  // знает (в config нет поля containers) — тогда режим не показываем, чтобы
  // запись не отклонялась.
  const containersSupported = !!(config && Array.isArray(config.containers));
  if (!isPiece) {
    if (packAllowed) modes.push('pack');
    if (volumeAllowed) modes.push('bottle');
    if (weightAllowed) modes.push('weight');
    if (containersSupported) modes.push('container');
    // Россыпь — всегда.
    modes.push('loose');
  }
  const defaultMode = isPiece ? 'qty'
    : (volumeAllowed && defaultL > 0 ? 'bottle' : (packAllowed ? 'pack' : 'loose'));
  const state = {
    mode: defaultMode,
    full: '',            // полных закрытых
    open: '',            // остаток в «Бутылками» или общее количество в «Россыпью»
    openMode: 'ml',      // как вводим остаток: 'ml' | 'openWeight'
    weight: '',          // «По весу», граммы (общий вес бутылки на весах)
    packs: '',           // «В упаковке», число пачек
    container: null,     // выбранная ёмкость (объект из реестра)
    gross: '',           // «В ёмкости», брутто на весах, г
    volumeL: defaultL > 0 ? defaultL : null,
    volumesExpanded: false, // «ещё» для >4 объёмов
    parties: [],         // добавленные партии: {kind, volumeL, full, openMl, weight, ml}
  };
  const byBottle = () => state.mode === 'bottle' && state.volumeL !== null && state.volumeL > 0;
  /** Объём, по которому выбираем тару: 0 —通用-строка. */
  function selectedVolumeMl() {
    if (!volumeAllowed || state.volumeL === null || !(state.volumeL > 0)) return 0;
    return tareVolumeMl(state.volumeL);
  }
  /** Точный объём (±5 мл) →通用-строка; null — данных о таре для объёма нет. */
  function tareNowFor(volumeL) {
    const ml = volumeAllowed && volumeL !== null && Number(volumeL) > 0
      ? tareVolumeMl(volumeL) : 0;
    return pickTareVariant(tareVariants, ml);
  }
  function tareValuesFor(volumeL) {
    const v = tareNowFor(volumeL);
    return {
      variant: v,
      tare: v ? numOr0(v.tare) : 0,
      density: v ? numOr0(v.density) : 0,
      source: v ? (v.densitySource || '') : '',
      warn: v ? (v.densityWarn || '') : '',
    };
  }
  function tareValues() { return tareValuesFor(state.volumeL); }
  const tareReadyNow = () => !isPiece && tareValues().tare > 0;
  const densityReadyNow = () => tareReadyNow() && tareValues().density > 0;
  const canWeighOpenNow = () => {
    const t = tareValues();
    return !isPiece && t.tare > 0 && (item.unit === 'г' || t.density > 0);
  };
  /** «нет данных о таре для 0,7 л — добавьте строку в лист «Тара бутылок»». */
  function missingTareText() {
    const ml = selectedVolumeMl();
    if (ml > 0) {
      return `нет данных о таре для ${volumeText(ml / 1000)} ${volumeUnit} — добавьте строку в лист «${SHEET_TARE}»`;
    }
    return `вес тары не задан — заполните лист «${SHEET_TARE}»: позиция и вес_пустой_г`;
  }
  const fmtIn = v => (v === null || v === undefined ? '' : String(v).replace('.', ','));

  /** «Россыпью» для граммов, «В мл» для миллилитров: это прямой ввод без тары. */
  const looseLabel = () => (item.unit === 'г' ? 'Россыпью' : `В ${item.unit}`);
  /** Итог текущей ёмкости: {has, gross, tare, netG, net, error}. */
  function draftContainer() {
    return containerNetCalc(item, state.container, state.gross);
  }
  /** Как показать ёмкость в строке итога: «банка №3». */
  function draftContainerName() {
    return state.container ? containerShort(state.container) : 'ёмкость';
  }
  /** Быстрое добавление ёмкости прямо из подсчёта → сразу выбрать её. */
  async function quickAddContainer() {
    const list = await containersAll();
    openContainerQuickAdd({
      item,
      list,
      onCreated: c => {
        state.container = c;
        state.mode = 'container';
        drawFields();
        update();
        toast(c.weightG > 0 ? `Ёмкость №${c.code} выбрана` : `Ёмкость №${c.code}: вес не задан`);
      },
    });
  }
  /** Выбор из реестра: сверху недавние и уже бравшиеся для этой позиции. */
  function pickContainerFromRegistry() {
    openContainerPicker({
      item,
      onPick: c => {
        state.container = c;
        state.mode = 'container';
        drawFields();
        update();
      },
    });
  }
  function applyVoice(p) {
    if (!p) return;
    if (p.full !== null && p.full !== undefined) state.full = fmtIn(p.full);
    if (p.weight !== null && p.weight !== undefined && canWeighOpenNow()) { state.openMode = 'openWeight'; state.open = fmtIn(p.weight); }
    else if (p.open !== null && p.open !== undefined) { state.openMode = 'ml'; state.open = fmtIn(p.open); }
    if (state.full !== '' && modes.includes('bottle')) state.mode = 'bottle';
  }
  applyVoice(prefill);
  const root = h('main', { class: 'screen' }, header(item.name));

  /** Вес → миллилитры. Ошибки — только когда поле не пустое. */
  function weightCalc() {
    const t = tareValues();
    if (state.weight === '') return { has: false, w: null, ml: null, tare: t.tare, error: '' };
    const w = parseQty(state.weight);
    if (!isFinite(w)) return { has: true, w: null, ml: null, tare: t.tare, error: 'Впишите вес числом' };
    if (!(t.tare > 0)) return { has: true, w, ml: null, tare: 0, error: missingTareText() };
    if (!(t.density > 0)) return { has: true, w, ml: null, tare: t.tare, error: 'Плотность не задана' };
    if (!(w > t.tare)) return { has: true, w, ml: null, tare: t.tare, error: 'Больше похоже на пустую бутылку, проверьте вес' };
    return { has: true, w, ml: Math.round((w - t.tare) / t.density), tare: t.tare, error: '' };
  }

  // ---- Партии: одна позиция может быть в бутылках разного объёма
  //      и в нескольких ёмкостях (сколько ёмкостей — столько партий).
  const partiesAllowed = () => {
    if (isPiece) return false;
    if (state.mode === 'container') return true;
    if (state.mode === 'pack' || state.mode === 'loose') return false;
    return item.unit !== 'г' && volumeAllowed;
  };
  function partyVolumeMl(p) {
    const v = p && Number(p.volumeL);
    if (v > 0) return Math.round(v * 1000);
    return item.bottleL > 0 ? Math.round(item.bottleL * 1000) : (item.volume > 0 ? item.volume : 0);
  }
  /** Миллилитры открытой части партии, взвешенной на весах. */
  function partyMeasuredMl(p) {
    if (!p || p.weight === null || p.weight === undefined) return 0;
    const t = tareValuesFor(p.volumeL);
    if (!(t.tare > 0) || !(t.density > 0)) return 0;
    return Math.max(0, (Number(p.weight) - t.tare) / t.density);
  }
  function partyMl(p) {
    if (!p) return 0;
    if (p.kind === 'container') return Number(p.net) || 0;
    if (p.kind === 'weight') return partyMeasuredMl(p);
    let ml = (Number(p.full) || 0) * partyVolumeMl(p);
    if (p.openMl !== null && p.openMl !== undefined) ml += Number(p.openMl) || 0;
    if (p.weight !== null && p.weight !== undefined) ml += partyMeasuredMl(p);
    return ml;
  }
  /** Текущий ввод как партия (ещё не добавленный в список). */
  function draftParty() {
    if (!partiesAllowed()) return { party: null, error: '' };
    if (state.mode === 'container') {
      if (!state.container) return { party: null, error: '' };
      if (state.gross === '') return { party: null, error: '' };
      const c = draftContainer();
      if (c.error) return { party: null, error: c.error };
      if (!c.has) return { party: null, error: '' };
      return {
        party: {
          kind: 'container', container: state.container.code, containerName: state.container.name,
          gross: c.gross, tare: c.tare, net: c.net, netG: c.netG, ml: c.net,
        },
        error: '',
      };
    }
    if (state.mode === 'weight') {
      if (state.weight === '') return { party: null, error: '' };
      const c = weightCalc();
      if (c.error) return { party: null, error: c.error };
      if (!c.has) return { party: null, error: '' };
      return {
        party: { kind: 'weight', volumeL: state.volumeL, full: 0, openMl: null, weight: c.w, ml: c.ml },
        error: '',
      };
    }
    const full = state.full === '' ? 0 : parseQty(state.full);
    const open = state.open === '' ? null : parseQty(state.open);
    if (full === 0 && (open === null || open === 0)) return { party: null, error: '' };
    if (!(full >= 0) || !Number.isInteger(full)) return { party: null, error: 'Полных — целое число' };
    if (open !== null && !(open >= 0)) return { party: null, error: 'Проверьте остаток' };
    if (full > 0 && !byBottle()) return { party: null, error: 'Выберите объём закрытой бутылки' };
    const p = { kind: 'full', volumeL: state.volumeL, full: full, openMl: null, weight: null, ml: 0 };
    if (state.openMode === 'openWeight' && open !== null) p.weight = open;
    else p.openMl = open;
    p.ml = partyMl(p);
    return { party: p, error: '' };
  }
  function partiesTotalMl() {
    let total = state.parties.reduce((s, p) => s + partyMl(p), 0);
    const d = draftParty();
    if (d.party) total += d.party.ml;
    return total;
  }
  function partiesTotalDisplay() {
    const total = partiesTotalMl();
    const anyWeight = state.mode === 'weight' ||
      (state.mode === 'bottle' && state.openMode === 'openWeight') ||
      state.parties.some(p => p.kind === 'weight' || (p.kind !== 'container' && p.weight !== null));
    const anyContainer = state.mode === 'container' || state.parties.some(p => p.kind === 'container');
    if (anyWeight) return Math.round(total);
    return anyContainer ? Math.round(total * 10) / 10 : total;
  }
  function partyLabel(p) {
    if (p.kind === 'container') {
      return `№${p.container}: ${fmtNum(p.gross)} − ${fmtNum(p.tare)} = ${fmtNum(p.net)} ${item.unit}`;
    }
    const vol = p && Number(p.volumeL) > 0
      ? `${volumeText(p.volumeL)} ${volumeUnit}` : 'любой объём';
    if (p.kind === 'weight') return `${vol} × ${fmtNum(Math.round(partyMl(p)))} мл`;
    if (!p.full && p.openMl !== null && p.openMl !== undefined) {
      return `${vol} × ${fmtNum(p.openMl)} мл`;
    }
    let s = `${vol} × ${fmtNum(p.full || 0)}`;
    if (p.openMl !== null && p.openMl !== undefined) s += ` + ${fmtNum(p.openMl)} мл`;
    if (p.weight !== null && p.weight !== undefined) s += ` + ${fmtNum(Math.round(partyMeasuredMl(p)))} мл`;
    return s;
  }
  /** Партии к отправке: добавленные + текущий ввод, если он есть. */
  function collectPartiesForSave() {
    const list = state.parties.slice();
    const d = draftParty();
    if (d.error) return { error: d.error };
    if (d.party) list.push(d.party);
    return { parties: list };
  }

  const totalEl = h('p', { class: 'total' });
  function update() {
    if (isPiece) {
      const n = state.full === '' ? 0 : parseQty(state.full);
      totalEl.textContent = `Итого: ${fmtNum(isFinite(n) ? n : 0)} шт`;
      return;
    }
    if (state.mode === 'pack') {
      const packs = state.packs === '' ? null : parseQty(state.packs);
      const c = packNetCalc(item, state.packs);
      if (state.packs !== '' && !isFinite(packs)) {
        totalEl.replaceChildren('Проверьте число пачек', h('span', { class: 'total-calc' }, 'Впишите число без букв'));
        return;
      }
      if (state.packs !== '' && c.error) {
        totalEl.replaceChildren('Проверьте число пачек', h('span', { class: 'total-calc' }, c.error));
        return;
      }
      const total = state.packs === '' ? 0 : (c.net === null ? 0 : c.net);
      const line = state.packs === ''
        ? `1 пачка = ${fmtNum(item.packNetG)} г`
        : item.unit === 'мл'
          ? `${fmtNum(packs)} × ${fmtNum(c.netG)} г = ${fmtNum(c.net)} мл`
          : `${fmtNum(packs)} × ${fmtNum(c.netG)} г = ${fmtNum(c.net)} г`;
      totalEl.replaceChildren(`Итого: ${fmtNum(total)} ${item.unit}`,
        h('span', { class: 'total-calc' }, line));
      return;
    }
    if (state.mode === 'container') {
      const total = partiesTotalDisplay();
      const partyLine = state.parties.length
        ? ` · партии: ${state.parties.map(partyLabel).join(' + ')}` : '';
      if (state.container && !(Number(state.container.weightG) > 0)) {
        totalEl.replaceChildren('Вес ёмкости не задан', h('span', { class: 'total-calc' },
          `У ёмкости №${state.container.code} пустой вес — вычитать нечего. Взвесьте её или считайте «${looseLabel()}».`));
        return;
      }
      const d = draftContainer();
      if (state.gross !== '' && d.error) {
        totalEl.replaceChildren('Проверьте вес', h('span', { class: 'total-calc' }, d.error));
        return;
      }
      if (!state.container || state.gross === '') {
        const hint = state.container
          ? `Введите брутто: ${containerShort(state.container)} весит ${fmtNum(state.container.weightG)} г`
          : 'Выберите ёмкость из реестра или добавьте новую';
        totalEl.replaceChildren(`Итого: ${fmtNum(total)} ${item.unit}`,
          h('span', { class: 'total-calc' }, hint + partyLine));
        return;
      }
      const calcLine = item.unit === 'мл'
        ? `${fmtNum(d.gross)} г − ${fmtNum(d.tare)} г (${draftContainerName()}) = ` +
          `${fmtNum(d.netG)} г ÷ ${densityText(d.density)} = ${fmtNum(d.net)} мл`
        : `${fmtNum(d.gross)} г − ${fmtNum(d.tare)} г (${draftContainerName()}) = ${fmtNum(d.net)} г`;
      totalEl.replaceChildren(`Итого: ${fmtNum(total)} ${item.unit}`,
        h('span', { class: 'total-calc' }, calcLine + partyLine));
      return;
    }
    if (state.mode === 'weight') {
      const hasDraft = state.weight !== '';
      const d = hasDraft ? draftParty() : { party: null, error: '' };
      if (d.error) {
        totalEl.replaceChildren('Проверьте вес', h('span', { class: 'total-calc' }, d.error));
        return;
      }
      let total = partiesTotalMl();
      total = Math.round(total);
      const partyLine = state.parties.length
        ? ` · партии: ${state.parties.map(partyLabel).join(' + ')}` : '';
      if (!hasDraft) {
        totalEl.replaceChildren(`Итого: ${fmtNum(total)} ${item.unit}`,
          partyLine ? h('span', { class: 'total-calc' }, partyLine.slice(3)) : null);
        return;
      }
      const c = weightCalc();
      if (c.error) {
        totalEl.replaceChildren('Проверьте вес', h('span', { class: 'total-calc' }, c.error));
        return;
      }
      totalEl.replaceChildren(`Итого: ${fmtNum(total)} ${item.unit}`,
        h('span', { class: 'total-calc' },
          `${fmtNum(c.w)} г − ${fmtNum(c.tare)} г тары = ${fmtNum(c.ml)} мл` + partyLine));
      return;
    }
    const full = state.full === '' ? 0 : parseQty(state.full);
    const open = state.open === '' ? null : parseQty(state.open);
    if (!(full >= 0) || (open !== null && !(open >= 0))) { totalEl.textContent = 'Проверьте цифры'; return; }
    if (state.mode === 'loose') {
      totalEl.replaceChildren(`Итого: ${fmtNum(open === null ? 0 : open)} ${item.unit}`);
      return;
    }
    const d = draftParty();
    if (d.error) {
      totalEl.replaceChildren('Проверьте цифры', h('span', { class: 'total-calc' }, d.error));
      return;
    }
    let t = partiesTotalMl();
    if (state.openMode === 'openWeight' || state.parties.some(p => p.kind === 'weight' || p.weight !== null)) {
      t = Math.round(t);
    }
    // Вторая строка — как посчитано: «2 × 0,7 л + 150 мл» и партии.
    const add = [];
    if (d.party) {
      if (byBottle() && full) add.push(`${full} × ${volumeText(state.volumeL)} ${volumeUnit}`);
      if (state.openMode === 'ml' && open !== null && open > 0) add.push(`${fmtNum(open)} мл`);
      if (state.openMode === 'openWeight' && open !== null) add.push('остаток по весу');
    }
    if (state.parties.length) add.push(`партии: ${state.parties.map(partyLabel).join(' + ')}`);
    totalEl.replaceChildren(`Итого: ${fmtNum(t)} ${item.unit}`,
      add.length ? h('span', { class: 'total-calc' }, add.join(' + ')) : null);
  }

  // ---- Способ подсчёта: только применимые к позиции
  const modeBox = h('div', { class: 'chips inv-modes' });
  const modeLabel = {
    pack: 'В упаковке', container: 'В ёмкости',
    bottle: 'Бутылками', weight: 'По весу', loose: looseLabel(),
  };
  function drawModeChips() {
    modeBox.replaceChildren(...modes.map(m => h('button', {
      class: 'chip' + (state.mode === m ? ' on' : ''),
      onclick: () => { state.mode = m; drawFields(); update(); },
    }, modeLabel[m])));
  }

  const fullInput = h('input', { type: 'text', inputmode: 'numeric', placeholder: '0', class: 'qty big inv-full', value: state.full, oninput: e => { state.full = e.target.value; update(); } });
  const stepper = h('div', { class: 'stepper' },
    h('button', { class: 'secondary', onclick: () => { const n = Math.max(0, (parseQty(state.full) || 0) - 1); state.full = String(n); fullInput.value = n; update(); } }, '−'),
    fullInput,
    h('button', { class: 'secondary', onclick: () => { const n = (parseQty(state.full) || 0) + 1; state.full = String(n); fullInput.value = n; update(); } }, '+'));

  const openInput = h('input', { type: 'text', inputmode: 'decimal', placeholder: '0', class: 'qty big inv-open', value: state.open, oninput: e => { state.open = e.target.value; update(); } });
  const openLabel = h('p', { class: 'label' });
  const subModeBox = h('div', { class: 'chips inv-open-modes' });
  function drawOpenLabel() {
    if (state.mode === 'loose') {
      openLabel.textContent = item.unit === 'г'
        ? 'Вес нетто, г (взвесили в пакете или лётке)'
        : `Количество, ${item.unit}`;
      return;
    }
    openLabel.textContent = byBottle()
      ? (state.openMode === 'ml' ? `Открытая: остаток, ${item.unit}` : 'Открытая: вес на весах вместе с бутылкой, г')
      : `Количество, ${item.unit}`;
  }
  function drawSubMode() {
    subModeBox.replaceChildren(
      h('button', { class: 'chip' + (state.openMode === 'ml' ? ' on' : ''), onclick: () => { state.openMode = 'ml'; drawFields(); update(); } }, `В ${item.unit}`),
      canWeighOpenNow() ? h('button', { class: 'chip' + (state.openMode === 'openWeight' ? ' on' : ''), onclick: () => { state.openMode = 'openWeight'; drawFields(); update(); } }, 'Весом') : null);
  }

  // ---- «В упаковке»: пачек × нетто. Весы не нужны.
  const packInput = h('input', {
    type: 'text', inputmode: 'decimal', placeholder: '0', class: 'qty big inv-packs',
    value: state.packs, oninput: e => { state.packs = e.target.value; update(); },
  });
  const packStepper = h('div', { class: 'stepper' },
    h('button', { class: 'secondary', onclick: () => { const n = Math.max(0, (parseQty(state.packs) || 0) - 1); state.packs = String(n); packInput.value = n; update(); } }, '−'),
    packInput,
    h('button', { class: 'secondary', onclick: () => { const n = (parseQty(state.packs) || 0) + 1; state.packs = String(n); packInput.value = n; update(); } }, '+'));
  const packHint = h('p', { class: 'muted inv-pack-hint' });

  // ---- «В ёмкости»: выбор из реестра + брутто → (брутто − вес ёмкости)
  const containerPickBtn = h('button', { class: 'secondary inv-container-pick' });
  const containerNewBtn = h('button', { class: 'secondary inv-container-new' }, '+ Новая ёмкость');
  const grossInput = h('input', {
    type: 'text', inputmode: 'decimal', placeholder: '0', class: 'qty big inv-gross',
    value: state.gross, oninput: e => { state.gross = e.target.value; update(); },
  });
  const containerInfo = h('p', { class: 'muted inv-container-info' });
  const containerNoWeight = h('div', { class: 'inv-container-noweight' });
  const toLooseBtn = h('button', {
    class: 'secondary',
    onclick: () => {
      state.mode = 'loose';
      state.gross = '';
      grossInput.value = '';
      state.open = '';
      openInput.value = '';
      drawFields();
      update();
      toast('Считаем россыпью: вес нетто без вычитания тары');
    },
  }, 'Считать «Россыпью»');
  containerPickBtn.addEventListener('click', pickContainerFromRegistry);
  containerNewBtn.addEventListener('click', quickAddContainer);
  function drawContainerPick() {
    if (!state.container) {
      containerPickBtn.textContent = 'Выбрать ёмкость';
      containerPickBtn.classList.remove('on');
      return;
    }
    containerPickBtn.textContent = `${containerShort(state.container)} · ${containerWeightText(state.container)}`;
    containerPickBtn.classList.toggle('on', Number(state.container.weightG) > 0);
  }
  function drawContainerInfo() {
    const c = state.container;
    const d = draftContainer();
    if (!c) {
      containerInfo.textContent = '';
      containerNoWeight.replaceChildren();
      return;
    }
    const noWeight = !(Number(c.weightG) > 0);
    containerNoWeight.replaceChildren(...(noWeight ? [
      h('p', { class: 'hint left bad' },
        `У ёмкости №${c.code} не задан вес пустой — вычитать нечего, ноль не подставляем. ` +
        'Взвесьте ёмкость или считайте россыпью.'),
      toLooseBtn,
    ] : []));
    if (noWeight) { containerInfo.textContent = ''; return; }
    if (state.gross === '') {
      containerInfo.textContent = `${containerShort(c)}: ${fmtNum(c.weightG)} г пустая. Введите брутто.`;
      return;
    }
    if (d.error) { containerInfo.textContent = d.error; return; }
    containerInfo.textContent = item.unit === 'мл'
      ? `${fmtNum(d.gross)} г − ${fmtNum(d.tare)} г (${containerShort(c)}) = ${fmtNum(d.netG)} г ÷ ${densityText(d.density)} = ${fmtNum(d.net)} мл`
      : `${fmtNum(d.gross)} г − ${fmtNum(d.tare)} г (${containerShort(c)}) = ${fmtNum(d.net)} г`;
  }

  // ---- Объём закрытой бутылки: 1 / 0,7 / 0,5 (+ значение из Описи, если другое)
  const volLabel = h('p', { class: 'label' }, 'Объём закрытой бутылки');
  const volBox = h('div', { class: 'chips inv-volume' });
  const volHint = h('p', { class: 'muted inv-volume-hint' });
  const noVolumeHint = h('p', { class: 'hint left inv-no-volume' },
    item.noVolume === true
      ? 'объём не применяется'
      : `объём не задан — укажите объём в Описи или добавьте строку в «${SHEET_TARE}»`);
  const VOLUME_CHIPS_MAX = 4;
  function volumeOptions() {
    return state.volumesExpanded ? allVolumeMl : allVolumeMl.slice(0, VOLUME_CHIPS_MAX);
  }
  function drawVolume() {
    const all = allVolumeMl;
    if (!all.length) {
      volBox.replaceChildren();
      volBox.classList.add('hidden');
      volHint.textContent = item.noVolume === true
        ? 'объём не применяется'
        : `объём не задан — укажите объём в Описи или добавьте строку в «${SHEET_TARE}»`;
      return;
    }
    if (all.length === 1) {
      // Один объём — кнопка не нужна, только подпись.
      volBox.replaceChildren();
      volBox.classList.add('hidden');
      volHint.textContent = `Объём: ${volumeText(all[0] / 1000)} ${volumeUnit}.`;
      return;
    }
    volBox.classList.remove('hidden');
    const shown = volumeOptions();
    const chips = shown.map(v => h('button', {
      class: 'chip' + (state.volumeL !== null && Math.abs(v - state.volumeL * 1000) <= TARE_VOLUME_TOLERANCE_ML ? ' on' : ''),
      onclick: () => { state.volumeL = v / 1000; drawVolume(); drawFields(); update(); },
    }, `${volumeText(v / 1000)} ${volumeUnit}`));
    if (all.length > shown.length) {
      chips.push(h('button', {
        class: 'chip inv-volume-more',
        onclick: () => { state.volumesExpanded = true; drawVolume(); },
      }, 'ещё'));
    } else if (state.volumesExpanded && all.length > VOLUME_CHIPS_MAX) {
      chips.push(h('button', {
        class: 'chip inv-volume-more',
        onclick: () => { state.volumesExpanded = false; drawVolume(); },
      }, 'свернуть'));
    }
    volBox.replaceChildren(...chips);
    const ownDefault = item.bottleL > 0 ? Number(item.bottleL)
      : (item.volume > 0 ? Number(item.volume) / 1000 : 0);
    volHint.textContent = ownDefault > 0
      ? `В Описи: ${volumeText(ownDefault)} ${volumeUnit}. Если бутылка другая — выберите объём, итог пересчитается.`
      : `Объёмы из «${SHEET_TARE}»: ${all.map(v => volumeText(v / 1000)).join(', ')} ${volumeUnit}. Выберите объём.`;
  }

  // ---- «По весу»: поле веса. Без строки тары для объёма режим выключен.
  const weightLabel = h('p', { class: 'label' }, 'Вес бутылки на весах, г');
  const weightInput = h('input', {
    type: 'text', inputmode: 'decimal', placeholder: densityReadyNow() ? '0' : '—',
    class: 'qty big inv-weight', value: state.weight, disabled: !densityReadyNow(),
    oninput: e => { state.weight = e.target.value; drawWeightInfo(); update(); },
  });
  const weightInfo = h('p', { class: 'muted inv-weight-info' });
  const weightHint = h('p', { class: 'hint left inv-weight-hint' });
  const densityHint = h('p', { class: 'hint left inv-weight-hint' });
  /** «Для 0,75 л своей строки нет — тара по умолчанию 430 г». */
  const defaultTareHint = h('p', { class: 'hint left inv-default-tare' });
  function drawDefaultTareHint() {
    const t = tareValues();
    const ml = selectedVolumeMl();
    const fallback = t.variant && !(tareVolumeMl(t.variant.volumeMl) > 0);
    if (!hasSpecificTare || !fallback || !(t.tare > 0) || !(ml > 0)) {
      defaultTareHint.textContent = '';
      defaultTareHint.classList.add('hidden');
      return;
    }
    defaultTareHint.textContent = `Для ${volumeText(ml / 1000)} ${volumeUnit} своей строки в «${SHEET_TARE}» нет — ` +
      `применена тара по умолчанию: ${fmtNum(t.tare)} г (строка с пустым объёмом).`;
    defaultTareHint.classList.remove('hidden');
  }
  function drawWeightInfo() {
    if (state.mode !== 'weight') return;
    const t = tareValues();
    const ready = t.tare > 0 && t.density > 0;
    if (!ready) { weightInfo.textContent = ''; weightInfo.className = 'muted inv-weight-info'; return; }
    const c = weightCalc();
    const dw = t.density < 0.8 || t.density > 1.4;
    // Ровно та прозрачность, которой не хватало: какая тара применена и
    // откуда плотность. «тара 430 г (0,7 л)».
    const volMl = t.variant ? tareVolumeMl(t.variant.volumeMl) : 0;
    const tarePart = volMl > 0
      ? `тара ${fmtNum(t.tare)} г (${appliedVolumeText(t.variant)})`
      : `тара по умолчанию: ${fmtNum(t.tare)} г (в строке «${SHEET_TARE}» объём не указан)`;
    const parts = [`${tarePart} · плотность ${densityText(t.density)} (${densitySourceText(t.variant)})`];
    if (c.error) parts.push(c.error);
    if (dw) parts.push(`плотность ${densityText(t.density)} вне обычного диапазона 0,8–1,4 — проверьте лист «${SHEET_TARE}»`);
    weightInfo.textContent = parts.join(' · ');
    weightInfo.className = 'muted inv-weight-info' + (c.error ? ' bad' : dw ? ' warn' : '');
  }

  // ---- Партии: накопленный список и кнопка «Добавить»
  const partiesBox = h('div', { class: 'inv-parties' });
  const partiesLabel = h('p', { class: 'label' }, 'Партии');
  const partiesList = h('div', { class: 'inv-party-list' });
  const partiesTotalEl = h('p', { class: 'inv-parties-total' });
  const addPartyBtn = h('button', { class: 'secondary inv-add-party' }, 'Добавить партию');
  partiesBox.append(partiesLabel, partiesList, partiesTotalEl);
  addPartyBtn.addEventListener('click', () => {
    const d = draftParty();
    if (d.error) return toast(d.error, 'bad');
    if (!d.party) {
      return toast(state.mode === 'container' ? 'Выберите ёмкость и введите брутто' : 'Введите количество для партии', 'bad');
    }
    state.parties.push(d.party);
    if (state.mode === 'container') {
      // Следующая банка — следующий номер: чистим выбор и брутто.
      state.gross = '';
      grossInput.value = '';
      state.container = null;
    } else if (state.mode === 'weight') {
      state.weight = '';
      weightInput.value = '';
    } else {
      state.full = '';
      state.open = '';
      fullInput.value = '';
      openInput.value = '';
    }
    drawFields();
    update();
  });
  function drawParties() {
    const allowed = partiesAllowed();
    addPartyBtn.classList.toggle('hidden', !allowed);
    const has = allowed && state.parties.length > 0;
    partiesBox.classList.toggle('hidden', !has);
    addPartyBtn.textContent = state.mode === 'container' ? 'Добавить ёмкость'
      : (state.mode === 'weight' ? 'Добавить по весу' : 'Добавить партию');
    if (!allowed) return;
    if (has) {
      partiesList.replaceChildren(...state.parties.map((p, i) => h('div', { class: 'inv-party' },
        h('span', { class: 'inv-party-text' }, partyLabel(p)),
        h('button', {
          class: 'inv-party-del', title: 'Удалить партию', 'aria-label': 'Удалить партию',
          onclick: () => { state.parties.splice(i, 1); drawFields(); update(); },
        }, '✕'))));
      partiesTotalEl.textContent = `Всего: ${fmtNum(partiesTotalDisplay())} ${item.unit}`;
    } else {
      partiesList.replaceChildren();
      partiesTotalEl.textContent = '';
    }
  }

  // ---- Поля экрана: что показывать, зависит от способа
  const fields = h('div', {});
  function drawFields() {
    const kids = [];
    if (isPiece) {
      kids.push(h('p', { class: 'label' }, 'Количество, шт'), stepper);
    } else {
      kids.push(modeBox);
      if (state.mode === 'pack') {
        packHint.textContent = `1 пачка = ${fmtNum(item.packNetG)} г` +
          (item.unit === 'мл' && Number(item.density) > 0 ? ` · плотность ${densityText(item.density)}` : '');
        kids.push(h('p', { class: 'label' }, 'Пачек (упаковок)'), packStepper, packHint);
      } else if (state.mode === 'container') {
        drawContainerPick();
        drawContainerInfo();
        kids.push(h('p', { class: 'label' }, 'Ёмкость'), containerPickBtn, containerNewBtn,
          containerNoWeight,
          h('p', { class: 'label' }, 'Брутто на весах, г'), grossInput, containerInfo);
        if (partiesAllowed()) kids.push(addPartyBtn, partiesBox);
      } else if (state.mode === 'bottle') {
        if (volumeAllowed) kids.push(volLabel, volBox, volHint, defaultTareHint);
        if (byBottle()) kids.push(h('p', { class: 'label' }, 'Полных (закрытых)'), stepper);
        if (canWeighOpenNow()) kids.push(subModeBox);
        kids.push(openLabel, openInput);
        if (partiesAllowed()) kids.push(addPartyBtn, partiesBox);
      } else if (state.mode === 'loose') {
        if (item.unit !== 'г' && allVolumeMl.length === 0) kids.push(noVolumeHint);
        kids.push(openLabel, openInput);
      } else {
        // «По весу»: объём тоже выбирается — у 0,5 / 0,7 / 1,0 своя тара.
        if (volumeAllowed) kids.push(volLabel, volBox, volHint, defaultTareHint);
        const t = tareValues();
        weightInput.disabled = !(t.tare > 0 && t.density > 0);
        weightInput.placeholder = weightInput.disabled ? '—' : '0';
        kids.push(weightLabel,
          h('p', { class: 'muted inv-tare-hint' }, `Вес пустой бутылки — в листе «${SHEET_TARE}».`),
          weightInput, weightInfo);
        if (!(t.tare > 0)) {
          weightHint.textContent = missingTareText();
          kids.push(weightHint);
        } else if (!(t.density > 0)) {
          densityHint.textContent = t.warn ||
            `Плотность не задана — впишите «плотность_вручную» или заполните объём, вес полной и вес пустой в лист «${SHEET_TARE}».`;
          kids.push(densityHint);
        } else if (t.warn) {
          // Плотность есть, но данные стоит проверить (например, перепутаны C и F).
          densityHint.textContent = t.warn;
          kids.push(densityHint);
        }
        if (partiesAllowed()) kids.push(addPartyBtn, partiesBox);
      }
    }
    fields.replaceChildren(...kids);
    drawModeChips();
    drawSubMode();
    drawOpenLabel();
    drawVolume();
    drawDefaultTareHint();
    drawWeightInfo();
    drawParties();
  }

  const comment = h('textarea', { rows: '2', placeholder: 'Комментарий (необязательно)' });
  const saveBtn = h('button', { class: 'primary' }, 'Сохранить');
  saveBtn.addEventListener('click', async () => {
    const loc = await db.get('kv', 'invLocation');
    const common = {
      type: 'inventory', name: session.name, pin: session.pin,
      session: config.inventory.active, location: loc, category: item.category, kind: item.kind, item: item.name,
      unit: item.unit,
      comment: comment.value.trim(),
    };
    const done = () => { toast('Записано'); back(); };
    const hasAddedParties = partiesAllowed() && state.parties.length > 0;

    if (isPiece) {
      if (state.full === '') return toast('Введите количество (можно 0)', 'bad');
      const n = parseQty(state.full);
      if (!(n >= 0) || !Number.isInteger(n)) return toast('Количество — целое число', 'bad');
      saveBtn.disabled = true;
      await enqueue({ ...common, mode: 'шт', full: n, openMl: null, weight: null, volumeL: null });
      return done();
    }

    if (state.mode === 'pack') {
      if (state.packs === '') return toast('Введите число пачек (можно 0)', 'bad');
      const packs = parseQty(state.packs);
      if (!(packs >= 0)) return toast('Число пачек — не отрицательное', 'bad');
      const c = packNetCalc(item, state.packs);
      if (c.error) return toast(c.error, 'bad');
      saveBtn.disabled = true;
      await enqueue({
        ...common, mode: 'упаковка', packs, packNetG: item.packNetG,
        full: 0, openMl: null, weight: null, volumeL: null,
      });
      return done();
    }

    if (state.mode === 'container') {
      // Если партии уже добавлены, выбранная ёмкость не обязательна: их и пишем.
      const cp = collectPartiesForSave();
      if (cp.error) return toast(cp.error, 'bad');
      if (!cp.parties.length) {
        return toast(state.container
          ? 'Введите брутто и добавьте ёмкость'
          : 'Выберите ёмкость', 'bad');
      }
      saveBtn.disabled = true;
      await enqueue({
        ...common, mode: 'ёмкость', full: 0, openMl: null, weight: null, volumeL: null,
        parties: cp.parties,
      });
      return done();
    }

    if (state.mode === 'weight') {
      if (hasAddedParties) {
        const cp = collectPartiesForSave();
        if (cp.error) return toast(cp.error, 'bad');
        if (!cp.parties.length) return toast('Добавьте партию', 'bad');
        saveBtn.disabled = true;
        await enqueue({ ...common, mode: 'вес', full: 0, openMl: null, weight: null, volumeL: null, parties: cp.parties });
        return done();
      }
      const t = tareValues();
      if (!(t.tare > 0)) return toast(missingTareText(), 'bad');
      if (!(t.density > 0)) {
        return toast(t.warn ||
          `Плотность не задана — впишите «плотность_вручную» или заполните объём, вес полной и вес пустой в лист «${SHEET_TARE}»`, 'bad');
      }
      const c = weightCalc();
      if (!c.has) return toast('Введите вес бутылки, г', 'bad');
      if (c.error) return toast(c.error, 'bad');
      saveBtn.disabled = true;
      await enqueue({
        ...common, mode: 'вес', full: 0, openMl: null, weight: c.w,
        // Объём — чтобы сервер взял тару именно этого объёма.
        volumeL: volumeAllowed && state.volumeL ? state.volumeL : null,
        density: Math.round(t.density * 1000) / 1000, densitySource: t.source, measuredMl: c.ml,
      });
      return done();
    }

    const full = state.full === '' ? 0 : parseQty(state.full);
    const open = state.open === '' ? null : parseQty(state.open);
    if (state.mode === 'loose') {
      if (open === null) return toast('Введите количество', 'bad');
      if (!(open >= 0)) return toast('Проверьте количество', 'bad');
      saveBtn.disabled = true;
      await enqueue({
        ...common, mode: item.unit === 'г' ? 'россыпь' : 'мл',
        full: 0, openMl: open, weight: null, volumeL: null,
      });
      return done();
    }

    if (hasAddedParties) {
      const cp = collectPartiesForSave();
      if (cp.error) return toast(cp.error, 'bad');
      if (!cp.parties.length) return toast('Добавьте партию', 'bad');
      saveBtn.disabled = true;
      await enqueue({ ...common, mode: 'бутылки', full: 0, openMl: null, weight: null, volumeL: null, parties: cp.parties });
      return done();
    }

    if (state.full === '' && state.open === '') return toast('Введите количество (можно 0)', 'bad');
    if (!(full >= 0) || !Number.isInteger(full)) return toast('Полных — целое число', 'bad');
    if (open !== null && !(open >= 0)) return toast('Проверьте остаток', 'bad');
    // Объём нужен, только если считаем закрытыми бутылками. Не угадываем.
    if (full > 0 && !byBottle()) {
      return toast(volumeAllowed ? 'Выберите объём закрытой бутылки' : 'Впишите общее количество без полных', 'bad');
    }
    saveBtn.disabled = true;
    await enqueue({
      ...common, mode: 'бутылки', full,
      volumeL: byBottle() ? state.volumeL : null,
      openMl: state.openMode === 'ml' ? open : null,
      weight: state.openMode === 'openWeight' ? open : null,
    });
    return done();
  });

  const heardBox = h('p', { class: 'heard' + (prefill && prefill.heard ? '' : ' hidden') },
    prefill && prefill.heard ? `🎤 «${prefill.heard}» — проверьте цифры` : '');
  const voiceAgain = voiceButton(async () => {
    const alts = await listenWithUi();
    if (!alts) return;
    const p = parseInventoryPhrase(alts[0], { item });
    applyVoice(p);
    fullInput.value = state.full; openInput.value = state.open;
    drawFields(); update();
    heardBox.textContent = `🎤 «${alts[0]}» — проверьте цифры`;
    heardBox.classList.remove('hidden');
  }, '🎤 Сказать цифры');
  root.append(
    h('p', { class: 'muted' }, [item.category, item.kind,
      defaultL > 0 ? `бутылка ${volumeText(defaultL)} ${volumeUnit}` : '',
      item.packNetG > 0 ? `упаковка ${fmtNum(item.packNetG)} г` : '',
      item.noVolume === true ? 'объём не применяется' : ''].filter(Boolean).join(' · ')),
    heardBox, voiceAgain, fields,
    totalEl, comment, saveBtn,
  );
  drawFields();
  update();
  if (!prefill) setTimeout(() => {
    if (state.mode === 'weight') weightInput.focus();
    else if (state.mode === 'pack') packInput.focus();
    else if (state.mode === 'container') grossInput.focus();
    else if (isPiece || byBottle()) fullInput.focus();
    else openInput.focus();
  }, 50);
  return root;
}

/** «0.937» → «0,937» для плотности (та же запись, что у объёма). */
function densityText(v) { return volumeText(v); }


// =====================================================================
//  АКТЫ ПЕРЕРАБОТКИ
//  Простые: было → стало (мята без веточек, лимоны → фреш), выход в %.
//  По рецепту: вводишь ключевое сырьё — остальное пересчитывается
//  по пропорции рецепта (цифры можно поправить), «стало» — по факту.
// =====================================================================

/** Аккуратное округление для пересчитанных количеств. */
/** Кнопка сохранения: «Сохранить акт» или «⏳ Сохранить, выход позже», если выход пустой. */
function setSaveLabel(btn, outInput) {
  btn.textContent = outInput.value.trim() === '' ? '⏳ Сохранить, выход позже' : 'Сохранить акт';
}

function smartRound(v) {
  if (!isFinite(v)) return '';
  if (v >= 100) return Math.round(v);
  if (v >= 10) return Math.round(v * 10) / 10;
  if (v >= 1) return Math.round(v * 100) / 100;
  return Number(v.toPrecision(2));
}

// =====================================================================
//  ПАРЫ ПОЗИЦИЙ: мята — листья и ветки
//
//  Лист «Пары позиций» говорит только, какие две позиции образуют пару
//  (мята-листья ↔ мята-ветки). Долей и коэффициентов больше нет.
//
//  Общий вес — опора: поле «Было: мята, г» (в акте по рецепту — своё поле
//  у пары). Бармен вводит общий вес и любую одну часть, вторая часть
//  считается вычитанием: листья = общий − ветки, ветки = общий − листья.
//
//  Последнее, что ввели, — источник; правка пересчитанного поля делает
//  источником его. В акт уходит точное значение (не округлённое),
//  поэтому сумма частей всегда равна общему весу.
//
//  В расчёт выхода акта идёт только количество своей позиции: вторая
//  часть (ветки) — справочная, это отход, а не результат.
// =====================================================================

/** Активная пара, в которую входит позиция (или null). */
function pairFor(item) {
  const key = nameKey(item);
  if (!key) return null;
  const list = (config && config.pairs) || [];
  return list.find(p => nameKey(p.a) === key || nameKey(p.b) === key) || null;
}

/** «Мята (листья)» → «листья»; название без скобок возвращается как есть. */
function pairPart(name) {
  const m = /\(([^)]+)\)/.exec(String(name || ''));
  return (m ? m[1] : String(name || '')).trim().toLowerCase();
}

/** «Мята (листья)» → «Мята»; используется в итоговой строке акта. */
function pairBase(name) {
  return String(name || '').replace(/\s*\([^)]*\)\s*$/, '').trim();
}

/** Родительный падеж для итоговой строки; незнакомое слово оставляем как есть. */
const PAIR_GENITIVE = {
  'листья': 'листьев', 'листьев': 'листьев',
  'ветки': 'веток', 'веток': 'веток',
  'стебли': 'стеблей', 'стеблей': 'стеблей',
  'корни': 'корней', 'корней': 'корней',
  'цедра': 'цедры', 'сок': 'сока',
};
function pairGenitive(part) {
  return PAIR_GENITIVE[String(part || '').toLowerCase()] || part;
}

/**
 * Два поля для позиции-пары + общий вес. null — позиция не в паре.
 *
 * opts.totalInput — внешнее поле общего веса (например, «Было: мята»);
 * opts.total      — функция, возвращающая общий вес (например, из акта);
 * opts.showTotal  — рисовать ли строку «Общий вес из акта», если он
 *                   внешний (по умолчанию да; для поля «Было» — нет,
 *                   оно и так стоит выше);
 * opts.onChange   — вызывается после каждого пересчёта.
 *
 * @returns {?{el:HTMLElement, input:HTMLInputElement, otherInput:HTMLInputElement,
 *            inputs:HTMLInputElement[], value:Function, totalValue:Function,
 *            setOwn:Function, meta:Function, summary:Function, error:Function,
 *            syncTotal:Function, focus:Function}}
 */
function makePairBlock(itemName, opts = {}) {
  const pair = pairFor(itemName);
  if (!pair) return null;

  const isA = nameKey(pair.a) === nameKey(itemName);
  const otherName = isA ? pair.b : pair.a;
  const partA = pairPart(pair.a);
  const partB = pairPart(pair.b);
  const unit = opts.unit || 'г';
  const ownSide = isA ? 'a' : 'b';
  const otherOf = side => (side === 'a' ? 'b' : 'a');
  const ownPart = isA ? partA : partB;

  const externalInput = opts.totalInput || null;
  const fixedTotal = typeof opts.total === 'function' ? opts.total : null;
  const needTotalInput = !externalInput && !fixedTotal;

  const mkInput = () => h('input', {
    type: 'text', inputmode: 'decimal', placeholder: '0',
    class: 'qty' + (opts.big ? ' big' : ''),
  });
  const totalIn = needTotalInput ? mkInput() : null;
  const inputA = mkInput();
  const inputB = mkInput();
  const badgeA = h('span', { class: 'pair-badge hidden' }, 'взвешено');
  const badgeB = h('span', { class: 'pair-badge hidden' }, 'взвешено');
  const warn = h('p', { class: 'pair-warn hidden' });
  const note = h('p', { class: 'pair-note muted' });
  let rawA = null, rawB = null;
  let source = ''; // 'a' | 'b' — что ввели вручную последним
  let warnText = '';

  const totalNow = () => {
    if (externalInput) return parseQty(externalInput.value);
    if (fixedTotal) return Number(fixedTotal());
    return parseQty(totalIn.value);
  };
  const inputFor = side => (side === 'a' ? inputA : inputB);
  const rawFor = side => (side === 'a' ? rawA : rawB);
  const setRaw = (side, v) => { if (side === 'a') rawA = v; else rawB = v; };
  const partFor = side => (side === 'a' ? partA : partB);

  const totalRow = needTotalInput
    ? h('div', { class: 'pair-total-row' },
      h('span', { class: 'pair-cap' }, `Общий вес, ${unit}`), totalIn)
    : null;
  const totalLine = fixedTotal && opts.showTotal !== false
    ? h('p', { class: 'pair-total muted' }, `Общий вес из акта: ${displayGrams(totalNow())} ${unit}`)
    : null;

  const fld = (part, input, badge) => h('div', { class: 'pair-field' },
    h('span', { class: 'pair-cap' }, `${part}, ${unit}`),
    h('div', { class: 'pair-line' }, input, badge));

  const el = h('div', { class: 'pair-block' },
    totalRow || null,
    totalLine || null,
    h('div', { class: 'pair-grid' }, fld(partA, inputA, badgeA), fld(partB, inputB, badgeB)),
    warn,
    note);

  const showSource = () => {
    badgeA.classList.toggle('hidden', source !== 'a');
    badgeB.classList.toggle('hidden', source !== 'b');
  };

  const overText = side => {
    const g = pairGenitive(partFor(side));
    return (g.charAt(0).toUpperCase() + g.slice(1)) + ' больше, чем общий вес — проверьте';
  };

  const updateNote = () => {
    const t = totalNow();
    warn.classList.toggle('hidden', !warnText);
    warn.textContent = warnText;
    if (!(isFinite(t) && t > 0)) {
      note.textContent = 'Сначала укажите общий вес';
      return;
    }
    if (Number.isFinite(rawA) && Number.isFinite(rawB)) {
      note.textContent = `Общий вес ${displayGrams(t)} ${unit} · ` +
        `${partA} ${displayGrams(rawA)} + ${partB} ${displayGrams(rawB)}`;
    } else {
      note.textContent = `Общий вес ${displayGrams(t)} ${unit} · введите ${partA} или ${partB}`;
    }
  };

  const fire = () => { if (opts.onChange) opts.onChange(); };

  /**
   * Пересчитать вторую часть от source. Значения точные; в поле пишем
   * целые граммы. Если введённая часть больше общего веса — вторая 0
   * и заметное предупреждение, введённое значение не обрезаем.
   */
  const applyFrom = side => {
    const t = totalNow();
    const v = rawFor(side);
    if (!(isFinite(t) && t > 0) || !(Number.isFinite(v) && v >= 0)) return;
    const split = splitPair(t, v);
    if (!split.ok) return;
    const other = otherOf(side);
    setRaw(other, split.other);
    inputFor(other).value = displayGrams(split.other);
    warnText = split.warning === 'over' ? overText(side) : '';
    showSource();
    updateNote();
    fire();
  };

  /** Программный пересчёт после смены общего веса. */
  const syncTotal = () => {
    const t = totalNow();
    if (!(isFinite(t) && t > 0)) {
      const typed = externalInput
        ? externalInput.value.trim()
        : (totalIn ? totalIn.value.trim() : '');
      rawA = null; rawB = null;
      inputA.value = ''; inputB.value = '';
      source = '';
      warnText = typed && !isFinite(t) ? 'Общий вес — число без минуса и букв' : '';
      showSource();
      updateNote();
      fire();
      return;
    }
    if (source === '' || !(Number.isFinite(rawFor(source)) && rawFor(source) >= 0)) {
      updateNote();
      fire();
      return;
    }
    applyFrom(source);
  };

  const onPartInput = side => {
    const input = inputFor(side);
    const other = otherOf(side);
    const text = input.value.trim();
    if (text === '') {
      rawA = null; rawB = null;
      inputA.value = ''; inputB.value = '';
      source = ''; warnText = '';
      showSource();
      updateNote();
      fire();
      return;
    }
    const v = parseQty(text);
    if (!isFinite(v)) {
      // Мусор или минус: не пересчитываем, второе поле не подставляем.
      setRaw(side, null);
      setRaw(other, null);
      inputFor(other).value = '';
      source = side;
      warnText = 'Введите число без минуса и букв — пересчёт не делаем';
      showSource();
      updateNote();
      fire();
      return;
    }
    setRaw(side, v);
    source = side;
    const t = totalNow();
    if (!(isFinite(t) && t > 0)) {
      setRaw(other, null);
      inputFor(other).value = '';
      warnText = '';
      showSource();
      updateNote();
      fire();
      return;
    }
    applyFrom(side);
  };

  const normalize = side => {
    const v = rawFor(side);
    if (Number.isFinite(v) && inputFor(side).value.trim() !== '') inputFor(side).value = displayGrams(v);
  };

  inputA.addEventListener('input', () => onPartInput('a'));
  inputB.addEventListener('input', () => onPartInput('b'));
  inputA.addEventListener('blur', () => normalize('a'));
  inputB.addEventListener('blur', () => normalize('b'));
  if (totalIn) totalIn.addEventListener('input', syncTotal);

  /** Программная подстановка (рецепт, «постоянное»): второе поле считаем сами. */
  const setOwn = v => {
    const n = typeof v === 'number' ? v : parseQty(v);
    if (!(isFinite(n) && n >= 0)) {
      rawA = null; rawB = null;
      inputA.value = ''; inputB.value = '';
      source = ''; warnText = '';
      showSource();
      updateNote();
      fire();
      return;
    }
    setRaw(ownSide, n);
    inputFor(ownSide).value = displayGrams(n);
    source = ownSide;
    const t = totalNow();
    if (isFinite(t) && t > 0) {
      applyFrom(ownSide);
    } else {
      const other = otherOf(ownSide);
      setRaw(other, null);
      inputFor(other).value = '';
      warnText = '';
      showSource();
      updateNote();
      fire();
    }
  };

  const meta = () => {
    const t = totalNow();
    if (!(isFinite(t) && t > 0)) return null;
    if (!Number.isFinite(rawA) || !Number.isFinite(rawB)) return null;
    if (!pairSumOk(t, rawA, rawB)) return null;
    const side = source || ownSide;
    const ownRaw = rawFor(ownSide);
    const otherRaw = rawFor(otherOf(ownSide));
    if (!(ownRaw >= 0) || !(otherRaw >= 0)) return null;
    return {
      item: otherName,
      qty: otherRaw,
      total: t,
      own: ownRaw,
      source: side === ownSide ? 'own' : 'other',
      weighed: side === 'a' ? pair.a : pair.b,
    };
  };

  /** Итоговая строка для экрана «Акт сохранён»: «мята: 120 г листьев / 80 г веток …». */
  const summary = () => {
    const t = totalNow();
    if (!(isFinite(t) && t > 0) || !Number.isFinite(rawA) || !Number.isFinite(rawB)) return '';
    const weighed = source === 'a' ? partA : (source === 'b' ? partB : ownPart);
    const baseA = pairBase(pair.a), baseB = pairBase(pair.b);
    const title = nameKey(baseA) === nameKey(baseB) ? baseA.toLowerCase() : `${baseA} / ${baseB}`.toLowerCase();
    return `${title}: ${Math.round(rawA)} ${unit} ${pairGenitive(partA)} / ` +
      `${Math.round(rawB)} ${unit} ${pairGenitive(partB)} ` +
      `(общий вес ${Math.round(t)} ${unit}, взвешены ${weighed})`;
  };

  const error = () => {
    const t = totalNow();
    if (!(isFinite(t) && t > 0)) return 'Сначала укажите общий вес';
    if (warnText) return warnText;
    if (!Number.isFinite(rawA) || !Number.isFinite(rawB)) return `Введите ${partA} или ${partB}`;
    if (!pairSumOk(t, rawA, rawB)) return 'Сумма не сходится с общим весом — проверьте';
    return '';
  };

  showSource();
  updateNote();
  return {
    el,
    input: inputFor(ownSide),
    otherInput: inputFor(otherOf(ownSide)),
    inputs: [inputA, inputB],
    value: () => rawFor(ownSide),
    totalValue: totalNow,
    totalInput: totalIn || externalInput || null,
    setOwn, meta, summary, error, syncTotal,
    focus: () => inputFor(ownSide).focus(),
  };
}

function screenActs() {
  const root = h('main', { class: 'screen' }, header('Переработка'));
  const acts = config.acts || [];
  const search = h('input', { type: 'search', placeholder: 'Поиск: мята, фреш, кордиал…', class: 'search' });
  const list = h('div', {});
  function draw() {
    const q = search.value.trim().toLowerCase();
    const found = acts.filter(a => !q || a.name.toLowerCase().includes(q) ||
      a.inputs.some(i => i.item.toLowerCase().includes(q)));
    if (!found.length) { list.replaceChildren(h('p', { class: 'hint' }, acts.length ? 'Ничего не найдено' : 'Шаблонов пока нет')); return; }
    const groups = [['простой', 'Простые: было → стало'], ['по рецепту', 'По рецепту']];
    list.replaceChildren(...groups.map(([type, title]) => {
      const arr = found.filter(a => (a.type === 'по рецепту' ? 'по рецепту' : 'простой') === type);
      return arr.length ? h('div', {}, h('p', { class: 'group' }, title),
        ...arr.map(a => h('button', { class: 'row', onclick: () => go(screenAct, a) },
          h('span', {}, a.name), h('span', { class: 'muted' }, a.output.unit)))) : null;
    }));
  }
  search.addEventListener('input', draw);
  draw();
  // Сверху — акты «в работе»: их может закрыть любой бармен
  const openBox = h('div', {});
  const drawOpen = arr => openBox.replaceChildren(...(arr.length ? [
    h('p', { class: 'group' }, `⏳ В работе — впишите выход (${arr.length})`),
    ...arr.map(a => h('button', { class: 'row open-act' + (isLate(a) ? ' late' : ''), onclick: () => go(screenCloseAct, a) },
      h('span', {}, a.act), h('span', { class: 'muted' }, `${fmtDateTime(a.date)} · ${a.name}`))),
  ] : []));
  getOpenActs(false).then(drawOpen);
  getOpenActs(true).then(drawOpen);
  // Пустая заготовка: акта нет, но этикетку печатаем теми же кнопками
  const blank = h('button', { class: 'row', onclick: () => go(screenLabel) },
    h('span', {}, '🏷 Этикетка пустой заготовки'), h('span', { class: 'muted' }, 'название вручную'));
  root.append(openBox, blank, search, list);
  return root;
}

function screenAct(act) {
  const isRecipe = act.type === 'по рецепту';
  const root = h('main', { class: 'screen' }, header(act.name));
  const numInput = (big) => h('input', { type: 'text', inputmode: 'decimal', placeholder: '0', class: 'qty' + (big ? ' big' : '') });
  const info = h('p', { class: 'total' });
  const comment = h('textarea', { rows: '2', placeholder: 'Комментарий (необязательно)' });
  const saveBtn = h('button', { class: 'primary' }, 'Сохранить акт');
  // Общий вес для пары на выходе. В простом акте это поле «Было: мята»;
  // в акте по рецепту у пары будет своё поле общего веса.
  let outTotal = () => NaN;
  const outPair = makePairBlock(act.output.item, {
    big: true, unit: act.output.unit,
    ...(isRecipe ? {} : { total: () => outTotal(), showTotal: false }),
  });
  const outInput = outPair ? outPair.input : numInput(true);
  let expectedOut = null;

  // Этикетка появляется, как только вписан выход: акт готов.
  // Пока выхода нет — блока нет вообще (печатать нечего).
  const labelSlot = h('div', {});
  let labelBox = null;
  const outPositive = () => (outPair
    ? (Number.isFinite(outPair.value()) && outPair.value() > 0)
    : parseQty(outInput.value) > 0);
  const syncLabel = () => {
    if (!outPositive()) {
      if (labelBox) { labelSlot.replaceChildren(); labelBox = null; }
      return;
    }
    if (labelBox) return;
    const labelName = (act.output && act.output.item) || '';
    labelBox = createLabelBox({ name: labelName, madeAt: new Date(), nameEditable: !labelName });
    labelSlot.replaceChildren(labelBox.el);
  };
  const syncOut = () => { syncLabel(); setSaveLabel(saveBtn, outInput); };
  outInput.addEventListener('input', syncOut);
  if (outPair) outPair.otherInput.addEventListener('input', syncOut);
  if (outPair && outPair.totalInput) outPair.totalInput.addEventListener('input', syncOut);

  // ---------- Простой акт: было → стало ----------
  if (!isRecipe) {
    const key = act.inputs[0];
    const keyPair = makePairBlock(key.item, {
      big: true, unit: key.unit,
      onChange: () => {
        if (outPair) outPair.syncTotal();
        recalc();
        syncOut();
      },
    });
    const keyInput = keyPair ? keyPair.input : numInput(true);
    // Общий вес для выходной пары — поле «Было» (для пары на сырье — её общий вес).
    outTotal = keyPair
      ? () => (typeof keyPair.totalValue === 'function' ? keyPair.totalValue() : NaN)
      : () => parseQty(keyInput.value);

    const valueOf = (pair, input) => (pair ? pair.value() : parseQty(input.value));
    const num = v => (Number.isFinite(v) ? v : NaN);
    const recalc = () => {
      const k = num(valueOf(keyPair, keyInput));
      const o = num(valueOf(outPair, outInput));
      info.textContent = k > 0 && o >= 0 ? `Выход: ${fmtNum(o / k * 100)}%` : '';
    };
    // Сначала общий вес пересчитывает листья/ветки, потом выход и этикетку.
    keyInput.addEventListener('input', () => {
      if (outPair) outPair.syncTotal();
      recalc();
      syncOut();
    });
    outInput.addEventListener('input', recalc);
    if (keyPair) keyPair.otherInput.addEventListener('input', () => { recalc(); syncOut(); });
    if (outPair) outPair.otherInput.addEventListener('input', recalc);
    if (!outPair) outInput.placeholder = 'пусто = впишу позже';
    saveBtn.addEventListener('click', async () => {
      const k = valueOf(keyPair, keyInput);
      const later = outInput.value.trim() === '';
      const o = later ? 0 : valueOf(outPair, outInput);
      if (!(Number.isFinite(k) && k > 0)) return toast('Введите, сколько было', 'bad');
      if (!later && outPair && !outPair.meta()) {
        return toast(outPair.error() || 'Проверьте листья и ветки', 'bad');
      }
      if (!later && !(Number.isFinite(o) && o > 0)) return toast('Проверьте, сколько стало', 'bad');
      const keyMeta = keyPair ? keyPair.meta() : null;
      if (keyPair && !keyMeta) return toast(keyPair.error() || 'Проверьте общий вес', 'bad');
      const outMeta = outPair && !later ? outPair.meta() : null;
      saveBtn.disabled = true;
      const madeAt = labelBox ? labelBox.madeAt : new Date();
      const pairNotes = [keyPair && keyPair.summary(), outPair && outPair.summary()].filter(Boolean);
      await enqueue({ type: 'processing', name: session.name, pin: session.pin, act: act.name, comment: comment.value.trim(),
        pending: later,
        lines: [{ role: 'Сырьё', item: key.item, unit: key.unit, qty: Number.isFinite(k) ? k : 0, pair: keyMeta },
                { role: 'Результат', item: act.output.item, unit: act.output.unit, qty: later ? 0 : o, pair: outMeta }] });
      toast(later ? 'Сохранено. Выход впишете позже в «⏳ В работе»' : 'Акт сохранён');
      if (later) return back();
      // Акт готов — сразу этикетка, чтобы не искать её потом
      stack.pop();
      go(screenActDone, { name: act.output.item || '', madeAt, note: pairNotes.join(' · ') });
    });
    setSaveLabel(saveBtn, outInput);
    const outDef = outPair ? pairFor(act.output.item) : null;
    const outLabel = outDef
      ? `Стало: ${pairBase(act.output.item)} — ${pairPart(outDef.a)} и ${pairPart(outDef.b)}, ${act.output.unit}`
      : `Стало: ${act.output.item}, ${act.output.unit}`;
    root.append(
      h('p', { class: 'label' }, `Было: ${key.item}, ${key.unit}`), keyPair ? keyPair.el : keyInput,
      h('p', { class: 'label' }, outLabel), outPair ? outPair.el : outInput,
      h('p', { class: 'muted' }, 'Ещё не готово? Оставьте «стало» пустым — допишете потом.'),
      info, labelSlot, comment, saveBtn);
    setTimeout(() => (keyPair ? keyPair.focus() : keyInput.focus()), 50);
    return root;
  }

  // ---------- Акт по рецепту ----------
  // Для каждого сырья: поле «в дело» (amount) и, если его надо чистить, поле «до чистки» (raw).
  // Количество в рецепте — это вес «в дело» (для чистки — чистый вес).
  const key = act.inputs.find(i => i.key) || act.inputs[0];
  const rows = act.inputs.map(i => {
    const pair = makePairBlock(i.item, { unit: i.unit });
    const amount = pair ? pair.input : numInput(i === key);
    const raw = i.clean ? numInput(false) : null;
    amount.dataset.dirty = '';
    amount.addEventListener('input', () => { if (i !== key) amount.dataset.dirty = '1'; });
    if (pair) {
      pair.otherInput.addEventListener('input', () => { if (i !== key) amount.dataset.dirty = '1'; });
      // Отдельное поле общего веса у пары: правка — тоже ручной ввод.
      if (pair.totalInput) pair.totalInput.addEventListener('input', () => {
        if (i !== key) amount.dataset.dirty = '1';
        recalc();
      });
    }
    if (i.fixed && i.qty > 0) {
      if (pair) pair.setOwn(i.qty);
      else amount.value = String(i.qty).replace('.', ',');
    }
    return { i, amount, raw, pair };
  });
  const keyRow = rows.find(r => r.i === key);

  function recalc() {
    const k = keyRow.pair ? keyRow.pair.value() : parseQty(keyRow.amount.value);
    if (key.qty > 0 && k > 0) {
      const f = k / key.qty;
      rows.forEach(r => {
        if (r.i === key || r.i.fixed || r.amount.dataset.dirty || !(r.i.qty > 0)) return;
        const v = smartRound(r.i.qty * f);
        if (r.pair) r.pair.setOwn(v);
        else r.amount.value = String(v).replace('.', ',');
      });
      // Выход не подставляем — только подсказка: его вписывают, когда заготовка готова
      if (act.output.qty > 0) { expectedOut = smartRound(act.output.qty * f); outInput.placeholder = `≈ ${String(expectedOut).replace('.', ',')} по рецепту, или пусто — позже`; }
      info.textContent = `Замес: ×${fmtNum(k / key.qty)} от рецепта`;
    } else info.textContent = '';
    // процент чистки
    rows.forEach(r => {
      if (!r.raw) return;
      const a = r.pair ? r.pair.value() : parseQty(r.amount.value), w = parseQty(r.raw.value);
      r.pct.textContent = a > 0 && w > 0 ? `чистый вес: ${fmtNum(a / w * 100)}% от грязного` : '';
    });
  }
  rows.forEach(r => {
    r.amount.addEventListener('input', recalc);
    if (r.pair) r.pair.otherInput.addEventListener('input', recalc);
    if (r.raw) { r.raw.addEventListener('input', recalc); r.pct = h('p', { class: 'muted' }); }
  });
  if (outPair && outPair.totalInput) outPair.totalInput.addEventListener('input', recalc);

  saveBtn.addEventListener('click', async () => {
    const lines = [];
    for (const r of rows) {
      const text = r.amount.value.trim();
      const rawA = r.pair ? r.pair.value() : (text === '' ? 0 : parseQty(r.amount.value));
      if (r.pair && text !== '' && !Number.isFinite(rawA)) return toast(`Проверьте: ${r.i.item}`, 'bad');
      const a = Number.isFinite(rawA) ? rawA : 0;
      if (r.i === key && !(a > 0)) return toast(`Введите: ${r.i.item}`, 'bad');
      if (r.pair && text !== '' && !r.pair.meta()) return toast(r.pair.error() || `Проверьте: ${r.i.item}`, 'bad');
      const pair = r.pair ? r.pair.meta() : null;
      if (r.raw) {
        const w = parseQty(r.raw.value);
        if (a > 0 && !(w > 0)) return toast(`${r.i.item}: введите вес до чистки`, 'bad');
        if (a > w) return toast(`${r.i.item}: чистый вес больше, чем до чистки`, 'bad');
        lines.push({ role: 'Сырьё', item: r.i.item, unit: r.i.unit, qty: a > 0 ? w : 0, clean: a, pair });
      } else {
        lines.push({ role: 'Сырьё', item: r.i.item, unit: r.i.unit, qty: a, pair });
      }
    }
    const later = outInput.value.trim() === '';
    const o = later ? 0 : (outPair ? outPair.value() : parseQty(outInput.value));
    if (!later && outPair && !outPair.meta()) return toast(outPair.error() || 'Проверьте листья и ветки', 'bad');
    if (!later && !(Number.isFinite(o) && o > 0)) return toast('Проверьте, сколько получилось', 'bad');
    lines.push({ role: 'Результат', item: act.output.item, unit: act.output.unit, qty: later ? 0 : o,
      pair: outPair && !later ? outPair.meta() : null });
    saveBtn.disabled = true;
    const madeAt = labelBox ? labelBox.madeAt : new Date();
    const pairNotes = rows.map(r => r.pair && r.pair.summary()).filter(Boolean);
    if (outPair) pairNotes.push(outPair.summary());
    await enqueue({ type: 'processing', name: session.name, pin: session.pin, act: act.name, lines, comment: comment.value.trim(),
      pending: later, expected: later ? expectedOut : null });
    toast(later ? 'Сохранено. Выход впишете позже в «⏳ В работе»' : 'Акт сохранён');
    if (later) return back();
    stack.pop();
    go(screenActDone, { name: act.output.item || '', madeAt, note: pairNotes.filter(Boolean).join(' · ') });
  });
  setSaveLabel(saveBtn, outInput);

  const block = (r) => {
    const i = r.i;
    const tag = i === key ? ' — ключевое' : i.fixed ? ' — постоянно' : '';
    if (r.raw) {
      // Одна строка: грязный = чистый. Пропорция считается от чистого веса.
      r.raw.placeholder = 'грязный';
      r.amount.placeholder = 'чистый';
      return h('div', { class: 'clean-block' + (i === key ? ' key' : '') },
        h('p', { class: 'label' }, `${i.item}${tag}`),
        r.pair
          ? h('div', {}, h('p', { class: 'muted' }, 'Грязный вес (до чистки), ' + i.unit), r.raw)
          : h('div', { class: 'clean-line' }, r.raw, h('span', { class: 'arrow' }, '='), r.amount, h('span', { class: 'unit' }, i.unit)),
        r.pair ? h('p', { class: 'muted' }, 'Чистый вес — в паре:') : null,
        r.pair ? r.pair.el : null,
        r.pair ? null : h('div', { class: 'clean-caps' }, h('span', {}, 'грязный'), h('span', {}), h('span', {}, 'чистый (идёт в рецепт)'), h('span', {})),
        r.pct);
    }
    if (i === key) return h('div', {}, h('p', { class: 'label' }, `${i.item}, ${i.unit}${tag}`), r.pair ? r.pair.el : r.amount);
    if (r.pair) return h('div', { class: 'pair-row' }, h('p', { class: 'label' }, `${i.item}${tag}`), r.pair.el);
    return h('div', { class: 'act-line' }, h('span', {}, i.item + (i.fixed ? ' · пост.' : '')), r.amount, h('span', { class: 'unit' }, i.unit));
  };
  const keyFirst = [keyRow, ...rows.filter(r => r !== keyRow)];
  const restRows = keyFirst.slice(1);
  root.append(
    key.qty > 0 ? h('p', { class: 'muted' }, `Рецепт рассчитан на ${fmtNum(key.qty)} ${key.unit} «${key.item}»${key.clean ? ' (чистый вес)' : ''}`) : null,
    block(keyRow),
    restRows.length ? h('p', { class: 'label' }, 'Остальное сырьё (считается само, можно поправить)') : null,
    h('div', { class: 'lines' }, ...restRows.map(block)),
    h('p', { class: 'label' }, `Получилось: ${act.output.item}, ${act.output.unit}`), outPair ? outPair.el : outInput,
    h('p', { class: 'muted' }, 'Ещё варится? Оставьте пустым — выход впишете потом.'),
    info, labelSlot, comment, saveBtn);
  recalc();
  setTimeout(() => (keyRow.raw || keyRow.amount).focus(), 50);
  return root;
}

// =====================================================================
//  ВИКТОРИНА
//
//  Вопросы приходят с сервера (?action=questions) и ложатся в кэш на
//  телефоне (kv «quiz:questions» вместе с version): без сети играем из
//  кэша. Правильный ответ и пояснение уже есть в самом вопросе, поэтому
//  по ходу партии сеть не нужна.
//
//  «Обжаловать» → POST {action:'dispute'}: вопрос уходит в карантин,
//  жалоба — в лист «Обжалования». Без сети жалоба копится в
//  kv «quiz:disputes» и досылается при следующем запуске и появлении сети.
// =====================================================================
const QUIZ_SIZE = 10;      // вопросов в одной партии
const QUIZ_SECONDS = 30;   // секунд на один вопрос
const QUIZ_CACHE_KEY = 'quiz:questions';
const QUIZ_DISPUTES_KEY = 'quiz:disputes'; // очередь: и обжалования, и результаты
const QUIZ_STATS_KEY = 'quiz:stats';
const QUIZ_LETTERS = ['A', 'B', 'C', 'D'];

/** Короткий уникальный id попытки: он же защищает от двойной записи при обрыве сети. */
function newQuizAttemptId() {
  try {
    if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
  } catch (e) { /* старый браузер */ }
  return 'a-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
}

/** Перемешивание: каждую партию вопросы идут в новом порядке. */
function shuffled(arr) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/** «1 вопрос», «2 вопроса», «5 вопросов» — чтобы на экране не было «10 вопрос». */
function questionsWord(n) {
  const d = n % 10, dd = n % 100;
  if (d === 1 && dd !== 11) return 'вопрос';
  if (d >= 2 && d <= 4 && (dd < 12 || dd > 14)) return 'вопроса';
  return 'вопросов';
}

/**
 * Вопросы: сначала пробуем сервер, при отсутствии сети — кэш на телефоне.
 * Если сервер вернул новую version — обновляем кэш.
 */
async function loadQuizQuestions() {
  const cache = await db.get('kv', QUIZ_CACHE_KEY);
  try {
    const res = await apiGet({ action: 'questions' }, 20000);
    const fresh = Array.isArray(res.questions) ? res.questions : [];
    if (!cache || cache.version !== res.version) {
      await db.put('kv', { version: res.version, questions: fresh, savedAt: new Date().toISOString() }, QUIZ_CACHE_KEY);
    }
    return { questions: fresh, cached: false, version: res.version };
  } catch (e) {
    if (cache && Array.isArray(cache.questions) && cache.questions.length) {
      return { questions: cache.questions, cached: true, version: cache.version };
    }
    throw e;
  }
}

// ---------- Отправка и локальная очередь (обжалования + результаты) ----------

/** Отправить одну жалобу. queued:true — сеть недоступна, повторять позже. */
async function sendQuizDispute(rec) {
  try {
    await apiPost({ action: 'dispute', id: rec.id, employee: rec.employee, answer: rec.answer, comment: rec.comment }, 20000);
    return { ok: true };
  } catch (e) {
    if (e instanceof NetworkError) return { ok: false, queued: true, error: '' };
    // Сервер ответил и отказал (например, нет листов викторины) — повторять бессмысленно
    return { ok: false, queued: false, error: e.message || 'Сервер отклонил обжалование' };
  }
}

/** Отправить результат попытки. Повторный attemptId сервер не задваивает. */
async function sendQuizResult(rec) {
  try {
    const data = await apiPost({
      action: 'quizResult', attemptId: rec.attemptId, employee: rec.employee,
      correct: rec.correct, total: rec.total, seconds: rec.seconds,
      bankVersion: rec.bankVersion || '',
    }, 20000);
    return Object.assign({ ok: true }, data);
  } catch (e) {
    if (e instanceof NetworkError) return { ok: false, queued: true, error: '' };
    return { ok: false, queued: false, error: e.message || 'Сервер отклонил результат' };
  }
}

function sameQuizRecord(a, b) {
  if (a.kind === 'result' || b.kind === 'result') {
    return a.kind === 'result' && b.kind === 'result' && a.attemptId === b.attemptId;
  }
  return a.id === b.id && a.employee === b.employee;
}

async function queueQuizRecord(rec) {
  const list = (await db.get('kv', QUIZ_DISPUTES_KEY)) || [];
  if (list.some(x => sameQuizRecord(x, rec))) return;
  list.push(rec);
  await db.put('kv', list, QUIZ_DISPUTES_KEY);
}

async function removeQuizRecord(rec) {
  const list = (await db.get('kv', QUIZ_DISPUTES_KEY)) || [];
  const left = list.filter(x => !sameQuizRecord(x, rec));
  if (left.length) await db.put('kv', left, QUIZ_DISPUTES_KEY);
  else await db.del('kv', QUIZ_DISPUTES_KEY);
}

function quizStatsFromResponse(employee, res) {
  return {
    employee,
    attempts: Number(res.attempts) || 0,
    best: Number(res.best) || 0,
    bestCorrect: Number(res.bestCorrect) || 0,
    bestTotal: Number(res.bestTotal) || 0,
    average: Number(res.average) || 0,
    lastAt: res.lastAt || '',
  };
}

/** Локальная (оптимистичная) статистика, пока результат ждёт сети. */
function mergeLocalQuizStats(prev, rec) {
  const pct = rec.total > 0 ? rec.correct / rec.total * 100 : 0;
  const attempts = (prev ? prev.attempts : 0) + 1;
  const oldBest = prev ? Number(prev.best) || 0 : -1;
  const better = !prev || pct > oldBest || (pct === oldBest && rec.correct > (prev.bestCorrect || 0));
  return {
    employee: rec.employee,
    attempts,
    best: better ? pct : (prev.best || 0),
    bestCorrect: better ? rec.correct : (prev.bestCorrect || 0),
    bestTotal: better ? rec.total : (prev.bestTotal || 0),
    average: prev && prev.average
      ? Math.round(((prev.average * (attempts - 1)) + pct) / attempts * 10) / 10
      : Math.round(pct * 10) / 10,
    lastAt: new Date().toISOString(),
  };
}

function quizStatsLine(stats) {
  if (!stats || !(stats.attempts > 0)) return '';
  let best = '';
  if (stats.bestTotal) best = `${stats.bestCorrect} из ${stats.bestTotal}`;
  else if (stats.best) best = `${fmtNum(stats.best)}%`;
  return best
    ? `Лучший результат: ${best} · попыток: ${stats.attempts}`
    : `Попыток: ${stats.attempts}`;
}

/** Дослать отложенные жалобы и результаты. Вызывается при старте и появлении сети. */
async function flushQuizDisputes() {
  const list = (await db.get('kv', QUIZ_DISPUTES_KEY)) || [];
  if (!list.length) return;
  const left = [];
  let offline = false;
  for (const rec of list) {
    if (offline) { left.push(rec); continue; }
    const isResult = rec.kind === 'result';
    const res = isResult ? await sendQuizResult(rec) : await sendQuizDispute(rec);
    if (res.ok) {
      if (isResult && session && rec.employee === session.name) {
        await db.put('kv', quizStatsFromResponse(rec.employee, res), QUIZ_STATS_KEY);
      }
      continue;
    }
    if (res.queued) { offline = true; left.push(rec); }       // нет сети — оставляем до следующего раза
    else console.warn(isResult ? 'Результат викторины отклонён:' : 'Обжалование отклонено:', res.error);
  }
  if (left.length) await db.put('kv', left, QUIZ_DISPUTES_KEY);
  else await db.del('kv', QUIZ_DISPUTES_KEY);
}

/** Жалоба на вопрос: сразу на сервер, при отсутствии сети — в очередь на телефоне. */
async function submitQuizDispute(q, letter, comment) {
  const rec = {
    kind: 'dispute',
    id: q.id,
    employee: session ? session.name : '',
    answer: letter ? `${letter}. ${q[letter]}` : 'нет ответа (время вышло)',
    comment: comment || '',
    createdAt: new Date().toISOString(),
  };
  const res = await sendQuizDispute(rec);
  if (res.ok) return { ok: true, queued: false };
  if (res.queued) { await queueQuizRecord(rec); return { ok: true, queued: true }; }
  return res;
}

/**
 * Результат попытки: сначала кладём в IndexedDB (attemptId уже сохранён),
 * потом сразу пытаемся отправить. Нет сети — запись останется до следующего раза.
 */
async function submitQuizAttempt(game) {
  if (game.resultSubmitted) return null;
  game.resultSubmitted = true;
  if (!game.attemptId) game.attemptId = newQuizAttemptId();
  const rec = {
    kind: 'result',
    attemptId: game.attemptId,
    employee: session ? session.name : '',
    correct: game.score,
    total: game.list.length,
    seconds: game.seconds,
    bankVersion: game.bankVersion || '',
    createdAt: new Date().toISOString(),
  };
  if (!rec.employee || !(rec.total > 0)) return { ok: false, error: 'Некого сохранять' };

  await queueQuizRecord(rec);
  const res = await sendQuizResult(rec);
  if (res.ok) {
    await removeQuizRecord(rec);
    const stats = quizStatsFromResponse(rec.employee, res);
    await db.put('kv', stats, QUIZ_STATS_KEY);
    return { ok: true, queued: false, stats };
  }
  if (res.queued) {
    const cached = await db.get('kv', QUIZ_STATS_KEY);
    const prev = cached && cached.employee === rec.employee ? cached : null;
    const stats = mergeLocalQuizStats(prev, rec);
    await db.put('kv', stats, QUIZ_STATS_KEY);
    return { ok: true, queued: true, stats };
  }
  await removeQuizRecord(rec);
  return res;
}

// ---------- Экран 1: старт ----------

function screenQuizStart() {
  const root = h('main', { class: 'screen' }, header('Викторина'));
  const statsEl = h('p', { class: 'quiz-stats hidden' });
  const body = h('div', {}, h('p', { class: 'hint' }, 'Загрузка вопросов…'));
  root.append(statsEl, body);

  // Свой рекорд показываем сразу из кэша, не дожидаясь сети.
  db.get('kv', QUIZ_STATS_KEY).then(stats => {
    if (!stats || stats.employee !== session.name) return;
    const line = quizStatsLine(stats);
    if (!line) return;
    statsEl.textContent = line;
    statsEl.classList.remove('hidden');
  });

  function draw(state) {
    if (!state.questions.length) {
      body.replaceChildren(
        h('p', { class: 'hint' }, 'Вопросов пока нет.'),
        h('p', { class: 'hint left' }, 'Банк вопросов лежит на сервере, в листе «Вопросы». Если викторину только что включили, владельцу нужно один раз запустить setupQuiz() в редакторе Apps Script.'),
        h('button', { class: 'secondary', onclick: retry }, 'Обновить'),
      );
      return;
    }
    const n = Math.min(QUIZ_SIZE, state.questions.length);
    body.replaceChildren(
      h('p', { class: 'quiz-score' }, `${n} ${questionsWord(n)}`),
      h('p', { class: 'muted' }, `Короткая партия: ${QUIZ_SECONDS} секунд на вопрос, один ответ без возврата. После каждого ответа — пояснение и источник, в конце — разбор ошибок.`),
      state.cached ? h('p', { class: 'hint left' }, 'Нет сети — вопросы взяты из кэша на телефоне. Обжалования уйдут, когда появится связь.') : null,
      h('button', {
        class: 'primary',
        onclick: () => {
          const game = {
            list: shuffled(state.questions).slice(0, n), i: 0, score: 0, wrong: [], answered: false,
            startedAt: Date.now(), bankVersion: state.version || '',
            attemptId: '', resultSubmitted: false, seconds: null,
          };
          resetTo(screenQuizQuestion, game);
        },
      }, 'Начать'),
    );
  }

  function retry() {
    body.replaceChildren(h('p', { class: 'hint' }, 'Загрузка вопросов…'));
    loadQuizQuestions().then(draw).catch(showError);
  }

  function showError(e) {
    const oldServer = e instanceof ApiError && /Неизвестное действие/i.test(e.message);
    body.replaceChildren(
      h('p', { class: 'hint' }, oldServer ? 'Сервер пока не умеет отдавать вопросы.' : 'Не удалось загрузить вопросы.'),
      h('p', { class: 'hint left' }, oldServer
        ? 'Похоже, новая версия сервера ещё не развёрнута. Владельцу: выложить проект (clasp push) и обновить развёртывание, затем запустить setupQuiz().'
        : e.message || 'Нет сети, и кэша на телефоне тоже нет.'),
      h('button', { class: 'secondary', onclick: retry }, 'Повторить'),
    );
  }

  loadQuizQuestions().then(draw).catch(showError);
  flushQuizDisputes();
  return root;
}

// ---------- Экран 2: вопрос и таймер ----------

function screenQuizQuestion(game) {
  const root = h('main', { class: 'screen' });
  const q = game.list[game.i];
  const totalMs = QUIZ_SECONDS * 1000;
  let endsAt = Date.now() + totalMs;
  let tick = null;

  const stopTimer = () => { if (tick) { clearInterval(tick); tick = null; } };

  const timeLabel = h('span', { class: 'quiz-time' });
  const bar = h('div', { class: 'quiz-bar' });
  const head = h('div', { class: 'quiz-head' },
    h('span', {}, `Счёт: ${game.score}`),
    timeLabel,
    h('button', {
      class: 'link',
      onclick: () => { if (confirm('Выйти из викторины? Результат этой партии не сохранится.')) { stopTimer(); resetTo(screenHome); } },
    }, 'Выйти'));
  const body = h('div', {});
  root.append(header(`Вопрос ${game.i + 1} из ${game.list.length}`, { showBack: false }), head,
    h('div', { class: 'quiz-timer' }, bar), body);

  const answers = h('div', { class: 'quiz-answers' });
  const buttons = {};
  QUIZ_LETTERS.forEach(L => {
    const b = h('button', { class: 'answer' }, h('span', { class: 'letter' }, L), h('span', {}, q[L]));
    b.addEventListener('click', () => choose(L));
    buttons[L] = b;
    answers.append(b);
  });
  const verdictBox = h('div', {});
  body.append(h('p', { class: 'quiz-q' }, q['вопрос']), answers, verdictBox);

  function paintTimer() {
    const left = Math.max(0, endsAt - Date.now());
    timeLabel.textContent = `${Math.ceil(left / 1000)} с`;
    bar.style.width = `${(left / totalMs) * 100}%`;
    bar.classList.toggle('low', left <= 5000);
  }

  function choose(letter) {
    if (game.answered) return; // ответить дважды нельзя
    game.answered = true;
    stopTimer();
    const correct = q['правильный'];
    const isRight = letter === correct;
    QUIZ_LETTERS.forEach(L => {
      buttons[L].disabled = true;
      if (L === correct) buttons[L].classList.add('correct');
      else if (L === letter) buttons[L].classList.add('wrong');
    });
    if (isRight) game.score++;
    else game.wrong.push({ q, answer: letter });

    const verdict = letter === null ? '⏱ Время вышло' : (isRight ? '✅ Верно' : '❌ Неверно');
    verdictBox.replaceChildren(
      h('p', { class: 'quiz-verdict ' + (isRight ? 'ok' : 'bad') }, verdict),
      h('div', { class: 'quiz-explain' },
        letter !== null && !isRight
          ? h('p', {}, `Правильный ответ: ${correct}. ${q[correct]}`) : null,
        h('p', {}, q['пояснение']),
        h('p', { class: 'quiz-source' }, 'Источник: ' + q['источник'])),
      h('button', { class: 'primary', onclick: next },
        game.i + 1 < game.list.length ? 'Дальше' : 'Показать результат'),
    );
  }

  function next() {
    game.i++;
    game.answered = false;
    if (game.i >= game.list.length) return resetTo(screenQuizResult, game);
    render(); // тот же экран заново: новый вопрос, новый отсчёт
  }

  paintTimer();
  tick = setInterval(() => {
    if (!document.body.contains(root)) { stopTimer(); return; } // экран закрыли — таймер не нужен
    paintTimer();
    if (Date.now() >= endsAt) { stopTimer(); choose(null); }
  }, 100);

  return root;
}

// ---------- Экран 3: результат и обжалования ----------

function screenQuizResult(game) {
  const total = game.list.length;
  if (game.seconds === null || game.seconds === undefined) {
    game.seconds = Math.max(0, Math.min(3600, Math.round((Date.now() - (game.startedAt || Date.now())) / 1000)));
  }
  const root = h('main', { class: 'screen' }, header('Результат', { showBack: false }));
  const wrong = game.wrong;
  const statsBox = h('div', { class: 'quiz-personal hidden' });

  function paintQuizStats(stats, note) {
    const line = quizStatsLine(stats);
    if (!line) return;
    statsBox.replaceChildren(h('p', { class: 'quiz-personal-line' }, line));
    if (note) statsBox.append(h('p', { class: 'quiz-personal-note' }, note));
    statsBox.classList.remove('hidden');
  }

  root.append(
    h('p', { class: 'quiz-score' }, `Правильно ${game.score} из ${total}`),
    statsBox,
  );

  // Сохраняем попытку один раз на игру: attemptId переживает обрыв сети,
  // а сервер отбрасывает повтор с тем же id.
  (async () => {
    try {
      const cached = await db.get('kv', QUIZ_STATS_KEY);
      if (cached && session && cached.employee === session.name) paintQuizStats(cached, '');
      const res = await submitQuizAttempt(game);
      if (!res) return;
      if (res.ok) {
        paintQuizStats(res.stats, res.queued
          ? 'Результат сохранён на телефоне — уйдёт, когда появится сеть.'
          : 'Результат сохранён.');
      } else {
        statsBox.replaceChildren(h('p', { class: 'quiz-personal-note bad' },
          'Не удалось сохранить результат: ' + (res.error || 'ошибка')));
        statsBox.classList.remove('hidden');
      }
    } catch (e) {
      statsBox.replaceChildren(h('p', { class: 'quiz-personal-note bad' },
        'Не удалось сохранить результат: ' + (e.message || 'ошибка')));
      statsBox.classList.remove('hidden');
    }
  })();

  if (!wrong.length) {
    root.append(h('p', { class: 'hint' }, 'Ни одной ошибки — отличное знание меню и стандартов.'));
  } else {
    root.append(
      h('p', { class: 'label' }, `Ошибки: ${wrong.length}`),
      h('p', { class: 'muted' }, 'Считаете вопрос неверным или устаревшим — нажмите «Обжаловать». Вопрос уйдёт на проверку и больше не попадётся игрокам.'),
      h('div', {}, ...wrong.map(wrongCard)),
    );
  }

  root.append(h('button', { class: 'primary', onclick: () => resetTo(screenHome) }, 'На главную'));

  function wrongCard(w) {
    const q = w.q;
    const answerText = w.answer ? `${w.answer}. ${q[w.answer]}` : 'не ответил(а), время вышло';
    const calc = h('div', { class: 'quiz-dispute' });
    const sent = h('p', { class: 'quiz-sent hidden' }, 'Отправлено на проверку');
    const row = h('div', { class: 'quiz-dispute-row hidden' });
    const openBtn = h('button', {
      class: 'secondary',
      onclick: () => {
        openBtn.classList.add('hidden');
        const comment = h('input', { type: 'text', placeholder: 'Комментарий (необязательно)', maxlength: '500' });
        const sendBtn = h('button', { class: 'primary' }, 'Отправить');
        sendBtn.addEventListener('click', async () => {
          sendBtn.disabled = true;
          const res = await submitQuizDispute(q, w.answer, comment.value.trim());
          if (!res.ok) {
            sendBtn.disabled = false;
            return toast(res.error || 'Не удалось отправить обжалование', 'bad');
          }
          row.classList.add('hidden');
          sent.textContent = res.queued ? 'Отправлено на проверку. Уйдёт, когда появится сеть.' : 'Отправлено на проверку';
          sent.classList.remove('hidden');
        });
        comment.addEventListener('keydown', e => { if (e.key === 'Enter') sendBtn.click(); });
        row.replaceChildren(comment, sendBtn);
        row.classList.remove('hidden');
        setTimeout(() => comment.focus(), 50);
      },
    }, 'Обжаловать');

    calc.append(
      h('p', { class: 'quiz-source' }, `Ваш ответ: ${answerText} · Правильный: ${q['правильный']}`),
      h('p', { class: 'quiz-source' }, 'Источник: ' + q['источник']),
      openBtn, row, sent,
    );
    return h('div', { class: 'quiz-wrong' },
      h('p', { class: 'quiz-wrong-q' }, q['вопрос']),
      h('p', { class: 'muted' }, q['пояснение']),
      calc);
  }

  return root;
}


// =====================================================================
//  ДУЭЛЬ
//
//  Два сотрудника, комната по коду. Живого соединения нет: пока открыт
//  экран боя, приложение опрашивает ?action=duelState раз в 3 секунды.
//  Всё, что влияет на исход (время ответа, порядок, урон, HP, Elo),
//  считает сервер. Правильный ответ приходит только после закрытия раунда.
//
//  Таймеры и опрос регистрируются в screenCleanups: render() останавливает
//  их при любом переходе, поэтому утечек нет.
// =====================================================================
const DUEL_POLL_MS = 3000;
const DUEL_POLL_OFFLINE_MS = 5000;
const DUEL_ROUND_MS = 30000;
const DUEL_HP = 10;
const DUEL_LETTERS = ['A', 'B', 'C', 'D'];
const DUEL_ACTIVE_KEY = 'duelActive';

let pendingDuelCode = '';

function duelCodeFromUrl() {
  try {
    const code = (new URL(location.href).searchParams.get('duel') || '').trim().toUpperCase();
    return /^[A-Z0-9]{4,10}$/.test(code) ? code : '';
  } catch (e) {
    return '';
  }
}

/** Ссылка на дуэль: ?duel=КОД — её можно отправить сопернику. */
function duelLink(code) {
  const u = new URL(location.href);
  u.search = '?duel=' + encodeURIComponent(code);
  u.hash = '';
  return u.toString();
}

function duelErrorText(e) {
  if (e instanceof NetworkError) return 'Для дуэли нужен интернет — проверьте связь';
  return e && e.message ? e.message : 'Не удалось связаться с сервером';
}

async function saveDuelActive(duelId, code, role) {
  await db.put('kv', { duelId, code, role, savedAt: new Date().toISOString() }, DUEL_ACTIVE_KEY);
}
async function clearDuelActive() {
  await db.del('kv', DUEL_ACTIVE_KEY);
}

async function copyToClipboard(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch (e) {
    // Старые браузеры: копируем через скрытое поле
    try {
      const ta = h('textarea', { class: 'hidden' });
      ta.value = text;
      document.body.append(ta);
      ta.select();
      const ok = document.execCommand('copy');
      ta.remove();
      return ok;
    } catch (e2) {
      return false;
    }
  }
}

/**
 * Опрос состояния. Возвращает { pollNow, stop }.
 * Нет сети — не чаще раза в 5 секунд; появилась сеть — сразу.
 */
function startDuelPoll(duelId, onState, onError) {
  let stopped = false, busy = false, again = false, timer = null;

  const schedule = (ms) => {
    if (stopped) return;
    clearTimeout(timer);
    timer = setTimeout(run, ms);
  };

  async function run() {
    if (stopped) return;
    if (busy) { again = true; return; }
    busy = true;
    try {
      const st = await apiGet({ action: 'duelState', duelId, employee: session.name }, 15000);
      busy = false;
      if (stopped) return;
      onState(st);
      schedule(DUEL_POLL_MS);
    } catch (e) {
      busy = false;
      if (stopped) return;
      onError(e);
      schedule(e instanceof NetworkError ? DUEL_POLL_OFFLINE_MS : DUEL_POLL_MS);
    } finally {
      if (again && !stopped) { again = false; schedule(0); }
    }
  }

  const onOnline = () => { if (!stopped) { if (busy) again = true; else schedule(0); } };
  window.addEventListener('online', onOnline);
  run();

  return {
    pollNow: () => { if (!stopped) { if (busy) again = true; else schedule(0); } },
    stop: () => { stopped = true; clearTimeout(timer); window.removeEventListener('online', onOnline); },
  };
}

/** Плитка «Дуэль»: если матч уже идёт — сразу возвращаемся в него. */
async function openDuel() {
  if (!sectionOn('duel')) return toast('Раздел временно недоступен', 'bad');
  const saved = await db.get('kv', DUEL_ACTIVE_KEY);
  if (saved && saved.duelId) {
    try {
      const st = await apiGet({ action: 'duelState', duelId: saved.duelId, employee: session.name }, 15000);
      if (st.status === 'playing') return go(screenDuelBattle, { duelId: st.duelId, initialState: st });
      if (st.status === 'waiting') return go(screenDuelWait, { duelId: st.duelId, code: st.code, now: st.now, expiresAt: st.deadline });
      if (st.status === 'finished') return go(screenDuelResult, { duelId: st.duelId, initialState: st });
    } catch (e) {
      if (e instanceof ApiError) await clearDuelActive();
      else return toast(duelErrorText(e), 'bad');
    }
  }
  go(screenDuelStart);
}

/** Восстановление после закрытия приложения: матч живёт на сервере. */
let duelRestoring = false;
async function restoreDuelIfAny() {
  if (duelRestoring || !session) return;
  const saved = await db.get('kv', DUEL_ACTIVE_KEY);
  if (!saved || !saved.duelId) return;
  duelRestoring = true;
  try {
    const st = await apiGet({ action: 'duelState', duelId: saved.duelId, employee: session.name }, 15000);
    if (st.status === 'playing') go(screenDuelBattle, { duelId: st.duelId, initialState: st });
    else if (st.status === 'waiting') go(screenDuelWait, { duelId: st.duelId, code: st.code, now: st.now, expiresAt: st.deadline });
    else if (st.status === 'finished') go(screenDuelResult, { duelId: st.duelId, initialState: st });
  } catch (e) {
    if (e instanceof ApiError) await clearDuelActive();
  } finally {
    duelRestoring = false;
  }
}

/** Deep-link ?duel=КОД или возврат в незакрытый матч. */
async function handleDuelEntry() {
  if (!session) return;
  if (pendingDuelCode) {
    const code = pendingDuelCode;
    pendingDuelCode = '';
    // Справочник мог лежать в кэше: перед входом по ссылке берём свежие флаги.
    await loadConfig();
    if (!sectionOn('duel')) { toast('Раздел временно недоступен', 'bad'); return; }
    return joinDuelByCode(code);
  }
  // Дуэль выключена: незакрытый матч не восстанавливаем и не мешаем работать.
  if (!sectionOn('duel')) return;
  return restoreDuelIfAny();
}

async function joinDuelByCode(code) {
  try {
    const res = await apiPost({ action: 'duelJoin', employee: session.name, code }, 20000);
    await saveDuelActive(res.duelId, res.code, res.role);
    if (res.status === 'playing') return go(screenDuelBattle, { duelId: res.duelId });
    if (res.status === 'finished') return go(screenDuelResult, { duelId: res.duelId });
    return go(screenDuelWait, { duelId: res.duelId, code: res.code, now: res.now, expiresAt: res.now + 2 * 60 * 1000 });
  } catch (e) {
    toast(duelErrorText(e), 'bad');
    go(screenDuelStart, { code });
  }
}

async function loadDuelRatingCard(box) {
  try {
    const r = await apiGet({ action: 'duelRating', employee: session.name }, 15000);
    box.replaceChildren(
      h('div', { class: 'duel-rating-line' },
        h('span', { class: 'duel-rating-num' }, String(r.rating)),
        h('span', { class: 'duel-rating-label' }, 'рейтинг')),
      h('p', { class: 'muted' }, r.matches
        ? `${r.matches} ${r.matches === 1 ? 'матч' : (r.matches < 5 ? 'матча' : 'матчей')} · место ${r.place} из ${r.players}`
        : 'Матчей ещё нет — стартовый рейтинг 1000'),
    );
  } catch (e) {
    box.replaceChildren(h('p', { class: 'muted' }, e instanceof NetworkError
      ? 'Рейтинг: нет связи'
      : 'Рейтинг пока недоступен'));
  }
}

// ---------- Экран 1: создание и вход по коду ----------

function screenDuelStart(prefill = {}) {
  const root = h('main', { class: 'screen' }, header('Дуэль'));
  const ratingBox = h('div', { class: 'duel-rating-card' }, h('p', { class: 'muted' }, 'Рейтинг загружается…'));
  const codeInput = h('input', {
    type: 'text', class: 'duel-code-input', maxlength: '10', placeholder: 'КОД',
    autocomplete: 'off', autocapitalize: 'characters', spellcheck: 'false',
    value: prefill.code || '',
  });
  codeInput.addEventListener('input', () => {
    codeInput.value = codeInput.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 10);
  });
  const createBtn = h('button', { class: 'primary' }, 'Создать дуэль');
  const joinBtn = h('button', { class: 'secondary' }, 'Присоединиться');

  createBtn.addEventListener('click', async () => {
    if (createBtn.disabled) return;
    createBtn.disabled = true;
    try {
      const res = await apiPost({ action: 'duelCreate', employee: session.name }, 20000);
      await saveDuelActive(res.duelId, res.code, res.role);
      go(screenDuelWait, { duelId: res.duelId, code: res.code, now: res.now, expiresAt: res.expiresAt });
    } catch (e) {
      createBtn.disabled = false;
      toast(duelErrorText(e), 'bad');
    }
  });

  joinBtn.addEventListener('click', async () => {
    const code = codeInput.value.trim().toUpperCase();
    if (!code) { codeInput.focus(); return toast('Введите код комнаты', 'bad'); }
    if (joinBtn.disabled) return;
    joinBtn.disabled = true;
    try {
      const res = await apiPost({ action: 'duelJoin', employee: session.name, code }, 20000);
      await saveDuelActive(res.duelId, res.code, res.role);
      if (res.status === 'playing') go(screenDuelBattle, { duelId: res.duelId });
      else if (res.status === 'finished') go(screenDuelResult, { duelId: res.duelId });
      else go(screenDuelWait, { duelId: res.duelId, code: res.code, now: res.now, expiresAt: res.now + 2 * 60 * 1000 });
    } catch (e) {
      joinBtn.disabled = false;
      toast(duelErrorText(e), 'bad');
    }
  });

  root.append(
    h('p', { class: 'hint left' }, 'Дуэль двух сотрудников: по 10 HP, 30 секунд на вопрос, правильный ответ отнимает 1 HP. Второй успел ответить правильно за 7 секунд — блок. Матч до 0 HP или 15 раундов. Нужен интернет.'),
    ratingBox,
    createBtn,
    h('p', { class: 'label' }, 'Присоединиться по коду'),
    codeInput,
    joinBtn,
    h('p', { class: 'muted' }, 'Код действует 2 минуты после создания. Ссылку с кодом можно отправить сопернику.'),
  );
  loadDuelRatingCard(ratingBox);
  return root;
}

// ---------- Экран 2: ожидание соперника ----------

function screenDuelWait({ duelId, code, now, expiresAt }) {
  const root = h('main', { class: 'screen' }, header('Ожидание соперника'));
  let offset = (now || Date.now()) - Date.now();
  let deadline = expiresAt || (Date.now() + 2 * 60 * 1000);

  const codeEl = h('p', { class: 'duel-big-code' }, code);
  const timerEl = h('p', { class: 'duel-wait-timer' }, '2:00');
  const bar = h('div', { class: 'duel-timer-bar' });
  const linkHint = h('p', { class: 'muted duel-link-text' }, duelLink(code));
  const copyBtn = h('button', { class: 'primary' }, 'Скопировать ссылку');
  const cancelBtn = h('button', { class: 'danger' }, 'Отменить');
  const netEl = h('p', { class: 'duel-net hidden' });

  copyBtn.addEventListener('click', async () => {
    const ok = await copyToClipboard(duelLink(code));
    toast(ok ? 'Ссылка скопирована' : 'Не удалось скопировать — отправьте код вручную', ok ? 'ok' : 'bad');
  });

  cancelBtn.addEventListener('click', async () => {
    if (cancelBtn.disabled) return;
    cancelBtn.disabled = true;
    try {
      await apiGet({ action: 'duelCancel', duelId, employee: session.name }, 15000);
      await clearDuelActive();
      toast('Ожидание отменено');
      resetTo(screenHome);
    } catch (e) {
      cancelBtn.disabled = false;
      toast(duelErrorText(e), 'bad');
    }
  });

  let expiredShown = false;
  const tick = setInterval(() => {
    const left = Math.max(0, deadline - (Date.now() + offset));
    const m = Math.floor(left / 60000), s = Math.floor((left % 60000) / 1000);
    timerEl.textContent = `${m}:${String(s).padStart(2, '0')}`;
    bar.style.width = `${Math.min(100, (left / (2 * 60 * 1000)) * 100)}%`;
    bar.classList.toggle('low', left <= 15000);
    if (left <= 0 && !expiredShown) {
      expiredShown = true;
      timerEl.textContent = '0:00';
      netEl.textContent = 'Время ожидания истекло. Создайте новую комнату.';
      netEl.classList.remove('hidden');
    }
  }, 250);
  registerCleanup(() => clearInterval(tick));

  let poll = null;
  poll = startDuelPoll(duelId, (st) => {
    netEl.classList.add('hidden');
    offset = st.now - Date.now();
    deadline = st.deadline || deadline;
    if (st.status === 'playing') {
      if (poll) poll.stop();
      saveDuelActive(duelId, code, 1);
      go(screenDuelBattle, { duelId });
    } else if (st.status === 'finished') {
      if (poll) poll.stop();
      go(screenDuelResult, { duelId });
    }
  }, (e) => {
    if (e instanceof ApiError) {
      if (e.code === 'expired' || e.code === 'notfound' || e.code === 'auth') {
        clearDuelActive();
        if (poll) poll.stop();
      }
      netEl.textContent = e.message;
      netEl.classList.remove('hidden');
    } else {
      netEl.textContent = 'Нет связи — ждём сервер…';
      netEl.classList.remove('hidden');
    }
  });
  registerCleanup(() => { if (poll) poll.stop(); });

  root.append(
    h('p', { class: 'label' }, 'Код комнаты'),
    codeEl,
    linkHint,
    copyBtn,
    h('p', { class: 'label' }, 'Соперник подключится'),
    timerEl,
    h('div', { class: 'duel-timer' }, bar),
    h('p', { class: 'muted' }, 'Пока ждём — отправьте сопернику код или ссылку. Через 2 минуты комната закроется.'),
    netEl,
    cancelBtn,
  );
  return root;
}

// ---------- Экран 3: бой ----------

function duelRoundVerdict(lr) {
  if (!lr) return { text: 'Раунд закрыт', cls: '' };
  if (lr.blocked) return { text: '🛡 Блок — урона нет', cls: 'ok' };
  if (lr.damage === 'me') return { text: 'Урон вам: −1 HP', cls: 'bad' };
  if (lr.damage === 'opponent') return { text: 'Вы нанесли урон: −1 HP сопернику', cls: 'ok' };
  if (lr.timeout) return { text: '⏱ Никто не ответил — урона нет', cls: '' };
  return { text: 'Урона нет', cls: '' };
}

function screenDuelBattle({ duelId, initialState }) {
  // Кнопка «Назад» остаётся: матч живёт на сервере, вернуться можно с главной.
  const root = h('main', { class: 'screen duel-screen' }, header('Дуэль'));

  const oppName = h('div', { class: 'duel-name' });
  const oppMeta = h('div', { class: 'duel-meta' });
  const oppHpText = h('span', { class: 'duel-hp-text' });
  const oppBar = h('div', { class: 'duel-hp-bar' });
  const myName = h('div', { class: 'duel-name' });
  const myMeta = h('div', { class: 'duel-meta' });
  const myHpText = h('span', { class: 'duel-hp-text' });
  const myBar = h('div', { class: 'duel-hp-bar' });
  const roundLabel = h('span', { class: 'duel-round-label' }, 'Раунд');
  const timeLabel = h('span', { class: 'duel-time' }, '—');
  const timerBar = h('div', { class: 'duel-timer-bar' });
  const oppStatus = h('div', { class: 'duel-opp-status' });
  const questionEl = h('div', { class: 'duel-question' });
  const answersEl = h('div', { class: 'duel-answers' });
  const resultEl = h('div', { class: 'duel-round-result hidden' });
  const netEl = h('p', { class: 'duel-net hidden' });

  const buttons = {};
  DUEL_LETTERS.forEach(L => {
    const text = h('span', { class: 'duel-answer-text' });
    const b = h('button', { class: 'answer' }, h('span', { class: 'letter' }, L), text);
    b.addEventListener('click', () => sendAnswer(L));
    buttons[L] = b;
    answersEl.append(b);
  });

  let state = initialState && initialState.status === 'playing' ? initialState : null;
  let offset = state ? state.now - Date.now() : 0;
  let deadline = state && state.question ? state.deadline : 0;
  let shownRound = 0;
  let sending = false;
  let navigating = false;
  let poll = null;

  function setButtonsDisabled(disabled) {
    DUEL_LETTERS.forEach(L => { buttons[L].disabled = disabled; });
  }

  function paintTimer() {
    if (!state) return;
    if (!state.question) {
      timeLabel.textContent = 'Разбор';
      timerBar.style.width = '100%';
      timerBar.classList.remove('low');
      return;
    }
    const left = Math.max(0, deadline - (Date.now() + offset));
    timeLabel.textContent = `${Math.ceil(left / 1000)} с`;
    timerBar.style.width = `${Math.max(0, Math.min(100, (left / DUEL_ROUND_MS) * 100))}%`;
    timerBar.classList.toggle('low', left <= 5000);
  }
  const timer = setInterval(paintTimer, 200);
  registerCleanup(() => clearInterval(timer));

  function setHp(bar, text, hp) {
    const v = Math.max(0, Number(hp) || 0);
    bar.style.width = `${(v / DUEL_HP) * 100}%`;
    bar.classList.toggle('low', v <= 3);
    text.textContent = `${v} / ${DUEL_HP}`;
  }

  function paintQuestion(st) {
    const q = st.question;
    questionEl.replaceChildren(
      h('p', { class: 'duel-cat' }, q['категория'] || ''),
      h('p', { class: 'quiz-q duel-q' }, q['вопрос']),
    );
    DUEL_LETTERS.forEach(L => {
      buttons[L].querySelector('.duel-answer-text').textContent = q[L] || '';
      buttons[L].classList.remove('correct', 'wrong', 'picked');
      buttons[L].disabled = false;
    });
    if (st.myAnswer) {
      buttons[st.myAnswer].classList.add('picked');
      setButtonsDisabled(true);
    }
  }

  function paintResult(lr) {
    if (!lr) {
      resultEl.replaceChildren(h('p', { class: 'muted' }, 'Раунд закрыт'));
      return;
    }
    const v = duelRoundVerdict(lr);
    const mine = lr.myChoice ? `${lr.myChoice}` : '—';
    const theirs = lr.oppChoice ? `${lr.oppChoice}` : (lr.oppAnswered ? '—' : 'не ответил');
    resultEl.replaceChildren(
      h('p', { class: 'duel-verdict ' + v.cls }, v.text),
      h('p', { class: 'duel-correct' }, `Правильный ответ: ${lr.correct}. ${lr.correctText}`),
      h('p', { class: 'muted' }, `Вы: ${mine} · Соперник: ${theirs}`),
      lr.explanation ? h('p', { class: 'duel-explain' }, lr.explanation) : null,
    );
  }

  function applyState(st) {
    if (navigating) return;
    netEl.classList.add('hidden');
    offset = st.now - Date.now();

    if (st.status === 'finished') {
      navigating = true;
      clearDuelActive();
      if (poll) poll.stop();
      return go(screenDuelResult, { duelId: st.duelId, initialState: st });
    }
    if (st.status === 'waiting') {
      navigating = true;
      if (poll) poll.stop();
      return go(screenDuelWait, { duelId: st.duelId, code: st.code, now: st.now, expiresAt: st.deadline });
    }

    state = st;

    oppName.textContent = st.opponent || 'Соперник';
    oppMeta.textContent = st.oppRating ? `рейтинг ${st.oppRating}` : '';
    myName.textContent = st.myName;
    myMeta.textContent = st.myRating ? `рейтинг ${st.myRating}` : '';
    setHp(oppBar, oppHpText, st.oppHp);
    setHp(myBar, myHpText, st.myHp);
    roundLabel.textContent = `Раунд ${st.round} из ${st.maxRounds}`;

    if (st.question) {
      deadline = st.deadline;
      questionEl.classList.remove('hidden');
      answersEl.classList.remove('hidden');
      resultEl.classList.add('hidden');
      if (shownRound !== st.round) { shownRound = st.round; paintQuestion(st); }
      if (st.myAnswer) {
        buttons[st.myAnswer].classList.add('picked');
        setButtonsDisabled(true);
      } else if (!sending) {
        setButtonsDisabled(false);
      }
      oppStatus.textContent = st.oppAnswered ? 'Соперник ответил' : 'Соперник думает…';
      oppStatus.classList.toggle('done', !!st.oppAnswered);
    } else {
      questionEl.classList.add('hidden');
      answersEl.classList.add('hidden');
      resultEl.classList.remove('hidden');
      oppStatus.textContent = '';
      oppStatus.classList.remove('done');
      paintResult(st.lastRound);
    }
    paintTimer();
  }

  async function sendAnswer(choice) {
    if (sending || navigating || !state || !state.question || state.myAnswer) return;
    const round = state.round;
    sending = true;
    setButtonsDisabled(true);
    buttons[choice].classList.add('picked');
    netEl.textContent = 'Ответ отправлен…';
    netEl.classList.remove('hidden');
    try {
      await apiPost({ action: 'duelAnswer', duelId, employee: session.name, round, choice }, 15000);
      netEl.textContent = 'Ответ принят — ждём соперника';
    } catch (e) {
      if (e instanceof ApiError) {
        netEl.textContent = e.message;
        toast(e.message, 'bad');
      } else {
        netEl.textContent = 'Нет связи — проверяем, дошёл ли ответ…';
        toast('Нет связи — проверяем ответ', 'bad');
      }
    } finally {
      sending = false;
      if (poll) poll.pollNow();
    }
  }

  const oppSide = h('div', { class: 'duel-side opp' },
    h('div', { class: 'duel-side-head' }, h('div', {}, oppName, oppMeta), oppHpText),
    h('div', { class: 'duel-hp' }, oppBar));
  const mySide = h('div', { class: 'duel-side me' },
    h('div', { class: 'duel-side-head' }, h('div', {}, myName, myMeta), myHpText),
    h('div', { class: 'duel-hp' }, myBar));

  root.append(
    oppSide,
    h('div', { class: 'duel-roundline' }, roundLabel, timeLabel),
    h('div', { class: 'duel-timer' }, timerBar),
    oppStatus,
    questionEl,
    answersEl,
    resultEl,
    netEl,
    mySide,
  );

  const stop = startDuelPoll(duelId, applyState, (e) => {
    if (e instanceof ApiError) {
      if (e.code === 'notfound' || e.code === 'expired' || e.code === 'auth') {
        navigating = true;
        clearDuelActive();
        toast(e.message, 'bad');
        resetTo(screenHome);
        return;
      }
      netEl.textContent = e.message;
    } else {
      netEl.textContent = 'Нет связи — ждём сервер…';
    }
    netEl.classList.remove('hidden');
  });
  poll = stop;
  registerCleanup(() => stop.stop());

  if (state) applyState(state);
  else {
    questionEl.replaceChildren(h('p', { class: 'hint' }, 'Загрузка матча…'));
    netEl.textContent = 'Соединяемся с сервером…';
    netEl.classList.remove('hidden');
  }
  return root;
}

// ---------- Экран 4: результат ----------

function screenDuelResult({ duelId, initialState }) {
  const root = h('main', { class: 'screen' }, header('Результат', { showBack: false }));
  const body = h('div', { class: 'duel-result' }, h('p', { class: 'hint' }, 'Загрузка результата…'));
  root.append(body);

  function draw(st) {
    clearDuelActive();
    const r = st.result || { winner: 'draw', myHp: st.myHp, oppHp: st.oppHp, rounds: st.round };
    const title = r.winner === 'me' ? 'Победа' : r.winner === 'opponent' ? 'Поражение' : 'Ничья';
    const cls = r.winner === 'me' ? 'ok' : r.winner === 'opponent' ? 'bad' : '';
    const rating = st.rating;
    const delta = rating ? rating.delta : null;
    const ratingLine = rating
      ? h('p', { class: 'duel-rating-change ' + (delta > 0 ? 'ok' : delta < 0 ? 'bad' : '') },
        `Рейтинг: ${rating.before} → ${rating.after}`,
        h('span', { class: 'duel-delta' }, `${delta >= 0 ? '+' : ''}${delta}`))
      : h('p', { class: 'muted' }, 'Рейтинг не изменился');

    body.replaceChildren(
      h('p', { class: 'duel-result-title ' + cls }, title),
      h('p', { class: 'duel-score-big' }, `${r.myHp} : ${r.oppHp}`),
      h('p', { class: 'muted' }, `${st.myName} · ${st.opponent}`),
      h('p', { class: 'muted' }, `Раундов: ${r.rounds}`),
      h('div', { class: 'duel-rating-card' },
        h('p', { class: 'label' }, 'Ваш рейтинг'), ratingLine,
        st.oppRatingChange !== null && st.oppRatingChange !== undefined
          ? h('p', { class: 'muted' }, `Соперник: ${st.oppRatingChange >= 0 ? '+' : ''}${st.oppRatingChange}`) : null),
      h('button', { class: 'primary', onclick: () => go(screenDuelStart) }, 'Ещё раз'),
      h('button', { class: 'secondary', onclick: () => resetTo(screenHome) }, 'На главную'),
    );
  }

  if (initialState && initialState.status === 'finished') {
    draw(initialState);
  } else {
    apiGet({ action: 'duelState', duelId, employee: session.name }, 15000)
      .then(st => {
        if (st.status !== 'finished') {
          body.replaceChildren(
            h('p', { class: 'hint' }, 'Матч ещё не закончен.'),
            h('button', { class: 'primary', onclick: () => go(screenDuelBattle, { duelId }) }, 'Вернуться в бой'),
            h('button', { class: 'secondary', onclick: () => resetTo(screenHome) }, 'На главную'),
          );
          return;
        }
        draw(st);
      })
      .catch(e => {
        body.replaceChildren(
          h('p', { class: 'hint' }, e instanceof NetworkError
            ? 'Нет связи — результат подтянется, когда появится интернет.'
            : 'Не удалось загрузить результат: ' + e.message),
          h('button', { class: 'secondary', onclick: () => render() }, 'Повторить'),
          h('button', { class: 'secondary', onclick: () => resetTo(screenHome) }, 'На главную'),
        );
      });
  }
  return root;
}


// =====================================================================
//  ЭКРАН: ОЧЕРЕДЬ И ИСТОРИЯ
// =====================================================================
function describe(r) {
  if (r.type === 'transfer') return `Перенос · ${r.direction} · ${r.item} ${r.qty} ${r.unit}`;
  if (r.type === 'writeoff') return `Списание · ${r.item} ${r.qty} ${r.unit} · ${r.reason}`;
  if (r.type === 'photo') return r.stopList
    ? `Фото стоп-листа · ${stopFloorText(r.floor || '1')}`
    : `Фото уборки · ${r.zone || floorLabel(r.floor || '1')}`;
  if (r.type === 'stoplist') return `Стоп-лист · ${stopFloorText(r.floor || '1')} · ${r.item}${r.crossedOut ? ' · убрали' : ''}`;
  if (r.type === 'checklist') {
    const done = Number(r.done) || (r.marked || []).length;
    const total = Number(r.total) || (r.items || []).length;
    return `Чек-лист · ${r.list} · ${done} из ${total}`;
  }
  if (r.type === 'processing') {
    const res = (r.lines || []).find(l => l.role === 'Результат');
    const first = (r.lines || []).find(l => l.role === 'Сырьё' && l.qty > 0);
    return `Переработка · ${r.act} · ${first ? first.qty + ' ' + first.unit : ''} → ${r.pending ? '⏳ выход позже' : res ? res.qty + ' ' + res.unit : ''}`;
  }
  if (r.type === 'processingClose') return `Закрытие акта · ${r.act} · выход ${r.qty} ${r.unit}`;
  if (r.type === 'container') return `Ёмкость · №${r.code}${r.containerName ? ' · ' + r.containerName : ''}`;
  if (r.type === 'inventory') return `Инвентаризация · ${r.location} · ${r.item} · ${invSummary(r)}`;
  return r.type;
}

function screenQueue() {
  const root = h('main', { class: 'screen' }, header('Отправка'));
  const body = h('div', {});
  root.append(
    h('button', { class: 'primary', onclick: async () => { await syncNow(); draw(); } }, 'Отправить сейчас'),
    body,
  );

  async function draw() {
    const queue = await listQueue();
    const sent = (await listSent()).slice(0, 30);
    const pending = queue.filter(r => r.status !== 'rejected');
    const rejected = queue.filter(r => r.status === 'rejected');

    body.replaceChildren(
      rejected.length ? h('div', {},
        h('p', { class: 'group bad' }, `Отклонено сервером: ${rejected.length}`),
        ...rejected.map(r => h('div', { class: 'qrow bad' },
          h('div', {}, h('b', {}, describe(r)), h('p', { class: 'muted' }, `${fmtTime(r.createdAt)} · ${r.name}`),
            h('p', { class: 'err' }, r.error),
            r.code === 'auth' ? h('p', { class: 'muted' }, 'Если PIN поменяли: на главной «Сменить», войдите с новым PIN, вернитесь сюда и нажмите «Повторить».') : null),
          h('div', { class: 'qbtns' },
            h('button', {
              class: 'secondary',
              onclick: async () => {
                // Если PIN поменяли, а запись была от текущего сотрудника, — подставим новый PIN
                const patch = r.name === session.name ? { pin: session.pin } : {};
                await retryRejected(r.id, patch);
                setTimeout(draw, 500);
              },
            }, 'Повторить'),
            h('button', {
              class: 'danger',
              onclick: async () => {
                if (!confirm('Удалить эту запись? Она НЕ попадёт в таблицу.')) return;
                await removeFromQueue(r.id);
                draw();
              },
            }, 'Удалить'))))) : null,

      h('p', { class: 'group' }, `Ждут отправки: ${pending.length}`),
      ...(pending.length ? pending.map(r => h('div', { class: 'qrow' },
        h('div', {}, h('b', {}, describe(r)), h('p', { class: 'muted' }, `${fmtTime(r.createdAt)} · ${r.name}`),
          r.error ? h('p', { class: 'muted' }, 'Последняя попытка: ' + r.error) : null))) :
        [h('p', { class: 'hint' }, 'Всё отправлено')]),

      h('p', { class: 'group' }, 'Отправлено недавно'),
      ...(sent.length ? sent.map(r => h('div', { class: 'qrow done' },
        h('div', {}, h('b', {}, describe(r)), h('p', { class: 'muted' }, `${fmtTime(r.createdAt)} · ${r.name}`)))) :
        [h('p', { class: 'hint' }, 'Пока пусто')]),
    );
  }
  draw();
  const off = onSyncChange(() => { if (document.body.contains(root)) draw(); else off(); });
  return root;
}

// =====================================================================
//  СТАРТ
// =====================================================================
async function start() {
  // Ссылка вида …?duel=КОД: запоминаем код и убираем его из адреса,
  // чтобы обновление страницы не начинало вход заново.
  pendingDuelCode = duelCodeFromUrl();
  if (pendingDuelCode) {
    try { history.replaceState(null, '', location.pathname); } catch (e) { /* не критично */ }
  }

  // Просим браузер не удалять наши данные при нехватке места (особенно важно на iPhone)
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});

  // Service Worker — сохраняет само приложение на телефоне, чтобы оно открывалось без сети
  if ('serviceWorker' in navigator) {
    // Когда пришла новая версия приложения — один раз перезагружаемся, чтобы сразу её показать
    const hadController = !!navigator.serviceWorker.controller;
    let reloaded = false;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (hadController && !reloaded) { reloaded = true; location.reload(); }
    });
    navigator.serviceWorker.register('./sw.js')
      .then(reg => reg.update())       // проверяем обновление при каждом открытии
      .catch(e => console.warn(e));
  }

  session = (await db.get('kv', 'session')) || null;
  onSyncChange(renderStatus);

  config = (await db.get('kv', 'config')) || null;
  applyTheme();
  if (session && config) {
    resetTo(screenHome);
    loadConfig(); // обновим справочник в фоне
  } else {
    app.replaceChildren(h('main', { class: 'screen' }, h('p', { class: 'hint' }, 'Загрузка…')));
    await loadConfig();
    resetTo(session && config ? screenHome : screenLogin);
  }
  history.replaceState({ depth: 1 }, '');
  startAutoSync(SYNC_INTERVAL_MS);
  // Обжалования викторины, скопившиеся без сети, — досылаем при запуске и появлении сети
  window.addEventListener('online', () => { flushQuizDisputes(); });
  flushQuizDisputes();
  renderStatus(await getStatus());
  // Вернулись в приложение — восстанавливаем незакрытую дуэль (или переходим по ссылке)
  handleDuelEntry();
}

start();