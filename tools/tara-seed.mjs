// =====================================================================
//  ЛИСТ «ТАРА»: ПОЗИЦИИ ИЗ СПРАВОЧНИКА ИНВЕНТАРИЗАЦИИ
//
//  Зачем: в «Таре» лежат веса пустых бутылок для ввода по весу. Владелец
//  просил заполнить лист позициями из Описи. Скрипт берёт справочник, который
//  бэкенд отдаёт в config (inventory.items — это лист «Опись»), и раскладывает
//  его в строки листа «Тара».
//
//  ГЛАВНОЕ ПРАВИЛО: вес пустой тары — физический факт, которого у нас нет.
//  Скрипт НЕ измеряет и НЕ угадывает. Он подставляет только типовые значения
//  из справочной таблицы владельца и помечает каждую такую строку
//  «источник = справочно». Где тип не определяется однозначно — вес пустой,
//  и режим «По весу» для позиции просто не включится. Пустое безопаснее
//  неверного числа.
//
//  Объём (объём_мл) берётся по данным позиции, в порядке надёжности:
//    1) колонка «Объём тары» Описи (там объём бутылки уже проставлен);
//    2) явный объём в названии: «0,5», «0.7», «0,33», «1 л», «750 мл», «973мл»;
//    3) однозначная категория: вино → 750, бутылочное пиво/сидр → 500.
//  Если ничего не дало однозначного ответа — пусто. Средних значений нет.
//
//  Запуск:
//    node tools/tara-seed.mjs                        # живой config, сводка в консоль
//    node tools/tara-seed.mjs --config cfg.json      # из сохранённого ответа config
//    node tools/tara-seed.mjs --csv docs/tara/tara.csv
//    node tools/tara-seed.mjs --json                 # строки в JSON (для заливки)
//
//  Скрипт только читает config и печатает строки. В таблицу он не пишет:
//  заливка — отдельное служебное действие (см. docs/tara/ОТЧЁТ.md).
// =====================================================================

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** Заголовки листа «Тара». Порядок важен: по нему читает бэкенд. */
export const TARE_HEADERS = ['позиция', 'объём_мл', 'вес_пустой_г', 'плотность_вручную', 'активен', 'источник'];

/**
 * Справочная таблица типовых весов пустой тары — ровно та, что дал владелец.
 * Это НЕ измерение: значения идут в лист с пометкой «справочно».
 */
export const TARE_REF = [
  { family: 'wine', volume: 750, grams: 400, title: 'Винная бутылка 0,75' },
  { family: 'wine', volume: 1000, grams: 500, title: 'Винная бутылка 1,0' },
  { family: 'spirit', volume: 500, grams: 380, title: 'Водочная/крепкая 0,5' },
  { family: 'spirit', volume: 700, grams: 430, title: 'Крепкая 0,7' },
  { family: 'spirit', volume: 1000, grams: 520, title: 'Крепкая 1,0' },
  { family: 'beer', volume: 500, grams: 200, title: 'Пивная 0,5' },
  { family: 'beer', volume: 330, grams: 170, title: 'Пивная 0,33' },
  { family: 'pet', volume: 1000, grams: 60, title: 'Сироп/сок ПЭТ 1,0' },
  { family: 'pet', volume: 700, grams: 45, title: 'Сироп/сок ПЭТ 0,7' },
  { family: 'tincture', volume: 500, grams: 350, title: 'Стеклянная банка/бутылка для настоек 0,5' },
];

const lower = s => String(s == null ? '' : s).toLowerCase().replace(/ё/g, 'е');

/**
 * Тип тары по категории/виду позиции. Пусто — тип не определён.
 * Игристое и шампанское нарочно отдельно: у них толстая бутылка, и типовые
 * 400 г от тихой вина не подходят — лучше пусто, чем ошибка на пол-литра.
 */
export function tareFamily(item) {
  const cat = lower(item.category);
  const kind = lower(item.kind);
  if (cat === 'вино') {
    if (/игрист|шампан/.test(kind) || /игрист|шампан|просекко|кава|пет нат/.test(lower(item.name))) return 'wine_sparkling';
    return 'wine';
  }
  if (cat === 'алкоголь') return 'spirit';
  if (cat === 'пиво и сидр') {
    if (kind === 'разливное') return '';           // кег, а не бутылка
    if (/бутылочное|сидр/.test(kind)) return 'beer';
    return '';
  }
  if (/настойк/.test(lower(item.name))) return 'tincture';
  if (/сироп|кордиал|сок/.test(lower(item.name))) return 'pet';
  return '';
}

/**
 * Объём из названия позиции. Возвращает мл или 0, если в названии объёма нет.
 * Понимает «0,5» (литры), «0.7», «0,33», «0.,33», «750 мл», «1 л», «973мл».
 * Числа, которые объёмом не являются (годы, «124гр», номера), не трогаем.
 */
export function volumeFromName(name) {
  const s = lower(name);

  // 1) «750 мл», «973мл», «200 мл» — миллилитры пишутся прямо.
  //    Границу слова пишем явно: \b в JS работает только с латиницей,
  //    после «мл» он бы не сработал.
  let m = s.match(/(\d+(?:[.,]\d+)?)\s*мл(?![\wа-яё])/);
  if (m) {
    const ml = Number(m[1].replace(',', '.'));
    if (ml >= 50 && ml <= 20000) return Math.round(ml);
  }

  // 2) «1 л», «0,75 л», «1.5 литра». Граница слова — явно, иначе «15 лет»
  //    прочиталось бы как 15 литров.
  m = s.match(/(\d+(?:[.,]\d+)?)\s*(?:литр(?:ов|а|ы)?|л)(?![\wа-яё])/);
  if (m) {
    const l = Number(m[1].replace(',', '.'));
    if (l >= 0.1 && l <= 20) return Math.round(l * 1000);
  }

  // 3) Голое «0,5», «0.7», «0,33», «0.,33» — литры без единицы. Берём только
  //    правдоподобные объёмы бутылки/банки 0,2–2 л, чтобы не поймать «15 лет».
  const bare = s.match(/(?:^|[^\d.,])(0[.,]{1,2}\d{1,2})(?![\d])/g) || [];
  for (const raw of bare) {
    const val = Number(raw.replace(/^[^\d]+/, '').replace(/[.,]{1,2}/, '.'));
    if (val >= 0.2 && val <= 2) return Math.round(val * 1000);
  }
  return 0;
}

/**
 * Объём листа «Тара» для позиции: сначала Опись, потом название, потом
 * однозначная категория. 0 — не определено (в листе будет пусто).
 */
export function tareVolume(item) {
  const unit = item.unit || 'мл';
  const fromSheet = Number(item.volume) || 0;

  // В Описи объём тары в мл (колонка Е). Берём только для мл: у «г» там граммы.
  if (unit === 'мл' && fromSheet > 0) return { ml: Math.round(fromSheet), from: 'опись' };

  const fromName = volumeFromName(item.name);
  if (fromName > 0) return { ml: fromName, from: 'название' };

  // Однозначная категория: вино — 0,75; бутылочное пиво и сидр — 0,5.
  if (lower(item.category) === 'вино') return { ml: 750, from: 'категория' };
  if (lower(item.category) === 'пиво и сидр' && tareFamily(item) === 'beer') return { ml: 500, from: 'категория' };

  return { ml: 0, from: '' };
}

/** Вес пустой тары по справочной таблице. 0 — не берёмся угадывать. */
export function tareWeight(item, volumeMl, family) {
  if (!volumeMl || !family) return 0;
  const row = TARE_REF.find(r => r.family === family && r.volume === volumeMl);
  return row ? row.grams : 0;
}

/** Строка листа «Тара» для одной позиции Описи. */
export function tareRow(item) {
  const family = tareFamily(item);
  const vol = tareVolume(item);
  const grams = tareWeight(item, vol.ml, family);
  return {
    name: item.name,
    volume: vol.ml || '',
    grams: grams || '',
    density: '',
    active: 'да',
    source: grams ? 'справочно' : '',   // «взвешено» владелец ставит сам
    // служебные поля — только для сводки, в лист не идут
    category: item.category,
    kind: item.kind,
    unit: item.unit,
    family,
    volumeFrom: vol.from,
  };
}

/** Все строки листа «Тара» по справочнику инвентаризации (порядок Описи). */
export function buildTareRows(config) {
  const items = (config && config.inventory && config.inventory.items) || [];
  return items.map(tareRow);
}

/** Строки в том виде, в каком они пишутся в лист (без служебных полей). */
export function tareSheetValues(rows) {
  return rows.map(r => [r.name, r.volume, r.grams, r.density, r.active, r.source]);
}

export function summarise(rows) {
  const volume = { '500': 0, '700': 0, '750': 0, '1000': 0, '330': 0, 'other': 0, none: 0 };
  const byFamily = {};
  const bySource = { справочно: 0, пусто: 0 };
  for (const r of rows) {
    if (!r.volume) volume.none++;
    else if (Object.prototype.hasOwnProperty.call(volume, String(r.volume))) volume[String(r.volume)]++;
    else volume.other++;
    const f = r.family || '(не определён)';
    byFamily[f] = (byFamily[f] || 0) + 1;
    if (r.source === 'справочно') bySource['справочно']++; else bySource['пусто']++;
  }
  return {
    rows: rows.length,
    withVolume: rows.filter(r => r.volume).length,
    withoutVolume: rows.filter(r => !r.volume).length,
    withWeight: rows.filter(r => r.grams).length,
    withoutWeight: rows.filter(r => !r.grams).length,
    volume,
    byFamily,
    bySource,
  };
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

function main(argv) {
  const arg = (name, dflt) => {
    const i = argv.indexOf(name);
    return i >= 0 && argv[i + 1] ? argv[i + 1] : dflt;
  };
  const asJson = argv.includes('--json');
  const csvPath = arg('--csv', '');
  const cfgPath = arg('--config', '');
  const url = arg('--url', liveUrl());

  const read = cfgPath ? Promise.resolve(configFromFile(cfgPath)) : configFromUrl(url);
  return read.then(config => {
    const rows = buildTareRows(config);
    const s = summarise(rows);

    if (asJson) {
      console.log(JSON.stringify({ headers: TARE_HEADERS, rows: tareSheetValues(rows) }));
      return s;
    }

    console.log('Лист «Тара»: позиций в справочнике ' + s.rows + '.');
    console.log('  объём определён: ' + s.withVolume + '; без объёма: ' + s.withoutVolume);
    console.log('  вес пустой тары: справочно ' + s.withWeight + '; пусто ' + s.withoutWeight);
    console.log('  по объёмам: ' + Object.entries(s.volume).filter(([, n]) => n).map(([k, n]) => k + '→' + n).join(', '));
    console.log('  по типам: ' + Object.entries(s.byFamily).map(([k, n]) => k + '→' + n).join(', '));
    console.log('');
    console.log('Позиции без объёма (' + s.withoutVolume + '):');
    for (const r of rows.filter(x => !x.volume)) console.log('  [' + r.category + ' / ' + r.kind + '] ' + r.name);

    if (csvPath) {
      const lines = [TARE_HEADERS.map(csvCell).join(';')].concat(tareSheetValues(rows).map(r => r.map(csvCell).join(';')));
      fs.mkdirSync(path.dirname(path.resolve(csvPath)), { recursive: true });
      fs.writeFileSync(csvPath, lines.join('\n') + '\n', 'utf8');
      console.log('\nCSV: ' + csvPath + ' (' + rows.length + ' строк)');
    }
    return s;
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main(process.argv.slice(2)).catch(e => { console.error('ОШИБКА: ' + e.message); process.exit(1); });
}
