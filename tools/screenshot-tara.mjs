// =====================================================================
//  ЛИСТ «ТАРА»: СКРИНШОТЫ ЭКРАНА ПОДСЧЁТА
//
//  Показывает, что после заполнения листа «Тара» режим ввода по весу
//  включается только у позиций, у которых есть вес пустой тары:
//    1) «Виски Дюарс 15 лет Монарх» — вес 430 г из листа → чип «Весом» есть,
//       ввод веса 1240 г даёт остаток (1240 − 430) / 0,945 ≈ 857 мл;
//    2) «Ангостура» — веса в листе нет → чипа «Весом» нет, только «В мл».
//
//  Поднимает настоящий Chrome в headless, открывает демо-сервер
//  (tools/demo-server.mjs) в окне 375×812. Боевую таблицу не трогает.
//
//  Запуск: node tools/screenshot-tara.mjs
//  Требует уже запущенный demo-server на 127.0.0.1:8799.
// =====================================================================

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'docs', 'tara');
const DEMO = 'http://127.0.0.1:8799';
const PORT = 9336;
const CHROME = process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const VIEW = { width: 375, height: 812 };

const sleep = ms => new Promise(r => setTimeout(r, ms));
const assert = (cond, msg) => { if (!cond) throw new Error('ПРОВЕРКА НЕ ПРОЙДЕНА: ' + msg); };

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
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'tara-chrome-'));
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

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  const { proc, profile, wsUrl } = await launchChrome();
  const ws = new WebSocket(wsUrl);
  await new Promise((res, rej) => { ws.addEventListener('open', res); ws.addEventListener('error', rej); });
  const cdp = new CDP(ws);
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  const send = (method, params) => cdp.send(method, params, sessionId);

  await send('Page.enable');
  await send('Runtime.enable');
  await send('DOM.enable');
  await send('Emulation.setDeviceMetricsOverride', { width: VIEW.width, height: VIEW.height, deviceScaleFactor: 1, mobile: true });
  await send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });

  const evaluate = async (expression, awaitPromise = false) => {
    const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise });
    if (r.exceptionDetails) throw new Error('JS: ' + (r.exceptionDetails.text || '') + ' ' + (r.exceptionDetails.exception && r.exceptionDetails.exception.description || ''));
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
  const clickText = async (text, tag = 'button') => {
    const ok = await evaluate(`(() => {
      const el = [...document.querySelectorAll(${JSON.stringify(tag)})]
        .find(b => (b.textContent || '').trim().replace(/\\s+/g, ' ').includes(${JSON.stringify(text)}));
      if (!el) return false;
      el.scrollIntoView({ block: 'center' });
      el.click();
      return true;
    })()`);
    if (!ok) throw new Error('Не нашли кнопку «' + text + '»');
    await sleep(300);
  };
  const shot = async name => {
    const { data } = await send('Page.captureScreenshot', { format: 'png', fromSurface: true });
    fs.writeFileSync(path.join(OUT, name), Buffer.from(data, 'base64'));
    console.log('✓ ' + path.relative(ROOT, path.join(OUT, name)));
  };
  const goto = async url => {
    await send('Page.navigate', { url });
    await waitFor('document.readyState === "complete"', 20000, 'загрузка страницы');
    await sleep(500);
  };
  const chips = () => evaluate(`(() => [...document.querySelectorAll('.chips .chip')].map(b => (b.textContent || '').trim()))()`);

  const openItem = async (category, kind, name) => {
    // Каждый раз идём с главной: так не зависим от глубины стека экранов.
    await goto(DEMO + '/');
    await waitFor('[...document.querySelectorAll(".tile")].some(b => b.textContent.includes("Инвентаризация"))', 20000, 'главная');
    await clickText('Инвентаризация');
    await waitFor('[...document.querySelectorAll(".row")].some(b => b.textContent.includes("Алкоголь"))', 15000, 'категории');
    await clickText(category, '.row');
    await waitFor('document.querySelector(".search")', 10000, 'виды');
    if (kind) { await clickText(kind, '.row'); await waitFor('[...document.querySelectorAll(".row")].length > 0', 10000, 'позиции'); }
    await clickText(name, '.row');
    await waitFor('document.querySelector("input.qty.big")', 10000, 'экран ввода');
  };

  try {
    await goto(DEMO + '/');
    await waitFor('[...document.querySelectorAll("button.chip")].some(b => b.textContent.includes("Анна"))', 20000, 'вход');
    await clickText('Анна');
    await evaluate(`(() => { const pin = document.querySelector('input.pin'); pin.value = '1234'; pin.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
    await clickText('Войти');
    await waitFor('[...document.querySelectorAll(".tile")].some(b => b.textContent.includes("Инвентаризация"))', 20000, 'главная');

    // ---------- позиция со весом тары: режим «Весом» есть ----------
    await openItem('Алкоголь', 'Виски', 'Виски Дюарс 15 лет Монарх');
    let c = await chips();
    console.log('чипы у виски: ' + JSON.stringify(c));
    assert(c.some(x => x.includes('Весом')), 'у виски нет чипа «Весом» — вес тары не применился');
    await clickText('Весом', '.chip');
    // Первое поле — «полных бутылок», второе — вес/остаток. Заполняем второе.
    await evaluate(`(() => {
      const inputs = [...document.querySelectorAll('input.qty.big')];
      const inp = inputs[inputs.length - 1];
      inp.value = '1240';
      inp.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`);
    await sleep(400);
    const total = await evaluate(`(() => (document.querySelector('.total') || {}).textContent || '')()`);
    console.log('итог по весу 1240 г: ' + total);
    assert(/85[0-9]/.test(total), 'итог по весу посчитан неверно: ' + total);
    await shot('02-app-weight-on.png');

    // ---------- позиция без веса тары: режим «Весом» выключен ----------
    await openItem('Алкоголь', 'Аперитивы и биттеры', 'Ангостура');
    c = await chips();
    console.log('чипы у Ангостуры: ' + JSON.stringify(c));
    assert(!c.some(x => x.includes('Весом')), 'у Ангостуры есть чип «Весом», хотя веса тары нет');
    await shot('03-app-weight-off.png');

    // ---------- заготовка без объёма: тоже без «Весом» ----------
    await openItem('Заготовки (ПФ)', null, 'Негрони ПФ');
    c = await chips();
    console.log('чипы у ПФ: ' + JSON.stringify(c));
    assert(!c.some(x => x.includes('Весом')), 'у ПФ есть чип «Весом»');
    await shot('04-app-weight-off-pf.png');

    console.log('\nГотово: ' + fs.readdirSync(OUT).filter(f => f.endsWith('.png')).join(', '));
  } finally {
    try { proc.kill(); } catch (e) { /* уже закрыт */ }
    try { fs.rmSync(profile, { recursive: true, force: true }); } catch (e) { /* профиль может быть занят */ }
  }
}

main().catch(e => { console.error('ОШИБКА: ' + e.message); process.exit(1); });

