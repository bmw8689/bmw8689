import type { PeerId, PeerInfo } from "@dchat/core";

export type RTCSignal =
  | { kind: "offer"; sdp: string }
  | { kind: "answer"; sdp: string }
  | { kind: "ice"; candidate: RTCIceCandidateInit };

export type SignalEnvelope =
  | { type: "join"; room: string; peer: PeerInfo }
  | { type: "leave" }
  | { type: "peers"; peers: PeerInfo[] }
  | { type: "peer-joined"; peer: PeerInfo }
  | { type: "peer-left"; id: PeerId }
  | { type: "signal"; from: PeerId; to: PeerId; payload: RTCSignal };

/** Thin wrapper around the signaling WebSocket; the only server dependency. */
export class SignalingChannel {
  private ws: WebSocket | null = null;
  private readonly handlers = new Set<(msg: SignalEnvelope) => void>();

  constructor(private readonly url: string) {}

  open(): Promise<void> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(this.url);
      this.ws = ws;
      ws.onopen = () => resolve();
      ws.onerror = () => reject(new Error("signaling connection failed"));
      ws.onmessage = (ev) => {
        try {
          const msg = JSON.parse(String(ev.data)) as SignalEnvelope;
          for (const h of this.handlers) h(msg);
        } catch {
          // ignore malformed frames
        }
      };
      ws.onclose = () => {
        this.ws = null;
      };
    });
  }

  send(msg: SignalEnvelope): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(msg));
    }
  }

  onMessage(handler: (msg: SignalEnvelope) => void): () => void {
    this.handlers.add(handler);
    return () => this.handlers.delete(handler);
  }

  close(): void {
    this.ws?.close();
    this.ws = null;
  }
}
