/**
 * Relatório diário: junta as viagens de cada dia (km, tempo, consumo, custo, motor, direção)
 * e compara com ontem e com a média dos últimos 7 dias. O Bolt também fala o resumo.
 */
import { dayKey } from './trips.js';

const norm = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();

export { dayKey };

/** Junta uma lista de viagens em um resumo. */
export function summarize(trips, { fuelPrice = 0 } = {}) {
  const s = {
    trips: trips.length, km: 0, totalSec: 0, movingSec: 0, idleSec: 0, maxSpeed: 0,
    fuelL: 0, fuelKm: 0, idleFuelL: 0, maxCoolant: null, minVolt: null, maxVolt: null, maxRpm: 0,
    overRev: 0, hardAccel: 0, hardBrake: 0, alerts: 0, firstStart: null, lastEnd: null, hasObd: false,
  };
  for (const t of trips) {
    s.km += t.distanceKm || 0;
    s.totalSec += t.totalSec || 0;
    s.movingSec += t.movingSec || 0;
    s.idleSec += t.idleSec || 0;
    s.maxSpeed = Math.max(s.maxSpeed, t.maxSpeed || 0);
    s.fuelL += t.fuelL || 0;
    s.fuelKm += t.fuelDistanceKm || 0;
    s.idleFuelL += t.idleFuelL || 0;
    if (t.maxCoolant != null) s.maxCoolant = Math.max(s.maxCoolant ?? -99, t.maxCoolant);
    if (t.minVolt != null) s.minVolt = Math.min(s.minVolt ?? 99, t.minVolt);
    if (t.maxVolt != null) s.maxVolt = Math.max(s.maxVolt ?? 0, t.maxVolt);
    s.maxRpm = Math.max(s.maxRpm, t.maxRpm || 0);
    s.overRev += t.overRev || 0;
    s.hardAccel += t.hardAccel || 0;
    s.hardBrake += t.hardBrake || 0;
    s.alerts += t.alerts || 0;
    if (t.origin === 'obd') s.hasObd = true;
    s.firstStart = s.firstStart == null ? t.startedAt : Math.min(s.firstStart, t.startedAt);
    s.lastEnd = Math.max(s.lastEnd || 0, t.endedAt || t.startedAt);
  }
  s.avgSpeed = s.movingSec > 0 ? s.km / (s.movingSec / 3600) : 0;
  s.kmL = s.fuelL > 0.05 && s.fuelKm > 0.5 ? s.fuelKm / s.fuelL : null;
  s.cost = fuelPrice > 0 && s.fuelL > 0 ? s.fuelL * fuelPrice : null;
  s.idleCost = fuelPrice > 0 && s.idleFuelL > 0 ? s.idleFuelL * fuelPrice : null;
  s.score = ecoScore(s);
  return s;
}

/** Nota de direção econômica (0 a 10). Simples e explicável. */
export function ecoScore(s) {
  if (!s.trips || s.km < 0.5) return null;
  const per100 = (n) => (n / Math.max(s.km, 1)) * 100;
  let n = 10;
  n -= Math.min(3, per100(s.hardAccel) * 0.15);
  n -= Math.min(3, per100(s.hardBrake) * 0.15);
  n -= Math.min(2, s.overRev * 0.4);
  const idleShare = s.totalSec > 0 ? s.idleSec / s.totalSec : 0;
  if (idleShare > 0.25) n -= Math.min(1.5, (idleShare - 0.25) * 4);
  if (s.maxSpeed > 120) n -= Math.min(1.5, (s.maxSpeed - 120) / 20);
  return Math.max(0, Math.min(10, Math.round(n * 10) / 10));
}

/** Agrupa viagens por dia (mais recente primeiro). */
export function byDay(trips) {
  const map = new Map();
  for (const t of trips) {
    const k = dayKey(t.startedAt);
    if (!map.has(k)) map.set(k, []);
    map.get(k).push(t);
  }
  for (const list of map.values()) list.sort((a, b) => a.startedAt - b.startedAt);
  return [...map.entries()].sort((a, b) => (a[0] < b[0] ? 1 : -1));
}

/** Data AAAA-MM-DD de N dias atrás. */
export function daysAgo(n, now = Date.now()) {
  return dayKey(now - n * 86400000);
}

/** Nome amigável do dia: "Hoje", "Ontem", "seg, 08/12". */
export function dayLabel(k, now = Date.now()) {
  if (k === dayKey(now)) return 'Hoje';
  if (k === daysAgo(1, now)) return 'Ontem';
  const [y, m, d] = k.split('-').map(Number);
  const dt = new Date(y, m - 1, d);
  return `${['dom', 'seg', 'ter', 'qua', 'qui', 'sex', 'sáb'][dt.getDay()]}, ${String(d).padStart(2, '0')}/${String(m).padStart(2, '0')}`;
}

/** Média por dia (dos dias que tiveram viagem) num intervalo de dias. */
export function periodSummary(trips, fromKey, toKey, opts) {
  const list = trips.filter((t) => { const k = dayKey(t.startedAt); return k >= fromKey && k <= toKey; });
  const s = summarize(list, opts);
  s.days = new Set(list.map((t) => dayKey(t.startedAt))).size;
  s.kmPerDay = s.days ? s.km / s.days : 0;
  s.costPerDay = s.cost != null && s.days ? s.cost / s.days : null;
  return s;
}

/* ---------------- falas ---------------- */
const km = (v) => `${v >= 10 ? Math.round(v) : String(Math.round(v * 10) / 10).replace('.', ',')} quilômetro${v >= 2 || v === 0 ? 's' : ''}`;
const dur = (sec) => {
  const m = Math.round(sec / 60);
  if (m < 60) return `${m} minuto${m === 1 ? '' : 's'}`;
  const h = Math.floor(m / 60), r = m % 60;
  return `${h} hora${h > 1 ? 's' : ''}${r ? ` e ${r}` : ''}`;
};
const reais = (v) => `${Math.round(v)} reais`;

/** Resumo falado do dia. */
export function speakDay(s, label = 'Hoje') {
  if (!s || !s.trips) return `${label} você ainda não rodou com o carro.`;
  const parts = [`${label} você rodou ${km(s.km)} em ${dur(s.movingSec)} dirigindo`];
  if (s.idleSec >= 300) parts.push(`${dur(s.idleSec)} parado no trânsito`);
  let t = `${parts.join(', com ')}.`;
  if (s.kmL) t += ` A média foi de ${String(Math.round(s.kmL * 10) / 10).replace('.', ',')} quilômetros por litro`;
  if (s.cost != null) t += `, e gastou uns ${reais(s.cost)} de combustível`;
  if (s.kmL || s.cost != null) t += '.';
  if (s.maxCoolant != null && s.maxCoolant >= 105) t += ` Atenção: o motor chegou a ${Math.round(s.maxCoolant)} graus.`;
  if (s.score != null) t += ` Nota de direção: ${String(s.score).replace('.', ',')}.`;
  return t;
}

/** Comparação falada de hoje com ontem. */
export function speakCompare(a, b) {
  if (!a?.trips) return 'Hoje ainda não teve viagem para comparar.';
  if (!b?.trips) return `Ontem não teve viagem. ${speakDay(a)}`;
  const d = a.km - b.km;
  let t = `Hoje você rodou ${km(a.km)}, ${Math.abs(d) < 1 ? 'quase o mesmo que ontem' : d > 0 ? `${km(Math.abs(d))} a mais que ontem` : `${km(Math.abs(d))} a menos que ontem`}.`;
  if (a.kmL && b.kmL) {
    const c = a.kmL - b.kmL;
    t += Math.abs(c) < 0.3 ? ' O consumo ficou parecido.' : c > 0 ? ' E o consumo melhorou.' : ' E o consumo piorou um pouco.';
  }
  if (a.cost != null && b.cost != null) t += ` Gasto de ${reais(a.cost)} hoje contra ${reais(b.cost)} ontem.`;
  return t;
}

/** Pedidos por voz: "como foi o dia", "compara com ontem", "quanto rodei essa semana". */
export function matchReport(text) {
  const t = norm(text);
  if (!t) return null;
  if (/\b(compara|comparar|comparacao)\b.*\bontem\b|\b(hoje|dia) (contra|comparado|vs) ontem\b/.test(t)) return { kind: 'compare' };
  if (/\b(como foi|resumo|relatorio)\b.*\bontem\b/.test(t)) return { kind: 'day', when: 'yesterday' };
  if (/\b(semana|semanal)\b/.test(t) && /\b(rodei|rodou|andei|gastei|gasto|resumo|relatorio|km|quilometros|consumo)\b/.test(t)) return { kind: 'week' };
  if (/\b(mes|mensal)\b/.test(t) && /\b(rodei|rodou|andei|gastei|gasto|resumo|relatorio|km|quilometros|consumo)\b/.test(t)) return { kind: 'month' };
  if (/\b(como foi (o |meu )?dia|como foi hoje|resumo do dia|relatorio do dia|relatorio de hoje|quanto (eu )?(rodei|andei|gastei) hoje|quantos (km|quilometros) (eu )?(rodei|andei) hoje)\b/.test(t)) return { kind: 'day', when: 'today' };
  return null;
}
