// =====================================================================
//  СКРИНШОТЫ И ПРОВЕРКА: ПЛОТНОСТЬ ПО ДВУМ ВЕСАМ (ЛИСТ «ТАРА»)
//
//  Поднимает демо-сервер и настоящий Chrome в headless-режиме (375×812),
//  проходит путь бармена и проверяет ровно то, что просил владелец:
//    * на экране «По весу» видно, какая тара и откуда плотность:
//      «тара 402 г (0,7 л) · плотность 0,937 (расчётная: 1058 − 402 на 700 мл)»;
//    * 1240 г при таре 402 г и ρ 0,937 → 894 мл;
//    * переключение объёма на 0,5 л подставляет тару 380 г и ρ 0,94;
//    * 通用-строка (пустой объём) работает, если точного объёма нет;
//    * нет строки для объёма — поле веса выключено, подсказка про 0,7 л;
//    * если веса перепутаны (F = 2800), плотность не применяется,
//      поле веса выключено и показано предупреждение, а не 3,4 г/мл.
//
//  Скриншоты кладутся в docs/tara/:
//    04-app-weight-calc.png     — строка «плотность … (расчётная)»
//    05-app-weight-warning.png  — предупреждение о мусорных весах
//
//  Запуск: node tools/screenshot-tara-density.mjs
//  Требует установленный Chrome (CHROME_PATH, по умолчанию стандартный путь).
// =====================================================================

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'docs', 'tara');
const DEMO_PORT = Number(process.env.DEMO_PORT || 8802);
const DEMO = 'http://127.0.0.1:' + DEMO_PORT;
const PORT = Number(process.env.CDP_PORT || 9338);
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
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'tara-density-chrome-'));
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
    await sleep(400);
  };
  const readScreen = () => evaluate(`(() => ({
    title: ((document.querySelector('.screen h1') || {}).textContent || '').trim(),
    total: ((document.querySelector('.screen .total') || {}).textContent || ''),
    weightInfo: ((document.querySelector('.screen .inv-weight-info') || {}).textContent || ''),
    hint: ((document.querySelector('.screen .inv-weight-hint') || {}).textContent || ''),
    weightDisabled: (() => { const i = document.querySelector('.screen .inv-weight'); return i ? i.disabled : null; })(),
    body: (document.querySelector('.screen') || {}).innerText || '',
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
  const openWeight = async query => {
    await clickByText('.tile', 'Инвентаризация');
    await waitFor('document.querySelector(".screen input.search")', 15000, 'поиск инвентаризации');
    await setValue('.screen input.search', query);
    await waitFor(`[...document.querySelectorAll('.screen .row')].some(r => r.textContent.toLowerCase().includes(${JSON.stringify(query)}))`,
      15000, 'результат поиска «' + query + '»');
    await clickByText('.screen .row', query);
    await waitFor('document.querySelector(".screen h1") && document.querySelector(".screen h1").textContent.toLowerCase().includes(' +
      JSON.stringify(query) + ')', 15000, 'карточка позиции');
    await clickByText('.screen .chip', 'По весу');
    await waitFor('document.querySelector(".screen .inv-weight")', 15000, 'поле веса');
    return readScreen();
  };

  try {
    await send('Storage.clearDataForOrigin', { origin: DEMO, storageTypes: 'all' });
    await goto(DEMO + '/');
    await login();

    // ---- 1. Расчётная плотность: (1058 − 402) / 700 = 0,937; 1240 г → 894 мл
    let s = await openWeight('бурбон расчётный');
    assert(norm(s.title).toLowerCase().includes('бурбон расчётный'), 'открылась карточка: ' + s.title);
    assert(!s.weightDisabled, 'поле веса активно — плотность есть');
    await setValue('.screen .inv-weight', '1240');
    s = await readScreen();
    const line = norm(s.weightInfo);
    assert(line.includes('тара 402 г (0,7 л)'), 'тара и объём в строке: ' + line);
    assert(line.includes('плотность 0,937'), 'плотность 0,937 в строке: ' + line);
    assert(line.includes('(расчётная: 1058 − 402 на 700 мл)'), 'источник и формула в строке: ' + line);
    assert(norm(s.total).includes('894'), '1240 г → 894 мл: ' + norm(s.total));
    await shot('04-app-weight-calc.png');

    // Переключили объём на 0,5 л — тара и плотность сразу другие.
    await clickByText('.screen .inv-volume .chip', '0,5 л');
    s = await readScreen();
    assert(norm(s.weightInfo).includes('тара 380 г (0,5 л)'), 'тара 0,5 л: ' + norm(s.weightInfo));
    assert(norm(s.weightInfo).includes('плотность 0,94'), 'ρ 0,5 л: ' + norm(s.weightInfo));
    // 1240 г при таре 380 и ρ 0,94 → 915 мл (было 894 при 0,7 л).
    assert(norm(s.total).includes('915'), '0,5 л: 1240 г → 915 мл: ' + norm(s.total));
    // Возвращаем 0,7 л, чтобы подпись на снимке была про 700 мл.
    await clickByText('.screen .inv-volume .chip', '0,7 л');
    s = await readScreen();
    assert(norm(s.weightInfo).includes('тара 402 г (0,7 л)'), 'обратно 0,7 л: ' + norm(s.weightInfo));

    // ---- 2. Ручная D перекрывает расчёт: у «Джин Монки 47» D = 0,937
    await clickByText('.screen .back', '');
    await waitFor('document.querySelector(".screen input.search")', 15000, 'поиск инвентаризации');
    await setValue('.screen input.search', 'джин монки');
    await waitFor('[...document.querySelectorAll(".screen .row")].some(r => r.textContent.includes("Джин Монки 47"))',
      15000, 'результат «Джин Монки 47»');
    await clickByText('.screen .row', 'Джин Монки 47');
    await waitFor('document.querySelector(".screen h1") && document.querySelector(".screen h1").textContent.includes("Джин Монки 47")',
      15000, 'карточка «Джин Монки 47»');
    await clickByText('.screen .chip', 'По весу');
    await waitFor('document.querySelector(".screen .inv-weight")', 15000, 'поле веса');
    await setValue('.screen .inv-weight', '1240');
    s = await readScreen();
    assert(norm(s.weightInfo).includes('(ручная)'), 'ручная плотность подписана: ' + norm(s.weightInfo));

    // ---- 3. 通用-строка (пустой объём): тара 430 г для любого объёма
    await clickByText('.screen .back', '');
    await waitFor('document.querySelector(".screen input.search")', 15000, 'поиск инвентаризации');
    await setValue('.screen input.search', 'виски общий');
    await waitFor('[...document.querySelectorAll(".screen .row")].some(r => r.textContent.includes("Виски Общий"))',
      15000, 'результат «Виски Общий»');
    await clickByText('.screen .row', 'Виски Общий');
    await waitFor('document.querySelector(".screen h1") && document.querySelector(".screen h1").textContent.includes("Виски Общий")',
      15000, 'карточка «Виски Общий»');
    await clickByText('.screen .chip', 'По весу');
    await waitFor('document.querySelector(".screen .inv-weight")', 15000, 'поле веса');
    s = await readScreen();
    assert(norm(s.weightInfo).includes('тара 430 г (любой объём)'), '通用-строка в подписи: ' + norm(s.weightInfo));
    // Объём один (0,7 из Описи) — кнопок нет,通用-строка не стала кнопкой.
    assert(norm(s.body).includes('Объём: 0,7 л'), 'один объём подписан без кнопок: ' + norm(s.body).slice(0, 200));
    assert(!norm(s.body).includes('любой объём л'), '通用 не превратилась в кнопку');

    // ---- 4. Нет строки для 0,7 л: режим веса выключен, подсказка про объём
    await clickByText('.screen .back', '');
    await waitFor('document.querySelector(".screen input.search")', 15000, 'поиск инвентаризации');
    await setValue('.screen input.search', 'виски только 0,5');
    await waitFor('[...document.querySelectorAll(".screen .row")].some(r => r.textContent.includes("Виски Только"))',
      15000, 'результат «Виски Только 0,5»');
    await clickByText('.screen .row', 'Виски Только');
    await waitFor('document.querySelector(".screen h1") && document.querySelector(".screen h1").textContent.includes("Виски Только")',
      15000, 'карточка «Виски Только 0,5»');
    await clickByText('.screen .chip', 'По весу');
    await waitFor('document.querySelector(".screen .inv-weight")', 15000, 'поле веса');
    s = await readScreen();
    assert(s.weightDisabled, 'для 0,7 л поле веса выключено');
    assert(norm(s.hint).includes('нет данных о таре для 0,7 л'), 'подсказка про 0,7 л: ' + norm(s.hint));
    // Выбрали 0,5 л — появилась строка 380 г, поле включилось.
    await clickByText('.screen .inv-volume .chip', '0,5 л');
    s = await readScreen();
    assert(!s.weightDisabled, 'для 0,5 л поле веса активно');
    assert(norm(s.weightInfo).includes('тара 380 г (0,5 л)'), 'тара 0,5 л: ' + norm(s.weightInfo));

    // ---- 5. F пуста, C есть → справочная: «Вино Розовое Прованс», тара 380 г
    await clickByText('.screen .back', '');
    await waitFor('document.querySelector(".screen input.search")', 15000, 'поиск инвентаризации');
    await setValue('.screen input.search', 'вино розовое');
    await waitFor('[...document.querySelectorAll(".screen .row")].some(r => r.textContent.includes("Вино Розовое"))',
      15000, 'результат «Вино Розовое»');
    await clickByText('.screen .row', 'Вино Розовое');
    await waitFor('document.querySelector(".screen h1") && document.querySelector(".screen h1").textContent.includes("Вино Розовое")',
      15000, 'карточка «Вино Розовое»');
    await clickByText('.screen .chip', 'По весу');
    await waitFor('document.querySelector(".screen .inv-weight")', 15000, 'поле веса');
    await setValue('.screen .inv-weight', '1000');
    s = await readScreen();
    assert(norm(s.weightInfo).includes('0,99'), 'справочная плотность вина 0,99: ' + norm(s.weightInfo));
    assert(norm(s.weightInfo).includes('(справочная)'), 'справочная подписана: ' + norm(s.weightInfo));

    // ---- 4. Перепутанные веса: F = 2800 → 3,426 г/мл — не применяем
    await clickByText('.screen .back', '');
    await waitFor('document.querySelector(".screen input.search")', 15000, 'поиск инвентаризации');
    await setValue('.screen input.search', 'бурбон перепутано');
    await clickByText('.screen .row', 'бурбон перепутано');
    await waitFor('document.querySelector(".screen h1") && document.querySelector(".screen h1").textContent.toLowerCase().includes("бурбон перепутано")',
      15000, 'карточка с мусорными весами');
    await clickByText('.screen .chip', 'По весу');
    await waitFor('document.querySelector(".screen .inv-weight")', 15000, 'поле веса');
    s = await readScreen();
    assert(s.weightDisabled, 'поле веса выключено: плотность не применяется');
    assert(norm(s.hint).includes('вне разумных пределов'), 'видно предупреждение: ' + norm(s.hint));
    assert(norm(s.hint).includes('проверьте веса'), 'предупреждение просит проверить веса: ' + norm(s.hint));
    assert(!norm(s.body).includes('3,4'), 'плотность 3,4 нигде не показывается');
    await shot('05-app-weight-warning.png');

    assert((s.errs || []).length === 0, 'ошибок JS нет: ' + JSON.stringify(s.errs));
    console.log('\nВсе проверки плотности по двум весам пройдены.');
  } finally {
    try { demo.kill(); } catch (e) { /* уже */ }
    try { proc.kill(); } catch (e) { /* уже */ }
    try { ws.close(); } catch (e) { /* уже */ }
    try { fs.rmSync(profile, { recursive: true, force: true }); } catch (e) { /* профиль */ }
  }
}

main().catch(e => { console.error(e && e.stack || e); process.exit(1); });
