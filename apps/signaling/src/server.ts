import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocketServer, type WebSocket } from "ws";

// The signaling server is intentionally stateless beyond room membership:
// it relays SDP/ICE blobs and never sees chat content (that flows P2P).

type PeerInfo = { id: string; name: string };

type ClientMessage =
  | { type: "join"; room: string; peer: PeerInfo }
  | { type: "leave" }
  | { type: "signal"; from: string; to: string; payload: unknown };

type ServerMessage =
  | { type: "peers"; peers: PeerInfo[] }
  | { type: "peer-joined"; peer: PeerInfo }
  | { type: "peer-left"; id: string }
  | { type: "signal"; from: string; to: string; payload: unknown }
  | { type: "error"; message: string };

const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const webDist = path.join(appRoot, "apps", "web");
const port = Number(process.env.PORT ?? 8787);

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

const server = http.createServer((req, res) => {
  const urlPath = decodeURIComponent(new URL(req.url ?? "/", "http://localhost").pathname);
  const filePath = path.join(webDist, urlPath === "/" ? "index.html" : urlPath);
  if (!filePath.startsWith(webDist) || !fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
    res.writeHead(404, { "content-type": "text/plain" });
    res.end("not found");
    return;
  }
  res.writeHead(200, { "content-type": MIME[path.extname(filePath)] ?? "application/octet-stream" });
  fs.createReadStream(filePath).pipe(res);
});

const wss = new WebSocketServer({ server, path: "/signaling" });

// room -> socket -> peer info
const rooms = new Map<string, Map<WebSocket, PeerInfo>>();
const socketRoom = new Map<WebSocket, string>();

function send(ws: WebSocket, msg: ServerMessage): void {
  if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg));
}

function roomOf(ws: WebSocket): Map<WebSocket, PeerInfo> | undefined {
  const room = socketRoom.get(ws);
  return room ? rooms.get(room) : undefined;
}

function cleanup(ws: WebSocket): void {
  const room = socketRoom.get(ws);
  if (!room) return;
  socketRoom.delete(ws);
  const members = rooms.get(room);
  const info = members?.get(ws);
  members?.delete(ws);
  if (members && members.size === 0) rooms.delete(room);
  if (info && members) {
    for (const peer of members.keys()) send(peer, { type: "peer-left", id: info.id });
  }
}

wss.on("connection", (ws) => {
  ws.on("message", (data) => {
    let msg: ClientMessage;
    try {
      msg = JSON.parse(String(data)) as ClientMessage;
    } catch {
      return send(ws, { type: "error", message: "invalid JSON" });
    }

    if (msg.type === "join") {
      if (socketRoom.has(ws)) cleanup(ws);
      let members = rooms.get(msg.room);
      if (!members) {
        members = new Map();
        rooms.set(msg.room, members);
      }
      members.set(ws, msg.peer);
      socketRoom.set(ws, msg.room);
      // Tell the newcomer who is already here (it initiates offers to them).
      send(ws, { type: "peers", peers: [...members.values()].filter((p) => p.id !== msg.peer.id) });
      for (const [peer, info] of members) {
        if (peer !== ws && info.id !== msg.peer.id) {
          send(peer, { type: "peer-joined", peer: msg.peer });
        }
      }
      return;
    }

    if (msg.type === "leave") {
      cleanup(ws);
      ws.close();
      return;
    }

    if (msg.type === "signal") {
      const members = roomOf(ws);
      if (!members) return send(ws, { type: "error", message: "not in a room" });
      for (const [peer, info] of members) {
        if (info.id === msg.to) {
          send(peer, { type: "signal", from: msg.from, to: msg.to, payload: msg.payload });
          return;
        }
      }
    }
  });

  ws.on("close", () => cleanup(ws));
  ws.on("error", () => cleanup(ws));
});

server.listen(port, () => {
  console.log(`dchat signaling + static server: http://localhost:${port}`);
});
