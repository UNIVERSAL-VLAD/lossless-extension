import type { Config } from '../config.js';
import type { QobuzProvider, QobuzStream, QobuzTrack, Quality } from '../types.js';
type Obj = Record<string, unknown>;
type Source = 'arcod' | 'netease' | 'qobuzmirror' | 'monochrome';
const DEFAULTS = { arcod: 'https://arcod.xyz', qobuzmirror: 'https://soundfean-musics.onrender.com/a', netease: 'https://api.qijieya.cn/meting/', monochrome: 'https://tracks.monochrome.st' };
export class PublicFallbackProvider implements QobuzProvider {
  private readonly meta = new Map<string, QobuzTrack>();
  private readonly bases: Record<Source,string>;
  constructor(private readonly config: Config) {
    this.bases = { arcod: DEFAULTS.arcod, qobuzmirror: config.qobuzMirrorBaseUrl ?? DEFAULTS.qobuzmirror, netease: config.neteaseBaseUrl ?? DEFAULTS.netease, monochrome: DEFAULTS.monochrome };
  }
  async search(query: string, quality: Quality, _atmos: string): Promise<QobuzTrack[]> {
    const results = await this.searchSources(query, quality);
    const rows: QobuzTrack[] = [];
    for (const row of results) {
      this.meta.set(row.upstreamId, row);
      rows.push({ ...row, upstreamId: JSON.stringify({ sourceId: row.upstreamId, title: row.title, artist: row.artist, duration: row.duration }) });
    }
    if (!rows.length) throw new Error('All public fallback providers failed or returned no results');
    return rows;
  }
  async getStream(id: string, quality: Quality, _atmos: string): Promise<QobuzStream|null> {
    let sourceId = id, meta = this.meta.get(id);
    try {
      const saved = JSON.parse(id) as { sourceId?: string; title?: string; artist?: string; duration?: number };
      if (typeof saved.sourceId === 'string') { sourceId = saved.sourceId; meta = { upstreamId: saved.sourceId, title: saved.title ?? '', artist: saved.artist, duration: saved.duration }; }
    } catch {}
    const split = sourceId.indexOf(':');
    if (split < 1) return null;
    const source = sourceId.slice(0, split) as Source, raw = sourceId.slice(split + 1);
    try { const own = await this.resolve(source, raw, quality); if (own) return own; }
    catch (error) { console.warn(JSON.stringify({ level: 'warn', msg: 'public fallback source resolution failed', source, error: safeError(error) })); }
    if (!meta) return null;
    const queries = [...new Set([[meta.artist, meta.title].filter(Boolean).join(' '), meta.title].filter((query): query is string => !!query))];
    for (const query of queries) {
      const alternatives = await this.searchSources(query, quality, source);
      for (const match of alternatives.filter(row => same(row, meta!))) {
        const candidateSplit = match.upstreamId.indexOf(':');
        if (candidateSplit < 1) continue;
        const candidateSource = match.upstreamId.slice(0, candidateSplit) as Source;
        try { const stream = await this.resolve(candidateSource, match.upstreamId.slice(candidateSplit + 1), quality); if (stream) return stream; }
        catch (error) { console.warn(JSON.stringify({ level: 'warn', msg: 'public fallback alternative failed', source: candidateSource, error: safeError(error) })); }
      }
    }
    return null;
  }
  private async searchSources(query: string, quality: Quality, skipSource?: Source): Promise<QobuzTrack[]> {
    const sources: Array<{ source: Source; search: () => Promise<QobuzTrack[]> }> = [
      { source: 'arcod', search: () => this.arcodSearch(query) },
      { source: 'netease', search: () => this.neteaseSearch(query) },
      { source: 'qobuzmirror', search: () => this.qobuzSearch(query, quality) },
      { source: 'monochrome', search: () => this.monochromeSearch(query) },
    ];
    const results = await Promise.all(sources.filter(item => item.source !== skipSource).map(async item => {
      try { const tracks = await item.search(); console.warn(JSON.stringify({ level: 'info', msg: 'public fallback search', source: item.source, count: tracks.length })); return tracks; }
      catch (error) { console.warn(JSON.stringify({ level: 'warn', msg: 'public fallback search failed', source: item.source, error: safeError(error) })); return []; }
    }));
    return results.flat();
  }
  private async arcodSearch(q:string):Promise<QobuzTrack[]> {
    const b=await this.json('arcod','/api/search',{q,limit:'15'}),d=obj(b)&&obj(b.data)?b.data:undefined,a=d&&obj(d.tracks)&&Array.isArray(d.tracks.items)?d.tracks.items:[];
    return a.filter(obj).map(x=>{const al=obj(x.album)?x.album:{},p=obj(x.performer)?x.performer:{},im=obj(al.image)?al.image:{};return make('arcod',x.id,x.title,p.name,al.title,x.duration,im.large);}).filter((x):x is QobuzTrack=>!!x);
  }
  private async neteaseSearch(q:string):Promise<QobuzTrack[]> {
    const u=new URL(this.bases.netease);u.searchParams.set('server','netease');u.searchParams.set('type','search');u.searchParams.set('id',q);u.searchParams.set('limit','15');
    const b=await this.jsonUrl(u.toString());if(!Array.isArray(b))return [];
    return b.filter(obj).map(x=>{const id=typeof x.url==='string'?/[?&]id=(\d+)/.exec(x.url)?.[1]:undefined,artist=Array.isArray(x.artist)?x.artist.join(', '):x.artist;return make('netease',id,x.name,artist,x.album,undefined,x.pic);}).filter((x):x is QobuzTrack=>!!x);
  }
  private async qobuzSearch(q:string,quality:Quality):Promise<QobuzTrack[]> {
    const b=await this.json('qobuzmirror','/search',{q,quality}),a=obj(b)&&Array.isArray(b.tracks)?b.tracks:[];
    return a.filter(obj).map(x=>make('qobuzmirror',x.id,x.title,x.artist,x.album,x.duration,x.artworkURL)).filter((x):x is QobuzTrack=>!!x);
  }
  private async monochromeSearch(q:string):Promise<QobuzTrack[]> {
    const b=await this.json('monochrome','/search',{q,limit:'20'}),a=obj(b)&&Array.isArray(b.tracks)?b.tracks:[];
    return a.filter(obj).map(x=>{
      const artist=Array.isArray(x.artistNames)?x.artistNames.join(', '):(obj(x.artist)&&typeof x.artist.name==='string'?x.artist.name:undefined);
      const album=obj(x.album)&&typeof x.album.title==='string'?x.album.title:x.releaseTitle,duration=Number(x.duration);
      return make('monochrome',x.trackId??x.id,x.title,artist,album,Number.isFinite(duration)&&duration>3600?duration/1000:duration,x.artwork);
    }).filter((x):x is QobuzTrack=>!!x);
  }
  private async resolve(source:Source,id:string,quality:Quality):Promise<QobuzStream|null> {
    if(source==='netease'){
      const u=new URL(this.bases.netease);u.searchParams.set('server','netease');u.searchParams.set('type','url');u.searchParams.set('id',id);u.searchParams.set('br','999000');
      const r=await fetch(u,{redirect:'manual',signal:AbortSignal.timeout(this.config.requestTimeoutMs)}),url=r.headers.get('location');
      if(!url||!/^https:\/\//i.test(url))return null;
      const playable=await this.probeAudioUrl(url);return playable?{url:playable,manifest:'none',encrypted:false}:null;
    }
    if(source==='monochrome'){
      if(!/^\d{15,}$/.test(id))return null;
      const url=new URL('/track/'+encodeURIComponent(id),this.bases.monochrome).toString(),playable=await this.probeAudioUrl(url);
      return playable?{url:playable,format:'flac',quality:'LOSSLESS',manifest:'none',encrypted:false}:null;
    }
    const path=source==='arcod'?'/api/player/stream/'+encodeURIComponent(id):'/stream/'+encodeURIComponent(id);
    const b=await this.json(source,path,{quality:source==='arcod'?(quality==='LOSSLESS'?'27':quality==='HIGH'?'7':'5'):quality});
    if(!obj(b)||typeof b.url!=='string'||!/^https:\/\//i.test(b.url)||b.encrypted===true)return null;
    const playable=await this.probeAudioUrl(b.url);if(!playable)return null;
    return {url:playable,format:typeof b.format==='string'?b.format:undefined,quality:typeof b.quality==='string'?b.quality:quality,manifest:'none',encrypted:false};
  }
  private async probeAudioUrl(url:string):Promise<string|null> {
    try {
      const response=await fetch(url,{headers:{Range:'bytes=0-1'},redirect:'follow',signal:AbortSignal.timeout(this.config.requestTimeoutMs)}),contentType=(response.headers.get('content-type')??'').split(';',1)[0].trim().toLowerCase();
      const supported=response.ok&&(contentType.startsWith('audio/')||contentType==='application/octet-stream'||contentType==='binary/octet-stream'||contentType==='video/mp2t'),finalUrl=response.url;
      let host='unknown',finalHost='unknown';try{host=new URL(url).hostname;}catch{}try{finalHost=new URL(finalUrl).hostname;}catch{}
      console.warn(JSON.stringify({level:'warn',msg:'public fallback audio probe',host,status:response.status,contentType:contentType||'missing',finalHost,accepted:supported&&/^https:\/\//i.test(finalUrl)}));
      await response.body?.cancel();return supported&&/^https:\/\//i.test(finalUrl)?finalUrl:null;
    } catch(error) { let host='unknown';try{host=new URL(url).hostname;}catch{}console.warn(JSON.stringify({level:'warn',msg:'public fallback audio probe failed',host,error:safeError(error)}));return null; }
  }
  private async json(source:Source,path:string,params:Record<string,string>):Promise<unknown> {
    const base=this.bases[source],u=new URL(path.replace(/^\/+/,''),base.endsWith('/')?base:base+'/');for(const [k,v] of Object.entries(params))u.searchParams.set(k,v);return this.jsonUrl(u.toString());
  }
  private async jsonUrl(url:string):Promise<unknown> {
    const r=await fetch(url,{headers:{accept:'application/json','user-agent':'Lossless-Extension/1.0'},signal:AbortSignal.timeout(this.config.requestTimeoutMs)});
    if(!r.ok)throw new Error('Upstream HTTP '+r.status);return r.json();
  }
}
function safeError(error:unknown):string { if(!(error instanceof Error))return 'unknown';const status=/HTTP (\d{3})/.exec(error.message)?.[1];return status?'HTTP_'+status:error.name; }
function obj(v:unknown):v is Obj{return typeof v==='object'&&v!==null;}
function make(s:Source,id:unknown,title:unknown,artist:unknown,album:unknown,duration:unknown,art:unknown):QobuzTrack|null {
  if((typeof id!=='string'&&typeof id!=='number')||typeof title!=='string'||!title.trim())return null;
  const raw=String(id);if(!/^[A-Za-z0-9_-]+$/.test(raw))return null;
  const d=Number(duration),image=typeof art==='string'&&/^https:\/\//i.test(art)?art:undefined;
  return {upstreamId:s+':'+raw,title:title.trim(),artist:typeof artist==='string'?artist:undefined,album:typeof album==='string'?album:undefined,duration:Number.isFinite(d)&&d>0?d:undefined,artworkURL:image};
}
function same(a:QobuzTrack,b:QobuzTrack):boolean {
  const n=(v:string|undefined)=>String(v??'').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g,'').replace(/[^a-z0-9]+/g,' ').trim();
  const at=n(a.title),bt=n(b.title),aa=n(a.artist),ba=n(b.artist);
  return !!at&&at===bt&&!!aa&&!!ba&&(aa.includes(ba)||ba.includes(aa))&&(!a.duration||!b.duration||Math.abs(a.duration-b.duration)<=8);
}
