import {
  acquireCallMicrophone,
  createAudioPeer,
  createAudioOffer,
  answerAudioOffer,
  applyAudioAnswer,
  addAudioCandidate,
  closePeerConnection,
  replaceSenderTrack,
} from "./rtc-audio";
import { REDUCED_AUDIO_BITRATE } from "./media-quality";
import { adoptMicrophone } from "./denoise/pipeline";
import {
  candidateForOtherGeneration,
  createIceRestartOffer,
  ICE_MAX_RESTARTS,
  ICE_RESTART_REQUEST,
  IceRecovery,
  sameDtlsSession,
} from "./ice-recovery";
const QUALITY_SAMPLE_INTERVAL_MS = 3_000;
/**
 * つなぎ直しの試行の上限（ICE restart 2 回と作り直し 2 回）。超えたら、今までどおり `failed` を出す
 * （Android は通話を終える）。ICE_RESTART_TIMEOUT_MS ごとに試すので、あきらめるまで 40 秒ほど。
 */
const RECOVERY_ATTEMPTS = ICE_MAX_RESTARTS + 2;

/** Audio-only WebRTC mesh using zoo2's existing channel-call signaling protocol. */
interface Peer {
  pc: RTCPeerConnection;
  audio: HTMLAudioElement;
  candidates: RTCIceCandidateInit[];
  bitrateTimer?: number;
  answer?: { offer: string; sdp: string };
  recovery?: IceRecovery;
  /**
   * The pair connected once, or this connection replaces one that dropped. Its signals are then part of
   * a reconnection: a failed send is retried by the next recovery attempt and does not end the call.
   */
  recovering?: boolean;
}
export class AudioCallMedia {
  private stream: MediaStream | null = null;
  private peers = new Map<string, Peer>();
  private replacing: MediaStream | null = null;
  // 差し替えの取り消し中の新しいマイク。戻し終えるまで、まだ送っている送信側があるのでミュートを反映する
  private cancelling: MediaStream | null = null;
  private early = new Map<string, RTCIceCandidateInit[]>();
  private left = new Set<string>();
  private members = new Set<string>();
  private participantUsers = new Map<string, string>();
  private queue: Promise<void> = Promise.resolve();
  private closed = false;
  private hadRemote = false;
  private connected = false;
  private offerer: string | undefined;
  // つなぎ直しのシグナルを送ってきた相手。作り直した接続のオファーに応答できる（iOS は作り直さない）
  private recoveryPeers = new Set<string>();
  constructor(
    private session: string,
    private iceServers: RTCIceServer[],
    private emit: (event: string, payload?: unknown) => void,
    private acquire = async () => (await acquireCallMicrophone()).stream,
    private relay = false,
    private prepareAudio: (audio: HTMLAudioElement) => Promise<void> = async () => {},
    private options: {
      keepRoomOpen?: boolean;
      onPeerState?: (id: string, state: RTCPeerConnectionState) => void;
      /**
       * ICE が切れたら、同じ接続で ICE restart し、戻らなければ作り直す（docs/calls.md「接続が切れたときの
       * つなぎ直し」）。相手が zoo2 の通話クライアントのときだけ（SIP の中継は再オファーを扱わない）。
       */
      iceRecovery?: boolean;
    } = {},
  ) {}
  async start() {
    const stream = await this.acquire();
    if (this.closed) {
      stream.getTracks().forEach((track) => track.stop());
      return;
    }
    this.stream = stream;
    adoptMicrophone(stream);
  }
  event(event: string, data: Record<string, unknown>, existingPeerId?: string) {
    this.queue = this.queue
      .then(() => {
        if (existingPeerId === undefined || this.peers.has(existingPeerId))
          return this.handle(event, data);
      })
      .catch(() => {
        if (!this.closed) this.emit("failed");
      });
    return this.queue;
  }
  private adaptAudioBitrate(peer: Peer, sender: RTCRtpSender) {
    let reduced = false;
    let appliedReduction = false;
    let goodSamples = 0;
    let lastReport: number | undefined;

    const sample = async () => {
      if (peer.pc.connectionState === "closed") return;
      if (peer.pc.connectionState === "connected") {
        try {
          const reports = await sender.getStats();
          for (const report of reports.values()) {
            if (report.type !== "remote-inbound-rtp" || report.timestamp === lastReport) continue;
            lastReport = report.timestamp;
            const loss = report.fractionLost;
            const rtt = report.roundTripTime;
            if (loss >= 0.05 || rtt >= 0.45) {
              reduced = true;
              goodSamples = 0;
            } else if (reduced && loss <= 0.02 && rtt < 0.25) {
              if (++goodSamples === 3) {
                reduced = false;
                goodSamples = 0;
              }
            } else {
              goodSamples = 0;
            }
          }
        } catch {
          // Some WebViews do not expose remote receiver statistics.
        }
        try {
          if (peer.pc.connectionState === "connected" && reduced !== appliedReduction) {
            const parameters = sender.getParameters();
            if (parameters.encodings.length) {
              for (const encoding of parameters.encodings) {
                if (reduced) encoding.maxBitrate = REDUCED_AUDIO_BITRATE;
                else delete encoding.maxBitrate;
              }
              await sender.setParameters(parameters);
              appliedReduction = reduced;
            }
          }
        } catch {
          // Leave congestion control to WebRTC when sender parameters cannot be changed.
        }
      } else {
        goodSamples = 0;
      }
      if (peer.pc.signalingState !== "closed") {
        peer.bitrateTimer = window.setTimeout(sample, QUALITY_SAMPLE_INTERVAL_MS);
      }
    };

    peer.bitrateTimer = window.setTimeout(sample, 0);
  }
  private closePeer(peer: Peer) {
    peer.recovery?.dispose();
    window.clearTimeout(peer.bitrateTimer);
    // 差し替え中の replaceTrack も解放する（閉じた接続の replaceTrack は解決しないことがある）
    closePeerConnection(peer.pc);
    peer.audio.pause();
    peer.audio.srcObject = null;
  }
  /** この相手とのオファー側か（room_state の offerer_session_id、なければ session_id の小さい方）。 */
  private isOfferer(id: string) {
    return this.offerer ? this.offerer === this.session : this.session < id;
  }
  /** つなぎ直しの処理も、シグナルと同じキューで 1 件ずつ行う（オファーが重ならないように）。 */
  private run<T>(task: () => Promise<T>): Promise<T> {
    const next = this.queue.then(task);
    this.queue = next.then(
      () => {},
      () => {},
    );
    return next;
  }
  private watchIce(id: string, peer: Peer, attemptsSoFar: number) {
    const current = () => !this.closed && this.peers.get(id) === peer;
    const canRebuild = () => this.recoveryPeers.has(id);
    const recovery = new IceRecovery({
      pc: peer.pc,
      offerer: this.isOfferer(id),
      attemptsSoFar,
      maxAttempts: RECOVERY_ATTEMPTS,
      canRebuild,
      restart: () =>
        this.run(async () => {
          if (!current()) return false;
          // 新しい候補は setLocalDescription の直後から出る。オファーを作る前に復旧中にしておく
          peer.recovering = true;
          const offer = await createIceRestartOffer(peer.pc, { rollback: !canRebuild() });
          if (!offer?.sdp || !current()) return false;
          this.signal(id, { type: "offer", sdp: offer.sdp, restart: true }, true);
          return true;
        }),
      rebuild: () =>
        this.run(async () => {
          if (!current()) return;
          this.peers.delete(id);
          this.closePeer(peer);
          const next = this.peer(id, recovery.attemptCount, true);
          const offer = await createAudioOffer(next.pc);
          this.signal(id, { type: "offer", sdp: offer.sdp, rebuild: true }, true);
        }),
      request: async () => {
        if (!current()) return;
        peer.recovering = true;
        this.signal(id, { type: ICE_RESTART_REQUEST }, true);
      },
      giveUp: () => {
        if (current() && !this.options.keepRoomOpen) this.emit("failed");
      },
    });
    peer.recovery = recovery;
  }
  /** `recovering`: this connection replaces one that dropped (see Peer.recovering). */
  private peer(id: string, recoveryAttempts = 0, recovering = false): Peer {
    const existing = this.peers.get(id);
    if (existing) return existing;
    if (!this.stream || this.closed || this.peers.size >= 5 || this.left.has(id))
      throw new Error("Unavailable peer");
    const pc = createAudioPeer(this.iceServers, this.relay);
    const audio = document.createElement("audio");
    audio.autoplay = false;
    const peer: Peer = {
      pc,
      audio,
      candidates: this.early.get(id) ?? [],
      recovering: recovering || recoveryAttempts > 0,
    };
    this.early.delete(id);
    this.peers.set(id, peer);
    this.hadRemote = true;
    const [track] = this.stream.getAudioTracks();
    const sender = track && pc.addTrack(track, this.stream);
    pc.onicecandidate = (event) => {
      if (event.candidate && !this.closed)
        this.signal(
          id,
          { type: "candidate", candidate: event.candidate.toJSON() },
          peer.recovering,
        );
    };
    pc.ontrack = (event) => {
      audio.srcObject = event.streams[0] ?? new MediaStream([event.track]);
      void this.prepareAudio(audio)
        .then(() => {
          if (!this.closed) {
            audio.autoplay = true;
            return audio.play();
          }
        })
        .catch(() => {});
    };
    pc.onconnectionstatechange = () => {
      if (this.closed || this.peers.get(id) !== peer) return;
      this.options.onPeerState?.(id, pc.connectionState);
      if (pc.connectionState === "connected") {
        peer.recovering = true;
        if (sender && peer.bitrateTimer === undefined) this.adaptAudioBitrate(peer, sender);
        if (!this.connected) {
          this.connected = true;
          this.emit("connected");
        }
      }
      // ICE が切れた失敗は、つなぎ直す間は失敗にしない（あきらめたときに giveUp が出す）。
      // ICE はつながったまま DTLS だけが失敗したときは ICE restart では戻らないので、今までどおり終える
      const iceDown =
        pc.iceConnectionState === "disconnected" || pc.iceConnectionState === "failed";
      if (
        pc.connectionState === "failed" &&
        !this.options.keepRoomOpen &&
        !(peer.recovery && iceDown)
      )
        this.emit("failed");
    };
    if (this.options.iceRecovery) this.watchIce(id, peer, recoveryAttempts);
    return peer;
  }
  /**
   * `advisory`: a reconnection signal. The Android host does not end the call when it cannot send it
   * (PhoneController.signal); the recovery's next attempt sends again, and giveUp decides the end.
   */
  private signal(id: string, signal: unknown, advisory = false) {
    if (!this.closed)
      this.emit("signal", { target_session_id: id, signal, ...(advisory && { advisory: true }) });
  }
  /** Read decoded, inbound audio levels without opening a second audio stream. */
  async remoteAudioLevel(userId?: string): Promise<number> {
    const levels = await Promise.all(
      Array.from(this.peers, async ([id, { pc, audio }]) => {
        if (
          audio.muted ||
          pc.connectionState !== "connected" ||
          (userId && this.participantUsers.get(id) !== userId)
        )
          return 0;
        try {
          let level = 0;
          (await pc.getStats()).forEach((report) => {
            if (
              report.type === "inbound-rtp" &&
              report.kind === "audio" &&
              Number.isFinite(report.audioLevel)
            )
              level = Math.max(level, report.audioLevel);
          });
          if (this.closed || audio.muted || this.peers.get(id)?.pc !== pc) return 0;
          return Math.min(1, level);
        } catch {
          return 0;
        }
      }),
    );
    return Math.max(0, ...levels);
  }
  private async join({
    session_id: id,
    user_id: userId,
  }: {
    session_id: string;
    user_id?: string;
  }) {
    if (userId && !this.left.has(id) && id !== this.session) this.participantUsers.set(id, userId);
    if (id === this.session || this.left.has(id) || this.peers.has(id)) return;
    this.members.add(id);
    this.hadRemote = true;
    if (this.offerer ? this.offerer === this.session : this.session < id) {
      const p = this.peer(id);
      const offer = await createAudioOffer(p.pc);
      this.signal(id, { type: "offer", sdp: offer.sdp });
    }
  }
  private async handle(event: string, data: Record<string, unknown>) {
    if (this.closed) return;
    if (event === "room_state") {
      this.offerer =
        typeof data.offerer_session_id === "string" ? data.offerer_session_id : undefined;
      for (const p of data.participants as { session_id: string; user_id?: string }[])
        await this.join(p);
    } else if (event === "participant_joined") {
      await this.join(data.participant as { session_id: string; user_id?: string });
    } else if (event === "participant_left") {
      const id = data.session_id as string;
      this.left.add(id);
      this.members.delete(id);
      this.participantUsers.delete(id);
      const p = this.peers.get(id);
      if (p) {
        this.closePeer(p);
        this.peers.delete(id);
      }
      this.early.delete(id);
      if (!this.options.keepRoomOpen && this.hadRemote && !this.members.size) this.emit("ended");
    } else if (event === "signal") {
      const id = data.from_session_id as string;
      if (!id || id === this.session || this.left.has(id)) return;
      if (!data.signal || typeof data.signal !== "object" || Array.isArray(data.signal)) return;
      const s = data.signal as { type?: unknown; sdp?: unknown; candidate?: RTCIceCandidateInit };
      const flags = s as { restart?: unknown; rebuild?: unknown };
      if (
        s.type === ICE_RESTART_REQUEST ||
        (s.type === "offer" && (flags.restart === true || flags.rebuild === true))
      ) {
        this.recoveryPeers.add(id);
        // 相手がつなぎ直している。こちらが出すアンサー・候補も、送れなくても通話を終えない
        const existing = this.peers.get(id);
        if (existing) existing.recovering = true;
      }
      if (s.type === ICE_RESTART_REQUEST) {
        // 相手（アンサー側）から見て接続が切れている。オファー側として ICE restart する
        if (this.isOfferer(id)) this.peers.get(id)?.recovery?.requested();
        return;
      }
      if (s.type === "offer" && typeof s.sdp === "string" && s.sdp) {
        let p = this.peer(id);
        if (flags.restart === true || flags.rebuild === true) p.recovering = true;
        if (p.answer?.offer === s.sdp) {
          this.signal(id, { type: "answer", sdp: p.answer.sdp }, p.recovering);
          return;
        }
        // 自分のオファーが応答待ちなら、相手（iOS のつなぎ直し）のオファーは受けない。相手が取り下げる
        if (this.isOfferer(id) && p.pc.signalingState === "have-local-offer") return;
        // 2 つめ以降のオファー（iOS の印のない ICE restart も）は、つなぎ直し
        if (p.pc.remoteDescription) p.recovering = true;
        // 相手が接続を作り直した（別の DTLS の指紋）。こちらも作り直して応答する。
        // 指紋が同じなら、相手は同じ接続で ICE restart している（iOS は restart の印を付けない）
        if (
          p.pc.remoteDescription &&
          (flags.rebuild === true ||
            (this.options.iceRecovery === true && !sameDtlsSession(p.pc, s.sdp)))
        ) {
          const attempts = p.recovery?.attemptCount ?? 0;
          // 新しい接続の候補がオファーより先に届いて、古い接続に保留されていることがある
          const held = p.candidates;
          this.retirePeer(id);
          p = this.peer(id, attempts, true);
          p.candidates.push(...held);
        }
        const answer = await answerAudioOffer(p.pc, s.sdp, p.candidates);
        p.answer = { offer: s.sdp, sdp: answer.sdp! };
        this.signal(id, { type: "answer", sdp: answer.sdp }, p.recovering);
      } else if (s.type === "answer" && typeof s.sdp === "string" && s.sdp) {
        const p = this.peers.get(id);
        if (p?.pc.signalingState !== "have-local-offer") return;
        await applyAudioAnswer(p.pc, s.sdp, p.candidates);
      } else if (
        s.type === "candidate" &&
        s.candidate &&
        typeof s.candidate === "object" &&
        !Array.isArray(s.candidate) &&
        typeof s.candidate.candidate === "string" &&
        (typeof s.candidate.sdpMid === "string" ||
          (typeof s.candidate.sdpMLineIndex === "number" &&
            Number.isInteger(s.candidate.sdpMLineIndex) &&
            s.candidate.sdpMLineIndex >= 0))
      ) {
        const p = this.peers.get(id);
        // ICE restart の新しい候補が、その ufrag を載せたオファー・アンサーより先に届いたら、適用まで待つ
        if (p?.pc.remoteDescription && !candidateForOtherGeneration(p.pc, s.candidate))
          await addAudioCandidate(p.pc, s.candidate);
        else {
          const pending = p?.candidates ?? this.early.get(id) ?? [];
          if (pending.length >= 128 || this.early.size >= 6) return;
          pending.push(s.candidate);
          if (!p) this.early.set(id, pending);
        }
      }
    }
  }
  signalExistingPeer(id: string, data: Record<string, unknown>) {
    return this.event("signal", data, id);
  }
  setPeerPlayback(id: string, enabled: boolean) {
    const peer = this.peers.get(id);
    if (!peer) return false;
    peer.audio.muted = !enabled;
    return true;
  }
  retirePeer(id: string) {
    const peer = this.peers.get(id);
    if (!peer) return;
    this.peers.delete(id);
    this.closePeer(peer);
  }
  /** 通信状況（docs/android.md）のために、相手ごとの PeerConnection を返す。 */
  peerConnections(): [string, RTCPeerConnection][] {
    return Array.from(this.peers, ([id, { pc }]) => [id, pc]);
  }
  /** 送信中のマイク（SFU に移るときに複製して使う。docs/calls-sfu.md）。 */
  micTrack(): MediaStreamTrack | null {
    return this.stream?.getAudioTracks()[0] ?? null;
  }
  /**
   * 送信中のマイクを差し替える（音声処理の設定変更など）。ミュートの状態を引き継ぎ、
   * すべてのピアの送信を新しいトラックにしてから、古いマイクを止める。
   * どれかのピアが差し替えを拒んだら、差し替えたピアを古いトラックへ戻し、新しい方を止めて false を返す
   * （古いマイクのまま通話を続ける）。閉じていれば新しい方を止める。
   */
  async replaceMicrophone(stream: MediaStream): Promise<boolean> {
    const track = stream.getAudioTracks()[0];
    const previous = this.stream;
    const previousTrack = previous?.getAudioTracks()[0] ?? null;
    if (this.closed || !track || !previous) {
      stream.getTracks().forEach((t) => t.stop());
      return false;
    }
    track.enabled = previousTrack?.enabled ?? true;
    this.stream = stream;
    // 差し替えのあいだに close() されたら、古いマイクも止められるよう覚えておく
    this.replacing = previous;
    const audioSender = (pc: RTCPeerConnection) =>
      pc.getSenders().find((s) => s.track?.kind === "audio");
    const results = await Promise.all(
      [...this.peers.values()].map(async ({ pc }) => {
        const sender = audioSender(pc);
        // 閉じた接続は false（差し替えなし）で、失敗ではない
        return sender
          ? replaceSenderTrack(pc, sender, track).then(
              () => true,
              () => false,
            )
          : true;
      }),
    );
    // 古いマイクは、止めるか戻すかが決まるまで this.replacing に残す（取り消し中の close() でも止められるように）
    const settle = () => {
      if (this.replacing === previous) this.replacing = null;
    };
    if (this.closed) {
      settle();
      previous.getTracks().forEach((t) => t.stop());
      return false;
    }
    if (results.some((ok) => !ok)) {
      // 戻すのを待つあいだに参加したピアには古いトラックを送らせるよう、先に古いマイクへ戻す。
      // 差し替え中のミュート操作は引き継ぎ、戻し終えるまでは新しい方にもミュートを反映する
      if (previousTrack) previousTrack.enabled = track.enabled;
      if (this.stream === stream) this.stream = previous;
      this.cancelling = stream;
      // 待っているあいだに増えたピアも含め、新しいトラックを送っている送信側をすべて古いトラックへ戻す
      await Promise.all(
        [...this.peers.values()].map(({ pc }) => {
          const sender = audioSender(pc);
          return sender?.track === track
            ? replaceSenderTrack(pc, sender, previousTrack).catch(() => false)
            : false;
        }),
      );
      settle();
      if (this.cancelling === stream) this.cancelling = null;
      stream.getTracks().forEach((t) => t.stop());
      // 取り消しを待つあいだに閉じられたら、古いマイクも止める
      if (this.closed) previous.getTracks().forEach((t) => t.stop());
      return false;
    }
    settle();
    previous.getTracks().forEach((t) => t.stop());
    adoptMicrophone(stream);
    return true;
  }
  mute(muted: boolean) {
    // 差し替え中は、まだ古いトラックを送っている送信側があるので、古いマイクにも反映する
    for (const stream of [this.stream, this.replacing, this.cancelling]) {
      stream?.getAudioTracks().forEach((track) => {
        track.enabled = !muted;
      });
    }
  }
  close() {
    this.closed = true;
    this.replacing?.getTracks().forEach((track) => track.stop());
    this.replacing = null;
    this.cancelling?.getTracks().forEach((track) => track.stop());
    this.cancelling = null;
    this.stream?.getTracks().forEach((track) => track.stop());
    this.stream = null;
    this.peers.forEach((p) => this.closePeer(p));
    this.peers.clear();
    this.early.clear();
    this.members.clear();
    this.participantUsers.clear();
    this.recoveryPeers.clear();
  }
}
