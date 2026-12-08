// =====================================================================
//  ТЕСТЫ ЛИСТА «ТАРА»: ТОЛЬКО НАЗВАНИЯ
//
//  Проверяет tools/tara-seed.mjs без браузера и без Google:
//    * по строке на каждую позицию Описи, порядок как в Описи;
//    * заполнены только «позиция» и «активен»;
//    * объём, вес пустой тары и плотность — пустые (их не выдумываем);
//    * шапка A–F: пять старых колонок и «вес_полной_г» в конце, без «источника»;
//    * пустой справочник не падает.
//
//  Запуск: node tools/test-tara-seed.mjs
// =====================================================================

import assert from 'node:assert/strict';
import {
  TARE_HEADERS, TARE_ACTIVE, buildTareRows, tareSheetValues, summarise, inventoryItems,
} from './tara-seed.mjs';

const results = [];
function test(name, fn) {
  try { fn(); results.push(['OK', name]); }
  catch (e) { results.push(['FAIL', name + ' — ' + (e && e.message || e)]); }
}

const item = (name, category = 'Алкоголь') => ({ name, category, kind: 'Виски', unit: 'мл', volume: 700 });

test('шапка A–F: «вес_полной_г» в конце, без «источника»', () => {
  assert.deepEqual(TARE_HEADERS, ['позиция', 'объём_мл', 'вес_пустой_г', 'плотность_вручную', 'активен', 'вес_полной_г']);
  assert.equal(TARE_HEADERS.length, 6);
  assert.equal(TARE_HEADERS[5], 'вес_полной_г');
  assert.equal(TARE_HEADERS.includes('источник'), false);
});

test('по строке на каждую позицию, порядок как в Описи', () => {
  const cfg = { inventory: { items: [item('Виски Дюарс', 'Алкоголь'), item('Саперави', 'Вино'), item('Мята', 'Продукты')] } };
  const rows = buildTareRows(cfg);
  assert.equal(rows.length, 3);
  assert.deepEqual(rows.map(r => r.name), ['Виски Дюарс', 'Саперави', 'Мята']);
});

test('заполнены только позиция и «активен», остальное пусто', () => {
  const values = tareSheetValues(buildTareRows({ inventory: { items: [item('Виски Дюарс')] } }));
  assert.deepEqual(values, [['Виски Дюарс', '', '', '', 'да', '']]);
  assert.equal(TARE_ACTIVE, 'да');
});

test('объём, веса и плотность НЕ подставляются, даже если они есть в Описи', () => {
  // В Описи у виски объём 700 мл и мог бы быть вес тары — в «Тару» это не идёт.
  const cfg = { inventory: { items: [{ name: 'Виски Дюарс', category: 'Алкоголь', kind: 'Виски', unit: 'мл', volume: 700, tare: 430, density: 0.945 }] } };
  const [row] = tareSheetValues(buildTareRows(cfg));
  assert.equal(row[1], '');
  assert.equal(row[2], '');
  assert.equal(row[3], '');
  assert.equal(row[5], '', 'вес полной тоже не выдумываем');
});

test('названия с кавычками, запятыми и «ё» не меняются', () => {
  const names = ['Вино «Розовое», 0.75', 'Книга "Эрмитаж"', 'Ёжевичный инфьюз ПФ'];
  const rows = tareSheetValues(buildTareRows({ inventory: { items: names.map(n => item(n)) } }));
  assert.deepEqual(rows.map(r => r[0]), names);
});

test('сводка по категориям', () => {
  const cfg = { inventory: { items: [item('A', 'Алкоголь'), item('B', 'Алкоголь'), item('C', 'Вино')] } };
  const s = summarise(buildTareRows(cfg));
  assert.equal(s.rows, 3);
  assert.deepEqual(s.byCategory, { 'Алкоголь': 2, 'Вино': 1 });
});

test('пустой справочник не падает', () => {
  assert.deepEqual(inventoryItems({}), []);
  assert.deepEqual(buildTareRows({}), []);
  assert.deepEqual(tareSheetValues([]), []);
  assert.equal(summarise([]).rows, 0);
});

test('позиции без названия отсекаются (их не бывает в config, но и падать не должны)', () => {
  const rows = buildTareRows({
    inventory: { items: [{ name: '', category: 'Прочее' }, { name: 'Мята', category: 'Продукты' }] },
  });
  assert.deepEqual(tareSheetValues(rows), [['Мята', '', '', '', 'да', '']]);
});

const failed = results.filter(r => r[0] === 'FAIL');
results.forEach(([st, name]) => console.log(st + '  ' + name));
console.log('\n' + (results.length - failed.length) + ' из ' + results.length + ' прошли');
if (failed.length) process.exit(1);
