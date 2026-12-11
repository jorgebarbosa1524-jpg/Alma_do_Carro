/**
 * Transportes OBD2 — EDIÇÃO ECOSPORT: só Bluetooth clássico (SPP/RFCOMM) pela ponte nativa do Android.
 * Substitui o obd-transports.js da edição completa dentro do APK da EcoSport.
 * Não há BLE, Wi-Fi nem cabo USB nesta edição (os arquivos obd-ble.js e obd-wifi.js nem entram no APK).
 */
import { NativeBridgeTransport } from './obd-native.js';
import { ADAPTER_KINDS, PLATFORM_HINT } from './obd-transport.js';

export const DEFAULT_KIND = 'spp';

export function transportFactories() {
  return {
    spp: (o) => new NativeBridgeTransport({ mode: 'spp', ...o }),
  };
}

export function transportAvailability(env = globalThis) {
  const spp = ADAPTER_KINDS.find((k) => k.kind === 'spp');
  const supported = NativeBridgeTransport.isSupported('spp', env);
  return [{ ...spp, supported, reason: supported ? '' : PLATFORM_HINT.spp }];
}
