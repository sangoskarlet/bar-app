// =====================================================================
//  ЁМКОСТИ: РЕЕСТР И ТРИ СПОСОБА СЧЁТА (БЭКЕНД)
//
//  Проверяет серверную часть без сети и без Google (таблица-заглушка):
//    * лист «Ёмкости» создаётся сам, читается с весами, дублями и «активен»;
//    * код не уникален: в подсчёте берётся ПЕРВАЯ активная запись;
//    * «В упаковке»: 3 пачки × 100 г = 300 г, столбцы W/AA/AB;
//    * «В ёмкости»: 450 − 320 = 130, 400 − 290 = 110, итог 240 по двум
//      партиям, столбцы W–Z и разбивка V;
//    * ёмкость без веса — ошибка, ноль не подставляем;
//    * ёмкость для мл-позиции переводится по плотности, без плотности — ошибка;
//    * «Россыпь» — вес как есть, без вычитания;
//    * прежние записи (полные × объём + открытая) не изменились;
//    * быстрое добавление ёмкости идемпотентно по ID;
//    * setupContainers() пишет шапки M и W–AB, повторный запуск безопасен.
//
//  Запуск: node tools/test-inventory-containers.mjs
// =====================================================================

import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';

const CODE = fs.readFileSync(new URL('../apps-script/Код.gs', import.meta.url), 'utf8');

// ---------- таблица-заглушка (как в test-inventory-volume.mjs) ----------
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
  Utilities: { formatDate: () => '2026-12-10' },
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

const INV_HEADERS = ['Категория', 'Вид', 'Позиция', 'Ед. учёта', 'Объём тары', 'Вес пустой тары, г',
  'Плотность', 'Показывать', 'Код', 'Ед. в учётной системе', 'Объём бутылки, л',
  'Объём не применяется', 'нетто_упаковки_г'];
const COUNT_HEADERS = ['Дата', 'Инвентаризация', 'Сотрудник', 'Место', 'Категория', 'Вид', 'Позиция', 'Полных',
  'Открытая, мл', 'Открытая, вес г', 'Итого', 'Ед.', 'Актуально', 'Комментарий', 'Получено', 'ID записи'];
const CONTAINER_HEADERS = ['код', 'название', 'тип', 'вес_г', 'объём_мл', 'фото', 'заметка', 'активен', 'ID записи'];
const TARE_HEADERS = ['позиция', 'объём_мл', 'вес_пустой_г', 'плотность_вручную', 'активен', 'вес_полной_г'];

const INV_ROWS = [
  //            категория, вид, название, ед., E(мл), тара, плотн., показ, код, ед.сист, K, L, M(нетто)
  ['Алкоголь', 'Крепкий', 'Джин Монки 47', 'мл', 700, 0, 0, true, '', '', 0.7, false, 0],
  ['Продукты', 'Чай и кофе', 'Чай чёрный листовой', 'г', 0, 0, 0, true, '', '', '', false, 100],
  ['Продукты', 'Чай и кофе', 'Чай зелёный развесной', 'г', 0, 0, 0, true, '', '', '', false, 0],
  ['Продукты', 'Фрукты', 'Лайм', 'г', 0, 0, 0, true, '', '', '', false, 0],
  ['Прочее', 'Жидкое', 'Жидкость без плотности', 'мл', 0, 0, 0, true, '', '', '', false, 0],
  ['Продукты', 'Заморозка', 'Лёд', 'шт', 0, 0, 0, true, '', '', '', false, 0],
];

const CONTAINER_ROWS = [
  ['3', 'Банка стекло 0,5 с крышкой', 'банка', 320, 500, '', '', true, 'c3'],
  ['7', 'Банка стекло 0,3', 'банка', 290, 300, '', '', true, 'c7'],
  ['9', 'Пакет заводской чай', 'пакет', '', '', '', '', true, 'c9'],
  ['3', 'Дубль кода', 'банка', 999, 500, '', '', true, 'c3dup'],
  ['20', 'Банка выключенная', 'банка', 300, 500, '', '', false, 'c20'],
  ['5', 'Гастро 1/6 нерж.', 'гастро 1/6', 180, 1000, '', '', true, 'c5'],
];

function makeSs({ invRows = INV_ROWS, countRows = [], tareRows = [], containerRows = CONTAINER_ROWS } = {}) {
  return new FakeSpreadsheet([
    ['Сотрудники', ['Имя', 'PIN', 'Роль', 'Активен'], [['Анна', '1234', 'бармен', true]]],
    ['Справочник', ['Позиция', 'Ед.', 'Категория', 'Показывать'], [['Мята', 'г', 'Зелень', true]]],
    ['Списки', ['Причины списания', 'Зоны уборки', 'Активная инвентаризация', 'Места инвентаризации',
      'Места Gift-shop', 'Оформление приложения'], [['Бой', 'Бар', 'Октябрь', 'Склад', 'Кабинет', 'обычное']]],
    ['Лог', ['Время', 'Событие', 'Детали'], []],
    ['Опись', INV_HEADERS, invRows],
    ['Подсчёт', COUNT_HEADERS, countRows],
    ['Тара', TARE_HEADERS, tareRows],
    ['Ёмкости', CONTAINER_HEADERS, containerRows],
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
const containersOf = () => sandbox.containers_(state.ss);

let seq = 0;
function save(rec) {
  const sheet = state.ss.getSheetByName('Подсчёт');
  const id = 'test-' + String(++seq).padStart(4, '0');
  return sandbox.saveInventory_(state.ss, sheet, { name: 'Анна' }, {
    session: 'Октябрь', location: 'Склад', ...rec,
  }, id, new Date(), new Date(), '');
}
function baseRec(extra = {}) {
  return {
    category: 'Продукты', item: 'Чай чёрный листовой', full: 0, openMl: null, weight: null, ...extra,
  };
}
function submitContainer(rec, id) {
  return sandbox.submit_([{
    id: id || 'cont-' + String(++seq).padStart(4, '0'),
    type: 'container', name: 'Анна', pin: '1234', createdAt: new Date().toISOString(),
    ...rec,
  }]);
}

// Стартовая таблица: без неё SpreadsheetApp.openById вернёт null.
state.ss = makeSs();

// =====================================================================
//  1. Реестр ёмкостей
// =====================================================================
test('containers_: читает код, название, тип, вес, объём, активность и ID', () => {
  const list = containersOf();
  assert.equal(list.length, 6);
  const c3 = list.find(c => c.code === '3');
  assert.equal(c3.weightG, 320);
  assert.equal(c3.volumeMl, 500);
  assert.equal(c3.active, true);
  assert.equal(c3.id, 'c3');
  const off = list.find(c => c.code === '20');
  assert.equal(off.active, false);
  const noWeight = list.find(c => c.code === '9');
  assert.equal(noWeight.weightG, 0, 'пустой вес — 0, не выдуманное число');
});

test('containerByCode_: первая АКТИВНАЯ запись по коду; выключенная не находится', () => {
  const list = containersOf();
  assert.equal(sandbox.containerByCode_(list, '3').weightG, 320, 'дубль 999 не должен победить');
  assert.equal(sandbox.containerByCode_(list, ' 3 ').weightG, 320, 'пробелы не мешают');
  assert.equal(sandbox.containerByCode_(list, '20'), null, 'выключенная не выбирается');
  assert.equal(sandbox.containerByCode_(list, '9').weightG, 0, 'без веса найти можно');
  assert.equal(sandbox.containerByCode_(list, '99'), null);
});

test('containers_: лист создаётся сам с новым именем «Ёмкости (банки, гастро)»', () => {
  state.ss = makeSs({ containerRows: [] });
  state.ss.sheets.delete('Ёмкости');
  const list = containersOf();
  assert.equal(list.length, 0);
  const sh = state.ss.getSheetByName('Ёмкости (банки, гастро)');
  assert.ok(sh, 'лист создан под новым именем');
  assert.equal(sh.get(1, 1), 'код');
  assert.equal(sh.get(1, 9), 'ID записи');
  state.ss = makeSs();
});

test('синонимы: старое имя «Ёмкости» читается, если нового листа нет', () => {
  state.ss = makeSs();
  assert.equal(containersOf().length, CONTAINER_ROWS.length);
});

test('синонимы: новый лист важнее старого, если в таблице оба', () => {
  state.ss = makeSs();
  const fresh = new FakeSheet('Ёмкости (банки, гастро)', CONTAINER_HEADERS,
    [['77', 'Новая банка', 'банка', 111, 500, '', '', true, 'new']]);
  state.ss.sheets.set(fresh.name, fresh);
  const list = containersOf();
  assert.equal(list.length, 1);
  assert.equal(list[0].code, '77');
  state.ss = makeSs();
});

test('синонимы: лист «Тара» читается, если «Тара бутылок» ещё нет', () => {
  state.ss = makeSs({ tareRows: [['Джин Монки 47', 700, 489, '', true, 1170]] });
  const gin = byName('Джин Монки 47');
  assert.equal(gin.tare, 489, 'старое имя найдено через helper');
  state.ss = makeSs();
});

test('синонимы: лист «Тара бутылок» читается после переименования', () => {
  state.ss = makeSs({ tareRows: [['Джин Монки 47', 700, 489, '', true, 1170]] });
  const sh = state.ss.getSheetByName('Тара');
  state.ss.sheets.delete('Тара');
  sh.name = 'Тара бутылок';
  state.ss.sheets.set(sh.name, sh);
  const gin = byName('Джин Монки 47');
  assert.equal(gin.tare, 489, 'новое имя найдено');
  state.ss = makeSs();
});

// =====================================================================
//  2. Опись: нетто упаковки читается
// =====================================================================
test('inventoryItems_: нетто упаковки из M; старые поля не изменились', () => {
  const tea = byName('Чай чёрный листовой');
  assert.equal(tea.packNetG, 100);
  assert.equal(tea.unit, 'г');
  assert.equal(byName('Чай зелёный развесной').packNetG, 0);
  assert.equal(byName('Джин Монки 47').bottleL, 0.7);
  assert.equal(byName('Джин Монки 47').packNetG, 0);
});

// =====================================================================
//  3. «В упаковке»
// =====================================================================
test('упаковка: 3 пачки × 100 г = 300 г, столбцы W/AA/AB', () => {
  state.ss = makeSs();
  const r = save(baseRec({ mode: 'упаковка', packs: 3, packNetG: 100 }));
  assert.equal(r.status, 'saved', JSON.stringify(r));
  assert.equal(r.total, 300);
  const row = lastCount();
  assert.equal(row[10], 300, 'Итого K');
  assert.equal(row[22], 'упаковка', 'W Режим');
  assert.equal(row[23], '', 'X Ёмкость пустая');
  assert.equal(row[24], '', 'Y Брутто пустое');
  assert.equal(row[25], '', 'Z Тара ёмкости пустая');
  assert.equal(row[26], 100, 'AA Нетто упаковки');
  assert.equal(row[27], 3, 'AB Пачек');
  assert.equal(row[7], 0, 'Полных 0');
});

test('упаковка: 0 пачек — это 0, а не ошибка', () => {
  const r = save(baseRec({ mode: 'упаковка', packs: 0 }));
  assert.equal(r.status, 'saved');
  assert.equal(r.total, 0);
});

test('упаковка: у позиции без нетто — понятная ошибка', () => {
  const r = save(baseRec({ item: 'Чай зелёный развесной', mode: 'упаковка', packs: 3 }));
  assert.equal(r.status, 'error');
  assert.match(r.error, /нетто_упаковки_г/);
});

test('упаковка: отрицательное число пачек — ошибка', () => {
  const r = save(baseRec({ mode: 'упаковка', packs: -1 }));
  assert.equal(r.status, 'error');
  assert.match(r.error, /пачек/i);
});

test('упаковка не для штучных позиций', () => {
  const r = save(baseRec({ category: 'Продукты', item: 'Лёд', mode: 'упаковка', packs: 1 }));
  assert.equal(r.status, 'error');
  assert.match(r.error, /штучных/);
});

// =====================================================================
//  4. «В ёмкости»
// =====================================================================
test('ёмкость: 450 г − 320 г (№3) = 130 г; W–Z и разбивка V', () => {
  state.ss = makeSs();
  const r = save(baseRec({ mode: 'ёмкость', parties: [{ kind: 'container', container: '3', gross: 450 }] }));
  assert.equal(r.status, 'saved', JSON.stringify(r));
  assert.equal(r.total, 130);
  const row = lastCount();
  assert.equal(row[10], 130, 'Итого K');
  assert.equal(row[22], 'ёмкость', 'W Режим');
  assert.equal(row[23], '3', 'X Ёмкость');
  assert.equal(row[24], 450, 'Y Брутто');
  assert.equal(row[25], 320, 'Z Тара ёмкости');
  assert.equal(row[26], '', 'AA нетто упаковки пустое');
  assert.equal(row[27], '', 'AB пачек пустое');
  assert.match(String(row[21]), /ёмкость №3: 450−320=130г/, 'V Партии: ' + row[21]);
});

test('ёмкость: две банки — две партии, итог 240 г', () => {
  const r = save(baseRec({
    mode: 'ёмкость',
    parties: [
      { kind: 'container', container: '3', gross: 450 },
      { kind: 'container', container: '7', gross: 400 },
    ],
  }));
  assert.equal(r.status, 'saved', JSON.stringify(r));
  assert.equal(r.total, 240);
  const row = lastCount();
  assert.equal(row[10], 240);
  assert.equal(row[23], '3, 7', 'X Ёмкость — оба кода');
  assert.equal(row[24], 850, 'Y Брутто сумма');
  assert.equal(row[25], 610, 'Z Тара сумма');
  assert.match(String(row[21]), /№3.*130г.*№7.*110г/, 'V Партии: ' + row[21]);
});

test('ёмкость: одиночная запись без массива партий тоже принимается', () => {
  const r = save(baseRec({ mode: 'ёмкость', container: '3', gross: 450 }));
  assert.equal(r.status, 'saved', JSON.stringify(r));
  assert.equal(r.total, 130);
});

test('ёмкость без веса: ошибка, ноль не подставляем', () => {
  const r = save(baseRec({ mode: 'ёмкость', parties: [{ kind: 'container', container: '9', gross: 450 }] }));
  assert.equal(r.status, 'error');
  assert.match(r.error, /не задан вес/);
});

test('ёмкость не из реестра: ошибка со ссылкой на лист', () => {
  const r = save(baseRec({ mode: 'ёмкость', parties: [{ kind: 'container', container: '99', gross: 450 }] }));
  assert.equal(r.status, 'error');
  assert.match(r.error, /Нет ёмкости №99/);
});

test('брутто не больше веса ёмкости: ошибка', () => {
  const r = save(baseRec({ mode: 'ёмкость', parties: [{ kind: 'container', container: '3', gross: 300 }] }));
  assert.equal(r.status, 'error');
  assert.match(r.error, /не больше веса ёмкости/);
});

test('ёмкость для мл: граммы переводятся по плотности 0,94', () => {
  const r = save({
    category: 'Алкоголь', item: 'Джин Монки 47', mode: 'ёмкость', full: 0, openMl: null, weight: null,
    parties: [{ kind: 'container', container: '3', gross: 500 }],
  });
  assert.equal(r.status, 'saved', JSON.stringify(r));
  // (500 − 320) / 0,94 = 191,489… → 191,5 мл
  assert.ok(Math.abs(r.total - 191.5) < 0.01, 'итог: ' + r.total);
});

test('ёмкость для мл без плотности: ошибка, а не выдуманные мл', () => {
  const r = save({
    category: 'Прочее', item: 'Жидкость без плотности', mode: 'ёмкость', full: 0, openMl: null, weight: null,
    parties: [{ kind: 'container', container: '3', gross: 500 }],
  });
  assert.equal(r.status, 'error');
  assert.match(r.error, /Нет плотности/);
});

// =====================================================================
//  5. «Россыпь» и прежние записи
// =====================================================================
test('россыпь: 300 г как есть, режим W = россыпь', () => {
  const r = save(baseRec({ mode: 'россыпь', openMl: 300 }));
  assert.equal(r.status, 'saved');
  assert.equal(r.total, 300);
  const row = lastCount();
  assert.equal(row[10], 300);
  assert.equal(row[22], 'россыпь');
});

test('старая запись (без mode): 2 × 0,5 л + 150 мл = 1150, W пустая', () => {
  const r = save(baseRec({ category: 'Алкоголь', item: 'Джин Монки 47', full: 2, openMl: 150, volumeL: 0.5 }));
  assert.equal(r.status, 'saved', JSON.stringify(r));
  assert.equal(r.total, 1150);
  const row = lastCount();
  assert.equal(row[10], 1150);
  assert.equal(row[22], '', 'режим не выдумываем старому клиенту');
});

test('прежние бутылочные партии не сломались', () => {
  const r = save({
    category: 'Алкоголь', item: 'Джин Монки 47', full: 0, openMl: null, weight: null,
    mode: 'бутылки',
    parties: [{ volumeL: 0.7, full: 1, openMl: 150 }, { volumeL: 0.5, full: 1, openMl: 50 }],
  });
  assert.equal(r.status, 'saved', JSON.stringify(r));
  assert.equal(r.total, 0.7 * 1000 + 150 + 500 + 50);
  const row = lastCount();
  assert.equal(row[22], 'бутылки');
  assert.equal(row[23], '', 'ёмкость не пишется в бутылочную партию');
});

// =====================================================================
//  6. Быстрое добавление ёмкости
// =====================================================================
test('быстрое добавление: строка в листе, ID, возврат ёмкости', () => {
  state.ss = makeSs();
  const before = containersOf().length;
  const res = submitContainer({ code: '18', containerName: 'банка №18', containerType: 'банка', weightG: 250 });
  assert.equal(res.ok, true);
  assert.equal(res.results[0].status, 'saved');
  const list = containersOf();
  assert.equal(list.length, before + 1);
  const c = list.find(x => x.code === '18');
  assert.equal(c.weightG, 250);
  assert.equal(c.type, 'банка');
  assert.equal(c.name, 'банка №18');
  assert.equal(c.active, true);
});

test('быстрое добавление идемпотентно: повтор с тем же ID — duplicate', () => {
  const id = 'cont-dup-0001';
  const rec = { id, type: 'container', name: 'Анна', pin: '1234', code: '19', containerName: 'банка №19', containerType: 'банка', weightG: 200 };
  const a = sandbox.submit_([rec]);
  assert.equal(a.results[0].status, 'saved');
  const b = sandbox.submit_([rec]);
  assert.equal(b.results[0].status, 'duplicate');
});

test('быстрое добавление без номера — ошибка', () => {
  const res = submitContainer({ code: '', containerType: 'банка', weightG: 100 });
  assert.equal(res.results[0].status, 'error');
  assert.match(res.results[0].error, /номер/i);
});

test('быстрое добавление: дубль кода не блокируется', () => {
  const res = submitContainer({ code: '3', containerName: 'ещё одна банка №3', containerType: 'банка', weightG: 333 });
  assert.equal(res.results[0].status, 'saved');
  assert.equal(containersOf().filter(c => c.code === '3').length, 3, 'дубли разрешены');
});

// =====================================================================
//  7. setupContainers(): шапки M и W–AB, безопасный повтор
// =====================================================================
test('setupContainers: шапки M, W–AB и лист «Ёмкости (банки, гастро)»', () => {
  state.ss = makeSs({ containerRows: [] });
  state.ss.sheets.delete('Ёмкости');
  const msg = sandbox.setupContainers();
  assert.match(msg, /Ёмкости/);
  const opt = state.ss.getSheetByName('Опись');
  assert.equal(opt.get(1, 13), 'нетто_упаковки_г');
  const cnt = state.ss.getSheetByName('Подсчёт');
  assert.equal(cnt.get(1, 23), 'Режим');
  assert.equal(cnt.get(1, 24), 'Ёмкость');
  assert.equal(cnt.get(1, 25), 'Брутто, г');
  assert.equal(cnt.get(1, 26), 'Тара ёмкости, г');
  assert.equal(cnt.get(1, 27), 'Нетто упаковки, г');
  assert.equal(cnt.get(1, 28), 'Пачек');
  const sh = state.ss.getSheetByName('Ёмкости (банки, гастро)');
  assert.equal(sh.get(1, 1), 'код');
  assert.equal(sh.get(1, 9), 'ID записи');
});

test('setupContainers: повторный запуск не дублирует и не затирает данные', () => {
  state.ss = makeSs();
  state.ss.getSheetByName('Опись').set(2, 13, 77);
  state.ss.getSheetByName('Ёмкости').set(2, 2, 'моя банка');
  sandbox.setupContainers();
  sandbox.setupContainers();
  assert.equal(state.ss.getSheetByName('Опись').get(2, 13), 77);
  assert.equal(state.ss.getSheetByName('Ёмкости').get(2, 2), 'моя банка');  assert.equal(containersOf().filter(c => c.code === '3').length, 2, 'строки не размножились');
});

// =====================================================================
//  Итог
// =====================================================================
let failed = 0;
results.forEach(([status, name, err]) => {
  if (status === 'ok') console.log('✓ ' + name);
  else {
    failed++;
    console.log('✗ ' + name + '\n  ' + (err && err.message ? err.message : err));
  }
});
console.log(`\n${results.length - failed}/${results.length} проверок пройдено.`);
if (failed) process.exit(1);
