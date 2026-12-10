/**
 * Testes simulados da jornada (sem carro): node tests-jornada.mjs
 * Relógios falsos: "parede" (Date) e monotônico andam juntos, menos no teste da hora alterada.
 */
import assert from 'node:assert/strict';
import { TripRecorder, JOURNEY_GAP_MS, JOURNEY_END_REASON } from './trips.js';
import { DataSourceController } from './data-source.js';
import { ObdManager } from './obd-manager.js';
import { Emitter } from './events.js';

const MIN = 60000;
let wall = 1_800_000_000_000;
let mono = 1000;
const realNow = Date.now;
Date.now = () => wall;

function fakeDb() {
  const rows = new Map();
  return {
    rows,
    async where(_s, fn) { return [...rows.values()].filter(fn).map((r) => ({ ...r })); },
    async put(_s, r) { rows.set(r.id, JSON.parse(JSON.stringify(r))); },
    async delete(_s, id) { rows.delete(id); },
  };
}

function rig({ db = fakeDb() } = {}) {
  const vals = { speed: 0, rpm: 800 };
  const engine = { source: 'obd', value: (k) => vals[k] ?? null, fuel: () => ({ flowLph: null }) };
  const trips = new TripRecorder({ engine, db, getSetting: (_p, d) => d, getVehicle: () => ({ id: 'v1' }), now: () => wall, mono: () => mono });
  const link = { lastData: null };
  trips.obdLastData = () => link.lastData;
  return { trips, engine, vals, link, db };
}

/** Avança `ms` em passos de 1 s, com o carro respondendo (ou não). */
async function run(r, ms, { talking, speed = 0 }) {
  for (let t = 0; t < ms; t += 1000) {
    wall += 1000; mono += 1000;
    r.vals.speed = speed;
    if (talking) r.link.lastData = wall;
    await r.trips.tick();
  }
}

const results = [];
async function test(name, fn) {
  try { await fn(); results.push(['ok', name]); } catch (e) { results.push(['FALHOU', name, e.message]); }
}

await test('parada de 5 min mantém a mesma jornada', async () => {
  const r = rig();
  await run(r, 10 * MIN, { talking: true, speed: 40 });
  const id = r.trips.cur.id;
  await run(r, 5 * MIN, { talking: false });
  await run(r, 2 * MIN, { talking: true, speed: 30 });
  assert.equal(r.trips.cur?.id, id);
  assert.ok(Math.abs(r.trips.cur.totalSec - 17 * 60) <= 3, `total ${r.trips.cur.totalSec}`);
  assert.ok(Math.abs(r.trips.cur.movingSec - 12 * 60) <= 3);
});

await test('parada de 10 min (motor desligado) mantém a jornada', async () => {
  const r = rig();
  await run(r, 3 * MIN, { talking: true, speed: 50 });
  const id = r.trips.cur.id;
  r.vals.rpm = 0;
  await run(r, 10 * MIN, { talking: true, speed: 0 }); // ignição ligada, motor parado: ainda é jornada
  await run(r, 10 * MIN, { talking: false });
  await run(r, 1 * MIN, { talking: true, speed: 20 });
  assert.equal(r.trips.cur?.id, id);
});

await test('dia de entregas com várias paradas = uma jornada só', async () => {
  const r = rig();
  const plan = [[35, 5], [30, 8], [42, 11], [60, 6], [30, 0]];
  await run(r, 1000, { talking: true, speed: 30 });
  const id = r.trips.cur.id;
  for (const [drive, stop] of plan) {
    await run(r, drive * MIN, { talking: true, speed: 35 });
    if (stop) await run(r, stop * MIN, { talking: false });
  }
  assert.equal(r.trips.cur?.id, id);
  const saved = [...r.db.rows.values()];
  assert.equal(saved.length, 1, 'só um registro no histórico');
});

await test('12 min sem comunicação encerra, salva e termina na última comunicação', async () => {
  const r = rig();
  let ended = null;
  r.trips.on('journeyEnded', (t) => { ended = t; });
  await run(r, 20 * MIN, { talking: true, speed: 36 });
  const lastValid = wall;
  await run(r, 11 * MIN + 59000, { talking: false });
  assert.ok(r.trips.cur, 'ainda aberta em 11:59');
  await run(r, 2000, { talking: false });
  assert.equal(r.trips.cur, null);
  assert.ok(ended, 'evento journeyEnded');
  assert.equal(ended.stopReason, JOURNEY_END_REASON);
  assert.equal(ended.endedAt, lastValid);
  assert.ok(Math.abs(ended.totalSec - 20 * 60) <= 6, `tempo total sem a espera final: ${ended.totalSec}`);
  assert.ok(Math.abs(ended.distanceKm - 12) < 0.05, `distância ${ended.distanceKm}`);
  const row = r.db.rows.get(ended.id);
  assert.equal(row.inProgress, false);
});

await test('comunicação válida zera o contador (11 min + volta + 11 min)', async () => {
  const r = rig();
  await run(r, 2 * MIN, { talking: true, speed: 30 });
  await run(r, 11 * MIN, { talking: false });
  await run(r, 3000, { talking: true, speed: 0 });
  await run(r, 11 * MIN, { talking: false });
  assert.ok(r.trips.cur, 'contador foi zerado');
});

await test('Bluetooth conectado sem respostas não segura a jornada', async () => {
  const r = rig();
  await run(r, 2 * MIN, { talking: true, speed: 30 });
  r.link.lastData = wall - 60000; // "conectado", mas última resposta antiga
  r.trips.obdLastData = () => wall - 60000;
  await run(r, 12 * MIN + 2000, { talking: false });
  assert.equal(r.trips.cur, null);
});

await test('mudar a hora do celular não encerra a jornada', async () => {
  const r = rig();
  await run(r, 5 * MIN, { talking: true, speed: 30 });
  wall += 3 * 3600 * 1000; // hora adiantada 3 h; relógio monotônico não muda
  await run(r, 2 * MIN, { talking: false });
  assert.ok(r.trips.cur, 'segue aberta');
});

await test('Android encerrou o app: jornada recuperada sem duplicar (antes de 12 min)', async () => {
  const db = fakeDb();
  const a = rig({ db });
  await run(a, 10 * MIN, { talking: true, speed: 40 });
  const id = a.trips.cur.id;
  await run(a, 20000, { talking: false }); // gravação automática a cada 15 s
  // processo morre aqui; 4 min depois o app volta
  wall += 4 * MIN; mono = 50; // monotônico do novo processo começa do zero
  const b = rig({ db });
  b.trips.nativeSinceValid = () => 4 * MIN + 20000;
  await b.trips.recover();
  assert.equal(b.trips.cur?.id, id, 'mesma jornada');
  await run(b, 1 * MIN, { talking: true, speed: 30 });
  assert.equal(db.rows.size, 1);
  assert.equal(b.trips.cur.id, id);
});

await test('recuperação depois de 12 min finaliza uma vez só', async () => {
  const db = fakeDb();
  const a = rig({ db });
  await run(a, 10 * MIN, { talking: true, speed: 40 });
  await run(a, 20000, { talking: false });
  wall += 30 * MIN; mono = 50;
  const b = rig({ db });
  b.trips.nativeSinceValid = () => 30 * MIN;
  await b.trips.recover();
  assert.equal(b.trips.cur, null);
  const rows = [...db.rows.values()];
  assert.equal(rows.length, 1);
  assert.equal(rows[0].inProgress, false);
  assert.equal(rows[0].stopReason, JOURNEY_END_REASON);
  const c = rig({ db });
  await c.trips.recover();
  assert.equal(db.rows.size, 1, 'abrir de novo não duplica');
});

await test('hodômetro coerente vira a distância oficial; incoerente é ignorado', async () => {
  const r = rig();
  let odo = 52340.0;
  r.trips.readOdometer = async () => odo;
  await run(r, 30 * MIN, { talking: true, speed: 40 }); // ~20 km pela velocidade
  odo = 52360.1;
  await run(r, 70000, { talking: true, speed: 0 });
  const t = await r.trips.stop();
  assert.equal(t.distanceSource, 'odometer');
  assert.equal(t.odometerDistanceKm, 20.1);
  assert.ok(Math.abs(t.speedDistanceKm - 20) < 0.1);

  const r2 = rig();
  let bad = 1000;
  r2.trips.readOdometer = async () => bad;
  await run(r2, 30 * MIN, { talking: true, speed: 40 });
  bad = 1900;
  await run(r2, 70000, { talking: true, speed: 0 });
  const t2 = await r2.trips.stop();
  assert.equal(t2.distanceSource, 'speed');
});

await test('conexão automática passa a origem para OBD2 (sem conexão fantasma)', async () => {
  const engine = new (class extends Emitter { constructor() { super(); this.source = 'none'; } setSource(s) { this.source = s; } ingest(src) { return src === this.source; } markUnsupported() {} markSupported() {} })();
  const sim = new (class extends Emitter { running = false; })();
  const obd = new ObdManager({ factories: { fake: () => ({ async open() {}, async write() {}, async close() {}, onData() {}, onClose() {} }) } });
  const ds = new DataSourceController({ engine, obd, sim });
  obd.emit('state', { state: 'connecting' });
  assert.equal(engine.source, 'obd');
  clearInterval(ds._liveTimer);
});

await test('"Conectado" só com resposta recente', async () => {
  const engine = new (class extends Emitter { source = 'obd'; setSource(s) { this.source = s; } })();
  const sim = new (class extends Emitter { running = false; })();
  const obd = new ObdManager({});
  const ds = new DataSourceController({ engine, obd, sim });
  obd.state = 'ready';
  obd.info.lastDataTs = null;
  assert.notEqual(ds.linkStatus().label, 'Conectado');
  obd.info.lastDataTs = Date.now();
  assert.equal(ds.linkStatus().label, 'Conectado');
  obd.info.lastDataTs = Date.now() - 20000;
  assert.notEqual(ds.linkStatus().label, 'Conectado');
  clearInterval(ds._liveTimer);
});

Date.now = realNow;
for (const r of results) console.log(r.join(' — '));
const bad = results.filter((r) => r[0] !== 'ok').length;
console.log(`\n${results.length - bad}/${results.length} testes passaram`);
process.exit(bad ? 1 : 0);
