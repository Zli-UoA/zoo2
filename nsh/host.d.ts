export interface HostPlayer {
  hostEvent?(event: string, payload: unknown): void;
}

export interface Host {
  call(name: string, args?: unknown): unknown;
  post(name: string, args?: unknown): void;
}

export function createHost(
  player: HostPlayer | null | undefined,
): Promise<Host>;
