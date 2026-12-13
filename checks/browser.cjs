// Browser integration check. Run with Playwright Core, Chrome, and a short MPEG-4/AC-3 MKV fixture.
const { chromium } = require('playwright-core');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

async function main() {
  const movie = fs.readFileSync(process.argv[2]);
  const browser = await chromium.launch({ channel:'chrome', headless:true });
  try {
    const page = await browser.newPage();
    const errors = [];
    const diagnostics = [];
    page.on('console',msg => { if (['error','warning'].includes(msg.type())) diagnostics.push(msg.text()); });
    page.on('pageerror', error => errors.push(error.stack || error.message));
    await page.route('https://provider.example/**', async route => {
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
    await page.goto(pathToFileURL(path.resolve(__dirname,'../index.html')).href);
    await page.locator('#server').fill('https://provider.example');
    await page.locator('#username').fill('qa');
    await page.locator('#password').fill('qa');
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
    console.log('Passed file launch, sign-in, category selection and MKV movie/episode playback.');
  } finally { await browser.close(); }
}
main().catch(error=>{console.error(error);process.exitCode=1;});
