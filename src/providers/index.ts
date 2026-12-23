import type { Config } from '../config.js';
import type { QobuzProvider } from '../types.js';
import { NeteaseProvider } from './netease.js';
import { JooxProvider } from './joox.js';
import { MuzoProvider } from './muzo.js';
import { KuwoProvider } from './kuwo.js';
import { KugouProvider } from './kugou.js';

export type IsolatedSource = 'netease' | 'joox' | 'muzo' | 'kuwo' | 'kugou';

export function createSourceProvider(config: Config, source: IsolatedSource): QobuzProvider {
  switch (source) {
    case 'joox': return new JooxProvider();
    case 'muzo': return new MuzoProvider(config.muzoApiKey);
    case 'kuwo': return new KuwoProvider();
    case 'kugou': return new KugouProvider();
    case 'netease': return new NeteaseProvider(config);
  }
}
