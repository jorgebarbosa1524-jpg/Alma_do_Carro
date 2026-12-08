/**
 * Avisos da via, falados pelo Bolt:
 *  - Radares (OpenStreetMap / Overpass, grátis): "Radar de 60 em 400 metros".
 *  - Limite de velocidade da via (OpenStreetMap): aviso se passar do limite.
 *  - Trânsito lento, acidentes, carro quebrado, obras e via fechada (TomTom, com chave grátis opcional).
 * Polícia e alertas da comunidade do Waze não existem fora do Waze.
 */
import { Emitter } from './events.js';
import { dist, bearing } from './nav-service.js';

const OVERPASS = ['https://overpass-api.de/api/interpreter', 'https://overpass.kumi.systems/api/interpreter'];
const TOMTOM = 'https://api.tomtom.com/traffic/services/5/incidentDetails';

const INCIDENT = {
  1: ['Acidente', 'acidente'], 6: ['Trânsito lento', 'trânsito lento'], 7: ['Faixa interditada', 'faixa interditada'],
  8: ['Via fechada', 'via fechada'], 9: ['Obras', 'obras na pista'], 14: ['Carro quebrado', 'carro parado na pista'],
  3: ['Pista perigosa', 'trecho perigoso'], 5: ['Neblina', 'neblina'], 2: ['Neblina', 'neblina'], 4: ['Chuva', 'chuva forte'], 11: ['Alagamento', 'alagamento'],
};

/** O ponto p está à frente do carro (dentro de um cone de ±maxDeg)? */
function ahead(car, heading, p, maxDeg = 50) {
  if (!Number.isFinite(heading)) return true;
  const b = bearing([car.lat, car.lon], [p.lat, p.lon]);
  const d = Math.abs(((b - heading + 540) % 360) - 180);
  return d <= maxDeg;
}

/** "60", "60 mph" → número em km/h; "BR:urban" etc → null. */
export function parseMaxspeed(v) {
  const m = /^(\d{2,3})(\s*mph)?$/.exec(String(v || '').trim());
  if (!m) return null;
  const n = Number(m[1]);
  return m[2] ? Math.round(n * 1.609) : n;
}

export class RoadAlerts extends Emitter {
  constructor({ nav, speak, getSetting, fetchFn }) {
    super();
    this.nav = nav;
    this.speak = speak;
    this.getSetting = getSetting;
    this.fetch = fetchFn || ((...a) => fetch(...a));
    this.cameras = [];
    this.camCenter = null;
    this.camLoading = false;
    this.incidents = [];
    this.incCenter = null;
    this.incAt = 0;
    this.limit = null; // km/h da via atual
    this.limitAt = 0;
    this.limitPos = null;
    this.said = new Map(); // chave -> instante
    this.overSince = 0;
    nav.on('position', (p) => this.#onPos(p));
  }

  #onPos(p) {
    if (!this.getSetting('nav.alerts', true) || !p) return;
    const here = [p.lat, p.lon];
    // radares: baixa os da região (raio 10 km) e atualiza ao se afastar 5 km
    if (!this.camLoading && (!this.camCenter || dist(this.camCenter, here) > 5000)) this.#loadCameras(p);
    // trânsito (TomTom): a cada 2 min andando, região de ~12 km
    if (this.getSetting('nav.tomtomKey', '') && Date.now() - this.incAt > 120000 && (p.speed ?? 0) > 5) this.#loadIncidents(p);
    // limite da via: pela rota (se houver) ou consulta rápida a cada 300 m
    this.#updateLimit(p);
    this.#check(p);
  }

  /* ---------- radares ---------- */
  async #loadCameras(p) {
    this.camLoading = true;
    const q = `[out:json][timeout:20];(node["highway"="speed_camera"](around:10000,${p.lat},${p.lon});node["enforcement"="maxspeed"](around:10000,${p.lat},${p.lon}););out body;`;
    for (const url of OVERPASS) {
      try {
        const res = await this.#post(url, q, 25000);
        this.cameras = (res.elements || []).map((e) => ({ id: e.id, lat: e.lat, lon: e.lon, max: parseMaxspeed(e.tags?.maxspeed) })).filter((c) => Number.isFinite(c.lat));
        this.camCenter = [p.lat, p.lon];
        this.emit('cameras', this.cameras);
        break;
      } catch { /* tenta o próximo servidor */ }
    }
    this.camLoading = false;
  }

  async #post(url, q, ms) {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), ms);
    try {
      const res = await this.fetch(url, { method: 'POST', body: `data=${encodeURIComponent(q)}`, headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, signal: ctl.signal });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    } finally {
      clearTimeout(t);
    }
  }

  /* ---------- limite de velocidade ---------- */
  async #updateLimit(p) {
    // durante a rota, o limite vem junto com a rota (anotação do OSRM)
    const r = this.nav.route;
    if (r?.maxspeeds?.length && this.nav.routeIdx != null) {
      const v = r.maxspeeds[Math.min(this.nav.routeIdx, r.maxspeeds.length - 1)];
      this.#setLimit(v?.speed && (v.unit || 'km/h') === 'km/h' ? v.speed : null);
      return;
    }
    if ((p.speed ?? 0) < 10) return;
    if (this.limitPos && dist(this.limitPos, [p.lat, p.lon]) < 300 && Date.now() - this.limitAt < 60000) return;
    if (this._limBusy) return;
    this._limBusy = true;
    this.limitPos = [p.lat, p.lon];
    this.limitAt = Date.now();
    try {
      const q = `[out:json][timeout:10];way(around:25,${p.lat},${p.lon})["highway"]["maxspeed"];out tags 3;`;
      const res = await this.#post(OVERPASS[0], q, 12000);
      const vals = (res.elements || []).map((e) => parseMaxspeed(e.tags?.maxspeed)).filter(Boolean);
      this.#setLimit(vals.length ? vals[0] : null);
    } catch { /* sem limite agora */ }
    this._limBusy = false;
  }

  #setLimit(v) {
    if (v === this.limit) return;
    this.limit = v || null;
    this.emit('limit', this.limit);
  }

  /* ---------- trânsito (TomTom) ---------- */
  async #loadIncidents(p) {
    this.incAt = Date.now();
    const key = String(this.getSetting('nav.tomtomKey', '')).trim();
    if (!key) return;
    const d = 0.06; // ~6 km para cada lado
    const bbox = [p.lon - d, p.lat - d, p.lon + d, p.lat + d].map((x) => x.toFixed(5)).join(',');
    const fields = '{incidents{type,geometry{type,coordinates},properties{id,iconCategory,magnitudeOfDelay,delay,from,to,events{description}}}}';
    const url = `${TOMTOM}?key=${encodeURIComponent(key)}&bbox=${bbox}&fields=${encodeURIComponent(fields)}&language=pt-BR&timeValidityFilter=present`;
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), 15000);
    try {
      const res = await this.fetch(url, { signal: ctl.signal });
      if (res.status === 403 || res.status === 401) { this.emit('error', 'Chave do TomTom recusada.'); return; }
      if (!res.ok) return;
      const j = await res.json();
      this.incidents = (j.incidents || []).map((i) => {
        const g = i.geometry || {};
        const pts = g.type === 'Point' ? [g.coordinates] : g.coordinates || [];
        const cat = i.properties?.iconCategory;
        const [title, spoken] = INCIDENT[cat] || ['Ocorrência', 'ocorrência na pista'];
        return { id: i.properties?.id || JSON.stringify(pts[0]), cat, title, spoken, delay: i.properties?.delay || 0, points: pts.map(([lo, la]) => ({ lat: la, lon: lo })), desc: i.properties?.events?.[0]?.description || '' };
      }).filter((i) => i.points.length && (i.cat !== 6 || i.delay >= 60));
      this.incCenter = [p.lat, p.lon];
      this.emit('incidents', this.incidents);
    } catch { /* tenta de novo depois */ } finally {
      clearTimeout(t);
    }
  }

  /* ---------- avisos falados ---------- */
  #once(key, ms) {
    const t = this.said.get(key) || 0;
    if (Date.now() - t < ms) return false;
    this.said.set(key, Date.now());
    return true;
  }

  #check(p) {
    const car = { lat: p.lat, lon: p.lon };
    const speed = p.speed ?? 0;
    if (speed < 15) return;
    const range = speed > 80 ? 900 : 500;
    // radar mais próximo à frente
    let cam = null, cd = Infinity;
    for (const c of this.cameras) {
      const d = dist([car.lat, car.lon], [c.lat, c.lon]);
      if (d < cd && d < range && ahead(car, p.heading, c)) { cam = c; cd = d; }
    }
    if (cam) {
      const lim = cam.max || this.limit;
      if (this.#once(`cam:${cam.id}`, 5 * 60000)) this.say(`Radar${lim ? ` de ${lim}` : ''} em ${round(cd)} metros.`);
      else if (lim && speed > lim + 5 && cd < 200 && this.#once(`cam2:${cam.id}`, 5 * 60000)) this.say(`Reduza, radar de ${lim}.`);
    }
    // limite da via
    if (this.limit && speed > this.limit + 8) {
      if (!this.overSince) this.overSince = Date.now();
      if (Date.now() - this.overSince > 5000 && this.#once(`lim:${this.limit}`, 2 * 60000)) this.say(`Atenção, limite de ${this.limit} quilômetros por hora.`);
    } else {
      this.overSince = 0;
    }
    // ocorrências à frente (até 1,5 km)
    for (const inc of this.incidents) {
      let best = Infinity, bp = null;
      for (const q of inc.points) { const d = dist([car.lat, car.lon], [q.lat, q.lon]); if (d < best) { best = d; bp = q; } }
      if (best < 1500 && bp && ahead(car, p.heading, bp, 40) && this.#once(`inc:${inc.id}`, 10 * 60000)) {
        const extra = inc.cat === 6 && inc.delay >= 120 ? `, uns ${Math.round(inc.delay / 60)} minutos de atraso` : '';
        this.say(`${cap(inc.spoken)} à frente, em ${round(best)} metros${extra}.`);
      }
    }
  }

  say(t) {
    this.emit('say', t);
    if (this.getSetting('nav.alertsVoice', true)) this.speak(t);
  }
}

const round = (m) => (m >= 300 ? Math.round(m / 100) * 100 : Math.max(50, Math.round(m / 50) * 50));
const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);
