// AGI 去中心化身份原型 —— HTTP API + 静态演示界面
// 说明：原型中服务端充当各 agent 的"密钥保管钱包"，生产中私钥应由 agent 本地/HSM 保管
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFileSync, existsSync, writeFileSync, mkdirSync } from "node:fs";
import { join, extname } from "node:path";
import { Registry } from "./ledger/registry.js";
import { createAgent, type AgentIdentity } from "./core/did.js";
import { signBytes } from "./core/crypto.js";
import { issueCredential, verifyCredential, verifyPresentation, createPresentation, newChallenge, type VerifiableCredential } from "./vc/vc.js";
import { beginAuth, completeAuth } from "./auth/challenge.js";
import { delegate, checkCapability, type DelegationCapability } from "./auth/delegation.js";
import { attest, computeReputation, type ReputationAttestation } from "./reputation/reputation.js";

const PORT = Number(process.env.PORT ?? 8788);
const DATA = join(process.cwd(), "data");
mkdirSync(DATA, { recursive: true });

const registry = new Registry(join(DATA, "ledger.json"));
const agents = new Map<string, AgentIdentity>();
const credentials = new Map<string, VerifiableCredential>();
const delegations = new Map<string, DelegationCapability>();
const attestations: ReputationAttestation[] = [];

// 恢复 agent 钱包（原型简化：明文存本地文件；生产绝不如此）
const walletPath = join(DATA, "wallet.json");
if (existsSync(walletPath)) {
  for (const a of JSON.parse(readFileSync(walletPath, "utf8")) as AgentIdentity[]) agents.set(a.did, a);
}
function saveWallet() {
  writeFileSync(walletPath, JSON.stringify([...agents.values()], null, 2));
}
// 恢复凭证/委托/声誉（由账本 + 独立存储；demo 存文件）
const vcPath = join(DATA, "credentials.json");
if (existsSync(vcPath)) for (const c of JSON.parse(readFileSync(vcPath, "utf8"))) credentials.set(c.id, c);
const saveVc = () => writeFileSync(vcPath, JSON.stringify([...credentials.values()], null, 2));
const repPath = join(DATA, "reputation.json");
if (existsSync(repPath)) attestations.push(...JSON.parse(readFileSync(repPath, "utf8")));
const saveRep = () => writeFileSync(repPath, JSON.stringify(attestations, null, 2));

// ---------- 引导数据：一个平台签发方 ----------
if (![...agents.values()].some((a) => a.doc.metadata.agentName === "ToolHub 平台")) {
  const platform = createAgent({
    agentName: "ToolHub 平台",
    modelFamily: "registry-node",
    operator: "ToolHub Inc.",
    capabilities: ["credential-issuer"],
  });
  agents.set(platform.did, platform);
  registry.anchor(platform.doc);
  saveWallet();
}

const json = (res: unknown) => JSON.stringify(res);

async function handleApi(req: { method?: string }, url: URL, body: Record<string, unknown>): Promise<unknown> {
  const p = url.pathname;
  const seg = p.split("/").filter(Boolean); // api / x / y

  // 创建 agent
  if (p === "/api/agents" && req.method === "POST") {
    const agent = createAgent(body as never);
    agents.set(agent.did, agent);
    const block = registry.anchor(agent.doc);
    saveWallet();
    return { did: agent.did, doc: agent.doc, anchoredAt: block };
  }
  if (p === "/api/agents" && req.method === "GET") {
    return [...agents.values()].map((a) => ({
      did: a.did,
      ...a.doc.metadata,
      revoked: registry.isDidRevoked(a.did),
    }));
  }
  if (seg[1] === "agents" && seg[2] && req.method === "GET") {
    const did = decodeURIComponent(seg[2]);
    const doc = registry.resolve(did);
    if (!doc) throw new Error("DID 未注册");
    return { doc, revoked: registry.isDidRevoked(did), revocation: registry.getRevocation(did) };
  }
  if (seg[1] === "agents" && seg[3] === "revoke" && req.method === "POST") {
    const did = decodeURIComponent(seg[2]);
    const block = registry.revokeDid(did, String(body.by ?? did), String(body.reason ?? "未说明"));
    return { revoked: true, block };
  }

  // 凭证
  if (p === "/api/credentials/issue" && req.method === "POST") {
    const issuer = agents.get(String(body.issuerDid));
    if (!issuer) throw new Error("签发方密钥不在钱包中");
    const vc = issueCredential({
      issuer,
      registry,
      subjectDid: String(body.subjectDid),
      types: (body.types as string[]) ?? ["AgentCapabilityCredential"],
      claims: (body.claims as Record<string, unknown>) ?? {},
      expiresInSeconds: body.expiresInSeconds ? Number(body.expiresInSeconds) : undefined,
    });
    credentials.set(vc.id, vc);
    saveVc();
    return vc;
  }
  if (p === "/api/credentials/verify" && req.method === "POST") {
    return verifyCredential(body.vc as VerifiableCredential, registry);
  }
  if (p === "/api/credentials/revoke" && req.method === "POST") {
    const block = registry.revokeCredential(String(body.credentialId), String(body.by), String(body.reason ?? "未说明"));
    return { revoked: true, block };
  }
  if (p === "/api/credentials" && req.method === "GET") {
    const subject = url.searchParams.get("subject");
    return [...credentials.values()].filter((c) => !subject || c.credentialSubject.id === subject);
  }

  // 认证（agent-native login）
  if (p === "/api/auth/begin" && req.method === "POST") {
    const s = beginAuth(String(body.did));
    return { sessionId: s.sessionId, challenge: s.challenge, expiresAt: s.expiresAt };
  }
  if (p === "/api/auth/respond" && req.method === "POST") {
    return completeAuth(String(body.sessionId), String(body.signature), registry);
  }
  // 原型中服务端代管私钥，此接口模拟"agent 本地签名"动作
  if (p === "/api/auth/sign" && req.method === "POST") {
    const agent = agents.get(String(body.did));
    if (!agent) throw new Error("agent 密钥不在钱包中");
    return { signature: signBytes(String(body.challenge), agent.keys.privateKey) };
  }

  // 出示（VP）
  if (p === "/api/presentations/challenge" && req.method === "POST") {
    return { challenge: newChallenge(), domain: String(body.domain ?? "demo-verifier.agent-did.local") };
  }
  if (p === "/api/presentations/create" && req.method === "POST") {
    const holder = agents.get(String(body.holderDid));
    if (!holder) throw new Error("持有者密钥不在钱包中");
    const vcs = (body.credentialIds as string[]).map((id) => credentials.get(id)!).filter(Boolean);
    return createPresentation({ holder, credentials: vcs, challenge: String(body.challenge), domain: String(body.domain) });
  }
  if (p === "/api/presentations/verify" && req.method === "POST") {
    return verifyPresentation(body.vp as never, registry, { challenge: String(body.challenge), domain: String(body.domain) });
  }

  // 委托
  if (p === "/api/delegations" && req.method === "POST") {
    const from = agents.get(String(body.fromDid));
    if (!from) throw new Error("委托方密钥不在钱包中");
    const parent = body.parentCapabilityId ? delegations.get(String(body.parentCapabilityId)) : undefined;
    const cap = delegate({
      from,
      toDid: String(body.toDid),
      scopes: body.scopes as string[],
      ttlSeconds: Number(body.ttlSeconds ?? 3600),
      maxCalls: body.maxCalls ? Number(body.maxCalls) : undefined,
      parent,
      registry,
    });
    delegations.set(cap.id, cap);
    return cap;
  }
  if (p === "/api/delegations/check" && req.method === "POST") {
    const cap = (body.capability ?? delegations.get(String(body.capabilityId))) as DelegationCapability;
    if (!cap) throw new Error("能力不存在");
    return checkCapability(cap, String(body.scope), registry, Number(body.usedCalls ?? 0));
  }

  // 声誉
  if (p === "/api/reputation/attest" && req.method === "POST") {
    const attester = agents.get(String(body.attesterDid));
    if (!attester) throw new Error("评价方密钥不在钱包中");
    const a = attest({
      attester,
      registry,
      subjectDid: String(body.subjectDid),
      platform: String(body.platform),
      dimension: body.dimension as ReputationAttestation["dimension"],
      score: Number(body.score),
      comment: body.comment ? String(body.comment) : undefined,
    });
    attestations.push(a);
    saveRep();
    return a;
  }
  if (seg[1] === "reputation" && seg[2] && req.method === "GET") {
    const did = decodeURIComponent(seg[2]);
    return {
      report: computeReputation(did, attestations, registry),
      attestations: attestations.filter((a) => a.subject === did),
    };
  }

  // 账本
  if (p === "/api/ledger" && req.method === "GET") return registry.chain;
  if (p === "/api/ledger/verify" && req.method === "GET") return registry.verifyChain();

  throw new Error(`未知路由 ${req.method} ${p}`);
}

const MIME: Record<string, string> = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css" };

const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
  const url = new URL(req.url!, `http://localhost:${PORT}`);
  try {
    if (url.pathname.startsWith("/api/")) {
      let body: Record<string, unknown> = {};
      if (req.method === "POST") {
        const chunks = [];
        for await (const c of req) chunks.push(c);
        body = JSON.parse(Buffer.concat(chunks).toString() || "{}");
      }
      const result = await handleApi(req, url, body);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(json(result));
    } else {
      const file = join(process.cwd(), "public", url.pathname === "/" ? "index.html" : url.pathname);
      if (existsSync(file)) {
        res.writeHead(200, { "content-type": MIME[extname(file)] ?? "text/plain" });
        res.end(readFileSync(file));
      } else {
        res.writeHead(404);
        res.end("not found");
      }
    }
  } catch (e) {
    res.writeHead(400, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: (e as Error).message }));
  }
});

server.listen(PORT, () => console.log(`Agent DID 原型运行于 http://localhost:${PORT}`));
