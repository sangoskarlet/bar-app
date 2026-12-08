// =====================================================================
//  ЛИСТ «ТАРА»: ТОЛЬКО НАЗВАНИЯ ПОЗИЦИЙ ИЗ СПРАВОЧНИКА ИНВЕНТАРИЗАЦИИ
//
//  Владелец: «а заполни таблицу тара используя позиции из инвентаризации»,
//  затем уточнил: «только названия».
//
//  Поэтому лист — это список позиций, и ничего больше:
//    позиция | объём_мл | вес_пустой_г | плотность_вручную | активен | вес_полной_г
//    «Виски…» |          |              |                   | да     |
//
//  Объём, веса и плотность НЕ заполняются: это данные владельца, программа
//  их не измеряет и не угадывает. Пока нет веса пустой, режим «По весу»
//  в приложении для позиции неактивен — это ожидаемое состояние.
//  F «вес_полной_г» добавлена в конец: по ней и C считается плотность.
//  Здесь по строке на позицию с пустым объёмом — это通用-строки «любой
//  объём». Когда у позиции несколько бутылок (0,5 / 0,7 / 1,0), владелец
//  добавляет строки с конкретным B вручную; генератор их не создаёт.
//
//  Запуск:
//    node tools/tara-seed.mjs                    # живой config, сводка
//    node tools/tara-seed.mjs --config cfg.json  # из сохранённого ответа config
//    node tools/tara-seed.mjs --csv docs/tara/tara.csv
//    node tools/tara-seed.mjs --json             # строки для заливки
//
//  Скрипт только читает config и печатает строки, в таблицу не пишет.
// =====================================================================

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * Заголовки листа «Тара» — схема A–F. Порядок менять нельзя: A–E уже были
 * у владельца, F «вес_полной_г» добавлена в конец.
 */
export const TARE_HEADERS = ['позиция', 'объём_мл', 'вес_пустой_г', 'плотность_вручную', 'активен', 'вес_полной_г'];

/** Значение «активен». Код #24 считает активной и пустую ячейку, и «да». */
export const TARE_ACTIVE = 'да';

/** Позиции справочника инвентаризации (лист «Опись» через config). */
export function inventoryItems(config) {
  return (config && config.inventory && config.inventory.items) || [];
}

/**
 * Строки листа «Тара»: по одной на каждую позицию, в порядке Описи.
 * Заполнено только название и «активен»; объём, вес и плотность — пустые.
 */
export function buildTareRows(config) {
  return inventoryItems(config)
    .filter(it => String(it.name || '').trim())
    .map(it => ({
      name: it.name,
      category: it.category || '',
      kind: it.kind || '',
    }));
}

/** Строки в том виде, в каком они пишутся в лист. */
export function tareSheetValues(rows) {
  return rows.map(r => [r.name, '', '', '', TARE_ACTIVE, '']);
}

/** Сводка: сколько строк и как они распределены по категориям Описи. */
export function summarise(rows) {
  const byCategory = {};
  for (const r of rows) byCategory[r.category] = (byCategory[r.category] || 0) + 1;
  return { rows: rows.length, byCategory };
}

/* ---------------------------------------------------------------------
 *  ЧТЕНИЕ config
 * ------------------------------------------------------------------- */

async function configFromUrl(url) {
  const sep = url.includes('?') ? '&' : '?';
  const res = await fetch(url + sep + 'action=config');
  if (!res.ok) throw new Error('config: HTTP ' + res.status);
  return res.json();
}

function configFromFile(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function liveUrl() {
  const src = fs.readFileSync(path.join(ROOT, 'config.js'), 'utf8');
  const m = src.match(/export const API_URL\s*=\s*'([^']+)'/);
  return m ? m[1] : '';
}

function csvCell(v) {
  const s = v === null || v === undefined ? '' : String(v);
  return /[",;\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

async function main(argv) {
  const arg = (name, dflt) => {
    const i = argv.indexOf(name);
    return i >= 0 && argv[i + 1] ? argv[i + 1] : dflt;
  };
  const asJson = argv.includes('--json');
  const csvPath = arg('--csv', '');
  const cfgPath = arg('--config', '');
  const url = arg('--url', liveUrl());

  const config = cfgPath ? configFromFile(cfgPath) : await configFromUrl(url);
  const rows = buildTareRows(config);
  const s = summarise(rows);

  if (asJson) {
    console.log(JSON.stringify({ headers: TARE_HEADERS, rows: tareSheetValues(rows) }));
    return;
  }

  console.log('Лист «Тара»: строк ' + s.rows + ' (по одной на позицию Описи).');
  console.log('  заполнено: позиция и активен = «' + TARE_ACTIVE + '»;');
  console.log('  объём_мл, вес_пустой_г, плотность_вручную, вес_полной_г — пусто.');
  console.log('  по категориям: ' + Object.entries(s.byCategory).map(([k, n]) => k + ' → ' + n).join(', '));

  if (csvPath) {
    const lines = [TARE_HEADERS.map(csvCell).join(';')]
      .concat(tareSheetValues(rows).map(r => r.map(csvCell).join(';')));
    fs.mkdirSync(path.dirname(path.resolve(csvPath)), { recursive: true });
    fs.writeFileSync(csvPath, lines.join('\n') + '\n', 'utf8');
    console.log('CSV: ' + csvPath + ' (' + rows.length + ' строк)');
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main(process.argv.slice(2)).catch(e => { console.error('ОШИБКА: ' + e.message); process.exit(1); });
}
