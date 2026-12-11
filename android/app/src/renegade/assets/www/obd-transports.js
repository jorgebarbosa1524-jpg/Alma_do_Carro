/**
 * Transportes OBD2 — EDIÇÃO JEEP: Bluetooth clássico (SPP/RFCOMM) e cabo USB, pela ponte nativa do Android.
 * Substitui o obd-transports.js da edição completa dentro do APK do Jeep.
 * Não há BLE nem Wi-Fi nesta edição; o cabo USB aparece na mesma lista do Bluetooth (os arquivos obd-ble.js e obd-wifi.js nem entram no APK).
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
  return [{ ...spp, label: 'Bluetooth clássico ou cabo USB', description: 'Adaptador ELM327 Bluetooth pareado ou cabo OBD2 USB ligado na central.', supported, reason: supported ? '' : PLATFORM_HINT.spp }];
}
