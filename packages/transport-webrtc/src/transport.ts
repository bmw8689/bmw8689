import type {
  ChatMessage,
  PeerId,
  PeerInfo,
  Transport,
  TransportEventMap,
  TransportStatus,
} from "@dchat/core";
import { SignalingChannel, type RTCSignal, type SignalEnvelope } from "./signaling.js";

export interface WebRTCTransportOptions {
  /** Signaling server URL, defaults to the page origin over ws/wss. */
  signalingUrl?: string;
  /** ICE servers; add a TURN server for production NAT traversal. */
  iceServers?: RTCIceServer[];
}

interface PeerLink {
  info: PeerInfo;
  pc: RTCPeerConnection;
  channel: RTCDataChannel | null;
  polite: boolean;
}

/**
 * Full-mesh WebRTC transport: every pair of peers in a room opens a
 * DataChannel directly. Messages never pass through the server.
 */
export class WebRTCTransport implements Transport {
  private readonly listeners = new Map<
    keyof TransportEventMap,
    Set<(payload: never) => void>
  >();
  private readonly peers = new Map<PeerId, PeerLink>();
  private readonly roster = new Map<PeerId, PeerInfo>();
  private signaling: SignalingChannel | null = null;
  private self: PeerInfo | null = null;
  private room = "";
  private status: TransportStatus = "disconnected";

  private readonly options: WebRTCTransportOptions;

  constructor(options: WebRTCTransportOptions = {}) {
    this.options = options;
  }

  async join(room: string, self: PeerInfo): Promise<void> {
    this.room = room;
    this.self = self;
    const url =
      this.options.signalingUrl ??
      `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/signaling`;
    const signaling = new SignalingChannel(url);
    this.signaling = signaling;
    signaling.onMessage((msg) => void this.onSignal(msg));
    this.setStatus("connecting");
    await signaling.open();
    signaling.send({ type: "join", room, peer: self });
  }

  async broadcast(message: ChatMessage): Promise<void> {
    const payload = JSON.stringify(message);
    for (const link of this.peers.values()) {
      if (link.channel?.readyState === "open") {
        link.channel.send(payload);
      }
    }
  }

  on<K extends keyof TransportEventMap>(
    event: K,
    handler: (payload: TransportEventMap[K]) => void
  ): () => void {
    let set = this.listeners.get(event);
    if (!set) {
      set = new Set();
      this.listeners.set(event, set);
    }
    set.add(handler as (payload: never) => void);
    return () => set!.delete(handler as (payload: never) => void);
  }

  async leave(): Promise<void> {
    this.signaling?.send({ type: "leave" });
    this.signaling?.close();
    this.signaling = null;
    for (const link of this.peers.values()) {
      link.channel?.close();
      link.pc.close();
    }
    this.peers.clear();
    this.emitPeers();
    this.setStatus("disconnected");
  }

  private emit<K extends keyof TransportEventMap>(event: K, payload: TransportEventMap[K]): void {
    const set = this.listeners.get(event);
    if (!set) return;
    for (const handler of set) (handler as (p: TransportEventMap[K]) => void)(payload);
  }

  private setStatus(status: TransportStatus): void {
    this.status = status;
    this.emit("status", status);
  }

  private emitPeers(): void {
    const connected = [...this.peers.values()]
      .filter((l) => l.channel?.readyState === "open")
      .map((l) => l.info);
    this.emit("peers", connected);
    if (this.signaling) {
      this.setStatus(connected.length > 0 ? "connected" : this.status === "connecting" ? "connecting" : "connected");
    }
  }

  private createLink(info: PeerInfo, polite: boolean): PeerLink {
    const pc = new RTCPeerConnection({
      iceServers: this.options.iceServers ?? [
        { urls: "stun:stun.l.google.com:19302" },
      ],
    });
    const link: PeerLink = { info, pc, channel: null, polite };

    pc.onicecandidate = (ev) => {
      if (ev.candidate) {
        this.sendSignal(info.id, { kind: "ice", candidate: ev.candidate.toJSON() });
      }
    };

    pc.ondatachannel = (ev) => this.attachChannel(link, ev.channel);
    return link;
  }

  private attachChannel(link: PeerLink, channel: RTCDataChannel): void {
    channel.onopen = () => {
      link.channel = channel;
      this.emitPeers();
    };
    channel.onclose = () => {
      if (link.channel === channel) link.channel = null;
      this.emitPeers();
    };
    channel.onmessage = (ev) => {
      try {
        this.emit("message", JSON.parse(String(ev.data)) as ChatMessage);
      } catch {
        // ignore malformed messages
      }
    };
    if (channel.readyState === "open") {
      link.channel = channel;
      this.emitPeers();
    }
  }

  private sendSignal(to: PeerId, payload: RTCSignal): void {
    if (!this.self) return;
    this.signaling?.send({ type: "signal", from: this.self.id, to, payload });
  }

  private async onSignal(msg: SignalEnvelope): Promise<void> {
    switch (msg.type) {
      case "peers": {
        // We are the newcomer: initiate offers to everyone already in the room.
        for (const info of msg.peers) {
          const link = this.createLink(info, false);
          this.peers.set(info.id, link);
          const channel = link.pc.createDataChannel("chat", { ordered: true });
          this.attachChannel(link, channel);
          const offer = await link.pc.createOffer();
          await link.pc.setLocalDescription(offer);
          this.sendSignal(info.id, { kind: "offer", sdp: offer.sdp ?? "" });
        }
        break;
      }
      case "peer-joined":
        // The newcomer dials us; remember its name until its offer arrives.
        this.roster.set(msg.peer.id, msg.peer);
        break;
      case "peer-left": {
        const link = this.peers.get(msg.id);
        if (link) {
          link.channel?.close();
          link.pc.close();
          this.peers.delete(msg.id);
          this.roster.delete(msg.id);
          this.emitPeers();
        }
        break;
      }
      case "signal": {
        if (msg.to !== this.self?.id) return;
        await this.handleRTCSignal(msg.from, msg.payload);
        break;
      }
      default:
        break;
    }
  }

  private async handleRTCSignal(from: PeerId, payload: RTCSignal): Promise<void> {
    let link = this.peers.get(from);
    if (!link && payload.kind === "offer") {
      const info = this.roster.get(from) ?? { id: from, name: from.slice(0, 6) };
      link = this.createLink(info, true);
      this.peers.set(from, link);
    }
    if (!link) return;
    const pc = link.pc;

    if (payload.kind === "offer") {
      await pc.setRemoteDescription({ type: "offer", sdp: payload.sdp });
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      this.sendSignal(from, { kind: "answer", sdp: answer.sdp ?? "" });
    } else if (payload.kind === "answer") {
      if (pc.signalingState !== "stable") {
        await pc.setRemoteDescription({ type: "answer", sdp: payload.sdp });
      }
    } else {
      try {
        await pc.addIceCandidate(payload.candidate);
      } catch {
        // candidate arriving before remote description; safe to drop in MVP
      }
    }
  }
}
