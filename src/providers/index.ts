import type { Config } from '../config.js';
import type { QobuzProvider } from '../types.js';
import { MonochromeProvider } from './monochrome.js';
import { NeteaseProvider } from './netease.js';
import { QobuzDlProvider } from './qobuzdl.js';
import { LastBabeProvider } from './lastbabe.js';
import { InstableProvider } from './instable.js';
import { RemoteAddonProvider } from './remote-addon.js';
import { PublicFallbackProvider } from './public-fallback.js';
import { JooxProvider } from './joox.js';
import { MuzoProvider } from './muzo.js';
import { KuwoProvider } from './kuwo.js';
import { KugouProvider } from './kugou.js';

export type IsolatedSource =
  | 'qobuzdl' | 'lastbabe' | 'monochrome' | 'deezer' | 'eljohnzc'
  | 'instable' | 'netease' | 'arcod' | 'qobuzmirror' | 'audius' | 'archive' | 'jamendo' | 'joox' | 'muzo' | 'kuwo' | 'kugou';

export function createProvider(config: Config): QobuzProvider {
  // Legacy Node server entry point: use Monochrome as its standalone provider. The Cloudflare Worker root uses PrimaryFallbackProvider.
  return new MonochromeProvider(config);
}

export function createSourceProvider(config: Config, source: IsolatedSource): QobuzProvider {
  switch (source) {
    case 'joox': return new JooxProvider();
    case 'muzo': return new MuzoProvider(config.muzoApiKey);
    case 'kuwo': return new KuwoProvider();
    case 'kugou': return new KugouProvider();
    case 'qobuzdl': return new QobuzDlProvider(config);
    case 'lastbabe': return new LastBabeProvider(config);
    case 'monochrome': return new MonochromeProvider(config);
    case 'deezer': return new RemoteAddonProvider(config, config.deezerBaseUrl);
    case 'eljohnzc': return new RemoteAddonProvider(config, config.eljohnzcBaseUrl);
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
