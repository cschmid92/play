'use strict';

// URL canonicalizes numeric IPv4 aliases and compressed IPv6 before classification.
// DNS resolution and intermediate redirects remain under browser control.
function mediaTargetAllowed(value, source) {
  try {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return false;
    if (url.origin === source.origin) return true; // Also supports an explicitly chosen LAN provider.
    if (source.protocol === 'https:' && url.protocol !== 'https:') return false;
    const host = url.hostname.replace(/\.+$/, '');
    if (host.startsWith('[')) {
      // Only global unicast, excluding transition and special-use prefixes.
      const [a,b] = host.slice(1,-1).split(':').map(n => parseInt(n || '0',16));
      return a >= 0x2000 && a < 0x4000 && a !== 0x2002 &&
        !(a === 0x2001 && (b < 0x200 || b === 0xdb8)) && !(a === 0x3fff && b < 0x1000);
    }
    if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) {
      const [a,b,c] = host.split('.').map(Number);
      return !(a === 0 || a === 10 || a === 127 || a >= 224 ||
        (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
        (a === 172 && b >= 16 && b <= 31) ||
        (a === 192 && (b === 168 || (b === 0 && (c === 0 || c === 2)) || (b === 88 && c === 99))) ||
        (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
        (a === 203 && b === 0 && c === 113));
    }
    return host.includes('.') && !/(^|\.)(localhost|local|internal|home\.arpa)$/.test(host);
  } catch { return false; }
}

function guardedLoader(Base, source, blocked) {
  return class extends Base {
    load(context, config, callbacks) {
      const reject = () => {
        if (blocked) queueMicrotask(blocked);
        callbacks.onError({code:0,text:'Blocked media destination'},context,null,this.stats);
      };
      if (!mediaTargetAllowed(context.url,source)) return reject();
      return super.load(context,config,{
        ...callbacks,
        onSuccess:(response,...args) => {
          // XHR already followed the redirect. Do not consume an unsafe response.
          if (response.url && !mediaTargetAllowed(response.url,source)) return reject();
          callbacks.onSuccess(response,...args);
        }
      });
    }
  };
}

// Codec IDs from @libmedia/avutil 1.4.0. Only local, pinned modules can be loaded.
const decoders = new Map([
  [2,'mpeg2video'],[12,'mpeg4'],[27,'h264'],[139,'vp8'],[167,'vp9'],[173,'hevc'],[225,'av1'],
  [86017,'mp3'],[86018,'aac'],[86019,'ac3'],[86020,'dca'],[86021,'vorbis'],[86028,'flac'],[86056,'eac3'],[86076,'opus']
]);
// Pending decoder reads return end-of-stream when we retire their pipeline.
const playerTeardown = {active:false};
const AerialCodecs = new Map();
function codecName(type,id) {
  return type === 'decoder' ? decoders.get(id) : type === 'resampler' ? 'resample' : type === 'stretchpitcher' ? 'stretchpitch' : undefined;
}
let playerLibrary, hlsLibrary;
function localScript(path) {
  return new Promise((resolve,reject) => {
    const script = document.createElement('script');
    script.src = new URL(path,document.baseURI).href;
    script.onload = () => resolve();
    script.onerror = () => { script.remove(); reject(Error('A bundled player file is missing. Extract the complete folder.')); };
    document.head.append(script);
  });
}
// libmedia 1.4.0 calls this async hook before decoding. Classic scripts also load from file://.
const codecLoads = new Map();
function loadCodec(name) {
  if (!codecLoads.has(name)) {
    const loading = localScript('vendor/av/'+name+'.codec.js').then(() => {
      const bytes = Uint8Array.from(atob(AerialCodecs.get(name)), c => c.charCodeAt(0));
      AerialCodecs.delete(name);
      return bytes.buffer;
    }).catch(error => { codecLoads.delete(name); throw error; });
    codecLoads.set(name,loading);
  }
  return codecLoads.get(name);
}
function loadPlayer() {
  if (!playerLibrary) playerLibrary = localScript('vendor/av/avplayer.js').then(() => window.AVPlayer).catch(error => { playerLibrary = null; throw error; });
  return playerLibrary;
}
function loadHls() {
  if (!hlsLibrary) hlsLibrary = localScript('hls.min.js').then(()=>window.Hls).catch(error=>{ hlsLibrary=null; throw error; });
  return hlsLibrary;
}
function button(id,label,symbol) {
  const control = el(id);
  control.setAttribute('aria-label',label);
  control.title = label;
  control.textContent = symbol;
}
function clock(ms) {
  const seconds = Math.floor(Number(ms)/1000);
  return Math.floor(seconds/60)+':'+String(seconds%60).padStart(2,'0');
}
// Observe the presentation clock, not the distance to the live edge. A delayed
// but smoothly playing stream does not by itself indicate audio/video drift.
function watchLive(video, hls, reconnect) {
  let previous, stalled = 0, cooldown = 0, seeking = false;
  let lastFragment, timingFault = false, skewed = false;
  const fragment = (_, {frag}) => {
    if (frag.type !== 'main' || video.paused || video.seeking) return;
    const streams = frag.elementaryStreams;
    const skew = Math.abs(streams?.audio?.startPTS - streams?.video?.startPTS);
    // Compare adjacent fragments only. Ad breaks and rendition switches can
    // legitimately reset the timestamp origin.
    if (lastFragment && frag.cc === lastFragment.cc && frag.level === lastFragment.level &&
        frag.sn === lastFragment.sn + 1) {
      const gap = frag.startPTS - lastFragment.endPTS;
      if (Math.abs(gap) > 2 || (skewed && skew > 1.5)) timingFault = true;
    }
    skewed = skew > 1.5;
    lastFragment = frag;
  };
  if (hls) hls.on('hlsFragChanged', fragment);
  function reset() {
    previous = lastFragment = undefined;
    stalled = 0;
    timingFault = skewed = seeking = false;
  }
  function tick() {
    const now = performance.now();
    if (video.paused || video.ended || video.error || video.playbackRate <= 0) return reset();
    const current = {time:video.currentTime, now, rate:video.playbackRate};
    const before = previous;
    previous = current;
    if (!before || now-before.now > 3000 || before.rate !== current.rate) {
      stalled = 0;
      timingFault = false;
      return;
    }
    const elapsed = now-before.now;
    const moved = current.time-before.time;
    const jump = !video.seeking && !seeking && (moved < -1 || moved > elapsed*current.rate/1000 + 2);
    seeking = video.seeking;
    stalled = Math.abs(moved) < 0.01 ? stalled + elapsed : 0;
    if (now < cooldown) { timingFault = false; return; }
    if (!jump && !timingFault && stalled < 6000) return;

    const stuck = stalled >= 6000;
    reset();
    // Let the engine handle short underruns. First seek within actual buffered
    // media. Reopen only if the timeline stays stuck or there is nothing to seek.
    const ranges = video.buffered;
    if (stuck && (!ranges.length || video.seeking || (cooldown && now < cooldown + 15000))) {
      cooldown = now + 10000;
      reconnect(now);
      return;
    }
    if (!ranges.length) return;
    const i = ranges.length-1, start = ranges.start(i), end = ranges.end(i);
    const sync = hls?.liveSyncPosition;
    const target = Number.isFinite(sync) && sync >= start && sync < end-0.25
      ? sync : Math.max(start, end-3);
    cooldown = now + 10000;
    try { video.currentTime = target; }
    catch { reconnect(now); }
  }
  const timer = setInterval(tick,1000);
  video.addEventListener('pause',reset);
  return () => {
    clearInterval(timer);
    video.removeEventListener('pause',reset);
    if (hls) hls.off('hlsFragChanged',fragment);
  };
}

class MediaPlayer {
  constructor() {
    this.version = 0;
    this.closing = Promise.resolve();
    this.resize = new ResizeObserver(() => {
      const frame = el('canvas');
      if (this.ready && frame.clientWidth) this.av?.resize(frame.clientWidth,frame.clientHeight);
    });
    this.resize.observe(el('canvas'));
    el('maximize').onclick = async () => {
      if (document.fullscreenElement) await document.exitFullscreen();
      else if (el('extended').requestFullscreen) await el('extended').requestFullscreen();
      else el('viewer').classList.toggle('expanded');
    };
    this.volume = this.lastVolume = 1;
    for (const event of ['pointermove','pointerdown','keydown','focusin']) el('extended').addEventListener(event,()=>this.showControls());
    el('togglePlay').onclick = () => this.control(async av => {
      if (this.video) {
        if (this.video.paused) await this.video.play(); else this.video.pause();
      } else if (this.running) await av.pause();
      else {
        await window.AVPlayer.audioContext?.resume();
        if (this.av === av) await av.play({audio:true,video:true,subtitle:false});
      }
    });
    el('toggleSound').onclick = () => this.setVolume(this.volume ? 0 : this.lastVolume);
    el('volume').oninput = () => this.setVolume(Number(el('volume').value));
    el('seek').onchange = () => this.control(() => {
      const ms = Number(el('seek').value);
      if (this.video) this.video.currentTime = ms/1000;
      else return this.av.seek(BigInt(ms));
    });
    el('seek').oninput = () => { this.scrubbing = true; el('elapsed').textContent = clock(el('seek').value); };
  }
  setVolume(value) {
    if (value) this.lastVolume = value;
    this.volume = value;
    if (this.video) {
      this.video.muted = value === 0;
      this.video.volume = value;
    } else if (this.av && this.ready) {
      if (value) window.AVPlayer.audioContext?.resume().catch(()=>{});
      this.av.setVolume(value);
    }
    el('volume').value = value;
    button('toggleSound',value ? 'Mute' : 'Unmute',value ? '\u{1F50A}\uFE0E' : '\u{1F507}\uFE0E');
  }
  showControls() {
    clearTimeout(this.idle);
    el('extended').classList.remove('idle');
    if (this.running) this.idle = setTimeout(()=>el('extended').classList.add('idle'),2600);
  }
  playbackState(running) {
    this.running = running;
    button('togglePlay',running ? 'Pause' : 'Play',running ? '\u275A\u275A' : '\u25B6');
    if (running) el('playerStatus').textContent = '';
    this.showControls();
  }
  timeline(current,duration) {
    if (this.live || this.scrubbing || !Number.isFinite(duration) || duration<=0) return;
    el('seek').max = String(Math.round(duration));
    el('seek').value = String(Math.round(current));
    el('elapsed').textContent = clock(current)+' / '+clock(duration);
  }
  async control(action) {
    if (!this.ready || this.busy) return;
    this.busy = true;
    const version = this.version;
    try { await action(this.av); }
    catch { if (version === this.version) this.fail('Could not complete that player action.'); }
    finally { if (version === this.version) this.busy = this.scrubbing = false; }
  }
  stop() {
    this.unwatch?.(); this.unwatch = null;
    this.version++;
    clearTimeout(this.idle);
    const video = this.video;
    this.video = null;
    this.hls?.destroy(); this.hls = null;
    if (video) { video.pause(); video.removeAttribute('src'); video.load(); }
    this.ready = this.running = this.scrubbing = this.busy = false;
    const old = this.av;
    this.av = null;
    if (old) this.closing = this.closing.then(async () => {
      playerTeardown.active = true;
      try { await old.destroy(); } finally { playerTeardown.active = false; }
    }).catch(()=>{});
    el('canvas').replaceChildren();
    el('viewer').classList.remove('expanded');
    for (const id of ['extended','audioTrack','retry']) el(id).hidden = true;
    el('audioTrack').replaceChildren(); el('elapsed').textContent = '';
    el('seek').value = 0; el('seek').max = 0;
  }
  fail(message) {
    el('playerStatus').textContent = message;
    el('retry').hidden = false;
  }
  tracks(items,selected,change) {
    const menu = el('audioTrack');
    menu.hidden = items.length < 2;
    menu.replaceChildren(...items.map((t,i)=>new Option(t.name || t.lang || 'Audio '+(i+1),String(t.id ?? i))));
    menu.value = String(selected);
    menu.onchange = () => change(Number(menu.value));
  }
  async open(url,isLive=false,recovery={last:-Infinity,track:-1}) {
    const version = this.version;
    this.live = isLive;
    this.playbackState(false);
    el('extended').hidden = false;
    el('seek').hidden = isLive;
    el('elapsed').textContent = isLive ? 'LIVE' : '';
    el('playerStatus').textContent = 'Opening stream...';
    try {
      const source = new URL(url);
      if (!mediaTargetAllowed(url,source) || (provider && source.origin !== new URL(provider.base).origin))
        throw Error('Unexpected stream origin.');
      if (isLive || /\.m3u8?$/i.test(new URL(url).pathname)) await this.openHls(url,version,recovery);
      else await this.load(url,version);
    }
    catch (error) {
      if (version !== this.version) return;
      if (error.name === 'NotAllowedError') el('playerStatus').textContent = 'Press Play to start.';
      else this.fail('Could not open this stream. Check browser access (CORS), the media format and provider availability.');
    }
  }
  async openHls(url,version,recovery) {
    const video = this.video = document.createElement('video');
    video.playsInline = true;
    video.crossOrigin = 'anonymous';
    el('canvas').append(video);
    const on = (name,fn)=>video.addEventListener(name,()=>{if (version===this.version) fn();});
    on('playing',()=>this.playbackState(true));
    on('pause',()=>this.playbackState(false));
    on('ended',()=>this.playbackState(false));
    on('timeupdate',()=>this.timeline(video.currentTime*1000,video.duration*1000));
    on('error',()=>this.fail('Could not play this stream. Check provider access and retry.'));
    const native = video.canPlayType('application/vnd.apple.mpegurl');
    const safari = /Apple/.test(navigator.vendor || '');
    if (native && safari) video.src = url;
    else {
      const Hls = await loadHls();
      if (version !== this.version) return;
      if (Hls.isSupported()) {
        const loader = guardedLoader(Hls.DefaultConfig.loader,new URL(url),()=>{
          if (version !== this.version) return;
          this.stop();
          this.fail('Playback stopped. The playlist requested a blocked network destination.');
        });
        const hls = this.hls = new Hls({loader,
          enableWorker:true,backBufferLength:20,maxBufferLength:this.live ? 18 : 32,
          capLevelToPlayerSize:true,enableInterstitialPlayback:false});
        hls.on(Hls.Events.ERROR,(_,info)=>{
          if (version === this.version && info.fatal) {
            this.unwatch?.(); this.unwatch = null;
            hls.destroy(); this.hls=null;
            this.fail('The HLS stream stopped. Retry playback.');
          }
        });
        hls.on(Hls.Events.AUDIO_TRACKS_UPDATED,()=>{
          if (version !== this.version) return;
          if (hls.audioTracks[recovery.track]) {
            const selected = recovery.track;
            recovery.track = -1;
            hls.audioTrack = selected;
          }
          this.tracks(hls.audioTracks,hls.audioTrack,id=>{hls.audioTrack=id;});
        });
        hls.on(Hls.Events.AUDIO_TRACK_SWITCHED,(_,track)=>{
          if (version === this.version) el('audioTrack').value=String(track.id);
        });
        hls.attachMedia(video); hls.loadSource(url);
      } else if (native) video.src=url;
      else throw Error('HLS is unavailable.');
    }
    if (!this.hls && video.audioTracks) {
      const tracks = video.audioTracks;
      const update = () => {
        if (version !== this.version) return;
        const items = Array.from(tracks);
        if (items[recovery.track]) {
          const selected = recovery.track;
          recovery.track = -1;
          items.forEach((t,i)=>{t.enabled=i===selected;});
        }
        this.tracks(items.map(t=>({name:t.label,lang:t.language})),items.findIndex(t=>t.enabled),
          id=>items.forEach((t,i)=>{t.enabled=i===id;}));
      };
      tracks.onaddtrack = tracks.onchange = update;
      update();
    }
    this.ready=true;
    this.setVolume(this.volume);
    if (this.live) {
      this.unwatch = watchLive(video,this.hls,now=>{
        if (version !== this.version || now-recovery.last < 30000) return;
        const track = this.hls?.audioTrack ?? Array.from(video.audioTracks || []).findIndex(t=>t.enabled);
        this.stop();
        void this.open(url,true,{last:now,track});
      });
    }
    await video.play();
  }
  async load(url,version) {
    const [AV] = await Promise.all([loadPlayer(),this.closing]);
    if (version !== this.version) return;
    const container = document.createElement('div');
    container.className = 'renderer'; el('canvas').append(container);
    const binaries = new Map();
    class LocalPlayer extends AV {
      // The software renderer receives a decoded audio timestamp before the device plays it.
      videoSyncTime(pts) {
        const latency = AV.audioContext?.outputLatency;
        if (!Number.isFinite(latency) || latency <= 0) return pts;
        const audible = pts - BigInt(Math.round(latency * 1000));
        return audible > 0n ? audible : 0n;
      }
      async getResource(type,id,mediaType) {
        const name = codecName(type,id);
        if (!name) return undefined;
        if (!binaries.has(name)) binaries.set(name,await loadCodec(name));
        return super.getResource(type,id,mediaType);
      }
    }
    const av = this.av = new LocalPlayer({
      container, getWasm:(type,id)=>binaries.get(codecName(type,id)),
      // AVPlayer calls this after checking both selected codecs with MediaSource.
      checkUseMSE:()=>true, enableWorker:location.protocol !== 'file:',
      enableWebGPU:false, enableWebCodecs:true, enableHardware:true,
      preLoadTime:16
    });
    const listen = (event,callback) => av.on(event,(...args)=>{if (this.av === av) callback(...args);});
    listen('error',()=>this.fail('The player could not decode this stream.'));
    listen('playing',()=>this.playbackState(true));
    listen('played',()=>this.playbackState(true));
    listen('paused',()=>this.playbackState(false));
    listen('ended',()=>this.playbackState(false));
    listen('time',()=>this.timeline(Number(av.currentTime),Number(av.getDuration())));
    await av.load(url,{http:{credentials:'omit',referrerPolicy:'no-referrer'}});
    if (version !== this.version) return;
    const audio = av.getStreams().filter(s=>String(s.mediaType).toLowerCase()==='audio');
    this.tracks(audio.map(s=>({id:s.id,name:s.metadata?.title,lang:s.metadata?.language})),av.getSelectedAudioStreamId(),id=>this.control(p=>p.selectAudio(id)));
    this.ready = true;
    await av.play({audio:true,video:true,subtitle:false});
    if (version !== this.version) return;
    this.playbackState(true);
    this.setVolume(this.volume);
    const needsAudioGesture = !av.isMSE() && AV.audioContext?.state === 'suspended';
    el('playerStatus').textContent = needsAudioGesture ? 'Tap Unmute to start audio.' : '';
    if (needsAudioGesture) {
      this.setVolume(0);
    }
  }
}
