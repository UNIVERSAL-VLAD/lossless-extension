import type { Config } from '../config.js';
import type { QobuzProvider } from '../types.js';
import { MonochromeProvider } from './monochrome.js';
import { NeteaseProvider } from './netease.js';
import { PublicFallbackProvider } from './public-fallback.js';
import { JooxProvider } from './joox.js';
import { InternetArchiveProvider } from './internet-archive.js';

export type IsolatedSource =
  | 'monochrome' | 'netease' | 'arcod' | 'qobuzmirror' | 'joox'
  | 'archive' | 'etree';

export function createProvider(config: Config): QobuzProvider {
  // Keep the normal addon unchanged: Monochrome only, with no cross-source fallback.
  return new MonochromeProvider(config);
}

export function createSourceProvider(config: Config, source: IsolatedSource): QobuzProvider {
  switch (source) {
    case 'joox': return new JooxProvider();
    case 'monochrome': return new MonochromeProvider(config);
    case 'netease': return new NeteaseProvider(config);
    case 'archive': return new InternetArchiveProvider('general');
    case 'etree': return new InternetArchiveProvider('etree');
    case 'arcod':
    case 'qobuzmirror':
      return new PublicFallbackProvider(config, source);
  }
}
