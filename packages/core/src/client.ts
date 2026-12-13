import type {
  ChatMessage,
  PeerInfo,
  Transport,
  TransportEventMap,
} from "./types.js";

export class ChatClient {
  private seq = 0;
  private readonly transport: Transport;
  readonly self: PeerInfo;

  constructor(transport: Transport, self: PeerInfo) {
    this.transport = transport;
    this.self = self;
  }

  connect(room: string): Promise<void> {
    return this.transport.join(room, this.self);
  }

  leave(): Promise<void> {
    return this.transport.leave();
  }

  /** Builds the message, broadcasts it over the transport, and returns it for local echo. */
  sendText(room: string, text: string): ChatMessage {
    const message: ChatMessage = {
      id: `${this.self.id}-${Date.now()}-${this.seq++}`,
      room,
      from: this.self.id,
      fromName: this.self.name,
      text,
      timestamp: Date.now(),
    };
    void this.transport.broadcast(message);
    return message;
  }

  on<K extends keyof TransportEventMap>(
    event: K,
    handler: (payload: TransportEventMap[K]) => void
  ): () => void {
    return this.transport.on(event, handler);
  }
}
