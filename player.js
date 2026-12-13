'use strict';

// Codec IDs from @libmedia/avutil 1.4.0. Only local, pinned modules can be loaded.
const decoders = new Map([
  [2,'mpeg2video'],[12,'mpeg4'],[27,'h264'],[139,'vp8'],[167,'vp9'],[173,'hevc'],[225,'av1'],
  [86017,'mp3'],[86018,'aac'],[86019,'ac3'],[86020,'dca'],[86021,'vorbis'],[86028,'flac'],[86056,'eac3'],[86076,'opus']
]);
// A retired libmedia pipeline can cancel outstanding reads after destroy() settles.
// Awaited operations still reject. Only unobserved cancellations from our own teardown are expected.
const playerTeardown = {active:false,cancelled:new Error('Media request cancelled on player shutdown')};
window.addEventListener('unhandledrejection',event => {
  if (event.reason === playerTeardown.cancelled) event.preventDefault();
});
const AerialCodecs = new Map();
function codecName(type,id) {
  return type === 'decoder' ? decoders.get(id) : type === 'resampler' ? 'resample' : type === 'stretchpitcher' ? 'stretchpitch' : undefined;
}
const engines = new Map();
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
function engine(name) {
  if (!engines.has(name)) {
    const path = name === 'Hls' ? 'vendor/hls.min.js' : 'vendor/av/avplayer.js';
    const promise = localScript(path).then(() => window[name]).catch(error => { engines.delete(name); throw error; });
    engines.set(name,promise);
  }
  return engines.get(name);
}
function clock(ms) {
  const seconds = Math.floor(Number(ms)/1000);
  return Math.floor(seconds/60)+':'+String(seconds%60).padStart(2,'0');
}
class MediaPlayer {
  constructor(video) {
    this.video = video;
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
    el('togglePlay').onclick = () => this.control(async av => {
      if (this.running) await av.pause();
      else {
        await window.AVPlayer.audioContext?.resume();
        await av.play({audio:true,video:true,subtitle:false});
        this.running = true;
        el('togglePlay').textContent = 'Pause';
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
    this.ready = this.running = this.scrubbing = this.busy = false;
    this.video.onerror = this.video.onplaying = null;
    this.hls?.destroy(); this.hls = null;
    this.video.pause(); this.video.removeAttribute('src'); this.video.load();
    const old = this.av;
    this.av = null;
    if (old) this.closing = this.closing.then(async () => {
      playerTeardown.active = true;
      try { await old.destroy(); } finally { playerTeardown.active = false; }
    }).catch(()=>{});
    el('canvas').replaceChildren();
    el('viewer').classList.remove('expanded');
    for (const id of ['extended','alternate','audioTrack','retry']) el(id).hidden = true;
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
  async open(item,source,mode='auto') {
    this.stop();
    const version = this.version;
    const url = new URL(source,document.baseURI).href;
    const playlist = item.kind === 'live' || item.ext === 'm3u8';
    const extended = mode === 'extended' || (mode === 'auto' && !playlist && !['mp4','m4v','webm','mov'].includes(item.ext));
    const video = this.video;
    video.hidden = extended;
    el('extended').hidden = !extended;
    el('alternate').hidden = playlist;
    el('alternate').textContent = extended ? 'Use browser player' : 'Use extended player';
    el('alternate').onclick = () => this.open(item,source,extended?'native':'extended');
    el('playerStatus').textContent = extended ? 'Loading extended player...' : 'Opening stream...';
    const fallback = () => {
      if (version !== this.version) return;
      if (mode === 'auto' && !playlist && !extended) return this.open(item,source,'extended');
      this.fail('Playback failed. Check the provider\'s HTTPS stream, browser access (CORS), and audio/video format.');
    };
    try {
      if (extended) {
        await this.openExtended(url,version);
        return;
      }
      if (playlist && !(video.canPlayType('application/vnd.apple.mpegurl') && /iPhone|iPad|Macintosh/.test(navigator.userAgent) && !/Chrome\//.test(navigator.userAgent))) {
        const Hls = await engine('Hls');
        if (version !== this.version) return;
        if (Hls.isSupported()) {
          const hls = this.hls = new Hls({backBufferLength:20,maxBufferLength:18,capLevelToPlayerSize:true});
          hls.on(Hls.Events.ERROR,(_,e)=>{ if (e.fatal && this.hls === hls) { hls.destroy(); this.hls = null; fallback(); } });
          hls.on(Hls.Events.AUDIO_TRACKS_UPDATED,()=>this.tracks(hls.audioTracks.map((t,i)=>({id:i,name:t.name,lang:t.lang})),hls.audioTrack,i=>{hls.audioTrack=i;}));
          hls.on(Hls.Events.AUDIO_TRACK_SWITCHED,()=>{ el('audioTrack').value = String(hls.audioTrack); });
          hls.attachMedia(video); hls.loadSource(url);
        } else video.src = url;
      } else video.src = url;
      video.onerror = fallback;
      video.onplaying = () => { el('playerStatus').textContent = ''; };
      await video.play();
    } catch (e) {
      if (version !== this.version) return;
      if (e.name === 'NotAllowedError') el('playerStatus').textContent = 'Press Play to start.';
      else fallback();
    }
  }
  async openExtended(url,version) {
    const [AV] = await Promise.all([engine('AVPlayer'),this.closing]);
    if (version !== this.version) return;
    const container = document.createElement('div');
    container.className = 'renderer'; el('canvas').append(container);
    const binaries = new Map();
    class LocalPlayer extends AV {
      async getResource(type,id,mediaType) {
        const name = codecName(type,id);
        if (!name) return undefined;
        if (!binaries.has(name)) binaries.set(name,await loadCodec(name));
        return super.getResource(type,id,mediaType);
      }
    }
    const av = this.av = new LocalPlayer({
      container, getWasm:(type,id)=>binaries.get(codecName(type,id)), checkUseMSE:()=>false, enableWorker:false,
      enableWebGPU:false, enableWebCodecs:true, enableHardware:true
    });
    const listen = (event,callback) => av.on(event,(...args)=>{if (this.av === av) callback(...args);});
    listen('error',()=>this.fail('The extended player could not decode this stream. Check the stream or try the browser player.'));
    listen('playing',()=>{this.running=true; el('togglePlay').textContent='Pause'; el('playerStatus').textContent='';});
    listen('paused',()=>{this.running=false; el('togglePlay').textContent='Play';});
    listen('ended',()=>{this.running=false; el('togglePlay').textContent='Replay';});
    listen('time',()=>{
      if (this.scrubbing) return;
      const current = av.currentTime, duration = av.getDuration();
      el('seek').max=String(duration); el('seek').value=String(current);
      el('elapsed').textContent=clock(current)+' / '+clock(duration);
    });
    el('togglePlay').textContent='Play'; el('toggleSound').textContent='Mute';
    await av.load(url);
    if (version !== this.version) return;
    const audio = av.getStreams().filter(s=>String(s.mediaType).toLowerCase()==='audio');
    this.tracks(audio.map(s=>({id:s.id,name:s.metadata?.title,lang:s.metadata?.language})),av.getSelectedAudioStreamId(),id=>this.control(p=>p.selectAudio(id)));
    this.ready = true;
    await av.play({audio:true,video:true,subtitle:false});
    if (version !== this.version) return;
    this.running = true; el('togglePlay').textContent='Pause';
    el('playerStatus').textContent = AV.audioContext?.state === 'suspended' ? 'Tap Enable sound to start audio.' : '';
    if (AV.audioContext?.state === 'suspended') {
      av.setVolume(0); el('toggleSound').textContent='Enable sound';
    }
  }
}
