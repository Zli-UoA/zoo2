import type { TelemetryCallConnectOutcome, TelemetryCandidateType } from "../telemetry/reporter";

/** 送る値。時間はミリ秒。 */
export interface CallConnectReport {
  mode: "mesh" | "sfu";
  outcome: TelemetryCallConnectOutcome;
  mediaMs?: number;
  roomStateMs?: number;
  connectedMs?: number;
  peers?: number;
  candidateType?: TelemetryCandidateType;
}

const CANDIDATE_TYPES: readonly TelemetryCandidateType[] = ["host", "srflx", "prflx", "relay"];

export function toCandidateType(value: string | null | undefined): TelemetryCandidateType {
  return CANDIDATE_TYPES.find((t) => t === value) ?? "unknown";
}

/**
 * 入室 1 回について、入室の操作から最初の相手とつながるまでを測り、1 回だけ送る。
 *
 * - `room_state` の時点で自分しかいない入室は送らない（相手が来るまでの待ちが混ざるため）。
 * - SFU の部屋は、今は送らない（つながったことを知る口がまだない）。つながる前に SFU に移ったら `cancel()`。
 * - 1 人の相手との接続の失敗では終わらない（ほかの相手とつながることがある）。
 *   通話そのものがつながる前に落ちたら `failed`、つながる前に自分で抜けたら `abandoned` を送る。
 * - `room_state` の前に抜けたり落ちたりしたときは、送らずに終える。
 */
export class CallConnectTimer {
  private startedAt: number | null = null;
  private mediaAt: number | null = null;
  private roomStateAt: number | null = null;
  private peers = 0;
  private done = true;

  constructor(
    private readonly send: (report: CallConnectReport) => void,
    private readonly now: () => number = () => performance.now(),
  ) {}

  /**
   * 入室の操作。前の入室の測定は、送らずに捨てる。
   * `startedAt` は、着信への応答など、入室より前に利用者が操作した時刻（`now()` と同じ時計）。
   */
  start(startedAt?: number): void {
    this.startedAt = startedAt ?? this.now();
    this.mediaAt = null;
    this.roomStateAt = null;
    this.peers = 0;
    this.done = false;
  }

  /** マイクが取れた。 */
  media(): void {
    if (this.done || this.mediaAt !== null) return;
    this.mediaAt = this.now();
  }

  /** `room_state` が届いた。`peers` は自分以外の人数。 */
  roomState(peers: number, mode: "mesh" | "sfu"): void {
    if (this.done || this.roomStateAt !== null) return;
    this.roomStateAt = this.now();
    this.peers = peers;
    if (peers <= 0 || mode !== "mesh") this.done = true;
  }

  /**
   * 最初の相手と `connected` になった。時刻はここで決める。経路の種類は、この接続を採用したときだけ
   * `candidateType` を呼んで取り、待ってから送る。
   */
  connected(candidateType: () => Promise<TelemetryCandidateType>): void {
    if (!this.ready()) return;
    const base = this.base("connected");
    this.done = true;
    void Promise.resolve()
      .then(candidateType)
      .catch((): TelemetryCandidateType => "unknown")
      .then((type) => this.send({ ...base, candidateType: type }));
  }

  /** 通話そのものが、つながる前に落ちた。 */
  failed(): void {
    this.finish("failed");
  }

  /** つながる前に自分で抜けた。 */
  abandon(): void {
    this.finish("abandoned");
  }

  /** 計測の対象から外す（つながる前に SFU に移ったなど）。送らずに終える。 */
  cancel(): void {
    this.done = true;
  }

  private finish(outcome: "failed" | "abandoned"): void {
    if (this.done) return;
    const ready = this.ready();
    this.done = true;
    if (ready) this.send(this.base(outcome));
  }

  private ready(): boolean {
    return !this.done && this.startedAt !== null && this.roomStateAt !== null;
  }

  private base(outcome: TelemetryCallConnectOutcome): CallConnectReport {
    const start = this.startedAt ?? 0;
    const roomStateAt = this.roomStateAt ?? start;
    return {
      mode: "mesh",
      outcome,
      mediaMs: this.mediaAt === null ? undefined : this.mediaAt - start,
      roomStateMs: roomStateAt - start,
      connectedMs: outcome === "connected" ? this.now() - roomStateAt : undefined,
      peers: this.peers,
    };
  }
}
