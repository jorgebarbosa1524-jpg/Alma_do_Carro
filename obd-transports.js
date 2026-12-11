/**
 * Transportes OBD2 disponíveis nesta edição do app — EDIÇÃO COMPLETA (Jeep, Civic e versão web):
 * Bluetooth LE pelo navegador, Wi-Fi, e pela ponte nativa do Android (Bluetooth clássico, BLE, Wi-Fi e USB).
 *
 * A edição EcoSport usa outro arquivo com o mesmo nome (android/app/src/ecosport/assets/www/obd-transports.js),
 * só com Bluetooth clássico; os arquivos de BLE e Wi-Fi nem entram no APK dela.
 */
import { BleTransport } from './obd-ble.js';
import { WifiTransport } from './obd-wifi.js';
import { NativeBridgeTransport } from './obd-native.js';
import { ADAPTER_KINDS, PLATFORM_HINT } from './obd-transport.js';

/** Tipo de adaptador sugerido quando o motorista ainda não escolheu. */
export const DEFAULT_KIND = 'ble';

function wifiOptions(s, o = {}) {
  return {
    mode: s?.get('obd.wifiMode', 'bridge'),
    host: s?.get('obd.wifiHost', '192.168.0.10'),
    port: s?.get('obd.wifiPort', 35000),
    bridgeUrl: s?.get('obd.bridgeUrl', ''),
    bridgeToken: s?.get('obd.bridgeToken', ''),
    wsUrl: s?.get('obd.wsUrl', ''),
    ...o,
  };
}

/** Fábricas de transporte por tipo. getSettings devolve as configurações atuais (ou null). */
export function transportFactories(getSettings) {
  return {
    ble: () => new BleTransport(),
    wifi: (o) => new WifiTransport(wifiOptions(getSettings(), o)),
    spp: (o) => new NativeBridgeTransport({ mode: 'spp', ...o }),
    native: (o) => new NativeBridgeTransport({ mode: o?.mode || 'ble', ...o }),
  };
}

/** Tipos de adaptador e se funcionam neste aparelho (para a tela de conexão). */
export function transportAvailability(env = globalThis) {
  return ADAPTER_KINDS.map((k) => {
    let supported = true;
    let reason = '';
    if (k.kind === 'ble') {
      supported = BleTransport.isSupported(env);
      reason = supported ? '' : BleTransport.unsupportedReason(env) || PLATFORM_HINT.ble;
    } else if (k.kind === 'spp') {
      supported = NativeBridgeTransport.isSupported('spp', env);
      reason = supported ? '' : PLATFORM_HINT.spp;
    } else if (k.kind === 'native') {
      supported = NativeBridgeTransport.isSupported('native', env);
      reason = supported ? '' : PLATFORM_HINT.native;
    } else if (k.kind === 'wifi') {
      reason = PLATFORM_HINT.wifi;
    }
    return { ...k, supported, reason };
  });
}
