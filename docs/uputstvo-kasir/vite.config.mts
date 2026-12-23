// Vite konfiguracija za snimanje ekrana: ista kao proizvodna (apps/pos-web/vite.config.ts), samo sa
// kesom izvan repozitorijuma. Proizvodni kod i njegova konfiguracija se ne menjaju.
import { defineConfig, mergeConfig } from 'vite';
import base from '../../apps/pos-web/vite.config';

export default defineConfig((env) => {
  const cfg = typeof base === 'function' ? base(env) : base;
  return mergeConfig(cfg as object, {
    cacheDir: process.env.KASIR_VITE_CACHE ?? 'D:/ClaudeData/scratch-sec/kasir-vite-cache',
  });
});
