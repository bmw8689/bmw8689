import { ChatClient, type ChatMessage, type PeerInfo } from "@dchat/core";
import { WebRTCTransport } from "@dchat/transport-webrtc";

const $ = <T extends HTMLElement>(id: string): T => {
  const el = document.getElementById(id);
  if (!el) throw new Error(`missing element #${id}`);
  return el as T;
};

const joinPanel = $("join-panel");
const chatPanel = $("chat-panel");
const joinForm = $<HTMLFormElement>("join-form");
const sendForm = $<HTMLFormElement>("send-form");
const messages = $("messages");
const peersList = $("peers");
const roomTitle = $("room-title");
const peerCount = $("peer-count");
const statusDot = $("status-dot");
const textInput = $<HTMLInputElement>("text-input");

// crypto.randomUUID is only available in secure contexts; fall back for http://localhost etc.
function generateId(): string {
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
  const bytes = new Uint8Array(16);
  if (typeof crypto.getRandomValues === "function") {
    crypto.getRandomValues(bytes);
    return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
  }
  return Math.random().toString(36).slice(2) + Date.now().toString(36);
}

const self: PeerInfo = {
  id: generateId(),
  name: "",
};

let client: ChatClient | null = null;
let room = "";

function formatTime(ts: number): string {
  return new Date(ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

function appendMessage(msg: ChatMessage): void {
  const li = document.createElement("li");
  if (msg.from === self.id) li.classList.add("self");
  const meta = document.createElement("span");
  meta.className = "meta";
  meta.textContent = `${msg.fromName} · ${formatTime(msg.timestamp)}`;
  const bubble = document.createElement("div");
  bubble.className = "bubble";
  bubble.textContent = msg.text;
  li.append(meta, bubble);
  messages.appendChild(li);
  messages.scrollTop = messages.scrollHeight;
}

function renderPeers(peers: PeerInfo[]): void {
  peersList.textContent = "";
  for (const peer of peers) {
    const li = document.createElement("li");
    li.textContent = peer.name;
    peersList.appendChild(li);
  }
  peerCount.textContent = `${peers.length + 1} 人在线`;
}

joinForm.addEventListener("submit", (ev) => {
  ev.preventDefault();
  const name = $<HTMLInputElement>("name-input").value.trim();
  room = $<HTMLInputElement>("room-input").value.trim();
  if (!name || !room) return;
  self.name = name;

  const transport = new WebRTCTransport();
  client = new ChatClient(transport, self);
  client.on("message", appendMessage);
  client.on("peers", renderPeers);
  client.on("status", (status) => {
    statusDot.dataset.status = status;
  });

  joinPanel.hidden = true;
  chatPanel.hidden = false;
  roomTitle.textContent = `房间 ${room}`;
  void client.connect(room).catch(() => {
    statusDot.dataset.status = "disconnected";
    alert("无法连接信令服务器,请确认服务已启动。");
  });
  textInput.focus();
});

sendForm.addEventListener("submit", (ev) => {
  ev.preventDefault();
  const text = textInput.value.trim();
  if (!client || !text) return;
  appendMessage(client.sendText(room, text));
  textInput.value = "";
  textInput.focus();
});

$("leave-btn").addEventListener("click", () => {
  void client?.leave();
  client = null;
  messages.textContent = "";
  peersList.textContent = "";
  chatPanel.hidden = true;
  joinPanel.hidden = false;
});
