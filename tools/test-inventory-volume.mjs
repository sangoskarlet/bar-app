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
        setAllowInvalid() { return obj; },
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

function makeSs({ invRows = INV_ROWS, countRows = [] } = {}) {
  return new FakeSpreadsheet([
    ['Сотрудники', ['Имя', 'PIN', 'Роль', 'Активен'], [['Анна', '1234', 'бармен', true]]],
    ['Справочник', ['Позиция', 'Ед.', 'Категория', 'Показывать'], [['Мята', 'г', 'Зелень', true]]],
    ['Списки', ['Причины списания', 'Зоны уборки', 'Активная инвентаризация', 'Места инвентаризации',
      'Места Gift-shop', 'Оформление приложения'], [['Бой', 'Бар', 'Октябрь', 'Склад', 'Кабинет', 'обычное']]],
    ['Лог', ['Время', 'Событие', 'Детали'], []],
    ['Опись', INV_HEADERS, invRows],
    ['Подсчёт', COUNT_HEADERS, countRows],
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

test('старая формула с весом не сломана: (вес − тара) / плотность', () => {
  state.ss = makeSs({
    invRows: [['Алкоголь', 'Крепкий', 'Весовая', 'мл', 700, 400, 0.95, true, '', '', '', false]],
  });
  const r = save(baseRec({ item: 'Весовая', weight: 1100, openMl: null, volumeL: 0.7 }));
  // open = (1100 − 400) / 0,95 = 736,8; итог = 2 × 700 + 736,8 = 2136,8
  assert.equal(r.status, 'saved');
  assert.equal(r.total, 2136.8);
});

// =====================================================================
//  3. setupInventoryVolume(): шапки, перенос объёма из E, идемпотентность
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
//  Итог
// =====================================================================
const failed = results.filter(r => r[0] === 'fail');
for (const [status, name, err] of results) {
  if (status === 'ok') console.log('✓ ' + name);
  else { console.log('✗ ' + name); console.log('   ' + (err && err.message || err)); }
}
console.log(`\n${results.length - failed.length}/${results.length} проверок пройдено`);
if (failed.length) process.exit(1);
