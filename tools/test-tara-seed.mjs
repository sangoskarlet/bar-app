// =====================================================================
//  ТЕСТЫ ПРАВИЛ ЛИСТА «ТАРА»: ОБЪЁМ И ВЕС ПУСТОЙ ТАРЫ
//
//  Проверяет tools/tara-seed.mjs без браузера и без Google:
//  объём из Описи, объём из названия, однозначная категория;
//  НИЧЕГО НЕ УГАДЫВАЕТСЯ: где тип тары не определён — вес пустой;
//  игристое/шампанское нарочно без веса (толстая бутылка);
//  каждая строка с весом помечена «справочно», активна и без плотности.
//
//  Запуск: node tools/test-tara-seed.mjs
// =====================================================================

import assert from 'node:assert/strict';
import {
  TARE_HEADERS, tareRow, tareVolume, tareFamily, volumeFromName,
  buildTareRows, tareSheetValues, summarise,
} from './tara-seed.mjs';

const results = [];
function test(name, fn) {
  try { fn(); results.push(['OK', name]); }
  catch (e) { results.push(['FAIL', name + ' — ' + (e && e.message || e)]); }
}

const item = (o) => Object.assign({ category: '', kind: '', name: '', unit: 'мл', volume: 0 }, o);

test('объём из Описи: 700 мл у виски', () => {
  const it = item({ category: 'Алкоголь', kind: 'Виски', name: 'Виски Дюарс 15 лет Монарх', volume: 700 });
  assert.equal(tareVolume(it).ml, 700);
  assert.equal(tareVolume(it).from, 'опись');
});

test('объём из названия: 0,5 / 0,33 / 0.,33 / 1 л / 973мл', () => {
  assert.equal(volumeFromName('Мюнхов Лагер 0,5'), 500);
  assert.equal(volumeFromName('Ла Траппе Блонд бут 0.,33'), 330);
  assert.equal(volumeFromName('Вода 1 л'), 1000);
  assert.equal(volumeFromName('Молоко БАР 1уп-973мл'), 973);
  assert.equal(volumeFromName('Циндао 0,64'), 640);
});

test('годы и граммы объёмом не считаются', () => {
  assert.equal(volumeFromName('Виски Дюарс 15 лет Монарх'), 0);
  assert.equal(volumeFromName('Виски Касл Камус 12лет'), 0);
  assert.equal(volumeFromName('Лед заказной 124гр'), 0);
  assert.equal(volumeFromName('Сертификат 10000'), 0);
  assert.equal(volumeFromName('Заказ на 15 литров'), 15000);
});

test('категория вино → 750 и вес 400 справочно', () => {
  const it = item({ category: 'Вино', kind: 'Красное', name: 'Саперави кр.сух' });
  const r = tareRow(it);
  assert.equal(r.volume, 750);
  assert.equal(r.grams, 400);
  assert.equal(r.source, 'справочно');
});

test('игристое и шампанское — объём 750, но вес пустой (толстая бутылка)', () => {
  for (const kind of ['Игристое', 'Розовое']) {
    const r = tareRow(item({ category: 'Вино', kind, name: 'Шампань Моэт и Шандон Розе Империаль игр.роз' }));
    assert.equal(r.volume, 750);
    assert.equal(r.grams, '');
    assert.equal(r.source, '');
  }
  assert.equal(tareFamily({ category: 'Вино', kind: 'Игристое', name: 'Просекко' }), 'wine_sparkling');
});

test('крепкое 0,7 → 430; 1,0 → 520; 0,5 → 380; 0,2 — веса нет', () => {
  assert.equal(tareRow(item({ category: 'Алкоголь', kind: 'Виски', name: 'Джек Дэниелс', volume: 700 })).grams, 430);
  assert.equal(tareRow(item({ category: 'Алкоголь', kind: 'Аперитивы и биттеры', name: 'Мартини Бьянко', volume: 1000 })).grams, 520);
  assert.equal(tareRow(item({ category: 'Алкоголь', kind: 'Водка и настойки', name: 'Финляндия', volume: 500 })).grams, 380);
  assert.equal(tareRow(item({ category: 'Алкоголь', kind: 'Аперитивы и биттеры', name: 'Ангостура', volume: 200 })).grams, '');
});

test('пиво 0,5 → 200, 0,33 → 170, 0,64 — веса нет', () => {
  assert.equal(tareRow(item({ category: 'Пиво и сидр', kind: 'Бутылочное', name: 'Мюнхов Лагер 0,5', unit: 'шт' })).grams, 200);
  assert.equal(tareRow(item({ category: 'Пиво и сидр', kind: 'Бутылочное', name: 'Ла Траппе Блонд бут 0.,33', unit: 'шт' })).grams, 170);
  assert.equal(tareRow(item({ category: 'Пиво и сидр', kind: 'Бутылочное', name: 'Циндао 0,64', unit: 'шт' })).grams, '');
});

test('разливное пиво — кег, а не бутылка: объёма и веса нет', () => {
  const r = tareRow(item({ category: 'Пиво и сидр', kind: 'Разливное', name: 'Шпатен Мюнхен св' }));
  assert.equal(r.volume, '');
  assert.equal(r.grams, '');
  assert.equal(r.family, '');
});

test('ПФ и продукты: объёма нет — вес не выдумываем', () => {
  for (const it of [
    item({ category: 'Заготовки (ПФ)', kind: 'Батчи коктейлей', name: 'Негрони ПФ' }),
    item({ category: 'Продукты', kind: 'Фрукты, ягоды, зелень', name: 'Мята', unit: 'г' }),
    item({ category: 'Gift-shop', kind: 'Книги', name: 'Книга "Эрмитаж"', unit: 'шт' }),
  ]) {
    const r = tareRow(it);
    assert.equal(r.volume, '');
    assert.equal(r.grams, '');
    assert.equal(r.source, '');
  }
});

test('строка листа: 6 колонок, «да», плотность пустая', () => {
  assert.deepEqual(TARE_HEADERS, ['позиция', 'объём_мл', 'вес_пустой_г', 'плотность_вручную', 'активен', 'источник']);
  const [row] = tareSheetValues([tareRow(item({ category: 'Вино', kind: 'Белое', name: 'Рислинг', volume: 750 }))]);
  assert.deepEqual(row, ['Рислинг', 750, 400, '', 'да', 'справочно']);
  assert.equal(row.length, TARE_HEADERS.length);
});

test('вес только со пометкой «справочно», без веса — источник пустой', () => {
  const rows = [
    tareRow(item({ category: 'Вино', kind: 'Белое', name: 'Рислинг', volume: 750 })),
    tareRow(item({ category: 'Заготовки (ПФ)', kind: 'Батчи коктейлей', name: 'Негрони ПФ' })),
  ];
  assert.equal(rows[0].source, 'справочно');
  assert.equal(rows[1].source, '');
  assert.ok(rows.every(r => r.density === ''), 'плотность_вручную должна быть пустой');
  assert.ok(rows.every(r => r.active === 'да'), 'активен должен быть «да»');
});

test('сводка на маленьком справочнике', () => {
  const cfg = { inventory: { items: [
    item({ category: 'Вино', kind: 'Белое', name: 'Рислинг', volume: 750 }),
    item({ category: 'Алкоголь', kind: 'Джин', name: 'Бомбей Сапфир', volume: 700 }),
    item({ category: 'Заготовки (ПФ)', kind: 'Батчи коктейлей', name: 'Негрони ПФ' }),
  ] } };
  const rows = buildTareRows(cfg);
  const s = summarise(rows);
  assert.equal(s.rows, 3);
  assert.equal(s.withWeight, 2);
  assert.equal(s.withVolume, 2);
  assert.equal(s.withoutVolume, 1);
  assert.equal(s.volume['750'], 1);
  assert.equal(s.volume['700'], 1);
  assert.equal(s.volume.none, 1);
});

test('пустой справочник не падает', () => {
  assert.deepEqual(buildTareRows({}), []);
  assert.equal(summarise([]).rows, 0);
});

const failed = results.filter(r => r[0] === 'FAIL');
results.forEach(([st, name]) => console.log(st + '  ' + name));
console.log('\n' + (results.length - failed.length) + ' из ' + results.length + ' прошли');
if (failed.length) process.exit(1);
