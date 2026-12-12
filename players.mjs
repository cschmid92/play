import { createHash, randomUUID } from 'node:crypto';
import { readFile, mkdir, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import hashes from './players.json' with { type: 'json' };

const dir = join(dirname(fileURLToPath(import.meta.url)), 'vendor');
const libmedia = 'https://raw.githubusercontent.com/zhaohappy/libmedia/b0f4c88bc48070e92c322704dd02a3436541dca8/dist/';
export const playerFiles = Object.keys(hashes).map(file => 'vendor/'+file);

function source(path) {
  if (path === 'hls.min.js') return 'https://cdn.jsdelivr.net/npm/hls.js@1.7.5/dist/hls.min.js';
  const file = path.slice(3);
  if (file.endsWith('.js')) return 'https://cdn.jsdelivr.net/npm/@libmedia/avplayer@1.4.0/dist/umd/'+file;
  const name = file.split('-')[0];
  return libmedia + (['stretchpitch','resample'].includes(name) ? name : 'decode') + '/' + file;
}

function digest(bytes) { return createHash('sha256').update(bytes).digest('hex'); }

export async function preparePlayers(destination=dir) {
  await mkdir(join(destination,'av'), {recursive:true});
  const pending = Object.entries(hashes);
  async function install() {
    while (pending.length) {
      const [name,expected] = pending.shift();
      const file = join(destination,name);
      const existing = await readFile(file).catch(e=>{ if (e.code !== 'ENOENT') throw e; });
      if (existing && digest(existing) === expected) continue;
      let failure;
      for (let attempt=0; attempt<3; attempt++) {
        try {
          const response = await fetch(source(name),{signal:AbortSignal.timeout(45000),redirect:'error'});
          if (!response.ok) throw Error('Download returned '+response.status);
          const bytes = Buffer.from(await response.arrayBuffer());
          if (digest(bytes) !== expected) throw Error('Unexpected file digest');
          const temp = file+'.'+randomUUID();
          await writeFile(temp,bytes,{flag:'wx'});
          await rename(temp,file);
          failure = null;
          break;
        } catch (e) { failure = e; }
      }
      if (failure) throw Error('Cannot verify player file '+name+': '+failure.message);
    }
  }
  await Promise.all(Array.from({length:5},install));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await preparePlayers();
