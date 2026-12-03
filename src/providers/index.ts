import type { Config } from '../config.js';
import type { QobuzProvider } from '../types.js';
import { MonochromeProvider } from './monochrome.js';
import { NeteaseProvider } from './netease.js';

export function createProvider(config: Config): QobuzProvider {
  // Monochrome remains the only provider on the normal addon route.
  return new MonochromeProvider(config);
}

export function createSourceProvider(config: Config, source: 'netease'): QobuzProvider {
  if (source === 'netease') return new NeteaseProvider(config);
  throw new Error('Unknown isolated provider');
}
