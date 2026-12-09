import type { Config } from '../config.js';
import type { QobuzProvider } from '../types.js';
import { MonochromeProvider } from './monochrome.js';
import { NeteaseProvider } from './netease.js';
import { QobuzDlProvider } from './qobuzdl.js';
import { InstableProvider } from './instable.js';
import { PublicFallbackProvider } from './public-fallback.js';
import { JooxProvider } from './joox.js';

export type IsolatedSource =
  | 'qobuzdl' | 'monochrome'
  | 'instable' | 'netease' | 'arcod' | 'qobuzmirror' | 'audius' | 'archive' | 'jamendo' | 'joox';

export function createProvider(config: Config): QobuzProvider {
  // Keep the normal addon unchanged: Monochrome only, with no cross-source fallback.
  return new MonochromeProvider(config);
}

export function createSourceProvider(config: Config, source: IsolatedSource): QobuzProvider {
  switch (source) {
    case 'joox': return new JooxProvider();
    case 'qobuzdl': return new QobuzDlProvider(config);
    case 'monochrome': return new MonochromeProvider(config);
    case 'instable': return new InstableProvider(config);
    case 'netease': return new NeteaseProvider(config);
    case 'arcod':
    case 'qobuzmirror':
    case 'audius':
    case 'archive':
    case 'jamendo':
      return new PublicFallbackProvider(config, source);
  }
}
