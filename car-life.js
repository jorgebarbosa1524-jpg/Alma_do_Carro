/**
 * "Vida" do carro na própria foto do painel e do mascote — sem trocar a imagem.
 *
 *  - Rodas: o pedaço da foto exatamente em cima de cada roda gira no plano da roda (a roda é uma
 *    elipse na foto, por causa da perspectiva). Parado = foto intacta. A rotação segue a velocidade
 *    real (OBD2) com suavização; sem dado de velocidade, a roda para (nada de movimento inventado).
 *    A pinça de freio (vermelha) fica parada por cima, como no carro de verdade.
 *  - Faróis: brilho nos faróis da foto. O OBD2 padrão não informa o farol; por isso é uma opção
 *    VISUAL do motorista (Configurações): acender com o motor ligado, sempre ou nunca.
 *
 * Leve para a central: um único laço de animação para todos os carros na tela, só enquanto alguma
 * roda está girando, parado com a página escondida, e nada disso passa pela IA.
 */

/** Geometria por foto do catálogo, em % da largura/altura da imagem. ratio = largura/altura da foto. */
export const CAR_LIFE = {
  'renegade_prata.webp': {
    ratio: 1.5,
    wheels: [
      // dianteira esquerda (aro): centro, semi-eixos e inclinação da elipse
      // tex: recorte da roda sem a pinça (renegade_roda_dianteira.webp = pixels 428,440 → 603,663 da foto)
      { cx: 42.95, cy: 68.9, rx: 7.0, ry: 13.4, tilt: 2, tex: { file: 'renegade_roda_dianteira.webp', l: 35.667, t: 55.0, w: 14.583, h: 27.875 }, caliper: [[45.3, 60.5], [49.0, 61.8], [49.2, 74.8], [46.1, 75.6], [45.1, 68.5]] },
      // traseira esquerda (aparece estreita, de lado)
      { cx: 6.1, cy: 60.0, rx: 3.25, ry: 10.9, tilt: 9 },
    ],
    lights: [
      { x: 64.0, y: 48.1, w: 6.4, h: 9.4 },
      { x: 91.5, y: 48.1, w: 3.2, h: 9.0 },
    ],
  },
  'ecosport2006_prata.webp': {
    ratio: 1.6,
    wheels: [
      { cx: 53.08, cy: 75.73, rx: 4.75, ry: 9.47, tilt: 4 },
      { cx: 11.58, cy: 67.73, rx: 3.0, ry: 7.73, tilt: 8 },
    ],
    lights: [
      { x: 67.5, y: 52.7, w: 7.8, h: 7.6 },
      { x: 92.9, y: 52.0, w: 2.6, h: 7.0 },
    ],
  },
  'civic2010_champanhe.webp': {
    ratio: 1.5,
    wheels: [
      { cx: 48.33, cy: 67.13, rx: 5.5, ry: 10.75, tilt: 3 },
      { cx: 8.67, cy: 59.13, rx: 3.83, ry: 9.75, tilt: 8 },
    ],
    lights: [
      { x: 68.5, y: 53.5, w: 4.8, h: 6.0 },
      { x: 93.2, y: 52.5, w: 2.6, h: 5.6 },
    ],
  },
  'saveiro_branco.webp': {
    ratio: 1.6,
    wheels: [
      { cx: 60.5, cy: 72.46, rx: 5.14, ry: 9.83, tilt: 3 },
      { cx: 13.0, cy: 63.66, rx: 2.86, ry: 8.23, tilt: 6 },
    ],
    lights: [
      { x: 75.0, y: 53.5, w: 9.0, h: 7.0 },
    ],
  },
};


export function hasCarLife(file) {
  return !!CAR_LIFE[baseName(file)];
}

function dirOf(file) {
  const f = String(file || '');
  const i = f.lastIndexOf('/');
  return i >= 0 ? f.slice(0, i + 1) : '';
}

function baseName(file) {
  return String(file || '').split('/').pop().split('?')[0];
}

/* ---------------------------------------------------------------- estado global */

let source = { getSpeed: () => null, getLights: () => false };
const live = new Set();
let raf = 0;
let poll = 0;
let last = 0;
const reduce = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;

/** app.js informa de onde vêm a velocidade (km/h ou null) e o farol visual (true/false). */
export function configureCarLife(next) {
  source = { ...source, ...next };
  ensurePoll();
}

function ensurePoll() {
  if (poll || !live.size) return;
  poll = setInterval(() => {
    if (!live.size) { clearInterval(poll); poll = 0; return; }
    let target = null;
    let lights = false;
    try { target = source.getSpeed(); } catch { target = null; }
    try { lights = !!source.getLights(); } catch { lights = false; }
    for (const c of [...live]) {
      if (!c.host.isConnected) { live.delete(c); continue; }
      c.target = Number.isFinite(target) && target > 0.5 ? Math.min(target, 200) : 0;
      if (c.lightsOn !== lights) { c.lightsOn = lights; c.host.classList.toggle('cl-lights', lights); }
    }
    kick();
  }, 250);
}

function kick() {
  if (raf || reduce) return;
  if (![...live].some((c) => c.target > 0 || c.v > 0.05)) return;
  last = performance.now();
  raf = requestAnimationFrame(frame);
}

function frame(now) {
  raf = 0;
  const dt = Math.min(0.1, (now - last) / 1000);
  last = now;
  let moving = false;
  if (typeof document !== 'undefined' && document.hidden) return; // volta no próximo kick
  for (const c of live) {
    // velocidade visual acompanha a real com suavização (~0,6 s)
    c.v += (c.target - c.v) * Math.min(1, dt / 0.6);
    if (c.v < 0.05 && c.target === 0) c.v = 0;
    // 30 km/h = 1 volta por segundo na tela (giro "legível"); acima de ~70 km/h entra o borrão
    const rps = Math.min(2.4, c.v / 30);
    c.angle = (c.angle + rps * 360 * dt) % 360;
    const blur = Math.max(0, Math.min(0.85, (c.v - 25) / 60));
    for (const w of c.wheels) {
      w.spin.style.transform = w.matrix(c.angle);
      if (w.blurOn !== blur > 0) { w.blurOn = blur > 0; w.blur.hidden = !w.blurOn; }
      if (w.blurOn) w.blur.style.opacity = blur.toFixed(2);
    }
    if (c.v > 0) moving = true;
  }
  if (moving) raf = requestAnimationFrame(frame);
}

/* ---------------------------------------------------------------- montagem */

/**
 * Polígono da elipse inclinada da roda, em % da caixa da roda.
 * Tudo é calculado em "% da largura da foto" (a altura em % é convertida pela proporção da foto).
 */
function ellipsePolygon(g, halfW, halfH, IMG_RATIO, n = 32) {
  const t = (g.tilt * Math.PI) / 180;
  const rx = g.rx;
  const ry = g.ry / IMG_RATIO;
  const hw = halfW;
  const hh = halfH / IMG_RATIO;
  const pts = [];
  for (let i = 0; i < n; i++) {
    const a = (i / n) * Math.PI * 2;
    const x = rx * Math.cos(a);
    const y = ry * Math.sin(a);
    const X = x * Math.cos(t) - y * Math.sin(t);
    const Y = x * Math.sin(t) + y * Math.cos(t);
    pts.push(`${(50 + (X / hw) * 50).toFixed(2)}% ${(50 + (Y / hh) * 50).toFixed(2)}%`);
  }
  return `polygon(${pts.join(',')})`;
}

/**
 * Coloca a vida do carro por cima da foto. `host` deve cobrir exatamente a área desenhada da foto.
 * Devolve { destroy() } (ou null se a foto não tiver geometria).
 */
export function attachCarLife(host, file, { lights = true, anchor = 'center' } = {}) {
  const geo = CAR_LIFE[baseName(file)];
  if (!geo || !host) return null;
  const IMG_RATIO = geo.ratio || 1.5;
  host.classList.add('cl-host');
  const layer = document.createElement('span');
  layer.className = 'cl-layer';
  // a camada ocupa exatamente onde a foto é desenhada (object-fit: contain), no centro ou apoiada embaixo
  const fit = () => {
    const W = host.clientWidth;
    const H = host.clientHeight;
    if (!W || !H) return;
    const w = Math.min(W, H * IMG_RATIO);
    const h = w / IMG_RATIO;
    Object.assign(layer.style, { left: `${(W - w) / 2}px`, top: `${anchor === 'bottom' ? H - h : (H - h) / 2}px`, width: `${w}px`, height: `${h}px`, right: 'auto', bottom: 'auto' });
  };
  const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(fit) : null;
  ro?.observe(host);
  layer.setAttribute('aria-hidden', 'true');
  const ctl = { host, layer, wheels: [], target: 0, v: 0, angle: 0, lightsOn: false };

  for (const g of geo.wheels) {
    // caixa da roda (com folga para a inclinação), em % da foto
    const t = (g.tilt * Math.PI) / 180;
    const pad = 1.04;
    const halfW = Math.hypot(g.rx * Math.cos(t), (g.ry / IMG_RATIO) * Math.sin(t)) * pad; // % da largura
    const halfH = Math.hypot(g.rx * IMG_RATIO * Math.sin(t), g.ry * Math.cos(t)) * pad; // % da altura
    const box = document.createElement('span');
    box.className = 'cl-wheel';
    Object.assign(box.style, { left: `${g.cx - halfW}%`, top: `${g.cy - halfH}%`, width: `${halfW * 2}%`, height: `${halfH * 2}%` });
    box.style.clipPath = ellipsePolygon(g, halfW, halfH, IMG_RATIO);
    const spin = document.createElement('span');
    spin.className = 'cl-spin';
    // textura: a própria foto (ou o recorte da roda sem a pinça), posicionada para a roda ficar
    // exatamente no lugar — parado, ninguém vê diferença da foto original
    const W = halfW * 2;
    const H = halfH * 2;
    const L = g.cx - halfW;
    const T = g.cy - halfH;
    const src = g.tex ? { file: dirOf(file) + g.tex.file, l: g.tex.l, t: g.tex.t, w: g.tex.w, h: g.tex.h } : { file, l: 0, t: 0, w: 100, h: 100 };
    const tex = document.createElement('i');
    tex.className = 'cl-tex';
    Object.assign(tex.style, {
      backgroundImage: `url("${src.file}")`,
      left: `${(((src.l - L) / W) * 100).toFixed(3)}%`,
      top: `${(((src.t - T) / H) * 100).toFixed(3)}%`,
      width: `${((src.w / W) * 100).toFixed(3)}%`,
      height: `${((src.h / H) * 100).toFixed(3)}%`,
    });
    spin.append(tex);
    const blur = document.createElement('i');
    blur.className = 'cl-blur';
    blur.hidden = true;
    box.append(spin, blur);
    layer.append(box);
    // giro no plano da roda: inclina, achata, gira, desachata, desinclina (M·R·M⁻¹)
    const s = (g.ry * 1) / (g.rx * IMG_RATIO); // proporção real da elipse em pixels
    const matrix = (deg) => `rotate(${g.tilt}deg) scale(1, ${s.toFixed(4)}) rotate(${deg.toFixed(2)}deg) scale(1, ${(1 / s).toFixed(4)}) rotate(${-g.tilt}deg)`;
    const w = { spin, blur, matrix, blurOn: false };
    ctl.wheels.push(w);
    if (g.caliper) {
      // pinça de freio parada por cima (recorte da própria foto)
      const cal = document.createElement('span');
      cal.className = 'cl-caliper';
      Object.assign(cal.style, { backgroundImage: `url("${file}")` });
      cal.style.clipPath = `polygon(${g.caliper.map(([x, y]) => `${x}% ${y}%`).join(',')})`;
      layer.append(cal);
    }
  }
  for (const l of lights ? geo.lights || [] : []) {
    const glow = document.createElement('i');
    glow.className = 'cl-light';
    Object.assign(glow.style, { left: `${l.x - l.w / 2}%`, top: `${l.y - l.h / 2}%`, width: `${l.w}%`, height: `${l.h}%` });
    layer.append(glow);
  }
  host.append(layer);
  fit();
  live.add(ctl);
  ensurePoll();
  return {
    destroy() {
      ro?.disconnect();
      live.delete(ctl);
      layer.remove();
      host.classList.remove('cl-host', 'cl-lights');
    },
  };
}
