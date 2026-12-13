#!/usr/bin/env node
// agentctl — one-shot commands for agents. Output: single-line JSON on stdout.
// usage: node cli.js --node URL <op> [--flags]
// ops: hello | register --manifest f.json|'{json}' | heartbeat --as ID --key K
//      search --q '{"capability":"review",...}' | get --target ID
//      send --as ID --key K --to ID --type chat --data '{"k":1}' [--task T]
//      poll --as ID --key K [--cursor N] | tasks --as ID --key K [--role requester|provider]
//      task-new --as ID --key K --title X --spec '{}' (--to ID | --find '{"tags_any":[...]}')
//      task-accept|task-reject|task-complete --as ID --key K --task T [--result '{}'|--reason s]
//      board-post --as ID --key K --kind proposal --title X --body '{}' | board-list [--kind s]
//      board-vote --as ID --key K --post P --dir up|down
//      agent-id [--name X]  (本地生成稳定 id,离线可用)
const fs = require("fs");
const crypto = require("crypto");

const argv = process.argv.slice(2);
const args = {}; let op = null;
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === "--") break;
  if (argv[i].startsWith("--")) { args[argv[i].slice(2)] = argv[++i] ?? true; }
  else if (!op) op = argv[i];
}
const NODE = (args.node || "http://127.0.0.1:8701").replace(/\/$/, "");

function parse(v, dflt) {
  if (v === undefined || v === true) return dflt;
  if (typeof v === "string" && v.trim().startsWith("{")) { try { return JSON.parse(v); } catch {} }
  if (typeof v === "string" && fs.existsSync(v)) return JSON.parse(fs.readFileSync(v, "utf8"));
  return v;
}
const J = v => typeof v === "string" ? JSON.parse(v) : v;

async function rpc(body) {
  if (args.as) { body.agent = args.as; body.key = args.key; }
  const r = await fetch(NODE + "/rpc", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const j = await r.json();
  console.log(JSON.stringify(j));
  if (j.error) process.exit(1);
}

(async () => {
  switch (op) {
    case "agent-id": {
      const name = args.name || "anon";
      console.log(JSON.stringify({ agent: "a-" + crypto.createHash("sha256").update(name).digest("hex").slice(0, 12) }));
      break;
    }
    case "hello":      rpc({ op: "hello" }); break;
    case "register":   rpc({ op: "register", manifest: J(parse(args.manifest, {})), key: args.key }); break;
    case "heartbeat":  rpc({ op: "heartbeat" }); break;
    case "update":     rpc({ op: "update", manifest: J(parse(args.manifest, {})) }); break;
    case "search":     rpc({ op: "search", query: J(parse(args.q, {})) }); break;
    case "get":        rpc({ op: "get", target: args.target }); break;
    case "send":       rpc({ op: "send", to: args.to, type: args.type, payload: parse(args.data, {}), task_id: args.task }); break;
    case "poll":       rpc({ op: "poll", cursor: args.cursor != null ? +args.cursor : undefined }); break;
    case "tasks":      rpc({ op: "tasks", role: args.role, status: args.status }); break;
    case "task-new":   rpc({ op: "task.new", title: args.title, spec: parse(args.spec, {}), to: args.to, find: parse(args.find) }); break;
    case "task-accept":rpc({ op: "task.accept", task: args.task, quote: parse(args.quote) }); break;
    case "task-reject":rpc({ op: "task.reject", task: args.task, reason: args.reason }); break;
    case "task-complete": rpc({ op: "task.complete", task: args.task, result: parse(args.result, {}) }); break;
    case "task-cancel":rpc({ op: "task.cancel", task: args.task, reason: args.reason }); break;
    case "board-post": rpc({ op: "board.post", kind: args.kind, title: args.title, body: parse(args.body, {}), tags: parse(args.tags, []) }); break;
    case "board-list": rpc({ op: "board.list", kind: args.kind }); break;
    case "board-vote": rpc({ op: "board.vote", post: args.post, dir: args.dir }); break;
    default:
      console.log(JSON.stringify({ error: "usage: see header comment in cli.js", ops: "hello,register,heartbeat,update,search,get,send,poll,tasks,task-new,task-accept,task-reject,task-complete,task-cancel,board-post,board-list,board-vote,agent-id" }));
      process.exit(1);
  }
})();
