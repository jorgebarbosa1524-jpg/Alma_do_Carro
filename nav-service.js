/**
 * Navegação do Bolt: GPS, busca de endereço, rota e curvas faladas em português.
 *
 * Usa serviços abertos (gratuitos, sem chave):
 *  - Busca de endereço: Photon (komoot) com Nominatim (OpenStreetMap) como reserva.
 *  - Rota: OSRM do OpenStreetMap Alemanha (FOSSGIS) com o servidor de demonstração do OSRM como reserva.
 * Sem trânsito ao vivo e sem alertas da comunidade (isso só existe dentro do Waze).
 */
import { Emitter } from './events.js';

const PHOTON = 'https://photon.komoot.io/api/';
const NOMINATIM = 'https://nominatim.openstreetmap.org/search';
const ROUTERS = [
  'https://routing.openstreetmap.de/routed-car/route/v1/driving/',
  'https://router.project-osrm.org/route/v1/driving/',
];

const R = 6371000;
const rad = (d) => (d * Math.PI) / 180;
/** Distância em metros entre dois pontos [lat, lon]. */
export function dist(a, b) {
  const dLat = rad(b[0] - a[0]);
  const dLon = rad(b[1] - a[1]);
  const s = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a[0])) * Math.cos(rad(b[0])) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(s)));
}

/** Rumo (graus, 0 = norte, sentido horário) de a para b. */
export function bearing(a, b) {
  const y = Math.sin(rad(b[1] - a[1])) * Math.cos(rad(b[0]));
  const x = Math.cos(rad(a[0])) * Math.sin(rad(b[0])) - Math.sin(rad(a[0])) * Math.cos(rad(b[0])) * Math.cos(rad(b[1] - a[1]));
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
}

/** Distância de um ponto ao segmento a-b (metros, aproximação plana local). */
function distToSeg(p, a, b) {
  const k = Math.cos(rad(p[0]));
  const ax = (a[1] - p[1]) * k, ay = a[0] - p[0];
  const bx = (b[1] - p[1]) * k, by = b[0] - p[0];
  const dx = bx - ax, dy = by - ay;
  const L = dx * dx + dy * dy;
  let t = L ? -(ax * dx + ay * dy) / L : 0;
  t = Math.max(0, Math.min(1, t));
  const x = ax + t * dx, y = ay + t * dy;
  return Math.sqrt(x * x + y * y) * (Math.PI / 180) * R;
}

const norm = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();

/**
 * Entende pedidos de navegação falados.
 * Devolve { kind: 'go'|'cancel'|'map'|'status', dest?, app?: 'waze'|'bolt' } ou null.
 */
export function matchNav(text) {
  const t = norm(text);
  if (!t) return null;
  const waze = /\bwaze\b|\bueize\b|\bueis\b|\bweize\b/.test(t);
  if (/\b(cancela|cancelar|cancele|para|parar|pare|encerra|encerrar|desliga|desligar|termina|terminar|fecha|fechar)\b.*\b(rota|navegacao|gps|percurso|viagem)\b/.test(t)) return { kind: 'cancel' };
  if (/\b(quanto (tempo )?falta|quantos (km|quilometros) falta|que horas (eu )?chego|quando (eu )?chego|falta muito|ja (to|estou) chegando|previsao de chegada)\b/.test(t)) return { kind: 'status' };
  const m = t.match(/\b(?:me leva|me leve|leva|leve|levar|navega|navegar|navegue|vamos|vambora|bora|quero ir|preciso ir|vamos ir|como (?:eu )?chego|tra[cs]a(?:r)?(?: uma)? rota|faz(?: uma)? rota|rota|abre(?: o)? (?:waze|ueize|mapa)|abrir(?: o)? (?:waze|mapa)|mapa)\b(?: (?:pelo|no|com o|usando o) (?:waze|ueize|mapa))? (?:ate|para|pra|pro|pros|pras|na|no|nas|nos|ao|aos|a|em) (.+)$/);
  if (m) {
    let dest = m[1].replace(/\b(pelo|no|com o|usando o|usando|com|pelo app do) (waze|ueize|ueis|weize|mapa|gps)\b/g, '').replace(/\b(por favor|agora|ai|pra mim|para mim)\b/g, '').replace(/\s+/g, ' ').trim().replace(/^(a|o|as|os|um|uma) /, '');
    if (dest.length >= 2) return { kind: 'go', dest, app: waze ? 'waze' : 'bolt' };
  }
  if (/\b(abre|abrir|abra|mostra|mostrar|mostre|liga|ligar|ver)\b.*\b(mapa|gps|navegacao)\b/.test(t) || /^(mapa|gps)$/.test(t)) return { kind: 'map' };
  if (waze && /\b(abre|abrir|abra|liga|ligar|chama)\b/.test(t)) return { kind: 'map', app: 'waze' };
  return null;
}

/* ---------------- frases das manobras ---------------- */
const SIDE = { left: 'à esquerda', right: 'à direita', 'slight left': 'levemente à esquerda', 'slight right': 'levemente à direita', 'sharp left': 'bem fechado à esquerda', 'sharp right': 'bem fechado à direita', straight: 'em frente', uturn: 'o retorno' };
const ORD = ['', 'primeira', 'segunda', 'terceira', 'quarta', 'quinta', 'sexta', 'sétima', 'oitava'];

/** Texto da manobra (sem a distância), ex.: "vire à direita na Rua Tal". */
export function maneuverText(step) {
  if (!step) return '';
  const mv = step.maneuver || {};
  const mod = mv.modifier || '';
  const road = step.name ? ` na ${step.name}` : step.ref ? ` na ${step.ref}` : '';
  const onto = step.name ? ` para a ${step.name}` : step.ref ? ` para a ${step.ref}` : '';
  switch (mv.type) {
    case 'depart': return `siga${road || ' em frente'}`;
    case 'arrive': return 'você chegou ao destino';
    case 'roundabout': case 'rotary': case 'roundabout turn': {
      const n = mv.exit && mv.exit < ORD.length ? ORD[mv.exit] : mv.exit ? `${mv.exit}ª` : '';
      return n ? `na rotatória, pegue a ${n} saída${onto}` : `entre na rotatória${onto}`;
    }
    case 'exit roundabout': case 'exit rotary': return `saia da rotatória${onto}`;
    case 'merge': return `entre${onto || ' na pista'} ${mod.includes('left') ? 'pela esquerda' : mod.includes('right') ? 'pela direita' : ''}`.trim();
    case 'on ramp': return `pegue o acesso ${SIDE[mod] || ''}${onto}`.replace(/\s+/g, ' ').trim();
    case 'off ramp': return `pegue a saída ${SIDE[mod] || ''}${onto}`.replace(/\s+/g, ' ').trim();
    case 'fork': return `na bifurcação, mantenha-se ${mod.includes('left') ? 'à esquerda' : 'à direita'}${onto}`;
    case 'end of road': return `no fim da via, vire ${SIDE[mod] || ''}${road}`.replace(/\s+/g, ' ').trim();
    case 'continue': case 'new name':
      if (mod === 'uturn') return 'faça o retorno';
      if (!mod || mod === 'straight') return `continue em frente${road}`;
      return `mantenha-se ${SIDE[mod] || ''}${road}`.replace(/\s+/g, ' ').trim();
    case 'notification': return `continue${road}`;
    default:
      if (mod === 'uturn') return 'faça o retorno';
      if (mod === 'straight') return `siga em frente${road}`;
      return `vire ${SIDE[mod] || ''}${road}`.replace(/\s+/g, ' ').trim();
  }
}

/** Distância falada: "em 300 metros", "em 1,5 quilômetro". */
export function sayDist(m) {
  if (m >= 950) {
    const km = Math.round(m / 100) / 10;
    return `em ${String(km).replace('.', ',')} ${km >= 2 ? 'quilômetros' : 'quilômetro'}`;
  }
  const r = m >= 300 ? Math.round(m / 100) * 100 : m >= 100 ? Math.round(m / 50) * 50 : Math.max(10, Math.round(m / 10) * 10);
  return `em ${r} metros`;
}

/** Distância para mostrar na tela. */
export function fmtDist(m) {
  if (m == null || !isFinite(m)) return '—';
  if (m >= 1000) return `${(m / 1000).toFixed(m >= 10000 ? 0 : 1).replace('.', ',')} km`;
  return `${Math.max(0, Math.round(m / 10) * 10)} m`;
}

export function fmtDur(s) {
  if (s == null || !isFinite(s)) return '—';
  const min = Math.round(s / 60);
  if (min < 60) return `${min} min`;
  return `${Math.floor(min / 60)} h ${String(min % 60).padStart(2, '0')}`;
}

/** Ícone (nome lógico) da manobra para o banner. */
export function maneuverIcon(step) {
  const mv = step?.maneuver || {};
  const mod = mv.modifier || '';
  if (mv.type === 'arrive') return 'flag';
  if (/roundabout|rotary/.test(mv.type || '')) return 'roundabout';
  if (mod === 'uturn') return 'uturn';
  if (mod.includes('left')) return mod.includes('slight') ? 'slight-left' : 'left';
  if (mod.includes('right')) return mod.includes('slight') ? 'slight-right' : 'right';
  return 'straight';
}

/* ---------------- serviço ---------------- */
export class NavService extends Emitter {
  /**
   * @param {{ speak:(t:string)=>void, getSetting:(p:string,d:any)=>any, fetchFn?:typeof fetch, geo?:Geolocation, openExternal?:(url:string)=>boolean }} deps
   */
  constructor({ speak, getSetting, fetchFn, geo, openExternal }) {
    super();
    this.speak = speak;
    this.getSetting = getSetting;
    this.fetch = fetchFn || ((...a) => fetch(...a));
    this.geo = geo || (typeof navigator !== 'undefined' ? navigator.geolocation : null);
    this.openExternal = openExternal || ((url) => { try { window.open(url, '_blank'); return true; } catch { return false; } });
    this.pos = null; // { lat, lon, acc, speed (km/h), heading, ts }
    this.watchId = null;
    this.route = null; // { coords:[[lat,lon]], steps, distance, duration, dest }
    this.stepIdx = 0;
    this.said = {};
    this.offCount = 0;
    this.lastReroute = 0;
    this.remaining = null; // { distance, duration }
  }

  get active() { return !!this.route; }

  /* ---------- GPS ---------- */
  startGps() {
    if (this.watchId != null || !this.geo) return !!this.geo;
    try {
      this.watchId = this.geo.watchPosition(
        (p) => this.#onFix(p),
        (e) => this.emit('gps-error', e?.code === 1 ? 'Permissão de localização negada.' : 'Sem sinal de GPS no momento.'),
        { enableHighAccuracy: true, maximumAge: 1000, timeout: 20000 },
      );
    } catch { return false; }
    return true;
  }

  stopGps() {
    if (this.watchId != null) try { this.geo.clearWatch(this.watchId); } catch { /* ignora */ }
    this.watchId = null;
  }

  /** Espera a primeira posição (até ms). */
  waitFix(ms = 15000) {
    if (this.pos) return Promise.resolve(this.pos);
    this.startGps();
    return new Promise((res) => {
      const t = setTimeout(() => { off(); res(this.pos); }, ms);
      const off = this.on('position', (p) => { clearTimeout(t); off(); res(p); });
    });
  }

  #onFix(p) {
    const c = p.coords;
    const prev = this.pos;
    let speed = c.speed != null && c.speed >= 0 ? c.speed * 3.6 : null;
    if (speed == null && prev && p.timestamp > prev.ts) {
      const dt = (p.timestamp - prev.ts) / 1000;
      if (dt > 0 && dt < 10) speed = (dist([prev.lat, prev.lon], [c.latitude, c.longitude]) / dt) * 3.6;
    }
    // Direção: calculada pelo próprio movimento (o "heading" do GPS de algumas centrais vem errado).
    let heading = prev?.heading ?? null;
    if (prev) {
      const moved = dist([prev.lat, prev.lon], [c.latitude, c.longitude]);
      if (moved > 6) heading = bearing([prev.lat, prev.lon], [c.latitude, c.longitude]);
    }
    if (heading == null && Number.isFinite(c.heading) && (speed || 0) > 5) heading = c.heading;
    // posição anterior só avança quando andou de verdade (evita direção girando parado)
    if (prev && dist([prev.lat, prev.lon], [c.latitude, c.longitude]) <= 6 && heading === prev.heading) {
      this.pos = { ...prev, acc: c.accuracy, speed, ts: p.timestamp || Date.now() };
      this.emit('position', this.pos);
      if (this.route) this.#progress();
      return;
    }
    this.pos = { lat: c.latitude, lon: c.longitude, acc: c.accuracy, speed, heading, ts: p.timestamp || Date.now() };
    this.emit('position', this.pos);
    if (this.route) this.#progress();
  }

  /* ---------- busca de endereço ---------- */
  async search(q, { limit = 6 } = {}) {
    q = String(q || '').trim();
    if (!q) return [];
    const near = this.pos;
    try {
      const u = new URL(PHOTON);
      u.searchParams.set('q', q);
      u.searchParams.set('limit', String(limit));
      u.searchParams.set('lang', 'default');
      if (near) { u.searchParams.set('lat', near.lat.toFixed(5)); u.searchParams.set('lon', near.lon.toFixed(5)); }
      const r = await this.#get(u.toString(), 10000);
      const out = (r.features || []).map((f) => {
        const p = f.properties || {};
        const [lon, lat] = f.geometry?.coordinates || [];
        const title = p.name || [p.street, p.housenumber].filter(Boolean).join(', ') || p.city || q;
        const sub = [p.street && p.name ? [p.street, p.housenumber].filter(Boolean).join(', ') : '', p.district, p.city, p.state].filter(Boolean).join(' · ');
        return { title, sub, lat, lon };
      }).filter((x) => isFinite(x.lat) && isFinite(x.lon));
      if (out.length) return this.#rank(out);
    } catch { /* tenta a reserva */ }
    const u = new URL(NOMINATIM);
    u.searchParams.set('q', q);
    u.searchParams.set('format', 'jsonv2');
    u.searchParams.set('limit', String(limit));
    u.searchParams.set('countrycodes', 'br');
    u.searchParams.set('accept-language', 'pt-BR');
    const r = await this.#get(u.toString(), 12000);
    return this.#rank((r || []).map((x) => ({ title: x.name || String(x.display_name || '').split(',')[0], sub: String(x.display_name || '').split(',').slice(1, 4).join(',').trim(), lat: Number(x.lat), lon: Number(x.lon) })));
  }

  /** Lugares no Brasil e mais perto primeiro. */
  #rank(list) {
    const p = this.pos;
    if (!p) return list;
    return list.map((x) => ({ ...x, d: dist([p.lat, p.lon], [x.lat, x.lon]) })).sort((a, b) => a.d - b.d);
  }

  async #get(url, ms) {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), ms);
    try {
      const res = await this.fetch(url, { signal: ctl.signal, headers: { Accept: 'application/json' } });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    } finally {
      clearTimeout(t);
    }
  }

  /* ---------- rota ---------- */
  async routeTo(dest, { quiet = false } = {}) {
    const from = this.pos || (await this.waitFix());
    if (!from) throw new Error('Ainda não peguei o sinal do GPS. Espere uns segundos em céu aberto.');
    let lastErr = null;
    for (const base of ROUTERS) {
      try {
        const url = `${base}${from.lon.toFixed(6)},${from.lat.toFixed(6)};${dest.lon.toFixed(6)},${dest.lat.toFixed(6)}?overview=full&geometries=geojson&steps=true&alternatives=false`;
        const j = await this.#get(url, 15000);
        const r = j.routes?.[0];
        if (!r) throw new Error('sem rota');
        const steps = (r.legs?.[0]?.steps || []).map((s) => ({ name: s.name || '', ref: s.ref || '', distance: s.distance, duration: s.duration, maneuver: s.maneuver, at: [s.maneuver.location[1], s.maneuver.location[0]] }));
        this.route = { coords: r.geometry.coordinates.map(([lo, la]) => [la, lo]), steps, distance: r.distance, duration: r.duration, dest };
        this.stepIdx = 0;
        this.said = {};
        this.offCount = 0;
        this.remaining = { distance: r.distance, duration: r.duration };
        this.emit('route', this.route);
        if (!quiet) {
          const first = steps[1] ? `Primeiro, ${sayDist(dist([from.lat, from.lon], steps[1].at))}, ${maneuverText(steps[1])}.` : '';
          this.say(`Rota para ${dest.title}: ${fmtDistSpoken(r.distance)}, cerca de ${fmtDurSpoken(r.duration)}. ${first}`);
        }
        this.#progress();
        return this.route;
      } catch (e) {
        lastErr = e;
      }
    }
    throw new Error(lastErr?.name === 'AbortError' ? 'O serviço de rotas demorou demais. Confira a internet.' : 'Não consegui calcular a rota agora. Confira a internet.');
  }

  /** Busca o lugar e já começa a rota (comando de voz). */
  async goTo(text) {
    const list = await this.search(text);
    if (!list.length) throw new Error(`Não encontrei "${text}" no mapa.`);
    const dest = list[0];
    await this.routeTo(dest);
    return dest;
  }

  cancel({ silent = false } = {}) {
    if (!this.route) return false;
    this.route = null;
    this.remaining = null;
    this.emit('route', null);
    if (!silent) this.say('Rota cancelada.');
    return true;
  }

  statusText() {
    if (!this.route || !this.remaining) return 'Não tem nenhuma rota ativa agora.';
    const eta = new Date(Date.now() + this.remaining.duration * 1000);
    const hh = `${eta.getHours()}:${String(eta.getMinutes()).padStart(2, '0')}`;
    return `Faltam ${fmtDistSpoken(this.remaining.distance)}, uns ${fmtDurSpoken(this.remaining.duration)}. Chegada perto das ${hh}.`;
  }

  say(t) {
    if (!t) return;
    t = t.charAt(0).toUpperCase() + t.slice(1);
    if (this.getSetting('nav.voice', true)) this.speak(t);
    this.emit('say', t);
  }

  /** Acompanha o carro na rota: próxima manobra, avisos falados, desvio e chegada. */
  #progress() {
    const r = this.route;
    const p = this.pos;
    if (!r || !p) return;
    const here = [p.lat, p.lon];

    // chegada
    const dEnd = dist(here, [r.dest.lat, r.dest.lon]);
    if (dEnd < 35) {
      this.say(`Você chegou: ${r.dest.title}.`);
      this.route = null;
      this.remaining = null;
      this.emit('route', null);
      this.emit('arrived', r.dest);
      return;
    }

    // ponto mais próximo da rota
    let best = Infinity, bestI = 0;
    for (let i = 0; i < r.coords.length - 1; i++) {
      const d = distToSeg(here, r.coords[i], r.coords[i + 1]);
      if (d < best) { best = d; bestI = i; }
    }
    // fora da rota: recalcula
    const tol = Math.max(45, Math.min(120, (p.acc || 20) * 1.5));
    if (best > tol) {
      this.offCount++;
      if (this.offCount >= 3 && Date.now() - this.lastReroute > 15000) {
        this.lastReroute = Date.now();
        this.offCount = 0;
        this.say('Recalculando a rota.');
        this.routeTo(r.dest, { quiet: true }).catch(() => {});
        return;
      }
    } else {
      this.offCount = 0;
    }

    // restante
    let rest = dist(here, r.coords[bestI + 1] || r.coords[bestI]);
    for (let i = bestI + 1; i < r.coords.length - 1; i++) rest += dist(r.coords[i], r.coords[i + 1]);
    const ratio = r.distance > 0 ? rest / r.distance : 0;
    this.remaining = { distance: rest, duration: r.duration * ratio };

    // próxima manobra: a primeira (depois da saída) cujo ponto ainda está à frente
    let k = Math.max(1, this.stepIdx);
    while (k < r.steps.length - 1 && dist(here, r.steps[k].at) < 22) k++;
    // avança se a manobra já ficou para trás (passou perto e agora se afasta)
    const nextStep = r.steps[k];
    if (!nextStep) return;
    const dNext = dist(here, nextStep.at);
    if (this.said[`${k}:near`] && dNext > 40 && k < r.steps.length - 1) k++;
    if (k !== this.stepIdx) { this.stepIdx = k; this.emit('step', k); }
    const step = r.steps[this.stepIdx];
    const d = dist(here, step.at);
    this.emit('progress', { step, stepIdx: this.stepIdx, distance: d, remaining: this.remaining, offRoute: best > tol });

    // avisos falados: longe (rodovia), 300 m e agora
    const fast = (p.speed || 0) > 70;
    const keyFar = `${this.stepIdx}:far`, keyMid = `${this.stepIdx}:mid`, keyNear = `${this.stepIdx}:near`;
    if (step.maneuver?.type === 'arrive') {
      if (d < 250 && !this.said[keyMid]) { this.said[keyMid] = 1; this.say(`${sayDist(d)}, você chega ao destino.`); }
      return;
    }
    if (fast && d < 1600 && d > 900 && !this.said[keyFar]) { this.said[keyFar] = 1; this.say(`${sayDist(d)}, ${maneuverText(step)}.`); return; }
    if (d < (fast ? 500 : 320) && d > (fast ? 150 : 90) && !this.said[keyMid]) { this.said[keyMid] = 1; this.said[keyFar] = 1; this.say(`${sayDist(d)}, ${maneuverText(step)}.`); return; }
    if (d < (fast ? 120 : 60) && !this.said[keyNear]) {
      this.said[keyNear] = 1; this.said[keyMid] = 1; this.said[keyFar] = 1;
      const t = maneuverText(step);
      this.say(`Agora, ${t}.`);
    }
  }

  /* ---------- Waze ---------- */
  /** Abre o Waze já navegando para o destino (por endereço ou coordenada). */
  openWaze(dest) {
    let url;
    if (dest && isFinite(dest.lat) && isFinite(dest.lon)) url = `https://waze.com/ul?ll=${dest.lat},${dest.lon}&navigate=yes`;
    else if (dest && typeof dest === 'string') url = `https://waze.com/ul?q=${encodeURIComponent(dest)}&navigate=yes`;
    else url = 'https://waze.com/ul';
    this.emit('waze', dest);
    return this.openExternal(url);
  }
}

function fmtDistSpoken(m) {
  if (m >= 1000) {
    const km = m >= 10000 ? Math.round(m / 1000) : Math.round(m / 100) / 10;
    return `${String(km).replace('.', ',')} ${km >= 2 ? 'quilômetros' : 'quilômetro'}`;
  }
  return `${Math.round(m / 10) * 10} metros`;
}

function fmtDurSpoken(s) {
  const min = Math.max(1, Math.round(s / 60));
  if (min < 60) return `${min} ${min === 1 ? 'minuto' : 'minutos'}`;
  const h = Math.floor(min / 60), mm = min % 60;
  return `${h} ${h === 1 ? 'hora' : 'horas'}${mm ? ` e ${mm} minutos` : ''}`;
}
