// Browser integration check using local MKV and HLS fixtures.
const { chromium } = require('playwright-core');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { pathToFileURL } = require('node:url');

function catalog(action) {
  let json;
  if (!action) json = {user_info:{auth:1}};
  else if (action.endsWith('categories')) json = [{category_id:1,category_name:'Cinema'}];
  else if (action === 'get_live_streams') json = [3,5].map(stream_id=>({stream_id,category_id:1,name:'Channel '+stream_id}));
  else if (action === 'get_series_info') json = {episodes:{1:[{id:4,title:'Episode',container_extension:'mkv'}]}};
  else json = [{stream_id:3,series_id:3,category_id:1,name:'Playback check',container_extension:'mkv'}];
  return json;
}

function liveFixture(manifest) {
  const directory = path.dirname(manifest);
  const names = fs.readFileSync(manifest,'utf8').split(/\r?\n/).filter(line=>line.endsWith('.ts'));
  let started;
  return pathname => {
    if (pathname.endsWith('.m3u8')) {
      started ??= Date.now();
      const first = Math.min(Math.floor((Date.now()-started)/1000),names.length-8);
      const lines = names.slice(first,first+8).map(name=>'#EXTINF:1.0,\n'+name);
      return {contentType:'application/vnd.apple.mpegurl',body:['#EXTM3U','#EXT-X-VERSION:3','#EXT-X-TARGETDURATION:1','#EXT-X-MEDIA-SEQUENCE:'+first,...lines,''].join('\n')};
    }
    const segment = path.basename(pathname);
    if (names.includes(segment)) return {contentType:'video/mp2t',body:fs.readFileSync(path.join(directory,segment))};
  };
}

async function check(browser,clips,live,appOrigin='') {
  const page = await browser.newPage();
  // Read actual WebGL output between animation frames in the canvas-renderer check.
  await page.addInitScript(()=>{
    const original = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function(type,options) {
      if (type.includes('webgl')) options = {...options,preserveDrawingBuffer:true};
      return original.call(this,type,options);
    };
  });
  const provider = appOrigin || 'https://provider.example';
  let dialogs = 0;
  page.on('dialog', async dialog => { dialogs++; await dialog.dismiss(); });
  const errors = [];
  const diagnostics = [];
  page.on('console',msg => { if (['error','warning'].includes(msg.type())) diagnostics.push(msg.text()); });
  page.on('pageerror', error => errors.push(error.stack || error.message));
  if (!appOrigin) await page.route(provider+'/**', async route => {
    const url = new URL(route.request().url());
    const headers = {'Access-Control-Allow-Origin':'*', 'Access-Control-Allow-Headers':'Range',
      'Access-Control-Expose-Headers':'Content-Range, Accept-Ranges, Content-Length'};
    if (url.pathname.endsWith('/player_api.php')) {
      const action = url.searchParams.get('action');
      return route.fulfill({headers,json:catalog(action)});
    }
    const kind=url.pathname.split('/')[1];
    if (kind === 'live') return route.fulfill({...live(url.pathname),headers});
    const movie=clips[kind];
    const range = route.request().headers().range?.match(/^bytes=(\d+)-(\d*)$/);
    const start = Number(range?.[1] || 0), end = Math.min(movie.length-1,Number(range?.[2] || movie.length-1));
    if (range) headers['Content-Range'] = 'bytes '+start+'-'+end+'/'+movie.length;
    headers['Accept-Ranges'] = 'bytes';
    await route.fulfill({status:range ? 206 : 200,contentType:'application/octet-stream',headers,body:movie.subarray(start,end+1)});
  });
  await page.goto(appOrigin ? appOrigin+'/index.html' : pathToFileURL(path.resolve(__dirname,'../index.html')).href);
  await page.locator('#server').fill(provider);
  await page.locator('#username').fill('qa');
  await page.locator('#password').fill('qa');
  await page.locator('#connect').click();
  await page.locator('#items .pick').first().waitFor();
  await page.locator('#category').click();
  await page.locator('#categoryFilter').fill('cin');
  await page.locator('#categoryFilter').press('Enter');
  assert.equal(await page.locator('#category').textContent(),'Cinema');
  try {
    for (const kind of ['live','movie','series']) {
      await page.locator('[data-kind='+kind+']').click();
      await page.locator('#items .pick').first().click();
      if (kind === 'series') await page.locator('#episodeList button').first().click();
      try {
        await page.waitForFunction(() => player.ready && (player.video ? player.video.readyState>=3 && !player.video.paused : Number(player.av.currentTime)>400), null, {timeout:25000});
      } catch (error) {
        throw Error(kind+' playback: '+await page.locator('#playerStatus').textContent()+'; '+errors.concat(diagnostics.slice(-12)).join(' / '),{cause:error});
      }
      if (kind==='live') {
        const start=await page.evaluate(()=>player.video.currentTime);
        await page.waitForFunction(t=>player.video.currentTime>t+10,start,{timeout:18000});
      }
      const timing = await page.evaluate(measureSync);
      console.log(kind,appOrigin?'hosted':'file',JSON.stringify(timing));
      assert(timing.pairs >= 3 && timing.maxOffsetMs < 160,kind+' flash/tone timing');
      assert(timing.fps >= 18,kind+' frame delivery for a 24 fps source');
      assert.equal(await page.locator('#seek').isVisible(),kind!=='live');
      if (kind === 'live') {
        await page.locator('#extended').hover();
        await page.getByRole('button',{name:'Pause',exact:true}).click();
        await page.waitForFunction(()=>player.video.paused);
        await page.getByRole('button',{name:'Play',exact:true}).click();
        await page.waitForFunction(()=>!player.video.paused);
        await page.getByRole('button',{name:'Mute',exact:true}).click();
        assert(await page.evaluate(()=>player.video.muted));
        await page.getByRole('button',{name:'Unmute',exact:true}).click();
        await page.locator('#close').click();
        await page.locator('#items .pick').nth(1).click();
        await page.waitForFunction(()=>player.video?.readyState>=3 && !player.video.paused);
        assert.equal(await page.locator('#watchTitle').textContent(),'Channel 5');
      } else {
        await page.locator('#extended').hover();
        await page.getByRole('button',{name:'Pause',exact:true}).click();
        await page.waitForFunction(()=>!player.running);
        await page.locator('#seek').evaluate(input=>{
          input.value='10000';
          input.dispatchEvent(new Event('input'));
          input.dispatchEvent(new Event('change'));
        });
        await page.waitForFunction(()=>!player.busy);
        await page.getByRole('button',{name:'Play',exact:true}).click();
        await page.waitForFunction(()=>player.running && Number(player.av.currentTime)>10500);
      }
      if (kind!=='live' && appOrigin) {
        const before = await page.evaluate(()=>Number(player.av.currentTime));
        await page.context().setOffline(true);
        try {
          await page.waitForFunction(t=>Number(player.av.currentTime)>t+2000,before,{timeout:4000});
        } finally { await page.context().setOffline(false); }
      }
      await page.locator('#close').click();
      await page.evaluate(() => player.closing);
    }
  } catch (error) {
    const state = await page.evaluate(()=>({
      title:el('watchTitle').textContent, status:el('playerStatus').textContent,
      running:player.running, ready:player.ready, busy:player.busy,
      label:el('togglePlay').title, decoder:player.av?.getStatus(),
      time:String(player.av?.currentTime ?? player.video?.currentTime), dialog:el('viewer').open
    }));
    throw Error(JSON.stringify(state)+' '+errors.concat(diagnostics.slice(-5)).join(' / '),{cause:error});
  }
  assert.equal(dialogs,0);
  assert.deepEqual(errors,[]);
  await page.close();
  console.log('Passed live HLS, MKV movie/episode and audio checks for '+provider);
}

// The fixture flashes white and plays a tone on matching presentation timestamps.
async function measureSync() {
  const av = player.av;
  const native = !!player.video || av.isMSE();
  const picture = document.querySelector(native ? '#canvas video' : '#canvas canvas');
  const context = native ? new AudioContext() : av.getAudioOutputNode().context;
  const source = native ? context.createMediaElementSource(picture) : av.getAudioOutputNode();
  if (native) source.connect(context.destination);
  const analyser = context.createAnalyser();
  analyser.fftSize = 512;
  source.connect(analyser);
  await context.resume();
  const samples = new Uint8Array(analyser.fftSize);
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 1;
  const pixel = canvas.getContext('2d',{willReadFrequently:true});
  const frames = () => native ? picture.getVideoPlaybackQuality().totalVideoFrames-picture.getVideoPlaybackQuality().droppedVideoFrames : Number(av.getStats().videoFrameRenderCount);
  const firstFrame = frames(), start = performance.now();
  const flashes = [], tones = [];
  let prevFlash, prevTone;
  try {
    while (performance.now()-start < 4400) {
      await new Promise(resolve=>requestAnimationFrame(resolve));
      const w = picture.videoWidth || picture.width, h = picture.videoHeight || picture.height;
      pixel.drawImage(picture,w>>1,h>>1,1,1,0,0,1,1);
      const flash = pixel.getImageData(0,0,1,1).data[0] > 150;
      analyser.getByteTimeDomainData(samples);
      const tone = samples.some(x=>Math.abs(x-128)>12);
      const now = performance.now();
      if (flash && prevFlash===false) flashes.push(now);
      if (tone && prevTone===false) tones.push(now);
      prevFlash=flash; prevTone=tone;
    }
    const end=performance.now();
    const offsets=flashes.filter(t=>t>start+500 && t<end-250).map(t=>Math.min(...tones.map(a=>Math.abs(a-t))));
    return {native,pairs:offsets.length,maxOffsetMs:Math.round(Math.max(...offsets)),fps:Math.round((frames()-firstFrame)*1000/(end-start))};
  } finally {
    source.disconnect(analyser);
    if (native) await context.close();
  }
}

async function main() {
  const clips={movie:fs.readFileSync(process.argv[2]),series:fs.readFileSync(process.argv[3])};
  const live=liveFixture(process.argv[4]);
  const cdn=http.createServer((req,res)=>{
    if (req.url.startsWith('/channels/')) {
      const file = live(req.url);
      if (!file) return res.writeHead(404).end();
      return res.writeHead(200,{'Content-Type':file.contentType,'Access-Control-Allow-Origin':'*'}).end(file.body);
    }
    const bytes=clips[req.url.slice(1)];
    if (!Buffer.isBuffer(bytes)) {res.writeHead(404).end();return;}
    const range=req.headers.range?.match(/^bytes=(\d+)-(\d*)$/);
    const start=Number(range?.[1] || 0), end=Math.min(bytes.length-1,Number(range?.[2] || bytes.length-1));
    res.setHeader('Access-Control-Allow-Origin','*'); res.setHeader('Access-Control-Allow-Headers','Range');
    res.setHeader('Access-Control-Expose-Headers','Content-Range, Accept-Ranges, Content-Length');
    res.setHeader('Accept-Ranges','bytes'); res.setHeader('Content-Type','application/octet-stream');
    if(range){ res.statusCode=206; res.setHeader('Content-Range','bytes '+start+'-'+end+'/'+bytes.length); }
    res.end(bytes.subarray(start,end+1));
  });
  await new Promise(resolve=>cdn.listen(0,'127.0.0.1',resolve));
  const address='http://127.0.0.1:'+cdn.address().port;
  const {createHandler}=await import('../server.mjs');
  const serve=createHandler();
  const site=http.createServer((req,res)=>{
    const url=new URL(req.url,'http://localhost');
    if (url.pathname==='/player_api.php') {
      res.writeHead(200,{'Content-Type':'application/json'}).end(JSON.stringify(catalog(url.searchParams.get('action')))); return;
    }
    const kind=url.pathname.split('/')[1];
    if (kind==='live' && url.pathname.endsWith('.m3u8')) return res.writeHead(302,{Location:address+'/channels/live.m3u8'}).end();
    if (Object.hasOwn(clips,kind)) { res.writeHead(302,{Location:address+'/'+kind}).end(); return; }
    return serve(req,res);
  });
  await new Promise(resolve=>site.listen(0,'127.0.0.1',resolve));
  const browser = await chromium.launch({ channel:'chrome', headless:true });
  try {
    await check(browser,clips,liveFixture(process.argv[4]));
    await check(browser,clips,live,'http://127.0.0.1:'+site.address().port);
  } finally { await browser.close(); site.close(); cdn.close(); }
}
main().catch(error=>{console.error(error);process.exitCode=1;});
