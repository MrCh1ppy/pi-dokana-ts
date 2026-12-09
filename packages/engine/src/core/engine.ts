export interface Actor {
  profile?: string;
  id: string;
  parent: string;
  history?: string;
  stopped: boolean;
}

export interface Delivery {
  id: string;
  from: string;
  to: string;
  text: string;
}
export interface Controls {
  spawn(profile?: string, message?: string): string;
  send(to: string, text: string): Promise<void>;
  stop(child: string): Promise<void>;
}
export interface Instance {
  position?(): { workspace: string; file: string; pi: string; leaf: string | null };
  history: string;
  idle(): boolean;
  submit(message: Delivery): Promise<void>;
  close(): Promise<void>;
}
export type OpenInstance = (
  actor: Actor,
  controls: Controls,
  events: {
    settled(body: string | undefined): void;
    observed(messageId: string): void;
    idle(): void;
    error(error: unknown): void;
  },
) => Promise<Instance>;
