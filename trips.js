/**
 * Viagens: registro de distância, duração, velocidade média e consumo ESTIMADO, com percurso GPS
 * opcional (somente com permissão e somente em viagens reais). Histórico separado por veículo e
 * por origem (real x simulação).
 */
import { Emitter } from './events.js';
import { clamp, uid, haversineKm, fmtDate } from './utils.js';

const AUTOSAVE_MS = 15000;
const MAX_POINTS = 6000;

/** Dia (AAAA-MM-DD, horário local) de um instante. */
export function dayKey(ts) {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export function finalizeTrip(t) {
  const hours = t.movingSec / 3600;
  return {
    ...t,
    avgSpeedKmh: hours > 0 ? t.distanceKm / hours : 0,
    avgKmL: t.fuelL > 0.0005 && t.fuelDistanceKm > 0 ? t.fuelDistanceKm / t.fuelL : null,
  };
}

export class TripRecorder extends Emitter {
  /**
   * @param {{engine:any, db:any, getSetting:(p:string,d?:any)=>any, getVehicle:()=>any, geo?:any, now?:()=>number}} deps
   */
  constructor({ engine, db, getSetting, getVehicle, geo = null, now = () => Date.now() }) {
    super();
    this.engine = engine;
    this.db = db;
    this.getSetting = getSetting;
    this.getVehicle = getVehicle;
    this.geo = geo;
    this.now = now;
    this.cur = null;
    this.lastTick = null;
    this.lastSave = 0;
    this.stoppedSec = 0;
    this.engineOffSec = 0;
    this.gapSec = 0;
    this.offPoint = null;
    if (geo) geo.on('point', (p) => this.#onGeoPoint(p));
  }

  /** Recupera viagens interrompidas (aplicativo fechado durante a gravação). */
  async recover() {
    const rows = await this.db.where('trips', (t) => t.inProgress);
    for (const r of rows) {
      const done = finalizeTrip({ ...r, inProgress: false, stopReason: 'Interrompida (aplicativo encerrado)', endedAt: r.updatedAt || r.startedAt });
      await this.db.put('trips', done);
    }
    return rows.length;
  }

  get active() {
    return !!this.cur;
  }

  /** Resumo ao vivo (para o painel). */
  summary() {
    if (!this.cur) return { active: false };
    return { active: true, ...finalizeTrip(this.cur), points: undefined, manual: this.cur.manual };
  }

  start({ manual = false } = {}) {
    if (this.cur) return this.cur;
    let src = this.engine.source;
    if (src === 'none') {
      if (this.#gpsSpeed() == null) throw new Error('Sem fonte de dados: conecte o OBD2 ou ligue o GPS.');
      src = 'gps';
    }
    const t = this.now();
    const veh = this.getVehicle();
    this.cur = {
      id: uid('trip'),
      vehicleId: veh?.id ?? null,
      origin: src,
      manual,
      startedAt: t,
      endedAt: null,
      distanceKm: 0,
      totalSec: 0,
      movingSec: 0,
      maxSpeed: 0,
      fuelL: 0,
      fuelDistanceKm: 0,
      fuelMethod: null,
      // relatório diário
      idleSec: 0,
      idleFuelL: 0,
      maxCoolant: null,
      minVolt: null,
      maxVolt: null,
      maxRpm: 0,
      overRev: 0,
      hardAccel: 0,
      hardBrake: 0,
      alerts: 0,
      points: [],
      inProgress: true,
      stopReason: null,
      createdAt: t,
      updatedAt: t,
    };
    this.lastTick = t;
    this.lastSave = t;
    this.stoppedSec = 0;
    this.engineOffSec = 0;
    this.gapSec = 0;
    this.prevSpeed = null;
    this.overRevOn = false;
    if (src === 'obd' && this.getSetting('trips.gps', true) && this.geo && !this.getGps) this.geo.start();
    this.emit('started', this.cur);
    return this.cur;
  }

  async stop(reason = 'Encerrada pelo usuário') {
    const trip = this.cur;
    if (!trip) return null;
    this.cur = null;
    this.geo?.stop();
    const t = this.now();
    const done = finalizeTrip({ ...trip, endedAt: t, updatedAt: t, inProgress: false, stopReason: reason });
    const tooShort = !trip.manual && done.distanceKm < 0.05 && done.totalSec < 30;
    if (tooShort) {
      await this.db.delete('trips', done.id);
      this.emit('discarded', done);
      return null;
    }
    await this.db.put('trips', done);
    this.emit('stopped', done);
    return done;
  }

  /** Chamar ~1x/s. */
  async tick() {
    const t = this.now();
    const e = this.engine;
    // Sem OBD2: grava pelo GPS (distância, tempo e trajeto; sem consumo e sem dados do motor).
    // OBD2 caiu no meio de uma viagem do OBD2 = normalmente o carro foi desligado.
    if (this.cur && this.cur.origin === 'obd' && e.source === 'none') {
      await this.stop('Fonte de dados encerrada');
      this.lastTick = t;
      return;
    }
    const src = e.source !== 'none' ? e.source : this.#gpsSpeed() != null ? 'gps' : 'none';
    if (src === 'none') {
      if (this.cur && this.cur.origin !== 'gps') await this.stop('Fonte de dados encerrada');
      else if (this.cur) this.gapSec += clamp((t - this.lastTick) / 1000, 0, 5);
      if (this.cur && this.gapSec >= 180) await this.stop('Sem sinal de GPS');
      this.lastTick = t;
      return;
    }
    const speed = src === 'gps' ? this.#gpsSpeed() : e.value('speed');
    if (this.cur && this.cur.origin === 'gps' && src === 'obd') {
      // o OBD2 conectou no meio da viagem: segue a mesma viagem com os dados do motor
      this.cur.origin = 'obd';
    }
    if (!this.cur) {
      // pelo GPS só começa com o carro andando de verdade (o GPS parado "pula" alguns metros)
      const minStart = src === 'gps' ? 12 : this.getSetting('trips.minSpeedStart', 3);
      if (this.getSetting('trips.autoRecord', true) && speed != null && speed >= minStart) this.start({ manual: false });
      else {
        this.lastTick = t;
        return;
      }
    }
    if (this.cur.origin !== src && !(this.cur.origin === 'obd' && src === 'gps')) {
      await this.stop('Origem de dados alterada');
      return;
    }
    const dt = clamp((t - this.lastTick) / 1000, 0, 5);
    this.lastTick = t;
    const c = this.cur;
    c.totalSec += dt;
    if (speed != null) {
      this.gapSec = 0;
      c.distanceKm += (speed * dt) / 3600;
      if (speed >= 1) c.movingSec += dt;
      c.maxSpeed = Math.max(c.maxSpeed, speed);
      const f = src === 'gps' ? { flowLph: null } : e.fuel();
      if (f.flowLph != null) {
        c.fuelL += (f.flowLph * dt) / 3600;
        c.fuelDistanceKm += (speed * dt) / 3600;
        c.fuelMethod = f.method;
      }
      // acelerações e freadas bruscas (variação de velocidade por segundo)
      if (this.prevSpeed != null && dt > 0.3) {
        const acc = (speed - this.prevSpeed) / dt;
        if (acc >= 11) c.hardAccel = (c.hardAccel || 0) + 1;
        if (acc <= -13) c.hardBrake = (c.hardBrake || 0) + 1;
      }
      this.prevSpeed = speed;
      if (src !== 'gps') {
        const rpmNow = e.value('rpm');
        if (speed < 1 && rpmNow != null && rpmNow > 300) {
          c.idleSec = (c.idleSec || 0) + dt;
          if (f.flowLph != null) c.idleFuelL = (c.idleFuelL || 0) + (f.flowLph * dt) / 3600;
        }
        if (rpmNow != null) {
          c.maxRpm = Math.max(c.maxRpm || 0, rpmNow);
          const red = Number(this.getVehicle()?.tech?.redlineRpm) || 6000;
          if (rpmNow >= red * 0.92 && !this.overRevOn) { this.overRevOn = true; c.overRev = (c.overRev || 0) + 1; }
          if (rpmNow < red * 0.85) this.overRevOn = false;
        }
        const ct = e.value('coolantTemp');
        if (ct != null) c.maxCoolant = Math.max(c.maxCoolant ?? -99, ct);
        const v = e.value('batteryVoltage');
        if (v != null && v > 5) { c.minVolt = Math.min(c.minVolt ?? 99, v); c.maxVolt = Math.max(c.maxVolt ?? 0, v); }
      }
      // trajeto pelo GPS do mapa (sem ligar outro GPS)
      const g = this.getGps?.();
      if (g && Number.isFinite(g.lat) && (g.acc ?? 0) <= 60 && t - (g.ts || 0) < 5000) {
        const last = c.points[c.points.length - 1];
        if ((!last || haversineKm(last, g) >= 0.02) && c.points.length < MAX_POINTS) c.points.push({ t: g.ts, lat: g.lat, lon: g.lon });
      }
    } else {
      this.gapSec += dt;
    }
    // Regras de encerramento automático (viagens manuais só param por perda de dados)
    if (this.gapSec >= 60) {
      await this.stop('Dados de velocidade indisponíveis');
      return;
    }
    if (!c.manual) {
      this.stoppedSec = speed != null && speed < 1 ? this.stoppedSec + dt : 0;
      const rpm = src === 'gps' ? null : e.value('rpm');
      this.engineOffSec = rpm != null && rpm < 300 ? this.engineOffSec + dt : 0;
      if (this.engineOffSec >= 20) {
        await this.stop('Motor desligado');
        return;
      }
      if (this.stoppedSec >= this.getSetting('trips.stopAfterSeconds', 120)) {
        await this.stop('Veículo parado');
        return;
      }
    }
    if (t - this.lastSave >= AUTOSAVE_MS) {
      this.lastSave = t;
      c.updatedAt = t;
      await this.db.put('trips', { ...c });
    }
    this.emit('tick', this.summary());
  }

  /** Velocidade pelo GPS do mapa (km/h) se a posição for recente; senão null. */
  #gpsSpeed() {
    const g = this.getGps?.();
    if (!g || !Number.isFinite(g.speed) || this.now() - (g.ts || 0) > 6000) return null;
    return g.speed;
  }

  /** Um alerta apareceu durante a viagem (para o relatório). */
  noteAlert() {
    if (this.cur) this.cur.alerts = (this.cur.alerts || 0) + 1;
  }

  /** Apaga viagens antigas (mais de N dias), menos as dos dias guardados. */
  async cleanup(days = 90, keptDays = []) {
    const limit = this.now() - days * 86400000;
    const kept = new Set(keptDays);
    const rows = await this.db.where('trips', (t) => !t.inProgress && t.startedAt < limit && !kept.has(dayKey(t.startedAt)));
    for (const r of rows) await this.db.delete('trips', r.id);
    return rows.length;
  }

  #onGeoPoint(p) {
    const c = this.cur;
    if (!c || c.origin !== 'obd' || p.acc > 60) return;
    const last = c.points[c.points.length - 1];
    if (last && haversineKm(last, p) < 0.015) return;
    if (c.points.length >= MAX_POINTS) return;
    c.points.push({ t: p.t, lat: p.lat, lon: p.lon });
  }

  async list({ vehicleId, origin } = {}) {
    const rows = await this.db.where('trips', (t) => !t.inProgress && (vehicleId === undefined || t.vehicleId === vehicleId) && (!origin || t.origin === origin));
    return rows.sort((a, b) => b.startedAt - a.startedAt);
  }

  async remove(id) {
    await this.db.delete('trips', id);
    this.emit('removed', id);
  }
}

export function tripToGpx(trip) {
  const pts = (trip.points || [])
    .map((p) => `<trkpt lat="${p.lat.toFixed(6)}" lon="${p.lon.toFixed(6)}"><time>${new Date(p.t).toISOString()}</time></trkpt>`)
    .join('');
  return `<?xml version="1.0" encoding="UTF-8"?>\n<gpx version="1.1" creator="Alma do Carro" xmlns="http://www.topografix.com/GPX/1/1"><trk><name>Viagem ${fmtDate(trip.startedAt, true)}</name><trkseg>${pts}</trkseg></trk></gpx>\n`;
}

export function tripsToCsv(trips) {
  const head = 'inicio;fim;origem;distancia_km;duracao_s;em_movimento_s;vel_media_kmh;vel_max_kmh;combustivel_estimado_l;consumo_medio_estimado_kml';
  const rows = trips.map((t) =>
    [
      new Date(t.startedAt).toISOString(),
      t.endedAt ? new Date(t.endedAt).toISOString() : '',
      t.origin === 'simulation' ? 'simulacao' : 'real',
      t.distanceKm.toFixed(3),
      Math.round(t.totalSec),
      Math.round(t.movingSec),
      (t.avgSpeedKmh || 0).toFixed(1),
      Math.round(t.maxSpeed),
      t.fuelL ? t.fuelL.toFixed(3) : '',
      t.avgKmL ? t.avgKmL.toFixed(2) : '',
    ].join(';'),
  );
  return [head, ...rows].join('\n');
}
