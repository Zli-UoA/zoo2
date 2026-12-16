import "@tanstack/react-router";

export interface ZooMessageJumpState {
  messageId: string;
  nonce: number;
}

/**
 * 履歴に残す移動先の識別子。同じメッセージへのリンク（や通知）を続けて押しても、
 * 一覧がそれぞれ一度だけ処理できるよう、履歴の状態ごとに増やす。
 */
let jumpNonce = Date.now() * 1000;
export function nextJumpNonce(): number {
  jumpNonce += 1;
  return jumpNonce;
}

declare module "@tanstack/react-router" {
  interface HistoryState {
    zooThreadParent?: string;
    zooLimeLaunch?: boolean;
    zooMessageJump?: ZooMessageJumpState;
  }
}
