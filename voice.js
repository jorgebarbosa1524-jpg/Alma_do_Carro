/**
 * Voz: síntese (SpeechSynthesis) e reconhecimento (SpeechRecognition) com controles independentes.
 * O microfone só é solicitado quando o usuário o aciona. O reconhecimento no Chrome costuma usar
 * serviço online; o modo contínuo é experimental e depende do navegador.
 */
import { Emitter } from './events.js';

const norm = (s) =>
  String(s || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9 ]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

/** Extrai o comando após a palavra de ativação (ex.: "ei bolt, qual a temperatura"). */
// o reconhecimento de voz erra o nome de formas previsíveis; estas variações também ativam a alma
// Sem palavras comuns ("bote", "volte", "bold", "boot"): com música tocando elas disparavam chamadas falsas.
const WAKE_ALIASES = { bolt: ['bolte', 'volt', 'bolti', 'boult', 'boldi', 'boti', 'bolts'] };

export function extractAfterWake(transcript, wakeName) {
  const t = ` ${norm(transcript)} `;
  const w = norm(wakeName);
  if (!w) return null;
  let at = -1;
  let len = 0;
  // Nome com mais de uma palavra ("JEEP Bolt"): a última palavra sozinha ("Bolt") também chama.
  const parts = w.split(' ').filter(Boolean);
  const short = parts.length > 1 && parts[parts.length - 1].length >= 3 ? parts[parts.length - 1] : null;
  const names = [w, ...(WAKE_ALIASES[w] || [])];
  if (short) names.push(short, ...(WAKE_ALIASES[short] || []));
  for (const a of names) {
    const i = t.indexOf(` ${a} `);
    if (i >= 0 && (at < 0 || i < at)) { at = i; len = a.length; }
  }
  if (at < 0) return null;
  return t.slice(at + 1 + len).replace(/^(,| )+/, '').trim();
}

/** "Bolt, tá na escuta?", "Bolt, tá aí?": só chamam a atenção, não são uma pergunta. */
const PRESENCE = /^(oi|ei|alo|ola|opa|e ai)$|^(oi |ei |alo |opa )?(voce |vc )?(esta |ta |tah )?(me )?(na escuta|escutando|ouvindo|ouve|escuta|ai|aqui|acordado|ligado|presente|pronto|la|funcionando)( ai| ainda| mesmo)?$/;

/** Verdadeiro quando, depois do nome, não veio um comando de verdade (vazio ou só checagem de presença). */
export function isBareWake(cmd) {
  const c = norm(cmd);
  return c === '' || PRESENCE.test(c);
}

export class VoiceService extends Emitter {
  /** @param {{getSetting:(p:string,d?:any)=>any, env?:any}} deps */
  constructor({ getSetting, env = globalThis }) {
    super();
    this.getSetting = getSetting;
    this.env = env;
    this.rec = null;
    this.listening = false;
    this.continuous = false;
    this.wantListening = false;
    this.restartDelay = 400;
    this.speaking = false;
    this.paused = false;
    this.armedUntil = 0;
    this.convo = false;
    this.convoTimer = null;
    this.earlyWake = false;
    this.wakeTimer = null;
    this.lastWakeAt = 0;
    this.lastError = null;
    this.voices = [];
    const synth = env.speechSynthesis;
    if (synth) {
      const load = () => {
        this.voices = synth.getVoices();
        this.emit('voices', this.voices);
      };
      load();
      synth.onvoiceschanged = load;
    }
  }

  get ttsSupported() {
    return !!this.env.speechSynthesis;
  }
  get sttSupported() {
    return !!(this.env.SpeechRecognition || this.env.webkitSpeechRecognition);
  }

  ptVoices() {
    return this.voices.filter((v) => /^pt/i.test(v.lang));
  }

  /** O navegador só libera a fala depois de um toque do usuário na página. */
  #canSpeak() {
    const ua = this.env.navigator?.userActivation;
    return !ua || ua.hasBeenActive;
  }

  /** Depois de ouvir só o nome ("Bolt"), a próxima frase vira pergunta mesmo sem repetir o nome. */
  arm(ms = 10000) {
    this.armedUntil = Date.now() + ms;
    // A janela de "pode falar" só começa a contar quando o microfone abrir de novo (depois do
    // "Presente, pode falar"). Na multimídia a fala e a volta do microfone levam vários segundos e a
    // pergunta chegava com a janela já fechada — era descartada como "fala sem o nome".
    this._armMs = ms;
    this._armWaitMic = true;
  }

  /** Para de ouvir enquanto fala (para não escutar a própria voz) e volta logo depois. */
  #pause() {
    if (!(this.continuous && this.wantListening) || this.paused) return;
    this.paused = true;
    try { this.rec?.abort(); } catch { /* ignora */ }
  }
  #resume() {
    if (!this.paused) return;
    // Enquanto o Bolt ainda está respondendo (pensando, ou com frases por vir), o microfone fica fechado:
    // senão ele ouve a própria voz entre uma frase e outra e responde a si mesmo.
    if (this._hold || this.busySpeaking) return;
    this.paused = false;
    // espera o fim do som no alto-falante (a fala "termina" antes do áudio sair todo, ainda mais no celular)
    if (this.continuous && this.wantListening && !this.listening) setTimeout(() => { if (this.wantListening && !this.listening && !this.paused && !this._hold) this.#begin(); }, 900);
  }

  /**
   * O assistente segura o microfone do início da pergunta até a última frase da resposta.
   * hold(true) fecha já; hold(false) libera quando a fala terminar (com folga para o eco).
   */
  hold(on) {
    if (on) {
      this._hold = true;
      this.#pause();
      return;
    }
    this._hold = false;
    clearTimeout(this._holdT);
    const since = Date.now();
    const tryResume = () => {
      if (this._hold) return;
      if (this.busySpeaking) {
        // trava de segurança: nenhuma fala dura 45 s; se o motor de voz não avisou o fim, destrava
        if (Date.now() - since > 45000) this.#unstick('hold');
        else { this._holdT = setTimeout(tryResume, 300); return; }
      }
      this.#resume();
    };
    this._holdT = setTimeout(tryResume, 300);
  }

  /** Guarda o que o Bolt falou nos últimos segundos, para reconhecer o próprio eco. */
  #remember(text) {
    const now = Date.now();
    this._said = (this._said || []).filter((x) => now - x.at < 20000);
    this._said.push({ at: now, words: wordsOf(text) });
  }

  /** O que o microfone ouviu é a própria voz do Bolt (eco do alto-falante)? */
  isEcho(text) {
    const w = wordsOf(text);
    if (!w.length) return false;
    const now = Date.now();
    const recent = (this._said || []).filter((x) => now - x.at < 20000);
    if (!recent.length) return false;
    const pool = new Set(recent.flatMap((x) => x.words));
    const hit = w.filter((x) => pool.has(x)).length;
    // quase tudo o que "ouviu" acabou de ser dito pelo Bolt
    return w.length <= 2 ? hit === w.length && now - recent[recent.length - 1].at < 6000 : hit / w.length >= 0.6;
  }

  /** Linha do diagnóstico de voz (só aparece com o diagnóstico ligado nas configurações). */
  #diag(msg) { this.emit('diag', msg); }

  #emitResult(r) {
    if (r?.final && this.isEcho(r.text)) { this.#diag('ignorado (eco da própria voz): "' + r.text + '"'); this.emit('echo', r.text); return; }
    if (r?.final) this.#diag('entendi: "' + r.text + '"');
    this.emit('result', r);
  }

  /** Escolhe a melhor voz em português: a do nome salvo, senão pt-BR local (funciona sem internet), senão qualquer pt. */
  #pickVoice() {
    const name = this.getSetting('assistant.voiceName', '');
    const byName = this.voices.find((v) => v.name === name);
    if (byName) return byName;
    const pt = this.ptVoices();
    const rank = (v) => (/br/i.test(v.lang) ? 0 : 2) + (v.localService ? 0 : 1);
    return [...pt].sort((x, y) => rank(x) - rank(y))[0] || null;
  }

  /**
   * Fala o texto. Em multimídias Android (WebView) a síntese falha em silêncio por vários motivos
   * (cancel() logo antes de speak(), objeto coletado antes de terminar, voz online sem internet, tom/velocidade
   * fora do aceito pelo motor). Aqui: só cancela se houver fala em andamento, guarda a referência,
   * confere se a fala começou e, se não começou ou deu erro, tenta de novo de forma simples.
   */
  /**
   * Fila de fala: a resposta da IA chega frase por frase (streaming) e cada frase entra na fila.
   * A próxima só começa quando a anterior termina (nunca duas vozes ao mesmo tempo).
   */
  enqueue(text, { noExt = false } = {}) {
    const t = String(text || '').trim();
    if (!t) return false;
    if (!this.getSetting('assistant.voiceEnabled', true)) return false;
    if (!this.busySpeaking) return this.speak(t, { interrupt: false, noExt });
    (this._q ||= []).push({ t, noExt });
    this.#remember(t);
    // voz do Gemini: já pede o áudio desta frase enquanto a anterior toca
    if (!noExt) { try { this.extSpeaker?.prefetch?.(t); } catch { /* ignora */ } }
    return true;
  }

  /** Há fala tocando, pedida ao motor (ainda sem começar) ou na fila. */
  get busySpeaking() {
    return !!this.speaking || !!this._pendingU || !!this._q?.length;
  }

  /**
   * Destrava a fala quando o motor de voz não avisou o fim (acontece em centrais multimídia:
   * motor lento, foco de áudio, fala descartada). Sem isso o Bolt ficava mudo e surdo até reabrir.
   */
  #unstick(why) {
    this._uTok = (this._uTok || 0) + 1;
    this._extTok = (this._extTok || 0) + 1;
    this._pendingU = false;
    this._u = null;
    this._q = [];
    try { this.extSpeaker?.stop?.(); } catch { /* ignora */ }
    try { this.env.speechSynthesis?.cancel(); } catch { /* ignora */ }
    if (this.speaking) { this.speaking = false; this.emit('speaking', false); }
    this.emit('unstuck', why);
  }

  #drain() {
    const n = this._q?.shift();
    if (n) setTimeout(() => this.speak(n.t, { interrupt: false, noExt: n.noExt, keepQueue: true }), 30);
  }

  speak(text, { interrupt = true, plain = false, noExt = false, keepQueue = false } = {}) {
    if (!this.getSetting('assistant.voiceEnabled', true)) return false;
    this.#remember(text);
    // fala nova "por cima" descarta o que estava na fila; fala da própria fila não
    if (interrupt && !keepQueue) this._q = [];
    // Voz do Gemini (quando ligada, com internet): se falhar ou demorar, cai na voz do aparelho.
    if (!plain && !noExt && this.extSpeaker?.enabled?.()) return this.#speakExt(text, interrupt);
    if (!this.ttsSupported || !this.#canSpeak()) return false;
    const synth = this.env.speechSynthesis;
    const busy = synth.speaking || synth.pending;
    if (interrupt && busy) synth.cancel();
    const u = new this.env.SpeechSynthesisUtterance(String(text).slice(0, 600));
    u.lang = 'pt-BR';
    const voice = this.#pickVoice();
    if (voice && !plain) {
      u.voice = voice;
      u.lang = voice.lang;
    }
    if (!plain) {
      u.rate = Math.min(2, Math.max(0.1, Number(this.getSetting('assistant.rate', 1)) || 1));
      u.pitch = Math.min(2, Math.max(0.1, Number(this.getSetting('assistant.pitch', 1)) || 1));
      u.volume = Math.min(1, Math.max(0, Number(this.getSetting('assistant.volume', 1))));
    }
    // Cada fala tem o seu número: avisos atrasados de uma fala antiga (comum no motor de voz das
    // centrais, que é lento) não mexem no estado da fala atual nem cortam a frase que está tocando.
    const tok = (this._uTok = (this._uTok || 0) + 1);
    const mine = () => tok === this._uTok;
    let started = false;
    let finished = false;
    let maxT = null;
    const estMs = Math.max(4000, String(text).length * 110 / Math.max(0.3, u.rate || 1));
    u.onstart = () => {
      if (!mine() || finished) return;
      started = true;
      this._pendingU = false;
      this.lastError = null;
      this.speaking = true;
      this.emit('speaking', true);
      // começou e nunca avisou o fim: depois do tempo da frase com folga, considera terminada
      clearTimeout(maxT);
      maxT = setTimeout(() => { if (!finished && mine()) { this.emit('ttserror', 'sem-fim'); if (end()) this.#drain(); } }, estMs + 8000);
    };
    /** Devolve true quando esta ainda era a fala atual (então quem chamou segue a fila). */
    const end = () => {
      if (finished) return false;
      finished = true;
      clearTimeout(watchdog);
      clearTimeout(maxT);
      if (!mine()) return false;
      this._u = null;
      this._pendingU = false;
      this.speaking = false;
      this.emit('speaking', false);
      // entre uma frase e outra da mesma resposta o microfone continua pausado (sem reiniciar à toa)
      if (!this._q?.length) this.#resume();
      return true;
    };
    u.onend = () => { if (end()) this.#drain(); };
    u.onerror = (e) => {
      const err = e && e.error;
      if (err === 'interrupted' || err === 'canceled') { end(); return; }
      if (!end()) return;
      this.lastError = err || 'erro';
      this.emit('ttserror', this.lastError);
      // 1ª falha: tenta de novo sem voz, tom e velocidade personalizados
      if (!plain) { this._pendingU = true; setTimeout(() => { this._pendingU = false; this.speak(text, { interrupt: false, plain: true, keepQueue: true }); }, 150); }
      else this.#drain();
    };
    // se nada começar a tempo, o motor de voz travou: tenta de forma simples (o motor das
    // centrais demora mais para a primeira frase, por isso 4,5 s)
    const watchdog = setTimeout(() => {
      if (started || finished || !mine()) return;
      try { synth.cancel(); } catch { /* ignora */ }
      end();
      if (!plain) this.speak(text, { interrupt: false, plain: true, keepQueue: true });
      else { this.lastError = 'sem-som'; this.emit('ttserror', this.lastError); this.#drain(); }
    }, 4500);
    this._u = u; // mantém a referência até o fim (o navegador pode descartar a fala antes)
    this._pendingU = true;
    this.#pause();
    clearTimeout(this._resumeT);
    this._resumeT = setTimeout(() => this.#resume(), estMs + 3000);
    // pequena pausa depois do cancel evita que o Android descarte a nova fala
    if (interrupt && busy) setTimeout(() => synth.speak(u), 90);
    else synth.speak(u);
    return true;
  }

  #speakExt(text, interrupt) {
    const tok = (this._extTok = (this._extTok || 0) + 1);
    if (interrupt) {
      try { this.extSpeaker.stop(); } catch { /* ignora */ }
      try { this.env.speechSynthesis?.cancel(); } catch { /* ignora */ }
    }
    this.speaking = true;
    this.emit('speaking', true);
    this.#pause();
    clearTimeout(this._resumeT);
    // a voz do Gemini também não pode prender a fila: passou muito do tempo da frase, segue
    const capT = setTimeout(() => {
      if (tok !== this._extTok) return;
      this.emit('ttserror', 'voz-gemini-travou');
      try { this.extSpeaker.stop(); } catch { /* ignora */ }
      done();
    }, Math.max(8000, String(text).length * 120) + 10000);
    const done = () => {
      clearTimeout(capT);
      if (tok !== this._extTok) return;
      this._extTok++;
      this.speaking = false;
      this.emit('speaking', false);
      if (this._q?.length) this.#drain();
      else this.#resume();
    };
    Promise.resolve()
      .then(() => this.extSpeaker.say(String(text).slice(0, 900)))
      .then(done, (err) => {
        clearTimeout(capT);
        if (tok !== this._extTok) return;
        this._extTok++;
        this.lastError = err?.message || 'voz-gemini';
        this.speaking = false;
        this.emit('speaking', false);
        // Cai na voz do aparelho (só o que faltou falar); se nem ela puder, solta o microfone.
        if (!this.speak(err?.remaining || text, { interrupt: false, noExt: true, keepQueue: true })) this.#resume();
      });
    return true;
  }

  cancelSpeech() {
    this._q = [];
    this._pendingU = false;
    this._uTok = (this._uTok || 0) + 1;
    this._u = null;
    this._extTok = (this._extTok || 0) + 1;
    try { this.extSpeaker?.stop?.(); } catch { /* ignora */ }
    this.env.speechSynthesis?.cancel();
    if (this.speaking) {
      this.speaking = false;
      this.emit('speaking', false);
    }
  }

  /**
   * Inicia a escuta. mode "tap": uma frase. mode "continuous": fica ouvindo e só reage
   * quando ouve o nome do assistente (palavra de ativação).
   */
  /**
   * Modo conversa (botão do microfone): o motorista liga, fala à vontade sem dizer o nome,
   * e desliga quando quiser. Desliga sozinho após alguns minutos sem ouvir nada, para não
   * atrapalhar a música. Fora dele o microfone fica livre.
   */
  setConvo(on) {
    on = !!on;
    clearTimeout(this.convoTimer);
    if (on === !!this.convo) { if (on) this.#convoIdle(); return; }
    this.convo = on;
    if (on) {
      if (this.listening && !this.continuous) this.stopListening();
      this.#convoIdle();
      setTimeout(() => { if (this.convo && !this.listening) this.startListening({ mode: 'continuous' }); }, 150);
    } else {
      this.stopListening();
    }
    this.emit('convo', on);
  }

  #convoIdle() {
    clearTimeout(this.convoTimer);
    const min = Number(this.getSetting('assistant.convoMinutes', 1)) || 1;
    this.convoTimer = setTimeout(() => { if (this.convo) { this.setConvo(false); this.emit('convo-timeout'); } }, min * 60000);
  }

  startListening({ mode = 'tap' } = {}) {
    if (this.convo && mode === 'tap') return true;
    if (!this.sttSupported) {
      this.emit('error', { code: 'UNSUPPORTED', message: 'Reconhecimento de voz indisponível neste navegador.' });
      return false;
    }
    if (this.listening) return true;
    // Escuta contínua só existe no modo conversa (botão do microfone). A escuta "sempre pelo nome"
    // ficava reiniciando o microfone sem parar (apito e farol piscando) e foi removida.
    if (mode === 'continuous' && !this.convo) return false;
    this.continuous = mode === 'continuous';
    this._emptyRuns = 0;
    this.wantListening = true;
    this.#begin();
    return true;
  }

  #emitWake(transcript) {
    // o próprio Bolt falando "Bolt" no alto-falante não conta como chamado
    if (this.busySpeaking || this.isEcho(transcript)) { this.#diag('chamado ignorado (' + (this.busySpeaking ? 'ainda falando' : 'eco') + '): "' + transcript + '"'); return; }
    this.#diag('chamado: "' + transcript + '"');
    const now = Date.now();
    if (now - this.lastWakeAt < 1500) return;
    this.lastWakeAt = now;
    this.emit('wake', { command: '', transcript });
  }

  #fireEarly(transcript) {
    this.earlyWake = true;
    this.#emitWake(transcript);
  }

  #begin() {
    const Rec = this.env.SpeechRecognition || this.env.webkitSpeechRecognition;
    const rec = new Rec();
    rec.lang = 'pt-BR';
    rec.interimResults = true;
    rec.continuous = this.continuous;
    rec.maxAlternatives = 1;
    this.rec = rec;
    const t0 = Date.now();
    rec.onstart = () => {
      if (this._armWaitMic && this.armedUntil > 0) {
        this._armWaitMic = false;
        this.armedUntil = Math.max(this.armedUntil, Date.now() + (this._armMs || 10000));
        this.#diag('pode falar: ouvindo a pergunta por ' + Math.round((this._armMs || 10000) / 1000) + ' s');
      }
      this.#diag('escuta pronta em ' + (Date.now() - t0) + ' ms' + (this.convo ? ' (conversa)' : this.continuous ? ' (pelo nome)' : ''));
      this.listening = true;
      this.emit('listening', true);
    };
    rec.onresult = (ev) => {
      rec._gotResult = true;
      for (let i = ev.resultIndex; i < ev.results.length; i++) {
        const res = ev.results[i];
        const text = res[0].transcript;
        if (this.continuous && this.convo) {
          // Conversa ligada pelo botão: toda frase vale, com ou sem o nome.
          if (!res.isFinal) continue;
          const wake = this.getSetting('assistant.name', 'Bolt');
          const t0 = String(text || '').trim();
          if (!t0) continue;
          this.#convoIdle();
          const c = extractAfterWake(t0, wake);
          const said = c === null ? t0 : c;
          if (isBareWake(said)) { this.#emitWake(t0); continue; }
          this.#emitResult({ text: said, final: true, viaWake: true });
          continue;
        }
        if (this.continuous) {
          const wake = this.getSetting('assistant.name', 'Bolt');
          if (!res.isFinal) {
            // Ainda falando a pergunta: a janela não fecha no meio da frase
            if (this.armedUntil > Date.now() && String(text).trim()) this.armedUntil = Math.max(this.armedUntil, Date.now() + 4000);
            // Resposta imediata: se o que se ouviu até agora é só o nome (ou "Bolt, tá na escuta?")
            // e a hipótese parou de mudar, o assistente responde sem esperar o fim da frase.
            const partial = extractAfterWake(text, wake);
            clearTimeout(this.wakeTimer);
            if (partial !== null && isBareWake(partial) && Date.now() >= this.armedUntil) {
              this.wakeTimer = setTimeout(() => this.#fireEarly(text), 380);
            }
            continue;
          }
          clearTimeout(this.wakeTimer);
          // A frase que já gerou o "Pode falar" (só o nome) não vale como pergunta.
          if (this.earlyWake) {
            const c0 = extractAfterWake(text, wake);
            if (c0 !== null && isBareWake(c0)) { this.earlyWake = false; continue; }
          }
          if (Date.now() < this.armedUntil && String(text).trim()) {
            this.armedUntil = 0;
            this._armWaitMic = false;
            this.earlyWake = false;
            this.#emitResult({ text: String(text).trim(), final: true, viaWake: true });
            continue;
          }
          const cmd = extractAfterWake(text, wake);
          if (cmd === null) { this.#diag('ouvi sem o nome "' + wake + '": "' + text + '"'); this.earlyWake = false; continue; }
          if (isBareWake(cmd)) {
            if (!this.earlyWake) this.#emitWake(text);
            this.earlyWake = false;
            continue;
          }
          this.earlyWake = false;
          if (this.isEcho(text)) { this.emit('echo', text); continue; }
          this.emit('wake', { command: cmd, transcript: text });
          this.#emitResult({ text: cmd, final: true, viaWake: true });
        } else {
          this.#emitResult({ text, final: res.isFinal });
          if (res.isFinal) this.wantListening = false;
        }
      }
    };
    rec.onerror = (ev) => {
      const map = {
        'not-allowed': 'Permissão de microfone negada.',
        'service-not-allowed': 'Reconhecimento de voz não permitido neste navegador.',
        'no-speech': '',
        'audio-capture': 'Nenhum microfone disponível.',
        network: 'O reconhecimento de voz precisa de internet neste navegador.',
        aborted: '',
        'language-not-supported': '',
      };
      let message = map[ev.error] ?? `Erro de voz: ${ev.error}`;
      // Sem internet (ou o reconhecedor sem o português offline): espera cada vez mais antes de
      // tentar de novo, em vez de apitar sem parar, e avisa uma vez só.
      if (ev.error === 'network' || ev.error === 'language-not-supported') {
        this._netFails = (this._netFails || 0) + 1;
        rec._netFail = true;
        message = this._netFails === 2 ? 'Estou sem internet para entender a voz. Quando a conexão voltar, eu volto a ouvir.' : '';
      }
      this.#diag('erro da escuta: ' + ev.error + ' (' + (Date.now() - t0) + ' ms)');
      if (['not-allowed', 'service-not-allowed', 'audio-capture'].includes(ev.error)) {
        this.wantListening = false;
        if (this.convo) { this.convo = false; clearTimeout(this.convoTimer); this.emit('convo', false); }
      }
      if (message) this.emit('error', { code: ev.error, message });
    };
    rec.onend = () => {
      this.listening = false;
      this.emit('listening', false);
      if (this.paused) return;
      // Conversa ligada mas ninguém fala: depois de algumas voltas em silêncio, desliga sozinho
      // (cada volta do microfone dá um "plim").
      if (rec._gotResult) this._netFails = 0;
      if (this.continuous && this.convo && !rec._netFail) {
        this._emptyRuns = rec._gotResult ? 0 : (this._emptyRuns || 0) + 1;
        if (this._emptyRuns >= 4) { this.setConvo(false); this.emit('convo-timeout'); return; }
      }
      if (this.continuous && this.wantListening) {
        setTimeout(() => {
          if (this.wantListening && !this.listening) this.#begin();
        }, Math.max(this.restartDelay || 0, rec._netFail ? Math.min(15000, 1500 * 2 ** Math.min(4, (this._netFails || 1) - 1)) : 600));
      } else this.wantListening = false;
    };
    try {
      rec.start();
    } catch (err) {
      this.wantListening = false;
      this.emit('error', { code: 'START', message: 'Não foi possível iniciar o microfone.' });
    }
  }

  stopListening() {
    this.wantListening = false;
    clearTimeout(this.wakeTimer);
    this.earlyWake = false;
    try {
      this.rec?.stop();
    } catch {
      /* ignora */
    }
  }
}

/** Palavras "de conteúdo" de uma frase (sem acento, minúsculas, sem palavras curtas). */
function wordsOf(text) {
  return String(text || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter((w) => w.length > 2);
}
