// =====================================================================
//  ЛИСТ «ТАРА»: СКРИНШОТЫ РЕЖИМА «ПО ВЕСУ»
//
//  Проверяем не свой клиент, а клиент ветки dsh-threads/24-517236: лист
//  «Тара» и режим «По весу» вводит именно она, в этой ветке её кода нет.
//  Поэтому демо-сервер нужно поднять из рабочей копии #24:
//
//    cd "E:\ESSE BOT\.agents\worktrees\dsh-threads-24-517236"
//    node tools/demo-server.mjs                    # уже слушает 127.0.0.1:8799
//    node tools/screenshot-tara.mjs                # этот скрипт, из ветки 25
//
//  В демо-справочнике #24 уже есть нужные позиции:
//    «Джин Монки 47» — вес тары 402 г, плотность 0,937 (ручная) → 1240 г даёт
//      894 мл и строку «1 240 г − 402 г тары = 894 мл»;
//    «Джин Бифитер» — веса тары нет → «По весу» для позиции выключен:
//      поле неактивно и подсказка «Вес тары не задан — заполните лист «Тара»…».
//
//  Скриншоты кладутся в docs/tara/ этой ветки. боевую таблицу не трогает.
// =====================================================================

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'docs', 'tara');
const DEMO = process.env.TARA_DEMO || 'http://127.0.0.1:8799';
const PORT = Number(process.env.TARA_CDP_PORT || 9336);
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
  // Демо-сервер должен отдавать справочник с весами — иначе проверять нечего.
  const probe = await fetch(DEMO + '/exec?action=config').then(r => r.json()).catch(e => {
    throw new Error('демо-сервер не отвечает на ' + DEMO + ': ' + e.message);
  });
  const gin = (probe.inventory && probe.inventory.items || []).filter(i => /^Джин Монки 47$/.test(i.name));
  assert(gin.length === 1 && gin[0].tare === 402,
    'демо-сервер не из ветки #24: нет позиции «Джин Монки 47» с весом 402 г (config.inventory)');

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
  const clickText = async (text, sel = 'button') => {
    const ok = await evaluate(`(() => {
      const el = [...document.querySelectorAll(${JSON.stringify(sel)})]
        .find(b => (b.textContent || '').trim().replace(/\\s+/g, ' ').includes(${JSON.stringify(text)}));
      if (!el) return false;
      el.scrollIntoView({ block: 'center' });
      el.click();
      return true;
    })()`);
    if (!ok) throw new Error('Не нашли «' + text + '» (' + sel + ')');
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
  const text = async sel => evaluate(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); return e ? (e.textContent || '').replace(/\\s+/g, ' ').trim() : null; })()`);
  const openItem = async (category, kind, name) => {
    await goto(DEMO + '/');
    await waitFor('[...document.querySelectorAll(".tile")].some(b => b.textContent.includes("Инвентаризация"))', 20000, 'главная');
    await clickText('Инвентаризация');
    await waitFor('[...document.querySelectorAll(".row")].some(b => b.textContent.includes(' + JSON.stringify(category) + '))', 15000, 'категории');
    await clickText(category, '.row');
    await waitFor('document.querySelector(".search")', 10000, 'список');
    if (kind) { await clickText(kind, '.row'); await waitFor('[...document.querySelectorAll(".row")].some(b => b.textContent.includes(' + JSON.stringify(name) + '))', 10000, 'позиции'); }
    await clickText(name, '.row');
    await waitFor('document.querySelector(".inv-modes")', 10000, 'экран подсчёта');
  };

  try {
    // ---------- вход ----------
    await goto(DEMO + '/');
    await waitFor('[...document.querySelectorAll("button.chip")].some(b => b.textContent.includes("Анна"))', 20000, 'вход');
    await clickText('Анна');
    await evaluate(`(() => { const pin = document.querySelector('input.pin'); pin.value = '1234'; pin.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
    await clickText('Войти');
    await waitFor('[...document.querySelectorAll(".tile")].some(b => b.textContent.includes("Инвентаризация"))', 20000, 'главная');

    // ---------- 1. вес тары есть: «По весу» работает ----------
    await openItem('Алкоголь', 'Крепкий алкоголь', 'Джин Монки 47');
    const modes = await evaluate(`(() => [...document.querySelectorAll('.inv-modes .chip')].map(b => (b.textContent || '').trim()))()`);
    console.log('способы подсчёта: ' + JSON.stringify(modes));
    assert(modes.includes('По весу'), 'в клиенте #24 нет способа «По весу»');
    await clickText('По весу', '.inv-modes .chip');
    const disabledOn = await evaluate(`(() => { const i = document.querySelector('input.inv-weight'); return i ? i.disabled : null; })()`);
    console.log('поле веса у «Джин Монки 47» неактивно: ' + disabledOn);
    assert(disabledOn === false, 'у позиции с весом тары поле веса должно быть активным');
    await evaluate(`(() => { const inp = document.querySelector('input.inv-weight'); inp.value = '1240'; inp.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
    await sleep(400);
    const total = await text('.total');
    const info = await text('.inv-weight-info');
    console.log('итог: ' + total + ' | ' + info);
    assert(/894/.test(total || ''), 'ожидали «Итого: 894 мл», получили: ' + total);
    assert(/402/.test(info || '') && /0,937/.test(info || ''), 'в строке расчёта нет веса тары и плотности: ' + info);
    await shot('02-app-weight-on.png');

    // ---------- 2. веса тары нет: «По весу» выключен ----------
    await openItem('Алкоголь', 'Крепкий алкоголь', 'Джин Бифитер');
    await clickText('По весу', '.inv-modes .chip');
    const disabledOff = await evaluate(`(() => { const i = document.querySelector('input.inv-weight'); return i ? i.disabled : null; })()`);
    const hint = await text('.inv-weight-hint');
    const weightClass = await evaluate(`(() => { const i = document.querySelector('input.inv-weight'); return i ? i.className : null; })()`);
    console.log('поле веса у «Джин Бифитер» неактивно: ' + disabledOff + ' | класс: ' + weightClass);
    console.log('подсказка: ' + hint);
    assert(disabledOff === true, 'без веса тары поле веса должно быть неактивным');
    assert(/Вес тары не задан/.test(hint || ''), 'нет подсказки про незаполненный лист «Тара»: ' + hint);
    await shot('03-app-weight-off.png');

    console.log('\nГотово: ' + fs.readdirSync(OUT).filter(f => f.endsWith('.png')).join(', '));
  } finally {
    try { proc.kill(); } catch (e) { /* уже закрыт */ }
    try { fs.rmSync(profile, { recursive: true, force: true }); } catch (e) { /* профиль может быть занят */ }
  }
}

main().catch(e => { console.error('ОШИБКА: ' + e.message); process.exit(1); });
