// =====================================================================
//  ОБЪЁМЫ В ПОДСЧЁТЕ — ТОЛЬКО ИЗ ДАННЫХ
//
//  Проверяет на демо-сервере и настоящем Chrome (375×812):
//    * «Джим Бим» (1 л и 0,75 в «Таре») — ровно две кнопки,
//      без 0,2; выбор 0,75 даёт тару из строки 750;
//    * «Виски Без Объёма» — переключателя нет, «объём не задан»,
//      режимов «Бутылками» и «По весу» нет;
//    * «Виски Пять Объёмов» — 4 кнопки + «ещё», по «ещё» — полный список;
//    *通用-строка (пустой B) не превращается в кнопку «любой объём»/0.
//
//  Скриншоты: docs/tara/12-app-two-volumes.png,
//             13-app-no-volume.png, 14-app-more-volumes.png.
//  Запуск: node tools/test-inventory-volumes.mjs
// =====================================================================

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'docs', 'tara');
const DEMO_PORT = Number(process.env.DEMO_PORT || 8805);
const DEMO = 'http://127.0.0.1:' + DEMO_PORT;
const PORT = Number(process.env.CDP_PORT || 9341);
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
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'volumes-chrome-'));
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
    console.log('✓ docs/tara/' + name);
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
    volChips: [...document.querySelectorAll('.screen .inv-volume .chip')].map(c => ({
      text: (c.textContent || '').trim(), on: c.classList.contains('on'),
    })),
    modeChips: [...document.querySelectorAll('.screen .inv-modes .chip')].map(c => (c.textContent || '').trim()),
    hint: [...document.querySelectorAll('.screen .hint, .screen .inv-volume-hint, .screen .inv-no-volume, .screen .inv-default-tare, .screen .inv-tare-hint')]
      .map(e => (e.textContent || '').trim()).join(' | '),
    weightInfo: ((document.querySelector('.screen .inv-weight-info') || {}).textContent || ''),
    weightDisabled: !!((document.querySelector('.screen .inv-weight') || {}).disabled),
    total: ((document.querySelector('.screen .total') || {}).textContent || ''),
    body: (document.querySelector('.screen') || {}).innerText || '',
    weightInput: !!document.querySelector('.screen .inv-weight'),
    errs: window.__errs || [],
  }))()`);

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
  const openItem = async query => {
    await setValue('.screen input.search', query);
    await waitFor(`[...document.querySelectorAll('.screen .row')].some(r => r.textContent.toLowerCase().includes(${JSON.stringify(query)}))`,
      15000, 'результат «' + query + '»');
    await clickByText('.screen .row', query);
    await waitFor('document.querySelector(".screen h1")', 15000, 'карточка');
  };

  try {
    await send('Storage.clearDataForOrigin', { origin: DEMO, storageTypes: 'all' });
    await goto(DEMO + '/');
    await login();
    await openInventory();

    // ---- 1. Ровно 1 л и 0,75 — две кнопки, своя тара на каждом
    await openItem('джим бим');
    let s = await readScreen();
    const texts = s.volChips.map(c => c.text);
    assert(texts.length === 2, 'ровно две кнопки объёма: ' + JSON.stringify(texts));
    assert(texts[0] === '1 л' && texts[1] === '0,75 л', '1 л и 0,75 л: ' + JSON.stringify(texts));
    assert(!texts.some(t => t.includes('0,2')), '0,2 не показывается: ' + JSON.stringify(texts));
    assert(s.volChips.find(c => c.on && c.text === '1 л'), 'по умолчанию 1 л');

    await clickByText('.screen .inv-modes .chip', 'По весу');
    s = await readScreen();
    assert(norm(s.weightInfo).includes('тара 520 г (1 л)'), 'тара 1 л: ' + norm(s.weightInfo));
    assert(norm(s.hint).includes('Вес пустой бутылки — в листе «Тара бутылок»'),
      'подсказка, где вес пустой бутылки: ' + norm(s.hint));
    await clickByText('.screen .inv-volume .chip', '0,75 л');
    s = await readScreen();
    assert(norm(s.weightInfo).includes('тара 430 г (0,75 л)'), 'тара 0,75: ' + norm(s.weightInfo));
    assert(norm(s.weightInfo).includes('плотность 0,94'), 'ρ 0,75: ' + norm(s.weightInfo));
    await shot('12-app-two-volumes.png');
    await shot('20-app-tare-hint.png');

    // ---- 1б. Живой кейс владельца: в строке 0,75 л перепутаны C и F.
    // Тара — 489 (меньшее), ρ (1170 − 489) / 750 = 0,908; вес 1170 → 750 мл.
    await clickByText('.screen .back', '');
    await waitFor('document.querySelector(".screen input.search")', 15000, 'поиск инвентаризации');
    await openItem('джим бим перепутано');
    s = await readScreen();
    assert(s.volChips.map(c => c.text).join('|') === '1 л|0,75 л',
      'кнопки живого кейса: ' + JSON.stringify(s.volChips.map(c => c.text)));
    await clickByText('.screen .inv-modes .chip', 'По весу');
    await clickByText('.screen .inv-volume .chip', '0,75 л');
    s = await readScreen();
    assert(norm(s.weightInfo).includes('тара 489 г (0,75 л)'),
      'перепутанные веса: тара 489, а не 1170: ' + norm(s.weightInfo));
    assert(norm(s.weightInfo).includes('плотность 0,908'), 'ρ 0,908: ' + norm(s.weightInfo));
    assert(norm(s.hint).includes('перепутаны местами'), 'предупреждение о перепутанных C/F: ' + norm(s.hint));
    await setValue('.screen .inv-weight', '1170');
    s = await readScreen();
    assert(norm(s.total).startsWith('Итого: 750'), '1170 г → 750 мл: ' + norm(s.total));
    await shot('15-app-075-swapped.png');

    // ---- 1в.通用-строка: для 1 л своей строки нет — явно «тара по умолчанию»
    await clickByText('.screen .back', '');
    await waitFor('document.querySelector(".screen input.search")', 15000, 'поиск инвентаризации');
    await openItem('виски форматы');
    s = await readScreen();
    assert(s.volChips.map(c => c.text).join('|') === '1 л|0,75 л',
      'форматы объёма склеены в один: ' + JSON.stringify(s.volChips.map(c => c.text)));
    await clickByText('.screen .inv-modes .chip', 'По весу');
    s = await readScreen();
    assert(norm(s.weightInfo).includes('тара по умолчанию: 400 г'),
      '通用-строка подписана: ' + norm(s.weightInfo));
    assert(norm(s.hint).includes('Для 1 л своей строки в «Тара бутылок» нет'),
      'подсказка про тару по умолчанию: ' + norm(s.hint));
    await shot('16-app-default-tare.png');
    await clickByText('.screen .inv-volume .chip', '0,75 л');
    s = await readScreen();
    assert(norm(s.weightInfo).includes('тара 430 г (0,75 л)'),
      '0,75 из «0,75 л»/«750 мл»/749,9: ' + norm(s.weightInfo));
    assert(norm(s.weightInfo).includes('плотность 0,94'), 'ρ 0,75: ' + norm(s.weightInfo));
    assert(!norm(s.hint).includes('своей строки в «Тара бутылок» нет'),
      'для 0,75 своя строка — подсказка про умолчание не нужна: ' + norm(s.hint));

    // ---- 1г. В «Таре» только 1 л,通用 нет: на 0,75 вес выключен, чужая тара не берётся
    await clickByText('.screen .back', '');
    await waitFor('document.querySelector(".screen input.search")', 15000, 'поиск инвентаризации');
    await openItem('виски только 1л');
    s = await readScreen();
    assert(s.volChips.map(c => c.text).join('|') === '1 л|0,75 л',
      'кнопки 1 л и 0,75: ' + JSON.stringify(s.volChips.map(c => c.text)));
    assert(s.volChips.find(c => c.on && c.text === '0,75 л'), 'по умолчанию 0,75 л');
    await clickByText('.screen .inv-modes .chip', 'По весу');
    s = await readScreen();
    assert(s.weightDisabled, 'поле веса неактивно для 0,75');
    assert(norm(s.hint).includes('нет данных о таре для 0,75 л'),
      'подсказка «нет данных для 0,75 л»: ' + norm(s.hint));
    assert(!norm(s.weightInfo).includes('520'), 'чужая тара 1 л не подставлена: ' + norm(s.weightInfo));
    await shot('17-app-no-tare-075.png');
    await clickByText('.screen .inv-volume .chip', '1 л');
    s = await readScreen();
    assert(!s.weightDisabled, 'на 1 л вес снова доступен');
    assert(norm(s.weightInfo).includes('тара 520 г (1 л)'), 'своя тара 1 л: ' + norm(s.weightInfo));

    // ---- 2. Объёмов нет вообще — нет переключателя и режимов объёма/веса
    await clickByText('.screen .back', '');
    await waitFor('document.querySelector(".screen input.search")', 15000, 'поиск инвентаризации');
    await openItem('виски без объёма');
    s = await readScreen();
    assert(s.volChips.length === 0, 'нет кнопок объёма: ' + JSON.stringify(s.volChips));
    assert(!s.modeChips.includes('Бутылками'), 'нет режима «Бутылками»: ' + JSON.stringify(s.modeChips));
    assert(!s.modeChips.includes('По весу'), 'нет режима «По весу»: ' + JSON.stringify(s.modeChips));
    assert(norm(s.body).includes('объём не задан'), 'написано «объём не задан»: ' + norm(s.body).slice(0, 200));
    assert(!s.weightInput, 'поля веса нет');
    await shot('13-app-no-volume.png');

    // ---- 3. Пять объёмов — 4 кнопки + «ещё», по «ещё» полный список
    await clickByText('.screen .back', '');
    await waitFor('document.querySelector(".screen input.search")', 15000, 'поиск инвентаризации');
    await openItem('виски пять объёмов');
    s = await readScreen();
    assert(s.volChips.length === 5, '4 объёма + «ещё»: ' + JSON.stringify(s.volChips.map(c => c.text)));
    assert(s.volChips[4].text === 'ещё', 'пятая кнопка — «ещё»');
    assert(s.volChips.slice(0, 4).map(c => c.text).join('|') === '1 л|0,75 л|0,7 л|0,5 л',
      'первые четыре по объёму: ' + JSON.stringify(s.volChips.map(c => c.text)));
    await clickByText('.screen .inv-volume .chip', 'ещё');
    s = await readScreen();
    assert(s.volChips.length === 6, 'полный список + «свернуть»: ' + JSON.stringify(s.volChips.map(c => c.text)));
    assert(s.volChips[5].text === 'свернуть', 'последняя кнопка — «свернуть»');
    await shot('14-app-more-volumes.png');

    // ---- 4.通用-строка (пустой B) не становится кнопкой объёма
    await clickByText('.screen .back', '');
    await waitFor('document.querySelector(".screen input.search")', 15000, 'поиск инвентаризации');
    await openItem('виски общий');
    s = await readScreen();
    assert(s.volChips.length === 0, 'один объём из Описи — без кнопок: ' + JSON.stringify(s.volChips));
    assert(norm(s.hint).includes('Объём: 0,7 л'), 'подпись одного объёма: ' + norm(s.hint));
    await clickByText('.screen .inv-modes .chip', 'По весу');
    s = await readScreen();
    assert(norm(s.weightInfo).includes('тара по умолчанию: 430 г'),
      '通用-строка используется, но не как кнопка: ' + norm(s.weightInfo));
    assert(norm(s.weightInfo).includes('в строке «Тара бутылок» объём не указан'),
      '通用-строка подписана как тара по умолчанию: ' + norm(s.weightInfo));

    assert((s.errs || []).length === 0, 'ошибок JS нет: ' + JSON.stringify(s.errs));
    console.log('\nВсе проверки объёмов пройдены.');
  } finally {
    try { demo.kill(); } catch (e) { /* уже */ }
    try { proc.kill(); } catch (e) { /* уже */ }
    try { ws.close(); } catch (e) { /* уже */ }
    try { fs.rmSync(profile, { recursive: true, force: true }); } catch (e) { /* профиль */ }
  }
}

main().catch(e => { console.error(e && e.stack || e); process.exit(1); });
