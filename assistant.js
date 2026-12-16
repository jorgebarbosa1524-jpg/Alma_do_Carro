/**
 * Assistente BOLT: orquestra conversa, personalidade, IA (backend), respostas locais, voz e
 * o estado do mascote. Desligar o assistente NÃO afeta monitoramento OBD2 nem alertas locais.
 */
import { Emitter } from './events.js';
import { uid } from './utils.js';
import { answerLocally } from './assistant-local.js';
import { buildAiContext } from './ai-service.js';
import { matchNav } from './nav-service.js';
import { matchReport } from './report.js';
import { matchMusic } from './media-player.js';
import { matchCheck } from './voice-checkup.js';
import { isSoulTone, soulReply, soulFallback, buildSoulPrompt, cleanReply, telemetryText, liveValues, getBrain, resetBrain, feelReply } from './alma-soul.js';

export const PERSONALITIES = {
  imponente: { label: 'Imponente', hint: 'Grave, solene e leal, como a alma de um robô gigante.' },
  debochado: { label: 'Debochado', hint: 'Bem-humorado e irônico, mas leal e carinhoso.' },
  friendly: { label: 'Amigável', hint: 'Caloroso, claro e encorajador.' },
  professional: { label: 'Profissional', hint: 'Objetivo, técnico e direto.' },
  fun: { label: 'Divertido', hint: 'Leve e bem-humorado, sem exageros.' },
};

export const LEVELS = {
  minimal: { label: 'Mínimo', hint: 'Fala só alertas críticos e responde de forma curtíssima.' },
  balanced: { label: 'Equilibrado', hint: 'Alertas de atenção e críticos; respostas curtas.' },
  detailed: { label: 'Detalhado', hint: 'Todos os alertas e respostas explicativas.' },
};

const LEVEL_RANK = { info: 1, attention: 2, critical: 3 };
const MIN_RANK = { minimal: 3, balanced: 2, detailed: 1 };
const MAX_KEEP = 60;

const normCmd = (t) => String(t || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();

/** Comandos de voz que controlam o próprio app (e não são perguntas para a IA). */
export function matchCommand(text) {
  const t = normCmd(text);
  if (/\b(sair|saia|desligar|desliga|fechar|fecha|tirar|tira|encerrar|encerra)\b.*\b(modo|tela) (de )?(espera|descanso)\b|\b(modo|tela) (de )?(espera|descanso)\b.*\b(sair|desligar|desliga|fechar|fecha)\b|\b(mostrar|mostra|abrir|abre|volta|voltar) (o |pro |para o )?painel\b|\btela normal\b|\bsair do protetor/.test(t)) return 'wake';
  if (/\b(modo|tela) (de )?(espera|descanso)\b|\bprotetor de tela\b|\bentrar em espera\b|\bso a cara\b/.test(t)) return 'standby';
  return null;
}

export class Assistant extends Emitter {
  /**
   * @param {{settings:any, ai:any, voice:any, connectivity:any, db:any, getContext:()=>any}} deps
   * getContext devolve { engine, vehicle, alerts, dtcs, maintenance, trip, obdLabel, simulated }
   */
  constructor({ settings, ai, voice, connectivity, db, getContext }) {
    super();
    this.settings = settings;
    this.ai = ai;
    this.voice = voice;
    this.connectivity = connectivity;
    this.db = db;
    this.getContext = getContext;
    this.messages = [];
    this.transient = null; // listening | thinking | speaking
    this.mood = 'normal'; // normal | attention | alert
    this.emotion = 'neutro'; // uma de EMOTIONS (aparece no rosto do mascote)
    this._lastAutoSpeech = 0;
    this.busy = false;
    this.awake = false; // motor ligado e com dados: a alma desperta
    this.brainOff = false;

    voice.on('wake', ({ command }) => {
      if (!command && this.enabled) {
        voice.arm(10000);
        if (voice.convo) {
          // Conversa ligada: o microfone já está aberto e qualquer frase vale. Responder "Pode falar"
          // em voz fechava o microfone durante a fala — na multimídia (voz lenta para sair) a pergunta
          // dita logo em seguida se perdia. Agora o aviso é só na tela e o microfone segue ouvindo.
          this.#push('assistant', this.#ackLine(), { local: true, auto: true, soul: true });
          this.#pulse(1200);
          voice.emit?.('diag', 'chamado: aviso só na tela, microfone continua aberto');
        } else this.say(this.#ackLine(), { auto: false });
      }
    });
    voice.on('listening', (on) => this.#setTransient(on ? 'listening' : this.busy ? 'thinking' : voice.speaking ? 'speaking' : null));
    voice.on('speaking', (on) => this.#setTransient(on ? 'speaking' : this.busy ? 'thinking' : null));
    voice.on('result', ({ text, final }) => {
      if (!final || !this.enabled) return;
      // Jeep (2.9.8): o mapa pegou esta frase para ditar o endereço; o Bolt não responde a ela.
      if (this.voiceCapture) { this.voiceCapture = null; return; }
      this.send(text, { via: 'voice' });
    });
  }

  get enabled() {
    return !!this.settings.get('assistant.enabled', true);
  }
  get name() {
    return this.settings.get('assistant.name', 'Bolt') || 'Bolt';
  }
  get driver() {
    return String(this.settings.get('driver.name', '') || '').trim();
  }
  get tone() {
    return this.settings.get('assistant.personality', 'imponente');
  }
  /** Resposta curta e imediata quando alguém chama o nome ("Bolt", "Bolt, tá na escuta?"). */
  #ackLine() {
    const d = this.driver;
    if (this.tone === 'imponente') return d ? `Presente, ${d}. Pode falar.` : 'Presente. Pode falar.';
    if (this.tone === 'debochado') return d ? `Opa, ${d}! Pode falar.` : 'Opa! Pode falar.';
    return d ? `Oi, ${d}. Pode falar.` : 'Oi, pode falar.';
  }

  /** Sentimento passageiro do carro (rosto do assistente). Volta ao neutro sozinho. */
  /**
   * Emoção temporária do mascote (volta sozinha ao neutro). Só aceita os estados de EMOTIONS:
   * nada que venha da IA vira comando, só expressão no rosto.
   */
  feel(emotion, ms = 9000) {
    const e = EMOTIONS.includes(emotion) ? emotion : 'neutro';
    clearTimeout(this._feelT);
    if (this.emotion !== e) { this.emotion = e; this.emit('emotion', e); }
    if (e !== 'neutro') this._feelT = setTimeout(() => { this.emotion = 'neutro'; this.emit('emotion', 'neutro'); }, ms);
  }

  get state() {
    return this.transient || (this.mood !== 'normal' ? this.mood : this.awake ? 'normal' : 'sleeping');
  }

  /** A alma desperta quando o motor liga (dados válidos de rotação) e dorme quando desliga. */
  setAwake(on) {
    if (this.awake === !!on) return;
    this.awake = !!on;
    this.emit('state', this.state);
  }

  /**
   * Fala por iniciativa própria (reações automáticas, lembretes, resumo do dia).
   * Sempre aparece na conversa (visual). Se é FALADA depende de "Falas automáticas":
   *  - normal:    fala tudo (como antes);
   *  - moderado:  só alertas e avisos importantes, com no mínimo 2 min entre falas automáticas (padrão);
   *  - alertas:   só alertas do carro;
   *  - silencio:  não fala nada sozinho (os alertas continuam aparecendo na tela).
   * kind: 'alert' (bateria, temperatura, combustível, falha nova), 'important' (pausa na viagem longa),
   *       'summary' (resumo do dia) ou o nome do acontecimento ('start', 'stop', 'warm'...).
   */
  say(text, { auto = true, kind = 'event' } = {}) {
    if (!this.enabled || !text) return false;
    this.#push('assistant', text, { local: true, auto, soul: true });
    this.#persist().catch(() => {});
    if (!auto || this.autoSpeechAllowed(kind)) {
      if (auto) this._lastAutoSpeech = Date.now();
      this.#speak(text);
    } else this.#pulse(1200);
    return true;
  }

  /** As falas automáticas podem sair agora? (nível escolhido + intervalo mínimo) */
  autoSpeechAllowed(kind = 'event', now = Date.now()) {
    const lvl = this.settings.get('assistant.autoSpeech', 'moderado');
    if (lvl === 'silencio') return false;
    const isAlert = kind === 'alert' || kind === 'critical';
    if (lvl === 'alertas') return isAlert;
    if (lvl === 'moderado') {
      if (kind === 'critical') return true;
      if (!isAlert && kind !== 'important' && kind !== 'summary') return false;
      return now - this._lastAutoSpeech >= 120000 || isAlert && now - this._lastAutoSpeech >= 30000;
    }
    return true;
  }

  #speak(text) {
    const spoke = this.settings.get('assistant.voiceEnabled', true) && this.voice.speak(text);
    if (!spoke) this.#pulse(Math.max(1500, text.length * 70));
  }

  /** Mantém o mascote "falando" por um tempo quando a síntese de voz não está disponível. */
  #pulse(ms) {
    clearTimeout(this._pulseT);
    this.#setTransient('speaking');
    this._pulseT = setTimeout(() => { if (!this.voice.speaking) this.#setTransient(this.busy ? 'thinking' : null); }, ms);
  }

  #setTransient(s) {
    if (this.transient === s) return;
    this.transient = s;
    this.emit('state', this.state);
  }

  /** Atualiza o humor do mascote conforme os alertas ativos (independe da IA). */
  setMoodFromAlerts(alerts) {
    const top = alerts.reduce((m, a) => Math.max(m, LEVEL_RANK[a.level] || 0), 0);
    const mood = top >= 3 ? 'alert' : top === 2 ? 'attention' : 'normal';
    if (mood !== this.mood) {
      this.mood = mood;
      this.emit('state', this.state);
    }
  }

  async load() {
    const row = await this.db.get('assistant', 'conversation');
    this.messages = row?.messages || [];
    this.emit('messages', this.messages);
  }

  async #persist() {
    const trimmed = this.messages.slice(-MAX_KEEP);
    this.messages = trimmed;
    await this.db.put('assistant', { id: 'conversation', messages: trimmed, updatedAt: Date.now() });
  }

  async clearHistory() {
    this.messages = [];
    await this.#persist();
    this.emit('messages', this.messages);
  }

  #push(role, text, extra = {}) {
    const m = { id: uid('msg'), role, text, ts: Date.now(), ...extra };
    this.messages.push(m);
    this.emit('messages', this.messages);
    return m;
  }

  /** Decide se um alerta deve ser anunciado por voz conforme o nível de comunicação. */
  shouldAnnounce(alert) {
    if (!this.enabled || !this.settings.get('assistant.announceAlerts', true)) return false;
    if (!this.settings.get('assistant.voiceEnabled', true)) return false;
    const level = this.settings.get('assistant.level', 'balanced');
    return (LEVEL_RANK[alert.level] || 0) >= (MIN_RANK[level] || 2);
  }

  announceAlert(alert) {
    // falas automáticas silenciadas: o alerta continua na tela, só não é falado
    const lvl = this.settings.get('assistant.autoSpeech', 'moderado');
    if (lvl === 'silencio') return false;
    // com a personalidade da alma ligada, ela mesma comenta temperatura, bateria, combustível e rotação
    if (isSoulTone(this.tone) && this.settings.get('assistant.autoComment', true) && ['coolantTemp', 'batteryVoltage', 'fuelLevel', 'rpm'].includes(alert.paramId)) return false;
    if (!this.shouldAnnounce(alert)) return false;
    const sim = alert.simulated ? 'Simulação. ' : '';
    return this.voice.speak(`${sim}${alert.title}. ${this.settings.get('assistant.level') === 'detailed' ? alert.message : ''}`.trim());
  }

  /** Envia uma pergunta. Usa a IA quando possível e cai para resposta local de forma transparente. */
  async send(text, { via = 'text' } = {}) {
    const q = String(text || '').trim();
    if (!q || !this.enabled) return null;
    // Interrupção explícita ("Bolt, para", "chega", "cancela"): para de falar e larga a pergunta em andamento.
    if (STOP_RE.test(q)) {
      this.#cancelSession('stop');
      this.voice.hold?.(false);
      this.voice.cancelSpeech?.();
      this.busy = false;
      this.#setTransient(null);
      return { text: '', local: true, stopped: true };
    }
    // Fala incidental pela voz enquanto ele ainda pensa (uma ou duas palavras soltas, ruído, rádio):
    // ignora em vez de derrubar a resposta que está chegando.
    if (via === 'voice' && this._session && wordCount(q) < 3 && !matchCommand(q)) { this.voice.emit?.('diag', 'ignorado (ainda pensando): "' + q + '"'); return null; }
    this.#push('user', q, { via });
    const cmd = matchCommand(q);
    if (cmd) {
      const text = cmd === 'standby' ? 'Modo espera ligado. É só chamar meu nome.' : 'Certo, voltando ao painel.';
      this.#push('assistant', text, { local: true, soul: true });
      await this.#persist();
      this.emit('command', { name: cmd });
      if (cmd === 'standby') this.#speak(text);
      return { text, local: true };
    }
    // Música e rádio: "abre o rádio", "toca Damares", "pausa", "próxima" (na hora, sem IA).
    const mq = this.music ? matchMusic(q) : null;
    if (mq) {
      let t;
      try { t = await this.music(mq); } catch { t = 'Não consegui mexer na música agora.'; }
      this.#push('assistant', t, { local: true, soul: true });
      await this.#persist();
      if (!['pausar', 'proxima', 'anterior', 'tocar'].includes(mq.acao)) this.#speak(t);
      return { text: t, local: true };
    }
    // Relatório: "como foi o dia", "compara com ontem", "quanto rodei essa semana".
    const rq = this.report ? matchReport(q) : null;
    if (rq) {
      let t;
      try { t = await this.report(rq); } catch { t = 'Não consegui montar o relatório agora.'; }
      this.#push('assistant', t, { local: true, soul: true });
      await this.#persist();
      this.#speak(t);
      return { text: t, local: true };
    }
    // Navegação: "me leva para…", "abre no Waze para…", "cancela a rota", "quanto falta".
    const nv = this.navigate ? matchNav(q) : null;
    if (nv) {
      this.busy = true;
      this.#setTransient('thinking');
      if (nv.kind === 'go') this.#speak(nv.app === 'waze' ? `Procurando ${nv.dest} para o Waze.` : `Procurando ${nv.dest}.`);
      let t;
      try { t = await this.navigate(nv); } catch (e) { t = e?.message || 'Não consegui abrir a navegação.'; } finally { this.busy = false; }
      this.#push('assistant', t, { local: true, soul: true });
      this.#setTransient(null);
      await this.#persist();
      // a própria rota já fala o resumo; aqui só fala o que não for repetido
      if (!(nv.kind === 'go' && nv.app !== 'waze' && /pronta\.$/.test(t))) this.#speak(t);
      return { text: t, local: true };
    }
    // Checagens pelo OBD2 ("faz uma checagem", "tem alguma falha?", "checa a bateria"...).
    // Com o Claude online, as checagens (e apagar códigos) passam por ele: ele usa as ferramentas,
    // analisa o resultado e diz o que fazer. Sem ele, a checagem local de sempre.
    const ckClaude = !!this.ai.claudeKey && this.connectivity.online;
    const ck = this.checkup && !ckClaude ? matchCheck(q) : null;
    if (ck) {
      this.busy = true;
      this.#setTransient('thinking');
      if (!['menu', 'apagar', 'adaptador'].includes(ck)) this.#speak(this.tone === 'debochado' ? 'Deixa comigo, vou dar uma olhada.' : 'Iniciando a verificação. Um momento.');
      let r;
      try {
        r = await this.checkup(ck, { tone: this.tone, driver: this.driver });
      } catch (e) {
        r = { spoken: `Não consegui terminar a verificação: ${e?.message || 'erro desconhecido'}.`, report: null, emotion: 'triste' };
      } finally {
        this.busy = false;
      }
      this.#push('assistant', r.report || r.spoken, { local: true, soul: true });
      this.#setTransient(null);
      await this.#persist();
      if (r.emotion) this.feel(r.emotion, 14000);
      this.#speak(r.spoken);
      return { text: r.report || r.spoken, local: true };
    }
    // Elogio, xingamento, "tô triste", "como você está?": responde com sentimento, na hora.
    const feelCtx = this.getContext();
    // Com o Claude online, a conversa (inclusive sentimentos) fica com ele; a emoção do rosto continua.
    const claudeOn = !!this.ai.claudeKey && this.connectivity.online;
    const fr = feelReply(q, { tone: this.tone, driver: this.driver, hasAlerts: (feelCtx.alerts || []).length > 0 });
    if (fr && claudeOn) { if (fr.emotion) this.feel(fr.emotion); }
    else
    if (fr) {
      this.#push('assistant', fr.text, { local: true, soul: true });
      await this.#persist();
      this.feel(fr.emotion, 12000);
      this.#speak(fr.text);
      return { text: fr.text, local: true };
    }
    // Sessão própria desta pergunta: uma pergunta nova e legítima substitui a anterior, e a resposta
    // antiga nunca aparece depois da mais nova.
    const session = this.#newSession();
    // microfone fechado do começo da resposta até a última frase (sem ouvir a própria voz)
    this.voice.hold?.(true);
    this.busy = true;
    this.#setTransient('thinking');
    const ctx = this.getContext();
    // trava de segurança: nenhuma pergunta fica "pensando" para sempre (multimídia lenta, rede caindo)
    const guard = setTimeout(() => {
      if (this._session !== session) return;
      this.#cancelSession('timeout');
      this.busy = false;
      this.voice.hold?.(false);
      this.#setTransient(null);
    }, 70000);
    const tAsk = Date.now();
    this.voice.emit?.('diag', 'pensando: "' + q + '"');
    let reply;
    try {
      reply = await this.#answer(q, ctx, session);
      this.voice.emit?.('diag', session.canceled ? 'pergunta cancelada (' + (session.why || '?') + ')' : (reply?.text ? 'resposta em ' + (Date.now() - tAsk) + ' ms' : 'sem resposta (' + (Date.now() - tAsk) + ' ms)'));
    } finally {
      clearTimeout(guard);
      if (this._session === session) { this.busy = false; this._session = null; }
      // deu erro antes de responder: não deixa o microfone preso
      if (!reply && !session.canceled) this.voice.hold?.(false);
    }
    if (session.canceled) {
      if (session.why === 'timeout') {
        const t = 'Demorei demais para responder. Pode repetir?';
        this.#push('assistant', t, { local: true });
        await this.#persist();
        this.#speak(t);
      }
      return null;
    }
    this.#push('assistant', reply.text, { local: !!reply.local, provider: reply.provider });
    this.#setTransient(null);
    await this.#persist();
    if (session.speaker?.started) session.speaker.finish();
    else this.#speak(reply.text.replace(/\(IA indisponível[^)]*\)/, ''));
    // libera o microfone só depois da última frase (voice.hold espera a fala acabar)
    this.voice.hold?.(false);
    return reply;
  }

  #newSession() {
    this.#cancelSession('replaced');
    const s = { id: (this._sid = (this._sid || 0) + 1), ctl: new AbortController(), canceled: false, speaker: null };
    this._session = s;
    return s;
  }

  #cancelSession(why) {
    const s = this._session;
    if (!s) return;
    if (why === 'stop') this.voice.hold?.(false);
    s.canceled = true;
    s.why = why;
    try { s.ctl.abort(); } catch { /* ignora */ }
    s.speaker?.cancel();
    this._session = null;
    this.emit('canceled', { id: s.id, why });
  }

  /** Cancela a pergunta em andamento (botão de parar). */
  stop() {
    this.#cancelSession('stop');
    this.voice.cancelSpeech?.();
    this.busy = false;
    this.#setTransient(null);
  }

  #soulCtx(ctx) {
    return {
      tone: this.tone,
      name: this.name,
      driver: this.driver,
      vehicleName: ctx.vehicle ? `${ctx.vehicle.tech.make} ${ctx.vehicle.tech.model}`.trim() : 'carro',
      T: liveValues(ctx.engine),
    };
  }

  /** Ordem: IA do Claude (quando o app roda no Claude) → IA do backend → respostas locais. */
  async #answer(q, ctx, session = null) {
    const soul = isSoulTone(this.tone);
    const sc = this.#soulCtx(ctx);
    if (soul && !this.brainOff) {
      const brain = await getBrain();
      if (brain) {
        try {
          const history = this.messages.filter((m) => (m.role === 'user' || m.role === 'assistant') && !m.error).slice(-9, -1).map((m) => ({ role: m.role, text: m.text }));
          const share = this.settings.get('ai.shareDriverName', true);
          const prompt = buildSoulPrompt({
            tone: sc.tone, name: sc.name, driver: share ? sc.driver : '', vehicleName: sc.vehicleName, history, question: q,
            teleText: telemetryText(sc.T, { dtcs: ctx.dtcs, alerts: ctx.alerts, simulated: ctx.simulated }),
          });
          const r = await brain(prompt, { modelTier: 'quick', cache: false });
          const text = cleanReply(r && r.text, sc.name);
          if (text) return { text, local: false, provider: 'Claude' };
        } catch (err) {
          if (err && err.code === 'not_granted') { this.brainOff = true; resetBrain(); }
        }
      }
    }
    const claude = !!this.ai.claudeKey;
    const useAi = this.connectivity.online && (claude || this.ai.geminiKey || (this.ai.baseUrl && this.ai.health.ai !== false));
    if (useAi) {
      // Com o Claude, tudo passa pela inteligência dele (com os dados do carro no contexto).
      // Com o Gemini, perguntas do carro que o Bolt já sabe saem na hora, sem esperar a internet.
      const quick = claude ? null : this.#localIfKnown(q, ctx, soul, sc);
      if (quick) return quick;
      // Fala em streaming: cada frase completa vai para a fila de voz assim que chega.
      const speaker = claude && this.settings.get('assistant.voiceEnabled', true) ? new SentenceSpeaker(this.voice) : null;
      // a resposta do Claude começa com a emoção entre colchetes ([[alegre]]): sai do texto falado
      const tag = new EmotionTag((e) => this.feel(e, 10000));
      if (session) session.speaker = speaker;
      // Se nada chegar em ~2 s, uma frase curta de espera, com a voz do aparelho (sem internet), uma vez só.
      const waitT = setTimeout(() => {
        if (!this.busy || session?.canceled || speaker?.started || this.voice.busySpeaking) return;
        this.voice.speak(this.tone === 'debochado' ? 'Peraí, deixa eu pensar.' : 'Um instante.', { interrupt: false, noExt: true });
      }, 2000);
      try {
        const n = claude ? 10 : 10;
        const history = this.messages.filter((m) => (m.role === 'user' || m.role === 'assistant') && !m.error && !/^\(IA indisponível/.test(m.text || '')).slice(-n)
          // mensagens antigas encurtadas: menos tokens, a última pergunta vai inteira
          .map((m, i, arr) => ({ role: m.role, content: i < arr.length - 2 ? String(m.text).slice(0, 500) : m.text }));
        const res = await this.ai.ask({
          messages: history,
          tools: claude ? this.toolbox || [] : undefined,
          memory: claude ? this.settings.get('ai.memory', []) || [] : undefined,
          extra: claude && this.extraContext ? this.extraContext() : undefined,
          context: buildAiContext({ settings: this.settings, engine: ctx.engine, vehicle: ctx.vehicle, alerts: ctx.alerts, dtcs: ctx.dtcs, maintenance: ctx.maintenance }),
          persona: { name: this.name, personality: this.tone, level: this.settings.get('assistant.level', 'balanced'), driver: this.settings.get('ai.shareDriverName', true) ? this.driver : '' },
        }, {
          signal: session?.ctl.signal,
          onText: (t) => {
            if (session?.canceled) return;
            const clean = tag.push(t);
            if (!clean || !speaker) return;
            if (!speaker.started) this.#setTransient('speaking');
            speaker.push(clean);
          },
        });
        this.#aiDiag(null);
        const { emotion, text } = splitEmotion(res.reply);
        if (emotion) this.feel(emotion, 10000);
        else if (tag.emotion) this.feel(tag.emotion, 10000);
        return { text, local: false, provider: res.provider, emotion: emotion || tag.emotion };
      } catch (err) {
        if (session?.canceled || err?.code === 'CANCELED') return { text: '', local: true, canceled: true };
        this.#aiDiag(err);
        // já falou parte da resposta: termina o que chegou, sem emendar resposta local
        if (speaker?.started) return { text: `${speaker.text.trim()}…`, local: false, provider: 'Claude' };
        const local = this.#local(q, ctx, soul, sc);
        return { ...local, text: `${local.text}\n\n(IA indisponível: ${err.message} Resposta local.)`, fallbackReason: err.code };
      } finally {
        clearTimeout(waitT);
      }
    }
    return this.#local(q, ctx, soul, sc);
  }

  /** Diagnóstico de voz: quanto foi enviado à inteligência, quanto ela demorou e, se falhou, por quê. */
  #aiDiag(err) {
    try {
      const st = this.ai.lastStats || {};
      const kb = st.bytes ? (st.bytes / 1024).toFixed(1) + ' KB enviados' : '';
      const parts = [kb, st.server != null ? 'servidor em ' + st.server + ' ms' : '', st.first != null ? '1ª palavra em ' + st.first + ' ms' : '', st.rounds > 1 ? st.rounds + ' rodadas (ferramentas)' : '', st.plainRetry ? 'repetiu sem streaming' : st.stream === false ? 'sem streaming' : ''].filter(Boolean).join(', ');
      const msg = err ? 'IA falhou (' + (err.code || '?') + '): ' + err.message + (st.detail ? ' [' + st.detail + ']' : '') + (parts ? ' — ' + parts : '') : 'IA: ' + (st.model || '') + ' — ' + parts;
      this.voice.emit?.('diag', msg);
    } catch { /* ignora */ }
  }

  #localIfKnown(q, ctx, soul, sc) {
    try {
      const r = answerLocally(q, this.#localCtx(ctx));
      if (r && !r.unhandled) {
        if (soul) { const t = soulReply(q, sc); if (t) return { text: t, local: true }; }
        return r;
      }
    } catch { /* segue para a IA */ }
    return null;
  }

  #local(q, ctx, soul, sc) {
    if (soul) {
      const t = soulReply(q, sc);
      if (t) return { text: t, local: true };
    }
    const r = answerLocally(q, this.#localCtx(ctx));
    if (soul && r.unhandled) return { text: soulFallback(sc), local: true };
    return r;
  }

  #localCtx(ctx) {
    return {
      engine: ctx.engine,
      alerts: ctx.alerts,
      dtcs: ctx.dtcs,
      maintenance: ctx.maintenance,
      trip: ctx.trip,
      obdLabel: ctx.obdLabel,
      personality: this.settings.get('assistant.personality', 'friendly'),
      internet: this.connectivity.online,
      simulated: ctx.simulated,
    };
  }
}

/** "Bolt, para", "chega", "cancela", "silêncio", "fica quieto"... */
const STOP_RE = /^(?:(?:ei|oi|ô|o)\s+)?(?:bolt[,!.]?\s+)?(?:para|pare|parar|chega|cancela|cancelar|cancele|sil[eê]ncio|fica quieto|fique quieto|cala a boca|cala boca|esquece|deixa pra l[aá]|stop)[.!]*$/i;

function wordCount(t) {
  return String(t).trim().split(/\s+/).filter(Boolean).length;
}

/**
 * Junta os pedaços de texto do streaming em frases e manda cada frase para a fila de voz.
 * A primeira frase sai assim que termina (ou com ~90 letras numa vírgula), para a voz começar cedo.
 */
export class SentenceSpeaker {
  constructor(voice) {
    this.voice = voice;
    this.buf = '';
    this.text = '';
    this.started = false;
    this.done = false;
    this.count = 0;
  }

  push(t) {
    if (this.done) return;
    this.text += t;
    this.buf += t;
    for (;;) {
      const m = /[.!?…]+["')]*\s+/.exec(this.buf) || (this.count === 0 && this.buf.length > 90 ? /[,;:]\s+/.exec(this.buf.slice(60)) : null);
      if (!m) break;
      const end = m.index + m[0].length + (m.input === this.buf ? 0 : 60);
      const sentence = this.buf.slice(0, end).trim();
      this.buf = this.buf.slice(end);
      this.#say(sentence);
    }
    if (this.buf.length > 260) { this.#say(this.buf.trim()); this.buf = ''; }
  }

  #say(t) {
    const clean = t.replace(/[*_#`]/g, '').trim();
    if (!clean) return;
    this.count++;
    if (!this.started) {
      this.started = true;
      // a primeira frase não corta o "um instante" que talvez esteja tocando: entra logo depois
      this.voice.enqueue(clean);
    } else this.voice.enqueue(clean);
  }

  finish() {
    if (this.done) return;
    this.done = true;
    if (this.buf.trim()) this.#say(this.buf.trim());
    this.buf = '';
  }

  cancel() {
    this.done = true;
    this.buf = '';
    if (this.started) this.voice.cancelSpeech?.();
  }
}

/** Emoções que o mascote sabe mostrar. Qualquer outra coisa vira "neutro". */
export const EMOTIONS = ['neutro', 'alegre', 'triste', 'bravo', 'preocupado', 'surpreso', 'animado', 'sonolento'];

const TAG_RE = /^\s*\[\[\s*([a-z_çãéêíóú-]+)\s*\]\]\s*/i;

/** Separa "[[alegre]] texto" em { emotion: 'alegre', text: 'texto' } (emoção validada). */
export function splitEmotion(reply = '') {
  const m = TAG_RE.exec(String(reply));
  if (!m) return { emotion: null, text: String(reply) };
  const e = m[1].toLowerCase();
  return { emotion: EMOTIONS.includes(e) ? e : null, text: String(reply).slice(m[0].length) };
}

/**
 * No streaming, segura os primeiros caracteres até saber se a resposta começa com "[[emoção]]".
 * Devolve o texto limpo para falar; a emoção vai para onEmotion assim que é reconhecida.
 */
export class EmotionTag {
  constructor(onEmotion) {
    this.onEmotion = onEmotion;
    this.head = '';
    this.done = false;
    this.emotion = null;
  }

  push(t) {
    if (this.done) return t;
    this.head += t;
    const trimmed = this.head.replace(/^\s+/, '');
    if (!trimmed) return '';
    if (!trimmed.startsWith('[')) { this.done = true; return this.head; }
    const m = TAG_RE.exec(this.head);
    if (m) {
      this.done = true;
      const e = m[1].toLowerCase();
      if (EMOTIONS.includes(e)) { this.emotion = e; try { this.onEmotion?.(e); } catch { /* ignora */ } }
      return this.head.slice(m[0].length);
    }
    if (this.head.length > 24 || /\]\]/.test(this.head)) { this.done = true; return this.head; }
    return '';
  }
}
