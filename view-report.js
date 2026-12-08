/**
 * Relatório (antiga aba Viagens): resumo de cada dia, da semana e do mês, com trajeto no mapa,
 * consumo, gasto, saúde do motor, jeito de dirigir e comparação com ontem e com a semana.
 */
import { h, ic, card, badge, button, iconButton, emptyState, clear, confirmDialog, segmented, toast, toggle, input } from './ui.js';
import { tripsToCsv } from './trips.js';
import { fmtNum, fmtDuration, fmtDistance, downloadText } from './utils.js';
import { summarize, byDay, dayKey, daysAgo, dayLabel, periodSummary, speakDay } from './report.js';
import { ensureLeaflet } from './view-map.js';

const fmtTime = (ts) => new Date(ts).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
const money = (v) => (v == null ? '—' : `R$ ${v.toFixed(2).replace('.', ',')}`);
const kmL = (v) => (v ? `${fmtNum(v, 1)} km/L` : '—');

export function mountReport(root, ctx) {
  const { trips, settings } = ctx;
  const cleanups = [];
  const host = h('div', { class: 'view-trips view-report' });
  root.append(host);
  let period = 'day';
  let selDay = dayKey(Date.now());
  let map = null;

  const kept = () => new Set(settings.get('report.kept', []) || []);
  const price = () => Number(settings.get('report.fuelPrice', 0)) || 0;

  async function render() {
    try { map?.remove(); } catch { /* ignora */ }
    map = null;
    const veh = ctx.garage.active();
    const all = await trips.list({ vehicleId: veh?.id ?? null });
    const real = all.filter((t) => t.origin !== 'simulation');
    const days = byDay(real);
    clear(host);
    host.append(h('div', { class: 'view-head' },
      h('div', {}, h('h1', {}, 'Relatório'), h('p', {}, veh ? `${veh.nickname}: suas viagens dia a dia` : 'Suas viagens dia a dia')),
      h('div', { class: 'head-actions' }, segmented([['day', 'Dia'], ['week', 'Semana'], ['month', 'Mês']], period, (v) => { period = v; render(); }))));

    const live = trips.summary();
    if (live.active) host.append(liveCard(live));

    if (!real.length) {
      host.append(emptyState('trips', 'Nenhuma viagem ainda', 'O Bolt grava sozinho cada viagem: pelo OBD2 (com consumo e dados do motor) ou só pelo GPS do mapa (km, tempo e trajeto).'));
      host.append(prefsCard());
      return;
    }

    if (period === 'day') renderDay(days, real);
    else renderPeriod(real, period);
    host.append(prefsCard());
  }

  /* ---------- dia ---------- */
  function renderDay(days, real) {
    const keys = days.map(([k]) => k);
    if (!keys.includes(selDay)) selDay = keys[0];
    const ks = kept();
    host.append(h('div', { class: 'rep-days', role: 'tablist' }, keys.slice(0, 30).map((k) =>
      h('button', { type: 'button', class: `rep-day ${k === selDay ? 'on' : ''}`, on: { click: () => { selDay = k; render(); } } }, ks.has(k) ? '★ ' : '', dayLabel(k)))));

    const list = days.find(([k]) => k === selDay)?.[1] || [];
    const s = summarize(list, { fuelPrice: price() });
    const yest = summarize(real.filter((t) => dayKey(t.startedAt) === prevDay(selDay)), { fuelPrice: price() });
    const week = periodSummary(real, shiftDay(selDay, -7), shiftDay(selDay, -1), { fuelPrice: price() });
    const isKept = ks.has(selDay);

    host.append(card(dayLabel(selDay) === 'Hoje' || dayLabel(selDay) === 'Ontem' ? `${dayLabel(selDay)} · ${selDay.split('-').reverse().join('/')}` : dayLabel(selDay), {
      iconName: 'trips', cls: 'rep-sum',
      actions: [
        button({ label: 'Ouvir', icon: 'volume', kind: 'ghost', size: 'sm', onClick: () => ctx.voice.speak(speakDay(s, dayLabel(selDay))) }),
        button({ label: isKept ? '★ Guardado' : '☆ Guardar', kind: 'ghost', size: 'sm', onClick: () => { const k = kept(); if (k.has(selDay)) k.delete(selDay); else k.add(selDay); settings.set('report.kept', [...k]); render(); } }),
        iconButton('trash', 'Apagar este dia', async () => {
          if (await confirmDialog({ title: `Apagar ${dayLabel(selDay)}?`, message: `${list.length} viagem(ns) deste dia serão apagadas do aparelho.`, confirmLabel: 'Apagar', danger: true })) {
            for (const t of list) await trips.remove(t.id);
            const k = kept(); k.delete(selDay); settings.set('report.kept', [...k]);
            render();
          }
        }),
      ],
    },
    h('div', { class: 'stats-grid rep-grid' },
      stat('Rodados', fmtDistance(s.km), cmp(s.km, yest.trips ? yest.km : null, 'km')),
      stat('Dirigindo', fmtDuration(s.movingSec)),
      stat('Parado no trânsito', s.hasObd ? fmtDuration(s.idleSec) : '—', s.hasObd ? 'motor ligado, carro parado' : 'precisa do OBD2'),
      stat('Vel. média', `${fmtNum(s.avgSpeed, 0)} km/h`, 'em movimento'),
      stat('Vel. máxima', `${fmtNum(s.maxSpeed, 0)} km/h`),
      stat('Viagens', String(s.trips), s.firstStart ? `${fmtTime(s.firstStart)} às ${fmtTime(s.lastEnd)}` : ''),
    )));

    // combustível
    host.append(card('Combustível', { iconName: 'fuel' },
      s.hasObd ? h('div', { class: 'stats-grid rep-grid' },
        stat('Consumo médio', kmL(s.kmL), cmp(s.kmL, yest.kmL, 'kml')),
        stat('Litros gastos', s.fuelL ? `${fmtNum(s.fuelL, 1)} L` : '—', 'estimado pelo OBD2'),
        stat('Custo do dia', money(s.cost), price() ? `a ${money(price())}/L` : 'informe o preço abaixo'),
        stat('Gasto parado', s.idleFuelL ? `${fmtNum(s.idleFuelL, 2)} L` : '—', s.idleCost != null ? money(s.idleCost) : 'marcha lenta no trânsito'),
      ) : h('p', { class: 'muted' }, 'Consumo e gasto aparecem quando o OBD2 estiver conectado durante a viagem.'),
      h('div', { class: 'rep-price' }, h('span', {}, 'Preço do litro (R$)'), input({ type: 'number', step: '0.01', min: '0', inputmode: 'decimal', value: price() || '', placeholder: 'ex.: 5,89', on: { change: (e) => { settings.set('report.fuelPrice', Number(String(e.target.value).replace(',', '.')) || 0); render(); } } }))));

    // motor e direção
    if (s.hasObd) {
      host.append(h('div', { class: 'rep-two' },
        card('Saúde do motor', { iconName: 'engine' }, h('div', { class: 'stats-grid rep-grid' },
          stat('Temp. máxima', s.maxCoolant != null ? `${Math.round(s.maxCoolant)} °C` : '—', s.maxCoolant != null ? (s.maxCoolant >= 105 ? 'acima do normal!' : 'normal') : ''),
          stat('Bateria', s.minVolt != null ? `${fmtNum(s.minVolt, 1)} a ${fmtNum(s.maxVolt, 1)} V` : '—', s.minVolt != null && s.minVolt < 11.8 ? 'baixa em algum momento' : ''),
          stat('Rotação máxima', s.maxRpm ? `${fmtNum(s.maxRpm, 0)} rpm` : '—', s.overRev ? `${s.overRev}x perto do limite` : ''),
          stat('Alertas', String(s.alerts), s.alerts ? 'veja em Diagnóstico' : 'nenhum'))),
        card('Jeito de dirigir', { iconName: 'speed' }, h('div', { class: 'stats-grid rep-grid' },
          stat('Nota do dia', s.score != null ? `${String(s.score).replace('.', ',')} / 10` : '—', 'direção econômica'),
          stat('Acelerações bruscas', String(s.hardAccel)),
          stat('Freadas bruscas', String(s.hardBrake))))));
    } else if (s.trips) {
      host.append(card('Jeito de dirigir', { iconName: 'speed' }, h('div', { class: 'stats-grid rep-grid' },
        stat('Nota do dia', s.score != null ? `${String(s.score).replace('.', ',')} / 10` : '—', 'pelo GPS'),
        stat('Acelerações bruscas', String(s.hardAccel)), stat('Freadas bruscas', String(s.hardBrake)))));
    }

    // comparação
    host.append(card('Comparação', { iconName: 'history' }, h('div', { class: 'rep-cmp' },
      cmpRow('Quilômetros', s.km, yest.trips ? yest.km : null, week.days ? week.kmPerDay : null, (v) => fmtDistance(v)),
      s.hasObd ? cmpRow('Consumo', s.kmL, yest.kmL, week.kmL, (v) => kmL(v), true) : null,
      price() && s.hasObd ? cmpRow('Gasto', s.cost, yest.cost, week.costPerDay, (v) => money(v), false, true) : null,
      h('small', { class: 'muted' }, 'Média da semana = média por dia dos 7 dias anteriores que tiveram viagem.'))));

    // trajetos
    const mapEl = h('div', { class: 'rep-map' });
    host.append(card('Trajetos do dia', { iconName: 'pin', actions: button({ label: 'CSV', icon: 'download', kind: 'ghost', size: 'sm', onClick: () => downloadText(`bolt-${selDay}.csv`, tripsToCsv(list), 'text/csv') }) },
      list.some((t) => t.points?.length > 1) ? mapEl : h('p', { class: 'muted' }, 'Sem trajeto gravado neste dia (o GPS precisa estar ligado durante a viagem).'),
      h('ul', { class: 'rep-trips' }, list.map((t, i) => h('li', {},
        h('span', { class: 'rep-dot', style: `background:${COLORS[i % COLORS.length]}` }),
        h('div', {}, h('strong', {}, `${fmtTime(t.startedAt)} → ${fmtTime(t.endedAt || t.startedAt)}`), h('small', {}, `${fmtDistance(t.distanceKm)} · ${fmtDuration(t.totalSec)}${t.avgKmL ? ` · ${kmL(t.avgKmL)}` : ''}${t.origin === 'gps' ? ' · só GPS' : ''}`)),
        iconButton('trash', 'Apagar esta viagem', async () => { if (await confirmDialog({ title: 'Apagar viagem?', message: 'Esta viagem será removida do relatório.', confirmLabel: 'Apagar', danger: true })) { await trips.remove(t.id); render(); } }))))));
    if (list.some((t) => t.points?.length > 1)) drawMap(mapEl, list);
  }

  async function drawMap(el, list) {
    try {
      const L = await ensureLeaflet();
      if (!el.isConnected) return;
      map = L.map(el, { zoomControl: true, attributionControl: true });
      L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, attribution: '© OpenStreetMap' }).addTo(map);
      const all = [];
      list.forEach((t, i) => {
        const pts = (t.points || []).map((p) => [p.lat, p.lon]);
        if (pts.length < 2) return;
        all.push(...pts);
        L.polyline(pts, { color: COLORS[i % COLORS.length], weight: 5, opacity: 0.9 }).addTo(map);
        L.circleMarker(pts[0], { radius: 6, color: '#35D69A', fillOpacity: 1 }).addTo(map);
        L.circleMarker(pts[pts.length - 1], { radius: 6, color: '#FF4756', fillOpacity: 1 }).addTo(map);
      });
      if (all.length) map.fitBounds(L.latLngBounds(all), { padding: [24, 24] });
    } catch {
      el.replaceWith(h('p', { class: 'muted' }, 'Não foi possível carregar o mapa (confira a internet).'));
    }
  }

  /* ---------- semana / mês ---------- */
  function renderPeriod(real, kind) {
    const n = kind === 'week' ? 7 : 30;
    const from = daysAgo(n - 1), to = dayKey(Date.now());
    const s = periodSummary(real, from, to, { fuelPrice: price() });
    const prev = periodSummary(real, daysAgo(2 * n - 1), daysAgo(n), { fuelPrice: price() });
    host.append(card(kind === 'week' ? 'Últimos 7 dias' : 'Últimos 30 dias', { iconName: 'calendar', cls: 'rep-sum' },
      h('div', { class: 'stats-grid rep-grid' },
        stat('Rodados', fmtDistance(s.km), cmp(s.km, prev.trips ? prev.km : null, 'km')),
        stat('Dias com viagem', String(s.days), `${fmtDistance(s.kmPerDay)} por dia`),
        stat('Dirigindo', fmtDuration(s.movingSec)),
        stat('Parado no trânsito', s.hasObd ? fmtDuration(s.idleSec) : '—'),
        stat('Consumo médio', kmL(s.kmL), cmp(s.kmL, prev.kmL, 'kml')),
        stat('Gasto', money(s.cost), s.cost != null ? `${money(s.costPerDay)} por dia` : 'informe o preço do litro'),
        stat('Nota média', s.score != null ? `${String(s.score).replace('.', ',')} / 10` : '—'),
        stat('Viagens', String(s.trips)))));
    // barras por dia
    const rows = [];
    for (let i = n - 1; i >= 0; i--) {
      const k = daysAgo(i);
      const d = summarize(real.filter((t) => dayKey(t.startedAt) === k));
      rows.push([k, d.km]);
    }
    const max = Math.max(1, ...rows.map((r) => r[1]));
    host.append(card('Quilômetros por dia', { iconName: 'history' }, h('div', { class: 'rep-bars' }, rows.map(([k, v]) =>
      h('button', { type: 'button', class: 'rep-bar', title: `${dayLabel(k)}: ${fmtDistance(v)}`, on: { click: () => { if (v > 0) { period = 'day'; selDay = k; render(); } } } },
        h('span', { class: 'rep-bar-fill', style: `height:${Math.max(2, (v / max) * 100)}%` }),
        h('small', {}, n === 7 ? dayLabel(k).replace(/,.*/, '') : k.slice(8)))))));
  }

  /* ---------- peças ---------- */
  const stat = (l, v, sub = '') => h('div', { class: 'stat' }, h('small', {}, l), h('strong', {}, v), sub ? (typeof sub === 'string' ? h('span', {}, sub) : sub) : null);

  function cmp(cur, prev, kind) {
    if (cur == null || prev == null || !prev) return '';
    const d = cur - prev;
    if (Math.abs(d) < (kind === 'kml' ? 0.2 : 0.5)) return h('span', { class: 'rep-eq' }, '= ontem');
    const up = d > 0;
    const good = kind === 'kml' ? up : null;
    return h('span', { class: good == null ? 'rep-neutral' : good ? 'rep-good' : 'rep-bad' }, `${up ? '▲' : '▼'} ${kind === 'kml' ? fmtNum(Math.abs(d), 1) : fmtNum(Math.abs(d), Math.abs(d) < 10 ? 1 : 0)} vs ontem`);
  }

  function cmpRow(label, today, yest, weekAvg, fmt, higherIsBetter = null, lowerIsBetter = false) {
    const cell = (v) => h('strong', {}, v == null ? '—' : fmt(v));
    const tone = (ref) => {
      if (today == null || ref == null) return '';
      if (higherIsBetter) return today >= ref ? 'rep-good' : 'rep-bad';
      if (lowerIsBetter) return today <= ref ? 'rep-good' : 'rep-bad';
      return '';
    };
    return h('div', { class: 'rep-cmprow' }, h('span', {}, label), h('div', {}, h('small', {}, 'Hoje'), cell(today)), h('div', { class: tone(yest) }, h('small', {}, 'Ontem'), cell(yest)), h('div', { class: tone(weekAvg) }, h('small', {}, 'Média semana'), cell(weekAvg)));
  }

  function liveCard(t) {
    return card('Viagem em andamento', { iconName: 'road', cls: 'trip-live is-live' }, h('div', { class: 'live-row' },
      h('div', { class: 'stats-row' }, stat('Distância', fmtDistance(t.distanceKm)), stat('Tempo', fmtDuration(t.totalSec)), stat('Vel. média', `${fmtNum(t.avgSpeedKmh, 0)} km/h`)),
      h('div', { class: 'head-actions' }, t.origin === 'gps' ? badge('Só GPS', 'neutral') : badge('OBD2', 'ok'), button({ label: 'Encerrar', icon: 'stop', onClick: async () => { await trips.stop(); render(); } }))));
  }

  function prefsCard() {
    return card('Preferências', { iconName: 'sliders', cls: 'trip-prefs' },
      pref('Gravar viagens sozinho', 'Começa quando o carro anda e termina quando desliga ou fica parado.', toggle(settings.get('trips.autoRecord', true), (v) => settings.set('trips.autoRecord', v))),
      pref('Gravar o trajeto pelo GPS', 'Mostra o caminho no mapa do relatório. Sem OBD2, o GPS também conta os km.', toggle(settings.get('trips.gps', true), (v) => { settings.set('trips.gps', v); if (v) ctx.nav?.startGps(); })),
      pref('Bolt fala o resumo ao desligar', 'Quando o carro desliga, ele conta como foi o dia.', toggle(settings.get('report.speakOnStop', true), (v) => settings.set('report.speakOnStop', v))),
      pref('Apagar dias antigos', 'Dias com mais de 90 dias são apagados sozinhos, menos os guardados (★).', toggle(settings.get('report.autoClean', true), (v) => settings.set('report.autoClean', v))));
  }
  const pref = (t, d, ctl) => h('div', { class: 'pref-row' }, h('div', {}, h('strong', {}, t), h('small', {}, d)), ctl);

  render();
  cleanups.push(ctx.garage.on('change', render), trips.on('stopped', render), trips.on('started', render), trips.on('discarded', render), trips.on('removed', () => {}));
  cleanups.push(ctx.onTick(() => { if (trips.active) { const el = host.querySelector('.trip-live'); if (el) el.replaceWith(liveCard(trips.summary())); } }));
  return { destroy: () => { cleanups.forEach((c) => c && c()); try { map?.remove(); } catch { /* ignora */ } } };
}

const COLORS = ['#3EE2FF', '#FFB547', '#B98CFF', '#35D69A', '#FF7AA8', '#7AA2FF'];
function shiftDay(k, n) {
  const [y, m, d] = k.split('-').map(Number);
  return dayKey(new Date(y, m - 1, d + n, 12).getTime());
}
function prevDay(k) { return shiftDay(k, -1); }
