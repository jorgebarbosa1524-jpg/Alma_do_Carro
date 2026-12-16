/**
 * Navegação do Bolt: GPS, busca de endereço, rota e curvas faladas em português.
 *
 * Usa serviços abertos (gratuitos, sem chave):
 *  - Busca de endereço: Photon (komoot) com Nominatim (OpenStreetMap) como reserva.
 *  - Rota: OSRM do OpenStreetMap Alemanha (FOSSGIS) com o servidor de demonstração do OSRM como reserva.
 * Sem trânsito ao vivo e sem alertas da comunidade (isso só existe dentro do Waze).
 */
import { Emitter } from './events.js';

const ABBR = [
  [/\b(av|avd|aven)\.?(?=\s)/i, 'Avenida'], [/\br\.(?=\s)/i, 'Rua'], [/\bal\.?(?=\s)/i, 'Alameda'],
  [/\b(p[çc]a|pr)\.?(?=\s)/i, 'Praça'], [/\brod\.?(?=\s)/i, 'Rodovia'], [/\best\.?(?=\s)/i, 'Estrada'],
  [/\btrav?\.?(?=\s)/i, 'Travessa'], [/\bdr\.?(?=\s)/i, 'Doutor'], [/\bprof\.?(?=\s)/i, 'Professor'],
  [/\bsta?\.?(?=\s)/i, (m) => (/sta/i.test(m) ? 'Santa' : 'Santo')], [/\bvl\.?(?=\s)/i, 'Vila'], [/\bjd\.?(?=\s)/i, 'Jardim'],
];

/** Variações de busca de um endereço, da mais completa para a mais simples (sem repetir). */
export function searchVariants(q) {
  const out = [];
  const add = (text, extra = {}) => {
    const t = String(text || '').replace(/\s+/g, ' ').replace(/\s+,/g, ',').replace(/,\s*,/g, ',').replace(/^[,\s]+|[,\s]+$/g, '').trim();
    if (t && !out.some((x) => x.q.toLowerCase() === t.toLowerCase())) out.push({ q: t, ...extra });
  };
  const raw = String(q || '').trim();
  let full = raw;
  for (const [re, rep] of ABBR) full = full.replace(re, rep);
  // número da casa: "…, 1115", "… 1115", "… nº 1115" (fica fora do nome da rua)
  // o número da casa é o que vem no fim ou logo antes de ", cidade"/" - bairro" (não o "7" de "Rua 7 de Setembro")
  const m = full.match(/^(.*\S)(?:,\s*|\s+)(?:n[ºo°]?\.?\s*)?(\d{1,5}[a-z]?)(?=\s*$|\s*,|\s+-|\s*-\s)(.*)$/i);
  let number = m ? m[2] : '';
  let street = m ? (m[1].replace(/\s+(n[ºo°]?|n[uú]mero)\.?$/i, '') + (m[3] ? ' ' + m[3].replace(/^[\s,-]+/, ', ') : '')) : '';
  if (!m) {
    // "Avenida X 1115 Jundiaí": número no meio, sem vírgula (só com 3+ palavras antes, para não mexer em "Rua 7 de Setembro")
    const k = full.match(/^((?:\S+\s+){2,}\S*[a-zà-ú]\S*)\s+(?:n[ºo°]?\.?\s*)?(\d{1,5}[a-z]?)\s+([a-zà-ú].*)$/i);
    if (k) { number = k[2]; street = `${k[1]}, ${k[3]}`; }
  }
  add(raw);
  add(full);
  if (street && /[a-zà-ú]{3}/i.test(street)) add(street, { noNumber: true, number });
  // último recurso: sem "Avenida/Rua…" (o mapa às vezes cadastra com outro tipo de via)
  const base = (street || full).replace(/^(avenida|rua|alameda|travessa|estrada|rodovia|praça)\s+/i, '');
  if (base !== (street || full) && base.split(/\s+/).length >= 2) add(base, { noNumber: !!number, number });
  return out;
}

/** Lugares pessoais: só valem se o motorista salvou um favorito com esse nome. */
const PERSONAL_RE = /^(o |a |pro |pra |para o |para a |ao |à |meu |minha )?(trabalho|servi[cç]o|empresa|escrit[oó]rio|casa|minha casa|lar|academia|faculdade|escola|col[eé]gio|firma)$/i;
/** Destino por voz mais longe que isso pede confirmação no mapa. */
const FAR_KM = 150;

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
function jeepEdition() {
  try { return /^(renegade|jeepauto)$/.test(String(globalThis.AlmaAndroid?.flavor?.() || '')); } catch { return false; }
}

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
  // Jeep (2.9.8): mais jeitos de pedir rota sem depender da IA ("coloca o endereço de casa",
  // "vai pra casa", "ir para o trabalho", "volta pra casa").
  if (jeepEdition()) {
    const m2 = t.match(/\b(?:coloca|coloque|colocar|poe|bota|bote|botar|marca|marque|marcar|seta|setar|procura|procure)\b(?: (?:o|a|um|uma))? (?:endereco|rota|caminho|destino|navegacao)(?: (?:de|da|do|para|pra|pro|ate|ao|a))? (.+)$/)
      || t.match(/^(?:(?:eu )?(?:quero )?(?:vai|ir|vou|volta|voltar|voltando|indo|segue|siga|seguir))(?: (?:direto|embora))? (?:para|pra|pro|ate|ao|a|em|pros|pras) (.+)$/);
    if (m2) {
      const dest = m2[1].replace(/\b(pelo|no|com o|usando o|usando|com) (waze|ueize|ueis|weize|mapa|gps)\b/g, '').replace(/\b(por favor|agora|ai|pra mim|para mim)\b/g, '').replace(/\s+/g, ' ').trim().replace(/^(a|o|as|os|um|uma) /, '');
      if (dest.length >= 2) return { kind: 'go', dest, app: waze ? 'waze' : 'bolt' };
    }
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
  constructor({ speak, getSetting, setSetting, fetchFn, geo, openExternal }) {
    super();
    this.speak = speak;
    this.getSetting = getSetting;
    this.setSetting = setSetting || (() => {});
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
        { enableHighAccuracy: true, maximumAge: 0, timeout: 20000 },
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
    const now = p.timestamp || Date.now();
    const here = [c.latitude, c.longitude];
    const acc = Number.isFinite(c.accuracy) ? c.accuracy : 20;
    let gpsSpeed = c.speed != null && c.speed >= 0 ? c.speed * 3.6 : null;
    if (gpsSpeed == null && prev && now > prev.ts) {
      const dt = (now - prev.ts) / 1000;
      if (dt > 0 && dt < 10) gpsSpeed = (dist([prev.lat, prev.lon], here) / dt) * 3.6;
    }
    // Velocidade do OBD2 (mais confiável que a do GPS da central) quando houver.
    const obd = this.speedHint ? this.speedHint() : null;
    const speed = Number.isFinite(obd) ? obd : gpsSpeed;
    const stopped = speed != null && speed < 4;

    if (prev) {
      const moved = dist([prev.lat, prev.lon], here);
      // Parado: o GPS "pula" alguns metros para os lados. Segura o carro e a direção no lugar.
      if (stopped && moved < Math.max(30, acc * 1.5)) {
        this.pos = { ...prev, acc, speed: speed ?? 0, ts: now };
        this.emit('position', this.pos);
        if (this.route) this.#progress();
        return;
      }
      // Andando devagar ou sinal ruim: ignora pulinhos menores que a precisão do GPS.
      if (!stopped && moved < Math.min(12, Math.max(5, acc * 0.5)) && (speed ?? 0) < 15) {
        this.pos = { ...prev, acc, speed, ts: now };
        this.emit('position', this.pos);
        return;
      }
    }

    // Direção: pelo movimento real, só com o carro andando, e suavizada (sem o mapa "dançar").
    let heading = prev?.heading ?? null;
    if (prev && (speed ?? 0) >= 8) {
      const moved = dist([prev.lat, prev.lon], here);
      if (moved >= Math.max(6, acc * 0.4)) {
        const b = bearing([prev.lat, prev.lon], here);
        if (heading == null) heading = b;
        else {
          const d = ((b - heading + 540) % 360) - 180;
          heading = (heading + d * (Math.abs(d) > 60 ? 0.8 : 0.5) + 360) % 360;
        }
      }
    }
    if (heading == null && Number.isFinite(c.heading) && (speed ?? 0) > 10) heading = c.heading;
    this.pos = { lat: here[0], lon: here[1], acc, speed, heading, ts: now };
    this.emit('position', this.pos);
    if (this.route) this.#progress();
  }

  /* ---------- busca de endereço ---------- */
  /**
   * Busca em etapas, porque os mapas gratuitos (Photon/OpenStreetMap) costumam não achar nada quando o
   * endereço vem abreviado ("Av.") ou com um número de casa que não está cadastrado:
   *   1) como foi digitado/falado  2) abreviações por extenso  3) só a rua, sem o número.
   * Achando só a rua, o resultado diz que o número é aproximado.
   */
  async search(q, { limit = 6 } = {}) {
    q = String(q || '').trim();
    if (!q) return [];
    const tries = searchVariants(q);
    let lastErr = null;
    for (const t of tries) {
      try {
        const out = await this.#searchOnce(t.q, limit);
        if (out.length) {
          if (t.noNumber && t.number) return out.map((x) => ({ ...x, sub: [x.sub, `nº ${t.number} aproximado`].filter(Boolean).join(' · '), approx: true }));
          return out;
        }
      } catch (e) { lastErr = e; }
    }
    if (lastErr && !tries.length) throw lastErr;
    return [];
  }

  async #searchOnce(q, limit) {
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

  /* ---------- histórico e favoritos ---------- */
  static key(d) { return `${Number(d.lat).toFixed(5)},${Number(d.lon).toFixed(5)}`; }
  #clean(d) { return { title: String(d.title || '').slice(0, 80), sub: String(d.sub || '').slice(0, 120), lat: Number(d.lat), lon: Number(d.lon), name: d.name ? String(d.name).slice(0, 40) : '' }; }
  recents() { return (this.getSetting('nav.recents', []) || []).filter((x) => isFinite(x?.lat)); }
  favorites() { return (this.getSetting('nav.favorites', []) || []).filter((x) => isFinite(x?.lat)); }
  isFav(d) { const k = NavService.key(d); return this.favorites().some((x) => NavService.key(x) === k); }
  addRecent(d) {
    if (!d || !isFinite(d.lat)) return;
    const k = NavService.key(d);
    const list = [{ ...this.#clean(d), ts: Date.now() }, ...this.recents().filter((x) => NavService.key(x) !== k)].slice(0, 20);
    this.setSetting('nav.recents', list);
    this.emit('places');
  }
  removeRecent(d) {
    const k = NavService.key(d);
    this.setSetting('nav.recents', this.recents().filter((x) => NavService.key(x) !== k));
    this.emit('places');
  }
  clearRecents() { this.setSetting('nav.recents', []); this.emit('places'); }
  toggleFav(d) {
    const k = NavService.key(d);
    const favs = this.favorites();
    const on = !favs.some((x) => NavService.key(x) === k);
    this.setSetting('nav.favorites', on ? [...favs, this.#clean(d)].slice(0, 40) : favs.filter((x) => NavService.key(x) !== k));
    this.emit('places');
    return on;
  }
  renameFav(d, name) {
    const k = NavService.key(d);
    this.setSetting('nav.favorites', this.favorites().map((x) => (NavService.key(x) === k ? { ...x, name: String(name || '').trim().slice(0, 40) } : x)));
    this.emit('places');
  }
  /** Favorito (ou recente) cujo nome bate com o que foi falado: "casa", "trabalho", "padaria do zé". */
  findSaved(text) {
    const t = norm(text);
    if (!t) return null;
    const label = (x) => norm(x.name || x.title);
    const favs = this.favorites();
    return favs.find((x) => label(x) === t) || favs.find((x) => label(x).includes(t) || (t.length >= 4 && t.includes(label(x))))
      || this.recents().find((x) => norm(x.title) === t) || null;
  }

  /* ---------- rota ---------- */
  async routeTo(dest, { quiet = false } = {}) {
    const from = this.pos || (await this.waitFix());
    if (!from) throw new Error('Ainda não peguei o sinal do GPS. Espere uns segundos em céu aberto.');
    let lastErr = null;
    for (const base of ROUTERS) {
      try {
        const url = `${base}${from.lon.toFixed(6)},${from.lat.toFixed(6)};${dest.lon.toFixed(6)},${dest.lat.toFixed(6)}?overview=full&geometries=geojson&steps=true&alternatives=false`;
        // pede também o limite de velocidade de cada trecho; se o servidor não aceitar, vai sem
        let j;
        try { j = await this.#get(`${url}&annotations=maxspeed`, 15000); } catch { j = await this.#get(url, 15000); }
        const r = j.routes?.[0];
        if (!r) throw new Error('sem rota');
        const steps = (r.legs?.[0]?.steps || []).map((s) => ({ name: s.name || '', ref: s.ref || '', distance: s.distance, duration: s.duration, maneuver: s.maneuver, at: [s.maneuver.location[1], s.maneuver.location[0]] }));
        this.route = { coords: r.geometry.coordinates.map(([lo, la]) => [la, lo]), steps, distance: r.distance, duration: r.duration, dest, maxspeeds: r.legs?.[0]?.annotation?.maxspeed || null };
        this.routeIdx = 0;
        this.stepIdx = 0;
        this.said = {};
        this.offCount = 0;
        this.remaining = { distance: r.distance, duration: r.duration };
        if (!quiet) this.addRecent(dest);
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
    const saved = this.findSaved(text);
    if (saved) {
      const dest = { ...saved, title: saved.name || saved.title };
      await this.routeTo(dest);
      return dest;
    }
    // "Trabalho", "casa"… são lugares do motorista: sem favorito salvo, buscar a palavra no mapa
    // acha qualquer lugar com esse nome (foi uma rota de 471 km para "trabalho").
    if (PERSONAL_RE.test(String(text || '').trim())) {
      throw new Error(`Ainda não tenho "${String(text).trim()}" salvo. Abra o mapa, procure o endereço e toque na estrela para salvar com esse nome.`);
    }
    const list = await this.search(text);
    if (!list.length) throw new Error(`Não encontrei "${text}" no mapa.`);
    const dest = list[0];
    // O mais perto com esse nome está longe demais? Não sai traçando: pede para escolher no mapa.
    const here = this.pos;
    if (here && isFinite(dest.lat)) {
      const km = dist([here.lat, here.lon], [dest.lat, dest.lon]) / 1000;
      if (km > FAR_KM) throw new Error(`O lugar mais perto com o nome "${String(text).trim()}" que achei fica a ${Math.round(km)} quilômetros${dest.sub ? ', em ' + String(dest.sub).split(' · ').slice(-2).join(', ') : ''}. Se for isso mesmo, escolha no mapa.`);
    }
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
    this.routeIdx = bestI;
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
