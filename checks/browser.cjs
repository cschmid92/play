// Browser integration check. Run with Playwright Core, Chrome, and a short MPEG-4/AC-3 MKV fixture.
const { chromium } = require('playwright-core');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

async function check(browser,movie,insecure) {
  const page = await browser.newPage();
  const root = path.resolve(__dirname,'..');
  const provider = insecure ? 'http://provider.example' : 'https://provider.example';
  let requests = 0;
  if (insecure) {
    await page.route('http://aerial.example/**',route => {
      const file = path.resolve(root,'.'+new URL(route.request().url()).pathname);
      if (!file.startsWith(root+path.sep)) return route.abort();
      return route.fulfill({path:file});
    });
  }
  const errors = [];
  const diagnostics = [];
  page.on('console',msg => { if (['error','warning'].includes(msg.type())) diagnostics.push(msg.text()); });
  page.on('pageerror', error => errors.push(error.stack || error.message));
  await page.route(provider+'/**', async route => {
    requests++;
    const url = new URL(route.request().url());
    const headers = {'Access-Control-Allow-Origin':'*', 'Access-Control-Allow-Headers':'Range',
      'Access-Control-Expose-Headers':'Content-Range, Accept-Ranges, Content-Length'};
    if (url.pathname.endsWith('/player_api.php')) {
      const action = url.searchParams.get('action');
      let json;
      if (!action) json = {user_info:{auth:1}};
      else if (action.endsWith('categories')) json = [{category_id:1,category_name:'Cinema'}];
      else if (action === 'get_series_info') json = {episodes:{1:[{id:4,title:'Episode',container_extension:'mkv'}]}};
      else json = [{stream_id:3,series_id:3,category_id:1,name:'Playback check',container_extension:'mkv'}];
      return route.fulfill({headers,json});
    }
    const range = route.request().headers().range?.match(/^bytes=(\d+)-(\d*)$/);
    const start = Number(range?.[1] || 0), end = Math.min(movie.length-1,Number(range?.[2] || movie.length-1));
    if (range) headers['Content-Range'] = 'bytes '+start+'-'+end+'/'+movie.length;
    headers['Accept-Ranges'] = 'bytes';
    await route.fulfill({status:range ? 206 : 200,contentType:'application/octet-stream',headers,body:movie.subarray(start,end+1)});
  });
  await page.goto(insecure ? 'http://aerial.example/index.html' : pathToFileURL(path.resolve(__dirname,'../index.html')).href);
  await page.locator('#server').fill(provider);
  await page.locator('#username').fill('qa');
  await page.locator('#password').fill('qa');
  if (insecure) {
    const warning = page.waitForEvent('dialog').then(async dialog => {
      assert.match(dialog.message(),/without encryption/);
      await dialog.dismiss();
    });
    await Promise.all([warning,page.locator('#connect').click()]);
    assert.equal(requests,0);
    page.once('dialog', dialog=>dialog.accept());
  }
  await page.locator('#connect').click();
  await page.locator('#items .pick').first().waitFor();
  await page.locator('#category').click();
  await page.locator('#categoryFilter').fill('cin');
  await page.locator('#categoryFilter').press('Enter');
  assert.equal(await page.locator('#category').textContent(),'Cinema');
  for (const kind of ['movie','series']) {
    await page.locator('[data-kind='+kind+']').click();
    await page.locator('#items .pick').first().click();
    if (kind === 'series') await page.locator('#episodeList button').first().click();
    try {
      await page.waitForFunction(() => player.av && Number(player.av.currentTime) > 400, null, {timeout:20000});
    } catch (error) {
      throw Error(kind+' playback: '+await page.locator('#playerStatus').textContent()+'; '+errors.concat(diagnostics.slice(-12)).join(' / '),{cause:error});
    }
    assert(await page.evaluate(() => player.av.getStreams().some(s=>String(s.mediaType).toLowerCase()==='audio')));
    const audioPresent = await page.evaluate(async () => {
      const output = player.av.getAudioOutputNode();
      const analyser = output.context.createAnalyser();
      output.connect(analyser);
      const samples = new Uint8Array(analyser.fftSize);
      try {
        for (let attempt=0; attempt<30; attempt++) {
          analyser.getByteTimeDomainData(samples);
          if (samples.some(value=>Math.abs(value-128)>1)) return true;
          await new Promise(resolve=>setTimeout(resolve,50));
        }
        return false;
      } finally { output.disconnect(analyser); }
    });
    assert(audioPresent,kind+' should produce an audible AC-3 signal');
    await page.locator('#close').click();
    await page.evaluate(() => player.closing);
  }
  assert.deepEqual(errors,[]);
  await page.close();
  console.log('Passed sign-in, category selection and MKV movie/episode playback for '+provider);
}

async function main() {
  const movie = fs.readFileSync(process.argv[2]);
  const browser = await chromium.launch({ channel:'chrome', headless:true });
  try {
    await check(browser,movie,false);
    await check(browser,movie,true);
  } finally { await browser.close(); }
}
main().catch(error=>{console.error(error);process.exitCode=1;});
