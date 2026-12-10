// =====================================================================
//  ЛОКАЛЬНЫЕ ТЕСТЫ БЭКЕНДА: ОБЪЁМ ЗАКРЫТОЙ БУТЫЛКИ
//
//  Проверяют серверную часть без сети и без Google (таблица-заглушка):
//    * «Опись»!K «Объём бутылки, л» читается, а если пуст — берётся старый
//      «Объём тары» (E, мл): 700 → 0,7; 750 → 0,75; 1000 → 1;
//    * «Опись»!L «Объём не применяется» — галочка, разливное и порционное;
//    * объём, выбранный на телефоне (volumeL), участвует в «Итого»:
//      2 × 0,5 л + 150 мл = 1150 мл;
//    * выбранный объём пишется в «Подсчёт»!Q, прежние столбцы не двигаются
//      (ID остаётся в P — по нему работает идемпотентность);
//    * без объёма в Описи и без выбора — прежняя ошибка, а не выдуманный ноль;
//    * «Нет в описи» и штуки объём игнорируют, как раньше;
//    * setupInventoryVolume() пишет шапки K/L/Q, заполняет K из E,
//      не затирает уже заполненное и безопасен при повторном запуске.
//
//  Запуск: node tools/test-inventory-volume.mjs
// =====================================================================

import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';

const CODE = fs.readFileSync(new URL('../apps-script/Код.gs', import.meta.url), 'utf8');

// ---------- таблица-заглушка (как в test-stop-list.mjs) ----------
class FakeRange {
  constructor(sheet, row, col, numRows = 1, numCols = 1) {
    this.sheet = sheet; this.row = row; this.col = col;
    this.numRows = numRows; this.numCols = numCols;
  }
  getValues() {
    const out = [];
    for (let r = 0; r < this.numRows; r++) {
      const line = [];
      for (let c = 0; c < this.numCols; c++) line.push(this.sheet.get(this.row + r, this.col + c));
      out.push(line);
    }
    return out;
  }
  getValue() { return this.sheet.get(this.row, this.col); }
  setValue(v) { this.sheet.set(this.row, this.col, v); return this; }
  setValues(values) {
    values.forEach((line, r) => line.forEach((v, c) => this.sheet.set(this.row + r, this.col + c, v)));
    return this;
  }
  setFontWeight() { return this; }
  setNumberFormat() { return this; }
  setDataValidation() { return this; }
  createTextFinder(text) {
    const sheet = this.sheet, row = this.row, col = this.col, rows = this.numRows;
    return {
      matchEntireCell() { return this; },
      findNext() {
        for (let i = 0; i < rows; i++) {
          if (String(sheet.get(row + i, col)) === String(text)) return {};
        }
        return null;
      },
    };
  }
}

class FakeSheet {
  constructor(name, headers = [], rows = []) {
    this.name = name;
    this.cells = headers.length ? [headers.slice()] : [];
    rows.forEach(r => this.cells.push(r.slice()));
  }
  getName() { return this.name; }
  getLastRow() {
    let last = 0;
    this.cells.forEach((r, i) => {
      if (r.some(v => v !== '' && v !== null && v !== undefined)) last = i + 1;
    });
    return last;
  }
  getLastColumn() {
    let last = 0;
    this.cells.forEach(r => r.forEach((v, i) => {
      if (v !== '' && v !== null && v !== undefined) last = Math.max(last, i + 1);
    }));
    return last;
  }
  getMaxRows() { return Math.max(this.cells.length, 1000); }
  getRange(row, col, numRows = 1, numCols = 1) { return new FakeRange(this, row, col, numRows, numCols); }
  insertRowsAfter() {}
  setFrozenRows() {}
  setColumnWidth() {}
  get(row, col) {
    const r = this.cells[row - 1];
    return r && r[col - 1] !== undefined ? r[col - 1] : '';
  }
  set(row, col, v) {
    while (this.cells.length < row) this.cells.push([]);
    const r = this.cells[row - 1];
    while (r.length < col) r.push('');
    // Таблицы показывают «'текст» без апострофа: он только формат ячейки.
    r[col - 1] = typeof v === 'string' && v.startsWith("'") ? v.slice(1) : v;
  }
}

class FakeSpreadsheet {
  constructor(sheets = []) {
    this.sheets = new Map();
    sheets.forEach(([name, headers, rows]) => this.sheets.set(name, new FakeSheet(name, headers, rows)));
  }
  getSheetByName(name) { return this.sheets.get(name) || null; }
  deleteSheet(sh) {
    for (const [k, v] of this.sheets) if (v === sh) this.sheets.delete(k);
  }
  insertSheet(name) {
    if (this.sheets.has(name)) throw new Error('лист уже есть: ' + name);
    const sh = new FakeSheet(name);
    this.sheets.set(name, sh);
    return sh;
  }
}

const state = { ss: null, log: [] };

const sandbox = {
  console,
  Logger: { log: m => state.log.push(String(m)) },
  PropertiesService: { getScriptProperties: () => ({ getProperty: () => null, setProperty: () => {} }) },
  Utilities: { formatDate: () => '2026-12-08' },
  UrlFetchApp: { fetch: () => { throw new Error('сеть в этом тесте не нужна'); } },
  DriveApp: {},
  SpreadsheetApp: {
    openById: () => state.ss,
    flush: () => {},
    newDataValidation: () => {
      const obj = {
        requireCheckbox() { return obj; },
        requireNumberBetween() { return obj; },
        setAllowInvalid() { return obj; },
        setHelpText() { return obj; },
        build() { return {}; },
      };
      return obj;
    },
  },
  ScriptApp: { getProjectTriggers: () => [], deleteTrigger: () => {} },
  ContentService: { createTextOutput: s => ({ setMimeType: () => s }) },
  LockService: { getScriptLock: () => ({ tryLock: () => true, releaseLock: () => {} }) },
  CacheService: { getScriptCache: () => ({ get: () => null, put: () => {}, remove: () => {} }) },
};
vm.createContext(sandbox);
vm.runInContext(CODE, sandbox, { filename: 'Код.gs' });
sandbox.log_ = (event, details) => state.log.push(event + ': ' + details);

const INV_HEADERS = ['Категория', 'Вид', 'Позиция', 'Ед. учёта', 'Объём тары', 'Вес пустой тары, г', 'Плотность', 'Показывать'];
const COUNT_HEADERS = ['Дата', 'Инвентаризация', 'Сотрудник', 'Место', 'Категория', 'Вид', 'Позиция', 'Полных',
  'Открытая, мл', 'Открытая, вес г', 'Итого', 'Ед.', 'Актуально', 'Комментарий', 'Получено', 'ID записи'];

const TARE_HEADERS = ['позиция', 'объём_мл', 'вес_пустой_г', 'плотность_вручную', 'активен', 'вес_полной_г'];
// Схема, которую владелец видел до этой доработки: F ещё нет.
const TARE_HEADERS_5 = ['позиция', 'объём_мл', 'вес_пустой_г', 'плотность_вручную', 'активен'];
const TARE_OLD_HEADERS = ['позиция', 'объём_мл', 'вес_полной_г', 'вес_пустой_г',
  'плотность_расчётная', 'плотность_вручную', 'активен', 'ID записи'];

const INV_ROWS = [
  //            категория, вид, название, ед., E(мл), тара, плотн., показ, код, ед.сист, K, L
  ['Алкоголь', 'Вино', 'Вино Розовое', 'мл', 750, 0, 0, true, '', '', 0.5, false],
  ['Алкоголь', 'Крепкий', 'Джин Монки 47', 'мл', 700, 0, 0, true, '', '', '', false],
  ['Алкоголь', 'Крепкий', 'Виски 0,75', 'мл', 750, 0, 0, true, '', '', '', false],
  ['Алкоголь', 'Крепкий', 'Литровка', 'мл', 1000, 0, 0, true, '', '', '', false],
  ['Алкоголь', 'Крепкий', 'Текстовая запись', 'мл', 700, 0, 0, true, '', '', '0,7', false],
  ['Безалкогольное', 'Соки', 'Тоник для коктелей', 'мл', 0, 0, 0, true, '', '', '', false],
  ['Пиво', 'Разливное', 'Шпатен', 'мл', 0, 0, 0, true, '', '', '', true],
  ['Продукты', 'Фрукты', 'Лайм', 'г', 0, 0, 0, true, '', '', '', false],
  ['Продукты', 'Заморозка', 'Лёд', 'шт', 0, 0, 0, true, '', '', '', false],
];

function makeSs({ invRows = INV_ROWS, countRows = [], tareRows = [] } = {}) {
  return new FakeSpreadsheet([
    ['Сотрудники', ['Имя', 'PIN', 'Роль', 'Активен'], [['Анна', '1234', 'бармен', true]]],
    ['Справочник', ['Позиция', 'Ед.', 'Категория', 'Показывать'], [['Мята', 'г', 'Зелень', true]]],
    ['Списки', ['Причины списания', 'Зоны уборки', 'Активная инвентаризация', 'Места инвентаризации',
      'Места Gift-shop', 'Оформление приложения'], [['Бой', 'Бар', 'Октябрь', 'Склад', 'Кабинет', 'обычное']]],
    ['Лог', ['Время', 'Событие', 'Детали'], []],
    ['Опись', INV_HEADERS, invRows],
    ['Подсчёт', COUNT_HEADERS, countRows],
    ['Тара', TARE_HEADERS, tareRows],
  ]);
}

const results = [];
function test(name, fn) {
  try { fn(); results.push(['ok', name]); }
  catch (e) { results.push(['fail', name, e]); }
}

const itemsOf = () => sandbox.inventoryItems_(state.ss);
const byName = name => itemsOf().find(it => it.name === name);
const countRows = () => state.ss.getSheetByName('Подсчёт').cells.slice(1);
const lastCount = () => countRows()[countRows().length - 1];

// =====================================================================
//  1. Опись: чтение объёма
// =====================================================================
test('K «Объём бутылки, л» важнее старого E', () => {
  state.ss = makeSs();
  const it = byName('Вино Розовое');
  assert.equal(it.bottleL, 0.5);
  assert.equal(it.volume, 750, 'старый объём тары остаётся как был');
  assert.equal(it.noVolume, false);
});

test('K пуст — объём из старого E: 700 → 0,7, 750 → 0,75, 1000 → 1', () => {
  state.ss = makeSs();
  assert.equal(byName('Джин Монки 47').bottleL, 0.7);
  assert.equal(byName('Виски 0,75').bottleL, 0.75);
  assert.equal(byName('Литровка').bottleL, 1);
});

test('«0,7» текстом в K читается как число', () => {
  state.ss = makeSs();
  assert.equal(byName('Текстовая запись').bottleL, 0.7);
});

test('нет объёма ни в K, ни в E — bottleL = 0 (позиция без объёма)', () => {
  state.ss = makeSs();
  assert.equal(byName('Тоник для коктелей').bottleL, 0);
  assert.equal(byName('Лайм').bottleL, 0);
  assert.equal(byName('Лёд').bottleL, 0);
});

test('галочка «Объём не применяется» (L) читается', () => {
  state.ss = makeSs();
  assert.equal(byName('Шпатен').noVolume, true);
  assert.equal(byName('Джин Монки 47').noVolume, false);
});

test('позиция, скрытая «Показывать», в опись не попадает', () => {
  state.ss = makeSs({
    invRows: [['Алкоголь', 'Вино', 'Скрытая', 'мл', 700, 0, 0, false, '', '', '', false]],
  });
  assert.equal(itemsOf().length, 0);
});

// =====================================================================
//  2. Подсчёт: объём участвует в «Итого» и пишется в Q
// =====================================================================
function save(rec) {
  const sheet = state.ss.getSheetByName('Подсчёт');
  return sandbox.saveInventory_(state.ss, sheet, { name: 'Анна' }, rec,
    'id-' + Math.random().toString(36).slice(2), new Date('2026-12-08T10:00:00Z'), false, '');
}

const baseRec = extra => Object.assign({
  session: 'Октябрь', location: 'Склад', category: 'Алкоголь', item: 'Джин Монки 47',
  full: 2, openMl: 150, weight: null, volumeL: null,
}, extra);

test('выбранный объём 0,5 л: 2 × 300 мл + 150 = 1150 мл, в Q — 0,5', () => {
  state.ss = makeSs();
  const r = save(baseRec({ volumeL: 0.5 }));
  assert.equal(r.status, 'saved');
  assert.equal(r.total, 1150);
  assert.equal(lastCount()[16], 0.5, 'Q «Объём бутылки, л»');
  assert.equal(lastCount()[10], 1150, 'K «Итого»');
});

test('объём 1 л: 2 × 1000 + 150 = 2150 мл', () => {
  state.ss = makeSs();
  const r = save(baseRec({ item: 'Литровка', volumeL: 1 }));
  assert.equal(r.total, 2150);
  assert.equal(lastCount()[16], 1);
});

test('без выбора — объём из Описи (0,7): 2 × 700 + 150 = 1550, Q = 0,7', () => {
  state.ss = makeSs();
  const r = save(baseRec({}));
  assert.equal(r.total, 1550);
  assert.equal(lastCount()[16], 0.7);
});

test('объём 0,75 (не из набора) тоже считается: 2 × 750 = 1500', () => {
  state.ss = makeSs();
  const r = save(baseRec({ item: 'Виски 0,75', openMl: null, volumeL: 0.75 }));
  assert.equal(r.total, 1500);
  assert.equal(lastCount()[16], 0.75);
});

test('старые столбцы на месте: ID в P (16), «Итого» в K (11)', () => {
  state.ss = makeSs();
  const r = save(baseRec({ volumeL: 0.5 }));
  const row = lastCount();
  assert.equal(row.length >= 17, true);
  assert.equal(row[10], r.total, 'K «Итого»');
  assert.equal(row[11], 'мл', 'L «Ед.»');
  assert.equal(row[12], true, 'M «Актуально»');
  assert.equal(row[15].startsWith('id-'), true, 'P «ID записи»');
});

test('позиция без объёма и без выбора — прежняя ошибка, ноль не выдумываем', () => {
  state.ss = makeSs();
  const r = save(baseRec({ item: 'Тоник для коктелей', category: 'Безалкогольное', full: 1, volumeL: null }));
  assert.equal(r.status, 'error');
  assert.match(r.error, /объёма бутылки/);
  assert.equal(countRows().length, 0, 'строка не записана');
});

test('позиция без объёма + выбранный 1 л = 1000 + 300 = 1300', () => {
  state.ss = makeSs();
  const r = save(baseRec({ item: 'Тоник для коктелей', category: 'Безалкогольное', full: 1, openMl: 300, volumeL: 1 }));
  assert.equal(r.status, 'saved');
  assert.equal(r.total, 1300);
  assert.equal(lastCount()[16], 1);
});

test('«Объём не применяется»: полных 2 по 0,5 — сервер всё равно считает по выбору', () => {
  // Приложение для такой позиции объём не предлагает; если запись пришла
  // со старого телефона — берём объём из неё, а не выдумываем.
  state.ss = makeSs();
  const r = save(baseRec({ item: 'Шпатен', category: 'Пиво', full: 2, openMl: 100, volumeL: 0.5 }));
  assert.equal(r.status, 'saved');
  assert.equal(r.total, 1100);
});

test('штуки: объём игнорируется, итог = количеству, Q пустая', () => {
  state.ss = makeSs();
  const r = save(baseRec({ item: 'Лёд', category: 'Продукты', full: 7, openMl: null, volumeL: 1 }));
  assert.equal(r.status, 'saved');
  assert.equal(r.total, 7);
  assert.equal(lastCount()[16], '');
});

test('«Нет в описи»: объём не пишется, прежний расчёт', () => {
  state.ss = makeSs();
  const r = save(baseRec({ category: 'Нет в описи', item: 'Новый джин', unit: 'мл', full: 0, openMl: 400, volumeL: 1 }));
  assert.equal(r.status, 'saved');
  assert.equal(r.total, 400);
  assert.equal(lastCount()[16], '');
});

test('мусор в объёме — ошибка, строка не пишется', () => {
  state.ss = makeSs();
  const r = save(baseRec({ volumeL: 25 }));
  assert.equal(r.status, 'error');
  assert.match(r.error, /объём/);
  assert.equal(countRows().length, 0);
});

test('объём 0 и пусто — «не выбран», считаем по Описи', () => {
  state.ss = makeSs();
  const a = save(baseRec({ volumeL: 0 }));
  assert.equal(a.status, 'saved');
  assert.equal(a.total, 1550);
  const b = save(baseRec({ volumeL: '' }));
  assert.equal(b.status, 'saved');
  assert.equal(b.total, 1550);
});

test('пересчёт той же позиции гасит прошлую строку (Актуально = FALSE)', () => {
  state.ss = makeSs();
  save(baseRec({ volumeL: 0.5 }));
  save(baseRec({ volumeL: 1 }));
  const rows = countRows();
  assert.equal(rows.length, 2);
  assert.equal(rows[0][12], false, 'первая строка больше не актуальна');
  assert.equal(rows[1][12], true);
  assert.equal(rows[1][16], 1);
});

test('ввод по весу: (вес − вес пустой) / плотность из «Тары»', () => {
  state.ss = makeSs({
    invRows: [['Алкоголь', 'Крепкий', 'Весовая', 'мл', 700, 0, 0, true, '', '', '', false]],
    tareRows: [['Весовая', 700, 400, 0.95, true]],
  });
  const r = save(baseRec({ item: 'Весовая', weight: 1100, openMl: null, volumeL: 0.7 }));
  // open = (1100 − 400) / 0,95 = 736,8; итог = 2 × 700 + 736,8 = 2136,8 → по весу до целых 2137
  assert.equal(r.status, 'saved');
  assert.equal(r.total, 2137);
});

// =====================================================================
//  3. Тара и ввод по весу: вес пустой, плотность, ошибки
// =====================================================================
const TARE_GIN = ['Джин Монки 47', 700, 402, 0.937, true];

test('вес пустой 402 г и ручная ρ 0,937: 1240 г → 894 мл; R–U заполнены', () => {
  state.ss = makeSs({ tareRows: [TARE_GIN] });
  const gin = itemsOf().find(it => it.name === 'Джин Монки 47');
  assert.equal(gin.tare, 402, 'вес пустой тары');
  assert.equal(gin.density, 0.937);
  assert.equal(gin.densitySource, 'ручная');
  const r = save(baseRec({ item: 'Джин Монки 47', full: 0, openMl: null, weight: 1240, volumeL: null }));
  assert.equal(r.status, 'saved');
  assert.equal(r.total, 894, '1240 г → 894 мл');
  const row = lastCount();
  assert.equal(row[9], 1240, 'J «вес»');
  assert.equal(row[17], 0.937, 'R «плотность»');
  assert.equal(row[18], 'ручная', 'S «источник плотности»');
  assert.equal(row[19], 402, 'T «вес тары»');
  assert.equal(row[20], 894, 'U «объём по весу, мл»');
});

test('дубли пары (позиция, объём): берём первую подходящую, «нет» не участвует', () => {
  state.ss = makeSs({
    tareRows: [
      ['Джин Монки 47', 700, 402, 0.94, true],
      ['Джин Монки 47', 700, 404, 0.95, true],
      ['Джин Монки 47', 700, 300, 2.0, 'нет'],
    ],
  });
  const gin = itemsOf().find(it => it.name === 'Джин Монки 47');
  assert.equal(gin.tare, 402, 'первая активная строка, не среднее');
  assert.equal(gin.density, 0.94, 'плотность первой строки');
  assert.equal(gin.densitySource, 'ручная');
  assert(state.log.some(line => String(line).includes('дубли пары')), 'дубль записан в лог');
});

test('тара выбирается по объёму: 0,5 / 0,7 / 1,0 — своя тара и своя ρ', () => {
  // Пустая тара 380/430/520; полная подобрана так, чтобы ρ была разной.
  state.ss = makeSs({
    tareRows: [
      ['Джин Монки 47', 500, 380, '', true, 850],   // (850 − 380) / 500 = 0,94
      ['Джин Монки 47', 700, 430, '', true, 1088],  // (1088 − 430) / 700 = 0,94
      ['Джин Монки 47', 1000, 520, '', true, 1470], // (1470 − 520) / 1000 = 0,95
    ],
  });
  const gin = itemsOf().find(it => it.name === 'Джин Монки 47');
  // Объём из Описи — 0,7 л, значит по умолчанию тара 430.
  assert.equal(gin.tare, 430);
  assert.equal(gin.density, 0.94);
  const vols = gin.tareVariants.map(v => v.volumeMl);
  const tares = gin.tareVariants.map(v => v.tare);
  const rhos = gin.tareVariants.map(v => v.density);
  assert.equal(vols.length, 3);
  assert.deepEqual([vols[0], vols[1], vols[2]], [500, 700, 1000]);
  assert.deepEqual([tares[0], tares[1], tares[2]], [380, 430, 520]);
  assert.deepEqual([rhos[0], rhos[1], rhos[2]], [0.94, 0.94, 0.95]);

  // Переключили объём на 0,5 л: тара 380, ρ 0,94, вес 800 г → 447 мл.
  let r = save(baseRec({ item: 'Джин Монки 47', full: 0, openMl: null, weight: 800, volumeL: 0.5 }));
  assert.equal(r.status, 'saved');
  assert.equal(r.total, 447, '(800 − 380) / 0,94 = 446,8 → 447');
  assert.equal(lastCount()[16], 0.5, 'Q «Объём бутылки, л»');
  assert.equal(lastCount()[19], 380, 'T «Вес тары, г»');
  assert.equal(lastCount()[17], 0.94, 'R «Плотность»');

  // Переключили на 1,0 л: тара 520, ρ 0,95, вес 1200 г → 716 мл.
  r = save(baseRec({ item: 'Джин Монки 47', full: 0, openMl: null, weight: 1200, volumeL: 1 }));
  assert.equal(r.status, 'saved');
  assert.equal(r.total, 716, '(1200 − 520) / 0,95 = 715,8 → 716');
  assert.equal(lastCount()[19], 520, 'T «Вес тары, г» для 1 л');
  assert.equal(lastCount()[17], 0.95, 'R «Плотность» для 1 л');
});

test('объёмы для переключателя: 1000 и 750 из «Тары», без 0 и чужих', () => {
  state.ss = makeSs({
    tareRows: [
      ['Джин Монки 47', 1000, 520, '', true, 1470], // ρ 0,95
      ['Джин Монки 47', 750, 430, '', true, 1135],  // ρ 0,94
      ['Джин Монки 47', '', 402, '', true, 1058],   //通用: не должен стать объёмом
      ['Джин Монки 47', 750, 0, '', true, 0],       // дубль 750 без веса
    ],
  });
  const gin = itemsOf().find(it => it.name === 'Джин Монки 47');
  assert.equal(gin.tareVolumes.length, 2, 'только конкретные объёмы');
  assert.equal(gin.tareVolumes[0], 1000, 'по убыванию: первый 1000');
  assert.equal(gin.tareVolumes[1], 750, 'второй 750');
  assert.equal(gin.tareVolumes.includes(0), false, '通用-строка не объём');
  assert.equal(gin.tareVolumes.includes(200), false, '0,2 не появляется из воздуха');
  assert.equal(gin.tare, 520, 'объём из Описи 0,7 не найден — выбран 1 л');
  assert.equal(gin.density, 0.95);
  const vols = gin.tareVariants.map(v => v.volumeMl);
  assert.equal(vols.length, 3, 'две точные строки +通用');
  assert.equal(gin.tareVariants.find(v => v.volumeMl === 750).tare, 430);
});

test('通用-строка (пустой объём): вес по умолчанию, если точного объёма нет', () => {
  state.ss = makeSs({
    tareRows: [
      ['Джин Монки 47', 700, 0, '', true, 0],     // 0,7 есть в данных, но без веса
      ['Джин Монки 47', 500, 380, '', true, 850], // точная строка для 0,5 л
      ['Джин Монки 47', '', 402, '', true, ''],   //通用-строка: тара 402, ρ справочная
    ],
  });
  const gin = itemsOf().find(it => it.name === 'Джин Монки 47');
  const vols = gin.tareVariants.map(v => v.volumeMl);
  assert.equal(vols.length, 2);
  assert.equal(vols[0], 500);
  assert.equal(vols[1], 0, '通用-строка идёт последней');
  assert.equal(gin.tare, 402, 'для объёма 0,7 л точной строки нет —通用 402');
  assert.equal(gin.density, 0.94, '通用-строка без F → справочная 0,94');

  // Выбрали 0,5 л — работает точная строка 380, а не通用 402.
  let r = save(baseRec({ item: 'Джин Монки 47', full: 0, openMl: null, weight: 800, volumeL: 0.5 }));
  assert.equal(r.status, 'saved');
  assert.equal(lastCount()[19], 380, 'точная строка 0,5 л');
  // Выбрали 1,0 л — точной нет, откат к通用 402.
  r = save(baseRec({ item: 'Джин Монки 47', full: 0, openMl: null, weight: 1240, volumeL: 1 }));
  assert.equal(r.status, 'saved');
  assert.equal(lastCount()[19], 402, '通用-строка для 1,0 л');
  assert.equal(r.total, 891, '(1240 − 402) / 0,94 = 891,49 → 891');
});

test('объём в «Таре»: 750, «0,75», «0.75», «750 мл», «0,75 л» — все 750 мл', () => {
  const formats = [750, '750', ' 750 ', '0,75', '0.75', '750 мл', '0,75 л', ' 750 мл '];
  formats.forEach(vol => {
    state.ss = makeSs({
      tareRows: [['Джин Монки 47', vol, 430, '', true, 1135]],
    });
    const gin = itemsOf().find(it => it.name === 'Джин Монки 47');
    assert.equal(gin.tareVolumes.length, 1, 'один объём 750 для ' + JSON.stringify(vol));
    assert.equal(gin.tareVolumes[0], 750, 'объём 750 для ' + JSON.stringify(vol));
    assert.equal(gin.tareVariants.length, 1, 'одна строка для ' + JSON.stringify(vol));
    assert.equal(gin.tareVariants[0].volumeMl, 750, 'volumeMl для ' + JSON.stringify(vol));
    assert.equal(gin.tare, 430, 'тара для ' + JSON.stringify(vol));
    assert.equal(gin.density, 0.94, 'ρ для ' + JSON.stringify(vol));
    const r = save(baseRec({ item: 'Джин Монки 47', full: 0, openMl: null, weight: 1135, volumeL: 0.75 }));
    assert.equal(r.status, 'saved', 'сохранено для ' + JSON.stringify(vol));
    assert.equal(r.total, 750, '(1135 − 430) / 0,94 = 750 для ' + JSON.stringify(vol));
    assert.equal(lastCount()[19], 430, 'T «вес тары» для ' + JSON.stringify(vol));
  });
});

test('допуск объёма ±5 мл: 749,9 и 745 — это 750; 744 — уже другой объём', () => {
  const mk = vol => {
    state.ss = makeSs({
      tareRows: [['Джин Монки 47', vol, 430, '', true, 1135]],
    });
    return itemsOf().find(it => it.name === 'Джин Монки 47');
  };
  [749.9, 745].forEach(vol => {
    const gin = mk(vol);
    assert.equal(gin.tareVolumes.length, 1, 'один объём: ' + vol);
    assert.equal(gin.tareVolumes[0], Math.round(vol), 'округлённый объём: ' + vol);
    const r = save(baseRec({ item: 'Джин Монки 47', full: 0, openMl: null, weight: 1135, volumeL: 0.75 }));
    assert.equal(r.status, 'saved', 'сохранено при ' + vol);
    assert.equal(lastCount()[19], 430, 'тара при ' + vol);
  });
  assert.equal(mk(744).tareVolumes[0], 744, '744 мл — отдельный объём');
  const r744 = save(baseRec({ item: 'Джин Монки 47', full: 0, openMl: null, weight: 900, volumeL: 0.75 }));
  assert.equal(r744.status, 'error', '744 мл не подходит к 750');
  assert.match(r744.error, /нет данных о таре для 0,75 л/);
});

test('перепутаны C и F: 1170 и 489 — тара 489, ρ 0,908, вес 1170 → 750 мл', () => {
  const invRows = INV_ROWS.concat([
    ['Алкоголь', 'Крепкий', 'Джим Бим', 'мл', 1000, 0, 0, true, '', '', 1, false],
  ]);
  state.ss = makeSs({ invRows, tareRows: [
    ['Джим Бим', 1000, 539, '', true, 1479],
    ['Джим Бим', 750, 1170, '', true, 489],
  ] });
  const jim = itemsOf().find(it => it.name === 'Джим Бим');
  const v750 = jim.tareVariants.find(v => v.volumeMl === 750);
  assert.equal(v750.tare, 489, 'меньшее значение — пустая тара');
  assert.equal(v750.density, 0.908, '(1170 − 489) / 750');
  assert.equal(v750.densityFullG, 1170);
  assert.equal(v750.densityEmptyG, 489);
  assert.match(v750.densityWarn, /перепутаны местами/);
  assert.match(v750.densityWarn, /поменяйте C и F/);
  // 1 л не задет: своя строка 539 / 0,94.
  assert.equal(jim.tareVariants.find(v => v.volumeMl === 1000).tare, 539);
  const r = save(baseRec({ item: 'Джим Бим', full: 0, openMl: null, weight: 1170, volumeL: 0.75 }));
  assert.equal(r.status, 'saved', 'вес 1170 г сохраняется');
  assert.equal(r.total, 750, '(1170 − 489) / 0,908 = 750');
  assert.equal(lastCount()[19], 489, 'T «вес тары» — 489, не 1170');
  assert.equal(lastCount()[17], 0.908, 'R «плотность» — расчётная из переставленных весов');
});

test('название позиции: регистр, лишние пробелы и «ё» не мешают найти строку', () => {
  state.ss = makeSs({
    invRows: INV_ROWS.concat([
      ['Алкоголь', 'Крепкий', 'Ликёр Тест', 'мл', 700, 0, 0, true, '', '', '', false],
    ]),
    tareRows: [['  ЛИКЕР   ТЕСТ ', 700, 402, 0.937, true]],
  });
  const item = itemsOf().find(it => it.name === 'Ликёр Тест');
  assert.equal(item.tare, 402, 'строка найдена по нормализованному названию');
  assert.equal(item.density, 0.937);
  const r = save(baseRec({ item: 'Ликёр Тест', full: 0, openMl: null, weight: 1240, volumeL: 0.7 }));
  assert.equal(r.status, 'saved');
  assert.equal(r.total, 894, '1240 г → 894 мл');
});

test('0,75 л: только строка 1 л и без通用 — вес выключен, чужую тару не берём', () => {
  state.ss = makeSs({
    tareRows: [['Джин Монки 47', 1000, 520, '', true, 1470]],
  });
  const gin = itemsOf().find(it => it.name === 'Джин Монки 47');
  assert.equal(gin.tareVolumes[0], 1000);
  assert.equal(gin.tare, 520, 'по умолчанию объём из Описи 0,7 не найден — 1 л');
  // Выбрали 0,75 л: своей строки и通用 нет.
  const r = save(baseRec({ item: 'Джин Монки 47', full: 0, openMl: null, weight: 900, volumeL: 0.75 }));
  assert.equal(r.status, 'error');
  assert.match(r.error, /нет данных о таре для 0,75 л/);
  assert.equal(countRows().length, 0, 'чужая тара 1 л не применилась');
});

test('0,75 л:通用-строка подставляется, когда своей строки нет', () => {
  state.ss = makeSs({
    tareRows: [['Джин Монки 47', '', 400, 0.94, true]],
  });
  const r = save(baseRec({ item: 'Джин Монки 47', full: 0, openMl: null, weight: 1240, volumeL: 0.75 }));
  assert.equal(r.status, 'saved');
  assert.equal(lastCount()[19], 400, '通用-строка 400 г');
  assert.equal(r.total, 894, '(1240 − 400) / 0,94 = 893,6 → 894');
});

test('партии: 0,7×1 + 0,5×1 = 1200 мл; разбивка в «Подсчёт»!V', () => {
  state.ss = makeSs();
  const r = save(baseRec({
    item: 'Джин Монки 47', full: 0, openMl: null, weight: null, volumeL: null,
    parties: [{ volumeL: 0.7, full: 1 }, { volumeL: 0.5, full: 1 }],
  }));
  assert.equal(r.status, 'saved');
  assert.equal(r.total, 1200, '700 + 500 = 1200');
  const row = lastCount();
  assert.equal(row[10], 1200, 'K «Итого»');
  assert.equal(row[7], 2, 'H «Полных» — сумма партий');
  assert.equal(row[21], '0.7×1; 0.5×1', 'V «Партии»');
  assert.equal(state.ss.getSheetByName('Подсчёт').get(1, 22), 'Партии', 'шапка V создана');
  assert.equal(row[16], '', 'Q пуст: объёмы разные');
  assert.equal(row[15].startsWith('id-'), true, 'ID по-прежнему в P');
});

test('партии по весу: у 0,7 и 0,5 своя тара и плотность, V — измеренные мл', () => {
  state.ss = makeSs({
    tareRows: [
      ['Джин Монки 47', 700, 402, '', true, 1058], // ρ 0,937
      ['Джин Монки 47', 500, 380, '', true, 850],  // ρ 0,94
    ],
  });
  const r = save(baseRec({
    item: 'Джин Монки 47', full: 0, openMl: null, weight: null, volumeL: null,
    parties: [{ volumeL: 0.7, weight: 1240 }, { volumeL: 0.5, weight: 800 }],
  }));
  assert.equal(r.status, 'saved');
  // (1240−402)/0,937 = 894; (800−380)/0,94 = 447; итого 1341.
  assert.equal(r.total, 1341);
  const row = lastCount();
  assert.equal(row[10], 1341, 'K «Итого»');
  assert.equal(row[21], '0.7×894мл; 0.5×447мл', 'V «Партии»');
  assert.equal(row[18], '', 'S пуст: источники у партий разные');
});

test('одна партия по весу сохраняет прежние R–U и пишет V', () => {
  state.ss = makeSs({ tareRows: [['Джин Монки 47', 700, 402, '', true, 1058]] });
  const r = save(baseRec({
    item: 'Джин Монки 47', full: 0, openMl: null, weight: null, volumeL: null,
    parties: [{ volumeL: 0.7, weight: 1240 }],
  }));
  assert.equal(r.status, 'saved');
  assert.equal(r.total, 894);
  const row = lastCount();
  assert.equal(row[16], 0.7, 'Q «Объём бутылки, л»');
  assert.equal(row[17], 0.937, 'R «Плотность»');
  assert.equal(row[18], 'расчётная', 'S «Источник»');
  assert.equal(row[19], 402, 'T «Вес тары»');
  assert.equal(row[20], 894, 'U «Объём по весу»');
  assert.equal(row[21], '0.7×894мл', 'V «Партии»');
});

test('нет данных для объёма: вес выключен, подсказка про 0,7 л', () => {
  state.ss = makeSs({
    tareRows: [
      ['Джин Монки 47', 700, 0, '', true, 0],      // 0,7 в данных, но без веса
      ['Джин Монки 47', 500, 380, '', true, 850],  // только 0,5 л, без通用
    ],
  });
  const gin = itemsOf().find(it => it.name === 'Джин Монки 47');
  assert.equal(gin.tare, 0, 'для объёма из Описи (0,7) строки нет');
  assert.match(gin.tareWarn, /нет данных о таре для 0,7 л/);
  assert.match(gin.tareWarn, /добавьте строку в лист/);
  // Вес без выбора объёма: сервер отказывает с понятной причиной.
  let r = save(baseRec({ item: 'Джин Монки 47', full: 0, openMl: null, weight: 800 }));
  assert.equal(r.status, 'error');
  assert.match(r.error, /нет данных о таре для 0,7 л/);
  assert.equal(countRows().length, 0, 'строка не записана');
  // С выбранным 0,5 л — работает.
  r = save(baseRec({ item: 'Джин Монки 47', full: 0, openMl: null, weight: 800, volumeL: 0.5 }));
  assert.equal(r.status, 'saved');
  assert.equal(lastCount()[19], 380);
});

test('без ручной плотности — справочная по категории', () => {
  state.ss = makeSs({
    tareRows: [['Джин Монки 47', 700, 402, '', true]],
    invRows: [
      ['Алкоголь', 'Водка и настойки', 'Водка Тест', 'мл', 700, 0, 0, true, '', '', '', false],
      ['Алкоголь', 'Виски', 'Виски Тест', 'мл', 700, 0, 0, true, '', '', '', false],
      ['Вино', 'Красное', 'Вино Тест', 'мл', 750, 0, 0, true, '', '', '', false],
      ['Алкоголь', 'Ликёры', 'Ликёр Тест', 'мл', 700, 0, 0, true, '', '', '', false],
      ['Вино', 'Креплёное', 'Портвейн Тест', 'мл', 750, 0, 0, true, '', '', '', false],
      ['Заготовки (ПФ)', 'Сиропы и кордиалы', 'Сироп Тест', 'мл', 500, 0, 0, true, '', '', '', false],
      ['Безалкогольное', 'Соки и воды', 'Сок Тест', 'мл', 1000, 0, 0, true, '', '', '', false],
      ['Алкоголь', 'Крепкий', 'Джин Монки 47', 'мл', 700, 0, 0, true, '', '', '', false],
    ],
  });
  const byName = n => itemsOf().find(it => it.name === n);
  assert.equal(byName('Водка Тест').density, 0.94);
  assert.equal(byName('Виски Тест').density, 0.945);
  assert.equal(byName('Вино Тест').density, 0.99);
  assert.equal(byName('Ликёр Тест').density, 1.08, '«Ликёры» с «ё»');
  assert.equal(byName('Портвейн Тест').density, 1.03);
  assert.equal(byName('Сироп Тест').density, 1.32);
  assert.equal(byName('Сок Тест').density, 1.02);
  // Вес тары есть, ручной плотности нет → справочная.
  assert.equal(byName('Джин Монки 47').densitySource, 'справочная');
  assert.equal(byName('Джин Монки 47').density, 0.94);
  assert.equal(byName('Джин Монки 47').tare, 402);
});

test('нет веса тары — плотность может быть, но режим веса недоступен', () => {
  state.ss = makeSs({
    invRows: [['Алкоголь', 'Джин', 'Джин Тест', 'мл', 700, 0, 0, true, '', '', '', false]],
  });
  const gin = itemsOf().find(it => it.name === 'Джин Тест');
  assert.equal(gin.tare, 0);
  assert.equal(gin.density, 0.94, 'справочная известна');
  const r = save(baseRec({ item: 'Джин Тест', full: 0, openMl: null, weight: 1240 }));
  assert.equal(r.status, 'error');
  assert.match(r.error, /нет данных о таре для 0,7 л/);
});

test('нет ни веса, ни категории — плотность 0', () => {
  state.ss = makeSs({
    invRows: [['Продукты', 'Специи', 'Соль', 'г', 0, 0, 0, true, '', '', '', false]],
  });
  const salt = itemsOf().find(it => it.name === 'Соль');
  assert.equal(salt.density, 0);
  assert.equal(salt.tare, 0);
});

test('вес меньше пустой тары — ошибка «больше похоже на пустую бутылку»', () => {
  state.ss = makeSs({ tareRows: [TARE_GIN] });
  const r = save(baseRec({ item: 'Джин Монки 47', full: 0, openMl: null, weight: 300 }));
  assert.equal(r.status, 'error');
  assert.match(r.error, /пустую бутылку/);
});

test('есть вес тары, но нет плотности — ошибка, а не выдуманное число', () => {
  state.ss = makeSs({
    tareRows: [['Перец', 700, 402, '', true]],
    invRows: [['Продукты', 'Специи', 'Перец', 'мл', 700, 0, 0, true, '', '', '', false]],
  });
  const r = save(baseRec({ item: 'Перец', category: 'Продукты', full: 0, openMl: null, weight: 1240 }));
  assert.equal(r.status, 'error');
  assert.match(r.error, /Нет плотности/);
});

test('плотность 1,9 вне диапазона: сервер сохраняет, не блокирует', () => {
  state.ss = makeSs({ tareRows: [['Джин Монки 47', 700, 402, 1.9, true]] });
  const r = save(baseRec({ item: 'Джин Монки 47', full: 0, openMl: null, weight: 1620 }));
  assert.equal(r.status, 'saved');
  assert.equal(r.total, 641); // (1620 − 402) / 1,9 = 641,05 → 641
  assert.equal(lastCount()[17], 1.9);
  assert.equal(lastCount()[18], 'ручная');
});

test('пустые строки «Тары» не ломают чтение', () => {
  state.ss = makeSs({ tareRows: [['', '', '', '', ''], ['Джин Монки 47', 700, 402, 0.937, true]] });
  const gin = itemsOf().find(it => it.name === 'Джин Монки 47');
  assert.equal(gin.tare, 402);
  assert.equal(gin.densitySource, 'ручная');
});

// =====================================================================
//  3б. Расчётная плотность по двум весам: (F − C) / (B / 1000)
// =====================================================================
test('расчётная плотность: B=700, C=402, F=1058 → 0,937; 1240 г → 894 мл', () => {
  state.ss = makeSs({ tareRows: [['Джин Монки 47', 700, 402, '', true, 1058]] });
  const gin = itemsOf().find(it => it.name === 'Джин Монки 47');
  assert.equal(gin.density, 0.937, '(1058 − 402) / 0,7 = 937,14 г/л → 0,937 г/мл');
  assert.equal(gin.densitySource, 'расчётная');
  assert.equal(gin.densityFullG, 1058, 'вес полной для подписи');
  assert.equal(gin.densityEmptyG, 402, 'вес пустой для подписи');
  assert.equal(gin.densityVolumeMl, 700, 'объём для подписи');
  const r = save(baseRec({ item: 'Джин Монки 47', full: 0, openMl: null, weight: 1240, volumeL: null }));
  assert.equal(r.status, 'saved');
  assert.equal(r.total, 894, '(1240 − 402) / 0,937 = 894,3 → 894 мл');
  assert.equal(r.density, 0.937);
  assert.equal(r.densitySource, 'расчётная');
  assert.equal(lastCount()[17], 0.937, 'R «плотность»');
  assert.equal(lastCount()[18], 'расчётная', 'S «источник плотности»');
  assert.equal(lastCount()[20], 894, 'U «объём по весу, мл»');
});

test('ручная D перекрывает расчётную, даже если веса дают другое', () => {
  // Веса дали бы 0,937, но владелец вписал 0,95 — его значение главнее.
  state.ss = makeSs({ tareRows: [['Джин Монки 47', 700, 402, 0.95, true, 1058]] });
  const gin = itemsOf().find(it => it.name === 'Джин Монки 47');
  assert.equal(gin.density, 0.95);
  assert.equal(gin.densitySource, 'ручная');
  assert.equal(gin.densityFullG, 0, 'подпись «расчётная» не нужна');
  assert.equal(gin.densityWarn, '');
});

test('F пуста, C есть → справочная по категории (две категории)', () => {
  state.ss = makeSs({
    tareRows: [
      ['Джин Монки 47', 700, 402, '', true, ''],
      ['Вино Розовое', 750, 380, '', true, ''],
    ],
  });
  const gin = itemsOf().find(it => it.name === 'Джин Монки 47');
  const wine = itemsOf().find(it => it.name === 'Вино Розовое');
  assert.equal(gin.densitySource, 'справочная');
  assert.equal(gin.density, 0.94, 'джин → водочная группа');
  assert.equal(wine.densitySource, 'справочная');
  assert.equal(wine.density, 0.99, 'вино → 0,99');
});

test('F и C перепутаны (F < C): расчёт не применяется, предупреждение, без падения', () => {
  state.ss = makeSs({ tareRows: [['Джин Монки 47', 700, 402, '', true, 300]] });
  const gin = itemsOf().find(it => it.name === 'Джин Монки 47');
  assert.equal(gin.density, 0, 'отрицательную плотность не используем');
  assert.equal(gin.densitySource, '');
  assert.match(gin.densityWarn, /разумных пределов/);
  assert.match(gin.densityWarn, /проверьте веса/);
  // Справочную на место мусора не подставляем: иначе ошибка останется незаметной.
  assert.notEqual(gin.density, 0.94);
  // И пишем в «Лог», чтобы владелец видел причину, а не только пустое поле.
  assert(state.log.some(line => String(line).includes('плотность вне разумных пределов')),
    'в лог записано предупреждение о мусорных весах');
  const r = save(baseRec({ item: 'Джин Монки 47', full: 0, openMl: null, weight: 1240 }));
  assert.equal(r.status, 'error');
  assert.match(r.error, /разумных пределов/);
  assert.equal(countRows().length, 0, 'строка не записана');
});

test('плотность 3,4 (вес тары в граммах вместо кг) отсекается диапазоном', () => {
  // (2800 − 402) / 0,7 = 3425,7 г/л = 3,426 г/мл — такую «плотность» не считаем.
  state.ss = makeSs({ tareRows: [['Джин Монки 47', 700, 402, '', true, 2800]] });
  const gin = itemsOf().find(it => it.name === 'Джин Монки 47');
  assert.equal(gin.density, 0);
  assert.equal(gin.densitySource, '');
  assert.match(gin.densityWarn, /0,70–1,60/);
});

test('F есть, а объёма B нет — расчёт невозможен, работает справочная', () => {
  state.ss = makeSs({ tareRows: [['Джин Монки 47', '', 402, '', true, 1058]] });
  const gin = itemsOf().find(it => it.name === 'Джин Монки 47');
  assert.equal(gin.density, 0.94);
  assert.equal(gin.densitySource, 'справочная');
  assert.equal(gin.densityWarn, '', 'пустой объём — не мусор, а «ещё не заполнено»');
});

test('границы 0,70 и 1,60 принимаются, 0,699 и 1,601 — нет', () => {
  const mk = (full, volume) => {
    state.ss = makeSs({ tareRows: [['Джин Монки 47', volume, 400, '', true, full]] });
    return itemsOf().find(it => it.name === 'Джин Монки 47');
  };
  // (400 − 400)? Нужен точный расчёт: ρ = (F − 400) / (B/1000).
  assert.equal(mk(890, 700).density, 0.7, '(890 − 400) / 0,7 = 0,700');
  assert.equal(mk(890, 700).densitySource, 'расчётная');
  assert.equal(mk(1520, 700).density, 1.6, '(1520 − 400) / 0,7 = 1,600');
  assert.equal(mk(889, 700).density, 0, '0,698 — вне пределов');
  assert.equal(mk(1521, 700).density, 0, '1,601 — вне пределов');
});

test('лист A–E мигрирует: F добавляется в конец, значения A–E не меняются', () => {
  state.ss = new FakeSpreadsheet([
    ['Лог', ['Время', 'Событие', 'Детали'], []],
    ['Списки', ['Причины списания', 'Зоны уборки', 'Активная инвентаризация', 'Места инвентаризации',
      'Места Gift-shop', 'Оформление приложения'], [['Бой', 'Бар', 'Октябрь', 'Склад', 'Кабинет', 'обычное']]],
    ['Опись', INV_HEADERS, [['Алкоголь', 'Крепкий', 'Джин Монки 47', 'мл', 700, 0, 0, true]]],
    ['Тара', TARE_HEADERS_5, [['Джин Монки 47', 700, 402, 0.95, true]]],
  ]);
  itemsOf(); // первое чтение config добавляет F
  const tara = state.ss.getSheetByName('Тара');
  assert.deepEqual(tara.cells[0].slice(0, 5), TARE_HEADERS_5, 'A–E не переставлены');
  assert.equal(tara.get(1, 6), 'вес_полной_г');
  assert.deepEqual(tara.cells[1].slice(0, 5), ['Джин Монки 47', 700, 402, 0.95, true], 'данные A–E на месте');
  assert.equal(tara.get(2, 6), '', 'F у старой строки пустая, не выдумана');
  // Повторное чтение не дублирует шапку и не меняет данные.
  itemsOf();
  assert.equal(tara.get(1, 6), 'вес_полной_г');
  assert.equal(tara.get(2, 6), '');
});

//  4. setupInventoryVolume(): шапки, перенос объёма из E, идемпотентность
// =====================================================================
test('setupInventoryVolume: шапки K/L/Q и заполнение K из E', () => {
  // Лист без новых столбцов: как у владельца до настройки.
  state.ss = new FakeSpreadsheet([
    ['Лог', ['Время', 'Событие', 'Детали'], []],
    ['Опись', INV_HEADERS, [
      ['Алкоголь', 'Крепкий', 'Джин', 'мл', 700, 0, 0, true],
      ['Алкоголь', 'Вино', 'Вино', 'мл', 750, 0, 0, true],
      ['Продукты', 'Фрукты', 'Лайм', 'г', 0, 0, 0, true],
      ['Продукты', 'Заморозка', 'Лёд', 'шт', 0, 0, 0, true],
    ]],
    ['Подсчёт', ['Дата', 'Инвентаризация'], []],
  ]);
  const msg = sandbox.setupInventoryVolume();
  const set = state.ss.getSheetByName('Опись');
  const cnt = state.ss.getSheetByName('Подсчёт');
  assert.equal(set.get(1, 11), 'Объём бутылки, л');
  assert.equal(set.get(1, 12), 'Объём не применяется');
  assert.equal(cnt.get(1, 17), 'Объём бутылки, л');
  assert.equal(set.get(2, 11), 0.7);
  assert.equal(set.get(3, 11), 0.75);
  assert.equal(set.get(4, 11), '', 'фрукты в граммах — без объёма');
  assert.equal(set.get(5, 11), '', 'штуки — без объёма');
  assert.match(msg, /Объём заполнен/);
});

test('setupInventoryVolume: заполненный K не затирается, повтор безопасен', () => {
  state.ss = new FakeSpreadsheet([
    ['Лог', ['Время', 'Событие', 'Детали'], []],
    ['Опись', INV_HEADERS, [
      ['Алкоголь', 'Крепкий', 'Джин', 'мл', 700, 0, 0, true, '', '', 1, false],
    ]],
    ['Подсчёт', COUNT_HEADERS, []],
  ]);
  sandbox.setupInventoryVolume();
  const first = state.ss.getSheetByName('Опись').get(2, 11);
  sandbox.setupInventoryVolume();
  assert.equal(first, 1, 'ручной объём владельца остался');
  assert.equal(state.ss.getSheetByName('Опись').get(2, 11), 1);
  assert.equal(state.ss.getSheetByName('Опись').get(2, 12), false, 'галочка не превратилась в текст');
});


// =====================================================================
//  5. setupTare(): лист «Тара» (6 колонок) и шапки R–U «Подсчёта»
// =====================================================================
test('setupTare: пустой лист старой схемы пересобирается под A–F', () => {
  state.ss = new FakeSpreadsheet([
    ['Лог', ['Время', 'Событие', 'Детали'], []],
    ['Опись', INV_HEADERS, [['Алкоголь', 'Крепкий', 'Джин', 'мл', 700, 0, 0, true]]],
    ['Подсчёт', COUNT_HEADERS, []],
    ['Тара', TARE_OLD_HEADERS, []],
  ]);
  const msg = sandbox.setupTare();
  const tara = state.ss.getSheetByName('Тара бутылок');
  const cnt = state.ss.getSheetByName('Подсчёт');
  assert.ok(tara, 'лист создан под новым именем');
  assert.equal(tara.get(1, 1), 'позиция');
  assert.equal(tara.get(1, 2), 'объём_мл');
  assert.equal(tara.get(1, 3), 'вес_пустой_г');
  assert.equal(tara.get(1, 4), 'плотность_вручную');
  assert.equal(tara.get(1, 5), 'активен');
  assert.equal(tara.get(1, 6), 'вес_полной_г', 'новая колонка — в конец');
  assert.equal(tara.get(1, 7), '', 'лишних колонок нет');
  assert.equal(cnt.get(1, 18), 'Плотность, г/мл');
  assert.equal(cnt.get(1, 19), 'Источник плотности');
  assert.equal(cnt.get(1, 20), 'Вес тары, г');
  assert.equal(cnt.get(1, 21), 'Объём по весу, мл');
  assert.equal(cnt.get(1, 22), 'Партии');
  assert.match(msg, /Тара/);
  // Повторный запуск ничего не ломает и не дублирует.
  const again = sandbox.setupTare();
  assert.match(again, /уже были/);
  assert.equal(state.ss.getSheetByName('Тара бутылок').get(1, 3), 'вес_пустой_г');
});

test('setupTare: пустые строки с FALSE в «активен» не мешают пересборке', () => {
  // В старом листе чекбоксы «активен» заполнены FALSE вниз — getLastRow()
  // возвращает 1000, но позиций нет: лист всё равно считается пустым.
  state.ss = new FakeSpreadsheet([
    ['Лог', ['Время', 'Событие', 'Детали'], []],
    ['Опись', INV_HEADERS, [['Алкоголь', 'Крепкий', 'Джин', 'мл', 700, 0, 0, true]]],
    ['Подсчёт', COUNT_HEADERS, []],
    ['Тара', TARE_OLD_HEADERS, [
      ['', '', '', '', '', '', false, ''],
      ['', '', '', '', '', '', false, ''],
    ]],
  ]);
  sandbox.setupTare();
  const tara = state.ss.getSheetByName('Тара бутылок');
  assert.ok(tara, 'лист создан под новым именем');
  assert.equal(tara.get(1, 3), 'вес_пустой_г', 'шапка пересобрана под A–F');
  assert.equal(tara.get(1, 5), 'активен');
  assert.equal(tara.get(1, 6), 'вес_полной_г');
});

test('setupTare: лист с данными не пересобирается', () => {
  state.ss = new FakeSpreadsheet([
    ['Лог', ['Время', 'Событие', 'Детали'], []],
    ['Опись', INV_HEADERS, [['Алкоголь', 'Крепкий', 'Джин', 'мл', 700, 0, 0, true]]],
    ['Подсчёт', COUNT_HEADERS, []],
    ['Тара', TARE_OLD_HEADERS, [['Джин', 700, 1058, 402, 0.937, '', true, 'x']]],
  ]);
  sandbox.setupTare();
  const tara = state.ss.getSheetByName('Тара');
  assert.equal(tara.get(1, 3), 'вес_полной_г', 'шапку с данными не трогаем');
  assert.equal(tara.get(2, 3), 1058, 'данные на месте');
});

// =====================================================================
//  Итог
// =====================================================================
const failed = results.filter(r => r[0] === 'fail');
for (const [status, name, err] of results) {
  if (status === 'ok') console.log('✓ ' + name);
  else { console.log('✗ ' + name); console.log('   ' + (err && err.message || err)); }
}
console.log(`\n${results.length - failed.length}/${results.length} проверок пройдено`);
if (failed.length) process.exit(1);
