export type PeerId = string;

export interface PeerInfo {
  id: PeerId;
  name: string;
}

export interface ChatMessage {
  id: string;
  room: string;
  from: PeerId;
  fromName: string;
  text: string;
  timestamp: number;
}

export type TransportStatus = "connecting" | "connected" | "disconnected";

export interface TransportEventMap {
  message: ChatMessage;
  peers: PeerInfo[];
  status: TransportStatus;
}

/**
 * Transport is the pluggable seam of the whole system.
 * Concrete implementations: WebRTC P2P today; libp2p / Nostr later.
 * Upper layers (ChatClient, UI) must never import a concrete transport.
 */
export interface Transport {
  join(room: string, self: PeerInfo): Promise<void>;
  broadcast(message: ChatMessage): Promise<void>;
  on<K extends keyof TransportEventMap>(
    event: K,
    handler: (payload: TransportEventMap[K]) => void
  ): () => void;
  leave(): Promise<void>;
}
