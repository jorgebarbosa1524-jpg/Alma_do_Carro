/**
 * Viagens: registro de distância, duração, velocidade média e consumo ESTIMADO, com percurso GPS
 * opcional (somente com permissão e somente em viagens reais). Histórico separado por veículo e
 * por origem (real x simulação).
 */
import { Emitter } from './events.js';
import { clamp, uid, haversineKm, fmtDate } from './utils.js';

const AUTOSAVE_MS = 15000;
const MAX_POINTS = 6000;
/** Uma jornada só termina depois de 12 minutos completos sem comunicação válida com o carro. */
export const JOURNEY_GAP_MS = 12 * 60 * 1000;
/** Leitura do OBD2 com até 5 s de idade ainda conta como comunicação válida. */
const OBD_FRESH_MS = 5000;
const ODO_EVERY_MS = 60000;
export const JOURNEY_END_REASON = 'Fim da jornada (12 min sem comunicação com o carro)';
const monoNow = () => (typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now());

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
  constructor({ engine, db, getSetting, getVehicle, geo = null, now = () => Date.now(), mono = monoNow }) {
    super();
    this.engine = engine;
    this.db = db;
    this.getSetting = getSetting;
    this.getVehicle = getVehicle;
    this.geo = geo;
    this.now = now;
    this.mono = mono;
    /** Instante (Date.now) da última resposta real do OBD2, ou null. Ligado em app.js. */
    this.obdLastData = null;
    /** Hodômetro real (km) quando o carro declara o PID A6; senão null. Ligado em app.js. */
    this.readOdometer = null;
    /** ms desde a última comunicação válida medidos pelo relógio monotônico do Android (ou null). */
    this.nativeSinceValid = null;
    this.lastValidMono = null;
    this.lastMono = null;
    this.cur = null;
    this.lastTick = null;
    this.lastSave = 0;
    this.stoppedSec = 0;
    this.engineOffSec = 0;
    this.gapSec = 0;
    this.offPoint = null;
    if (geo) geo.on('point', (p) => this.#onGeoPoint(p));
  }

  /**
   * Recupera jornadas interrompidas (Android encerrou o processo, app fechado no meio).
   * A jornada mais recente continua aberta se ainda não passou o prazo de 12 minutos sem
   * comunicação; as outras (e a que já passou do prazo) são finalizadas uma única vez, com o
   * mesmo id: nada é duplicado.
   */
  async recover() {
    const rows = (await this.db.where('trips', (t) => t.inProgress)).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    let resumed = false;
    for (const r of rows) {
      const lastValid = r.lastValidAt || r.updatedAt || r.startedAt;
      let since = null;
      try { since = this.nativeSinceValid ? this.nativeSinceValid() : null; } catch { since = null; }
      if (since == null || since < 0) since = this.now() - lastValid;
      // relógio do celular voltou para trás: não dá para medir; mantém a jornada (não perde dados)
      if (since < 0) since = 0;
      if (!resumed && !this.cur && r.origin !== 'simulation' && since < JOURNEY_GAP_MS) {
        resumed = true;
        this.cur = { ...r, pendingGapSec: r.pendingGapSec || 0, lastValidAt: lastValid };
        this.lastValidMono = this.mono() - since;
        this.lastMono = null;
        this.lastTick = this.now();
        this.lastSave = this.lastTick;
        this.prevSpeed = null;
        this.overRevOn = false;
        this.emit('resumed', this.cur);
        continue;
      }
      const ended = r.lastValidAt || r.updatedAt || r.startedAt;
      const reason = r.origin === 'simulation' ? 'Interrompida (aplicativo encerrado)' : JOURNEY_END_REASON;
      const done = finalizeTrip(this.#closeFields({ ...r }, ended, reason));
      await this.db.put('trips', done);
    }
    return rows.length;
  }

  /** Campos finais: a espera final (sem comunicação) não entra no tempo total. */
  #closeFields(trip, endedAt, reason) {
    trip.pendingGapSec = 0;
    trip.endedAt = endedAt;
    trip.updatedAt = endedAt;
    trip.inProgress = false;
    trip.stopReason = reason;
    if (trip.odometerStartKm != null && trip.odometerEndKm != null) {
      const d = trip.odometerEndKm - trip.odometerStartKm;
      // só usa o hodômetro se for coerente com a estimativa (evita leitura errada da ECU)
      const est = trip.speedDistanceKm ?? trip.distanceKm;
      if (d >= 0 && (est < 0.5 ? d < 2 : Math.abs(d - est) <= Math.max(1, est * 0.25))) {
        trip.odometerDistanceKm = Math.round(d * 10) / 10;
        trip.speedDistanceKm = est;
        trip.distanceKm = trip.odometerDistanceKm;
        trip.distanceSource = 'odometer';
      }
    }
    return trip;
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
      // jornada: última comunicação válida e espera em andamento
      lastValidAt: t,
      pendingGapSec: 0,
      // de onde vem a distância: 'speed' (velocidade do OBD2), 'gps' ou 'odometer' (hodômetro real)
      distanceSource: src === 'gps' ? 'gps' : 'speed',
      odometerStartKm: null,
      odometerEndKm: null,
    };
    this.lastTick = t;
    this.lastValidMono = this.mono();
    this.lastOdoTry = 0;
    this.lastSave = t;
    this.stoppedSec = 0;
    this.engineOffSec = 0;
    this.gapSec = 0;
    this.prevSpeed = null;
    this.overRevOn = false;
    if (src === 'obd' && this.getSetting('trips.gps', true) && this.geo && !this.getGps) this.geo.start();
    this.db.put('trips', { ...this.cur }).catch(() => {});
    this.emit('started', this.cur);
    return this.cur;
  }

  async stop(reason = 'Encerrada pelo usuário', { endedAt = null } = {}) {
    const trip = this.cur;
    if (!trip) return null;
    this.cur = null;
    this.geo?.stop();
    const t = this.now();
    const done = finalizeTrip(this.#closeFields({ ...trip }, endedAt ?? t, reason));
    const tooShort = !trip.manual && done.distanceKm < 0.05 && done.totalSec < 30;
    if (tooShort) {
      await this.db.delete('trips', done.id);
      this.emit('discarded', done);
      return null;
    }
    await this.db.put('trips', done);
    this.emit('stopped', done);
    if (reason === JOURNEY_END_REASON) this.emit('journeyEnded', done);
    return done;
  }

  /** ms desde a última comunicação válida (relógio monotônico: mudar a hora do celular não afeta). */
  msSinceValid(m = this.mono()) {
    if (!this.cur) return null;
    if (this.lastValidMono != null) return m - this.lastValidMono;
    return Math.max(0, this.now() - (this.cur.lastValidAt || this.cur.startedAt));
  }

  #obdFresh() {
    const ts = typeof this.obdLastData === 'function' ? this.obdLastData() : null;
    return ts != null && Date.now() - ts < OBD_FRESH_MS;
  }

  /** Hodômetro: primeira leitura no início da jornada e depois a cada minuto (nunca trava o tick). */
  #odometer(c, t) {
    if (typeof this.readOdometer !== 'function' || c.origin !== 'obd' || this.odoBusy) return;
    if (t - (this.lastOdoTry || 0) < (c.odometerStartKm == null ? 15000 : ODO_EVERY_MS)) return;
    this.lastOdoTry = t;
    this.odoBusy = true;
    Promise.resolve()
      .then(() => this.readOdometer())
      .then((km) => {
        if (km == null || this.cur !== c) return;
        if (c.odometerStartKm == null) c.odometerStartKm = km;
        c.odometerEndKm = km;
      })
      .catch(() => {})
      .finally(() => { this.odoBusy = false; });
  }

  async #autosave(c, t) {
    if (t - this.lastSave < AUTOSAVE_MS) return;
    this.lastSave = t;
    c.updatedAt = t;
    await this.db.put('trips', { ...c });
  }

  /**
   * Chamar ~1x/s.
   * Regra da jornada: parar, desligar o motor ou perder o OBD2 por alguns minutos NÃO encerra.
   * A jornada só termina depois de 12 minutos completos sem comunicação válida (respostas reais do
   * carro). Cada resposta válida zera o contador. Ao encerrar, a viagem termina no instante da
   * última comunicação válida (a espera final não conta como tempo de jornada).
   */
  async tick() {
    const t = this.now();
    const m = this.mono();
    const dt = this.lastMono == null ? clamp((t - (this.lastTick ?? t)) / 1000, 0, 5) : clamp((m - this.lastMono) / 1000, 0, 5);
    this.lastMono = m;
    this.lastTick = t;
    const e = this.engine;
    const obdOk = e.source === 'obd' && this.#obdFresh();
    const simOk = e.source === 'simulation';
    const gps = this.#gpsSpeed();
    const src = obdOk ? 'obd' : simOk ? 'simulation' : gps != null ? 'gps' : 'none';

    if (!this.cur) {
      if (src === 'none' || !this.getSetting('trips.autoRecord', true)) return;
      // pelo GPS só começa com o carro andando de verdade (o GPS parado "pula" alguns metros)
      const sp = src === 'gps' ? gps : e.value('speed');
      const minStart = src === 'gps' ? 12 : this.getSetting('trips.minSpeedStart', 3);
      if (sp == null || sp < minStart) return;
      this.start({ manual: false });
    }
    const c = this.cur;
    if (c.origin === 'simulation' && src !== 'simulation') {
      await this.stop('Simulação encerrada');
      return;
    }
    if (c.origin === 'gps' && src === 'obd') {
      // o OBD2 conectou no meio da viagem: segue a mesma jornada com os dados do motor
      c.origin = 'obd';
      c.distanceSource = 'speed';
    }

    // Comunicação válida para esta jornada?
    let valid = false;
    let speed = null;
    if (c.origin === 'obd' || c.origin === 'simulation') {
      valid = src === c.origin;
      if (valid) speed = e.value('speed');
    } else if (gps != null) {
      // jornada só pelo GPS: "comunicação válida" = carro andando (GPS parado não segura a jornada)
      speed = gps;
      valid = gps >= 3;
    }

    if (!valid) {
      c.pendingGapSec = (c.pendingGapSec || 0) + dt;
      if (this.msSinceValid(m) >= JOURNEY_GAP_MS) {
        await this.stop(JOURNEY_END_REASON, { endedAt: c.lastValidAt || t });
        return;
      }
      // GPS parado durante jornada de GPS: conta como parada (velocidade 0)
      if (c.origin === 'gps' && speed != null) this.prevSpeed = speed;
      await this.#autosave(c, t);
      this.emit('tick', this.summary());
      return;
    }

    // Voltou a comunicação: a parada faz parte da jornada.
    if (c.pendingGapSec) {
      c.totalSec += c.pendingGapSec;
      c.pendingGapSec = 0;
      this.prevSpeed = null;
    }
    // o prazo conta a partir da última RESPOSTA do carro (não do último tick do painel)
    let age = 0;
    if (c.origin === 'obd') {
      const ts = typeof this.obdLastData === 'function' ? this.obdLastData() : null;
      if (ts != null) age = clamp(Date.now() - ts, 0, OBD_FRESH_MS);
    }
    this.lastValidMono = m - age;
    c.lastValidAt = t - age;
    c.totalSec += dt;
    this.#odometer(c, t);

    if (speed != null) {
      c.distanceKm += (speed * dt) / 3600;
      if (speed >= 1) c.movingSec += dt;
      c.maxSpeed = Math.max(c.maxSpeed, speed);
      const f = c.origin === 'gps' ? { flowLph: null } : e.fuel();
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
      if (c.origin !== 'gps') {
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
    }
    await this.#autosave(c, t);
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
