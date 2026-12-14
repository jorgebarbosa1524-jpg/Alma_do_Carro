// Fala na multimídia: motor de voz lento, que corta a frase anterior (QUEUE_FLUSH) e às vezes
// não avisa o fim. O Bolt tem que falar todas as frases, em ordem, e voltar a ouvir.
// Relógio falso: roda minutos de simulação em milissegundos.
let now = 0;
const timers = [];
let seq = 0;
globalThis.setTimeout = (fn, ms = 0) => { const id = ++seq; timers.push({ id, at: now + Math.max(0, ms), fn }); return id; };
globalThis.clearTimeout = (id) => { const i = timers.findIndex((t) => t.id === id); if (i >= 0) timers.splice(i, 1); };
Date.now = () => now;
function run(ms) {
  const until = now + ms;
  for (;;) {
    timers.sort((a, b) => a.at - b.at || a.id - b.id);
    const t = timers[0];
    if (!t || t.at > until) break;
    timers.shift();
    now = t.at;
    t.fn();
  }
  now = until;
}

const { VoiceService } = await import('./voice.js');

function headUnitEnv({ startDelay = 1500, lostEndEvery = 0 } = {}) {
  const heard = [];
  let current = null;
  let count = 0;
  const synth = {
    speaking: false, pending: false,
    getVoices: () => [],
    speak(u) {
      // QUEUE_FLUSH: a fala nova corta a anterior; o aviso chega atrasado (ponte nativa)
      if (current) { const old = current; setTimeout(() => old.onerror?.({ error: 'interrupted' }), 40); }
      current = u;
      count++;
      const lose = lostEndEvery && count % lostEndEvery === 0;
      setTimeout(() => {
        if (current !== u) return;
        u.onstart?.();
        const dur = 800 + u.text.length * 60;
        setTimeout(() => {
          if (current !== u) return;
          heard.push(u.text);
          current = null;
          if (!lose) u.onend?.();
        }, dur);
      }, startDelay);
    },
    cancel() { if (current) { const old = current; current = null; setTimeout(() => old.onerror?.({ error: 'interrupted' }), 40); } },
  };
  function Utt(t) { this.text = t; }
  function Rec() { this.start = () => setTimeout(() => this.onstart?.(), 10); this.abort = () => setTimeout(() => this.onend?.(), 10); this.stop = this.abort; }
  return { heard, env: { speechSynthesis: synth, SpeechSynthesisUtterance: Utt, SpeechRecognition: Rec, navigator: {} } };
}

let fails = 0;
const ok = (c, m) => { console.log((c ? 'ok   ' : 'FALHA ') + m); if (!c) fails++; };
const frases = ['Bom dia, Jorge.', 'O motor está a noventa graus.', 'A bateria está boa.', 'Tudo certo para rodar.'];

// 1) motor lento: as frases chegam rápido (streaming) e não podem cortar umas às outras
{
  const { heard, env } = headUnitEnv({ startDelay: 1500 });
  const v = new VoiceService({ getSetting: (p, d) => d, env });
  v.continuous = true; v.wantListening = true; v.paused = false;
  v.hold(true);
  frases.forEach((f, i) => setTimeout(() => v.enqueue(f), i * 200));
  setTimeout(() => v.hold(false), 900);
  run(60000);
  ok(JSON.stringify(heard) === JSON.stringify(frases), 'motor lento: as 4 frases faladas, em ordem, sem cortes (' + heard.length + ')');
  ok(!v.busySpeaking && !v.paused, 'motor lento: depois da resposta o microfone volta');
}

// 2) motor que às vezes não avisa o fim: não pode deixar o Bolt mudo nem surdo
{
  const { heard, env } = headUnitEnv({ startDelay: 600, lostEndEvery: 2 });
  const v = new VoiceService({ getSetting: (p, d) => d, env });
  v.continuous = true; v.wantListening = true; v.paused = false;
  v.hold(true);
  frases.forEach((f) => v.enqueue(f));
  v.hold(false);
  run(120000);
  ok(heard.length === 4, 'fim perdido: mesmo assim fala as 4 frases (' + heard.length + ')');
  ok(!v.busySpeaking && !v.paused, 'fim perdido: destrava e volta a ouvir');
  // e a próxima resposta também sai
  v.enqueue('Segunda resposta.');
  run(60000);
  ok(heard[heard.length - 1] === 'Segunda resposta.', 'fim perdido: a resposta seguinte também é falada');
}

// 3) "Um instante" + primeira frase logo depois: o aviso atrasado não corta a frase
{
  const { heard, env } = headUnitEnv({ startDelay: 2500 });
  const v = new VoiceService({ getSetting: (p, d) => d, env });
  v.speak('Um instante.', { interrupt: false, noExt: true });
  setTimeout(() => { v.enqueue('O carro está bem.'); v.enqueue('Pode seguir.'); }, 300);
  run(60000);
  ok(heard.includes('O carro está bem.') && heard.includes('Pode seguir.'), 'espera + resposta: a resposta inteira é falada (' + heard.join(' | ') + ')');
}

// 4) voz do Gemini que nunca termina: não prende a fila
{
  const { heard, env } = headUnitEnv({ startDelay: 300 });
  const v = new VoiceService({ getSetting: (p, d) => d, env });
  v.extSpeaker = { enabled: () => true, say: () => new Promise(() => {}), stop() {}, prefetch() {} };
  v.speak('Frase presa na voz do Gemini.');
  run(60000);
  ok(!v.busySpeaking, 'voz do Gemini travada: a fila destrava sozinha');
  v.extSpeaker.enabled = () => false;
  v.enqueue('Depois fala normal.');
  run(30000);
  ok(heard.includes('Depois fala normal.'), 'voz do Gemini travada: a fala seguinte sai');
}


// 5) "Bolt" sozinho e a pergunta depois, com a multimídia lenta (fala de 4 s + microfone que leva 2 s para abrir)
{
  const { env } = headUnitEnv({ startDelay: 1500 });
  const recs = [];
  env.SpeechRecognition = function () { recs.push(this); this.start = () => setTimeout(() => this.onstart?.(), 2000); this.abort = () => setTimeout(() => this.onend?.(), 10); this.stop = this.abort; };
  const v = new VoiceService({ getSetting: (p, d) => d, env });
  const got = [];
  v.on('result', (r) => got.push(r.text));
  v.continuous = true; v.wantListening = true; v.convo = false;
  v.arm(10000);
  v.speak('Presente, Jorge. Pode falar.');   // fecha o microfone enquanto fala
  run(12000);                                // fala (~4 s), folga, microfone abre (~7 s) e a pergunta chega aos 12 s
  const rec = recs[recs.length - 1];
  const res = Object.assign([{ transcript: 'qual a temperatura do motor' }], { isFinal: true });
  rec.onresult({ resultIndex: 0, results: [res] });
  ok(got.includes('qual a temperatura do motor'), 'chamado na multimídia: a pergunta depois do "Pode falar" é aceita (' + JSON.stringify(got) + ')');
}

// 6) Sem internet: a escuta não fica apitando sem parar — espera cada vez mais e avisa uma vez
{
  const { env } = headUnitEnv({ startDelay: 300 });
  const starts = [];
  let online = false;
  env.SpeechRecognition = function () {
    this.start = () => { starts.push(now); setTimeout(() => { this.onstart?.(); setTimeout(() => {
      if (online) { this.onresult?.({ resultIndex: 0, results: [Object.assign([{ transcript: 'oi' }], { isFinal: true })] }); }
      else this.onerror?.({ error: 'network' });
      this.onend?.(); }, 200); }, 50); };
    this.abort = () => setTimeout(() => this.onend?.(), 10); this.stop = this.abort;
  };
  const v = new VoiceService({ getSetting: (p, d) => d, env });
  const msgs = [];
  v.on('error', (e) => msgs.push(e.message));
  v.setConvo(true);
  run(45000);
  ok(starts.length <= 8, 'sem internet: em 45 s tenta poucas vezes, não sem parar (' + starts.length + ')');
  ok(msgs.filter(Boolean).length === 1, 'sem internet: avisa uma vez só (' + JSON.stringify(msgs) + ')');
  ok(v.convo === true, 'sem internet: a conversa não desliga sozinha');
  online = true;
  run(14000);
  ok(v._netFails === 0, 'internet voltou: volta a ouvir normalmente');
}

console.log(fails ? `\n${fails} falha(s)` : '\ntodos os testes da multimídia passaram');
process.exit(fails ? 1 : 0);
