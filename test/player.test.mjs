import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import fs from 'node:fs';
import { preparePlayers } from '../players.mjs';

const code = name => fs.readFileSync(new URL('../'+name,import.meta.url),'utf8');
function view() {
  const nodes=new Map();
  function element() {
    return {
      value:'',textContent:'',hidden:true,children:[],dataset:{},classList:{remove(){},toggle(){}},
      append(...items){this.children.push(...items)},
      replaceChildren(...items){this.children=items},
      setAttribute(){},removeAttribute(){},querySelectorAll(){return this.children},
      focus(){ctx.document.activeElement=this},click(){this.onclick()},
      pause(){},load(){},play(){return Promise.reject(Object.assign(Error(),{name:'NotSupportedError'}))}
    };
  }
  const getElementById=id=>{if(!nodes.has(id)) nodes.set(id,element());return nodes.get(id)};
  const ctx=vm.createContext({
    URL, AbortController,setTimeout,clearTimeout,console,location:{origin:'https://aerial.invalid',protocol:'https:'},
    navigator:{},document:{getElementById,addEventListener(){},createDocumentFragment:element,createElement:element,querySelectorAll:()=>[]},
    ResizeObserver:class{observe(){}},window:{isSecureContext:true},
    fetch:async()=>({ok:true,headers:{get:()=>'application/json'},json:async()=>({version:3})})
  });
  for (const file of ['library.js','player.js','app.js']) vm.runInContext(code(file),ctx);
  return {ctx,run:js=>vm.runInContext(js,ctx),get:getElementById};
}

test('category search filters options independently of title search and clears with All categories',()=>{
  const {run,get} = view();
  run("listings=[{name:'First',categories:['French']},{name:'Second',categories:['English']}]; updateCategories()");
  get('search').value='Second';
  get('category').click();
  get('categoryFilter').value='ENg';
  get('categoryFilter').oninput();
  const options = get('categoryOptions').children[0].children;
  assert.deepEqual(options.map(b=>b.textContent),['All categories','English']);
  options[1].click();
  assert.equal(get('category').value,'English');
  assert.equal(get('search').value,'Second');
  assert.equal(get('notice').textContent,'1 title');
  get('category').click();
  get('categoryOptions').children[0].children[0].click();
  assert.equal(get('category').value,'');
});

test('both unsupported native movie playback and MKV episodes select the extended engine',async()=>{
  const {ctx,run}=view();
  const loaded=[];
  ctx.window.AVPlayer=class {
    on(){} async load(url){loaded.push(url)} async play(){} async destroy(){}
    getStreams(){return []} getSelectedAudioStreamId(){return -1}
  };
  run("engines.set('AVPlayer',Promise.resolve(window.AVPlayer))");
  await run("player.open({kind:'movie',ext:'mp4'},'/stream/movie/1.mp4')");
  await run("player.open({kind:'series',ext:'mkv'},'/stream/series/2.mkv')");
  assert.deepEqual(loaded,['https://aerial.invalid/stream/movie/1.mp4','https://aerial.invalid/stream/series/2.mkv']);
  run('player.stop()');
});
test('all configured player files match their digests and the decoder modules compile',async()=>{
  await preparePlayers();
  const {run}=view();
  for (const path of run("[...decoders.keys()].map(id=>decoderFile('decoder',id)).concat(decoderFile('resampler'),decoderFile('stretchpitcher'))")) {
    const bytes=fs.readFileSync(new URL('..'+new URL(path).pathname,import.meta.url));
    assert(await WebAssembly.compile(bytes));
  }
});
