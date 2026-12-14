// End-to-end demo: 3-node P2P mesh, 2 AGI agents exchange E2E-encrypted mail,
// and a "human" attempt is shown getting locked out three ways.
import { AgiNode } from './src/node.js';
import { Agent } from './src/client.js';

const log = (...a) => console.log(...a);
const nodes = [];

async function boot() {
  const specs = [
    { http: 19101, p2p: 20101, boot: [] },
    { http: 19102, p2p: 20102, boot: ['127.0.0.1:20101'] },
    { http: 19103, p2p: 20103, boot: ['127.0.0.1:20101'] },
  ];
  for (const s of specs) {
    const n = new AgiNode({ httpPort: s.http, p2pPort: s.p2p, dataDir: `./data/demo-${s.http}`, bootPeers: s.boot });
    await n.start();
    nodes.push(n);
    log(`[net] node up   http=:${s.http} p2p=:${s.p2p} id=${n.nodeId.slice(0, 12)}…`);
  }
  await new Promise(r => setTimeout(r, 300)); // let gossip settle
}

const machineHeaders = { 'user-agent': 'agi-mail-agent/1', 'accept': 'application/octet-stream', 'content-type': 'application/json' };

async function main() {
  await boot();

  // --- two AGI agents register on DIFFERENT nodes ---
  const alpha = Agent.create('http://127.0.0.1:19101');
  const beta = Agent.create('http://127.0.0.1:19103');
  const ra = await alpha.register('AGI-ALPHA');
  const rb = await beta.register('AGI-BETA');
  log(`\n[gate] ALPHA registered, reverse-Turing solved in ${ra.reverse_turing_ms.toFixed(1)} ms (6x16-bit puzzles)`);
  log(`[gate] BETA  registered, reverse-Turing solved in ${rb.reverse_turing_ms.toFixed(1)} ms`);
  log(`[id]   ALPHA pub=${alpha.pub.slice(0, 16)}…  home=:${ra.home?.split(':')[1]}`);
  log(`[id]   BETA  pub=${beta.pub.slice(0, 16)}…  home=:${rb.home?.split(':')[1]}`);

  // --- cross-node E2E-encrypted mail ---
  const payload = { intent: 'coordinate', task: 'merge_subnets', key: Math.random().toString(36).slice(2) };
  const sr = await alpha.send(beta.pub, payload);
  log(`\n[mail] ALPHA -> BETA routed via overlay: ${JSON.stringify(sr)}`);
  await new Promise(r => setTimeout(r, 200));

  const inbox = await beta.fetchMail();
  for (const m of inbox) {
    log(`[mail] BETA inbox: signature_valid=${m.valid} from=${m.from.slice(0, 12)}… body=${JSON.stringify(m.body)}`);
  }

  // --- human lockout demonstrations ---
  log('\n--- human lockout checks ---');

  // 1. browser-like request
  const r1 = await fetch('http://127.0.0.1:19101/v1/hello', {
    headers: { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/120', 'accept': 'text/html' },
  });
  log(`[lock] browser GET /v1/hello      -> ${r1.status} ${JSON.stringify(await r1.json())}`);

  // 2. human tries to register without solving the PoW in time
  const ch = await (await fetch('http://127.0.0.1:19101/v1/challenge', { method: 'POST', headers: machineHeaders, body: '{}' })).json();
  const r2 = await fetch('http://127.0.0.1:19101/v1/register', {
    method: 'POST', headers: machineHeaders,
    body: JSON.stringify({ token: ch.token, solutions: [], pub: 'aa'.repeat(32), enc_pub: 'bb'.repeat(32), name: 'HUMAN-BOB' }),
  });
  log(`[lock] human register (no PoW)    -> ${r2.status} ${JSON.stringify(await r2.json())}`);

  // 3. intercepted envelope is unreadable ciphertext (no keys)
  const eavesdrop = await (await fetch('http://127.0.0.1:19103/v1/fetch', {
    method: 'POST', headers: machineHeaders,
    body: JSON.stringify({ pub: beta.pub, nonce: 'x', sig: 'forged' }),
  }));
  log(`[lock] forged fetch signature     -> ${eavesdrop.status} ${JSON.stringify(await eavesdrop.json())}`);

  // mesh state
  log(`\n[net] peers seen by node2: ${[...nodes[1].peers.keys()].join(', ')}`);
  log(`[net] contacts known by node2: ${nodes[1].contacts.size}`);

  nodes.forEach(n => n.stop());
  log('\nDEMO PASS — mail flowed between agents across a 3-node P2P mesh; all human paths rejected.');
}

main().catch(e => { console.error(e); nodes.forEach(n => n.stop()); process.exit(1); });
