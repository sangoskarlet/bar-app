// =====================================================================
//  ЁМКОСТИ В ПРИЛОЖЕНИИ: режимы, выбор, быстрое добавление, этикетка
//
//  Демо-сервер + настоящий headless Chrome 375×812:
//    * у чая три режима: «В упаковке» / «В ёмкости» / «Россыпью»;
//    * «В упаковке»: 3 пачки × 100 г = 300 г, весы не нужны;
//    * выбор ёмкости: недавние/для позиции/поиск/тип, 450 − 320 = 130;
//    * две банки — две партии: 130 + 110 = 240 г;
//    * ёмкость без веса: предупреждение и переход в «Россыпью»;
//    * быстрое добавление: три поля, сразу выбрана, попала в лист;
//    * этикетка: 240×160, крупный номер, прежний шаблон жив;
//    * реестр: дубли подсвечены, выключенные прячутся;
//    * нет JS-ошибок.
//
//  Скриншоты: docs/containers/*.png
//  Запуск: node tools/test-inventory-containers-ui.mjs
// =====================================================================

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'docs', 'containers');
const DEMO_PORT = Number(process.env.DEMO_PORT || 8807);
const DEMO = 'http://127.0.0.1:' + DEMO_PORT;
const PORT = Number(process.env.CDP_PORT || 9345);
const CHROME = process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const VIEW = { width: 375, height: 812 };

const sleep = ms => new Promise(r => setTimeout(r, ms));
const assert = (cond, msg) => { if (!cond) throw new Error('ПРОВЕРКА НЕ ПРОЙДЕНА: ' + msg); };
const norm = s => String(s || '').replace(/\s+/g, ' ').trim();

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
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'containers-chrome-'));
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
  await send('Page.addScriptToEvaluateOnNewDocument', {
    source: `window.__errs = [];
      addEventListener('error', e => window.__errs.push(String(e.message || e.error)));
      addEventListener('unhandledrejection', e => window.__errs.push('rejection: ' + String(e.reason)));`,
  });

  const evaluate = async expression => {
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
    await evaluate(`(() => { document.querySelectorAll('.toast').forEach(t => t.remove()); return true; })()`);
    const { data } = await send('Page.captureScreenshot', { format: 'png', fromSurface: true });
    fs.writeFileSync(path.join(OUT, name), Buffer.from(data, 'base64'));
    console.log('✓ docs/containers/' + name);
  };
  const goto = async url => {
    await send('Page.navigate', { url });
    await waitFor('document.readyState === "complete"', 20000, 'загрузка страницы');
    await sleep(350);
  };
  const clickByText = async (selector, text) => {
    const needle = String(text || '').toLowerCase();
    const ok = await evaluate(`(() => {
      const needle = ${JSON.stringify(needle)};
      const el = [...document.querySelectorAll(${JSON.stringify(selector)})]
        .find(b => (b.textContent || '').trim().replace(/\\s+/g, ' ').toLowerCase().includes(needle));
      if (!el) return false;
      el.scrollIntoView({ block: 'center' });
      el.click();
      return true;
    })()`);
    if (!ok) throw new Error('Не нашли «' + text + '» среди ' + selector);
    await sleep(320);
  };
  const clickCode = async code => {
    const ok = await evaluate(`(() => {
      const el = [...document.querySelectorAll('.overlay .cont-pick')]
        .find(b => ((b.querySelector('.cont-code') || {}).textContent || '').trim() === ${JSON.stringify(String(code))});
      if (!el) return false;
      el.scrollIntoView({ block: 'center' });
      el.click();
      return true;
    })()`);
    if (!ok) throw new Error('В списке нет ёмкости №' + code);
    await sleep(320);
  };
  const setValue = async (selector, value) => {
    const ok = await evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return false;
      el.value = ${JSON.stringify(value)};
      el.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`);
    if (!ok) throw new Error('Не нашли поле ' + selector);
    await sleep(350);
  };
  const readScreen = () => evaluate(`(() => ({
    title: ((document.querySelector('.screen h1') || {}).textContent || '').trim(),
    total: ((document.querySelector('.screen .total') || {}).textContent || ''),
    modeChips: [...document.querySelectorAll('.screen .inv-modes .chip')].map(c => ({
      text: (c.textContent || '').trim(), on: c.classList.contains('on'),
    })),
    parties: [...document.querySelectorAll('.screen .inv-party-text')].map(e => (e.textContent || '').trim()),
    containerPick: ((document.querySelector('.screen .inv-container-pick') || {}).textContent || '').trim(),
    labels: [...document.querySelectorAll('.screen .label')].map(l => (l.textContent || '').trim()),
    body: (document.querySelector('.screen') || {}).innerText || '',
    errs: window.__errs || [],
  }))()`);
  const queue = () => evaluate(`new Promise(resolve => {
    const r = indexedDB.open('bar-app', 1);
    r.onsuccess = () => {
      const db = r.result;
      const tx = db.transaction('queue', 'readonly');
      const g = tx.objectStore('queue').getAll();
      g.onsuccess = () => resolve(JSON.stringify(g.result.map(x => ({
        type: x.type, item: x.item, mode: x.mode, packs: x.packs, packNetG: x.packNetG,
        parties: x.parties || null, openMl: x.openMl,
        code: x.code, containerName: x.containerName, containerType: x.containerType,
        weightG: x.weightG,
      }))));
    };
    r.onerror = () => resolve('ERR ' + r.error);
  })`);
  const sent = () => evaluate(`new Promise(resolve => {
    const r = indexedDB.open('bar-app', 1);
    r.onsuccess = () => {
      const db = r.result;
      const tx = db.transaction('sent', 'readonly');
      const g = tx.objectStore('sent').getAll();
      g.onsuccess = () => resolve(JSON.stringify(g.result.map(x => ({
        type: x.type, item: x.item, mode: x.mode, packs: x.packs, packNetG: x.packNetG,
        parties: x.parties || null, openMl: x.openMl,
        code: x.code, containerName: x.containerName, containerType: x.containerType,
        weightG: x.weightG,
      }))));
    };
    r.onerror = () => resolve('ERR ' + r.error);
  })`);
  const allRecs = async () => [
    ...JSON.parse(await queue()).filter(x => x !== 'ERR'),
    ...JSON.parse(await sent()),
  ];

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
  const openTea = async () => {
    await setValue('.screen input.search', 'чай');
    await waitFor(`[...document.querySelectorAll('.screen .row')].some(r => r.textContent.includes('Чай чёрный'))`,
      15000, 'результат «чай»');
    await clickByText('.screen .row', 'Чай чёрный листовой');
    await waitFor('document.querySelector(".screen h1") && document.querySelector(".screen h1").textContent.includes("Чай чёрный")',
      15000, 'экран подсчёта чая');
  };
  const back = async () => {
    await evaluate(`(() => { const b = document.querySelector('.screen .back'); if (!b) return false; b.click(); return true; })()`);
    await sleep(400);
  };

  try {
    await send('Storage.clearDataForOrigin', { origin: DEMO, storageTypes: 'all' });
    await goto(DEMO + '/');
    await login();
    await openInventory();

    // =================================================================
    //  1. У чая три применимых режима, лишних нет
    // =================================================================
    await openTea();
    let s = await readScreen();
    const modeTexts = s.modeChips.map(c => c.text);
    assert(modeTexts.join('|') === 'В упаковке|В ёмкости|Россыпью',
      'у чая три способа: ' + JSON.stringify(modeTexts));
    assert(s.modeChips.find(c => c.on && c.text === 'В упаковке'), 'по умолчанию «В упаковке»');
    assert(s.labels.includes('Пачек (упаковок)'), 'поле числа пачек: ' + JSON.stringify(s.labels));
    assert(/упаковка 100 г/.test(norm(s.body)), 'видно нетто упаковки: ' + norm(s.body).slice(0, 200));

    // 3 пачки × 100 г = 300 г — весы не нужны
    await setValue('.screen .inv-packs', '3');
    s = await readScreen();
    assert(/Итого: 300 г/.test(norm(s.total)), '3 пачки × 100 г = 300: ' + norm(s.total));
    assert(/3 × 100 г = 300 г/.test(norm(s.total)), 'расшифровка: ' + norm(s.total));
    await shot('01-modes.png');
    await clickByText('button', 'Сохранить');
    await waitFor('document.querySelector(".screen input.search")', 15000, 'возврат после упаковки');
    let recs = await allRecs();
    let rec = recs.find(x => x.type === 'inventory' && x.item === 'Чай чёрный листовой' && x.mode === 'упаковка');
    assert(rec, 'запись «упаковка» есть: ' + JSON.stringify(recs.filter(x => x.type === 'inventory').slice(-3)));
    assert(rec.packs === 3 && rec.packNetG === 100, 'пачки и нетто: ' + JSON.stringify(rec));

    // =================================================================
    //  2. Выбор ёмкости: 450 − 320 = 130, вторая банка — 110, итог 240
    // =================================================================
    await openTea();
    await clickByText('.screen .inv-modes .chip', 'В ёмкости');
    s = await readScreen();
    assert(s.modeChips.find(c => c.on && c.text === 'В ёмкости'), 'режим «В ёмкости» включён');
    assert(/Выбрать ёмкость/.test(s.containerPick), 'кнопка выбора ёмкости: ' + s.containerPick);
    await clickByText('.screen .inv-container-pick', 'Выбрать ёмкость');
    await waitFor('document.querySelector(".overlay .cont-pick")', 15000, 'список ёмкостей');
    const pickerText = await evaluate('(document.querySelector(".overlay .sheet") || {}).innerText || ""');
    assert(/Все ёмкости/i.test(pickerText), 'в списке есть раздел «Все ёмкости»');
    assert(/Вес банки задаётся в листе «Ёмкости \(банки, гастро\)»/.test(norm(pickerText)),
      'подсказка, где задаётся вес банки: ' + norm(pickerText).slice(0, 300));
    assert(/вес не задан/.test(pickerText), 'ёмкость без веса помечена: ' + norm(pickerText).slice(0, 300));
    // Поиск по номеру и фильтр по типу
    await setValue('.overlay .cont-picker-top input.search', 'гастро');
    let pickerCodes = await evaluate(`[...document.querySelectorAll('.overlay .cont-pick .cont-code')].map(e => e.textContent.trim())`);
    assert(pickerCodes.join(',') === '5,6', 'поиск «гастро»: ' + JSON.stringify(pickerCodes));
    await setValue('.overlay .cont-picker-top input.search', '');
    await clickByText('.overlay .cont-types-picker .chip', 'банка');
    pickerCodes = await evaluate(`[...document.querySelectorAll('.overlay .cont-pick .cont-code')].map(e => e.textContent.trim())`);
    assert(pickerCodes.every(c => ['1', '2', '3', '4', '7', '17'].includes(c)), 'фильтр «банка»: ' + JSON.stringify(pickerCodes));
    await clickByText('.overlay .cont-types-picker .chip', 'Все');
    await shot('02-container-picker.png');

    // Берём банку №3 (320 г)
    await clickCode('3');
    await waitFor('document.querySelector(".screen .inv-gross")', 10000, 'поле брутто');
    s = await readScreen();
    assert(/банка №3/.test(s.containerPick), 'выбрана банка №3: ' + s.containerPick);
    assert(/320 г/.test(s.containerPick), 'вес банки 320: ' + s.containerPick);
    await setValue('.screen .inv-gross', '450');
    s = await readScreen();
    assert(/Итого: 130 г/.test(norm(s.total)), '450 − 320 = 130: ' + norm(s.total));
    assert(/450 г − 320 г \(банка №3\) = 130 г/.test(norm(s.total)),
      'строка с вычетом: ' + norm(s.total));

    // Вторая банка №7 (290 г): 400 → 110, итог 240 по двум партиям
    await clickByText('.screen .inv-add-party', 'Добавить ёмкость');
    s = await readScreen();
    assert(s.parties.some(p => /№3.*130/.test(p)), 'партия №3 в списке: ' + JSON.stringify(s.parties));
    await clickByText('.screen .inv-container-pick', 'Выбрать ёмкость');
    await waitFor('document.querySelector(".overlay .cont-pick")', 15000, 'список ёмкостей снова');
    const pickerText2 = await evaluate('(document.querySelector(".overlay .sheet") || {}).innerText || ""');
    assert(/Для этой позиции/i.test(pickerText2), 'ёмкость №3 — в разделе «Для этой позиции»: ' + norm(pickerText2).slice(0, 200));
    await clickCode('7');
    await waitFor('document.querySelector(".screen .inv-gross")', 10000, 'поле брутто 2');
    await setValue('.screen .inv-gross', '400');
    s = await readScreen();
    assert(/Итого: 240 г/.test(norm(s.total)), '130 + 110 = 240: ' + norm(s.total));
    assert(/400 г − 290 г \(банка №7\) = 110 г/.test(norm(s.total)), 'вторая строка: ' + norm(s.total));
    await evaluate(`(() => {
      const el = document.querySelector('.screen .total');
      if (el) el.scrollIntoView({ block: 'center' });
      return true;
    })()`);
    await sleep(250);
    await shot('03-container-count.png');
    await clickByText('.screen .inv-add-party', 'Добавить ёмкость');
    s = await readScreen();
    assert(s.parties.length === 2, 'две партии: ' + JSON.stringify(s.parties));
    assert(/Всего: 240 г/.test(norm(s.body)), 'итог партий 240: ' + norm(s.body).slice(-200));

    await clickByText('button', 'Сохранить');
    await waitFor('document.querySelector(".screen input.search")', 15000, 'возврат после ёмкостей');
    recs = await allRecs();
    rec = recs.find(x => x.type === 'inventory' && x.item === 'Чай чёрный листовой' && x.mode === 'ёмкость');
    assert(rec, 'запись «ёмкость» есть');
    assert(rec.parties && rec.parties.length === 2, 'две партии в записи: ' + JSON.stringify(rec.parties));
    assert(rec.parties[0].container === '3' && rec.parties[1].container === '7',
      'коды ёмкостей: ' + JSON.stringify(rec.parties.map(p => p.container)));
    assert(rec.parties[0].net === 130 && rec.parties[1].net === 110,
      'нетто партий: ' + JSON.stringify(rec.parties.map(p => p.net)));

    // =================================================================
    //  3. Ёмкость без веса: предупреждение, ноль не подставляем, «Россыпь»
    // =================================================================
    await openTea();
    await clickByText('.screen .inv-modes .chip', 'В ёмкости');
    await clickByText('.screen .inv-container-pick', 'Выбрать ёмкость');
    await waitFor('document.querySelector(".overlay .cont-pick")', 15000, 'список для без веса');
    await clickCode('9');
    await waitFor('document.querySelector(".screen .inv-gross")', 10000, 'поле брутто 9');
    s = await readScreen();
    assert(/не задан вес/.test(norm(s.body)), 'предупреждение про вес: ' + norm(s.body).slice(0, 300));
    assert(/Вес ёмкости не задан/.test(norm(s.total)), 'режим не считает: ' + norm(s.total));
    await evaluate(`(() => {
      const el = document.querySelector('.screen .inv-container-noweight') || document.querySelector('.screen .total');
      if (el) el.scrollIntoView({ block: 'center' });
      return true;
    })()`);
    await sleep(250);
    await shot('04-no-weight.png');
    await setValue('.screen .inv-gross', '450');
    s = await readScreen();
    assert(!/Итого: 130/.test(norm(s.total)), 'вычитание не подставлено');
    await clickByText('.screen button', 'Считать «Россыпью»');
    s = await readScreen();
    assert(s.modeChips.find(c => c.on && c.text === 'Россыпью'), 'перешли в «Россыпью»');
    await setValue('.screen .inv-open', '300');
    s = await readScreen();
    assert(/Итого: 300 г/.test(norm(s.total)), 'россыпь 300 г: ' + norm(s.total));
    await clickByText('button', 'Сохранить');
    await waitFor('document.querySelector(".screen input.search")', 15000, 'возврат после россыпи');
    recs = await allRecs();
    rec = recs.find(x => x.type === 'inventory' && x.item === 'Чай чёрный листовой' && x.mode === 'россыпь');
    assert(rec && rec.openMl === 300, 'запись «россыпь» 300 г: ' + JSON.stringify(rec));

    // =================================================================
    //  4. Быстрое добавление ёмкости из подсчёта
    // =================================================================
    await openTea();
    await clickByText('.screen .inv-modes .chip', 'В ёмкости');
    await clickByText('.screen .inv-container-new', '+ Новая ёмкость');
    await waitFor('document.querySelector(".overlay .cont-quick")', 10000, 'форма новой ёмкости');
    const autoCode = await evaluate('document.querySelector(".overlay .cont-code-input").value');
    assert(autoCode === '21', 'следующий номер подставлен (21, максимум 20): ' + autoCode);
    await setValue('.overlay .cont-type-input', 'банка');
    await setValue('.overlay .cont-weight-input', '250');
    await shot('05-quick-add.png');
    await clickByText('.overlay .cont-quick button', 'Сохранить и выбрать');
    await waitFor('document.querySelector(".screen .inv-gross")', 10000, 'после сохранения ёмкости');
    s = await readScreen();
    assert(/№21/.test(s.containerPick) && /250 г/.test(s.containerPick),
      'новая ёмкость сразу выбрана: ' + s.containerPick);
    await setValue('.screen .inv-gross', '400');
    s = await readScreen();
    assert(/Итого: 150 г/.test(norm(s.total)), '400 − 250 = 150: ' + norm(s.total));
    await clickByText('button', 'Сохранить');
    await waitFor('document.querySelector(".screen input.search")', 15000, 'возврат после новой ёмкости');
    recs = await allRecs();
    const contRec = recs.find(x => x.type === 'container' && x.code === '21');
    assert(contRec, 'запись «ёмкость» в очереди/истории: ' + JSON.stringify(recs.filter(x => x.type === 'container')));
    assert(contRec.weightG === 250 && contRec.containerType === 'банка', 'поля ёмкости: ' + JSON.stringify(contRec));
    rec = recs.find(x => x.type === 'inventory' && x.item === 'Чай чёрный листовой' && x.mode === 'ёмкость' &&
      (x.parties || []).some(p => p.container === '21'));
    assert(rec, 'подсчёт с новой ёмкостью сохранён: ' + JSON.stringify(recs.filter(x => x.mode === 'ёмкость').slice(-2)));

    // =================================================================
    //  5. Реестр: дубли, выключенные, этикетка с крупным номером
    // =================================================================
    await waitFor(`[...document.querySelectorAll('.screen button')].some(b => b.textContent.includes('Ёмкости'))`,
      15000, 'кнопка реестра ёмкостей');
    await clickByText('.screen button', 'Ёмкости · реестр и этикетки');
    await waitFor('document.querySelector(".screen .cont-row")', 15000, 'реестр ёмкостей');
    const reg = await evaluate(`(() => ({
      codes: [...document.querySelectorAll('.screen .cont-row .cont-code')].map(e => e.textContent.trim()),
      dup: [...document.querySelectorAll('.screen .cont-row.cont-dup .cont-code')].map(e => e.textContent.trim()),
      off: [...document.querySelectorAll('.screen .cont-row.cont-off .cont-code')].map(e => e.textContent.trim()),
      note: [...document.querySelectorAll('.screen .cont-note')].map(e => e.textContent.trim()),
    }))()`);
    assert(reg.codes.includes('17'), 'реестр показывает ёмкости: ' + JSON.stringify(reg.codes));
    assert(reg.dup.includes('3'), 'дубль кода 3 подсвечен: ' + JSON.stringify(reg));
    assert(reg.note.some(n => /Номер повторяется/.test(n)), 'пояснение про дубли: ' + JSON.stringify(reg.note));
    assert(reg.off.length === 0, 'выключенная ёмкость скрыта: ' + JSON.stringify(reg.off));
    await evaluate('window.scrollTo(0, 300); true');
    await sleep(250);
    await shot('06-containers-registry.png');
    await clickByText('.screen button', 'Показать выключенные');
    await waitFor(`[...document.querySelectorAll('.screen .cont-row.cont-off')].length > 0`, 10000, 'выключенные видны');
    const offCode = await evaluate(`[...document.querySelectorAll('.screen .cont-row.cont-off .cont-code')].map(e => e.textContent.trim())`);
    assert(offCode.includes('20'), 'выключенная №20 показана: ' + JSON.stringify(offCode));

    // Этикетка: 240×160 и крупный номер
    await evaluate(`(() => {
      const row = [...document.querySelectorAll('.screen .cont-row')]
        .find(r => ((r.querySelector('.cont-code') || {}).textContent || '').trim() === '3');
      if (!row) return false;
      row.querySelector('.cont-label-btn').click();
      return true;
    })()`);
    await waitFor('document.querySelector(".overlay .cont-label-sheet .label-preview")', 10000, 'этикетка ёмкости');
    await waitFor('document.querySelector(".overlay .label-preview").naturalWidth === 240', 10000, 'картинка 240');
    const labelInfo = await evaluate(`(() => {
      const img = document.querySelector('.overlay .label-preview');
      const c = document.createElement('canvas');
      c.width = 240; c.height = 160;
      const x = c.getContext('2d');
      x.drawImage(img, 0, 0);
      const d = x.getImageData(0, 0, 240, 120).data;
      let minY = 999, maxY = -1, minX = 999, maxX = -1, dark = 0;
      for (let yy = 0; yy < 120; yy++) {
        for (let xx = 0; xx < 240; xx++) {
          const i = (yy * 240 + xx) * 4;
          if (d[i] < 128) {
            dark++;
            if (yy < minY) minY = yy;
            if (yy > maxY) maxY = yy;
            if (xx < minX) minX = xx;
            if (xx > maxX) maxX = xx;
          }
        }
      }
      return { w: img.naturalWidth, h: img.naturalHeight, dark, minY, maxY, minX, maxX };
    })()`);
    assert(labelInfo.w === 240 && labelInfo.h === 160, 'этикетка 240×160: ' + JSON.stringify(labelInfo));
    assert(labelInfo.dark > 500, 'номер напечатан: ' + JSON.stringify(labelInfo));
    const numberHeight = labelInfo.maxY - labelInfo.minY;
    assert(numberHeight > 55, 'номер крупный (высота > 55 px): ' + numberHeight + ' ' + JSON.stringify(labelInfo));
    assert(labelInfo.maxX - labelInfo.minX > 20, 'номер широкий: ' + JSON.stringify(labelInfo));
    await shot('07-container-label.png');
    const labelBtns = await evaluate(`[...document.querySelectorAll('.overlay .label-btns button')].map(b => b.textContent.trim())`);
    assert(labelBtns.includes('Сохранить PNG') && labelBtns.includes('Сохранить JPG'),
      'кнопки сохранения на месте: ' + JSON.stringify(labelBtns));

    // Прежний шаблон этикетки не сломан — проверяем сам генератор.
    const labelsOk = await evaluate(`import('./js/label.js').then(m => {
      const a = m.buildLabel({ name: 'Заготовка Морса', madeAt: new Date(2026, 11, 10, 12, 0), hours: 48 });
      const b = m.buildContainerLabel({ code: '17', type: 'банка', name: 'Банка большая 1 л' });
      return { old: [a.canvas.width, a.canvas.height], cont: [b.canvas.width, b.canvas.height], num: b.numberSize };
    })`);
    assert(labelsOk.old.join('x') === '240x160', 'прежняя этикетка 240×160: ' + JSON.stringify(labelsOk));
    assert(labelsOk.cont.join('x') === '240x160', 'этикетка ёмкости 240×160: ' + JSON.stringify(labelsOk));
    assert(labelsOk.num > 40, 'кегль номера крупный: ' + labelsOk.num);

    // =================================================================
    //  6. Лист «Ёмкости (банки, гастро)» (макет по проверенной схеме)
    // =================================================================
    const sheetHtml = (title, headers, rows, widths) => `<!doctype html><meta charset="utf-8">
      <style>
        body { margin: 0; padding: 10px; background: #fff; font: 13px Arial, sans-serif; }
        .bar { background: #0f9d58; color: #fff; padding: 8px 12px; font-weight: 700; margin: -10px -10px 10px; }
        table { border-collapse: collapse; }
        th, td { border: 1px solid #dadce0; padding: 4px 8px; white-space: nowrap; text-align: left; vertical-align: top; }
        th { background: #f1f3f4; color: #444; font-weight: 600; }
        td.num { text-align: right; font-variant-numeric: tabular-nums; }
        td.on { color: #137333; font-weight: 600; }
        td.off { color: #b3261e; }
        td.dup { background: #fce8e6; }
        td.empty { background: #fff2cc; }
        .note { color: #666; margin: 8px 0 0; font-size: 12px; }
      </style>
      <div class="bar">${title}</div>
      <table><thead><tr>${headers.map((h, i) => `<th style="min-width:${widths[i] || 60}px">${h}</th>`).join('')}</tr></thead>
      <tbody>${rows.map(r => `<tr>${r.map(c => c).join('')}</tr>`).join('')}</tbody></table>
      <p class="note">Макет по схеме, которую создаёт setupContainers(): лист «Ёмкости (банки, гастро)».</p>`;
    const td = (v, cls) => `<td${cls ? ` class="${cls}"` : ''}>${v}</td>`;

    const contRows = [
      [td('1'), td('Банка стекло 0,5 с крышкой'), td('банка'), td('320', 'num'), td('500', 'num'), td(''), td(''), td('да', 'on')],
      [td('3'), td('Банка стекло 0,5 с крышкой'), td('банка'), td('320', 'num'), td('500', 'num'), td(''), td(''), td('да', 'on')],
      [td('7'), td('Банка стекло 0,3'), td('банка'), td('290', 'num'), td('300', 'num'), td(''), td(''), td('да', 'on')],
      [td('9'), td('Пакет заводской чай'), td('пакет'), td('', 'empty'), td('', 'num'), td(''), td('вес не задан'), td('да', 'on')],
      [td('3'), td('Дубль кода'), td('банка'), td('999', 'num'), td('500', 'num'), td(''), td('код повторяется', 'dup'), td('да', 'on')],
      [td('20'), td('Банка выключенная'), td('банка'), td('300', 'num'), td('500', 'num'), td(''), td(''), td('нет', 'off')],
    ];
    const html = sheetHtml('Ёмкости (банки, гастро)',
      ['код', 'название', 'тип', 'вес_г', 'объём_мл', 'фото', 'заметка', 'активен'],
      contRows, [50, 220, 100, 70, 80, 60, 150, 80]);
    await send('Emulation.setDeviceMetricsOverride', {
      width: 1100, height: 700, deviceScaleFactor: 1, mobile: false,
    });
    await send('Page.navigate', { url: 'about:blank' });
    await sleep(150);
    await evaluate(`document.open(); document.write(${JSON.stringify(html)}); document.close(); true`);
    await sleep(250);
    await shot('08-sheet-containers.png');

    const errs = await evaluate('window.__errs || []');
    assert(errs.length === 0, 'ошибок JS нет: ' + JSON.stringify(errs));
    console.log('\nВсе проверки ёмкостей в приложении пройдены.');
  } finally {
    try { demo.kill(); } catch (e) { /* уже */ }
    try { proc.kill(); } catch (e) { /* уже */ }
    try { ws.close(); } catch (e) { /* уже */ }
    try { fs.rmSync(profile, { recursive: true, force: true }); } catch (e) { /* профиль */ }
  }
}

main().catch(e => { console.error(e && e.stack || e); process.exit(1); });
