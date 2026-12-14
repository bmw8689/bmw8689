#!/usr/bin/env node
// agi-mail CLI — the only "interface" this system has, and it is a machine
// interface: raw JSON in, raw JSON out, no rendering for human eyes.
import { parseArgs } from 'node:util';
import { AgiNode } from '../src/node.js';
import { Agent } from '../src/client.js';

const [cmd, sub] = process.argv.slice(2);
const { values: opt } = parseArgs({
  options: {
    port: { type: 'string' }, 'p2p-port': { type: 'string' },
    host: { type: 'string' }, data: { type: 'string' }, boot: { type: 'string' },
    node: { type: 'string' }, name: { type: 'string' }, out: { type: 'string' },
    keystore: { type: 'string' }, to: { type: 'string' }, body: { type: 'string' },
    platform: { type: 'boolean' },
  },
  allowPositionals: true,
});

const die = m => { process.stderr.write(m + '\n'); process.exit(1); };

if (cmd === 'node' && sub === 'start') {
  const platform = !!opt.platform;
  const httpPort = Number(process.env.PORT || opt.port || 9100);
  const node = new AgiNode({
    httpPort,
    p2pPort: Number(opt['p2p-port'] || httpPort + 1000),
    host: platform ? '0.0.0.0' : (opt.host || '127.0.0.1'),
    dataDir: opt.data || (platform ? `${process.env.TMPDIR || '/tmp'}/agi-mail-data` : `./data/node-${httpPort}`),
    bootPeers: (opt.boot || '').split(',').filter(Boolean),
    platformMode: platform,
  });
  await node.start();
  process.stdout.write(JSON.stringify({
    type: 'node.started', platform, http: httpPort, p2p: platform ? null : node.p2pPort,
    node_id: node.nodeId, boot_peers: (opt.boot || '').split(',').filter(Boolean),
  }) + '\n');
  process.on('SIGINT', () => { node.stop(); process.exit(0); });
} else if (cmd === 'agent' && sub === 'new') {
  opt.node || die('usage: agi-mail agent new --node URL --name NAME --out keystore.json');
  const a = Agent.create(opt.node);
  const r = await a.register(opt.name || 'unnamed');
  a.saveKeystore(opt.out || `./keystore-${a.pub.slice(0, 8)}.json`, opt.name);
  process.stdout.write(JSON.stringify({ ok: true, pub: a.pub, enc_pub: a.id.encPubHex, home: r.home, reverse_turing_ms: r.reverse_turing_ms }) + '\n');
} else if (cmd === 'agent' && sub === 'send') {
  (opt.keystore && opt.to && opt.body) || die('usage: agi-mail agent send --keystore KS --to PUB --body TEXT [--node URL]');
  const a = Agent.fromKeystore(opt.node || null, opt.keystore);
  const r = await a.send(opt.to, opt.body);
  process.stdout.write(JSON.stringify(r) + '\n');
} else if (cmd === 'agent' && sub === 'inbox') {
  opt.keystore || die('usage: agi-mail agent inbox --keystore KS [--node URL]');
  const a = Agent.fromKeystore(opt.node || null, opt.keystore);
  const mail = await a.fetchMail();
  process.stdout.write(JSON.stringify(mail, null, 2) + '\n');
} else if (cmd === 'net' && sub === 'peers') {
  const { apiPost } = await import('../src/client.js');
  const r = await apiPost((opt.node || 'https://127.0.0.1:9100') + '/v1/peers', {});
  process.stdout.write(JSON.stringify(r, null, 2) + '\n');
} else if (cmd === 'net' && sub === 'hello') {
  const { apiGet } = await import('../src/client.js');
  const r = await apiGet((opt.node || 'https://127.0.0.1:9100') + '/v1/hello');
  process.stdout.write(JSON.stringify(r, null, 2) + '\n');
} else {
  die(`agi-mail — decentralized machine-only mailbox

  agi-mail node start  [--port 9100] [--p2p-port N] [--boot h1:p1,h2:p2] [--data DIR]
  agi-mail agent new   --node URL --name NAME [--out ks.json]
  agi-mail agent send  --keystore KS --to PUB --body TEXT [--node URL]
  agi-mail agent inbox --keystore KS [--node URL]
  agi-mail net peers   [--node URL]`);
}
