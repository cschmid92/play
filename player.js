'use strict';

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
let playerLibrary;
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
function clock(ms) {
  const seconds = Math.floor(Number(ms)/1000);
  return Math.floor(seconds/60)+':'+String(seconds%60).padStart(2,'0');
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
    el('togglePlay').onclick = () => {
      if (this.stoppedLive) return this.open(this.stoppedLive,true);
      if (this.liveSource && this.running) {
        const source = this.liveSource;
        this.stop();
        this.stoppedLive = source;
        el('extended').hidden = false;
        el('togglePlay').textContent = 'Play live';
        el('playerStatus').textContent = 'Live playback stopped.';
        return;
      }
      return this.togglePlayback();
    };
    this.togglePlayback = () => this.control(async av => {
      if (this.running) await av.pause();
      else {
        await window.AVPlayer.audioContext?.resume();
        await av.play({audio:true,video:true,subtitle:false});
        this.running = true;
        el('togglePlay').textContent = this.liveSource ? 'Stop' : 'Pause';
      }
    });
    el('toggleSound').onclick = () => this.control(async av => {
      await window.AVPlayer.audioContext?.resume();
      av.setVolume(av.getVolume() ? 0 : 1);
      el('playerStatus').textContent = '';
      el('toggleSound').textContent = av.getVolume() ? 'Mute' : 'Unmute';
    });
    el('seek').onchange = () => this.control(av => av.seek(BigInt(el('seek').value)));
    el('seek').oninput = () => { this.scrubbing = true; el('elapsed').textContent = clock(el('seek').value); };
  }
  async control(action) {
    if (!this.av || !this.ready || this.busy) return;
    this.busy = true;
    const version = this.version;
    try { await action(this.av); }
    catch { if (version === this.version) this.fail('Could not complete that player action.'); }
    finally { if (version === this.version) this.busy = this.scrubbing = false; }
  }
  stop() {
    this.version++;
    this.liveSource = null;
    this.stoppedLive = null;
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
  async open(url,isLive=false) {
    const version = this.version;
    this.liveSource = isLive ? url : null;
    this.stoppedLive = null;
    el('extended').hidden = false;
    el('seek').hidden = isLive;
    el('elapsed').textContent = isLive ? 'LIVE' : '';
    el('playerStatus').textContent = 'Opening stream...';
    try { await this.load(url,version,isLive); }
    catch (error) {
      if (version !== this.version) return;
      if (error.name === 'NotAllowedError') el('playerStatus').textContent = 'Press Play to start.';
      else this.fail('Could not open this stream. Check browser access (CORS), the media format and provider availability.');
    }
  }
  async load(url,version,isLive) {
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
    listen('playing',()=>{this.running=true; el('togglePlay').textContent=isLive ? 'Stop' : 'Pause'; el('playerStatus').textContent='';});
    listen('paused',()=>{this.running=false; el('togglePlay').textContent='Play';});
    listen('ended',()=>{this.running=false; el('togglePlay').textContent='Replay';});
    listen('time',()=>{
      if (isLive || this.scrubbing) return;
      const current = av.currentTime, duration = av.getDuration();
      el('seek').max=String(duration); el('seek').value=String(current);
      el('elapsed').textContent=clock(current)+' / '+clock(duration);
    });
    el('togglePlay').textContent='Play'; el('toggleSound').textContent='Mute';
    await av.load(url,{isLive,ext:isLive ? 'm3u8' : undefined,http:{credentials:'omit',referrerPolicy:'no-referrer'}});
    if (version !== this.version) return;
    if (isLive) {
      const audio = await av.getAudioList();
      if (version !== this.version) return;
      this.tracks(audio.list,audio.selectedIndex,id=>this.control(p=>p.selectAudio(id)));
    } else {
      const audio = av.getStreams().filter(s=>String(s.mediaType).toLowerCase()==='audio');
      this.tracks(audio.map(s=>({id:s.id,name:s.metadata?.title,lang:s.metadata?.language})),av.getSelectedAudioStreamId(),id=>this.control(p=>p.selectAudio(id)));
    }
    this.ready = true;
    await av.play({audio:true,video:true,subtitle:false});
    if (version !== this.version) return;
    this.running = true; el('togglePlay').textContent=isLive ? 'Stop' : 'Pause';
    const needsAudioGesture = !av.isMSE() && AV.audioContext?.state === 'suspended';
    el('playerStatus').textContent = needsAudioGesture ? 'Tap Enable sound to start audio.' : '';
    if (needsAudioGesture) {
      av.setVolume(0); el('toggleSound').textContent='Enable sound';
    }
  }
}
