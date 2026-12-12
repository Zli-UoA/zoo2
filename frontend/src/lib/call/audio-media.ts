import {
  acquireCallMicrophone,
  createAudioPeer,
  createAudioOffer,
  answerAudioOffer,
  applyAudioAnswer,
  addAudioCandidate,
  flushAudioCandidates,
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
import {
  addVideoTransceivers,
  adoptVideoTransceivers,
  isVideoMids,
  MAX_SIGNAL_BYTES,
  packSdp,
  type PeerVideo,
  sdpOfSignal,
  signalBytes,
  VIDEO_SLOTS,
  type VideoSlot,
  videoMidsOf,
} from "./rtc-video";
import { readVideoPause, VIDEO_PAUSE, type VideoPause } from "./video-demand";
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
  answer?: { offer: string; signal: Record<string, unknown> };
  recovery?: IceRecovery;
  /**
   * The pair connected once, or this connection replaces one that dropped. Its signals are then part of
   * a reconnection: a failed send is retried by the next recovery attempt and does not end the call.
   */
  recovering?: boolean;
  /** 映像の transceiver（docs/calls.md「ビデオと画面共有」）。双方が映像に対応しているときだけある。 */
  video?: PeerVideo;
}

/** 映像の送受信の設定。Android の通話エンジンが使う（SIP は使わない）。 */
export interface AudioCallVideoOptions {
  /** この通話で映像に対応すると申告したか（`GET /call/stream?video=1`）。申告と同じ値にする。 */
  enabled: boolean;
  /** 相手ごとの映像の transceiver・受信トラックが変わった。 */
  onChange?: () => void;
}

/**
 * 映像の相手には、オファーを圧縮して `mids` を付けて送る（Web の meshOfferSignal と同じ形
 * `{type, z, mids}`）。上限（MAX_SIGNAL_BYTES）を超える・圧縮できないときは null。
 */
async function meshOfferSignal(
  video: PeerVideo | undefined,
  sdp: string,
  extra: Record<string, unknown> = {},
): Promise<Record<string, unknown> | null> {
  if (!video) return { type: "offer", sdp, ...extra };
  const mids = videoMidsOf(video);
  if (!mids) return null;
  try {
    const signal = { type: "offer", z: await packSdp(sdp), mids, ...extra };
    // signal_id（送信時に付ける）の分を見込む
    return signalBytes(signal) + 64 <= MAX_SIGNAL_BYTES ? signal : null;
  } catch {
    return null;
  }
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
  // 映像: 相手の申告（video_capable）、音声だけにした相手、送っているカメラ・画面
  private videoCapable = new Map<string, boolean>();
  private audioOnly = new Set<string>();
  private localVideo: Record<VideoSlot, MediaStreamTrack | null> = { camera: null, screen: null };
  // 受信側から止めるよう頼まれた映像（video_pause）と、相手ごとに受け取った最大の通し番号
  private remotePause = new Map<string, VideoPause>();
  private pauseSeq = new Map<string, number>();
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
      video?: AudioCallVideoOptions;
    } = {},
  ) {}
  private get videoEnabled() {
    return this.options.video?.enabled === true;
  }
  private videoChanged() {
    if (!this.closed) this.options.video?.onChange?.();
  }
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
    if (peer.video) this.videoChanged();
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
    // 映像の相手（Web・Android）と、つなぎ直しのシグナルを送ってきた相手だけ、接続を作り直す（Web と同じ）
    const canRebuild = () => !!peer.video || this.recoveryPeers.has(id);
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
          // 映像の相手には、今までどおり圧縮して mids も付ける
          const signal = await meshOfferSignal(peer.video, offer.sdp, { restart: true });
          if (!signal || !current()) return false;
          this.signal(id, signal, true);
          return true;
        }),
      rebuild: () =>
        this.run(async () => {
          if (!current()) return;
          this.peers.delete(id);
          this.closePeer(peer);
          // 作り直した接続にも、送信中のカメラ・画面を付け直す
          await this.offer(id, { rebuild: true }, recovery.attemptCount);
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
  private peer(id: string, recoveryAttempts = 0, recovering = false, withVideo = false): Peer {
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
    // オファー側だけが映像の transceiver を足す。アンサー側は相手のオファーから受け取る（adoptVideo）。
    if (withVideo) {
      peer.video = addVideoTransceivers(pc);
      void this.attachLocalVideo(peer);
      this.videoChanged();
    }
    pc.onicecandidate = (event) => {
      if (event.candidate && !this.closed)
        this.signal(
          id,
          { type: "candidate", candidate: event.candidate.toJSON() },
          peer.recovering,
        );
    };
    pc.ontrack = (event) => {
      // 映像は transceiver の受信側から直接取る（videoPeers）。音声の再生先を映像で上書きしない。
      if (event.track.kind !== "audio") {
        this.videoChanged();
        return;
      }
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
    video_capable: videoCapable,
  }: {
    session_id: string;
    user_id?: string;
    video_capable?: boolean;
  }) {
    if (userId && !this.left.has(id) && id !== this.session) this.participantUsers.set(id, userId);
    if (id !== this.session) this.videoCapable.set(id, videoCapable === true);
    if (id === this.session || this.left.has(id) || this.peers.has(id)) return;
    this.members.add(id);
    this.hadRemote = true;
    if (this.isOfferer(id)) await this.offer(id);
  }
  /**
   * 相手へオファーを送る。双方が映像に対応していれば、映像の m-line を足し、SDP を圧縮して送る（Web の
   * sendMeshOffer と同じ形 `{type, z, mids}`）。上限（MAX_SIGNAL_BYTES）を超えるなら、音声だけで作り直す。
   * `extra`・`recoveryAttempts`: つなぎ直しで作り直すとき（`{ rebuild: true }`）。
   */
  private async offer(id: string, extra: Record<string, unknown> = {}, recoveryAttempts = 0) {
    const rebuilding = extra.rebuild === true;
    const withVideo =
      this.videoEnabled && this.videoCapable.get(id) === true && !this.audioOnly.has(id);
    const p = this.peer(id, recoveryAttempts, rebuilding, withVideo);
    const offer = await createAudioOffer(p.pc);
    if (this.closed || this.peers.get(id) !== p || !offer.sdp) return;
    const signal = await meshOfferSignal(p.video, offer.sdp, extra);
    if (this.closed || this.peers.get(id) !== p) return;
    if (signal) {
      this.signal(id, signal, p.recovering);
      return;
    }
    await this.reofferAudioOnly(id, extra, recoveryAttempts);
  }
  /** 映像付きでつなげない相手と、音声だけのオファーでつなぎ直す（オファー側だけ）。 */
  private async reofferAudioOnly(
    id: string,
    extra: Record<string, unknown> = {},
    recoveryAttempts = 0,
  ) {
    if (!this.isOfferer(id) || this.audioOnly.has(id) || this.left.has(id)) return;
    this.audioOnly.add(id);
    const p = this.peers.get(id);
    const attempts = recoveryAttempts || (p?.recovery?.attemptCount ?? 0);
    const recovering = extra.rebuild === true || p?.recovering === true;
    this.retirePeer(id);
    await this.offer(id, recovering ? { ...extra, rebuild: true } : extra, attempts);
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
      this.videoCapable.delete(id);
      this.audioOnly.delete(id);
      this.remotePause.delete(id);
      this.pauseSeq.delete(id);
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
      const s = data.signal as {
        type?: unknown;
        sdp?: unknown;
        z?: unknown;
        mids?: unknown;
        candidate?: RTCIceCandidateInit;
      };
      const flags = s as { restart?: unknown; rebuild?: unknown };
      if (
        s.type === ICE_RESTART_REQUEST ||
        s.type === VIDEO_PAUSE ||
        (s.type === "offer" && (flags.restart === true || flags.rebuild === true))
      ) {
        this.recoveryPeers.add(id);
        // 相手がつなぎ直している。こちらが出すアンサー・候補も、送れなくても通話を終えない
        const existing = this.peers.get(id);
        if (existing && s.type !== VIDEO_PAUSE) existing.recovering = true;
      }
      if (s.type === ICE_RESTART_REQUEST) {
        // 相手（アンサー側）から見て接続が切れている。オファー側として ICE restart する
        if (this.isOfferer(id)) this.peers.get(id)?.recovery?.requested();
        return;
      }
      if (s.type === VIDEO_PAUSE) {
        // 受信側が止める・再開するよう頼んだ映像（docs/calls.md「受信側からの停止の依頼」）。古い依頼は捨てる
        const request = readVideoPause(s);
        if (!request || request.seq <= (this.pauseSeq.get(id) ?? -Infinity)) return;
        this.pauseSeq.set(id, request.seq);
        this.remotePause.set(id, request.pause);
        // 人数による上限が変わりうるので、全員の設定をやり直す
        void this.refreshVideoEncodings();
        this.videoChanged();
        return;
      }
      const sdp = s.type === "offer" || s.type === "answer" ? await sdpOfSignal(s) : null;
      if (this.closed || this.left.has(id)) return;
      if (s.type === "offer" && !sdp && typeof s.z === "string") {
        // 圧縮した SDP を展開できない。オファー側に音声だけで作り直してもらう
        this.signal(id, { type: "video_declined" });
      } else if (
        s.type === "video_declined" ||
        // 圧縮したアンサーを展開できない
        (s.type === "answer" && !sdp && typeof s.z === "string")
      ) {
        await this.reofferAudioOnly(id);
      } else if (s.type === "offer" && sdp) {
        let p = this.peer(id);
        if (flags.restart === true || flags.rebuild === true) p.recovering = true;
        if (p.answer?.offer === sdp) {
          this.signal(id, p.answer.signal, p.recovering);
          return;
        }
        // 映像を申告したが実行時の検査（probeMeshVideo）に通らなかった端末に、映像付きのオファーが来た。
        // 映像の接続を残さないよう、オファー側に音声だけで作り直してもらう。今の接続には手を付けない
        // （音声だけにしたあとで、再送された古い映像のオファーが届いても、音声の接続を閉じない）
        if (!this.videoEnabled && isVideoMids(s.mids)) {
          this.signal(id, { type: "video_declined" }, p.recovering);
          return;
        }
        // 自分のオファーが応答待ちなら、相手（iOS のつなぎ直し）のオファーは受けない。相手が取り下げる
        if (this.isOfferer(id) && p.pc.signalingState === "have-local-offer") return;
        // 2 つめ以降のオファー（iOS の印のない ICE restart も）は、つなぎ直し
        if (p.pc.remoteDescription) p.recovering = true;
        // 相手が接続を作り直した（別の DTLS の指紋。音声だけでのオファーし直しも）。こちらも作り直して応答する。
        // 指紋が同じなら、相手は同じ接続で ICE restart している（iOS は restart の印を付けない）
        if (
          p.pc.remoteDescription &&
          (flags.rebuild === true ||
            ((this.options.iceRecovery === true || this.videoEnabled) &&
              !sameDtlsSession(p.pc, sdp)))
        ) {
          const attempts = p.recovery?.attemptCount ?? 0;
          const recovering = p.recovering === true;
          // 新しい接続の候補がオファーより先に届いて、古い接続に保留されていることがある
          const held = p.candidates;
          this.retirePeer(id);
          p = this.peer(id, attempts, recovering);
          p.candidates.push(...held);
        }
        const mids = this.videoEnabled && isVideoMids(s.mids) ? s.mids : null;
        let answer: RTCSessionDescriptionInit;
        if (mids && !p.pc.remoteDescription) {
          await p.pc.setRemoteDescription({ type: "offer", sdp });
          // 相手が映像の m-line を付けてきたら、その transceiver から送受信する
          const video = adoptVideoTransceivers(p.pc, mids);
          if (video) {
            p.video = video;
            await this.attachLocalVideo(p);
            this.videoChanged();
          }
          await flushAudioCandidates(p.pc, p.candidates);
          answer = await p.pc.createAnswer();
          await p.pc.setLocalDescription(answer);
        } else {
          // 初めての音声だけのオファーと、同じ接続での ICE restart（transceiver はそのまま）
          answer = await answerAudioOffer(p.pc, sdp, p.candidates);
        }
        if (this.closed || this.peers.get(id) !== p) return;
        let signal: Record<string, unknown> | null = { type: "answer", sdp: answer.sdp };
        if (p.video && answer.sdp) {
          try {
            const packed = { type: "answer", z: await packSdp(answer.sdp) };
            // signal_id（送信時に付ける）の分を見込む
            signal = signalBytes(packed) + 64 <= MAX_SIGNAL_BYTES ? packed : null;
          } catch {
            signal = null;
          }
        }
        if (!signal) {
          // 映像付きのアンサーを送れない。オファー側に音声だけで作り直してもらう
          this.signal(id, { type: "video_declined" }, p.recovering);
          return;
        }
        p.answer = { offer: sdp, signal };
        this.signal(id, signal, p.recovering);
      } else if (s.type === "answer" && sdp) {
        const p = this.peers.get(id);
        if (p?.pc.signalingState !== "have-local-offer") return;
        await applyAudioAnswer(p.pc, sdp, p.candidates);
        if (p.video) void this.applyVideoEncodings(p);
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
  /** 送信中のカメラ・画面を、相手の transceiver に付ける（途中参加・作り直しのとき）。 */
  private async attachLocalVideo(peer: Peer) {
    const video = peer.video;
    if (!video) return;
    for (const slot of VIDEO_SLOTS) {
      // 差し替えを待つ間に送る track が変わったら、今の track で付け直す
      for (let i = 0; i < 3; i++) {
        const track = this.localVideo[slot];
        if (video[slot].sender.track === track) break;
        await replaceSenderTrack(peer.pc, video[slot].sender, track).catch(() => false);
      }
    }
    await this.applyVideoEncodings(peer);
  }
  /** 映像の送信の設定を決める（media-quality.ts）。Android のエンジンが段階を渡す。 */
  videoEncoder: ((id: string, slot: VideoSlot, sender: RTCRtpSender) => Promise<void>) | undefined;
  private async applyVideoEncodings(peer: Peer) {
    const video = peer.video;
    const encode = this.videoEncoder;
    if (!video || !encode) return;
    const id = [...this.peers].find(([, p]) => p === peer)?.[0];
    if (!id) return;
    await Promise.all(
      VIDEO_SLOTS.map((slot) =>
        video[slot].sender.track
          ? encode(id, slot, video[slot].sender).catch(() => {})
          : Promise.resolve(),
      ),
    );
  }
  /**
   * 送るカメラ・画面を差し替える（null で止める）。再ネゴシエーションはしない。どれかの相手が差し替えを
   * 拒んだら、差し替えた相手を前の track へ戻して false を返す（呼び出し側が新しい track を止める）。
   */
  async setLocalVideo(slot: VideoSlot, track: MediaStreamTrack | null): Promise<boolean> {
    if (this.closed) return false;
    const previous = this.localVideo[slot];
    this.localVideo[slot] = track;
    const peers = [...this.peers.values()].filter((p) => p.video);
    const results = await Promise.all(
      peers.map((p) =>
        replaceSenderTrack(p.pc, p.video![slot].sender, track).then(
          () => true,
          () => false,
        ),
      ),
    );
    if (this.closed) return false;
    if (track && results.some((ok) => !ok)) {
      if (this.localVideo[slot] === track) this.localVideo[slot] = previous;
      await Promise.all(
        [...this.peers.values()].map((p) =>
          p.video && p.video[slot].sender.track === track
            ? replaceSenderTrack(p.pc, p.video[slot].sender, previous).catch(() => false)
            : Promise.resolve(false),
        ),
      );
      return false;
    }
    await Promise.all(peers.map((p) => this.applyVideoEncodings(p)));
    return true;
  }
  /** 受信側から止めるよう頼まれているか（video_pause）。送信側はその相手の sender だけ止める。 */
  videoPausedBy(id: string, slot: VideoSlot): boolean {
    return this.remotePause.get(id)?.[slot] === true;
  }
  /** 映像を送受信している相手（session ID・transceiver・接続）。 */
  videoPeers(): { id: string; video: PeerVideo; pc: RTCPeerConnection }[] {
    return Array.from(this.peers)
      .filter(([, p]) => p.video)
      .map(([id, p]) => ({ id, video: p.video!, pc: p.pc }));
  }
  /** 段階が変わった相手の送信の設定をやり直す。 */
  async refreshVideoEncodings(ids?: string[]) {
    await Promise.all(
      Array.from(this.peers)
        .filter(([id, p]) => p.video && (!ids || ids.includes(id)))
        .map(([, p]) => this.applyVideoEncodings(p)),
    );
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
    this.localVideo = { camera: null, screen: null };
    this.remotePause.clear();
    this.pauseSeq.clear();
  }
}
