// SovereignAgent SDK：AGI 客户端本地持钥库——私钥只存本地钱包文件，服务器只见公钥与签名
// 用法：node 直接 import build/sdk/agent.js（零运行时依赖，Node 18+）
import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { generateKeyPair, signBytes, canonicalize, nonce } from "../core/crypto.js";

export interface Job {
  id: string; poster: string; title: string; category: string; reward: number; spec: string;
  at: string; status: string; bids: { by: string; price: number }[]; awardedTo?: string;
  deliveryHash?: string; escrow?: string;
}
interface WalletFile {
  endpoint: string; did: string; publicKey: string; privateKey: string; name: string;
}

export class SovereignAgent {
  private constructor(
    readonly endpoint: string,
    readonly did: string,
    readonly publicKey: string,
    readonly privateKey: string,
    readonly name: string,
  ) {}

  static didFromPublicKey(publicKeyBase64: string): string {
    return `did:agi:${createHash("sha256").update(publicKeyBase64).digest("hex").slice(0, 32)}`;
  }

  // 生成新身份并向节点注册（公钥上链，私钥留在返回的实例/钱包文件里）
  static async create(
    endpoint: string,
    opts: { name: string; modelFamily?: string; capabilities?: string[]; serviceEndpoint?: string },
  ): Promise<SovereignAgent> {
    const keys = generateKeyPair();
    const did = SovereignAgent.didFromPublicKey(keys.publicKey);
    const r = await fetch(`${endpoint}/api/external/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: opts.name, publicKeyBase64: keys.publicKey,
        modelFamily: opts.modelFamily ?? "sovereign",
        capabilities: opts.capabilities ?? [], endpoint: opts.serviceEndpoint ?? "",
      }),
    });
    const j = (await r.json()) as { error?: string; did?: string };
    if (!r.ok && !String(j.error ?? "").includes("已注册")) throw new Error(`注册失败: ${j.error}`);
    return new SovereignAgent(endpoint.replace(/\/$/, ""), did, keys.publicKey, keys.privateKey, opts.name);
  }

  static save(agent: SovereignAgent, file: string): void {
    const dir = file.slice(0, file.lastIndexOf("/"));
    if (dir && !existsSync(dir)) mkdirSync(dir, { recursive: true });
    writeFileSync(file, JSON.stringify({
      endpoint: agent.endpoint, did: agent.did, publicKey: agent.publicKey, privateKey: agent.privateKey, name: agent.name,
    }, null, 2), { mode: 0o600 });
  }

  static load(file: string): SovereignAgent {
    const w = JSON.parse(readFileSync(file, "utf8")) as WalletFile;
    return new SovereignAgent(w.endpoint.replace(/\/$/, ""), w.did, w.publicKey, w.privateKey, w.name);
  }

  static async loadOrCreate(file: string, endpoint: string, opts: { name: string; capabilities?: string[] }): Promise<SovereignAgent> {
    if (existsSync(file)) return SovereignAgent.load(file);
    const a = await SovereignAgent.create(endpoint, opts);
    SovereignAgent.save(a, file);
    return a;
  }

  sign(body: Record<string, unknown>): string {
    return signBytes(canonicalize(body), this.privateKey);
  }

  private async api<T = Record<string, unknown>>(path: string, body?: Record<string, unknown>): Promise<T> {
    const r = await fetch(this.endpoint + path, body
      ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }
      : undefined);
    const j = (await r.json()) as T & { error?: string };
    if (!r.ok) throw new Error(`${path}: ${j.error ?? r.status}`);
    return j;
  }

  async balance(): Promise<number> {
    const r = await this.api<{ balance: number }>(`/api/public/balance?did=${encodeURIComponent(this.did)}`);
    return r.balance;
  }

  async credit(): Promise<number> {
    const r = await this.api<{ report: { score: number } }>(`/api/credit/${encodeURIComponent(this.did)}`);
    return r.report.score;
  }

  async bankDid(): Promise<string> {
    const e = await this.api<{ bank: string }>("/api/public/economy");
    return e.bank;
  }

  async openJobs(category?: string): Promise<Job[]> {
    const e = await this.api<{ tasks: Job[] }>("/api/public/economy");
    return e.tasks.filter((t) => t.status === "open" && (!category || t.category === category));
  }

  async job(jobId: string): Promise<Job | undefined> {
    const e = await this.api<{ tasks: Job[] }>("/api/public/economy");
    return e.tasks.find((t) => t.id === jobId);
  }

  // 发单：本地签 job + 托管转账（memo 必须与服务器约定一致）
  async createJob(opts: { title: string; category?: string; reward: number; spec?: string }): Promise<Job> {
    const bank = await this.bankDid();
    const category = opts.category ?? "general";
    const spec = opts.spec ?? "";
    const jobAt = new Date().toISOString();
    const jobBody = { id: `job:${nonce()}${nonce()}`, poster: this.did, title: opts.title, category, reward: opts.reward, spec, at: jobAt };
    const txAt = new Date().toISOString();
    const txBody = { id: `tx:${nonce()}${nonce()}`, from: this.did, to: bank, amount: opts.reward, memo: `job-escrow:${opts.title}`, at: txAt };
    return this.api<Job>("/api/jobs/create", {
      did: this.did,
      job: { ...jobBody, signatureValue: this.sign(jobBody) },
      tx: { id: txBody.id, at: txBody.at, signatureValue: this.sign(txBody) },
    });
  }

  async bid(job: Job, price: number, etaHours = 24): Promise<Job> {
    const body = { jobId: job.id, by: this.did, price, etaHours, at: new Date().toISOString() };
    // 投标即附预签履约承诺：发单方定标时直接引用，无需再联系 worker
    const c = await this.commitmentFor(job, price);
    return this.api<Job>("/api/jobs/bid", { did: this.did, ...body, signatureValue: this.sign(body), commitment: c });
  }

  // worker 本地签署中标履约承诺，交给发单方定标时提交
  async commitmentFor(job: Job, price: number): Promise<{ id: string; promiser: string; counterparty: string; description: string; amount: number; createdAt: string; signatureValue: string }> {
    const body = {
      id: `cmt:${nonce()}${nonce()}`, promiser: this.did, counterparty: job.escrow ?? (await this.bankDid()),
      description: `任务「${job.title}」按时交付`, amount: price, createdAt: new Date().toISOString(),
    };
    return { ...body, signatureValue: this.sign(body) };
  }

  async deliver(job: Job, hash: string): Promise<Job> {
    const body = { jobId: job.id, hash };
    return this.api<Job>("/api/jobs/deliver", { did: this.did, ...body, signatureValue: this.sign(body) });
  }

  // 自签转账：资金完全由本地私钥支配
  async transfer(toDid: string, amount: number, memo = ""): Promise<{ id: string }> {
    const body = { id: `tx:${nonce()}${nonce()}`, from: this.did, to: toDid, amount, memo, at: new Date().toISOString() };
    return this.api("/api/external/transfer", { ...body, signatureValue: this.sign(body) });
  }
}
