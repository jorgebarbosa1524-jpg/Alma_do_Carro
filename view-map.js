/**
 * Tela "Mapa": mapa aberto (OpenStreetMap), busca de endereço, rota com curvas faladas,
 * rosto do Bolt no canto e faixa com velocidade, temperatura e combustível.
 * O Leaflet só é carregado quando esta tela abre (deixa o app leve na central).
 */
import { h, ic, clear } from './ui.js';
import { createMascot } from './mascot.js';
import { fmtDist, fmtDur, maneuverText, maneuverIcon } from './nav-service.js';

let leafletP = null;
export function ensureLeaflet() {
  if (window.L) return Promise.resolve(window.L);
  if (leafletP) return leafletP;
  leafletP = new Promise((res, rej) => {
    if (!document.querySelector('link[href="leaflet.css"]')) document.head.append(h('link', { rel: 'stylesheet', href: 'leaflet.css' }));
    const s = document.createElement('script');
    s.src = 'leaflet.js';
    s.onload = () => res(window.L);
    s.onerror = () => { leafletP = null; rej(new Error('Não foi possível carregar o mapa.')); };
    document.head.append(s);
  });
  return leafletP;
}

/** Setas das manobras (desenho próprio). */
const ARROWS = {
  straight: '<path d="M12 21V5M6 11l6-6 6 6"/>',
  left: '<path d="M17 21v-7a4 4 0 0 0-4-4H5M10 5 5 10l5 5"/>',
  right: '<path d="M7 21v-7a4 4 0 0 1 4-4h8M14 5l5 5-5 5"/>',
  'slight-left': '<path d="M15 21v-6L7 7M7 13V7h6"/>',
  'slight-right': '<path d="M9 21v-6l8-8M17 13V7h-6"/>',
  uturn: '<path d="M8 21V9a4 4 0 0 1 8 0v6M12 12l4 4 4-4"/>',
  roundabout: '<circle cx="12" cy="9" r="4"/><path d="M12 13v8M16 9h4M17.5 6.5l2.5-2.5"/>',
  flag: '<path d="M6 21V4M6 4h11l-2 4 2 4H6"/>',
};
const arrowSvg = (name, size = 44) => {
  const el = document.createElement('span');
  el.className = 'mv-arrow';
  el.innerHTML = `<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">${ARROWS[name] || ARROWS.straight}</svg>`;
  return el;
};

export function mountMap(root, ctx) {
  const { nav, engine, assistant, settings, voice } = ctx;
  const cleanups = [];
  let map = null, carMarker = null, routeLine = null, destMarker = null;
  let follow = true;
  let destroyed = false;

  /* ---------- montagem ---------- */
  const mapEl = h('div', { class: 'mapv-map', role: 'application', 'aria-label': 'Mapa' });
  const msg = h('div', { class: 'mapv-msg' }, 'Carregando o mapa…');

  // Jeep (2.9.8): na tela do Android Auto não existe teclado. Tocar na barra abre o microfone
  // para ditar o destino, e o que for dito vai direto para a busca do mapa (sem depender da IA).
  const jeep = (() => { try { return /^(renegade|jeepauto)$/.test(String(window.AlmaAndroid?.flavor?.() || '')); } catch { return false; } })();
  const onCar = () => document.documentElement.classList.contains('alma-car');
  const input = h('input', { type: 'search', class: 'mapv-q', placeholder: 'Para onde vamos? (endereço, lugar, cidade)', enterkeyhint: 'search', autocomplete: 'off',
    on: { focus: () => { if (jeep && onCar()) { input.blur(); carType(); } } } });
  // 2.9.9: na multimídia, a barra abre o teclado do Android Auto; sem ele (ou parado demais), ditado.
  function carType() {
    let ok = false;
    try { ok = !!window.AlmaAndroid?.carKeyboard?.(); } catch { ok = false; }
    if (!ok) dictate();
  }
  const onMapQuery = (e) => { const q = String(e.detail || '').trim(); if (q) useSpoken(q); };
  window.addEventListener('alma:mapquery', onMapQuery);
  cleanups.push(() => window.removeEventListener('alma:mapquery', onMapQuery));
  const results = h('ul', { class: 'mapv-results', hidden: true });
  const micBtn = h('button', { type: 'button', class: 'mapv-ibtn', 'aria-label': 'Falar o destino', title: 'Falar o destino', on: { click: () => talk() } }, ic('mic', 20));
  const goBtn = h('button', { type: 'submit', class: 'mapv-ibtn', 'aria-label': 'Buscar', title: 'Buscar' }, ic('send', 20));
  const form = h('form', { class: 'mapv-search', on: { submit: (e) => { e.preventDefault(); doSearch(input.value); } } }, ic('pin', 18), input, goBtn, micBtn);

  const turnArrow = h('span', { class: 'mapv-turn-ico' });
  const turnDist = h('strong', { class: 'mapv-turn-dist' });
  const turnText = h('span', { class: 'mapv-turn-text' });
  const turn = h('div', { class: 'mapv-turn', hidden: true }, turnArrow, h('div', { class: 'mapv-turn-body' }, turnDist, turnText));

  const vSpeed = h('strong', {}, '—');
  const vTemp = h('strong', {}, '—');
  const vFuel = h('strong', {}, '—');
  const vEta = h('strong', {}, '—');
  const vRest = h('small', {}, '');
  const stat = (label, el, unit = '') => h('div', { class: 'mapv-stat' }, h('small', {}, label), h('span', {}, el, unit ? h('em', {}, unit) : null));
  const stats = h('div', { class: 'mapv-stats' }, stat('Velocidade', vSpeed, 'km/h'), stat('Motor', vTemp, '°C'), stat('Combustível', vFuel, '%'), h('div', { class: 'mapv-stat mapv-eta' }, h('small', {}, 'Chegada'), h('span', {}, vEta), vRest));

  // placa de limite de velocidade da via
  const limitSign = h('div', { class: 'mapv-limit', hidden: true, 'aria-label': 'Limite de velocidade' });
  const alertBar = h('div', { class: 'mapv-alert', hidden: true, role: 'status' });
  const face = createMascot({ size: 84, state: assistant.state });
  face.classList.add('mapv-face');
  const faceBtn = h('button', { type: 'button', class: 'mapv-facebtn', 'aria-label': 'Falar com o Bolt', title: 'Toque para falar com o Bolt', on: { click: () => talk() } }, face);

  const recenter = h('button', { type: 'button', class: 'mapv-fab', 'aria-label': 'Centralizar no carro', title: 'Centralizar', hidden: true, on: { click: () => { follow = true; recenter.hidden = true; applyRotation(); centerOnCar(true); } } }, ic('pin', 22));
  const cancelBtn = h('button', { type: 'button', class: 'mapv-pill mapv-cancel', hidden: true, on: { click: () => nav.cancel() } }, ic('x', 16), 'Encerrar rota');
  const wazeBtn = h('button', { type: 'button', class: 'mapv-pill mapv-waze', hidden: true, on: { click: () => nav.route && nav.openWaze(nav.route.dest) } }, ic('link', 16), 'Abrir no Waze');
  // Direção do carro para cima (como o Waze) ou norte para cima.
  const compass = h('button', { type: 'button', class: 'mapv-fab mapv-compass', 'aria-label': 'Direção do mapa', title: 'Direção do mapa', on: { click: () => { settings.set('nav.headingUp', !settings.get('nav.headingUp', true)); applyRotation(); paintCompass(); } } });
  // Mapa / Satélite.
  const layerBtn = h('button', { type: 'button', class: 'mapv-fab mapv-layers', 'aria-label': 'Tipo de mapa', title: 'Mapa ou satélite', on: { click: () => { settings.set('nav.layer', settings.get('nav.layer', 'mapa') === 'mapa' ? 'satelite' : 'mapa'); useSource(0); paintLayerBtn(); } } });
  const actions = h('div', { class: 'mapv-actions' }, cancelBtn, wazeBtn);

  const wrap = h('section', { class: 'mapv' }, mapEl, msg, h('div', { class: 'mapv-top' }, form, results, turn), h('div', { class: 'mapv-fabs' }, compass, layerBtn, recenter), actions, h('div', { class: 'mapv-bottom' }, faceBtn, limitSign, stats), alertBar);
  clear(root).append(wrap);

  /* ---------- mapa ---------- */
  ensureLeaflet().then((L) => {
    if (destroyed) return;
    msg.hidden = true;
    const start = nav.pos ? [nav.pos.lat, nav.pos.lon] : (settings.get('nav.lastCenter', null) || [-15.79, -47.88]);
    map = L.map(mapEl, { zoomControl: false, attributionControl: true, zoomSnap: 0.5 }).setView(start, nav.pos ? 16 : (settings.get('nav.lastCenter', null) ? 14 : 4));
    useSource(0);
    applyRotation();
    map.on('dragstart', () => { follow = false; recenter.hidden = false; applyRotation(); });
    map.on('click', () => { results.hidden = true; });
    if (nav.route) drawRoute(nav.route);
    if (nav.pos) onPos(nav.pos);
    setTimeout(() => map && map.invalidateSize(), 300);
  }).catch((e) => { msg.textContent = `${e.message} Confira a internet.`; });

  /* ---------- camadas: mapa (OpenStreetMap) ou satélite (Esri), sem chave ---------- */
  const SOURCES = {
    mapa: [
      [['https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, attribution: '© OpenStreetMap' }]],
      [['https://{s}.tile.openstreetmap.fr/osmfr/{z}/{x}/{y}.png', { subdomains: 'abc', maxZoom: 19, attribution: '© OpenStreetMap France' }]],
      [['https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/{z}/{y}/{x}', { maxZoom: 19, attribution: '© Esri · © OpenStreetMap' }]],
    ],
    satelite: [
      [
        ['https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}', { maxZoom: 19, maxNativeZoom: 18, attribution: '© Esri, Maxar, Earthstar' }],
        ['https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Transportation/MapServer/tile/{z}/{y}/{x}', { maxZoom: 19, maxNativeZoom: 18 }],
        ['https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}', { maxZoom: 19, maxNativeZoom: 18 }],
      ],
    ],
  };
  let layers = [], srcIdx = 0, tileErr = 0, tileOk = 0;
  function useSource(k) {
    if (!map || !window.L) return;
    const L = window.L;
    srcIdx = k;
    tileErr = 0; tileOk = 0;
    for (const l of layers) map.removeLayer(l);
    layers = [];
    const kind = settings.get('nav.layer', 'mapa') === 'satelite' ? 'satelite' : 'mapa';
    const list = SOURCES[kind];
    for (const [url, opt] of list[Math.min(k, list.length - 1)]) {
      const l = L.tileLayer(url, opt);
      l.on('tileload', () => { tileOk++; });
      l.on('tileerror', () => {
        if (++tileErr >= 6 && tileOk < 3 && srcIdx < list.length - 1) useSource(srcIdx + 1);
      });
      l.addTo(map);
      layers.push(l);
    }
    wrap.classList.toggle('mapv-dark', kind === 'mapa' && document.documentElement.dataset.theme !== 'light');
  }
  function paintLayerBtn() {
    const sat = settings.get('nav.layer', 'mapa') === 'satelite';
    clear(layerBtn).append(h('span', { class: 'mapv-fab-txt' }, sat ? 'Mapa' : 'Satélite'));
  }

  /* ---------- direção: carro para cima ou norte para cima ---------- */
  let rot = 0;
  function applyRotation() {
    const headingUp = settings.get('nav.headingUp', true) && follow;
    const hd = nav.pos?.heading;
    const want = headingUp && Number.isFinite(hd) ? -hd : 0;
    // gira pelo caminho mais curto; mudanças pequenas são ignoradas (menos tremida e mais leve)
    let d = ((want - rot) % 360 + 540) % 360 - 180;
    if (Math.abs(d) < 6 && mapEl.classList.contains('is-rot') === headingUp) return;
    rot += d;
    if (mapEl.classList.contains('is-rot') !== headingUp) {
      mapEl.classList.toggle('is-rot', headingUp);
      if (map) { const c = map.getCenter(); map.invalidateSize(false); map.setView(c, map.getZoom(), { animate: false }); }
    }
    mapEl.style.setProperty('--rot', `${rot}deg`);
    compass.style.setProperty('--rot', `${headingUp ? rot : 0}deg`);
  }
  function paintCompass() {
    const up = settings.get('nav.headingUp', true);
    clear(compass).append(h('span', { class: 'mapv-needle', 'aria-hidden': 'true' }), h('span', { class: 'mapv-fab-txt' }, up ? 'Carro' : 'Norte'));
  }

  function carIcon(L, heading) {
    return L.divIcon({ className: 'mapv-car', iconSize: [34, 34], iconAnchor: [17, 17], html: `<span style="transform:rotate(${Number.isFinite(heading) ? heading : 0}deg)"><svg viewBox="0 0 24 24" width="34" height="34"><path d="M12 2 20 21l-8-4.5L4 21z" fill="#3EE2FF" stroke="#03141c" stroke-width="1.4" stroke-linejoin="round"/></svg></span>` });
  }

  function onPos(p) {
    if (!map || !window.L) return;
    const L = window.L;
    const ll = [p.lat, p.lon];
    if (!carMarker) carMarker = L.marker(ll, { icon: carIcon(L, p.heading), interactive: false, keyboard: false, zIndexOffset: 1000 }).addTo(map);
    else { carMarker.setLatLng(ll); carMarker.setIcon(carIcon(L, p.heading)); }
    applyRotation();
    centerOnCar(false);
    settings.set('nav.lastCenter', [Number(p.lat.toFixed(3)), Number(p.lon.toFixed(3))]);
  }

  function centerOnCar(force) {
    if (!map || !nav.pos || (!follow && !force)) return;
    const z = nav.route ? ((nav.pos.speed || 0) > 80 ? 15.5 : 17) : Math.max(map.getZoom(), 15);
    map.setView([nav.pos.lat, nav.pos.lon], force ? z : (nav.route ? z : map.getZoom()), { animate: !force, duration: 0.4, easeLinearity: 1 });
  }

  function drawRoute(r) {
    if (!map || !window.L) return;
    const L = window.L;
    routeLine?.remove(); destMarker?.remove();
    routeLine = null; destMarker = null;
    if (!r) return;
    routeLine = L.polyline(r.coords, { color: '#3EE2FF', weight: 8, opacity: 0.9, lineCap: 'round', lineJoin: 'round' }).addTo(map);
    destMarker = L.marker([r.dest.lat, r.dest.lon], { icon: L.divIcon({ className: 'mapv-dest', iconSize: [30, 30], iconAnchor: [15, 28], html: '<svg viewBox="0 0 24 24" width="30" height="30"><path d="M12 22s7-7.2 7-12.5A7 7 0 0 0 5 9.5C5 14.8 12 22 12 22z" fill="#FF4756" stroke="#fff" stroke-width="1.3"/><circle cx="12" cy="9.5" r="2.6" fill="#fff"/></svg>' }) }).addTo(map);
    if (nav.pos) { follow = true; centerOnCar(true); } else map.fitBounds(routeLine.getBounds(), { padding: [60, 60] });
  }

  /* ---------- painel de rota ---------- */
  function paintRoute() {
    const on = !!nav.route;
    turn.hidden = !on;
    cancelBtn.hidden = !on;
    wazeBtn.hidden = !on;
    if (!on) { vEta.textContent = '—'; vRest.textContent = ''; }
  }

  function paintProgress(pr) {
    if (!pr) return;
    clear(turnArrow).append(arrowSvg(maneuverIcon(pr.step)));
    turnDist.textContent = fmtDist(pr.distance);
    const t = maneuverText(pr.step);
    turnText.textContent = t.charAt(0).toUpperCase() + t.slice(1);
    turn.classList.toggle('is-off', !!pr.offRoute);
    if (pr.remaining) {
      const eta = new Date(Date.now() + pr.remaining.duration * 1000);
      vEta.textContent = `${eta.getHours()}:${String(eta.getMinutes()).padStart(2, '0')}`;
      vRest.textContent = `${fmtDist(pr.remaining.distance)} · ${fmtDur(pr.remaining.duration)}`;
    }
  }

  function paintStats() {
    const sp = engine.value('speed') ?? (nav.pos?.speed != null ? nav.pos.speed : null);
    vSpeed.textContent = sp == null ? '—' : String(Math.round(sp));
    const tc = engine.value('coolantTemp');
    vTemp.textContent = tc == null ? '—' : String(Math.round(tc));
    const fl = engine.value('fuelLevel');
    vFuel.textContent = fl == null ? '—' : String(Math.round(fl));
  }

  /* ---------- busca ---------- */
  async function doSearch(q) {
    q = String(q || '').trim();
    if (!q) return;
    input.blur();
    clear(results).append(h('li', { class: 'mapv-r-info' }, 'Procurando…'));
    results.hidden = false;
    try {
      const list = await nav.search(q);
      clear(results);
      if (!list.length) { results.append(h('li', { class: 'mapv-r-info' }, `Não encontrei "${q}".`)); return; }
      for (const r of list) {
        results.append(h('li', { class: 'mapv-r' },
          h('button', { type: 'button', class: 'mapv-r-main', on: { click: () => start(r) } },
            h('strong', {}, r.title), h('small', {}, [r.sub, r.d != null ? fmtDist(r.d) : ''].filter(Boolean).join(' · '))),
          starBtn(r),
          h('button', { type: 'button', class: 'mapv-r-go', on: { click: () => start(r) } }, 'Ir'),
          h('button', { type: 'button', class: 'mapv-r-waze', title: 'Abrir no Waze', on: { click: () => { results.hidden = true; nav.addRecent(r); nav.openWaze(r); } } }, 'Waze')));
      }
    } catch (e) {
      clear(results).append(h('li', { class: 'mapv-r-info' }, `Erro na busca: ${e.message}. Confira a internet.`));
    }
  }

  /* ---------- favoritos e histórico ---------- */
  function starBtn(r) {
    const b = h('button', { type: 'button', class: 'mapv-r-star', 'aria-label': 'Favoritar', title: 'Favoritar' });
    const paint = () => { const on = nav.isFav(r); b.textContent = on ? '★' : '☆'; b.classList.toggle('is-on', on); b.title = on ? 'Tirar dos favoritos' : 'Salvar nos favoritos'; };
    b.addEventListener('click', (e) => { e.stopPropagation(); nav.toggleFav(r); paint(); });
    paint();
    return b;
  }

  /** Lista de favoritos e recentes (aparece ao tocar na busca vazia). */
  function showPlaces() {
    const favs = nav.favorites();
    const recs = nav.recents().filter((r) => !nav.isFav(r));
    clear(results);
    if (!favs.length && !recs.length) {
      results.append(h('li', { class: 'mapv-r-info' }, 'Os lugares que você buscar aparecem aqui. Toque na ☆ para salvar nos favoritos.'));
      results.hidden = false;
      return;
    }
    const item = (r, { fav }) => {
      const nameIn = h('input', { class: 'mapv-r-rename', value: r.name || '', placeholder: 'Nome (ex.: Casa, Trabalho)', hidden: true, on: {
        keydown: (e) => { if (e.key === 'Enter') { e.preventDefault(); nameIn.blur(); } },
        blur: () => { nav.renameFav(r, nameIn.value); showPlaces(); },
      } });
      return h('li', { class: 'mapv-r' },
        h('button', { type: 'button', class: 'mapv-r-main', on: { click: () => start({ ...r, title: r.name || r.title }) } },
          h('strong', {}, (fav ? '★ ' : '🕘 ') + (r.name || r.title)), h('small', {}, r.name ? [r.title, r.sub].filter(Boolean).join(' · ') : r.sub || '')),
        nameIn,
        fav ? h('button', { type: 'button', class: 'mapv-r-star', title: 'Dar um nome (ex.: Casa)', on: { click: (e) => { e.stopPropagation(); nameIn.hidden = false; nameIn.focus(); } } }, '✎') : starBtn(r),
        h('button', { type: 'button', class: 'mapv-r-go', on: { click: () => start({ ...r, title: r.name || r.title }) } }, 'Ir'),
        h('button', { type: 'button', class: 'mapv-r-waze', on: { click: () => { results.hidden = true; nav.openWaze(r); } } }, 'Waze'),
        h('button', { type: 'button', class: 'mapv-r-del', 'aria-label': 'Apagar', title: fav ? 'Tirar dos favoritos' : 'Apagar do histórico', on: { click: (e) => { e.stopPropagation(); if (fav) nav.toggleFav(r); else nav.removeRecent(r); showPlaces(); } } }, '✕'));
    };
    if (favs.length) { results.append(h('li', { class: 'mapv-r-head' }, 'Favoritos')); favs.forEach((r) => results.append(item(r, { fav: true }))); }
    if (recs.length) {
      results.append(h('li', { class: 'mapv-r-head' }, h('span', {}, 'Recentes'), h('button', { type: 'button', class: 'mapv-r-clear', on: { click: () => { nav.clearRecents(); showPlaces(); } } }, 'Limpar')));
      recs.forEach((r) => results.append(item(r, { fav: false })));
    }
    results.hidden = false;
  }
  input.addEventListener('focus', () => { if (!input.value.trim() || results.hidden) showPlaces(); });
  input.addEventListener('input', () => { if (!input.value.trim()) showPlaces(); });
  const placesBtn = h('button', { type: 'button', class: 'mapv-ibtn', 'aria-label': 'Favoritos e recentes', title: 'Favoritos e recentes', on: { click: () => (results.hidden ? showPlaces() : (results.hidden = true)) } }, '★');
  form.insertBefore(placesBtn, goBtn);

  async function start(dest) {
    results.hidden = true;
    input.value = dest.title;
    try {
      await nav.routeTo(dest);
    } catch (e) {
      nav.say(e.message);
    }
  }

  // 2.9.9: o ditado junta as partes. O reconhecedor de voz fecha na primeira pausa (o número da
  // casa ficava de fora): depois de cada parte o microfone reabre por alguns segundos e o que vier
  // é somado. Termina quando ninguém fala mais.
  function dictate() {
    if (!voice.sttSupported) return;
    if (voice.speaking) voice.cancelSpeech();
    const PH = 'Para onde vamos? (endereço, lugar, cidade)';
    input.value = '';
    input.placeholder = 'Abrindo o microfone…';
    const parts = [];
    let done = false, waitT = null, rounds = 0;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(waitT);
      offR?.(); offL?.();
      assistant.voiceCapture = null;
      input.placeholder = PH;
      const text = parts.join(' ').replace(/\s+/g, ' ').trim();
      if (voice.listening && !voice.convo) voice.stopListening();
      if (text) useSpoken(text);
    };
    const listenAgain = () => {
      if (done) return;
      assistant.voiceCapture = () => true;
      if (!voice.listening) voice.startListening({ mode: 'tap' });
    };
    const offL = voice.on('listening', (on) => {
      if (done) return;
      if (on) input.placeholder = parts.length ? 'Continue… (ou espere para buscar)' : 'Pode falar o endereço';
    });
    const offR = voice.on('result', ({ text, final }) => {
      if (done) return;
      if (!final) { input.value = [...parts, String(text || '')].join(' '); return; }
      const t = String(text || '').trim();
      if (t) parts.push(t);
      input.value = parts.join(' ');
      clearTimeout(waitT);
      if (++rounds >= 4) { finish(); return; }
      // reabre para o resto do endereço; sem fala em ~4 s, busca o que já tem
      setTimeout(listenAgain, 250);
      waitT = setTimeout(finish, 4500);
    });
    // o Bolt não responde a essas frases: elas são só o endereço
    assistant.voiceCapture = () => true;
    waitT = setTimeout(finish, 15000);
    if (voice.convo && voice.listening) return; // conversa ligada: o microfone já está aberto
    if (voice.listening) voice.stopListening();
    setTimeout(() => voice.startListening({ mode: 'tap' }), 150);
  }

  async function useSpoken(raw) {
    const t = raw.replace(/^\s*(bolt[,.]?\s*)?/i, '')
      .replace(/^(me leva|me leve|leva|vamos|vai|ir|quero ir|coloca|coloque|p[oõ]e|bota)\s+(o |a )?(endere[cç]o |rota |caminho |destino )?(de |da |do |para |pra |pro |at[eé] |ao |a |em )?/i, '')
      .replace(/^(minha |meu |o |a )/i, '').trim();
    if (!t) return;
    input.value = t;
    const saved = nav.findSaved(t);
    if (saved) { start({ ...saved, title: saved.name || saved.title }); return; }
    if (/^(casa|trabalho|servi[cç]o|empresa|academia|escola|faculdade)$/i.test(t)) {
      nav.say(`Ainda não tenho "${t}" salvo. Procure o endereço e toque na estrela para salvar com esse nome.`);
      return;
    }
    await doSearch(t);
    if (!results.hidden && results.querySelector('.mapv-r')) nav.say('Achei. Toque no destino para ir.');
  }

  function talk() {
    if (jeep && onCar()) { dictate(); return; }
    if (!voice.sttSupported) return;
    if (voice.speaking) voice.cancelSpeech();
    if (!voice.convo && !voice.listening) voice.startListening({ mode: 'tap' });
  }

  /* ---------- radares e ocorrências ---------- */
  let camLayer = null, incLayer = null, alertT = null;
  function drawCameras(list) {
    if (!map || !window.L) return;
    const L = window.L;
    camLayer?.remove();
    camLayer = L.layerGroup((list || []).map((c) => L.marker([c.lat, c.lon], { interactive: false, keyboard: false, icon: L.divIcon({ className: 'mapv-cam', iconSize: [28, 28], iconAnchor: [14, 14], html: `<span>${c.max || '📷'}</span>` }) }))).addTo(map);
  }
  const INC_ICON = { 1: '💥', 6: '🐢', 7: '🚧', 8: '⛔', 9: '🚧', 14: '🚗', 3: '⚠️', 11: '🌊' };
  function drawIncidents(list) {
    if (!map || !window.L) return;
    const L = window.L;
    incLayer?.remove();
    incLayer = L.layerGroup((list || []).flatMap((i) => {
      const out = [];
      if (i.points.length > 1 && i.cat === 6) out.push(L.polyline(i.points.map((p) => [p.lat, p.lon]), { color: '#FF8A3D', weight: 7, opacity: 0.8, interactive: false }));
      out.push(L.marker([i.points[0].lat, i.points[0].lon], { interactive: false, icon: L.divIcon({ className: 'mapv-inc', iconSize: [30, 30], iconAnchor: [15, 15], html: `<span>${INC_ICON[i.cat] || '⚠️'}</span>` }) }));
      return out;
    })).addTo(map);
  }
  function paintLimit(v) {
    limitSign.hidden = !v;
    limitSign.textContent = v ? String(v) : '';
    const sp = nav.pos?.speed;
    limitSign.classList.toggle('is-over', !!(v && sp != null && sp > v + 5));
  }
  function showAlert(t) {
    alertBar.textContent = t;
    alertBar.hidden = false;
    clearTimeout(alertT);
    alertT = setTimeout(() => { alertBar.hidden = true; }, 7000);
  }
  const ra = ctx.roadAlerts;
  if (ra) {
    cleanups.push(ra.on('cameras', drawCameras), ra.on('incidents', drawIncidents), ra.on('limit', paintLimit), ra.on('say', showAlert));
    const waitMap = setInterval(() => { if (map) { clearInterval(waitMap); drawCameras(ra.cameras); drawIncidents(ra.incidents); } }, 500);
    cleanups.push(() => clearInterval(waitMap));
    paintLimit(ra.limit);
  }

  /* ---------- eventos ---------- */
  nav.startGps();
  cleanups.push(
    nav.on('position', (p) => { onPos(p); if (ra) paintLimit(ra.limit); }),
    nav.on('route', (r) => { drawRoute(r); paintRoute(); }),
    nav.on('progress', (pr) => { paintProgress(pr); centerOnCar(false); }),
    nav.on('gps-error', (m) => { if (!nav.pos) { msg.hidden = false; msg.textContent = m; } }),
    assistant.on('state', (s) => face.setState(s)),
    engine.on('update', paintStats),
  );
  const statT = setInterval(paintStats, 1000);
  paintRoute();
  paintStats();
  paintCompass();
  paintLayerBtn();

  return {
    destroy() {
      destroyed = true;
      clearInterval(statT);
      for (const off of cleanups) try { off?.(); } catch { /* ignora */ }
      try { map?.remove(); } catch { /* ignora */ }
      map = null;
    },
  };
}
