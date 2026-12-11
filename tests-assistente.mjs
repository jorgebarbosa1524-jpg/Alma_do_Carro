/**
 * Testes do assistente (sem internet): node tests-assistente.mjs
 * A API do Claude é simulada com respostas em streaming (SSE) e atrasos controlados.
 */
import assert from 'node:assert/strict';
import { AiService, readClaudeStream, runWithTimeout } from './ai-service.js';
import { SentenceSpeaker } from './assistant.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const enc = new TextEncoder();

/** Resposta SSE: cada pedaço de texto sai com `gap` ms de intervalo. */
function sseResponse(events, gap = 0, firstDelay = 0) {
  const stream = new ReadableStream({
    async start(c) {
      if (firstDelay) await sleep(firstDelay);
      for (const e of events) {
        c.enqueue(enc.encode(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`));
        if (gap) await sleep(gap);
      }
      c.close();
    },
  });
  return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}
const textEvents = (chunks, model = 'claude-haiku-5-5') => [
  { type: 'message_start', message: { model } },
  { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
  ...chunks.map((t) => ({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: t } })),
  { type: 'content_block_stop', index: 0 },
  { type: 'message_delta', delta: { stop_reason: 'end_turn' } },
  { type: 'message_stop' },
];
const toolEvents = (name, input) => [
  { type: 'message_start', message: { model: 'claude-haiku-5-5' } },
  { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'tu1', name, input: {} } },
  { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(input) } },
  { type: 'content_block_stop', index: 0 },
  { type: 'message_delta', delta: { stop_reason: 'tool_use' } },
];

function service(fetchFn, extra = {}) {
  const st = { 'ai.claudeKey': 'sk-ant-teste', ...extra };
  return new AiService({ getSetting: (p, d) => (p in st ? st[p] : d), fetchFn });
}

const results = [];
async function test(name, fn) {
  try { await fn(); results.push(['ok', name]); } catch (e) { results.push(['FALHOU', name, e.stack?.split('\n').slice(0, 3).join(' | ')]); }
}

const CHUNKS = ['Tudo certo ', 'com o motor, ', 'Jorge. ', 'Temperatura ', 'normal e bateria ', 'em catorze volts. ', 'Pode seguir tranquilo.'];

await test('streaming: a 1ª frase chega muito antes do fim da resposta', async () => {
  const ai = service(async () => sseResponse(textEvents(CHUNKS), 250, 600));
  const t0 = Date.now();
  let first = null;
  const sp = { said: [], enqueue(t) { if (first == null) first = Date.now() - t0; this.said.push(t); return true; }, cancelSpeech() {} };
  const s = new SentenceSpeaker(sp);
  const r = await ai.ask({ messages: [{ role: 'user', content: 'como está o carro?' }] }, { onText: (t) => s.push(t) });
  s.finish();
  const total = Date.now() - t0;
  assert.ok(first < total - 800, `1ª frase em ${first} ms, resposta completa em ${total} ms`);
  assert.equal(sp.said.join(' '), r.reply);
  results.push(['medida', `streaming: 1ª frase em ${first} ms; resposta completa em ${total} ms (antes: só depois de ${total} ms)`]);
});

await test('sem streaming (WebView antiga): a resposta continua chegando inteira', async () => {
  const ai = service(async () => new Response(JSON.stringify({ content: [{ type: 'text', text: 'Oi, Jorge.' }], stop_reason: 'end_turn', model: 'x' }), { status: 200, headers: { 'content-type': 'application/json' } }), { 'ai.stream': false });
  let got = '';
  const r = await ai.ask({ messages: [{ role: 'user', content: 'oi' }] }, { onText: (t) => { got += t; } });
  assert.equal(r.reply, 'Oi, Jorge.');
  assert.equal(got, 'Oi, Jorge.');
});

await test('ferramenta lenta não derruba a resposta (prazo por ferramenta)', async () => {
  let call = 0;
  const ai = service(async () => (++call === 1 ? sseResponse(toolEvents('buscar_lugar', { o_que: 'posto' })) : sseResponse(textEvents(['Não consegui buscar agora, a busca demorou.']))));
  const tools = [{ name: 'buscar_lugar', description: 'x', input_schema: { type: 'object' }, timeoutMs: 300, run: () => sleep(5000).then(() => 'tarde demais') }];
  const t0 = Date.now();
  const r = await ai.ask({ messages: [{ role: 'user', content: 'posto perto' }], tools });
  assert.match(r.reply, /demorou/);
  assert.ok(Date.now() - t0 < 2000, 'não esperou a ferramenta inteira');
});

await test('ferramenta com erro vira resultado e o Claude responde', async () => {
  let call = 0;
  let sentResult = '';
  const ai = service(async (_u, init) => {
    call++;
    if (call === 2) sentResult = JSON.parse(init.body).messages.at(-1).content[0].content;
    return call === 1 ? sseResponse(toolEvents('relatorio', {})) : sseResponse(textEvents(['Deu erro no relatório.']));
  });
  const tools = [{ name: 'relatorio', description: 'x', input_schema: { type: 'object' }, run: () => { throw new Error('banco travado'); } }];
  const r = await ai.ask({ messages: [{ role: 'user', content: 'relatório' }], tools });
  assert.match(sentResult, /banco travado/);
  assert.match(r.reply, /relatório/);
});

await test('prazo é por rodada: 2 rodadas de 6 s não estouram (antes: 25 s para tudo)', async () => {
  let call = 0;
  const ai = service(async () => (++call === 1 ? sseResponse(toolEvents('status_rota', {}), 0, 300) : sseResponse(textEvents(['Faltam dez minutos.']), 0, 300)), { 'ai.timeoutMs': 1000 });
  const tools = [{ name: 'status_rota', description: 'x', input_schema: { type: 'object' }, run: () => sleep(700).then(() => '10 min') }];
  const r = await ai.ask({ messages: [{ role: 'user', content: 'quanto falta?' }], tools });
  assert.equal(r.reply, 'Faltam dez minutos.');
});

await test('cada pergunta tem o seu cancelamento (uma não derruba a outra)', async () => {
  const ai = service(async (_u, init) => {
    const body = JSON.parse(init.body);
    const q = body.messages.at(-1).content;
    await sleep(q === 'primeira' ? 400 : 100);
    if (init.signal.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
    return sseResponse(textEvents([`resposta ${q}`]));
  });
  const c1 = new AbortController();
  const p1 = ai.ask({ messages: [{ role: 'user', content: 'primeira' }] }, { signal: c1.signal });
  const p2 = ai.ask({ messages: [{ role: 'user', content: 'segunda' }] }, { signal: new AbortController().signal });
  const [r1, r2] = await Promise.allSettled([p1, p2]);
  assert.equal(r1.status, 'fulfilled', 'a 2ª não cancelou a 1ª');
  assert.equal(r2.value.reply, 'resposta segunda');
  c1.abort();
});

await test('cancelamento explícito devolve CANCELED (não "IA indisponível")', async () => {
  const ai = service(async (_u, init) => { await sleep(300); if (init.signal.aborted) throw Object.assign(new Error('x'), { name: 'AbortError' }); return sseResponse(textEvents(['oi'])); });
  const c = new AbortController();
  const p = ai.ask({ messages: [{ role: 'user', content: 'oi' }] }, { signal: c.signal });
  setTimeout(() => c.abort(), 50);
  await assert.rejects(p, (e) => e.code === 'CANCELED');
});

await test('cache de prompt: regras e ferramentas fixas marcadas; hora e dados ao vivo fora do cache', async () => {
  let sent = null;
  const ai = service(async (_u, init) => { sent = JSON.parse(init.body); return sseResponse(textEvents(['ok'])); });
  await ai.ask({ messages: [{ role: 'user', content: 'oi' }], persona: { name: 'Bolt' }, context: { velocidade: 40 }, extra: { place: 'Curitiba' }, tools: [{ name: 'a', description: 'a', input_schema: { type: 'object' }, run: () => 1 }] });
  assert.equal(sent.system[0].cache_control.type, 'ephemeral');
  assert.ok(!/Agora são|Curitiba|velocidade/.test(sent.system[0].text), 'parte fixa sem dados que mudam');
  assert.match(sent.system[1].text, /Agora são[\s\S]*Curitiba[\s\S]*velocidade/);
  assert.equal(sent.tools.at(-1).cache_control.type, 'ephemeral');
  assert.equal(sent.stream, true);
});

await test('modelo: Haiku em conversa rápida, Sonnet em pergunta difícil, escolha manual respeitada', async () => {
  const models = [];
  const ai = service(async (_u, init) => { models.push(JSON.parse(init.body).model); return sseResponse(textEvents(['ok'])); });
  await ai.ask({ messages: [{ role: 'user', content: 'bom dia' }] });
  await ai.ask({ messages: [{ role: 'user', content: 'por que a luz de injeção acendeu?' }] });
  assert.deepEqual(models, ['claude-haiku-5-5', 'claude-sonnet-5-5']);
  const ai2 = service(async (_u, init) => { models.push(JSON.parse(init.body).model); return sseResponse(textEvents(['ok'])); }, { 'ai.claudeModel': 'claude-opus-5-5' });
  await ai2.ask({ messages: [{ role: 'user', content: 'bom dia' }] });
  assert.equal(models.at(-1), 'claude-opus-5-5');
});

await test('modelo rápido indisponível na conta: tenta o Sonnet sozinho', async () => {
  const models = [];
  const ai = service(async (_u, init) => {
    const m = JSON.parse(init.body).model;
    models.push(m);
    if (/haiku/.test(m)) return new Response(JSON.stringify({ error: { message: 'model: not found' } }), { status: 404 });
    return sseResponse(textEvents(['ok']));
  });
  const r = await ai.ask({ messages: [{ role: 'user', content: 'oi' }] });
  assert.equal(r.reply, 'ok');
  assert.deepEqual(models, ['claude-haiku-5-5', 'claude-sonnet-5-5']);
});

await test('frases: a 1ª sai cedo, nada é falado duas vezes', async () => {
  const sp = { said: [], enqueue(t) { this.said.push(t); return true; }, cancelSpeech() {} };
  const s = new SentenceSpeaker(sp);
  for (const c of 'Olá Jorge. A rota está pronta, são doze quilômetros até lá, cerca de vinte minutos. Boa viagem!'.match(/.{1,7}/g)) s.push(c);
  s.finish();
  assert.equal(sp.said[0], 'Olá Jorge.');
  assert.equal(sp.said.join(' '), 'Olá Jorge. A rota está pronta, são doze quilômetros até lá, cerca de vinte minutos. Boa viagem!');
});

await test('readClaudeStream remonta texto e ferramenta', async () => {
  const res = sseResponse([...toolEvents('lembrar', { fato: 'gosta de rock' })]);
  const b = await readClaudeStream(res.body, () => {});
  assert.equal(b.stop_reason, 'tool_use');
  assert.deepEqual(b.content[0].input, { fato: 'gosta de rock' });
});

await test('runWithTimeout respeita o prazo', async () => {
  await assert.rejects(runWithTimeout(() => sleep(500), 50), (e) => e.code === 'TOOL_TIMEOUT');
  assert.equal(await runWithTimeout(() => 7, 50), 7);
});


/* ---------- fluxo do Bolt (assistant.js) com voz e IA falsas ---------- */
const { Assistant } = await import('./assistant.js');
const { Emitter } = await import('./events.js');
function bolt({ delays = {}, answers = {} } = {}) {
  const voice = new (class extends Emitter { speaking = false; said = []; speak(t) { this.said.push(t); return true; } enqueue(t) { this.said.push(t); return true; } cancelSpeech() { this.canceled = (this.canceled || 0) + 1; this._q = []; } get busySpeaking() { return false; } arm() {} })();
  const st = { 'assistant.personality': 'friendly', 'assistant.voiceEnabled': true };
  const settings = new (class extends Emitter { get(p, d) { return p in st ? st[p] : d; } set(p, v) { st[p] = v; } })();
  const ai = {
    claudeKey: 'k', geminiKey: '', baseUrl: '', health: { ai: true },
    async ask(payload, { onText, signal }) {
      const q = payload.messages.at(-1).content;
      await new Promise((res, rej) => { const t = setTimeout(res, delays[q] ?? 50); signal?.addEventListener('abort', () => { clearTimeout(t); rej(Object.assign(new Error('c'), { code: 'CANCELED' })); }); });
      const text = answers[q] || `Resposta para ${q}.`;
      onText?.(text);
      return { reply: text, provider: 'Claude' };
    },
  };
  const db = { async get() { return null; }, async put() {} };
  const engine = { source: 'obd', snapshot: () => ({ params: {} }), fuel: () => ({}), value: () => null, get: () => null };
  const a = new Assistant({ settings, ai, voice, connectivity: { online: true }, db, getContext: () => ({ engine, vehicle: null, alerts: [], dtcs: [], maintenance: [] }) });
  return { a, voice };
}

await test('pergunta nova substitui a anterior e a resposta antiga nunca aparece depois', async () => {
  const { a } = bolt({ delays: { 'qual a previsão do tempo amanhã': 400, 'quanto falta pra chegar em casa': 50 } });
  const p1 = a.send('qual a previsão do tempo amanhã', { via: 'voice' });
  await sleep(30);
  const p2 = a.send('quanto falta pra chegar em casa', { via: 'voice' });
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1, null);
  assert.match(r2.text, /quanto falta/);
  await sleep(450);
  const last = a.messages.filter((m) => m.role === 'assistant').map((m) => m.text);
  assert.ok(!last.some((t) => /previsão/.test(t)), 'resposta antiga não apareceu');
});

await test('fala incidental (1 ou 2 palavras) não cancela a resposta que está vindo', async () => {
  const { a } = bolt({ delays: { 'como está a temperatura do motor': 300 } });
  const p1 = a.send('como está a temperatura do motor', { via: 'voice' });
  await sleep(40);
  const r2 = await a.send('é isso', { via: 'voice' });
  assert.equal(r2, null);
  const r1 = await p1;
  assert.match(r1.text, /temperatura/);
});

await test('"Bolt, para" interrompe a fala e a pergunta em andamento', async () => {
  const { a, voice } = bolt({ delays: { 'me conta uma história bem comprida': 400 } });
  const p1 = a.send('me conta uma história bem comprida', { via: 'voice' });
  await sleep(40);
  const r = await a.send('Bolt, para', { via: 'voice' });
  assert.ok(r.stopped);
  assert.equal(await p1, null);
  assert.ok(voice.canceled >= 1);
  assert.equal(a.busy, false);
});

await test('resposta chega em streaming e é falada uma vez só', async () => {
  const { a, voice } = bolt({ answers: { 'tudo bem com o carro': 'Tudo certo. Bateria boa e motor frio.' } });
  await a.send('tudo bem com o carro', { via: 'voice' });
  assert.deepEqual(voice.said, ['Tudo certo.', 'Bateria boa e motor frio.']);
  assert.equal(a.busy, false);
});

for (const r of results) console.log(r.join(' — '));
const bad = results.filter((r) => r[0] === 'FALHOU').length;
console.log(`\n${results.filter((r) => r[0] === 'ok').length}/${results.filter((r) => r[0] !== 'medida').length} testes passaram`);
process.exit(bad ? 1 : 0);
