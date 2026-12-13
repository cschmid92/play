import http from 'node:http';
import https from 'node:https';
import { Readable } from 'node:stream';
import { lookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';
const excluded = new BlockList();
for (const range of ['0.0.0.0/8','10.0.0.0/8','100.64.0.0/10','127.0.0.0/8','169.254.0.0/16',
  '172.16.0.0/12','192.0.0.0/24','192.0.2.0/24','192.88.99.0/24','192.168.0.0/16',
  '198.18.0.0/15','198.51.100.0/24','203.0.113.0/24','224.0.0.0/3']) {
  const [network, prefix] = range.split('/');
  excluded.addSubnet(network, Number(prefix));
}
const globalV6 = new BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');
excluded.addSubnet('2001::', 23, 'ipv6');
excluded.addSubnet('2001:db8::', 32, 'ipv6');
excluded.addSubnet('2002::', 16, 'ipv6');
excluded.addSubnet('3fff::', 20, 'ipv6');

export function publicAddress(ip) {
  if (isIP(ip) === 4) return !excluded.check(ip);
  return isIP(ip) === 6 && globalV6.check(ip, 'ipv6') && !excluded.check(ip, 'ipv6');
}

// Connect to the same address we validated, including after a stream redirect.
export async function fetchProvider(url,{method,headers,signal},configuredOrigin) {
  const host = url.hostname.replace(/^\[|\]$/g,'');
  const addresses = await lookup(host,{all:true});
  const fixedLocal = url.origin === configuredOrigin && (isIP(host) || host === 'localhost');
  if (!addresses.length || (!fixedLocal && addresses.some(entry=>!publicAddress(entry.address)))) throw Error('Invalid provider address');
  const target = addresses[0];
  const transport = url.protocol === 'https:' ? https : http;
  return new Promise((resolve,reject) => {
    const req = transport.request(url,{method,signal,agent:false,family:target.family,headers:{...headers,'accept-encoding':'identity'},
      lookup:(_name,_options,done)=>done(null,target.address,target.family)},res => {
      res.setTimeout(30000,()=>res.destroy());
      const empty = method === 'HEAD' || [204,205,304].includes(res.statusCode);
      if (empty) res.resume();
      resolve(new Response(empty ? null : Readable.toWeb(res),{status:res.statusCode,headers:res.headers}));
    });
    req.setTimeout(30000,()=>req.destroy()); req.on('error',reject); req.end();
  });
}
