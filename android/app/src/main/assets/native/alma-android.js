/*
 * Alma do Carro — ponte do app Android.
 * Carregado antes do app.js somente dentro do app Android. Não altera o projeto web:
 * apenas oferece, com recursos nativos do Android, o que o WebView não tem
 * (voz, Bluetooth/Wi-Fi do OBD2) e liga o painel à tela do Android Auto.
 */
(function () {
  'use strict';
  var A = window.AlmaAndroid;
  if (!A) return;
  var N = (window.__almaNative = window.__almaNative || {});
  /** "completa" (Jeep, Civic) ou "ecosport". */
  var EDITION = (function () { try { return String(A.edition ? A.edition() : 'completa'); } catch (e) { return 'completa'; } })();

  function parse(s, d) { try { return s ? JSON.parse(s) : d; } catch (e) { return d; } }
  function listen(target, type, fn) { (target._l[type] = target._l[type] || []).push(fn); }
  function unlisten(target, type, fn) { var a = target._l[type]; if (a) { var i = a.indexOf(fn); if (i >= 0) a.splice(i, 1); } }
  function fire(target, type, extra) {
    var ev = extra || {};
    ev.type = type;
    ev.target = target;
    try { if (typeof target['on' + type] === 'function') target['on' + type](ev); } catch (e) { console.error(e); }
    var list = (target._l && target._l[type]) || [];
    list.slice().forEach(function (fn) { try { fn.call(target, ev); } catch (e) { console.error(e); } });
  }

  /* No app nativo a fala não depende de um toque na tela (o navegador exige; aqui não). */
  try {
    Object.defineProperty(navigator, 'userActivation', { configurable: true, get: function () { return { hasBeenActive: true, isActive: true }; } });
  } catch (e) { /* ignora */ }

  /* ============ DIAGNÓSTICO DE VOZ (linha discreta no rodapé, some sozinha) ============ */
  var diagEl = null, diagT = null, diagHist = [];
  // Desligado: a linha de diagnóstico cobria a tela da multimídia. Para religar (só para testes):
  // no console do WebView, window.__almaDiagOn = true.
  N.diag = function (msg) {
    if (!window.__almaDiagOn) return;
    try {
      if (!document.body) return;
      if (!diagEl) {
        diagEl = document.createElement('div');
        diagEl.style.cssText = 'position:fixed;left:8px;right:8px;bottom:8px;z-index:2147483647;padding:6px 10px;border-radius:8px;' +
          'background:rgba(0,0,0,.78);color:#9fe8ff;font:12px/1.35 monospace;pointer-events:none;white-space:pre-wrap;';
        document.body.appendChild(diagEl);
      }
      var info = parse(A.voiceInfo ? A.voiceInfo() : '{}', {});
      var d = new Date();
      var hh = ('0' + d.getMinutes()).slice(-2) + ':' + ('0' + d.getSeconds()).slice(-2);
      // Silêncio repetido não empurra os passos importantes para fora da lista.
      var last = diagHist[diagHist.length - 1];
      if (last && last.indexOf('no-speech') >= 0 && msg.indexOf('no-speech') >= 0) diagHist.pop();
      diagHist.push(hh + ' ' + msg);
      while (diagHist.length > 9) diagHist.shift();
      diagEl.textContent = '[voz ' + (info.version || '') + '] escuta: ' + (info.escuta || '?') + ' | fala: ' + (info.fala || '?') + '\n' + diagHist.join('\n');
      diagEl.style.display = 'block';
      clearTimeout(diagT);
      diagT = setTimeout(function () { diagEl.style.display = 'none'; }, 60000);
    } catch (e) { /* ignora */ }
  };

  /* =============================== FALA (speechSynthesis) =============================== */
  function SpeechSynthesisVoice(o) {
    this.name = o.name; this.voiceURI = o.name; this.lang = o.lang;
    this.localService = !!o.localService; this['default'] = !!o['default'];
  }
  var voiceList = parse(A.ttsVoices(), []).map(function (v) { return new SpeechSynthesisVoice(v); });
  var utts = {};
  var useq = 0;
  var currentU = null;

  function SpeechSynthesisUtterance(text) {
    this.text = text == null ? '' : String(text);
    this.lang = 'pt-BR'; this.voice = null; this.rate = 1; this.pitch = 1; this.volume = 1;
    this.onstart = this.onend = this.onerror = this.onpause = this.onresume = this.onboundary = this.onmark = null;
    this._l = {};
  }
  SpeechSynthesisUtterance.prototype.addEventListener = function (t, f) { listen(this, t, f); };
  SpeechSynthesisUtterance.prototype.removeEventListener = function (t, f) { unlisten(this, t, f); };

  var synth = {
    speaking: false, pending: false, paused: false, onvoiceschanged: null, _l: {},
    getVoices: function () { return voiceList.slice(); },
    speak: function (u) {
      var id = 'u' + ++useq;
      utts[id] = u;
      currentU = id;
      synth.pending = true;
      var vol = u.volume == null ? 1 : Number(u.volume);
      A.ttsSpeak(id, String(u.text || ''), String(u.lang || 'pt-BR'), u.voice ? String(u.voice.name) : '', Number(u.rate) || 1, Number(u.pitch) || 1, isNaN(vol) ? 1 : vol);
    },
    cancel: function () { A.ttsCancel(); },
    pause: function () {}, resume: function () {},
    addEventListener: function (t, f) { listen(synth, t, f); },
    removeEventListener: function (t, f) { unlisten(synth, t, f); },
  };
  N.tts = function (id, type, err) {
    var u = utts[id];
    if (!u) return;
    if (type === 'start') {
      N.diag('Bolt começou a falar');
      synth.speaking = true; synth.pending = false;
      fire(u, 'start', { utterance: u });
      return;
    }
    delete utts[id];
    if (currentU === id) { synth.speaking = false; synth.pending = false; currentU = null; }
    if (type === 'error' && err !== 'interrupted') N.diag('erro da fala: ' + err);
    if (type === 'end') fire(u, 'end', { utterance: u });
    else fire(u, 'error', { utterance: u, error: err || 'synthesis-failed' });
  };
  N.voices = function (json) {
    voiceList = parse(json, []).map(function (v) { return new SpeechSynthesisVoice(v); });
    fire(synth, 'voiceschanged');
  };
  try { Object.defineProperty(window, 'speechSynthesis', { configurable: true, get: function () { return synth; } }); } catch (e) { window.speechSynthesis = synth; }
  window.SpeechSynthesisUtterance = SpeechSynthesisUtterance;
  window.SpeechSynthesisVoice = SpeechSynthesisVoice;

  /* ============================ ESCUTA (SpeechRecognition) ============================ */
  var recs = {};
  var rseq = 0;
  var wakeFn = null;
  var lastWakeSignal = 0;
  var lastErrAt = {};
  import('/assets/www/voice.js').then(function (m) { wakeFn = m.extractAfterWake; }).catch(function () {});

  function wakeName() {
    try { return (window.__alma && window.__alma.settings.get('assistant.name', 'Bolt')) || 'Bolt'; } catch (e) { return 'Bolt'; }
  }
  function checkWake(text) {
    if (!text) return;
    var heard = wakeFn ? wakeFn(text, wakeName()) !== null : new RegExp('\\b' + wakeName() + '\\b', 'i').test(text);
    if (heard && Date.now() - lastWakeSignal > 4000) { lastWakeSignal = Date.now(); A.wakeHeard(); N.diag('ouvi o nome "' + wakeName() + '"'); }
  }

  // Depois de "Bolt" (ou do botão), o painel fica esperando a pergunta: aí a escuta precisa rodar
  // mesmo com música tocando.
  function armedNow() {
    try { return !!(window.__alma && window.__alma.voice && (window.__alma.voice.convo || Date.now() < window.__alma.voice.armedUntil)); } catch (e) { return false; }
  }

  function SpeechRecognition() {
    this.lang = 'pt-BR'; this.interimResults = false; this.continuous = false; this.maxAlternatives = 1; this.grammars = null;
    this.onstart = this.onend = this.onresult = this.onerror = this.onnomatch = this.onaudiostart = this.onaudioend = this.onspeechstart = this.onspeechend = this.onsoundstart = this.onsoundend = null;
    this._l = {}; this._id = null; this._run = false; this._started = false; this._ended = false; this._results = [];
  }
  SpeechRecognition.prototype.addEventListener = function (t, f) { listen(this, t, f); };
  SpeechRecognition.prototype.removeEventListener = function (t, f) { unlisten(this, t, f); };
  SpeechRecognition.prototype.start = function () {
    if (this._run) throw new DOMException('O reconhecimento já foi iniciado.', 'InvalidStateError');
    this._run = true; this._ended = false; this._started = false; this._results = [];
    this._session();
  };
  SpeechRecognition.prototype._session = function () {
    this._t0 = Date.now();
    this._heard = false;
    var id = 'r' + ++rseq;
    this._id = id;
    recs[id] = this;
    A.sttStart(id, String(this.lang || 'pt-BR'), !!(this.interimResults || this.continuous), String(wakeName()), !!this.continuous && !armedNow());
  };
  SpeechRecognition.prototype.stop = function () {
    if (!this._run) return;
    this._run = false;
    if (this._id) A.sttStop(this._id); else this._finish();
  };
  SpeechRecognition.prototype.abort = function () {
    var id = this._id;
    this._run = false;
    if (id) A.sttAbort(id); else this._finish();
  };
  SpeechRecognition.prototype._finish = function () {
    if (this._ended) return;
    this._ended = true;
    fire(this, 'end');
  };
  SpeechRecognition.prototype._emitResult = function (text, isFinal) {
    var list = this._results;
    var last = list[list.length - 1];
    var entry = [{ transcript: text, confidence: isFinal ? 0.9 : 0 }];
    entry.isFinal = !!isFinal;
    entry.item = function (i) { return this[i]; };
    var index;
    if (last && !last.isFinal) { list[list.length - 1] = entry; index = list.length - 1; }
    else { list.push(entry); index = list.length - 1; }
    if (!isFinal && !this.interimResults) return;
    var results = list.slice();
    results.item = function (i) { return this[i]; };
    fire(this, 'result', { resultIndex: index, results: results });
  };

  N.stt = function (id, type, a, isFinal, altsJson) {
    var r = recs[id];
    if (!r) return;
    if (type === 'start') {
      if (!r._started) { r._started = true; fire(r, 'start'); fire(r, 'audiostart'); }
      return;
    }
    if (type === 'result') {
      r._heard = true;
      // Entre as interpretações do Google, prefere a que tem o nome do assistente.
      var alts = parse(altsJson, null);
      if (alts && alts.length > 1 && wakeFn) {
        var name = wakeName();
        if (wakeFn(a, name) === null) {
          for (var k = 0; k < alts.length; k++) { if (wakeFn(alts[k], name) !== null) { a = alts[k]; break; } }
        }
      }
      N.diag((isFinal ? 'entendi: "' : 'ouvindo: "') + a + '"');
      r._emitResult(a, isFinal);
      return;
    }
    if (type === 'error') {
      var code = a || 'aborted';
      // Erro 7 depois de um texto provisório: usa esse texto como frase final em vez do erro.
      if (code === 'no-speech') {
        var pl = r._results, pend = pl[pl.length - 1];
        if (pend && !pend.isFinal && pend[0] && String(pend[0].transcript || '').trim()) {
          N.diag('entendi: "' + pend[0].transcript + '"');
          r._emitResult(String(pend[0].transcript), true);
          return;
        }
      }
      // Escuta contínua: silêncio e reinícios são normais, não viram aviso na tela.
      if (r.continuous && r._run && (code === 'no-speech' || code === 'aborted')) return;
      if (r.continuous && r._run && code === 'network') {
        if (Date.now() - (lastErrAt[code] || 0) < 60000) return;
        lastErrAt[code] = Date.now();
      }
      if (code === 'not-allowed' || code === 'service-not-allowed' || code === 'audio-capture') r._run = false;
      fire(r, 'error', { error: code, message: '' });
      return;
    }
    if (type === 'end') {
      delete recs[id];
      if (r._id !== id) return;
      r._id = null;
      // O Google às vezes mostra a frase só como texto provisório e encerra com erro 7, sem
      // confirmar. Nesse caso, a última frase entendida vale como frase final.
      var list = r._results, last = list[list.length - 1];
      if (last && !last.isFinal && last[0] && String(last[0].transcript || '').trim() && (r._run || !r.continuous)) {
        N.diag('entendi: "' + last[0].transcript + '"');
        r._emitResult(String(last[0].transcript), true);
      }
      if (r.continuous && r._run) {
        // Se o reconhecimento falhar logo de cara, espera cada vez mais antes de tentar de novo
        // (evita um laço de reinícios que trava o app).
        var quick = !r._heard && Date.now() - (r._t0 || 0) < 1500;
        r._backoff = quick ? Math.min((r._backoff || 150) * 2, 5000) : 120;
        setTimeout(function () { if (r._run && !r._id) r._session(); }, r._backoff);
        return;
      }
      r._run = false;
      r._finish();
    }
  };
  window.SpeechRecognition = SpeechRecognition;
  window.webkitSpeechRecognition = SpeechRecognition;

  /* ================================ OBD2 (BoltNative) ================================ */
  var cbs = {};
  var cseq = 0;
  var obdListener = null;
  function call(fn, args) {
    return new Promise(function (resolve, reject) {
      var id = 'c' + ++cseq;
      cbs[id] = { resolve: resolve, reject: reject };
      try { A[fn].apply(A, [id].concat(args)); } catch (e) { delete cbs[id]; reject(e); }
    });
  }
  N.cb = function (id, ok, payload) {
    var c = cbs[id];
    if (!c) return;
    delete cbs[id];
    var v = typeof payload === 'string' ? parse(payload, payload) : payload;
    if (ok) c.resolve(v);
    else c.reject(new Error(typeof v === 'string' ? v : (v && v.message) || 'Falha na ponte nativa'));
  };
  N.obdData = function (t) { if (obdListener && obdListener.onData) obdListener.onData(t); };
  N.obdClose = function (r) { if (obdListener && obdListener.onClose) obdListener.onClose(r); };
  window.BoltNative = {
    capabilities: parse(A.capabilities(), {}),
    listDevices: function (mode) { return call('obdList', [String(mode || 'spp')]); },
    connect: function (mode, address) { return call('obdConnect', [String(mode || 'spp'), String(address || '')]); },
    write: function (text) { return call('obdWrite', [String(text)]); },
    disconnect: function () { return call('obdDisconnect', []); },
    setListener: function (l) { obdListener = l || null; },
    playPcm: function (b64, rate) { return call('playPcm', [String(b64), Number(rate) || 24000]); },
    media: {
      state: function () { try { return JSON.parse(A.mediaState() || '{}'); } catch (e) { return {}; } },
      cmd: function (c) { try { A.mediaCmd(String(c)); } catch (e) { /* ignora */ } },
      apps: function () { try { return JSON.parse(A.mediaApps() || '[]'); } catch (e) { return []; } },
      launch: function (p) { try { return !!A.mediaLaunch(String(p)); } catch (e) { return false; } },
      requestAccess: function () { try { A.mediaRequestAccess(); } catch (e) { /* ignora */ } },
      playSearch: function (app, q) { try { return String(A.mediaPlaySearch(String(app || 'spotify'), String(q))); } catch (e) { return 'erro'; } },
      video: function (q) { try { return !!A.mediaVideo(String(q)); } catch (e) { return false; } },
    },
    // Android Auto só existe na edição completa (hoje: Civic)
    aa: EDITION !== 'completa' ? undefined : function (on) { try { if (on === undefined) return !!A.aaEnabled(); A.setAaEnabled(!!on); return !!on; } catch (e) { return false; } },
    edition: EDITION,
    openInternet: function () { try { A.openInternet(); } catch (e) { /* ignora */ } },
    // Abrir o Bolt sozinho quando a central liga (Jeep e EcoSport)
    autoOpen: EDITION === 'completa' ? undefined : function (on) { try { if (on === undefined) return !!A.autoOpen(); A.setAutoOpen(!!on); return !!on; } catch (e) { return false; } },
    canAutoOpen: function () { try { return !!A.canAutoOpen(); } catch (e) { return false; } },
    askOverlay: function () { try { A.askOverlay(); } catch (e) { /* ignora */ } },
    hasInternet: function () { try { return !!A.hasInternet(); } catch (e) { return true; } },
    quit: function () { try { A.quitApp(); } catch (e) { /* ignora */ } },
    stopPcm: function () { try { A.stopPcm(); } catch (e) { /* ignora */ } },
    openExternal: function (url) { try { return !!A.openExternal(String(url)); } catch (e) { return false; } },
  };

  /* ============================ painel ↔ Android Auto ============================ */
  // Jeep Auto (2.9.4): painel na tela do Android Auto. Lá as transições de opacidade às vezes
  // param no meio e a tela de espera ficava transparente, encavalada por cima do painel.
  var vpOrig = null;
  function fitCar(m, cssW, n) {
    setTimeout(function () {
      try {
        if (!document.documentElement.classList.contains('alma-car')) return;
        var vv = window.visualViewport;
        var seen = vv ? vv.width : window.innerWidth;
        var cur = /initial-scale=([0-9.]+)/.exec(m.getAttribute('content') || '');
        if (!seen || !cur) return;
        var r = seen / cssW;
        if (Math.abs(r - 1) < 0.015) return;
        var s = Math.round(parseFloat(cur[1]) * r * 1000) / 1000;
        m.setAttribute('content', 'width=' + cssW + ', initial-scale=' + s + ', minimum-scale=' + s + ', maximum-scale=' + s + ', user-scalable=no, viewport-fit=cover');
        window.dispatchEvent(new Event('resize'));
        if (n < 2) fitCar(m, cssW, n + 1);
      } catch (e) { /* ignora */ }
    }, 400);
  }
  N.carMode = function (on, pxW, cssW) {
    try {
      document.documentElement.classList.toggle('alma-car', !!on);
      var sb = app && app.standby;
      if (on && sb && sb.active && sb.root) sb.root.classList.add('is-on');
      // 2.9.6: largura fixa na multimídia (a escala do WebView fica presa na do celular)
      var m = document.querySelector('meta[name=viewport]');
      if (m) {
        if (vpOrig === null) vpOrig = m.getAttribute('content');
        var c = vpOrig;
        if (on && pxW > 0 && cssW > 0) {
          var s = Math.round((pxW / (window.devicePixelRatio || 1)) / cssW * 1000) / 1000;
          c = 'width=' + cssW + ', initial-scale=' + s + ', minimum-scale=' + s + ', maximum-scale=' + s + ', user-scalable=no, viewport-fit=cover';
        }
        if (m.getAttribute('content') !== c) { m.setAttribute('content', c); setTimeout(function () { window.dispatchEvent(new Event('resize')); }, 50); }
        // 2.9.7: confere o que ficou visível. Se sobrou faixa preta (ou cortou), corrige a escala
        // pela diferença medida, até 3 vezes.
        if (on && pxW > 0 && cssW > 0) fitCar(m, cssW, 0);
      }
    } catch (e) { /* ignora */ }
  };
  // Jeep Auto (2.9.9): texto digitado no teclado do Android Auto vai para a busca do mapa.
  N.mapQuery = function (q) {
    try { window.dispatchEvent(new CustomEvent('alma:mapquery', { detail: String(q || '') })); } catch (e) { /* ignora */ }
  };
  N.scroll = function (x, y, dx, dy) {
    var el = document.elementFromPoint(x, y);
    while (el && el !== document.body && el !== document.documentElement) {
      var s = getComputedStyle(el);
      var canY = /(auto|scroll)/.test(s.overflowY) && el.scrollHeight > el.clientHeight;
      var canX = /(auto|scroll)/.test(s.overflowX) && el.scrollWidth > el.clientWidth;
      if (canY || canX) { el.scrollBy(dx, dy); return; }
      el = el.parentElement;
    }
    window.scrollBy(dx, dy);
  };

  var app = null;
  N.command = function (name) {
    if (!app) return;
    try {
      if (name === 'talk') {
        var v = app.voice;
        if (v.listening && v.continuous) v.emit('wake', { command: '', transcript: '' });
        else { v.stopListening(); setTimeout(function () { v.startListening({ mode: 'tap' }); }, 150); }
      } else if (name === 'micoff') {
        // O app saiu da tela: solta o microfone (o Spotify e os outros apps voltam a ter o som).
        var vv = app.voice;
        if (vv.convo) vv.setConvo(false);
        else if (vv.listening && !vv.continuous) vv.stopListening();
      } else if (name === 'mic') {
        app.voice.setConvo(!app.voice.convo);
      } else if (name === 'standby' && app.standby) {
        app.standby.toggle();
      } else if (name === 'face' && app.standby) {
        // Multimídia: abre direto na tela do Bolt (a mais leve).
        if (!app.standby.active) app.standby.enter();
        if (document.documentElement.classList.contains('alma-car') && app.standby.root) app.standby.root.classList.add('is-on');
      } else if (name === 'settings') {
        if (app.standby && app.standby.active) app.standby.exit();
        if (app.navigate) app.navigate('settings');
      }
    } catch (e) { console.error(e); }
  };

  function maybeListen() {
    try {
      var a = app;
      if (!a.assistant.enabled || !a.voice.sttSupported) return;
      if (!a.settings.get('assistant.micEnabled', false) || a.settings.get('assistant.listenMode', 'tap') !== 'continuous') return;
      if (!a.voice.listening && !a.voice.wantListening) a.voice.startListening({ mode: 'continuous' });
    } catch (e) { /* ignora */ }
  }
  N.permissionsChanged = function () { if (app) setTimeout(maybeListen, 500); };
  // Ligou o microfone ou a escuta contínua em qualquer tela: começa a ouvir na hora.
  function watchMicSettings(a) {
    try {
      a.settings.on('change', function (path) {
        var p = String(path || '');
        if (p.indexOf('assistant.micEnabled') === 0 || p.indexOf('assistant.listenMode') === 0 || p === 'assistant') setTimeout(maybeListen, 300);
      });
    } catch (e) { /* ignora */ }
  }

  var waitT = setInterval(function () {
    var a = window.__alma;
    if (!a || !a.assistant || !a.voice || !a.settings || !a.alerts) return;
    clearInterval(waitT);
    app = a;
    // Abre no painel. A tela de espera só se o motorista ligar "Abrir na tela de espera" nas configurações
    // (ela também entra sozinha depois de alguns minutos sem uso).
    try {
      if (a.standby && a.settings.get('standby.openOnStart', false)) setTimeout(function () { try { if (!a.standby.active) a.standby.enter(); } catch (e) { /* ignora */ } }, 900);
    } catch (e) { /* ignora */ }
    // No navegador a escuta pelo nome só começa depois de um toque; no app ela já começa sozinha.
    setTimeout(maybeListen, 1200);
    watchMicSettings(a);
    var msgs = a.assistant.messages || [];
    var lastId = msgs.length ? msgs[msgs.length - 1].id : null;
    a.assistant.on('messages', function (list) {
      var m = list && list[list.length - 1];
      if (!m || m.id === lastId) return;
      lastId = m.id;
      if (m.role === 'assistant' && m.text) A.assistantMessage(String(m.text));
    });
    try {
      // Só uma chamada confirmada pelo painel pausa a música (antes, qualquer texto provisório pausava).
      a.voice.on('wake', function () {
        if (Date.now() - lastWakeSignal > 4000) { lastWakeSignal = Date.now(); A.wakeHeard(); }
      });
      a.voice.on('wake', function (w) { N.diag('nome reconhecido; pedido: "' + ((w && w.command) || '') + '"'); });
      a.voice.on('result', function (r) { if (r && r.final) N.diag('painel recebeu: "' + (r.text || '') + '"'); });
      a.voice.on('error', function (e) { N.diag('painel: erro de voz ' + JSON.stringify(e || '')); });
      a.assistant.on('messages', function (list) {
        var m = list && list[list.length - 1];
        if (m && m.role === 'assistant') N.diag('Bolt respondeu: "' + String(m.text || '').slice(0, 60) + '"');
      });
    } catch (e) { /* ignora */ }
    a.alerts.on('raised', function (al) {
      if (al) A.alertRaised(String(al.level || ''), String(al.title || ''), String(al.message || ''));
    });
    A.webReady();
    autoConnectObd(a);
    watchObdStall(a);
    watchJourney(a);
    installShutdown(a);
  }, 250);

  /* Vigia do OBD2: "conectado" mas 20 s sem nenhum dado = conexão presa. Reconecta sozinho. */
  function watchObdStall(a) {
    var readySince = 0;
    setInterval(function () {
      try {
        var st = a.obd.status || {};
        if (st.state !== 'ready') { readySince = 0; return; }
        if (!readySince) readySince = Date.now();
        if (a.assistant && a.assistant.busy) return; // checagem em andamento: as leituras param mesmo
        var last = st.lastDataTs || readySince;
        if (Date.now() - last < 20000) return;
        readySince = 0;
        var kind = st.kind || 'spp';
        var spp = A.obdLast && A.obdLast('spp'), ble = A.obdLast && A.obdLast('ble');
        var address = kind === 'spp' ? spp : ble;
        // reconexão rápida pelo endereço salvo (sem seletor e sem prender o Bluetooth por 1 minuto)
        a.obd.disconnect().catch(function () {}).then(function () {
          setTimeout(function () { a.obd.connect(kind, address ? { address: 'auto:' + address } : {}).catch(function () {}); }, 1500);
        });
      } catch (e) { /* ignora */ }
    }, 5000);
  }

  /*
   * OBD2 conecta sozinho: o adaptador que funcionou fica salvo (Bluetooth ou cabo USB).
   * Com o app aberto, o Bolt tenta de tempos em tempos; quando o carro liga (adaptador acorda),
   * a conexão volta sozinha. Se o motorista desconectar na mão, para de tentar até ele conectar de novo.
   */
  function autoConnectObd(a) {
    if (!a.obd || !A.obdLastAny) return;
    var manualOff = false, busy = false, fails = 0, nextAt = Date.now() + 2500, usbWas = false;
    // Fim da jornada: para de procurar o adaptador até o Bolt ser aberto de novo.
    var hold = false;
    N.obdHold = function () {
      hold = true; fails = 0;
      return origDisc().catch(function () {});
    };
    // Abriu o Bolt: volta a procurar na hora (sem precisar ir nas configurações).
    N.appOpened = function () {
      try { window.dispatchEvent(new Event('bolt:opened')); } catch (e) { /* ignora */ }
      if (hold) { hold = false; manualOff = false; }
      fails = 0; nextAt = Math.min(nextAt, Date.now() + 500);
    };
    var origDisc = a.obd.disconnect.bind(a.obd);
    a.obd.disconnect = function () { if (!busy) manualOff = true; return origDisc.apply(null, arguments); };
    var origConn = a.obd.connect.bind(a.obd);
    a.obd.connect = function () { if (!busy) { manualOff = false; fails = 0; } return origConn.apply(null, arguments); };
    function saved() {
      var v = String(A.obdLastAny() || '');
      if (v) { var k = v.indexOf('|'); return { mode: v.slice(0, k), address: v.slice(k + 1) }; }
      var spp = A.obdLast('spp'), ble = A.obdLast('ble');
      if (spp) return { mode: 'spp', address: spp };
      if (ble) return { mode: 'native', address: ble };
      return null;
    }
    setInterval(function () {
      try {
        if (busy || manualOff || !a.settings.get('obd.autoConnect', true)) return;
        if (hold) {
          var vis = false; try { vis = !!(A.appVisible && A.appVisible()); } catch (e) { vis = false; }
          if (!vis) return;
          hold = false; fails = 0; nextAt = 0;
        }
        var st = (a.obd.status && a.obd.status.state) || a.obd.state;
        if (st && st !== 'idle' && st !== 'error' && st !== 'disconnected') { fails = 0; return; }
        var sv = saved();
        if (!sv || !sv.address) return;
        var isUsb = sv.address.indexOf('usb:') === 0;
        var usbNow = isUsb && A.obdUsbPresent && A.obdUsbPresent();
        // cabo USB acabou de aparecer: tenta já
        if (isUsb && usbNow && !usbWas) nextAt = 0;
        usbWas = !!usbNow;
        if (isUsb && !usbNow) return; // cabo não está ligado
        if (Date.now() < nextAt) return;
        busy = true;
        var kind = sv.mode === 'spp' ? 'spp' : 'native';
        origConn(kind, { address: 'auto:' + sv.address }).then(function () {
          busy = false; fails = 0;
        }, function () {
          busy = false; fails++;
          // 15 s, 30 s, até 1 min entre tentativas (carro desligado não fica ocupando o Bluetooth)
          nextAt = Date.now() + Math.min(60000, 15000 * Math.max(1, fails));
        });
      } catch (e) { busy = false; }
    }, 3000);
  }

  /*
   * Jornada: avisa o lado nativo (relógio confiável dos 12 min e serviço em segundo plano).
   * Fim da jornada = viagem já salva -> para de procurar o adaptador, solta o OBD2 e para o serviço.
   */
  /*
   * Encerramento central (edição EcoSport): o lado nativo chama __almaNative.shutdown(motivo)
   * pelo botão ENCERRAR, pelo Encerrar do app ou pelo fim automático dos 12 minutos.
   * Aqui: finaliza e salva a jornada, para a busca do adaptador, solta o OBD2, para voz/GPS
   * e só então confirma (AlmaAndroid.shutdownReady). Protegido contra chamada dupla.
   */
  function installShutdown(a) {
    var running = null;
    N.shutdown = function (reason) {
      if (running) return running;
      var done = function () { running = null; try { A.shutdownReady && A.shutdownReady(); } catch (e) { /* ignora */ } };
      running = (async function () {
        try {
          var t = a.trips;
          if (t && t.active) {
            await t.stop(reason === 'auto' ? 'Fim da jornada (12 min sem comunicação com o carro)' : 'Encerrado pelo botão ENCERRAR');
          }
        } catch (e) { N.diag && N.diag('encerrar: falha ao salvar a jornada: ' + (e && e.message)); }
        try { await (N.obdHold ? N.obdHold() : a.obd.disconnect()); } catch (e) { /* ignora */ }
        try { a.nav && a.nav.cancel && a.nav.cancel({ silent: true }); } catch (e) { /* ignora */ }
        try { a.nav && a.nav.stopGps && a.nav.stopGps(); } catch (e) { /* ignora */ }
        try { a.voice.setConvo && a.voice.setConvo(false); a.voice.stopListening(); a.voice.cancelSpeech(); } catch (e) { /* ignora */ }
        try { a.assistant && a.assistant.stop && a.assistant.stop(); } catch (e) { /* ignora */ }
      })().then(done, done);
      return running;
    };
  }

  function watchJourney(a) {
    var t = a.trips;
    if (!t || !A.journeyOpen) return;
    var lastBeat = 0;
    try {
      a.obd.on('reading', function () {
        var now = Date.now();
        if (now - lastBeat < 4000) return;
        lastBeat = now;
        try { A.obdValid(); } catch (e) { /* ignora */ }
      });
    } catch (e) { /* ignora */ }
    function open(on) { try { A.journeyOpen(!!on); } catch (e) { /* ignora */ } }
    t.on('started', function () { open(true); });
    t.on('resumed', function () { open(true); });
    t.on('discarded', function () { open(false); });
    t.on('stopped', function (trip) {
      if (trip && /12 min sem comunica/.test(trip.stopReason || '')) return; // tratado em journeyEnded
      open(false);
    });
    t.on('journeyEnded', function () {
      N.diag && N.diag('jornada encerrada: 12 min sem comunicação; viagem salva');
      var done = function () { try { A.journeyEnded(); } catch (e) { /* ignora */ } };
      (N.obdHold ? N.obdHold() : Promise.resolve()).then(done, done);
    });
    if (t.active) open(true);
    // Vigia nativo: a página pode ter ficado parada; reavalia a jornada agora.
    N.journeyTimeout = function () {
      try {
        if (!t.active) { A.journeyEnded(); return; }
        t.tick().catch(function () {});
      } catch (e) { /* ignora */ }
    };
  }
})();
