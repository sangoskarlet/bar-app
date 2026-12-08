// =====================================================================
//  ПАРТИИ В ПОДСЧЁТЕ: 0,7 + 0,5 В ОДНОЙ ИНВЕНТАРИЗАЦИИ
//
//  Проверяет на демо-сервере и настоящем Chrome (375×812):
//    * две партии 0,7×1 и 0,5×1 дают 1 200 мл;
//    * третья партия удаляется — итог пересчитывается;
//    * быстрый путь (без «Добавить») сохраняется как раньше;
//    * две весовые партии берут тару/плотность своего объёма;
//    * офлайн-запись с parties лежит в очереди без потерь;
//    * в списке партий видно «0,7 л × 1», «0,5 л × 1» и «Всего».
//
//  Скриншоты: docs/tara/08-app-parties.png, 09-app-parties-weight.png.
//  Запуск: node tools/test-inventory-parties.mjs
// =====================================================================

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'docs', 'tara');
const DEMO_PORT = Number(process.env.DEMO_PORT || 8803);
const DEMO = 'http://127.0.0.1:' + DEMO_PORT;
const PORT = Number(process.env.CDP_PORT || 9339);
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
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'parties-chrome-'));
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
    total: ((document.querySelector('.screen .total') || {}).textContent || ''),
    parties: [...document.querySelectorAll('.screen .inv-party-text')].map(e => (e.textContent || '').trim()),
    partiesTotal: ((document.querySelector('.screen .inv-parties-total') || {}).textContent || ''),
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
        type: x.type, item: x.item, parties: x.parties || null, full: x.full,
        openMl: x.openMl, weight: x.weight, volumeL: x.volumeL,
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
      g.onsuccess = () => resolve(JSON.stringify(g.result.filter(x => x.type === 'inventory').map(x => ({
        item: x.item, parties: x.parties || null, full: x.full,
        openMl: x.openMl, weight: x.weight, volumeL: x.volumeL,
      }))));
    };
    r.onerror = () => resolve('ERR ' + r.error);
  })`);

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

    // ---- 1. Две партии: 0,7×1 + 0,5×1 = 1 200 мл
    await openItem('бурбон расчётный');
    await setValue('.screen .inv-full', '1');
    await clickByText('.screen .inv-add-party', 'Добавить партию');
    let s = await readScreen();
    assert(s.parties.includes('0,7 л × 1'), 'первая партия 0,7: ' + JSON.stringify(s.parties));
    assert(norm(s.partiesTotal).includes('Всего: 700 мл'), 'промежуточный итог: ' + norm(s.partiesTotal));

    await clickByText('.screen .inv-volume .chip', '0,5 л');
    await setValue('.screen .inv-full', '1');
    await clickByText('.screen .inv-add-party', 'Добавить партию');
    s = await readScreen();
    assert(s.parties.includes('0,7 л × 1') && s.parties.includes('0,5 л × 1'),
      'две партии: ' + JSON.stringify(s.parties));
    assert(norm(s.partiesTotal).includes('Всего: 1 200 мл'), 'итог 1200: ' + norm(s.partiesTotal));
    assert(norm(s.total).includes('1 200'), '«Итого» 1200: ' + norm(s.total));

    // ---- 2. Третья партия и удаление: итог пересчитан
    await clickByText('.screen .inv-volume .chip', '1 л');
    await setValue('.screen .inv-full', '1');
    await clickByText('.screen .inv-add-party', 'Добавить партию');
    s = await readScreen();
    assert(norm(s.partiesTotal).includes('Всего: 2 200 мл'), 'три партии 2200: ' + norm(s.partiesTotal));
    // Удаляем партию 1 л — у неё в строке «1 л», у остальных 0,7/0,5.
    await evaluate(`(() => {
      const row = [...document.querySelectorAll('.screen .inv-party')]
        .find(r => (r.textContent || '').replace(/\\s+/g, ' ').includes('1 л × 1'));
      if (!row) return false;
      row.querySelector('.inv-party-del').click();
      return true;
    })()`);
    await sleep(350);
    s = await readScreen();
    assert(s.parties.length === 2, 'партия удалена: ' + JSON.stringify(s.parties));
    assert(norm(s.partiesTotal).includes('Всего: 1 200 мл'), 'итог после удаления 1200: ' + norm(s.partiesTotal));
    await shot('08-app-parties.png');

    await clickByText('button', 'Сохранить');
    await waitFor('document.querySelector(".screen input.search")', 15000, 'возврат в раздел');
    // Онлайн-отправка быстрая; проверяем и очередь, и отправленные.
    const q = JSON.parse(await queue());
    const se = JSON.parse(await sent());
    const rec = (q.find(x => x.item === 'Бурбон Расчётный' && x.parties) ||
      se.find(x => x.item === 'Бурбон Расчётный' && x.parties));
    assert(rec, 'запись с parties есть в очереди или отправленных');
    assert(rec.parties.length === 2, 'в записи две партии: ' + JSON.stringify(rec.parties));
    assert(rec.parties[0].volumeL === 0.7 && rec.parties[1].volumeL === 0.5,
      'объёмы партий: ' + JSON.stringify(rec.parties));

    // ---- 3. Быстрый путь: одна партия без «Добавить» — прежние поля
    await openItem('джин бифитер');
    await setValue('.screen .inv-full', '2');
    await clickByText('button', 'Сохранить');
    await waitFor('document.querySelector(".screen input.search")', 15000, 'возврат после быстрого пути');
    const q2 = JSON.parse(await queue());
    const se2 = JSON.parse(await sent());
    const fast = (q2.find(x => x.item === 'Джин Бифитер' && x.full === 2) ||
      se2.find(x => x.item === 'Джин Бифитер' && x.full === 2));
    assert(fast, 'быстрый путь сохранён');
    assert(!fast.parties, 'быстрый путь не отправляет parties (как раньше)');

    // ---- 4. Две весовые партии: у каждой своя тара и плотность
    await openItem('бурбон расчётный');
    await clickByText('.screen .inv-modes .chip', 'По весу');
    await setValue('.screen .inv-weight', '1240');
    await clickByText('.screen .inv-add-party', 'Добавить по весу');
    s = await readScreen();
    assert(s.parties.includes('0,7 л × 894 мл'), 'весовая 0,7: ' + JSON.stringify(s.parties));

    await clickByText('.screen .inv-volume .chip', '0,5 л');
    await setValue('.screen .inv-weight', '800');
    await clickByText('.screen .inv-add-party', 'Добавить по весу');
    s = await readScreen();
    assert(s.parties.includes('0,5 л × 447 мл'), 'весовая 0,5: ' + JSON.stringify(s.parties));
    assert(norm(s.partiesTotal).includes('Всего: 1 341 мл'), 'весовой итог 1341: ' + norm(s.partiesTotal));
    await shot('09-app-parties-weight.png');

    // ---- 5. Офлайн: запись с parties лежит в очереди без потерь
    await send('Network.emulateNetworkConditions', {
      offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0,
    });
    await clickByText('button', 'Сохранить');
    await sleep(600);
    const q3 = JSON.parse(await queue());
    const offline = q3.find(x => x.item === 'Бурбон Расчётный' && x.parties);
    assert(offline, 'офлайн-запись с parties в очереди');
    assert(offline.parties.length === 2, 'офлайн: две партии: ' + JSON.stringify(offline.parties));
    assert(offline.parties[0].volumeL === 0.7 && offline.parties[1].volumeL === 0.5,
      'офлайн: объёмы: ' + JSON.stringify(offline.parties));
    await send('Network.emulateNetworkConditions', {
      offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1,
    });

    const errs = await evaluate('window.__errs || []');
    assert(errs.length === 0, 'ошибок JS нет: ' + JSON.stringify(errs));
    console.log('\nВсе проверки партий пройдены.');
  } finally {
    try { demo.kill(); } catch (e) { /* уже */ }
    try { proc.kill(); } catch (e) { /* уже */ }
    try { ws.close(); } catch (e) { /* уже */ }
    try { fs.rmSync(profile, { recursive: true, force: true }); } catch (e) { /* профиль */ }
  }
}

main().catch(e => { console.error(e && e.stack || e); process.exit(1); });
