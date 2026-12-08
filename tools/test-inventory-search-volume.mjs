// =====================================================================
//  ИНВЕНТАРИЗАЦИЯ: ПОИСК ПО ВСЕМ РАЗДЕЛАМ + ОБЪЁМ ЗАКРЫТОЙ БУТЫЛКИ
//
//  Поднимает демо-сервер (tools/demo-server.mjs) на своём порту и настоящий
//  Chrome в headless-режиме (375×812), проходит путь бармена и проверяет:
//    1) поиск на главном экране инвентаризации ищет по ВСЕЙ описи;
//    2) в результатах видно раздел каждой позиции;
//    3) в разделе «Вино» поиск «джин» находит джин из «Крепкого алкоголя»;
//    4) «ё» и «е» ищутся одинаково (Ёжевичный инфьюз);
//    5) пустой результат объясняется словами, а не пустым экраном;
//    6) после подсчёта позиции возврат сохраняет строку поиска и результаты;
//    7) 60 совпадений → «показаны первые 50, уточните запрос»;
//    8) поиск работает без сети (данные уже на телефоне);
//    9) объём 1 / 0,7 / 0,5 меняет «Итого», выбор сохраняется в записи;
//   10) позиция без объёма: набор без выбранного значения, пока не выбрали —
//       прежнее «Количество»;
//   11) «объём не применяется» и штуки — прежнее поведение, без переключателя.
//
//  Скриншоты кладутся в docs/inventory/.
//  Запуск: node tools/test-inventory-search-volume.mjs
//  Требует установленный Chrome (CHROME_PATH, по умолчанию стандартный путь).
// =====================================================================

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'docs', 'inventory');
const DEMO_PORT = Number(process.env.DEMO_PORT || 8801);
const DEMO = 'http://127.0.0.1:' + DEMO_PORT;
const PORT = Number(process.env.CDP_PORT || 9337);
const CHROME = process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const VIEW = { width: 375, height: 812 };

const sleep = ms => new Promise(r => setTimeout(r, ms));
const assert = (cond, msg) => { if (!cond) throw new Error('ПРОВЕРКА НЕ ПРОЙДЕНА: ' + msg); };
const norm = s => String(s || '').replace(/\s+/g, ' ').trim();

// ---------- минимальный CDP-клиент ----------
class CDP {
  constructor(ws) {
    this.ws = ws; this.id = 0; this.pending = new Map();
    ws.addEventListener('message', ev => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch (e) { return; }
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        else resolve(msg.result);
      }
    });
  }
  send(method, params = {}, sessionId) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify(sessionId ? { id, method, params, sessionId } : { id, method, params }));
      setTimeout(() => {
        if (this.pending.has(id)) { this.pending.delete(id); reject(new Error('CDP timeout: ' + method)); }
      }, 30000);
    });
  }
}

async function launchChrome() {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'inventory-chrome-'));
  const args = [
    '--headless=new', '--remote-debugging-port=' + PORT, '--user-data-dir=' + profile,
    '--no-first-run', '--no-default-browser-check', '--disable-gpu', '--hide-scrollbars',
    '--disable-extensions', '--disable-background-networking', '--disable-breakpad',
    '--force-device-scale-factor=1',
    '--window-size=' + VIEW.width + ',' + VIEW.height, 'about:blank',
  ];
  const proc = spawn(CHROME, args, { stdio: 'ignore' });
  proc.on('error', e => { console.error('Не удалось запустить Chrome:', e.message); process.exit(1); });
  for (let i = 0; i < 60; i++) {
    try {
      const res = await fetch('http://127.0.0.1:' + PORT + '/json/version');
      const j = await res.json();
      return { proc, profile, wsUrl: j.webSocketDebuggerUrl };
    } catch (e) { await sleep(250); }
  }
  throw new Error('Chrome не поднялся на порту ' + PORT);
}

/** Демо-сервер: свой процесс на своём порту, с обычным набором описи. */
async function startDemo() {
  const proc = spawn(process.execPath, [path.join(ROOT, 'tools', 'demo-server.mjs')], {
    env: { ...process.env, PORT: String(DEMO_PORT) }, stdio: 'ignore',
  });
  proc.on('error', e => { console.error('Демо-сервер не запустился:', e.message); process.exit(1); });
  for (let i = 0; i < 80; i++) {
    try {
      const res = await fetch(DEMO + '/__state');
      if (res.ok) return proc;
    } catch (e) { /* ждём */ }
    await sleep(150);
  }
  throw new Error('Демо-сервер не ответил на ' + DEMO);
}

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  const demo = await startDemo();
  const { proc, profile, wsUrl } = await launchChrome();
  const ws = new WebSocket(wsUrl);
  await new Promise((res, rej) => { ws.addEventListener('open', res); ws.addEventListener('error', rej); });
  const cdp = new CDP(ws);
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  const send = (method, params) => cdp.send(method, params, sessionId);

  await send('Page.enable');
  await send('Runtime.enable');
  await send('Network.enable');
  await send('Emulation.setDeviceMetricsOverride', {
    width: VIEW.width, height: VIEW.height, deviceScaleFactor: 1, mobile: true,
  });
  await send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
  // Ошибки страницы собираем с самого начала: тест должен падать, если что-то сломалось.
  await send('Page.addScriptToEvaluateOnNewDocument', {
    source: `window.__errs = [];
      addEventListener('error', e => window.__errs.push(String(e.message || e.error)));
      addEventListener('unhandledrejection', e => window.__errs.push('rejection: ' + String(e.reason)));`,
  });

  const evaluate = async (expression) => {
    const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) {
      throw new Error('JS: ' + (r.exceptionDetails.text || '') + ' ' +
        (r.exceptionDetails.exception && r.exceptionDetails.exception.description || ''));
    }
    return r.result ? r.result.value : undefined;
  };
  const waitFor = async (expression, timeout = 20000, label = '') => {
    const started = Date.now();
    while (Date.now() - started < timeout) {
      if (await evaluate('(() => { try { return !!(' + expression + '); } catch (e) { return false; } })()')) return true;
      await sleep(120);
    }
    throw new Error('Не дождались: ' + (label || expression));
  };
  const shot = async name => {
    // Всплывашка «Записано» живёт 2,6 с и на снимке закрывает часть экрана.
    await evaluate(`(() => { document.querySelectorAll('.toast').forEach(t => t.remove()); return true; })()`);
    const { data } = await send('Page.captureScreenshot', { format: 'png', fromSurface: true });
    fs.writeFileSync(path.join(OUT, name), Buffer.from(data, 'base64'));
    console.log('✓ ' + path.relative(ROOT, path.join(OUT, name)));
  };
  const goto = async url => {
    await send('Page.navigate', { url });
    await waitFor('document.readyState === "complete"', 20000, 'загрузка страницы');
    await sleep(350);
  };
  const clickByText = async (selector, text) => {
    const ok = await evaluate(`(() => {
      const el = [...document.querySelectorAll(${JSON.stringify(selector)})]
        .find(b => (b.textContent || '').trim().replace(/\\s+/g, ' ').includes(${JSON.stringify(text)}));
      if (!el) return false;
      el.scrollIntoView({ block: 'center' });
      el.click();
      return true;
    })()`);
    if (!ok) throw new Error('Не нашли «' + text + '» среди ' + selector);
    await sleep(320);
  };
  const setValue = async (selector, value, index = 0) => {
    const ok = await evaluate(`(() => {
      const el = document.querySelectorAll(${JSON.stringify(selector)})[${index}];
      if (!el) return false;
      el.value = ${JSON.stringify(value)};
      el.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`);
    if (!ok) throw new Error('Не нашли поле ' + selector + ' #' + index);
    await sleep(400);
  };
  const readScreen = () => evaluate(`(() => {
    const rows = [...document.querySelectorAll('.screen .row')].map(r => ({
      title: (r.querySelector('.row-title') || {}).textContent ||
        ((r.querySelector('span') || {}).textContent || ''),
      sub: (r.querySelector('.row-sub') || {}).textContent || '',
      value: (r.querySelector('.ok-text, .muted') || {}).textContent || '',
    }));
    const chips = [...document.querySelectorAll('.screen .chip')].map(c => ({
      text: (c.textContent || '').trim(), on: c.classList.contains('on'),
    }));
    const volChips = [...document.querySelectorAll('.screen .inv-volume .chip')].map(c => ({
      text: (c.textContent || '').trim(), on: c.classList.contains('on'),
    }));
    const modeChips = [...document.querySelectorAll('.screen .inv-modes .chip')].map(c => ({
      text: (c.textContent || '').trim(), on: c.classList.contains('on'),
    }));
    return {
      title: ((document.querySelector('.screen h1') || {}).textContent || '').trim(),
      rows,
      chips,
      volChips,
      modeChips,
      total: ((document.querySelector('.screen .total') || {}).textContent || ''),
      labels: [...document.querySelectorAll('.screen .label')].map(l => (l.textContent || '').trim()),
      weightInfo: ((document.querySelector('.screen .inv-weight-info') || {}).textContent || ''),
      tareResult: ((document.querySelector('.screen .inv-tare-result') || {}).textContent || ''),
      tareDetail: ((document.querySelector('.screen .inv-tare-detail') || {}).textContent || ''),
      toast: ((document.querySelector('.toast') || {}).textContent || ''),
      search: (document.querySelector('.screen input.search') || {}).value,
      body: (document.querySelector('.screen') || {}).innerText || '',
    };
  })()`);

  const login = async () => {
    await waitFor('[...document.querySelectorAll("button.chip")].some(b => b.textContent.includes("Анна"))',
      20000, 'экран входа');
    await clickByText('button.chip', 'Анна');
    await evaluate(`(() => {
      const pin = document.querySelector('input.pin');
      pin.value = '1234';
      pin.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`);
    await clickByText('button', 'Войти');
    await waitFor('[...document.querySelectorAll(".tile")].some(b => b.textContent.includes("Инвентаризация"))',
      20000, 'главная');
  };
  const openInventory = async () => {
    await clickByText('.tile', 'Инвентаризация');
    await waitFor('document.querySelector(".screen input.search")', 15000, 'поиск инвентаризации');
  };
  const fresh = async (stateQuery = '') => {
    await fetch(DEMO + '/__state?' + stateQuery);
    await send('Storage.clearDataForOrigin', { origin: DEMO, storageTypes: 'all' });
    await goto(DEMO + '/');
  };
  const resetUi = async (stateQuery = '') => {
    await fetch(DEMO + '/__state?' + stateQuery);
    await send('Storage.clearDataForOrigin', { origin: DEMO, storageTypes: 'all' });
    await goto(DEMO + '/');
    await login();
    await openInventory();
  };
  const back = async () => {
    await evaluate(`(() => { const b = document.querySelector('.screen .back'); if (!b) return false; b.click(); return true; })()`);
    await sleep(400);
  };

  try {
    // =================================================================
    //  1. Поиск с главного экрана инвентаризации: по всей описи
    // =================================================================
    await fresh('invmany=0');
    await login();
    await openInventory();
    let s = await readScreen();
    assert(s.title === 'Инвентаризация', 'открылся экран инвентаризации, получили: ' + s.title);
    assert(s.rows.some(r => r.title === 'Алкоголь'), 'без запроса — обычный список категорий');

    // Офлайн: справочник уже на телефоне, поиск обязан работать без сети.
    await send('Network.emulateNetworkConditions', {
      offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0,
    });
    await setValue('.screen input.search', 'джин');
    s = await readScreen();
    assert(s.rows.length === 2, 'офлайн поиск «джин» нашёл 2 позиции, получили: ' + s.rows.length);
    assert(s.rows.every(r => r.sub === 'Алкоголь · Крепкий алкоголь'),
      'подпись раздела в результатах: ' + JSON.stringify(s.rows.map(r => r.sub)));
    assert(/Найдено: 2/.test(norm(s.body)), 'строка «Найдено: 2», тело: ' + norm(s.body).slice(0, 120));
    await send('Network.emulateNetworkConditions', {
      offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1,
    });

    // Поиск по разделу: «вино» — находит позиции раздела «Вино».
    await setValue('.screen input.search', 'вино');
    s = await readScreen();
    assert(s.rows.length === 2 && s.rows.every(r => r.sub === 'Алкоголь · Вино'),
      'поиск по разделу «вино»: ' + JSON.stringify(s.rows));

    // «ё» → «е»: набираем без ё — находим «Ёжевичный инфьюз ПФ».
    await setValue('.screen input.search', 'ежевичный');
    s = await readScreen();
    assert(s.rows.some(r => r.title === 'Ёжевичный инфьюз ПФ'),
      'поиск «ежевичный» находит «Ёжевичный»: ' + JSON.stringify(s.rows.map(r => r.title)));
    await setValue('.screen input.search', 'ёжевичный');
    s = await readScreen();
    assert(s.rows.some(r => r.title === 'Ёжевичный инфьюз ПФ'), 'поиск «ёжевичный» находит то же');

    // Пустой результат: внятная надпись, а не пустой экран.
    await setValue('.screen input.search', 'щщщ');
    s = await readScreen();
    assert(s.rows.length === 0, 'по «щщщ» ничего нет');
    assert(/По запросу «щщщ» ничего нет/.test(norm(s.body)), 'пустой результат объяснён словами: ' + norm(s.body).slice(0, 160));
    await shot('02-search-empty.png');

    // =================================================================
    //  2. Переход из поиска в подсчёт и обратно: запрос не теряется
    // =================================================================
    await setValue('.screen input.search', 'джин');
    await clickByText('.screen .row', 'Джин Монки 47');
    await waitFor('document.querySelector(".screen h1") && document.querySelector(".screen h1").textContent.includes("Джин Монки 47")',
      15000, 'экран подсчёта');
    s = await readScreen();
    assert(s.volChips.map(c => c.text).join('|') === '1 л|0,7 л|0,5 л',
      'переключатель объёма 1 / 0,7 / 0,5: ' + JSON.stringify(s.volChips));
    assert(s.volChips.find(c => c.on && c.text === '0,7 л'), 'по умолчанию выбран объём из Описи (0,7)');
    assert(/бутылка 0,7 л/.test(s.body), 'в подписи видно объём из Описи');

    await setValue('.screen input.qty.big', '2', 0);
    await setValue('.screen input.qty.big', '150', 1);
    s = await readScreen();
    assert(/Итого: 1 550 мл/.test(norm(s.total)), '2 × 0,7 л + 150 мл = 1550: ' + norm(s.total));
    assert(/2 × 0,7 л/.test(norm(s.total)), 'в итоге видно, как посчитано: ' + norm(s.total));

    // Выбираем 0,5 — объём пересчитал итог.
    await clickByText('.screen .chip', '0,5 л');
    s = await readScreen();
    assert(s.volChips.find(c => c.on && c.text === '0,5 л'), 'выбран 0,5 л');
    assert(/Итого: 1 150 мл/.test(norm(s.total)), '2 × 0,5 л + 150 мл = 1150: ' + norm(s.total));
    await shot('04-count-volume.png');

    await clickByText('button', 'Сохранить');
    await waitFor('document.querySelector(".screen h1") && document.querySelector(".screen h1").textContent.includes("Инвентаризация")',
      15000, 'возврат к поиску');
    s = await readScreen();
    assert(s.search === 'джин', 'после сохранения строка поиска сохранилась: ' + JSON.stringify(s.search));
    const ginRow = s.rows.find(r => r.title === 'Джин Монки 47');
    assert(ginRow, 'результат поиска на месте');
    assert(/1 150/.test(norm(ginRow.value)), 'в строке уже посчитано 1150 мл: ' + norm(ginRow.value));
    await shot('03-search-root.png');

    // Очередь: выбор объёма уехал в запись (в таблицу пойдёт вместе с ней).
    await evaluate(`(() => { document.getElementById('status').click(); return true; })()`);
    await waitFor('document.querySelector(".qrow")', 15000, 'экран отправки');
    const queueText = await evaluate('document.querySelector(".screen").innerText');
    assert(/бутылка 0,5 л/.test(norm(queueText)), 'в записи очереди виден выбранный объём: ' + norm(queueText).slice(0, 200));
    await shot('07-queue-record.png');
    await back();

    // =================================================================
    //  3. Поиск из открытого раздела: «Джин» в «Вине», подпись раздела
    // =================================================================
    await clickByText('button', 'Очистить поиск');
    await waitFor('[...document.querySelectorAll(".screen .row")].some(r => (r.textContent || "").includes("Алкоголь"))',
      15000, 'категории');
    await clickByText('.screen .row', 'Алкоголь');
    await waitFor('[...document.querySelectorAll(".screen .row")].some(r => (r.textContent || "").includes("Вино"))',
      15000, 'виды алкоголя');
    await clickByText('.screen .row', 'Вино');
    await waitFor('document.querySelector(".screen h1") && document.querySelector(".screen h1").textContent.includes("Вино")',
      15000, 'раздел «Вино»');
    await setValue('.screen input.search', 'джин');
    s = await readScreen();
    assert(s.rows.length === 2, 'в разделе «Вино» поиск «джин» нашёл 2 позиции: ' + JSON.stringify(s.rows.map(r => r.title)));
    assert(s.rows.every(r => r.sub === 'Алкоголь · Крепкий алкоголь'),
      'у каждой находки подписан раздел: ' + JSON.stringify(s.rows.map(r => r.sub)));
    await shot('01-search-other-section.png');

    // Возврат из подсчёта в раздел — с тем же запросом.
    await clickByText('.screen .row', 'Джин Бифитер');
    await waitFor('document.querySelector(".screen h1") && document.querySelector(".screen h1").textContent.includes("Джин Бифитер")',
      15000, 'подсчёт из раздела');
    await back();
    await waitFor('document.querySelector(".screen input.search")', 15000, 'раздел после возврата');
    s = await readScreen();
    assert(s.search === 'джин', 'в разделе строка поиска сохранилась после возврата: ' + JSON.stringify(s.search));
    assert(s.rows.length === 2 && s.rows.every(r => r.sub === 'Алкоголь · Крепкий алкоголь'),
      'результаты из другого раздела на месте после возврата');

    // =================================================================
    //  4. Позиция без объёма: набор без выбора, пока не выбрали — как раньше
    // =================================================================
    await setValue('.screen input.search', 'тоник');
    await clickByText('.screen .row', 'Тоник для коктелей');
    await waitFor('document.querySelector(".screen h1") && document.querySelector(".screen h1").textContent.includes("Тоник")',
      15000, 'подсчёт тоника');
    s = await readScreen();
    // Способы подсчёта: «Бутылками», «В мл», «По весу». По умолчанию — «В мл».
    assert(s.modeChips.map(c => c.text).join('|') === 'Бутылками|В мл|По весу',
      'способы подсчёта: ' + JSON.stringify(s.modeChips));
    assert(s.modeChips.find(c => c.on && c.text === 'В мл'), 'без объёма по умолчанию «В мл»');
    assert(s.volChips.length === 0, 'пока не выбрали «Бутылками», объёма нет');
    assert(s.labels.includes('Количество, мл'), 'прежнее «Количество, мл»: ' + JSON.stringify(s.labels));

    // Переключились на «Бутылками»: набор 1 / 0,7 / 0,5 без предвыбранного.
    await clickByText('.screen .inv-modes .chip', 'Бутылками');
    s = await readScreen();
    assert(s.volChips.map(c => c.text).join('|') === '1 л|0,7 л|0,5 л',
      'без объёма — стандартный набор: ' + JSON.stringify(s.volChips));
    assert(!s.volChips.some(c => c.on), 'ничего не предвыбрано: ' + JSON.stringify(s.volChips));
    assert(s.volChips.length === 3, 'ровно 1 / 0,7 / 0,5 — без чужих значений');
    assert(!s.labels.includes('Полных (закрытых)'), 'пока объём не выбран — нет полей полных бутылок');
    assert(s.labels.includes('Количество, мл'), 'пока объём не выбран — общее количество: ' + JSON.stringify(s.labels));
    await shot('05-no-volume.png');

    // Выбрали 1 л — включился подсчёт бутылками.
    await clickByText('.screen .chip', '1 л');
    s = await readScreen();
    assert(s.labels.includes('Полных (закрытых)'), 'после выбора объёма появились полные бутылки');
    assert(s.labels.includes('Открытая: остаток, мл'), 'поле стало «остаток открытой»: ' + JSON.stringify(s.labels));
    await setValue('.screen input.qty.big', '2', 0);
    await setValue('.screen input.qty.big', '300', 1);
    s = await readScreen();
    assert(/Итого: 2 300 мл/.test(norm(s.total)), '2 × 1 л + 300 = 2300: ' + norm(s.total));
    await clickByText('button', 'Сохранить');
    // Возврат — в тот же раздел «Вино» с прежним поиском.
    await waitFor('document.querySelector(".screen input.search") && document.querySelector(".screen h1").textContent.includes("Вино")',
      15000, 'возврат в раздел');
    s = await readScreen();
    const tonicRow = s.rows.find(r => r.title === 'Тоник для коктелей');
    assert(tonicRow && /2 300/.test(norm(tonicRow.value)), 'тоник записан: ' + JSON.stringify(tonicRow));

    // «Объём не применяется» — переключателя нет совсем.
    await setValue('.screen input.search', 'шпатен');
    await clickByText('.screen .row', 'Шпатен');
    await waitFor('document.querySelector(".screen h1") && document.querySelector(".screen h1").textContent.includes("Шпатен")',
      15000, 'подсчёт разливного');
    s = await readScreen();
    assert(s.volChips.length === 0, 'у разливного нет переключателя объёма: ' + JSON.stringify(s.volChips));
    assert(s.labels.includes('Количество, мл'), 'разливное — прежнее «Количество, мл»');
    await back();

    // Штуки — тоже без переключателя.
    await setValue('.screen input.search', 'лёд');
    await clickByText('.screen .row', 'Лёд');
    await waitFor('document.querySelector(".screen h1") && document.querySelector(".screen h1").textContent.includes("Лёд")',
      15000, 'подсчёт штук');
    s = await readScreen();
    assert(s.volChips.length === 0, 'у штук нет переключателя объёма');
    assert(s.labels.includes('Количество, шт'), 'штуки — «Количество, шт»: ' + JSON.stringify(s.labels));

    // =================================================================
    //  5. Ввод по весу: калибровка, подсчёт, предупреждение, ошибка
    // =================================================================
    await back();
    await waitFor('document.querySelector(".screen input.search")', 15000, 'раздел после штук');
    await setValue('.screen input.search', 'бифитер');
    await clickByText('.screen .row', 'Джин Бифитер');
    await waitFor('document.querySelector(".screen h1") && document.querySelector(".screen h1").textContent.includes("Джин Бифитер")',
      15000, 'подсчёт бифитера');

    // Позиция без тары: «По весу» не угадывает, а зовёт калибровать.
    await clickByText('.screen .inv-modes .chip', 'По весу');
    s = await readScreen();
    assert(/Вес не настроен/.test(norm(s.body)), 'без тары — подсказка «вес не настроен»: ' + norm(s.body).slice(0, 200));
    assert([...s.labels, ...(await evaluate('[...document.querySelectorAll(".screen button")].map(b => b.textContent.trim())'))]
      .includes('Калибровать тару'), 'есть кнопка калибровки');

    await clickByText('button', 'Калибровать тару');
    await waitFor('document.querySelector(".screen h1") && document.querySelector(".screen h1").textContent.includes("Калибровка тары")',
      15000, 'экран калибровки');
    assert((await evaluate('document.querySelectorAll(".screen .tare-pair").length')) === 1, 'сначала один замер');
    await setValue('.screen .tare-full', '1058');
    await setValue('.screen .tare-empty', '402');
    s = await readScreen();
    assert(/0,937/.test(norm(s.tareResult)), 'плотность (1058−402)/700 = 0,937: ' + norm(s.tareResult));
    assert(/расчётная/.test(norm(s.tareResult)), 'источник — расчётная: ' + norm(s.tareResult));

    // Второй замер — одинаковый: средние не меняются, плотность та же.
    await clickByText('button', '+ Ещё замер');
    s = await readScreen();
    assert((await evaluate('document.querySelectorAll(".screen .tare-pair").length')) === 2, 'добавился второй замер');
    await setValue('.screen .tare-full', '1058', 1);
    await setValue('.screen .tare-empty', '402', 1);
    s = await readScreen();
    assert(/0,937/.test(norm(s.tareResult)), 'среднее по двум замерам — 0,937: ' + norm(s.tareResult));
    assert(/по 2 замерам/.test(norm(s.tareDetail)), 'в подписи видно усреднение: ' + norm(s.tareDetail));
    await shot('11-calibration.png');

    await clickByText('button', 'Сохранить тару');
    await waitFor('document.querySelector(".screen h1") && document.querySelector(".screen h1").textContent.includes("Джин Бифитер")',
      15000, 'возврат к подсчёту');
    s = await readScreen();
    assert(!/Вес не настроен/.test(norm(s.body)), 'после калибровки вес готов');
    // Введённый вес не теряется при переключении способов: заполним и сходим в «В мл».
    await setValue('.screen .inv-weight', '1240');
    s = await readScreen();
    assert(/Итого: 894 мл/.test(norm(s.total)), '1240 г → 894 мл: ' + norm(s.total));
    await clickByText('.screen .inv-modes .chip', 'В мл');
    s = await readScreen();
    await clickByText('.screen .inv-modes .chip', 'По весу');
    s = await readScreen();
    const kept = await evaluate('document.querySelector(".screen .inv-weight").value');
    assert(kept === '1240', 'вес сохранился при переключении способов: ' + JSON.stringify(kept));
    assert(/Итого: 894 мл/.test(norm(s.total)), 'и итог тот же: ' + norm(s.total));
    await shot('12-count-weight.png');

    await clickByText('button', 'Сохранить');
    await waitFor('document.querySelector(".screen input.search")', 15000, 'возврат в раздел');
    s = await readScreen();
    const beefeaterRow = s.rows.find(r => r.title === 'Джин Бифитер');
    assert(beefeaterRow && /894/.test(norm(beefeaterRow.value)), 'записано по весу: ' + JSON.stringify(beefeaterRow));

    // В записи есть вес, плотность, источник и миллилитры.
    await evaluate(`(() => { document.getElementById('status').click(); return true; })()`);
    await waitFor('document.querySelector(".qrow")', 15000, 'экран отправки');
    const tareQueueText = await evaluate('document.querySelector(".screen").innerText');
    assert(/по весу 1240 г/.test(norm(tareQueueText)), 'в записи есть вес: ' + norm(tareQueueText).slice(0, 300));
    assert(/ρ 0,937/.test(norm(tareQueueText)), 'в записи есть плотность');
    assert(/расчётная/.test(norm(tareQueueText)), 'в записи есть источник плотности');
    assert(/894 мл/.test(norm(tareQueueText)), 'в записи есть вычисленный объём');
    await shot('13-queue-tare.png');
    await back();

    // Ручная плотность 1,9 — предупреждение, но не блокировка.
    await waitFor('document.querySelector(".screen input.search")', 15000, 'раздел после очереди');
    await setValue('.screen input.search', 'ром гавана');
    await clickByText('.screen .row', 'Ром Гавана Клуб 7');
    await waitFor('document.querySelector(".screen h1") && document.querySelector(".screen h1").textContent.includes("Ром Гавана")',
      15000, 'подсчёт рома');
    await clickByText('.screen .inv-modes .chip', 'По весу');
    s = await readScreen();
    assert(/1,9/.test(norm(s.weightInfo)) && /ручная/.test(norm(s.weightInfo)),
      'плотность ручная 1,9: ' + norm(s.weightInfo));
    assert(/вне обычного диапазона/.test(norm(s.weightInfo)), 'предупреждение о плотности: ' + norm(s.weightInfo));
    await setValue('.screen .inv-weight', '1620');
    s = await readScreen();
    assert(/Итого: 632 мл/.test(norm(s.total)), '1620 г при ρ 1,9 → 632 мл: ' + norm(s.total));
    await shot('14-weight-warning.png');
    // Сохранить с такой плотностью можно — предупреждение не блокирует.
    await clickByText('button', 'Сохранить');
    await waitFor('document.querySelector(".screen input.search")', 15000, 'возврат после рома');

    // Вес меньше тары — ошибка, запись не уходит.
    await setValue('.screen input.search', 'ром гавана');
    await clickByText('.screen .row', 'Ром Гавана Клуб 7');
    await waitFor('document.querySelector(".screen h1") && document.querySelector(".screen h1").textContent.includes("Ром Гавана")',
      15000, 'ром снова');
    await clickByText('.screen .inv-modes .chip', 'По весу');
    await setValue('.screen .inv-weight', '300');
    s = await readScreen();
    assert(/Проверьте вес/.test(norm(s.total)) && /пустую бутылку/.test(norm(s.total)),
      'вес меньше тары — ошибка: ' + norm(s.total));
    await clickByText('button', 'Сохранить');
    await sleep(300);
    const toastText = await evaluate('(document.querySelector(".toast") || {}).textContent || ""');
    assert(/пустую бутылку/.test(toastText), 'сохранение заблокировано: ' + toastText);
    assert((await evaluate('document.querySelector(".screen h1").textContent')).includes('Ром'), 'остались на экране подсчёта');
    await back();

    // Справочная плотность по категории: весов нет, но ρ вина известна.
    await waitFor('document.querySelector(".screen input.search")', 15000, 'раздел после ошибки');
    await setValue('.screen input.search', 'вино розовое');
    await clickByText('.screen .row', 'Вино Розовое Прованс');
    await waitFor('document.querySelector(".screen h1") && document.querySelector(".screen h1").textContent.includes("Вино Розовое")',
      15000, 'подсчёт вина');
    await clickByText('.screen .inv-modes .chip', 'По весу');
    s = await readScreen();
    assert(/справочная/.test(norm(s.weightInfo)) && /0,99/.test(norm(s.weightInfo)),
      'плотность справочная по категории: ' + norm(s.weightInfo));
    await back();

    // Калибровка доступна и с главного экрана инвентаризации.
    // Уровни: подсчёт → вид → категория → корень инвентаризации.
    await back();
    await back();
    await waitFor('document.querySelector(".screen h1") && document.querySelector(".screen h1").textContent === "Инвентаризация"',
      15000, 'корень инвентаризации');
    assert(await evaluate('[...document.querySelectorAll(".screen button")].some(b => b.textContent.includes("Калибровка тары"))'),
      'кнопка калибровки на главном экране инвентаризации');
    await clickByText('button', 'Калибровка тары');
    await waitFor('document.querySelector(".screen h1") && document.querySelector(".screen h1").textContent.includes("Калибровка тары")',
      15000, 'список для калибровки');
    s = await readScreen();
    assert(s.rows.length > 0 && s.rows.some(r => /Джин Бифитер/.test(r.title)), 'в списке есть позиции');
    assert(s.rows.some(r => /0,937/.test(r.sub)), 'у откалиброванной позиции видна плотность: ' + JSON.stringify(s.rows.slice(0, 3)));

    // =================================================================
    //  6. Много совпадений: лимит 50 и подпись
    // =================================================================
    await resetUi('invmany=1');
    await setValue('.screen input.search', 'образец');
    s = await readScreen();
    assert(/Найдено: 60/.test(norm(s.body)), 'найдено 60: ' + norm(s.body).slice(0, 120));
    assert(/показаны первые 50/.test(norm(s.body)), 'подпись про первые 50: ' + norm(s.body).slice(0, 200));
    assert(s.rows.length === 50, 'в списке ровно 50 строк: ' + s.rows.length);
    await shot('06-limit-50.png');

    // Никаких JS-ошибок за весь прогон.
    const errs = await evaluate('window.__errs');
    assert(!errs.length, 'ошибки JS на странице: ' + JSON.stringify(errs));

    console.log('\nВсе проверки инвентаризации пройдены.');
  } finally {
    try { ws.close(); } catch (e) { /* уже закрыт */ }
    try { proc.kill(); } catch (e) { /* уже мёртв */ }
    try { demo.kill(); } catch (e) { /* уже мёртв */ }
    await sleep(200);
    try { fs.rmSync(profile, { recursive: true, force: true }); } catch (e) { /* профиль занят */ }
  }
}

main().catch(e => {
  console.error('\n' + (e && e.stack || e));
  process.exit(1);
});
