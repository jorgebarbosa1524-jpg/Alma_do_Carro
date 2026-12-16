/** ALMA DO CARRO — ponto de entrada: monta serviços, rotas, cabeçalho, navegação, a alma do carro e a janela do assistente. */
import { APP } from './config.js';
import { detectPlatform } from './platform.js';
import { createDatabase } from './database.js';
import { Settings } from './settings.js';
import { VehicleDataEngine } from './vehicle-engine.js';
import { ObdManager } from './obd-manager.js';
import { VehicleSimulator } from './vehicle-simulator.js';
import { DataSourceController } from './data-source.js';
import { Connectivity } from './connectivity.js';
import { AlertEngine } from './alerts.js';
import { Garage, currentOdometer } from './garage.js';
import { TripRecorder } from './trips.js';
import { GeoTracker } from './geo.js';
import { MaintenanceService } from './maintenance.js';
import { DiagnosticsService } from './diagnostics.js';
import { AiService } from './ai-service.js';
import { NavService } from './nav-service.js';
import { RoadAlerts } from './road-alerts.js';
import { createMediaPlayer } from './media-player.js';
import { mountMap } from './view-map.js';
import { VoiceService } from './voice.js';
import { Assistant } from './assistant.js';
import { NAV_ITEMS } from './icons.js';
import { h, ic, iconButton, badge, modal, toast, clear, quitButton } from './ui.js';
import { createMascot, setMascotAvatar, setMascotEmotion } from './mascot.js';
import { configureCarLife } from './car-life.js';
import { runCheck } from './voice-checkup.js';
import { carFaceFor } from './vehicle-catalog.js';
import { mountDashboard } from './view-dashboard.js';
import { mountGarage } from './view-garage.js';
import { mountReport } from './view-report.js';
import { matchReport, summarize, speakDay, speakCompare, periodSummary, daysAgo, dayKey } from './report.js';
import { mountDiagnostics } from './view-diagnostics.js';
import { mountMaintenance } from './view-maintenance.js';
import { mountSettings } from './view-settings.js';
import { createAssistantWidget } from './view-assistant.js';
import { openObdDialog } from './obd-dialog.js';
import { SoulEvents } from './alma-soul.js';
import { StandbyMode } from './standby.js';

const ROUTES = {
  panel: mountDashboard,
  map: mountMap,
  garage: mountGarage,
  trips: mountReport,
  diagnostics: mountDiagnostics,
  maintenance: mountMaintenance,
  settings: mountSettings,
};
const TITLES = { panel: 'Painel', map: 'Mapa', garage: 'Garagem', trips: 'Relatório', diagnostics: 'Diagnóstico', maintenance: 'Manutenção', settings: 'Configurações' };

const safe = (fn) => { try { return fn(); } catch { return undefined; } };

async function boot() {
  const platform = detectPlatform(window);
  const { db, volatile } = await bootDb();
  const settings = new Settings(db);
  await settings.load();
  // 1.8.0: o microfone deixa de ficar ouvindo sozinho (cortava o Spotify na multimídia).
  // Agora ele só liga pelo botão. Quem quiser a escuta pelo nome pode religar nas Configurações.
  // 2.2.3: "sempre ouvindo pelo nome" removido (reiniciava o microfone sem parar).
  if (settings.get('assistant.listenMode', 'tap') !== 'tap') settings.set('assistant.listenMode', 'tap');
  if (!settings.get('assistant.convoMigrated2', false)) {
    settings.set('assistant.convoMinutes', 1); // microfone ligado desliga após 1 min sem conversa (menos "plim")
    settings.set('assistant.convoMigrated2', true);
  }
  if (!settings.get('assistant.micButtonMigrated', false)) {
    settings.set('assistant.listenMode', 'tap');
    settings.set('assistant.micButtonMigrated', true);
  }

  const engine = new VehicleDataEngine();
  const profile = factoryProfile(window);
  const obd = new ObdManager({ settings, sessionOptions: obdSessionOptions(profile) });
  const sim = new VehicleSimulator();
  const ds = new DataSourceController({ engine, obd, sim });
  const connectivity = new Connectivity(window);
  const garage = new Garage({ db });
  await garage.load();
  await seedGarage(db, garage, settings, profile);
  // Rosto do assistente: "carro falante" (foto do carro) ou robozinho.
  const syncAvatar = () => {
    const v = garage.active();
    const cf = v ? carFaceFor(v) : null;
    setMascotAvatar({ style: settings.get('assistant.avatar', 'carro') || 'carro', file: cf?.file || null, face: cf?.face || null });
  };
  syncAvatar();
  garage.on('change', syncAvatar);
  settings.on('change', (p) => { if (String(p || '').startsWith('assistant.avatar') || p === 'assistant') syncAvatar(); });
  const geo = GeoTracker.isSupported(window) ? new GeoTracker(window) : null;
  const getSetting = (p, d) => settings.get(p, d);
  const getVehicle = () => garage.active();
  const trips = new TripRecorder({ engine, db, getSetting, getVehicle, geo });
  // Jornada: só resposta real do OBD2 conta como comunicação válida (não basta o Bluetooth "ligado").
  trips.obdLastData = () => (obd.isReady ? obd.info.lastDataTs : null);
  // Hodômetro real (PID 01 A6) só se o carro declarar suporte; senão a distância vem da velocidade.
  trips.readOdometer = () => (obd.isReady && obd.hasOdometer ? obd.readOdometerKm() : null);
  // Relógio monotônico do Android para o prazo de 12 min (mudar a hora do celular não afeta).
  trips.nativeSinceValid = () => {
    const A = window.AlmaAndroid;
    if (!A || typeof A.obdSinceValidMs !== 'function') return null;
    const v = Number(A.obdSinceValidMs());
    return Number.isFinite(v) && v >= 0 ? v : null;
  };
  await trips.recover();
  const diag = new DiagnosticsService({ db, getSource: () => ds.diagnosticSource(), getVehicle, engine });
  const alerts = new AlertEngine({ engine, getVehicle, getSetting });
  const ai = new AiService({ getSetting });
  const voice = new VoiceService({ getSetting });
  // Diagnóstico de voz (Configurações → Assistente): mostra cada passo da escuta na tela, para testes.
  const syncVoiceDiag = () => { try { window.__almaDiagOn = !!settings.get('debug.voiceDiag', false); } catch { /* ignora */ } };
  syncVoiceDiag();
  settings.on('change', (p) => { if (String(p || '').startsWith('debug')) syncVoiceDiag(); });
  voice.on('diag', (m) => { try { window.__almaNative?.diag?.(m); } catch { /* ignora */ } });
  voice.on('ttserror', (e) => { try { window.__almaNative?.diag?.('erro da fala: ' + e); } catch { /* ignora */ } });

  const tickers = new Set();
  let odoCache = null;
  const ctx = {
    platform, volatile, db, settings, engine, obd, sim, ds, connectivity, garage, trips, diag, alerts, ai, voice, geo,
    onTick(fn) { tickers.add(fn); return () => tickers.delete(fn); },
    odometer: () => odoCache ?? garage.active()?.odometerKm ?? null,
    currentDtcs() {
      const last = diag.last;
      const src = ds.diagnosticSource();
      if (!last || !src || last.origin !== src.origin || last.vehicleId !== (getVehicle()?.id ?? null)) return [];
      return last.entries.filter((e) => ['current', 'pending', 'permanent'].includes(e.status));
    },
    motionLocked() {
      if (!settings.get('safety.motionLock', true)) return false;
      const v = engine.value('speed');
      return v != null && v > settings.get('safety.lockSpeedKmh', 8);
    },
    navigate(route) { location.hash = `#/${route}`; },
    setNavActive: null,
    openObdDialog: () => openObdDialog(ctx),
    openAlertsPanel: () => openAlertsPanel(ctx),
    async reloadAll() {
      await settings.load();
      await garage.load();
      await assistant.load();
      applyAppearance();
      route();
    },
    async wipeAll() {
      for (const s of ['vehicles', 'trips', 'dtcHistory', 'services', 'schedule', 'alerts', 'assistant', 'settings', 'kv']) await db.clear(s);
      location.hash = '#/panel';
      location.reload();
    },
  };
  ctx.maint = new MaintenanceService({ db, getVehicle, getOdometer: () => ctx.odometer(), getSetting });

  const assistant = new Assistant({
    settings, ai, voice, connectivity, db,
    getContext: () => ({ engine, vehicle: getVehicle(), alerts: alerts.list(), dtcs: ctx.currentDtcs(), maintenance: maintItems.map((m) => ({ name: m.name, status: m.status, detail: m.detail })), trip: trips.summary(), obdLabel: ds.linkStatus().label, simulated: engine.source === 'simulation' }),
  });
  ctx.assistant = assistant;
  await assistant.load();

  /** Quebra a fala em frases (~até 180 letras) para a voz começar mais cedo. */
  function splitSpeech(text) {
    const sents = String(text).replace(/\s+/g, ' ').trim().match(/[^.!?…]+[.!?…]+["')]*|[^.!?…]+$/g) || [String(text)];
    const out = [];
    for (const s0 of sents) {
      const s1 = s0.trim();
      if (!s1) continue;
      const last = out[out.length - 1];
      // junta frases muito curtas na anterior (menos pedidos), mas a 1ª fica curta para sair rápido
      if (last && out.length > 1 && last.length + s1.length < 180) out[out.length - 1] = `${last} ${s1}`;
      else out.push(s1);
    }
    return out.length ? out : [String(text)];
  }

  /* ---------- voz do Gemini (opcional) ---------- */
  // Com a chave do Gemini e internet, o Bolt fala com a voz escolhida do Gemini.
  // Se demorar mais de alguns segundos ou falhar, fala na hora com a voz do aparelho.
  {
    const cache = new Map();
    const pending = new Map();
    const withLimit = (p, ms) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(Object.assign(new Error('timeout'), { code: 'TIMEOUT' })), ms))]);
    let ctlNow = null;
    let webSrc = null;
    const playWeb = (b64, rate) => new Promise((res, rej) => {
      try {
        const AC = window.AudioContext || window.webkitAudioContext;
        const ac = playWeb.ac || (playWeb.ac = new AC());
        const bin = atob(b64);
        const n = bin.length >> 1;
        const buf = ac.createBuffer(1, n, rate);
        const ch = buf.getChannelData(0);
        for (let i = 0; i < n; i++) { let v = bin.charCodeAt(2 * i) | (bin.charCodeAt(2 * i + 1) << 8); if (v >= 32768) v -= 65536; ch[i] = v / 32768; }
        const src = ac.createBufferSource();
        src.buffer = buf;
        src.connect(ac.destination);
        src.onended = () => res(true);
        webSrc = src;
        src.start();
      } catch (e) { rej(e); }
    });
    // Se a voz do Gemini falhar (limite da cota grátis, internet fraca), descansa um tempo e o Bolt
    // fala com a voz do aparelho na hora, em vez de ficar esperando e calado.
    let pauseUntil = 0, fails = 0, warned = false;
    const fetchVoice = async (text, v, ms, signal) => {
      try {
        const a = await ai.tts(text, { voice: v, timeoutMs: ms, signal });
        fails = 0;
        return a;
      } catch (e) {
        if (signal?.aborted) throw e;
        // estourar o prazo curto da 1ª frase não é defeito da voz: só não descansa por isso
        if (e?.code === 'TIMEOUT' && ms <= 1600) throw e;
        fails++;
        if (e?.code === 'RATE_LIMITED' || fails >= 2) {
          pauseUntil = Date.now() + (e?.code === 'RATE_LIMITED' ? 15 : 3) * 60000;
          fails = 0;
          if (!warned && e?.code === 'RATE_LIMITED') { warned = true; toast('A voz do Gemini atingiu o limite da sua chave por agora. Uso a voz do aparelho por alguns minutos.', 'info'); }
        }
        throw e;
      }
    };
    const COMMON = ['Um instante.', 'Peraí, deixa eu pensar.', 'Pode falar.', 'Recalculando a rota.', 'Rota cancelada.'];
    let warmedFor = '';
    const prewarm = async () => {
      const v = settings.get('assistant.geminiVoiceName', 'Kore') || 'Kore';
      if (warmedFor === v || !voice.extSpeaker.enabled()) return;
      warmedFor = v;
      for (const t of COMMON) {
        if (cache.has(`${v}|${t}`)) continue;
        try { cache.set(`${v}|${t}`, await ai.tts(t, { voice: v, timeoutMs: 12000 })); } catch { break; }
      }
    };
    voice.extSpeaker = {
      enabled: () => !!settings.get('assistant.geminiVoice', false) && !!ai.geminiKey && connectivity.online && Date.now() > pauseUntil,
      // Fala frase por frase: a 1ª frase (curta) fica pronta rápido e começa a tocar enquanto
      // as próximas são geradas. Se uma falhar, o resto sai na voz do aparelho (sem repetir o início).
      async say(text) {
        const v = settings.get('assistant.geminiVoiceName', 'Kore') || 'Kore';
        const parts = splitSpeech(text);
        ctlNow?.abort();
        const ctl = (ctlNow = new AbortController());
        const get = (t, first = false) => {
          const k = `${v}|${t}`;
          const c = cache.get(k);
          if (c) return Promise.resolve(c);
          // frase já pedida antes (pré-carregada enquanto a anterior tocava): aproveita o pedido
          const p = pending.get(k);
          if (p) { pending.delete(k); return withLimit(p, first ? 1500 : 5000); }
          // 1ª frase: no máximo ~1,5 s esperando a voz do Gemini; depois disso fala com a voz do aparelho
          return fetchVoice(t, v, first ? 1500 : 5000, ctl.signal).then((a) => {
            if (t.length <= 160) { cache.set(k, a); if (cache.size > 60) cache.delete(cache.keys().next().value); }
            return a;
          });
        };
        const jobs = parts.map((t, i) => (i < 2 ? get(t, i === 0) : null)); // já pede as duas primeiras
        for (let i = 0; i < parts.length; i++) {
          let a;
          try {
            a = await (jobs[i] || get(parts[i]));
            if (i + 2 < parts.length && !jobs[i + 2]) jobs[i + 2] = get(parts[i + 2]).catch(() => null);
          } catch (e) {
            if (ctl.signal.aborted) throw e;
            const err = new Error('voz-gemini');
            err.remaining = parts.slice(i).join(' ');
            throw err;
          }
          if (!a) { const err = new Error('voz-gemini'); err.remaining = parts.slice(i).join(' '); throw err; }
          if (ctl.signal.aborted) return;
          if (window.BoltNative?.playPcm) await window.BoltNative.playPcm(a.b64, a.rate);
          else await playWeb(a.b64, a.rate);
        }
      },
      prewarm,
      /** Pede o áudio de uma frase que ainda vai tocar (fila do streaming), sem tocar agora. */
      prefetch(text) {
        if (!voice.extSpeaker.enabled()) return;
        const v = settings.get('assistant.geminiVoiceName', 'Kore') || 'Kore';
        for (const t of splitSpeech(text)) {
          const k = `${v}|${t}`;
          if (cache.has(k) || pending.has(k)) continue;
          const pr = fetchVoice(t, v, 8000, null).then((a) => { cache.set(k, a); if (cache.size > 60) cache.delete(cache.keys().next().value); return a; });
          pr.catch(() => pending.delete(k));
          pending.set(k, pr);
          if (pending.size > 8) pending.delete(pending.keys().next().value);
        }
      },
      stop() {
        ctlNow?.abort();
        try { window.BoltNative?.stopPcm?.(); } catch { /* ignora */ }
        try { webSrc?.stop(); } catch { /* ignora */ }
      },
    };
  }

  // Prepara as falas curtas mais usadas na voz do Gemini (respostas instantâneas depois).
  setTimeout(() => voice.extSpeaker?.prewarm?.(), 8000);
  settings.on('change', (p) => { if (p === 'assistant.geminiVoice' || p === 'assistant.geminiVoiceName') setTimeout(() => voice.extSpeaker?.prewarm?.(), 1500); });

  /* ---------- navegação (mapa do Bolt e Waze) ---------- */
  const navSvc = new NavService({
    speak: (t) => voice.speak(t),
    getSetting,
    setSetting: (p, v) => settings.set(p, v),
    openExternal: (url) => {
      try { if (window.BoltNative?.openExternal) return !!window.BoltNative.openExternal(url); } catch { /* segue */ }
      try { window.open(url, '_blank'); return true; } catch { return false; }
    },
  });
  ctx.nav = navSvc;
  // Velocidade do OBD2 ajuda o mapa a saber quando o carro está parado (o GPS da central "pula").
  navSvc.speedHint = () => (engine.source === 'obd' ? engine.value('speed') : null);
  // Avisos da via: radares, limite de velocidade e (com chave TomTom) trânsito e acidentes.
  ctx.roadAlerts = new RoadAlerts({ nav: navSvc, speak: (t) => voice.speak(t, { interrupt: false }), getSetting });
  // Relatório: o trajeto e (sem OBD2) a velocidade das viagens vêm do GPS do mapa.
  trips.getGps = () => (settings.get('trips.gps', true) ? navSvc.pos : null);
  if (settings.get('trips.gps', true)) setTimeout(() => navSvc.startGps(), 4000);

  // Internet: ao abrir o Bolt sem internet (ex.: central esperando o roteador do celular),
  // abre a tela de Wi-Fi da central uma vez para conectar rápido.
  setTimeout(() => {
    const nb = window.BoltNative;
    if (!nb?.hasInternet || !settings.get('net.autoOpen', true) || nb.hasInternet()) return;
    toast('Sem internet. Abrindo o Wi-Fi para conectar (roteador do celular).', 'warn', 6000);
    nb.openInternet();
  }, 12000);

  // Voltou para o Bolt sem internet (a central nem sempre reconecta sozinha no roteador do celular):
  // abre a tela de Wi-Fi de novo, no máximo a cada 2 minutos.
  let lastWifiAsk = 0;
  window.addEventListener('bolt:opened', () => setTimeout(() => {
    const nb = window.BoltNative;
    if (!nb?.hasInternet || !settings.get('net.autoOpen', true) || nb.hasInternet() || Date.now() - lastWifiAsk < 120000) return;
    lastWifiAsk = Date.now();
    toast('Sem internet. Abrindo o Wi-Fi para conectar (roteador do celular).', 'warn', 6000);
    nb.openInternet();
  }, 4000));

  // Jeep: avisa quando o OBD2 conecta (sozinho ou na mão), na tela e por voz — assim o motorista sabe
  // que os dados do carro estão chegando. Só quando os dados chegam de verdade, uma vez por conexão.
  {
    let fl = '';
    try { fl = String(window.AlmaAndroid?.flavor?.() || ''); } catch { /* ignora */ }
    if (fl === 'renegade' || fl === 'jeepauto') {
      let announced = false;
      obd.on('state', (st) => {
        if (st.state !== 'ready') { if (st.state === 'idle' || st.state === 'error') announced = false; return; }
        if (announced) return;
        const t0 = Date.now();
        const waitData = () => {
          if (obd.state !== 'ready' || announced) return;
          if (!obd.status.lastDataTs || obd.status.lastDataTs < t0 - 1000) { if (Date.now() - t0 < 15000) setTimeout(waitData, 700); return; }
          announced = true;
          toast('OBD2 conectado: recebendo os dados do carro.', 'ok', 4000);
          assistant.say('Pronto, conectei no carro.', { kind: 'important' });
        };
        setTimeout(waitData, 700);
      });
    }
  }

  // Saudação ao abrir o Bolt: cumprimenta, pergunta o destino e já escuta a resposta.
  // Uma vez por abertura (no máximo a cada 20 min), respeitando o "silêncio" das falas automáticas.
  let lastGreet = 0;
  // O motor de voz da central demora para "acordar" logo que o app abre: a 1ª frase saía muda
  // ("erro da fala: sem-som"). Por isso a saudação espera o motor ficar pronto (lista de vozes
  // carregada), fala, confere se a voz saiu de verdade e, se não saiu, tenta de novo (até 3 vezes).
  const ttsReady = () => { try { return !window.speechSynthesis || window.speechSynthesis.getVoices().length > 0; } catch { return true; } };
  const listenAfter = () => {
    if (voice.convo) return;
    const t0 = Date.now();
    const wait = () => {
      if (Date.now() - t0 > 20000 || voice.listening) return;
      if (voice.busySpeaking) { setTimeout(wait, 400); return; }
      setTimeout(() => { try { if (!voice.listening && !voice.busySpeaking) voice.startListening({ mode: 'tap' }); } catch { /* ignora */ } }, 700);
    };
    setTimeout(wait, 1500);
  };
  const speakGreeting = (line, attempt) => {
    let started = false;
    const onSpeak = (on) => { if (on) started = true; };
    voice.on('speaking', onSpeak);
    if (attempt === 1) assistant.say(line, { kind: 'summary' });
    else { voice.emit?.('diag', 'saudação: tentando falar de novo (' + attempt + 'ª vez)'); voice.speak(line, { interrupt: false }); }
    setTimeout(() => {
      voice.off('speaking', onSpeak);
      if (started) { listenAfter(); return; }
      if (attempt < 3 && !voice.listening) setTimeout(() => speakGreeting(line, attempt + 1), 2500);
    }, 9000);
  };
  const greet = () => {
    if (!settings.get('assistant.greetOnOpen', true) || !assistant.enabled || document.hidden) return;
    if (Date.now() - lastGreet < 20 * 60000) return;
    lastGreet = Date.now();
    const hr = new Date().getHours();
    const hello = hr >= 5 && hr < 12 ? 'Bom dia' : hr >= 12 && hr < 18 ? 'Boa tarde' : 'Boa noite';
    const who = String(assistant.driver || '').trim();
    const ask = ['Para onde vamos hoje?', 'Qual é o destino de hoje?', 'O que você tem em mente hoje?'][Math.floor(Math.random() * 3)];
    const line = `${hello}${who ? ', ' + who : ''}! Bolt ativado. ${ask}`;
    const willTalk = assistant.autoSpeechAllowed('summary') && settings.get('assistant.voiceEnabled', true);
    if (!willTalk) { assistant.say(line, { kind: 'summary' }); return; }
    // espera o motor de voz ficar pronto (até 20 s) e mais um respiro antes da 1ª frase
    const t0 = Date.now();
    const whenReady = () => {
      if (!ttsReady() && Date.now() - t0 < 20000) { setTimeout(whenReady, 500); return; }
      voice.emit?.('diag', 'motor de voz pronto em ' + (Date.now() - t0) + ' ms: saudação');
      setTimeout(() => speakGreeting(line, 1), 1500);
    };
    whenReady();
  };
  setTimeout(greet, 5000);
  window.addEventListener('bolt:opened', () => setTimeout(greet, 1500));

  // Simulação/Laboratório saiu do app: se estava ligada de antes, desliga.
  try { if (engine.source === 'simulation') ds.stopSimulation(); } catch { /* ignora */ }

  /* ---------- relatório diário ---------- */
  const fuelPrice = () => Number(settings.get('report.fuelPrice', 0)) || 0;
  const realTrips = async () => (await trips.list({ vehicleId: getVehicle()?.id ?? null })).filter((t) => t.origin !== 'simulation');
  const daySummary = async (k) => summarize((await realTrips()).filter((t) => dayKey(t.startedAt) === k), { fuelPrice: fuelPrice() });
  // "Bolt, como foi o dia?", "compara com ontem", "quanto rodei essa semana".
  assistant.report = async (rq) => {
    if (rq.kind === 'compare') return speakCompare(await daySummary(daysAgo(0)), await daySummary(daysAgo(1)));
    if (rq.kind === 'day') return speakDay(await daySummary(daysAgo(rq.when === 'yesterday' ? 1 : 0)), rq.when === 'yesterday' ? 'Ontem' : 'Hoje');
    const n = rq.kind === 'week' ? 7 : 30;
    const s = periodSummary(await realTrips(), daysAgo(n - 1), daysAgo(0), { fuelPrice: fuelPrice() });
    if (!s.trips) return `Nos últimos ${n} dias não teve viagem registrada.`;
    let t = `Nos últimos ${n} dias você rodou ${Math.round(s.km)} quilômetros em ${s.days} dia${s.days > 1 ? 's' : ''}, uns ${Math.round(s.kmPerDay)} por dia.`;
    if (s.kmL) t += ` Média de ${String(Math.round(s.kmL * 10) / 10).replace('.', ',')} quilômetros por litro.`;
    if (s.cost != null) t += ` Gasto de uns ${Math.round(s.cost)} reais.`;
    return t;
  };
  // Ao desligar o carro: o Bolt conta como foi o dia.
  trips.on('stopped', async (t) => {
    if (!settings.get('report.speakOnStop', true) || !t || t.distanceKm < 1) return;
    if (!/Fim da jornada|Motor desligado|Fonte de dados encerrada|Dados de velocidade/.test(t.stopReason || '')) return;
    try { assistant.say(speakDay(await daySummary(dayKey(Date.now())), 'Hoje'), { kind: 'summary' }); } catch { /* ignora */ }
  });
  // Limpeza: dias com mais de 90 dias somem (menos os guardados com ★).
  setTimeout(() => { if (settings.get('report.autoClean', true)) trips.cleanup(90, settings.get('report.kept', []) || []).catch(() => {}); }, 20000);
  // Pedidos falados: "me leva para…", "abre no Waze para…", "cancela a rota", "quanto falta".
  assistant.navigate = async (nv) => {
    if (nv.kind === 'cancel') return navSvc.cancel({ silent: true }) ? 'Rota cancelada.' : 'Não tem nenhuma rota ativa.';
    if (nv.kind === 'status') return navSvc.statusText();
    if (nv.kind === 'map') {
      if (nv.app === 'waze') { navSvc.openWaze(navSvc.route?.dest || null); return 'Abrindo o Waze.'; }
      ctx.standby?.exit?.();
      ctx.navigate('map');
      return 'Abrindo o mapa. Para onde vamos?';
    }
    if (nv.app === 'waze') {
      // tenta achar o lugar para mandar a coordenada certa; se não achar, manda o texto pro Waze buscar
      let dest = navSvc.findSaved(nv.dest) || nv.dest;
      if (typeof dest === 'string') { try { const list = await navSvc.search(nv.dest); if (list[0]) dest = list[0]; } catch { /* usa o texto */ } }
      if (typeof dest !== 'string') navSvc.addRecent(dest);
      navSvc.openWaze(dest);
      return `Abrindo o Waze para ${typeof dest === 'string' ? dest : dest.title}.`;
    }
    ctx.standby?.exit?.();
    ctx.navigate('map');
    navSvc.startGps();
    try {
      const d = await navSvc.goTo(nv.dest);
      return `Rota para ${d.title} pronta.`;
    } catch (e) {
      return e.message;
    }
  };

  /* ---------- aparência e orientação ---------- */
  const mq = window.matchMedia('(prefers-color-scheme: light)');
  function applyAppearance() {
    const theme = settings.get('appearance.theme', 'dark');
    const resolved = theme === 'auto' ? (mq.matches ? 'light' : 'dark') : theme;
    document.documentElement.dataset.theme = resolved;
    document.querySelector('meta[name=theme-color]')?.setAttribute('content', resolved === 'light' ? '#EEF3F8' : '#070B11');
    document.documentElement.dataset.accent = settings.get('appearance.accent', 'cyan');
    // Tema do painel: 'classico' = visual de antes; 'neon' e 'esportivo' = mostradores redondos e fundo animado
    document.documentElement.dataset.preset = settings.get('appearance.preset', 'neon');
    const acc = APP_ACCENTS[settings.get('appearance.accent', 'cyan')] || APP_ACCENTS.cyan;
    document.documentElement.style.setProperty('--acc-a', acc.a);
    document.documentElement.style.setProperty('--acc-b', acc.b);
    applyOrientation();
    shell.classList.toggle('nav-collapsed', !!settings.get('layout.navCollapsed', false));
  }
  function applyOrientation() {
    const o = settings.get('layout.orientation', 'auto');
    const land = o === 'auto' ? window.innerWidth >= window.innerHeight : o === 'landscape';
    document.documentElement.dataset.layout = land ? 'landscape' : 'portrait';
    document.documentElement.dataset.layoutMode = o;
    if (o !== 'auto' && platform.screenOrientationLock) safe(() => screen.orientation.lock(o).catch(() => {}));
    else if (o === 'auto' && platform.screenOrientationLock) safe(() => screen.orientation.unlock());
  }

  /* ---------- casca ---------- */
  const mascot = createMascot({ size: 30, state: assistant.state });
  const vehicleLabel = h('span', { class: 'hd-vehicle' });
  const srcPill = h('span', { class: 'hd-src' });
  // tocar no indicador de rede sem internet abre o Wi-Fi da central
  const netPill = h('span', { class: 'hd-net', role: 'button', title: 'Internet', on: { click: () => { if (!connectivity.online || window.BoltNative?.hasInternet?.() === false) window.BoltNative?.openInternet?.(); } } });
  const bellCount = h('span', { class: 'bell-count', hidden: true });
  const bell = h('button', { type: 'button', class: 'icon-btn icon-btn-ghost bell', 'aria-label': 'Alertas', on: { click: () => openAlertsPanel(ctx) } }, ic('bell', 20), bellCount);
  const obdBtn = h('button', { type: 'button', class: 'icon-btn icon-btn-ghost obd-btn', 'aria-label': 'Conexão OBD2', on: { click: () => openObdDialog(ctx) } }, ic('obd', 20));
  const gear = h('button', { type: 'button', class: 'icon-btn icon-btn-ghost gear', 'aria-label': 'Configurações', on: { click: () => ctx.navigate('settings') } }, ic('settings', 20));
  // Mini player (Spotify, rádio da central...) no cabeçalho.
  const player = createMediaPlayer();
  ctx.player = player;
  const header = h('header', { class: 'app-header' },
    h('a', { class: 'brand', href: '#/panel', 'aria-label': 'Alma do Carro — Painel' }, h('img', { src: 'bolt-icon.svg', alt: '', width: 28, height: 28 }), h('strong', {}, 'ALMA DO CARRO')),
    vehicleLabel, h('span', { class: 'hd-spacer' }), player ? h('div', { class: 'mp-wrap' }, player.pill, player.panel) : null, srcPill, netPill, obdBtn, bell, gear, quitButton());
  const simStrip = h('div', { class: 'sim-strip', hidden: true, role: 'status' }, ic('lab', 14), h('span', {}, 'SIMULAÇÃO — dados fictícios do Laboratório'));
  const view = h('main', { class: 'app-view', id: 'view', tabindex: '-1' });

  const navBtns = new Map();
  const nav = h('nav', { class: 'app-nav', 'aria-label': 'Navegação principal' },
    ...NAV_ITEMS.map((n) => {
      const b = h('a', { class: 'nav-item', href: n.id === 'assistant' ? '#' : `#/${n.id}`, dataset: { id: n.id }, on: n.id === 'assistant' ? { click: (e) => { e.preventDefault(); widget.toggle(); } } : {} }, ic(n.icon, 22), h('span', {}, n.label));
      if (n.id === 'assistant') b.classList.add('nav-asst');
      navBtns.set(n.id, b);
      return b;
    }),
    h('button', { type: 'button', class: 'nav-fold', 'aria-label': 'Recolher barra de navegação', title: 'Recolher/expandir', on: { click: () => settings.set('layout.navCollapsed', !settings.get('layout.navCollapsed', false)) } }, ic('chevron-down', 18)));
  const navHandle = h('button', { type: 'button', class: 'nav-handle', 'aria-label': 'Mostrar barra de navegação', on: { click: () => settings.set('layout.navCollapsed', false) } }, ic('chevron-up', 18));

  const shell = h('div', { class: 'app-shell' }, simStrip, header, view, nav, navHandle);
  const root = document.getElementById('app');
  clear(root).append(shell);
  ctx.shell = shell;

  const widget = createAssistantWidget(ctx);
  ctx.widget = widget;
  ctx.setNavActive = (id) => { navBtns.get('assistant')?.classList.toggle('active', id === 'assistant'); };

  /* ---------- rotas ---------- */
  let current = null;
  let currentId = null;
  function route() {
    const id = (location.hash.replace(/^#\/?/, '').split('/')[0] || 'panel');
    const rid = ROUTES[id] ? id : 'panel';
    current?.destroy?.();
    current = null;
    clear(view);
    currentId = rid;
    document.title = `${TITLES[rid]} · Alma do Carro`;
    for (const [k, b] of navBtns) if (k !== 'assistant') b.classList.toggle('active', k === rid);
    view.dataset.route = rid;
    shell.dataset.route = rid;
    try {
      current = ROUTES[rid](view, ctx);
    } catch (err) {
      console.error(err);
      view.append(h('div', { class: 'banner banner-warn' }, ic('alert', 18), h('span', {}, `Não foi possível abrir esta tela: ${err.message}`)));
    }
    view.scrollTop = 0;
  }
  window.addEventListener('hashchange', route);

  /* ---------- cabeçalho vivo ---------- */
  function paintHeader() {
    const v = garage.active();
    vehicleLabel.textContent = v ? v.nickname : 'Sem veículo';
    const ls = ds.linkStatus();
    const sim = engine.source === 'simulation';
    simStrip.hidden = !sim;
    shell.classList.toggle('is-sim', sim);
    clear(srcPill).append(sim ? badge('SIMULAÇÃO', 'sim', 'lab') : engine.source === 'obd' ? badge(ls.label, ls.state === 'ready' ? 'ok' : ls.state === 'error' ? 'crit' : 'warn', 'obd') : badge('Sem dados', 'neutral', 'obd'));
    clear(netPill).append(ic(connectivity.online ? 'globe' : 'globe-off', 16));
    netPill.title = connectivity.label;
    netPill.classList.toggle('off', !connectivity.online);
    obdBtn.classList.toggle('is-on', ls.state === 'ready' && !sim);
  }
  function paintBell() {
    const list = alerts.list();
    const n = list.filter((a) => !a.acknowledged).length;
    bellCount.hidden = !n;
    bellCount.textContent = n;
    const top = alerts.highestLevel();
    bell.dataset.level = top || '';
    assistant.setMoodFromAlerts(list);
  }

  /* ---------- manutenção e odômetro ---------- */
  let maintItems = [];
  async function refreshMaint() {
    const v = garage.active();
    if (v) {
      const t = await db.where('trips', (r) => r.vehicleId === v.id && r.origin === 'obd');
      odoCache = currentOdometer(v, t);
    } else odoCache = null;
    maintItems = await ctx.maint.evaluate().catch(() => []);
    alerts.setContext({ maintenance: maintItems });
  }

  /* ---------- eventos ---------- */
  let beepCtx = null;
  function beep(level) {
    if (!settings.get('alerts.sound', true)) return;
    safe(() => {
      beepCtx = beepCtx || new (window.AudioContext || window.webkitAudioContext)();
      const o = beepCtx.createOscillator();
      const g = beepCtx.createGain();
      o.type = 'sine';
      o.frequency.value = level === 'critical' ? 880 : 620;
      g.gain.setValueAtTime(0.0001, beepCtx.currentTime);
      g.gain.exponentialRampToValueAtTime(0.12, beepCtx.currentTime + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, beepCtx.currentTime + (level === 'critical' ? 0.5 : 0.25));
      o.connect(g).connect(beepCtx.destination);
      o.start();
      o.stop(beepCtx.currentTime + 0.55);
    });
  }
  alerts.on('raised', (a) => {
    if (a.level === 'info') return;
    trips.noteAlert();
    toast(`${a.simulated ? 'SIMULAÇÃO · ' : ''}${a.title}`, a.level === 'critical' ? 'error' : 'warn', 6000);
    beep(a.level);
    assistant.announceAlert(a);
  });
  alerts.on('changed', paintBell);
  assistant.on('state', (s) => mascot.setState(s));

  /* ---------- a alma: reage sozinha ao que acontece com o carro ---------- */
  const soul = new SoulEvents({ engine, getVehicle, getSetting, say: (t, kind) => assistant.say(t, { kind }), onAwake: (on) => assistant.setAwake(on), onEmotion: (e) => assistant.feel(e) });
  assistant.on('emotion', setMascotEmotion);
  // Vida do carro na foto: rodas pela velocidade REAL (OBD2; na simulação do Laboratório também),
  // nunca inventada; sem dado válido, a roda para. Faróis: escolha visual do motorista.
  {
    const valid = (id) => { const r = engine.get?.(id); return r && r.validity === 'valid' ? r.value : null; };
    configureCarLife({
      getSpeed: () => (engine.source === 'obd' || engine.source === 'simulation' ? valid('speed') : null),
      getLights: () => {
        const mode = settings.get('display.headlights', 'motor');
        if (mode === 'sempre') return true;
        if (mode === 'nunca') return false;
        const rpm = engine.source === 'obd' || engine.source === 'simulation' ? valid('rpm') : null;
        return rpm != null && rpm > 300;
      },
    });
  }
  // Checagens por voz pelo OBD2 (voice-checkup.js).
  assistant.checkup = (id, { tone, driver }) => runCheck(id, {
    ds, obd, diag, engine, getVehicle, tone, driver,
    alerts: alerts.list(),
    maintenance: maintItems.map((m) => ({ name: m.name, status: m.status, detail: m.detail })),
  });
  ctx.soul = soul;
  soul.start();

  /* ---------- ferramentas do Claude: ele comanda o Bolt pela conversa ---------- */
  let clearPending = null; // leitura recente de falhas (pré-requisito para apagar por voz)
  const say1 = (x) => (typeof x === 'string' ? x : JSON.stringify(x));
  const ROUTE_OF = { painel: 'panel', mapa: 'map', relatorio: 'trips', garagem: 'garage', diagnostico: 'diagnostics', manutencao: 'maintenance', configuracoes: 'settings' };
  const findApp = (rx) => { try { return (window.BoltNative?.media?.apps() || []).find((a) => rx.test(`${a.label} ${a.pkg}`)); } catch { return null; } };
  assistant.toolbox = [
    {
      name: 'navegar_para', description: 'Traça rota até um destino. app="bolt" usa o mapa do próprio Bolt (curvas faladas); app="waze" abre o Waze já navegando (trânsito ao vivo e alertas da comunidade). Aceita favoritos salvos como "casa" ou "trabalho". Endereço incompleto ou mal entendido pela voz: corrija para o nome provável da rua/lugar, escreva o tipo de via por extenso (Avenida, Rua) e acrescente a cidade se souber; o número da casa é opcional. Se não achar, tente buscar_lugar com outra forma do nome antes de dizer que não encontrou.',
      input_schema: { type: 'object', properties: { destino: { type: 'string', description: 'Endereço completo e corrigido (ex.: "Avenida Frei Rui Guido Depiné, 1115, Jundiaí"), lugar ou nome do favorito' }, app: { type: 'string', enum: ['bolt', 'waze'] } }, required: ['destino'] },
      run: async ({ destino, app = 'bolt' }) => say1(await assistant.navigate({ kind: 'go', dest: String(destino), app })),
    },
    { name: 'cancelar_rota', description: 'Encerra a rota ativa no mapa do Bolt.', input_schema: { type: 'object', properties: {} }, run: () => (navSvc.cancel({ silent: true }) ? 'Rota cancelada.' : 'Não havia rota ativa.') },
    { name: 'status_rota', description: 'Quanto falta e horário de chegada da rota ativa.', input_schema: { type: 'object', properties: {} }, run: () => navSvc.statusText() },
    {
      name: 'buscar_lugar', description: 'Procura lugares perto do carro (ex.: posto de gasolina, farmácia, restaurante, endereço). Devolve nome, endereço e distância.',
      input_schema: { type: 'object', properties: { texto: { type: 'string' } }, required: ['texto'] },
      run: async ({ texto }) => {
        const list = await navSvc.search(String(texto));
        if (!list.length) return 'Nada encontrado.';
        return list.slice(0, 5).map((r) => `${r.title}${r.sub ? ` (${r.sub})` : ''}${r.d != null ? `, a ${(r.d / 1000).toFixed(1)} km` : ''}`).join('; ');
      },
    },
    {
      name: 'musica', description: 'Controla a música/rádio da central: tocar, pausar, alternar, próxima, anterior, ou abrir o Spotify, o rádio ou outro app de música pelo nome.',
      input_schema: { type: 'object', properties: { acao: { type: 'string', enum: ['tocar', 'pausar', 'alternar', 'proxima', 'anterior', 'abrir_spotify', 'abrir_radio', 'abrir_app', 'o_que_toca'] }, app: { type: 'string', description: 'Nome do app, para abrir_app' } }, required: ['acao'] },
      run: ({ acao, app }) => {
        const m = window.BoltNative?.media;
        if (!m) return 'O controle de música só existe no app Android.';
        const cmd = { tocar: 'play', pausar: 'pause', alternar: 'toggle', proxima: 'next', anterior: 'prev' }[acao];
        if (cmd) { m.cmd(cmd); return 'Feito.'; }
        if (acao === 'o_que_toca') { const st = m.state(); return st.title ? `${st.title}${st.artist ? ` de ${st.artist}` : ''} no ${st.app}${st.playing ? '' : ' (pausado)'}` : st.access ? 'Nada tocando agora.' : 'Sem acesso ao nome da música (falta ativar Acesso às notificações).'; }
        const a = acao === 'abrir_spotify' ? findApp(/spotify/i) : acao === 'abrir_radio' ? (findApp(/r[aá]dio|\bfm\b|tuner|\.radio/i)) : findApp(new RegExp(String(app || '').replace(/[^\p{L}\p{N} ]/gu, ''), 'i'));
        if (!a) return 'Não encontrei esse app na central.';
        m.launch(a.pkg);
        return `Abrindo ${a.label}.`;
      },
    },
    {
      name: 'tocar_musica', description: 'Toca direto uma música, artista, álbum, playlist ou estilo pedido. app: spotify (padrão), youtube_music ou deezer. Só o som: serve também quando a pessoa quer "ouvir" algo do YouTube dirigindo.',
      input_schema: { type: 'object', properties: { busca: { type: 'string' }, app: { type: 'string', enum: ['spotify', 'youtube_music', 'deezer'] } }, required: ['busca'] },
      run: ({ busca, app = 'spotify' }) => {
        const m = window.BoltNative?.media;
        if (!m?.playSearch) return 'Só funciona no app Android.';
        let r = m.playSearch(app, String(busca));
        if (r === 'não instalado' && app === 'spotify') r = m.playSearch('youtube_music', String(busca));
        return r === 'ok' ? `Tocando "${busca}".` : r === 'aberto' ? `Abri a busca de "${busca}" no app; toque no primeiro resultado.` : r === 'não instalado' ? 'Esse app não está instalado na central.' : 'Não consegui abrir o app de música.';
      },
    },
    {
      name: 'abrir_video', description: 'Abre vídeo no YouTube. SÓ funciona com o carro parado (segurança). Andando, ofereça tocar só o som com tocar_musica.',
      input_schema: { type: 'object', properties: { busca: { type: 'string' } }, required: ['busca'] },
      run: ({ busca }) => {
        const sp = engine.source === 'obd' ? engine.value('speed') : navSvc.pos?.speed;
        if (sp != null && sp > 3) return 'RECUSADO: o carro está andando. Vídeo só com o carro parado. Ofereça tocar só o som.';
        const m = window.BoltNative?.media;
        if (!m?.video) return 'Só funciona no app Android.';
        return m.video(String(busca)) ? `Abrindo "${busca}" no YouTube.` : 'Não consegui abrir o YouTube.';
      },
    },
    {
      name: 'abrir_tela', description: 'Abre uma tela do Bolt. tela_cheia_bolt = o rosto do carro em tela cheia (modo de descanso).',
      input_schema: { type: 'object', properties: { tela: { type: 'string', enum: ['painel', 'mapa', 'relatorio', 'garagem', 'diagnostico', 'manutencao', 'configuracoes', 'tela_cheia_bolt'] } }, required: ['tela'] },
      run: ({ tela }) => {
        if (tela === 'tela_cheia_bolt') { ctx.standby?.enter(); return 'Tela cheia aberta.'; }
        ctx.standby?.exit?.();
        ctx.navigate(ROUTE_OF[tela] || 'panel');
        return `Tela ${tela} aberta.`;
      },
    },
    {
      name: 'relatorio', description: 'Relatório das viagens: km rodados, tempo, consumo, gasto, nota de direção. Períodos: hoje, ontem, semana, mes, ou comparar hoje com ontem.',
      input_schema: { type: 'object', properties: { periodo: { type: 'string', enum: ['hoje', 'ontem', 'semana', 'mes', 'comparar_ontem'] } }, required: ['periodo'] },
      run: ({ periodo }) => assistant.report(periodo === 'comparar_ontem' ? { kind: 'compare' } : periodo === 'semana' ? { kind: 'week' } : periodo === 'mes' ? { kind: 'month' } : { kind: 'day', when: periodo === 'ontem' ? 'yesterday' : 'today' }),
    },
    {
      name: 'checar_carro', description: 'Faz uma checagem pelo OBD2 e devolve o relatório. tipos: completo, falhas (códigos/luz de injeção), monitores, freeze, bateria, arrefecimento, mistura, sensores, chassi, adaptador. Não apaga códigos.',
      input_schema: { type: 'object', properties: { tipo: { type: 'string', enum: ['completo', 'falhas', 'monitores', 'freeze', 'bateria', 'arrefecimento', 'mistura', 'sensores', 'chassi', 'adaptador'] } }, required: ['tipo'] },
      run: async ({ tipo }) => { const r = await assistant.checkup(tipo, { tone: assistant.tone, driver: assistant.driver }); if (r?.emotion) assistant.feel(r.emotion); return `${r?.spoken || ''}\n${r?.report || ''}`.trim() || 'Checagem sem resultado.'; },
    },
    {
      name: 'ler_falhas', description: 'Lê agora pelo OBD2 os códigos de falha (atuais, pendentes e permanentes), a luz de injeção (MIL) e o freeze frame, com a descrição de cada código.',
      input_schema: { type: 'object', properties: {} },
      run: async () => {
        if (engine.source !== 'obd') return 'O OBD2 não está conectado agora.';
        const r = await diag.scan();
        const lines = r.entries.map((e) => `${e.code} (${e.status === 'current' ? 'atual' : e.status === 'pending' ? 'pendente' : e.status === 'permanent' ? 'permanente' : e.status}): ${e.description || 'sem descrição'}${e.recurrent ? ' — já apareceu antes' : ''}`);
        let t = `Luz de injeção: ${r.milOn == null ? 'desconhecida' : r.milOn ? 'ACESA' : 'apagada'}. `;
        t += lines.length ? `Códigos: ${lines.join('; ')}.` : 'Nenhum código de falha.';
        if (r.freezeFrame?.dtc) t += ` Freeze frame do ${r.freezeFrame.dtc}: ${JSON.stringify(r.freezeFrame.params || {}).slice(0, 600)}.`;
        clearPending = { at: Date.now(), codes: r.entries.map((e) => e.code) };
        return t;
      },
    },
    {
      name: 'apagar_falhas', description: 'Apaga os códigos de falha e a luz de injeção pelo OBD2 (modo 04). Regras: o carro precisa estar PARADO; antes você precisa ter lido as falhas (ler_falhas) e explicado ao motorista o que são e que apagar não conserta o defeito; só chame com confirmado=true depois que o motorista confirmar claramente em voz ("pode apagar", "confirmo"). O Bolt guarda uma cópia de tudo antes de apagar.',
      input_schema: { type: 'object', properties: { confirmado: { type: 'boolean', description: 'true só depois da confirmação clara do motorista' } }, required: ['confirmado'] },
      run: async ({ confirmado }) => {
        if (engine.source !== 'obd') return 'O OBD2 não está conectado: não dá para apagar agora.';
        const sp = engine.value('speed');
        if (sp != null && sp > 2) return 'RECUSADO: o carro está andando. Só apago com o carro parado (de preferência motor ligado e parado, ou só a ignição ligada).';
        if (!clearPending || Date.now() - clearPending.at > 5 * 60000) return 'Antes de apagar, leia as falhas com ler_falhas e explique ao motorista.';
        if (confirmado !== true) return 'Peça a confirmação clara do motorista e chame de novo com confirmado=true.';
        const snap = await diag.clearCodes({ confirmed: true });
        clearPending = null;
        const r = snap.result || {};
        let t = `Apagado. Códigos apagados: ${(r.cleared || []).join(', ') || 'nenhum'}.`;
        if (r.returned?.length) t += ` Voltaram na hora (defeito ativo, precisa de conserto): ${r.returned.join(', ')}.`;
        if (r.newCodes?.length) t += ` Códigos novos depois de apagar: ${r.newCodes.join(', ')}.`;
        t += ` Luz de injeção agora: ${r.milAfter == null ? 'desconhecida' : r.milAfter ? 'ainda acesa' : 'apagada'}. Os monitores de emissões zeraram e voltam rodando alguns dias. Uma cópia de tudo ficou salva no Diagnóstico.`;
        return t;
      },
    },
    {
      name: 'lembrar', description: 'Guarda um fato duradouro sobre o motorista ou o carro para conversas futuras (nome de pessoas, gostos, rotina, lugares, manutenção feita).',
      input_schema: { type: 'object', properties: { fato: { type: 'string' } }, required: ['fato'] },
      run: ({ fato }) => { const f = String(fato).trim().slice(0, 200); if (!f) return 'Nada para lembrar.'; const mem = (settings.get('ai.memory', []) || []).filter((x) => x !== f); settings.set('ai.memory', [...mem, f].slice(-60)); return 'Guardado na memória.'; },
    },
    {
      name: 'esquecer', description: 'Apaga da memória os fatos que contêm um trecho de texto.',
      input_schema: { type: 'object', properties: { trecho: { type: 'string' } }, required: ['trecho'] },
      run: ({ trecho }) => { const t = String(trecho).toLowerCase(); const mem = settings.get('ai.memory', []) || []; const left = mem.filter((x) => !x.toLowerCase().includes(t)); settings.set('ai.memory', left); return `${mem.length - left.length} lembrança(s) apagada(s).`; },
    },
    {
      name: 'avisos_da_via', description: 'Limite de velocidade da via atual e radares próximos.',
      input_schema: { type: 'object', properties: {} },
      run: () => { const ra = ctx.roadAlerts; if (!ra) return 'Indisponível.'; const p = navSvc.pos; const near = p ? ra.cameras.filter((c) => Math.hypot(c.lat - p.lat, c.lon - p.lon) < 0.03).length : 0; return `Limite da via: ${ra.limit ? `${ra.limit} km/h` : 'desconhecido'}. Radares cadastrados num raio de ~3 km: ${near}.`; },
    },
  ];
  /* ---------- vigia de falhas: com o OBD2 ligado, olha os códigos de tempos em tempos ---------- */
  {
    let lastScan = 0, connectedAt = 0, known = null, busyScan = false;
    setInterval(async () => {
      if (engine.source !== 'obd' || busyScan || !settings.get('obd.watchDtcs', true)) { if (engine.source !== 'obd') connectedAt = 0; return; }
      if (!connectedAt) connectedAt = Date.now();
      const first = !lastScan || lastScan < connectedAt;
      if (first ? Date.now() - connectedAt < 60000 : Date.now() - lastScan < 10 * 60000) return;
      busyScan = true;
      try {
        const r = await diag.scan();
        lastScan = Date.now();
        const now = new Set(r.entries.filter((e) => e.status === 'current' || e.status === 'pending' || e.status === 'permanent').map((e) => e.code));
        // códigos já avisados ficam salvos (não repete a cada partida); lembrete 1x por dia se continuarem
        const vid = getVehicle()?.id || 'v';
        if (known == null) known = new Set(settings.get(`obd.knownDtcs.${vid}`, []) || []);
        const fresh = r.entries.filter((e) => now.has(e.code) && !known.has(e.code));
        const remindKey = `obd.dtcReminder.${vid}`;
        const today = new Date().toDateString();
        if (!fresh.length && now.size && first && settings.get(remindKey, '') !== today) {
          settings.set(remindKey, today);
          assistant.say(`Lembrete: ${now.size > 1 ? `os códigos ${[...now].join(', ')} continuam` : `o código ${[...now][0]} continua`} registrado${now.size > 1 ? 's' : ''} no carro.`);
        }
        known = now;
        settings.set(`obd.knownDtcs.${vid}`, [...now]);
        if (fresh.length) {
          const list = fresh.map((e) => `${e.code}${e.description ? `, ${e.description}` : ''}`).join('; ');
          const claudeOn = !!ai.claudeKey && connectivity.online;
          const msg = `Apareceu ${fresh.length > 1 ? 'código de falha novo' : 'um código de falha'}: ${list}.${r.milOn ? ' A luz de injeção está acesa.' : ''} ${claudeOn ? 'Quer que eu explique o que é e o que fazer?' : 'Veja em Diagnóstico.'}`;
          toast(`Falha detectada: ${fresh.map((e) => e.code).join(', ')}`, 'warn', 8000);
          assistant.say(msg, { kind: 'alert' });
          clearPending = { at: Date.now(), codes: [...now] };
        }
      } catch { lastScan = Date.now(); } finally { busyScan = false; }
    }, 15000);
  }

  // Comandos de música falados direto (sem depender da IA): usam as mesmas ferramentas.
  assistant.music = async (mq) => {
    const tool = assistant.toolbox.find((t) => t.name === (mq.acao === 'tocar_musica' ? 'tocar_musica' : 'musica'));
    return tool.run(mq.acao === 'tocar_musica' ? { busca: mq.busca, app: mq.app } : { acao: mq.acao, app: mq.app });
  };

  // Contexto extra para o Claude: onde está, rota e o que está tocando.
  assistant.extraContext = () => {
    const out = {};
    const p = navSvc.pos;
    if (p) out.place = `lat ${p.lat.toFixed(4)}, lon ${p.lon.toFixed(4)}${p.speed != null ? `, ${Math.round(p.speed)} km/h` : ''}`;
    if (navSvc.route) out.route = `para ${navSvc.route.dest.title}; ${navSvc.statusText()}`;
    try { const st = window.BoltNative?.media?.state(); if (st?.title) out.music = `${st.title}${st.artist ? ` de ${st.artist}` : ''} (${st.app}${st.playing ? '' : ', pausado'})`; } catch { /* ignora */ }
    return out;
  };

  /* ---------- modo espera: protetor de tela com a cara do Bolt ---------- */
  const standby = new StandbyMode({ assistant, voice, alerts, settings, openAlerts: () => openAlertsPanel(ctx), go: (route) => { standby.exit(); ctx.navigate(route); }, isBusy: () => !!navSvc.route });
  ctx.standby = standby;
  standby.start();
  assistant.on('command', ({ name }) => {
    if (name === 'standby') standby.enter();
    else if (name === 'wake') standby.exit();
  });

  /* ---------- escuta pelo nome: começa no primeiro toque (o navegador exige um gesto) ---------- */
  function maybeListen() {
    if (!assistant.enabled || !voice.sttSupported) return;
    if (!settings.get('assistant.micEnabled', false) || settings.get('assistant.listenMode', 'tap') !== 'continuous') return;
    voice.startListening({ mode: 'continuous' });
  }
  document.addEventListener('pointerdown', function first() {
    document.removeEventListener('pointerdown', first);
    maybeListen();
  });
  settings.on('change', (p) => {
    if (p === 'assistant.listenMode' || p === 'assistant.micEnabled' || p === 'assistant.enabled') {
      voice.stopListening();
      if (navigator.userActivation?.hasBeenActive) setTimeout(maybeListen, 400);
    }
  });
  for (const e of ['mode', 'link']) ds.on(e, paintHeader);
  connectivity.on('change', () => { paintHeader(); alerts.setContext({ internet: connectivity.online }); });
  garage.on('change', () => { paintHeader(); refreshMaint(); });
  ctx.maint.on('change', refreshMaint);
  diag.on('scan', () => alerts.setContext({ dtc: ctx.currentDtcs() }));
  diag.on('cleared', () => alerts.setContext({ dtc: [] }));
  for (const e of ['mode']) ds.on(e, () => alerts.setContext({ dtc: [] }));
  engine.on('vehicle', () => {});
  garage.on('active', (v) => engine.setVehicle(v));
  garage.on('change', () => { engine.setVehicle(garage.active()); if (currentId === 'panel') route(); });
  engine.setVehicle(garage.active());
  settings.on('change', (path) => {
    if (path === 'appearance' || path.startsWith('appearance.') || path.startsWith('layout.')) applyAppearance();
  });
  window.addEventListener('resize', applyOrientation);
  mq.addEventListener?.('change', applyAppearance);
  geo?.on('error', (e) => toast(e.message, 'warn'));

  /* ---------- laço principal ---------- */
  let n = 0;
  setInterval(() => {
    alerts.setContext({ obd: obd.status, simLinkUp: sim.linkUp });
    alerts.evaluate();
    trips.tick().catch(() => {});
    n++;
    if (n % 5 === 0) refreshMaint();
    for (const fn of tickers) safe(fn);
  }, 1000);

  applyAppearance();
  paintHeader();
  paintBell();
  await refreshMaint();
  route();

  if ('serviceWorker' in navigator && location.protocol.startsWith('http') && !new URLSearchParams(location.search).has('nosw')) {
    navigator.serviceWorker.register('service-worker.js').catch(() => {});
  }
  window.__alma = window.__bolt = ctx;
  // a abertura fica na tela o tempo de os olhos acenderem
  const wait = Math.max(0, 1700 - (performance.now() - (window.__t0 || 0)));
  setTimeout(() => {
    document.getElementById('splash')?.classList.add('done');
    setTimeout(() => document.getElementById('splash')?.remove(), 600);
  }, wait);
}

import { ACCENTS as APP_ACCENTS } from './config.js';
import { factoryProfile, obdSessionOptions } from './vehicle-profile.js';

/**
 * Primeira abertura: cadastra o veículo inicial (uma vez só; se for excluído, não volta).
 * Sem perfil de fábrica: o Jeep Renegade 2016. Com perfil (app Android de outro carro): o carro do perfil,
 * e também o nome do motorista e do assistente.
 */
async function seedGarage(db, garage, settings, profile = null) {
  const key = profile ? `seed.${profile.id}` : 'seed.renegade';
  try {
    if (await db.get('kv', key)) return;
    if (profile) {
      const existing = garage.list({ includeArchived: true }).find((v) => v.tech?.make === profile.vehicle.tech?.make && v.tech?.model === profile.vehicle.tech?.model && Number(v.tech?.year) === Number(profile.vehicle.tech?.year));
      const v = existing || (await garage.save(profile.vehicle));
      await garage.setActive(v.id);
      if (profile.driverName) settings.set('driver.name', profile.driverName);
      if (profile.assistantName) settings.set('assistant.name', profile.assistantName);
    } else if (!garage.list({ includeArchived: true }).length) {
      await garage.save({ nickname: 'Renegade', tech: { make: 'Jeep', model: 'Renegade', year: 2016, fuelType: 'flex', aspiration: 'natural' }, appearance: { silhouette: 'suv', color: '#2EE6D6' } });
    }
    await db.put('kv', { key, value: true });
  } catch (err) {
    console.warn('Não foi possível cadastrar o veículo inicial', err);
  }
  await seedExtraVehicles(db, garage, profile);
}

/**
 * Carros extras do perfil de fábrica (ex.: a Saveiro do serviço na versão EcoSport).
 * Roda também em quem já tem o app instalado: cada carro entra uma única vez, sem trocar o
 * carro ativo e sem mexer nos que já existem. Se o motorista apagar, não volta sozinho.
 */
async function seedExtraVehicles(db, garage, profile) {
  const extras = Array.isArray(profile?.extraVehicles) ? profile.extraVehicles : [];
  for (const ev of extras) {
    if (!ev?.key || !ev.tech) continue;
    const key = `seed.${profile.id}.extra.${ev.key}`;
    try {
      if (await db.get('kv', key)) continue;
      const same = garage.list({ includeArchived: true }).find((v) => v.tech?.make === ev.tech.make && v.tech?.model === ev.tech.model && Number(v.tech?.year) === Number(ev.tech.year));
      if (!same) {
        const { key: _k, ...vehicle } = ev;
        await garage.save(vehicle);
      }
      await db.put('kv', { key, value: true });
    } catch (err) {
      console.warn('Não foi possível cadastrar o carro extra', ev.key, err);
    }
  }
}

async function bootDb() {
  try {
    return await createDatabase();
  } catch (err) {
    console.warn('Armazenamento persistente indisponível', err);
    return createDatabase({ forceMemory: true });
  }
}

function openAlertsPanel(ctx) {
  const body = h('div', { class: 'alerts-panel' });
  const paint = () => {
    const list = ctx.alerts.list();
    clear(body);
    if (!list.length) body.append(h('div', { class: 'empty' }, ic('check', 28), h('p', {}, 'Nenhum alerta ativo.')));
    for (const a of list) {
      body.append(h('article', { class: `alert-item lvl-${a.level}` }, h('span', { class: 'ai-ico' }, ic(a.level === 'info' ? 'info' : 'alert', 20)), h('div', {}, h('strong', {}, a.title, a.simulated ? badge('SIMULAÇÃO', 'sim') : null), h('p', {}, a.message)), a.acknowledged ? h('small', { class: 'muted' }, 'Ciente') : h('button', { type: 'button', class: 'btn btn-sm btn-ghost', on: { click: () => ctx.alerts.acknowledge(a.key) } }, 'Ciente')));
    }
  };
  const off = ctx.alerts.on('changed', paint);
  paint();
  return modal({ title: 'Alertas', icon: 'bell', size: 'md', body, onClose: () => off && off() });
}

boot().catch((err) => {
  console.error(err);
  const root = document.getElementById('app');
  clear(root).append(h('div', { class: 'fatal' }, h('h1', {}, 'A Alma do Carro não pôde iniciar'), h('p', {}, err.message), h('p', { class: 'muted' }, 'Abra o arquivo no Chrome (ou pelo endereço do servidor). Veja o README.')));
  document.getElementById('splash')?.remove();
});
