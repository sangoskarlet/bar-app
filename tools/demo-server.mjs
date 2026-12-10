// =====================================================================
//  МОК-СЕРВЕР ТОЛЬКО ДЛЯ ЛОКАЛЬНОЙ ПРОВЕРКИ И СКРИНШОТОВ
//
//  Зачем: показать приложение с выключенными разделами и с парой мяты
//  без изменения боевой таблицы. Не часть приложения, на GitHub Pages
//  не попадает (лежит в tools/), на боевой бэкенд не влияет.
//
//  Запуск: node tools/demo-server.mjs  (порт 8799)
//  Управление флагами: GET /__state?quiz=off&duel=off&pairs=off&stoplist=off
//  История фото для проверки дат: /__state?photodates=days|daysold|empty|many
//  Запоминать отправленные снимки: /__state?rememberphotos=1 (по умолчанию нет)
//  Журнал POST-запросов: GET /__log
// =====================================================================

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.PORT || 8799);

const state = {
  features: {
    quiz: true, duel: true, checklists: true, acts: true, photo: true,
    stoplist: true, inventory: true, ttk: true, transfer: true, writeoff: true,
  },
  pairsOn: true,
  posts: [],
  photoRuns: {},      // runId → сколько кадров уже «проверено» (демо)
  photoUndef: false,  // второй кадр прохода — «зона не определена» (для скриншота)
  photoDates: 'off',  // 'off' | 'days' | 'daysold' | 'empty' | 'many' — тестовые даты истории
  photoDatesRows: [], // тестовый набор считается один раз, время не «плывёт»
  rememberPhotos: false, // запоминать отправленные снимки в истории (для проверки)
  savedPhotos: [],    // «сохранённые» снимки: попадают в историю, как строки листа
  invMany: false,     // 60 «Виски образец N» — проверка лимита 50 в поиске описи
};

const DEMO_ZONES = { '1': ['Бар', 'Холодильники', 'За баром'], '2': ['Окно', 'Дверь', 'Склад'] };
const DEMO_NOTES = {
  ok: '',
  warn: 'warn: пустая бутылка у правого края стойки',
  crit: 'crit: грязная посуда на стойке слева',
  unclear: 'зона не определена',
};

/** Вердикт демо-проверки: зона из списка этажа + уровень по номеру кадра. */
function demoPhotoVerdict(r, idx) {
  const floor = String(r.floor || '1');
  const zones = DEMO_ZONES[floor] || DEMO_ZONES['1'];
  const manual = !!r.zone && r.zone !== 'стоп-лист';
  const undefinedZone = !manual && state.photoUndef && idx === 1;
  const zone = manual ? r.zone : (undefinedZone ? 'зона не определена' : zones[idx % zones.length]);
  const levels = ['ok', 'warn', 'crit'];
  const level = zone === 'зона не определена' ? 'unclear' : levels[idx % levels.length];
  const zoneConfidence = zone === 'зона не определена' ? 0.42 : 0.86;
  return {
    level, verdict: level, confidence: zone === 'зона не определена' ? null : 0.84,
    notes: DEMO_NOTES[level] || '',
    issues: DEMO_NOTES[level] || '',
    items: level === 'ok' ? [{ criterion: 'Стойка', level: 'ok', comment: 'сухо и пусто' }] : [],
    model: 'gemini-flash-lite-latest',
    checkedAt: new Date().toISOString(),
    reference: '', references: [], error: '',
    zone, zoneAuto: !manual, zoneConfidence, floor, runId: String(r.runId || ''),
  };
}

/** Демо-история: одна смена с тремя кадрами и один старый одиночный снимок. */
function demoPhotoBase() {
  const at = n => new Date(Date.now() - n * 60000).toISOString();
  return [
    { id: 'demo-run-1-a', at: at(8), zone: 'Бар', level: 'ok', verdict: 'ok', notes: '',
      floor: '1', runId: 'demo-run-1', zoneAuto: true, zoneConfidence: 0.91, model: 'gemini-flash-lite-latest' },
    { id: 'demo-run-1-b', at: at(7), zone: 'Холодильники', level: 'warn', verdict: 'warn',
      notes: 'warn: липкий след на полке', floor: '1', runId: 'demo-run-1', zoneAuto: true, zoneConfidence: 0.82,
      model: 'gemini-flash-lite-latest' },
    { id: 'demo-run-1-c', at: at(6), zone: 'За баром', level: 'crit', verdict: 'crit',
      notes: 'crit: коробка и тряпка на полу', floor: '1', runId: 'demo-run-1', zoneAuto: true, zoneConfidence: 0.79,
      model: 'gemini-flash-lite-latest' },
    { id: 'demo-run-1-stop', at: at(5), zone: 'Стоп-лист', level: 'stoplist', verdict: 'стоп-лист',
      notes: 'в стопе: 5, из них по остатку 0: 1, остатки: 4, кухня отсечена: 3', floor: '1',
      runId: 'demo-run-1', zoneAuto: false, zoneConfidence: null, model: 'gemini-flash-lite-latest' },
    { id: 'demo-old-1', at: at(1500), zone: 'Окно', level: 'ok', verdict: 'ok', notes: '',
      floor: '2', runId: '', zoneAuto: false, zoneConfidence: null, model: 'gemini-flash-lite-latest' },
  ];
}

/** N дней назад в чч:мм по местному времени → ISO. */
function atDaysAgo(days, hh, mm) {
  const d = new Date();
  d.setDate(d.getDate() - days);
  d.setHours(hh, mm, 0, 0);
  return d.toISOString();
}

/** Три времени сегодняшнего прохода: возрастают и не выходят за сегодня. */
function demoTodayShots() {
  const start = new Date(); start.setHours(0, 0, 0, 0);
  const end = Math.max(Date.now() - 60000, +start + 3000);
  const begin = Math.max(end - 120000, +start + 1000);
  const step = (end - begin) / 3;
  return [begin, begin + step, begin + 2 * step].map(t => new Date(Math.round(t)).toISOString());
}

/**
 * Демо-история с разными днями и вердиктами. Строки идут от старых к новым —
 * как в листе, где новые строки добавляются снизу. Клиент обязан сам
 * отсортировать их по дате: критичный вчерашний снимок должен оказаться НИЖЕ
 * сегодняшнего чистого (владелец: «по датам, а не по качеству уборки»).
 */
function demoPhotoDates(includeToday = true) {
  const today = demoTodayShots();
  const rec = (id, at, zone, level, floor, extra) => Object.assign({
    id, at, zone, level, verdict: level, notes: DEMO_NOTES[level] || '',
    floor, runId: '', zoneAuto: false, zoneConfidence: null,
    model: 'gemini-flash-lite-latest',
  }, extra || {});
  const rows = [
    rec('demo-dates-6-ok', atDaysAgo(6, 7, 45), 'Бар', 'ok', '1'),
    rec('demo-dates-5-warn', atDaysAgo(5, 19, 30), 'Окно', 'warn', '2'),
    rec('demo-dates-4-ok', atDaysAgo(4, 12, 10), 'Склад', 'ok', '2'),
    rec('demo-dates-3-warn', atDaysAgo(3, 21, 5), 'Дверь', 'warn', '2'),
    rec('demo-dates-2-ok', atDaysAgo(2, 8, 20), 'Склад', 'ok', '2'),
    rec('demo-dates-1-crit', atDaysAgo(1, 18, 40), 'Окно', 'crit', '2'),
  ];
  if (!includeToday) return rows;
  return rows.concat([
    // Сегодняшний проход: три кадра, порядок задаётся временем съёмки.
    rec('demo-dates-0-a', today[0], 'Бар', 'ok', '1',
      { runId: 'demo-dates-0', zoneAuto: true, zoneConfidence: 0.9 }),
    rec('demo-dates-0-b', today[1], 'Холодильники', 'warn', '1',
      { runId: 'demo-dates-0', zoneAuto: true, zoneConfidence: 0.85 }),
    rec('demo-dates-0-c', today[2], 'За баром', 'ok', '1',
      { runId: 'demo-dates-0', zoneAuto: true, zoneConfidence: 0.88 }),
    // Чистый одиночный снимок — самый новый в истории.
    rec('demo-dates-0-ok', new Date().toISOString(), 'Бар', 'ok', '1'),
  ]);
}

/**
 * 35 одиночных снимков через 90 минут — проверка лимита истории.
 * Самые старые (i < 5) критичные: при сортировке «по качеству» они всплыли бы
 * наверх, при сортировке по дате и лимите 30 не показываются вовсе.
 */
function demoPhotoMany() {
  const rows = [];
  for (let i = 0; i < 35; i++) {
    const level = i < 5 ? 'crit' : (i % 3 === 0 ? 'warn' : 'ok');
    rows.push({
      id: 'demo-many-' + i,
      at: new Date(Date.now() - (35 - i) * 90 * 60000).toISOString(),
      zone: i % 2 ? 'Бар' : 'Окно', level, verdict: level, notes: DEMO_NOTES[level] || '',
      floor: i % 2 ? '1' : '2', runId: '', zoneAuto: false, zoneConfidence: null,
      model: 'gemini-flash-lite-latest',
    });
  }
  return rows;
}

/**
 * История: базовый набор, тестовые даты или «много» + всё, что «сохранил»
 * демо-сервер. Как лист: новые строки снизу, наружу — новые первыми.
 */
function demoPhotos() {
  let rows;
  if (state.photoDates === 'empty') rows = [];
  else if (state.photoDates !== 'off') rows = state.photoDatesRows;
  else rows = demoPhotoBase();
  return rows.concat(state.savedPhotos).slice().reverse();
}

/** «Сохранённый» демо-снимок попадает в историю, как строка листа. */
function demoRememberPhoto(rec, verdict, stopList) {
  const row = Object.assign({}, verdict, {
    id: rec.id,
    at: rec.createdAt || new Date().toISOString(),
    floor: String(rec.floor || verdict.floor || '1'),
    runId: String(rec.runId || verdict.runId || ''),
  });
  if (stopList) row.zone = 'Стоп-лист';
  if (rec.comment) row.comment = String(rec.comment);
  const i = state.savedPhotos.findIndex(p => p.id === row.id);
  if (i >= 0) state.savedPhotos[i] = row; else state.savedPhotos.push(row);
}

/** Дни назад в формате «2026-11-24» (для демо-стоп-листа). */
function dayAgo(n) {
  const d = new Date(Date.now() - n * 86400000);
  const p = x => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** Позиция демо-стоп-листа: дни, отрезки, теги. */
function demoStopItem(o) {
  const days = o.days || 0;
  const streaks = o.streaks || (days ? [{ from: o.since, to: dayAgo(0), days: days, gaps: o.gaps || 0 }] : []);
  return {
    name: o.name, canonical: o.canonical === undefined ? o.name : o.canonical,
    inCatalog: o.canonical === undefined ? true : !!o.canonical,
    fromStock: !!o.fromStock,
    days: days, since: o.since || '', span: o.span || days, gaps: o.gaps || 0,
    long: !!o.long, streaks: streaks,
    wasCrossed: !!o.wasCrossed, removedAt: o.removedAt || '',
    premature: o.premature || null, returned: !!o.returned,
    lastReturnAt: o.lastReturnAt || '', totalDays: o.totalDays || days,
    lastSeen: o.lastSeen || dayAgo(0), records: o.records || days,
  };
}

/**
 * Демо-стоп-лист: два этажа, долгожитель, возврат после «убрали»,
 * позиция не из справочника, одна позиция пришла из нулевого остатка.
 */
function demoStopList(withHistory) {
  const f1current = [
    demoStopItem({
      name: '0,3 Курпфайц нефильтрованное', days: 4, since: dayAgo(3), long: true,
      totalDays: 4, records: 4,
    }),
    demoStopItem({
      name: 'Вишневка 40мл', days: 2, since: dayAgo(1), totalDays: 2, records: 2,
    }),
    demoStopItem({
      name: 'Просекко', days: 1, since: dayAgo(0), totalDays: 3, records: 4,
      wasCrossed: true, removedAt: dayAgo(1), returned: true, lastReturnAt: dayAgo(0),
      premature: { removedAt: dayAgo(1), returnedAt: dayAgo(0), gapDays: 1, beforeDays: 2 },
      streaks: [{ from: dayAgo(3), to: dayAgo(2), days: 2, gaps: 0 }, { from: dayAgo(0), to: dayAgo(0), days: 1, gaps: 0 }],
    }),
    demoStopItem({ name: 'Саке', canonical: '', days: 1, since: dayAgo(0), totalDays: 1, records: 1 }),
    demoStopItem({
      name: 'бут.Сидр Эйбрахолс яблочный сух.', fromStock: true,
      days: 1, since: dayAgo(0), totalDays: 1, records: 1,
    }),
  ];
  const f2current = [
    demoStopItem({ name: 'бут. Лондон Прайд', days: 3, since: dayAgo(2), totalDays: 3, records: 3 }),
    demoStopItem({ name: 'Торт Три Шоколада', days: 1, since: dayAgo(0), totalDays: 1, records: 1 }),
  ];

  const makeFloor = (floor, current) => ({
    floor: floor,
    label: floor === '1' ? '1 этаж' : '2 этаж',
    current: current,
    long: current.filter(p => p.long),
    premature: current.filter(p => p.premature),
    missingCatalog: current.filter(p => !p.inCatalog),
    returned: current.filter(p => p.returned),
    noData: floor === '2' ? [{ day: dayAgo(1), time: '23:40', reason: 'квота Gemini (429)', employee: 'Анна' }] : [],
    issuesCount: current.filter(p => p.long).length + current.filter(p => p.premature).length +
      current.filter(p => !p.inCatalog).length + (floor === '2' ? 1 : 0),
    totals: {
      positions: current.length, inStop: current.length, daysWithData: 4,
      photos: 6, photoShots: 4, manual: 1, unreadable: floor === '2' ? 1 : 0, lastDay: dayAgo(0),
    },
  });

  const floors = [makeFloor('1', f1current), makeFloor('2', f2current)];
  const out = {
    ok: true,
    today: dayAgo(0),
    updatedAt: new Date().toISOString(),
    settings: {
      longDays: 3, prematureDays: 2, historyDays: 30, gapBreaks: false,
      checks: { long: true, premature: true, catalog: true, data: true },
    },
    floors: floors,
    summary: floors.map(f => ({ floor: f.floor, label: f.label, inStop: f.current.length, long: f.long.length, issues: f.issuesCount })),
    totals: { floors: 2, positions: 7, inStop: 7, photos: 12, manual: 1, unreadable: 1 },
  };
  if (withHistory) {
    out.history = {
      '1': {
        '0,3 Курпфайц нефильтрованное': [0, 1, 2, 3].map(n => ({ day: dayAgo(n), crossed: false, source: 'фото', name: '0,3 Курпфайц нефильтрованное' })),
        'Вишневка 40мл': [0, 1].map(n => ({ day: dayAgo(n), crossed: false, source: 'фото', name: 'Вишневка 40мл' })),
        'Просекко': [
          { day: dayAgo(3), crossed: false, source: 'фото', name: 'Просекко' },
          { day: dayAgo(2), crossed: false, source: 'фото', name: 'Просекко' },
          { day: dayAgo(1), crossed: true, source: 'фото', name: 'Просекко' },
          { day: dayAgo(0), crossed: false, source: 'фото', name: 'Просекко' },
        ],
        'Саке': [{ day: dayAgo(0), crossed: false, source: 'ручной ввод', name: 'Саке' }],
        'бут.Сидр Эйбрахолс яблочный сух.': [{ day: dayAgo(0), crossed: false, source: 'фото', name: 'бут.Сидр Эйбрахолс яблочный сух.' }],
        'Апероль': [
          { day: dayAgo(6), crossed: false, source: 'фото', name: 'Апероль' },
          { day: dayAgo(7), crossed: false, source: 'фото', name: 'Апероль' },
        ],
      },
      '2': {
        'бут. Лондон Прайд': [0, 1, 2].map(n => ({ day: dayAgo(n), crossed: false, source: 'фото', name: 'бут. Лондон Прайд' })),
        'Торт Три Шоколада': [{ day: dayAgo(0), crossed: false, source: 'фото', name: 'Торт Три Шоколада' }],
      },
    };
  }
  return out;
}


/**
 * Опись для демо-инвентаризации.
 *
 * Набор специально «неудобный», как в жизни:
 *  - «Джин» лежит в разделе «Крепкий алкоголь», а открыт «Вино» — проверка
 *    поиска по всем разделам и подписи раздела в результатах;
 *  - «Ёжевичный инфьюз» начинается с «Ё» — проверка поиска «ежевичный»;
 *  - «Тоник для коктелей» без объёма — переключатель 1 / 0,7 / 0,5 без выбора;
 *  - «Шпатен» с галочкой «объём не применяется» — переключателя нет;
 *  - «Лайм» в граммах и «Лёд» в штуках — объём не применяется;
 *  - «Вино Розовое» с объёмом 0,75 — переключатель с «чужим» значением из Описи;
 *  - Gift-shop — бармену не показывается (роль), проверяется фильтр.
 */
/**
 * Справочная плотность — та же логика, что на бэкенде (DENSITY_REF).
 * Нужна, чтобы демо отдавало densityRef и проверялись все три источника.
 */
function demoRefDensity(category, kind, name) {
  const hay = [category, kind, name].join(' ').toLowerCase().replace(/ё/g, 'е');
  const refs = [
    [/водк|джин|ром|грапп|текил|абсент|самбук/, 0.94],
    [/виски|коньяк|бренди|кальвадос|арманьяк/, 0.945],
    [/ликер|амаретто|бейлиз/, 1.08],
    [/крепл|портвейн|мадер|херес|марсал/, 1.03],
    [/вино|винн|игрист|шампан|просекко|кава/, 0.99],
    [/сироп|кордиал/, 1.32],
    [/сок|вода|тоник|кола|монад|морс/, 1.02],
  ];
  for (const [re, d] of refs) if (re.test(hay)) return d;
  return 0;
}

/** Допуск объёма, мл: 750 и 749,9 — один объём (как на бэкенде). */
const DEMO_TARE_TOLERANCE_ML = 5;

/** Объём тары → мл: 750, «750 мл», 0,75, «0,75 л», «0.75» — всё 750. */
function demoVolumeMl(v) {
  const numMl = n => (!isFinite(n) || !(n > 0) ? 0 : Math.round(n < 10 ? n * 1000 : n));
  if (typeof v === 'number') return numMl(v);
  const s = String(v === null || v === undefined ? '' : v).toLowerCase().trim();
  if (!s) return 0;
  const m = /(\d+(?:[.,]\d+)?)/.exec(s.replace(/\s+/g, ''));
  if (!m) return 0;
  const n = Number(m[1].replace(',', '.'));
  if (!isFinite(n) || !(n > 0)) return 0;
  const unit = s.replace(/[\d.,\s]/g, '');
  const liters = /^(л|литр\w*|l|lt|liter\w*)$/.test(unit);
  return Math.round(liters || n < 10 ? n * 1000 : n);
}

/** Точный объём (±5 мл) →通用-строка (volumeMl = 0) → null. Ближайшая. */
function demoPickTare(variants, volumeMl) {
  const ml = Math.max(0, Math.round(Number(volumeMl) || 0));
  if (ml > 0) {
    let best = null, bestDiff = Infinity;
    for (const v of variants) {
      const vMl = demoVolumeMl(v.volumeMl);
      if (!(vMl > 0) || !(Number(v.tare) > 0)) continue;
      const diff = Math.abs(vMl - ml);
      if (diff <= DEMO_TARE_TOLERANCE_ML && diff < bestDiff) { best = v; bestDiff = diff; }
    }
    if (best) return best;
  }
  return variants.find(v => !(demoVolumeMl(v.volumeMl) > 0) && v.tare > 0) || null;
}

/**
 * Досчитывает тару по вариантам (позиция, объём) и плотность каждого варианта:
 * ручная (D) → расчётная по двум весам (B, C, F) → справочная по категории.
 * Расчётную проверяем диапазоном 0,70–1,60: вне его — «нет данных» и
 * предупреждение, а не тихая подстановка справочной.
 *
 * Старые демо-позиции с одним tare/fullG превращаются в вариант объёма из
 * Описи — чтобы не переписывать весь список.
 */
function demoInventoryItems(base) {
  return base.map(it => {
    const ref = demoRefDensity(it.category, it.kind, it.name);
    const raw = Array.isArray(it.tareVariants) ? it.tareVariants.slice() : [];
    if (!raw.length && (it.tare > 0 || it.densityManual > 0 || it.fullG > 0)) {
      raw.push({
        volumeMl: it.bottleL > 0 ? Math.round(it.bottleL * 1000) : (it.volume > 0 ? it.volume : 0),
        tare: it.tare,
        fullG: it.fullG,
        densityManual: it.densityManual,
      });
    }
    const variants = raw.map(v => {
      const volumeMl = demoVolumeMl(v.volumeMl);
      let tare = Number(v.tare) > 0 ? Number(v.tare) : 0;
      let full = Number(v.fullG) > 0 ? Number(v.fullG) : 0;
      const manual = Number(v.densityManual) > 0 ? Number(v.densityManual) : 0;
      // Владелец мог перепутать C и F: полная не может быть легче пустой.
      const swapped = tare > 0 && full > 0 && tare > full;
      if (swapped) { const t = tare; tare = full; full = t; }
      let density = 0, densitySource = '', densityFullG = 0, densityEmptyG = 0, densityVolumeMl = 0;
      let densityWarn = swapped
        ? 'вес пустой и вес полной тары перепутаны местами' +
          (volumeMl > 0 ? ' для ' + (volumeMl / 1000).toString().replace('.', ',') + ' л' : '') +
          ': считаю меньшее значение пустой тарой; поменяйте C и F'
        : '';
      if (manual > 0) {
        density = manual;
        densitySource = 'ручная';
      } else if (tare > 0 && full > 0 && volumeMl > 0) {
        // Объём в мл: (F − C) / B — сразу г/мл, не г/л.
        const d = (full - tare) / volumeMl;
        if (d >= 0.70 && d <= 1.60) {
          density = Math.round(d * 1000) / 1000;
          densitySource = 'расчётная';
          densityFullG = full;
          densityEmptyG = tare;
          densityVolumeMl = volumeMl;
        } else {
          densityWarn = (swapped ? densityWarn + ' ' : '') +
            'плотность вне разумных пределов 0,70–1,60 г/мл — проверьте веса в листе «Тара»: ' +
            'не перепутаны ли объём, вес полной и вес пустой';
        }
      } else if (ref > 0) {
        density = ref;
        densitySource = 'справочная';
      }
      return {
        volumeMl, tare, density, densitySource, densityFullG, densityEmptyG, densityVolumeMl, densityWarn,
      };
    }).sort((a, b) => (a.volumeMl || 1e9) - (b.volumeMl || 1e9));
    // Объёмы для кнопок: из Описи + все конкретные объёмы строк «Тары».
    // Ноль (通用-строка) в список не попадает; 750 и 749,9 — один объём.
    const vols = [];
    const addVol = ml => {
      if (!(ml > 0) || vols.some(x => Math.abs(x - ml) <= DEMO_TARE_TOLERANCE_ML)) return;
      vols.push(ml);
    };
    if (it.bottleL > 0) addVol(demoVolumeMl(it.bottleL));
    if (it.unit !== 'г' && it.volume > 0) addVol(demoVolumeMl(it.volume));
    raw.forEach(v => addVol(demoVolumeMl(v.volumeMl)));
    const tareVolumes = vols.sort((a, b) => b - a);
    let defaultMl = it.bottleL > 0 ? demoVolumeMl(it.bottleL) : 0;
    if (tareVolumes.length &&
        (!(defaultMl > 0) || !tareVolumes.some(v => Math.abs(v - defaultMl) <= DEMO_TARE_TOLERANCE_ML))) {
      defaultMl = tareVolumes[0];
    }
    const sel = demoPickTare(variants, defaultMl);
    return Object.assign({}, it, {
      tare: sel ? sel.tare : 0,
      density: sel ? sel.density : ref,
      densitySource: sel ? sel.densitySource : (ref > 0 ? 'справочная' : ''),
      densityFullG: sel ? sel.densityFullG : 0,
      densityEmptyG: sel ? sel.densityEmptyG : 0,
      densityVolumeMl: sel ? sel.densityVolumeMl : 0,
      densityWarn: sel ? sel.densityWarn : '',
      tareVariants: variants,
      tareVolumes: tareVolumes,
    });
  });
}

function demoInventory() {
  return demoInventoryItems([
    // Вес пустой тары есть, ручной плотности нет → справочная 0,99 (вино).
    { category: 'Алкоголь', kind: 'Вино', name: 'Вино Розовое Прованс', unit: 'мл', volume: 750, tare: 380, bottleL: 0.75, noVolume: false },
    { category: 'Алкоголь', kind: 'Вино', name: 'Просекко Брют', unit: 'мл', volume: 750, tare: 0, bottleL: 0.75, noVolume: false },
    // Ручная плотность 0,937 из «Тары»: 1240 г − 402 г → 894 мл.
    { category: 'Алкоголь', kind: 'Крепкий алкоголь', name: 'Джин Монки 47', unit: 'мл', volume: 700, tare: 402, densityManual: 0.937, bottleL: 0.7, noVolume: false },
    // Три объёма — своя тара и своя расчётная плотность на каждой строке.
    // 0,5: (850 − 380) / 500 = 0,94; 0,7: (1058 − 402) / 700 = 0,937;
    // 1,0: (1470 − 520) / 1000 = 0,95.
    { category: 'Алкоголь', kind: 'Крепкий алкоголь', name: 'Бурбон Расчётный', unit: 'мл', volume: 700, bottleL: 0.7, noVolume: false,
      tareVariants: [
        { volumeMl: 500, tare: 380, fullG: 850 },
        { volumeMl: 700, tare: 402, fullG: 1058 },
        { volumeMl: 1000, tare: 520, fullG: 1470 },
      ] },
    // Реальный кейс: в «Таре» только 1 л и 0,75 — ровно две кнопки, без 0,2.
    { category: 'Алкоголь', kind: 'Крепкий алкоголь', name: 'Джим Бим', unit: 'мл', volume: 1000, bottleL: 1, noVolume: false,
      tareVariants: [
        { volumeMl: 1000, tare: 520, fullG: 1470 }, // 0,95
        { volumeMl: 750, tare: 430, fullG: 1135 },  // 0,94
      ] },
    // Живой кейс владельца: в строке 0,75 л перепутаны C и F (1170 и 489).
    // Тара должна взяться 489, плотность (1170 − 489) / 750 = 0,908.
    { category: 'Алкоголь', kind: 'Крепкий алкоголь', name: 'Джим Бим Перепутано', unit: 'мл', volume: 1000, bottleL: 1, noVolume: false,
      tareVariants: [
        { volumeMl: 1000, tare: 520, fullG: 1470 },
        { volumeMl: '0,75 л', tare: 1170, fullG: 489 },
      ] },
    // Форматы объёма: «0,75 л», «750 мл», 749,9 — один объём 750.
    // Конкретная строка 750 +通用-строка 400: для 1 л сработает通用.
    { category: 'Алкоголь', kind: 'Крепкий алкоголь', name: 'Виски Форматы', unit: 'мл', volume: 0, bottleL: 1, noVolume: false,
      tareVariants: [
        { volumeMl: '0,75 л', tare: 430, fullG: 1135 },
        { volumeMl: '750 мл', tare: 430, fullG: 1135 },
        { volumeMl: 749.9, tare: 430, fullG: 1135 },
        { volumeMl: 0, tare: 400, densityManual: 0.94 },
      ] },
    // Объёмов нет ни в Описи, ни в «Таре» — переключателя быть не должно.
    { category: 'Алкоголь', kind: 'Крепкий алкоголь', name: 'Виски Без Объёма', unit: 'мл', volume: 0, bottleL: 0, noVolume: false },
    // Пять объёмов: показываем 4 + «ещё», полный список по «ещё».
    { category: 'Алкоголь', kind: 'Крепкий алкоголь', name: 'Виски Пять Объёмов', unit: 'мл', volume: 0, bottleL: 0, noVolume: false,
      tareVariants: [
        { volumeMl: 1000 }, { volumeMl: 750 }, { volumeMl: 700 }, { volumeMl: 500 }, { volumeMl: 375 },
      ] },
    // Перепутаны колонки: (2800 − 402) / 700 = 3,426 — вне 0,70–1,60 → предупреждение.
    { category: 'Алкоголь', kind: 'Крепкий алкоголь', name: 'Бурбон Перепутано', unit: 'мл', volume: 700, tare: 402, fullG: 2800, bottleL: 0.7, noVolume: false },
    // 通用-строка (пустой объём): тара 430 и ρ 0,945 для любого объёма.
    { category: 'Алкоголь', kind: 'Крепкий алкоголь', name: 'Виски Общий', unit: 'мл', volume: 700, bottleL: 0.7, noVolume: false,
      tareVariants: [{ volumeMl: 0, tare: 430, densityManual: 0.945 }] },
    // Есть только 0,5 л: для 0,7 л веса нет — режим веса выключен с подсказкой.
    { category: 'Алкоголь', kind: 'Крепкий алкоголь', name: 'Виски Только 0,5', unit: 'мл', volume: 500, bottleL: 0.7, noVolume: false,
      tareVariants: [{ volumeMl: 500, tare: 380, fullG: 850 }] },
    // В «Таре» только 1 л,通用 нет; в Описи 0,75 — на 0,75 вес выключен,
    // чужую тару 1 л не подставляем.
    { category: 'Алкоголь', kind: 'Крепкий алкоголь', name: 'Виски Только 1л', unit: 'мл', volume: 750, bottleL: 0.75, noVolume: false,
      tareVariants: [{ volumeMl: 1000, tare: 520, fullG: 1470 }] },
    // Веса тары нет — «По весу» для позиции выключен.
    { category: 'Алкоголь', kind: 'Крепкий алкоголь', name: 'Джин Бифитер', unit: 'мл', volume: 700, tare: 0, bottleL: 0.7, noVolume: false },
    // Ручная плотность 1,9 — вне обычного диапазона 0,8–1,4: предупреждение.
    { category: 'Алкоголь', kind: 'Крепкий алкоголь', name: 'Ром Гавана Клуб 7', unit: 'мл', volume: 1000, tare: 420, densityManual: 1.9, bottleL: 1, noVolume: false },
    { category: 'Алкоголь', kind: 'Крепкий алкоголь', name: 'Ёжевичный инфьюз ПФ', unit: 'мл', volume: 0, tare: 0, bottleL: 0, noVolume: false },
    { category: 'Безалкогольное', kind: 'Соки и воды', name: 'Тоник для коктелей', unit: 'мл', volume: 0, tare: 0, bottleL: 0, noVolume: false },
    { category: 'Безалкогольное', kind: 'Соки и воды', name: 'Сок Апельсиновый', unit: 'мл', volume: 0, tare: 0, bottleL: 0, noVolume: false },
    { category: 'Безалкогольное', kind: 'Молочное и сыр', name: 'Сливки 11%', unit: 'мл', volume: 0, tare: 0, bottleL: 0, noVolume: true },
    { category: 'Пиво и сидр', kind: 'Разливное', name: 'Шпатен Мюнхен св', unit: 'мл', volume: 0, tare: 0, bottleL: 0, noVolume: true },
    { category: 'Продукты', kind: 'Фрукты, ягоды, зелень', name: 'Лайм', unit: 'г', volume: 0, tare: 0, bottleL: 0, noVolume: false },
    // Чай: три способа счёта — упаковка, ёмкости и россыпь. Нетто 100 г.
    { category: 'Продукты', kind: 'Чай и кофе', name: 'Чай чёрный листовой', unit: 'г', volume: 0, tare: 0, bottleL: 0, noVolume: false, packNetG: 100 },
    { category: 'Продукты', kind: 'Чай и кофе', name: 'Чай зелёный развесной', unit: 'г', volume: 0, tare: 0, bottleL: 0, noVolume: false },
    { category: 'Продукты', kind: 'Заморозка', name: 'Лёд', unit: 'шт', volume: 0, tare: 0, bottleL: 0, noVolume: false },
    { category: 'Gift-shop', kind: 'CD', name: 'CD "Manifeste" Тигран Амасян', unit: 'шт', volume: 0, tare: 0, bottleL: 0, noVolume: false },
    { category: 'Gift-shop', kind: 'Книги', name: 'Книга "Джаз в Армении"', unit: 'шт', volume: 0, tare: 0, bottleL: 0, noVolume: false },
  ]);
}

/** 60 позиций с общим словом «образец» — проверка лимита «показаны первые 50». */
function demoInventoryMany() {
  return demoInventoryItems(Array.from({ length: 60 }, (_, i) => ({
    category: 'Алкоголь', kind: 'Виски', name: 'Ром образец ' + String(i + 1).padStart(2, '0'),
    unit: 'мл', volume: 700, tare: 0, bottleL: 0.7, noVolume: false,
  })));
}

/**
 * Демо-реестр ёмкостей. Номера как на стикерах: 3 — банка 320 г, 7 — банка
 * 290 г (проверка вычитания), 9 — пакет без веса (предупреждение).
 * Последняя строка повторяет код 3 — проверка подсветки дублей: в подсчёте
 * берётся первая активная (320 г), а дубль виден в реестре.
 * Код 20 выключен — проверка «Показать выключенные».
 */
function demoContainers() {
  const c = (code, name, type, weightG, volumeMl, extra) => Object.assign({
    code, name, type, weightG, volumeMl: volumeMl || 0, photo: '', note: '', active: true,
  }, extra || {});
  return [
    c('1', 'Банка стекло 0,5 с крышкой', 'банка', 320, 500),
    c('2', 'Банка стекло 1 л', 'банка', 540, 1000),
    c('3', 'Банка стекло 0,5 с крышкой', 'банка', 320, 500),
    c('4', 'Банка стекло 0,3', 'банка', 210, 300),
    c('5', 'Гастро 1/6 нерж.', 'гастро 1/6', 180, 1000),
    c('6', 'Гастро 1/6 пластик', 'гастро 1/6', 120, 1000),
    c('7', 'Банка стекло 0,3', 'банка', 290, 300),
    c('8', 'Контейнер 1 л', 'контейнер', 95, 1000),
    c('9', 'Пакет заводской чай', 'пакет', 0, 0),
    c('10', 'Контейнер 0,5 л', 'контейнер', 70, 500),
    c('11', 'Пакет крафт', 'пакет', 12, 0),
    c('17', 'Банка большая 1 л', 'банка', 540, 1000),
    c('3', 'Банка №3 (дубль кода)', 'банка', 999, 500, { note: 'демо: вторая строка с тем же кодом' }),
    c('20', 'Банка выключенная', 'банка', 300, 500, { active: false }),
  ];
}

const acts = [
  {
    name: 'Мята — очистка', type: 'простой', output: { item: 'Мята (листья)', unit: 'г', qty: 0 },
    inputs: [{ item: 'Мята', unit: 'г', qty: 0, key: true, fixed: false, clean: false }],
  },
  {
    name: 'Лимонный фреш', type: 'простой', output: { item: 'Лимонный сок ПФ', unit: 'г', qty: 0 },
    inputs: [{ item: 'Лимоны', unit: 'г', qty: 0, key: true, fixed: false, clean: false }],
  },
  {
    name: 'Заготовка Морса', type: 'по рецепту', output: { item: 'Заготовка Морса', unit: 'г', qty: 0 },
    inputs: [
      { item: 'Клюква с/м', unit: 'г', qty: 800, key: true, fixed: false, clean: false },
      { item: 'Сахар песок', unit: 'г', qty: 400, key: false, fixed: false, clean: false },
      { item: 'Вода', unit: 'мл', qty: 500, key: false, fixed: false, clean: false },
    ],
  },
];

function config() {
  return {
    ok: true,
    theme: 'обычное',
    employees: ['Анна'],
    items: [
      { name: 'Мята', unit: 'г', category: 'Зелень' },
      { name: 'Лимоны', unit: 'г', category: 'Фрукты' },
      { name: 'Джин Монки 47', unit: 'мл', category: 'Крепкий алкоголь' },
      { name: 'Просекко', unit: 'мл', category: 'Игристое' },
      { name: 'Апероль', unit: 'мл', category: 'Ликёр' },
      { name: 'Саке', unit: 'мл', category: 'Крепкий алкоголь' },
      { name: 'Лайм', unit: 'шт', category: 'Фрукты' },
      { name: 'Клюква', unit: 'г', category: 'Ягоды' },
      { name: 'Сливки', unit: 'мл', category: 'Молочное' },
      { name: 'Тоник', unit: 'мл', category: 'Безалкогольное' },
    ],
    reasons: ['Бой', 'Порча', 'Пролив'],
    zones: ['Окно', 'Дверь', 'Склад', 'Бар', 'Холодильники', 'За баром'],
    // Фото уборки: 6 утверждённых зон и этажи — как отдаёт бэкенд после 16.
    photoZones: [
      { zone: 'Окно', floor: '2' },
      { zone: 'Дверь', floor: '2' },
      { zone: 'Склад', floor: '2' },
      { zone: 'Бар', floor: '1' },
      { zone: 'Холодильники', floor: '1' },
      { zone: 'За баром', floor: '1' },
    ],
    photoRefs: [
      { zone: 'Окно', floor: '2', active: 0, total: 0 },
      { zone: 'Дверь', floor: '2', active: 0, total: 0 },
      { zone: 'Склад', floor: '2', active: 0, total: 0 },
      { zone: 'Бар', floor: '1', active: 1, total: 1 },
      { zone: 'Холодильники', floor: '1', active: 0, total: 0 },
      { zone: 'За баром', floor: '1', active: 0, total: 0 },
    ],
    photoRefLimit: 3,
    ttk: [
      { name: 'Хуго', category: 'Игристое', glass: 'Винный', method: 'Билд', ingredients: ['Просекко 100', 'Бузина 20'], garnish: 'Мята', notes: '', photoId: '' },
    ],
    inventory: {
      active: 'Ноябрь', locations: ['Склад'], giftLocations: ['Кабинет'],
      items: state.invMany ? [...demoInventoryMany(), ...demoInventory()] : demoInventory(),
    },
    acts,
    shelfLife: [
      { name: 'Мята (листья)', short: '', hours: 24, note: '' },
      { name: 'Заготовка Морса', short: 'Морс', hours: 48, note: '' },
    ],
    factOfDay: { id: 'f1', text: 'В 1806 году «коктейль» впервые определили как смесь спиртного, сахара, воды и биттеров.', source: 'The Balance, 13.05.1806' },
    checklists: [
      { name: 'Открытие бара', items: [
        { text: 'Протереть витрину', hint: 'Без разводов', photo: false },
        { text: 'Проверить запас льда', hint: 'Лёдница полная', photo: false },
      ] },
      { name: 'Закрытие бара', items: [
        { text: 'Вынести мусор', hint: 'Пакеты заменены', photo: false },
      ] },
    ],
    features: { ...state.features },
    pairs: state.pairsOn ? [
      { a: 'Мята (листья)', b: 'Мята (ветки)', comment: 'демо: вычитание из общего веса' },
    ] : [],
    stopList: demoStopList(false),
    containers: demoContainers(),
    directions: ['Кухня → Бар', 'Бар → Кухня'],
    units: ['г', 'мл', 'шт', 'кг', 'л'],
  };
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.jpg': 'image/jpeg',
};

function json(res, obj, code = 200) {
  res.statusCode = code;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(obj));
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${PORT}`);

  if (url.pathname === '/exec') {
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      if (req.method === 'POST') {
        let b = {};
        try { b = JSON.parse(body || '{}'); } catch (e) { b = {}; }
        state.posts.push({ at: new Date().toISOString(), action: b.action, body: b });
        console.log('[POST]', b.action, b.list || b.act || '');
        if (b.action === 'login') return json(res, { ok: true, name: b.name, role: 'бармен' });
        if (b.action === 'checklistSave') {
          return json(res, { ok: true, duplicate: false, results: [{ id: b.id, status: 'saved' }] });
        }
        if (b.action === 'submit') {
          // Снимок стоп-листа: отдаём то, что «распознала» модель (обе
          // колонки), чтобы экран результата было на чём проверить.
          const results = (b.records || []).map(r => {
            if (r.type === 'photo' && (r.stopList === true || r.zone === 'Стоп-лист')) {
              const floor = String(r.floor || '1');
              const verdict = {
                level: 'stoplist', verdict: 'стоп-лист', confidence: null,
                notes: 'стоп-лист: 13, остатки: 8, недочётов: 2',
                items: [], model: 'gemini-flash-lite-latest',
                checkedAt: new Date().toISOString(), reference: '', references: [], error: '',
              };
              if (state.rememberPhotos) demoRememberPhoto(r, verdict, true);
              return {
                id: r.id, status: 'saved',
                verdict: verdict,
                stoplist: {
                  ok: true, reason: '', unreadable: '', model: 'gemini-flash-lite-latest',
                  day: dayAgo(0), floor: floor,
                  summary: 'в стопе: 5, из них по остатку 0: 1, остатки: 4, кухня отсечена: 3',
                  stop: [
                    { name: '0,3 Курпфайц нефильтрованное', canonical: '', inCatalog: false, origin: 'stop' },
                    { name: '0,5 Курпфайц нефильтрованное', canonical: '', inCatalog: false, origin: 'stop' },
                    { name: 'бут. Бридог ИПА 0,33', canonical: '', inCatalog: false, origin: 'stop' },
                    { name: 'Вишневка 40мл', canonical: '', inCatalog: false, origin: 'stop' },
                    { name: 'бут.Сидр Эйбрахолс яблочный сух.', canonical: '', inCatalog: false, origin: 'stock' },
                  ],
                  stock: [
                    { name: '0,150 Домен Брюне Шинон', qty: 3 },
                    { name: 'бут.Сидр Эйбрахолс яблочный сух.', qty: 0 },
                    { name: 'Штрудель Яблочный', qty: 4 },
                    { name: 'Настойка черная смородина 40мл', qty: 7 },
                  ],
                  excluded: [
                    'Комментарий на бар',
                    'Равиоли с лососем',
                    'Чиз-кейк "Нью-Йорк"',
                  ],
                },
              };
            }
            if (r.type === 'photo') {
              // Новый поток: зона «определяется» по этажу, кадры идут по порядку.
              state.photoRuns[r.runId] = (state.photoRuns[r.runId] || 0) + 1;
              const idx = state.photoRuns[r.runId] - 1;
              const verdict = demoPhotoVerdict(r, idx);
              if (state.rememberPhotos) demoRememberPhoto(r, verdict);
              return { id: r.id, status: 'saved', verdict: verdict };
            }
            return { id: r.id, status: 'saved' };
          });
          return json(res, { ok: true, results });
        }
        if (b.action === 'photoRecheck') {
          // Ручная смена зоны: перепроверяем «по критериям новой зоны».
          const floor = String(b.floor || '1');
          const zones = DEMO_ZONES[floor] || DEMO_ZONES['1'];
          if (!zones.includes(b.zone)) return json(res, { ok: false, error: 'Такой зоны нет в таблице зон' });
          const level = b.zone === 'Бар' ? 'ok' : 'warn';
          return json(res, {
            ok: true,
            photo: {
              level, verdict: level, confidence: 0.8,
              notes: level === 'ok' ? '' : 'warn: ведро стоит не на месте',
              issues: level === 'ok' ? '' : 'warn: ведро стоит не на месте',
              items: [], model: 'gemini-flash-lite-latest',
              checkedAt: new Date().toISOString(), reference: '', references: [], error: '',
              zone: b.zone, zoneAuto: false, zoneConfidence: null, floor, runId: String(b.runId || ''),
            },
          });
        }
        return json(res, { ok: true });
      }
      const action = url.searchParams.get('action') || '';
      if (action === 'config') return json(res, config());
      if (action === 'containers') return json(res, { ok: true, containers: demoContainers() });
      if (action === 'stopList') return json(res, demoStopList(true));
      if (action === 'openActs') return json(res, { ok: true, acts: [] });
      if (action === 'photos') return json(res, { ok: true, photos: demoPhotos() });
      if (action === 'questions') return json(res, { ok: true, questions: [], version: 'demo' });
      if (action === 'ping') return json(res, { ok: true });
      return json(res, { ok: true });
    });
    return;
  }

  if (url.pathname === '/__state') {
    for (const [k, v] of url.searchParams.entries()) {
      if (k === 'pairs') state.pairsOn = v !== 'off';
      else if (k === 'photoundef') state.photoUndef = v !== '0';
      else if (k === 'photodates') {
        state.photoDates = ['days', 'daysold', 'empty', 'many'].includes(v) ? v : 'off';
        state.photoDatesRows = state.photoDates === 'days' ? demoPhotoDates(true)
          : state.photoDates === 'daysold' ? demoPhotoDates(false)
          : state.photoDates === 'many' ? demoPhotoMany() : [];
      }
      else if (k === 'resetphotos') { state.photoRuns = {}; state.photoUndef = false; state.savedPhotos = []; }
      else if (k === 'invmany') state.invMany = v !== '0';
      else if (k === 'rememberphotos') state.rememberPhotos = v !== '0';
      else if (k in state.features) state.features[k] = v !== 'off';
    }
    return json(res, { ok: true, features: state.features, pairsOn: state.pairsOn, photoUndef: state.photoUndef,
      photoDates: state.photoDates, rememberPhotos: state.rememberPhotos, invMany: state.invMany });
  }
  if (url.pathname === '/__log') return json(res, { ok: true, posts: state.posts });
  if (url.pathname === '/__clear-log') { state.posts = []; return json(res, { ok: true }); }

  if (url.pathname === '/config.js') {
    const src = fs.readFileSync(path.join(root, 'config.js'), 'utf8');
    res.setHeader('Content-Type', MIME['.js']);
    res.setHeader('Cache-Control', 'no-store');
    res.end(src.replace(/export const API_URL = '[^']*';/, `export const API_URL = 'http://127.0.0.1:${PORT}/exec';`));
    return;
  }
  if (url.pathname === '/sw.js') {
    res.setHeader('Content-Type', MIME['.js']);
    res.setHeader('Cache-Control', 'no-store');
    res.end('/* demo: service worker отключён */');
    return;
  }

  let file = path.join(root, url.pathname === '/' ? 'index.html' : decodeURIComponent(url.pathname));
  if (!file.startsWith(root)) { res.statusCode = 403; res.end('forbidden'); return; }
  fs.readFile(file, (err, buf) => {
    if (err) { res.statusCode = 404; res.end('not found'); return; }
    res.setHeader('Content-Type', MIME[path.extname(file)] || 'application/octet-stream');
    res.setHeader('Cache-Control', 'no-store');
    res.end(buf);
  });
});

server.listen(PORT, '127.0.0.1', () => console.log(`demo on http://127.0.0.1:${PORT}`));
