import type { Config } from '../config.js';
import type { QobuzProvider } from '../types.js';
import { QobuzDlProvider } from './qobuzdl.js';
import { LastBabeProvider } from './lastbabe.js';
import { MonochromeProvider } from './monochrome.js';
import { RemoteAddonProvider } from './remote-addon.js';
import { InstableProvider } from './instable.js';
import { NeteaseProvider } from './netease.js';

export type IsolatedSource='qobuzdl'|'lastbabe'|'monochrome'|'deezer'|'eljohnzc'|'instable'|'netease';

export function createProvider(config:Config):QobuzProvider {
  // The normal addon route intentionally uses only the known-working Monochrome provider.
  return new MonochromeProvider(config);
}

export function createSourceProvider(config:Config,source:IsolatedSource):QobuzProvider {
  if(source==='qobuzdl') return new QobuzDlProvider({...config,apiBaseUrl:config.apiBaseUrl??'https://qobuz-dll.foreyou.workers.dev'});
  if(source==='monochrome') return new MonochromeProvider(config);
  if(source==='deezer') return new RemoteAddonProvider(config);
  if(source==='eljohnzc') return new RemoteAddonProvider(config,config.eljohnzcBaseUrl);
  if(source==='instable') return new InstableProvider(config);
  if(source==='netease') return new NeteaseProvider(config);
  return new LastBabeProvider(config);
}
