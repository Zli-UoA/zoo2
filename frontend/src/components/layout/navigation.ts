import "@tanstack/react-router";

export interface ZooMessageJumpState {
  messageId: string;
  nonce: number;
}

declare module "@tanstack/react-router" {
  interface HistoryState {
    zooThreadParent?: string;
    zooMessageJump?: ZooMessageJumpState;
  }
}
