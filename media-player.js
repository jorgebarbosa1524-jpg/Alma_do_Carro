/**
 * Mini player do Bolt: mostra o que está tocando (Spotify, rádio da central, YouTube Music...) e
 * controla tocar/pausar, próxima e anterior sem sair do Bolt. Só no app Android.
 */
import { h, ic, clear } from './ui.js';

const M = () => globalThis.BoltNative?.media || null;

/** Disponível só no app Android. */
export function mediaSupported() {
  return !!M();
}

/** Botão compacto (cabeçalho e tela do Jeep) + painel do player. */
export function createMediaPlayer() {
  const m = M();
  if (!m) return null;
  let st = {};
  let art = '';
  let open = false;
  let timer = null;

  /* ---------- botão compacto ---------- */
  const pillTitle = h('span', { class: 'mp-pill-title' }, 'Música');
  const pillPlay = h('button', { type: 'button', class: 'mp-pill-play', 'aria-label': 'Tocar ou pausar', on: { click: (e) => { e.stopPropagation(); m.cmd('toggle'); setTimeout(refresh, 400); } } }, ic('play', 18));
  const pill = h('div', { class: 'mp-pill' },
    h('button', { type: 'button', class: 'mp-pill-main', 'aria-label': 'Abrir o player', on: { click: (e) => { e.stopPropagation(); toggle(); } } }, h('span', { class: 'mp-note' }, '♪'), pillTitle),
    pillPlay);

  /* ---------- painel ---------- */
  const artImg = h('img', { class: 'mp-art', alt: '', hidden: true });
  const artPh = h('div', { class: 'mp-art mp-art-ph' }, '♪');
  const title = h('strong', { class: 'mp-title' });
  const artist = h('small', { class: 'mp-artist' });
  const appName = h('small', { class: 'mp-app' });
  const playBtn = h('button', { type: 'button', class: 'mp-btn mp-btn-main', 'aria-label': 'Tocar ou pausar', on: { click: () => { m.cmd('toggle'); setTimeout(refresh, 400); } } }, ic('play', 30));
  const appsBox = h('div', { class: 'mp-apps' });
  const access = h('button', { type: 'button', class: 'mp-access', hidden: true, on: { click: () => m.requestAccess() } },
    h('strong', {}, 'Mostrar a música e o rádio aqui'),
    h('small', {}, 'Toque e ative "Alma do Carro" em Acesso às notificações. Sem isso, os botões funcionam, mas o nome da música não aparece.'));
  const panel = h('div', { class: 'mp-panel', hidden: true, role: 'dialog', 'aria-label': 'Player de música', on: { click: (e) => e.stopPropagation() } },
    h('div', { class: 'mp-head' }, h('span', {}, 'Tocando agora'), h('button', { type: 'button', class: 'mp-close', 'aria-label': 'Fechar', on: { click: () => toggle(false) } }, ic('x', 18))),
    h('div', { class: 'mp-now' }, artPh, artImg, h('div', { class: 'mp-meta' }, title, artist, appName)),
    h('div', { class: 'mp-ctrls' },
      h('button', { type: 'button', class: 'mp-btn', 'aria-label': 'Anterior', on: { click: () => { m.cmd('prev'); setTimeout(refresh, 500); } } }, '⏮'),
      playBtn,
      h('button', { type: 'button', class: 'mp-btn', 'aria-label': 'Próxima', on: { click: () => { m.cmd('next'); setTimeout(refresh, 500); } } }, '⏭')),
    access,
    h('div', { class: 'mp-sub' }, 'Abrir app'),
    appsBox);

  function paintApps() {
    const apps = m.apps();
    clear(appsBox);
    if (!apps.length) { appsBox.append(h('small', { class: 'muted' }, 'Nenhum app de música ou rádio encontrado.')); return; }
    apps.sort((a, b) => rank(a) - rank(b));
    for (const a of apps.slice(0, 8)) appsBox.append(h('button', { type: 'button', class: 'mp-appbtn', on: { click: () => { m.launch(a.pkg); toggle(false); } } }, a.label));
  }
  const rank = (a) => (/spotify/i.test(a.pkg) ? 0 : /r[aá]dio|fm/i.test(a.label) ? 1 : 2);

  function refresh() {
    st = m.state() || {};
    if (st.art) art = st.art;
    if (!st.title && !st.pkg) art = '';
    const has = !!(st.title || st.pkg);
    const t = st.title || (has ? st.app : '') || 'Música';
    pillTitle.textContent = st.title ? `${st.title}${st.artist ? ` · ${st.artist}` : ''}` : has ? st.app || 'Música' : 'Música';
    pill.classList.toggle('is-playing', !!st.playing);
    clear(pillPlay).append(ic(st.playing ? 'pause' : 'play', 18));
    title.textContent = has ? t : 'Nada tocando';
    artist.textContent = st.artist || '';
    appName.textContent = st.app || '';
    clear(playBtn).append(ic(st.playing ? 'pause' : 'play', 30));
    artImg.hidden = !art;
    artPh.hidden = !!art;
    if (art) artImg.src = art;
    access.hidden = !!st.access;
  }

  function toggle(v = !open) {
    open = v;
    panel.hidden = !open;
    if (open) paintApps();
    refresh();
  }

  function start() {
    if (timer) return;
    refresh();
    timer = setInterval(() => { if (!document.hidden) refresh(); }, 2000);
  }
  function stop() { clearInterval(timer); timer = null; }

  document.addEventListener('click', () => { if (open) toggle(false); });
  start();
  return { pill, panel, toggle, refresh, start, stop };
}

const normTxt = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();

/**
 * Comandos de música falados (funcionam com ou sem IA):
 * "abre o rádio", "abre o Spotify", "toca Damares", "pausa a música", "próxima", "volta a música".
 * Devolve { acao, busca? } ou null.
 */
export function matchMusic(text) {
  const t = normTxt(text);
  if (!t) return null;
  if (/^(abre|abrir|abra|liga|ligar|coloca|colocar|bota|botar|poe|quero) (o |no |a )?(radio|fm)\b/.test(t)) return { acao: 'abrir_radio' };
  if (/^(abre|abrir|abra|liga|ligar) (o |no )?spotify\b/.test(t)) return { acao: 'abrir_spotify' };
  if (/^(abre|abrir|abra|liga|ligar) (o |no )?(youtube music|deezer)\b/.test(t)) return { acao: 'abrir_app', app: t.includes('deezer') ? 'deezer' : 'youtube music' };
  if (/^(pausa|pausar|pause|para|parar|pare)( a| o)? (musica|som|radio|spotify)\b/.test(t) || /^(pausa|pausar|pause)$/.test(t)) return { acao: 'pausar' };
  if (/^(proxima|passa|pula|avanca)( a)?( musica| faixa)?$/.test(t) || /^proxima (musica|faixa)\b/.test(t)) return { acao: 'proxima' };
  if (/^(musica anterior|volta (a )?musica|faixa anterior|anterior)$/.test(t)) return { acao: 'anterior' };
  if (/^(continua|continuar|volta a tocar|despausa|play|retoma)( a)?( musica| som)?$/.test(t)) return { acao: 'tocar' };
  if (/^(que|qual) musica (e essa|esta tocando|ta tocando)|^o que (esta|ta) tocando/.test(t)) return { acao: 'o_que_toca' };
  const m = t.match(/^(?:toca|tocar|toque|coloca|bota|poe|quero ouvir|bota pra tocar|coloca pra tocar)(?: uma| um| a| o)?(?: musica| musicas| som| hino| louvor)?(?: d[aoe]s?)? (.{2,})$/);
  if (m && !/^(alarme|buzina)/.test(m[1])) {
    const app = /\b(no|pelo) youtube( music)?\b/.test(m[1]) ? 'youtube_music' : 'spotify';
    const busca = m[1].replace(/\b(no|pelo|na) (spotify|youtube music|youtube|deezer)\b/g, '').trim();
    if (busca && busca !== 'musica') return { acao: 'tocar_musica', busca, app };
  }
  return null;
}
