// Limites de temperatura por carro, rota por voz para lugares pessoais/longe e abertura no painel.
import { resolveLimits } from './alerts.js';
import { NavService } from './nav-service.js';
import { DEFAULT_SETTINGS } from './config.js';
import { readFileSync } from 'node:fs';

let fails = 0;
const ok = (c, m) => { console.log((c ? 'ok   ' : 'FALHA ') + m); if (!c) fails++; };

// 1) limites por modelo
const lim = (make, model, limits) => resolveLimits({ tech: { make, model, fuelType: 'flex', limits } });
let l = lim('Jeep', 'Renegade', {});
ok(l.coolantWarn === 108 && l.coolantCrit === 114, `Renegade: atenção 108, crítico 114 (${l.coolantWarn}/${l.coolantCrit})`);
l = lim('Honda', 'Civic', {});
ok(l.coolantWarn === 103 && l.coolantCrit === 110, `Civic: 103/110 (${l.coolantWarn}/${l.coolantCrit})`);
l = lim('Ford', 'EcoSport', { coolantWarn: 105, coolantCrit: 112 });
ok(l.coolantWarn === 107 && l.coolantCrit === 112, `EcoSport com o valor antigo gravado: passa a usar 107/112 (${l.coolantWarn}/${l.coolantCrit})`);
l = lim('Volkswagen', 'Saveiro Robust', {});
ok(l.coolantWarn === 108 && l.coolantCrit === 113, `Saveiro: 108/113 (${l.coolantWarn}/${l.coolantCrit})`);
l = lim('Jeep', 'Renegade', { coolantWarn: 100, coolantCrit: 106 });
ok(l.coolantWarn === 100 && l.coolantCrit === 106, 'limite ajustado pelo motorista na Garagem é respeitado');
l = lim('Fiat', 'Uno', {});
ok(l.coolantWarn === 105 && l.coolantCrit === 112, 'carro sem referência: 105/112 de sempre');

// 2) rota por voz
const store = {};
const nav = new NavService({
  getSetting: (p, d) => (p in store ? store[p] : d),
  setSetting: (p, v) => { store[p] = v; },
  speak: () => {},
  fetchFn: async () => ({ ok: true, json: async () => ({ features: [{ properties: { name: 'Trabalho', city: 'Longe', state: 'MG' }, geometry: { coordinates: [-44.0, -19.9] } }] }) }),
});
nav.pos = { lat: -23.18, lon: -46.88 }; // Jundiaí
let err = '';
try { await nav.goTo('trabalho'); } catch (e) { err = e.message; }
ok(/Ainda não tenho "trabalho" salvo/.test(err), 'sem favorito "trabalho": não traça rota para qualquer lugar com esse nome');
err = '';
try { await nav.goTo('padaria estrela'); } catch (e) { err = e.message; }
ok(/fica a \d+ quilômetros/.test(err), 'destino a mais de 150 km: pede para escolher no mapa (' + err.slice(0, 70) + '…)');
store['nav.favorites'] = [{ title: 'Rua X, 10', name: 'Trabalho', lat: -23.19, lon: -46.89 }];
let routed = null;
nav.routeTo = async (d) => { routed = d; };
await nav.goTo('trabalho');
ok(routed && routed.title === 'Trabalho', 'com favorito "Trabalho" salvo: vai direto para ele');

// 3) abre no painel e entra em espera depois de 5 min
ok(DEFAULT_SETTINGS.standby.openOnStart === false && DEFAULT_SETTINGS.standby.autoMinutes === 15, 'padrão: abre no painel e espera após 15 min');
const shim = readFileSync('android/app/src/main/assets/native/alma-android.js', 'utf8');
ok(shim.includes("get('standby.openOnStart', false)"), 'app Android: só abre na tela de espera se o motorista ligar');

// 4) endereço com número que o mapa não conhece: acha a rua e avisa que o número é aproximado
{
  const asked = [];
  const nav2 = new NavService({
    getSetting: (p, d) => d, setSetting: () => {}, speak: () => {},
    fetchFn: async (url) => {
      const q = new URL(url).searchParams.get('q');
      asked.push(q);
      const hit = q === 'Avenida Frei Rui Guido Depine';
      if (url.includes('photon')) return { ok: true, json: async () => ({ features: hit ? [{ properties: { name: 'Avenida Frei Rui Guido Depiné', city: 'Jundiaí', state: 'SP' }, geometry: { coordinates: [-46.9, -23.2] } }] : [] }) };
      return { ok: true, json: async () => [] };
    },
  });
  nav2.pos = { lat: -23.18, lon: -46.88 };
  const res = await nav2.search('Av. Frei Rui Guido Depine, 1115');
  ok(res.length === 1 && /1115 aproximado/.test(res[0].sub), 'sem o número no mapa: acha a avenida e avisa "nº 1115 aproximado" (' + (res[0]?.sub || 'nada') + ')');
  ok(asked.includes('Avenida Frei Rui Guido Depine, 1115'), 'tentou com "Avenida" por extenso antes de tirar o número');
}

console.log(fails ? `\n${fails} falha(s)` : '\ntodos os testes de alertas e rota passaram');
process.exit(fails ? 1 : 0);
