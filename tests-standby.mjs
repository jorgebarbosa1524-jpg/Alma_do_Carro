/* Testes da escuta por nome (resposta imediata) e dos comandos de voz do modo espera. Rodar: node tests-standby.mjs */
import assert from 'node:assert/strict';
import { VoiceService, extractAfterWake, isBareWake } from './voice.js';
import { matchCommand } from './assistant.js';
import { matchNav, NavService } from './nav-service.js';
import { summarize, matchReport, ecoScore } from './report.js';

const tests = [];
const test = (n, f) => tests.push({ n, f });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Reconhecimento de voz falso: o teste empurra resultados parciais e finais. */
function makeEnv() {
  const env = { instances: [] };
  env.SpeechRecognition = class {
    constructor() { env.instances.push(this); }
    start() { setTimeout(() => this.onstart?.(), 0); }
    stop() { setTimeout(() => this.onend?.(), 0); }
    abort() { this.stop(); }
  };
  env.push = (text, isFinal) => {
    const rec = env.instances.at(-1);
    const res = [{ transcript: text }];
    res.isFinal = isFinal;
    rec.onresult({ resultIndex: 0, results: [res] });
  };
  return env;
}
const mk = (settings = {}) => {
  const env = makeEnv();
  const v = new VoiceService({ getSetting: (p, d) => (p in settings ? settings[p] : d), env });
  const log = [];
  v.on('wake', (e) => log.push(['wake', e.command]));
  v.on('result', (e) => log.push(['result', e.text]));
  v.startListening({ mode: 'continuous' });
  return { env, v, log };
};

test('isBareWake: só o nome ou checagem de presença; comandos de verdade não', () => {
  for (const c of ['', 'ta na escuta', 'tá na escuta', 'esta ouvindo', 'ta ai', 'voce esta me ouvindo', 'oi', 'ei ta ai', 'esta na escuta ai']) assert.ok(isBareWake(c), c);
  for (const c of ['qual a temperatura', 'ta quente o motor', 'como esta a bateria', 'quanto de combustivel', 'modo espera']) assert.ok(!isBareWake(c), c);
});

test('extractAfterWake continua reconhecendo variações do nome', () => {
  assert.equal(extractAfterWake('Bolt, qual a temperatura', 'Bolt'), 'qual a temperatura');
  assert.equal(extractAfterWake('ei volt tá na escuta', 'Bolt'), 'ta na escuta');
  assert.equal(extractAfterWake('qual a temperatura', 'Bolt'), null);
});

test('responde ANTES do fim da frase quando só se ouviu o nome (parcial "Bolt")', async () => {
  const { env, log, v } = mk();
  await sleep(10);
  env.push('Bolt', false);
  await sleep(150);
  assert.equal(log.length, 0, 'ainda não passou o tempo de confirmação');
  await sleep(350);
  assert.deepEqual(log, [['wake', '']]);
  env.push('Bolt', true); // resultado final chega depois: não pode responder de novo
  await sleep(30);
  assert.deepEqual(log, [['wake', '']]);
  v.stopListening();
});

test('"Bolt, tá na escuta?" responde "oi, pode falar" (wake vazio) e não vira pergunta', async () => {
  const { env, log, v } = mk();
  await sleep(10);
  env.push('Bolt tá na escuta', true);
  await sleep(30);
  assert.deepEqual(log, [['wake', '']]);
  v.stopListening();
});

test('"Bolt, qual a temperatura" NÃO dispara resposta antecipada e vira comando', async () => {
  const { env, log, v } = mk();
  await sleep(10);
  env.push('Bolt', false);
  env.push('Bolt qual', false);
  env.push('Bolt qual a temperatura', false);
  await sleep(500);
  assert.equal(log.length, 0);
  env.push('Bolt qual a temperatura', true);
  await sleep(30);
  assert.deepEqual(log, [['wake', 'qual a temperatura'], ['result', 'qual a temperatura']]);
  v.stopListening();
});

test('ignora conversa sem o nome do assistente', async () => {
  const { env, log, v } = mk();
  await sleep(10);
  env.push('vamos parar no posto', false);
  env.push('vamos parar no posto', true);
  await sleep(500);
  assert.equal(log.length, 0);
  v.stopListening();
});

test('depois do "pode falar" (armado) a frase seguinte vale sem repetir o nome', async () => {
  const { env, log, v } = mk();
  await sleep(10);
  v.arm(5000);
  env.push('qual a bateria', true);
  await sleep(30);
  assert.deepEqual(log, [['result', 'qual a bateria']]);
  v.stopListening();
});

test('dois chamados seguidos em menos de 1,5 s respondem uma vez só', async () => {
  const { env, log, v } = mk();
  await sleep(10);
  env.push('Bolt', true);
  env.push('Bolt', true);
  await sleep(30);
  assert.equal(log.filter((l) => l[0] === 'wake').length, 1);
  v.stopListening();
});

test('botão do microfone (conversa): liga, ouve sem o nome e desliga', async () => {
  const env = makeEnv();
  const v = new VoiceService({ getSetting: (p, d) => d, env });
  const log = [];
  v.on('wake', (e) => log.push(['wake', e.command]));
  v.on('result', (e) => log.push(['result', e.text]));
  v.setConvo(true);
  await sleep(250);
  assert.ok(v.listening, 'deveria estar ouvindo depois de ligar o botão');
  env.push('qual a temperatura do motor', true);
  await sleep(30);
  assert.deepEqual(log, [['result', 'qual a temperatura do motor']]);
  env.push('Bolt como está a bateria', true);
  await sleep(30);
  assert.deepEqual(log.at(-1), ['result', 'como esta a bateria']);
  v.setConvo(false);
  await sleep(50);
  assert.ok(!v.listening && !v.wantListening, 'desligou o microfone');
});

test('toque no rosto (uma pergunta) ouve uma frase sem o nome', async () => {
  const env = makeEnv();
  const v = new VoiceService({ getSetting: (p, d) => d, env });
  const log = [];
  v.on('result', (e) => log.push(e.text));
  v.startListening({ mode: 'tap' });
  await sleep(20);
  env.push('como está o motor', true);
  await sleep(30);
  assert.deepEqual(log, ['como está o motor']);
});

test('pedidos de navegação por voz', () => {
  assert.deepEqual(matchNav('me leva para a rodoviária'), { kind: 'go', dest: 'rodoviaria', app: 'bolt' });
  assert.deepEqual(matchNav('abre o Waze para o shopping Iguatemi'), { kind: 'go', dest: 'shopping iguatemi', app: 'waze' });
  assert.equal(matchNav('cancela a rota').kind, 'cancel');
  assert.equal(matchNav('quanto falta').kind, 'status');
  assert.equal(matchNav('abre o mapa').kind, 'map');
  for (const q of ['como está o motor', 'qual a temperatura', 'modo espera', 'faz uma checagem']) assert.equal(matchNav(q), null, q);
});

test('voz do Gemini: fala, avisa quando termina e cai para a voz do aparelho se falhar', async () => {
  const env = makeEnv();
  const spoken = [];
  env.SpeechSynthesisUtterance = class { constructor(t) { this.text = t; } };
  env.speechSynthesis = { speaking: false, pending: false, cancel() {}, getVoices: () => [], speak(u) { spoken.push(u.text); setTimeout(() => { u.onstart?.(); u.onend?.(); }, 5); } };
  const v = new VoiceService({ getSetting: (p, d) => d, env });
  const states = [];
  v.on('speaking', (on) => states.push(on));
  let fail = false;
  v.extSpeaker = { enabled: () => true, say: async () => { await sleep(10); if (fail) throw new Error('sem internet'); }, stop() {} };
  v.speak('oi');
  await sleep(40);
  assert.deepEqual(states.slice(0, 2), [true, false]);
  assert.equal(spoken.length, 0, 'falou pela voz do Gemini');
  fail = true;
  v.speak('rota recalculada');
  await sleep(60);
  assert.deepEqual(spoken, ['rota recalculada'], 'caiu para a voz do aparelho');
});

test('mapa: favoritos, histórico e GPS parado não gira', () => {
  const st = {};
  let cb;
  const nav = new NavService({ speak() {}, getSetting: (p, d) => st[p] ?? d, setSetting: (p, v) => { st[p] = v; }, geo: { watchPosition: (f) => { cb = f; return 1; }, clearWatch() {} } });
  const casa = { title: 'Rua Biguá, 100', sub: 'Curitiba', lat: -25.4, lon: -49.2 };
  nav.addRecent(casa);
  nav.addRecent({ title: 'Padaria', lat: -25.41, lon: -49.21 });
  assert.equal(nav.recents().length, 2);
  nav.toggleFav(casa);
  nav.renameFav(casa, 'Casa');
  assert.equal(nav.findSaved('casa').title, 'Rua Biguá, 100');
  nav.removeRecent({ lat: -25.41, lon: -49.21 });
  assert.equal(nav.recents().length, 1);
  // parado: GPS pulando 10-20 m para os lados não muda posição nem direção
  nav.speedHint = () => 0;
  nav.startGps();
  cb({ coords: { latitude: -25.4, longitude: -49.2, accuracy: 15, speed: 0 }, timestamp: 1000 });
  const p0 = { ...nav.pos };
  for (let i = 0; i < 8; i++) cb({ coords: { latitude: -25.4 + (i % 2 ? 1 : -1) * 0.00012, longitude: -49.2 + (i % 3 ? 0.0001 : -0.0001), accuracy: 15, speed: 0 }, timestamp: 2000 + i * 1000 });
  assert.equal(nav.pos.lat, p0.lat);
  assert.equal(nav.pos.heading, p0.heading);
});

test('relatório: soma do dia, custo, nota e pedidos por voz', () => {
  const t = (km, min, fuel, extra = {}) => ({ startedAt: Date.now(), endedAt: Date.now() + min * 60000, distanceKm: km, totalSec: min * 60, movingSec: min * 60, fuelL: fuel, fuelDistanceKm: km, origin: 'obd', ...extra });
  const s = summarize([t(20, 30, 2, { idleSec: 300, maxCoolant: 96 }), t(10, 15, 1, { hardBrake: 2 })], { fuelPrice: 6 });
  assert.equal(s.trips, 2);
  assert.equal(Math.round(s.km), 30);
  assert.equal(s.kmL, 10);
  assert.equal(s.cost, 18);
  assert.ok(s.score > 8 && s.score <= 10);
  assert.equal(ecoScore({ trips: 0, km: 0 }), null);
  assert.deepEqual(matchReport('Bolt, como foi o dia?'), { kind: 'day', when: 'today' });
  assert.deepEqual(matchReport('compara com ontem'), { kind: 'compare' });
  assert.equal(matchReport('qual a temperatura do motor'), null);
});

test('comandos de voz do modo espera', () => {
  for (const t of ['Bolt modo espera', 'entra em modo de espera', 'protetor de tela', 'só a cara']) assert.equal(matchCommand(t), 'standby', t);
  for (const t of ['sair do modo espera', 'volta pro painel', 'mostrar painel', 'desliga o modo espera', 'tela normal']) assert.equal(matchCommand(t), 'wake', t);
  for (const t of ['qual a temperatura', 'como está a espera da manutenção', 'quero um painel novo']) assert.equal(matchCommand(t), null, t);
});

let failed = 0;
for (const { n, f } of tests) {
  try { await f(); console.log('  ok  ', n); } catch (e) { failed++; console.log('  FALHOU', n, '\n     ', e.message); }
}
console.log(failed ? `\n${failed} falharam.` : `\n${tests.length}/${tests.length} testes passaram.`);
process.exit(failed ? 1 : 0);
