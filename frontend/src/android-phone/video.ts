/**
 * Android の通話エンジンの映像（docs/calls.md「ビデオと画面共有」）。
 *
 * カメラの取得と送信、通信状況に応じた画質の段階（media-quality.ts。Web と同じ表）、映像タイルの描画を持つ。
 * 映像はエンジンの WebView の中で描き、Kotlin はその WebView を通話画面に埋め込む（PhoneWebView.kt）。
 * 画面共有は送らない（Android の WebView に getDisplayMedia がないため）。相手の画面共有は受けて出す。
 */
import { callStatsCache, type StatsSnapshot } from "../lib/call/stats-cache";
import type { AudioCallMedia } from "../lib/call/audio-media";
import {
  planEncoding,
  lowerLevel,
  UplinkBudget,
  LinkQuality,
  type BudgetReading,
  QUALITY_POLL_MS,
  sendsVideo,
  isCrowded,
  type QualityLevel,
  summarizeSendLevels,
  type TileQuality,
  sampleLink,
} from "../lib/call/media-quality";
import {
  applyVideoEncoding,
  CAMERA_CAPTURE,
  VIDEO_SLOTS,
  type VideoSlot,
} from "../lib/call/rtc-video";
import {
  ZOOM_RESET,
  type ZoomState,
  panBy,
  containSize,
  clampPan,
  sliderToZoom,
  zoomAt,
  zoomIn,
  zoomOut,
  zoomPercent,
  zoomToSlider,
} from "./zoom";

export type CameraFacing = "user" | "environment";

/** 映像タイルに出す相手。Kotlin から届く通話のイベント（room_state・participant_*）から作る。 */
export interface VideoParticipant {
  session_id: string;
  name: string;
  is_video_on: boolean;
  is_screen_sharing: boolean;
}

/** タイルの文言。WebView には翻訳がないので、Kotlin が rtc.start で渡す。 */
export interface VideoLabels {
  you: string;
  /** `{{name}}` を相手の名前に置き換える。 */
  screenOf: string;
  qualityMedium: string;
  qualityLow: string;
  qualityPaused: string;
  qualityPausedAll: string;
  /** 音声の保護（docs/calls.md「音声の保護」）で、すべての相手への映像を止めている。 */
  qualityAudioOnly: string;
  /** 音声の保護で、一部の相手への映像を止めている。 */
  qualityAudioSome: string;
  /** 自分の映像の右上の、前面・背面の切り替えボタン（読み上げ用）。 */
  switchCamera: string;
  /** タイルを横向きの全画面で開くボタン（読み上げ用）。 */
  fullscreen: string;
  /** 全画面を閉じるボタン（読み上げ用）。 */
  exitFullscreen: string;
  zoomIn: string;
  zoomOut: string;
  /** 拡大率のスライダー（読み上げ用）。 */
  zoom: string;
}

export function parseVideoLabels(value: unknown): VideoLabels {
  const v = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
  const text = (key: string, fallback: string) =>
    typeof v[key] === "string" && v[key] ? (v[key] as string) : fallback;
  return {
    you: text("you", "You"),
    screenOf: text("screen_of", "{{name}}'s screen"),
    qualityMedium: text("quality_medium", ""),
    qualityLow: text("quality_low", ""),
    qualityPaused: text("quality_paused", ""),
    qualityPausedAll: text("quality_paused_all", text("quality_paused", "")),
    qualityAudioOnly: text("quality_audio_only", ""),
    qualityAudioSome: text("quality_audio_some", ""),
    switchCamera: text("switch_camera", "Switch camera"),
    fullscreen: text("fullscreen", "Show in full screen"),
    exitFullscreen: text("exit_fullscreen", "Exit full screen"),
    zoomIn: text("zoom_in", "Zoom in"),
    zoomOut: text("zoom_out", "Zoom out"),
    zoom: text("zoom", "Zoom"),
  };
}

/** 切り替えボタンのアイコン（Android の UiIcon.CameraSwitch と同じ Material Icons の cameraswitch）。 */
const CAMERA_SWITCH_ICON =
  "M16 7h-1l-1-1h-4L9 7H8c-1.1 0-2 .9-2 2v6c0 1.1.9 2 2 2h8c1.1 0 2-.9 2-2V9c0-1.1-.9-2-2-2zm0 8H8V9h1.83l1-1h2.34l1 1H16v6zM12 14c1.1 0 2-.9 2-2s-.9-2-2-2-2 .9-2 2 .9 2 2 2zM8.57.51l4.48 4.48V2.04c4.72.47 8.48 4.23 8.95 8.95h2C23.34 3.02 15.49-1.59 8.57.51zM10.95 21.96C6.23 21.49 2.47 17.73 2 13.01H0c.66 7.97 8.51 12.58 15.43 10.48l-4.48-4.48v2.95z";

/** Material Icons の fullscreen・fullscreen_exit・add・remove（Android の UiIcon と同じ集合）。 */
const FULLSCREEN_ICON =
  "M7 14H5v5h5v-2H7v-3zm-2-4h2V7h3V5H5v5zm12 7h-3v2h5v-5h-2v3zM14 5v2h3v3h2V5h-5z";
const FULLSCREEN_EXIT_ICON =
  "M5 16h3v3h2v-5H5v2zm3-8H5v2h5V5H8v3zm6 11h2v-3h3v-2h-5v5zm2-11V5h-2v5h5V8h-3z";
const ZOOM_IN_ICON = "M19 13h-6v6h-2v-6H5v-2h6V5h2v6h6v2z";
const ZOOM_OUT_ICON = "M19 13H5v-2h14v2z";

/** 押せる範囲（Android の最小の操作領域 48dp。WebView の CSS px は dp と同じ）と、見た目の円。 */
const TARGET_PX = 48;
const CIRCLE_PX = 36;
/** スライダーの刻み（0〜1 の位置をこの数で割る）。 */
const SLIDER_STEPS = 1000;
/** ダブルタップとみなす間隔と、タップとみなす移動の上限。 */
const DOUBLE_TAP_MS = 300;
const TAP_SLOP_PX = 10;

/** CPU が足りないと見たら、この間は全員の送信を抑えたままにする（Web と同じ）。 */
const CPU_HOLD_MS = 30_000;

interface Tile {
  caption: HTMLDivElement;
  root: HTMLDivElement;
  video: HTMLVideoElement;
  label: HTMLSpanElement;
  note: HTMLSpanElement;
  /** 自分の映像だけに付ける、前面・背面の切り替えボタン。 */
  switcher?: HTMLButtonElement;
  /** 映像を包み、拡大・パンをかける層（自分のカメラの鏡像は中の video にかけたまま）。 */
  layer: HTMLDivElement;
  /** 全画面で開く・閉じるボタン（左上）。 */
  expander: HTMLButtonElement;
  expanderIcon: SVGPathElement;
  /** 拡大の状態。保持しない（タイルを作り直す・映像が替わる・全画面を閉じると 100% に戻る）。 */
  zoom: ZoomState;
}

export class AndroidVideo {
  private camera: MediaStreamTrack | null = null;
  private facing: CameraFacing = "user";
  /** 前面・背面を切り替えられるか。数えられなければ出したまま（失敗したら前のカメラに戻す）。 */
  private switchable = true;
  /** 要求した向きを開けずに前のカメラへ戻した。台数が 2 台以上でも、この通話の間は切り替えを出さない。 */
  private switchFailed = false;
  private queue: Promise<void> = Promise.resolve();
  /** オフ・SFU への切り替えで進める。開きかけのカメラは、取得後にこれが変わっていたら送らずに止める。 */
  private generation = 0;
  private closed = false;
  /** 接続ごとの回線の判定。作り直した接続は数え直し、退出した相手の接続は手放す（WeakMap）。 */
  private quality = new WeakMap<RTCPeerConnection, LinkQuality>();
  private applied = new Map<string, QualityLevel>();
  /** 送信の設定を拒まれた相手。次のポーリングで、段階が変わらなくてもかけ直す。 */
  private failed = new Set<string>();
  private previewHidden = false;
  private cpuLimited = false;
  /** 全相手へのカメラの合計の予算（Web と同じ `UplinkBudget`、docs/calls.md「上り回線の予算」）。 */
  private budget = new UplinkBudget();
  private cpuHoldUntil = 0;
  private lastCount = -1;
  private timer: ReturnType<typeof setInterval> | undefined;
  private inFlight = false;
  private modeLimit: QualityLevel = "high";

  async setQuality(mode: "auto" | "save" | "voice") {
    this.modeLimit = mode === "voice" ? "low" : mode === "save" ? "medium" : "high";
    if (this.camera) await this.media.refreshVideoEncodings();
  }

  private sendLevel: TileQuality | null = null;
  private stage: HTMLDivElement | null = null;
  private tiles = new Map<string, Tile>();
  private lastTiles = "";
  /**
   * 横向きの全画面で出しているタイル。Kotlin は `video_fullscreen` を受けて通話画面を横向きにし、映像（この WebView）だけを
   * 大きく出す（docs/calls.md「Android」）。拡大の操作はこのタイルにだけ出す。
   */
  private fullscreenKey: string | null = null;
  private zoomBar: { root: HTMLDivElement; slider: HTMLInputElement } | null = null;
  private resizeListener: (() => void) | null = null;
  private stageObserver: ResizeObserver | null = null;
  private shownTiles = 0;

  constructor(
    private media: AudioCallMedia,
    private emit: (event: string, payload?: unknown) => void,
    private labels: VideoLabels,
    private participants: () => VideoParticipant[],
  ) {
    media.videoEncoder = (id, slot, sender) => this.encode(id, slot, sender);
  }

  /**
   * カメラのオン・オフと切り替え。1 本のキューで順に処理する（Web と同じ）。失敗は呼び出し側へ返す。
   * オフはキューを待たずに送信を止め、開きかけの要求も無効にする（Kotlin の応答待ちのタイムアウト後の取り消しにも使う）。
   */
  setCamera(on: boolean, facing: CameraFacing = this.facing): Promise<void> {
    if (!on) {
      this.cancelCamera();
      return Promise.resolve();
    }
    const generation = this.generation;
    const run = this.queue.then(async () => {
      if (this.closed || generation !== this.generation)
        throw new Error("camera request cancelled");
      if (this.camera && this.facing === facing && this.camera.readyState === "live") {
        this.emit("camera_facing", { facing: this.facing });
        return;
      }
      // 向きの切り替えでは、要求した向きのカメラだけを受け入れる（別のカメラを黙って送り続けない）
      const switching = this.camera !== null && this.facing !== facing;
      const previous = this.facing;
      // 多くの端末は 2 台のカメラを同時に開けないので、前のカメラを止めてから開く
      this.stopCamera();
      let track: MediaStreamTrack;
      // 開いたカメラの向きの既定（トラックが向きを報告しないとき）。切り替えに失敗したら前の向き
      let opened = facing;
      try {
        track = await openCamera(facing, switching);
      } catch (error) {
        if (!switching || this.closed || generation !== this.generation) throw error;
        // 切り替え先のカメラがない・開けない。前の向きのカメラを開き直して、相手への映像を続ける
        track = await openCamera(previous, false);
        opened = previous;
        this.switchFailed = true;
        this.setSwitchable(false);
      }
      // 開いている間に止められた（オフ・SFU への切り替え・退出）なら、送らずに止める
      if (this.closed || generation !== this.generation) {
        track.stop();
        throw new Error("camera request cancelled");
      }
      this.camera = track;
      // 初回は向きを優先するだけなので、端末が報告する実際の向きを使う（背面だけの端末など）。
      // 鏡像の表示と、Kotlin の次の切り替えの向きをこれに合わせる
      this.facing = facingOf(track) ?? opened;
      track.onended = () => {
        // 権限の取り消し・バックグラウンドでの停止など。状態をオフに戻す
        if (this.camera !== track) return;
        this.stopCamera();
        this.emit("camera_ended", {});
      };
      if (!(await this.media.setLocalVideo("camera", track))) {
        if (this.camera === track) this.stopCamera();
        throw new Error("camera replacement failed");
      }
      if (this.camera !== track) throw new Error("camera request cancelled");
      this.emit("camera_facing", { facing: this.facing });
      void this.reportSwitchable();
      this.watchQuality();
      this.render();
    });
    this.queue = run.catch(() => {});
    return run;
  }

  /**
   * 前面・背面を切り替えられるか（カメラが 2 台以上あるか）を数え、自分の映像の切り替えボタンと Kotlin に知らせる。カメラの許可のあとでないと
   * 一覧が揃わないので、カメラを開いたあとに数える。数えられなければ知らせない（切り替えは出したまま）。
   */
  private async reportSwitchable() {
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      if (this.closed || !this.camera) return;
      const cameras = devices.filter((d) => d.kind === "videoinput").length;
      if (cameras > 0) this.setSwitchable(cameras > 1 && !this.switchFailed);
    } catch {
      // 一覧を読めない WebView では、切り替えを出したままにする（失敗したら前のカメラに戻す）
    }
  }

  /** 切り替えを出すかを、自分のタイルのボタンと Kotlin（通話のメニュー）にそろえる。 */
  private setSwitchable(value: boolean) {
    if (value === this.switchable) return;
    this.switchable = value;
    this.emit("camera_switchable", { switchable: value });
    this.render();
  }

  /** 送っているカメラと、開きかけの要求をすべて止める（オフ・SFU への切り替え）。 */
  cancelCamera() {
    this.generation++;
    this.stopCamera();
  }

  /** 送っているカメラを止める（SFU への切り替え・退出でも呼ぶ）。 */
  stopCamera() {
    const track = this.camera;
    if (!track) return;
    this.camera = null;
    track.onended = null;
    track.stop();
    void this.media.setLocalVideo("camera", null);
    this.stopQuality();
    this.render();
  }

  get cameraOn() {
    return this.camera !== null;
  }

  /** 最後の相手が退出したら、予算と取得中の統計を次の相手に引き継がない。 */
  resetUplinkBudget() {
    this.budget = new UplinkBudget();
  }

  private async encode(id: string, slot: VideoSlot, sender: RTCRtpSender) {
    // 音声の保護の間は `audio`（映像を止める。Web と同じ）
    const level = lowerLevel(this.qualityOf(id)?.sendLevel ?? "high", this.modeLimit);
    const count = this.encodingPeerCount();
    // 予算があれば、上限に予算の割合を掛けた中で、段階の中の細かい刻みを選ぶ（Web と同じ）
    const plan = planEncoding(slot, level, count, this.cpuLimited, {
      budgetScale: this.budget.scale,
    });
    const encoding = plan.encoding;
    // 待つ間にカメラを止めて開き直した・接続を作り直したら、古い結果を記録しない
    const camera = this.camera;
    const pc = this.media.videoPeers().find((p) => p.id === id)?.pc;
    const current = () =>
      this.camera === camera && this.media.videoPeers().some((p) => p.id === id && p.pc === pc);
    try {
      // 受信側が止めるよう頼んだ種類は送らない（段階はそのまま覚えておき、再開したら戻す。Web と同じ）
      await applyVideoEncoding(
        sender,
        slot,
        this.media.videoPausedBy(id, slot) ? { ...encoding, active: false } : encoding,
      );
    } catch (error) {
      // 拒まれたら前に設定できた段階のまま、次のポーリングでかけ直す
      if (current()) this.failed.add(id);
      throw error;
    }
    // 設定できたときだけ、表示の段階を進める
    if (!current()) return;
    // 予算で下の段の解像度まで下げたら、その段を出す（Web と同じ）
    this.applied.set(`${id}:${slot}`, plan.level);
  }

  /**
   * 送信の段階のポーリング（docs/calls.md「ポーリング」）。必要な理由: 送信側の統計は通知されない。
   * 頻度: 2 秒ごと、前の取得が終わる前には始めない。動く条件: カメラを送っている間。
   * 止まる条件: カメラを止めた・SFU に移った・退出した。
   */
  private watchQuality() {
    if (this.timer !== undefined) return;
    this.timer = setInterval(() => void this.tick(), QUALITY_POLL_MS);
  }

  private stopQuality() {
    if (this.timer !== undefined) clearInterval(this.timer);
    this.timer = undefined;
    this.quality = new WeakMap();
    this.applied.clear();
    this.failed.clear();
    this.previewHidden = false;
    this.cpuLimited = false;
    this.resetUplinkBudget();
    this.cpuHoldUntil = 0;
    this.lastCount = -1;
    this.sendLevel = null;
  }

  private async tick() {
    if (this.inFlight || !this.camera) return;
    this.inFlight = true;
    // 待つ間にカメラを止めて開き直した・接続を作り直したら、古い読み取りを今のカメラの履歴に書かない
    const camera = this.camera;
    const budget = this.budget;
    const current = () => this.camera === camera && this.budget === budget;
    try {
      const peers = this.media.videoPeers().filter((p) => p.pc.connectionState === "connected");
      const isVideoPeer = (id: string, pc: RTCPeerConnection) =>
        this.media.videoPeers().some((v) => v.id === id && v.pc === pc);
      const now = performance.now();
      const changed: string[] = [];
      // この回に新しく判定できた読み取り（予算に渡す）。取得に失敗した・同じ統計で無視した相手は入れない
      const fresh: BudgetReading[] = [];
      // 映像のない相手も同じ上り回線を使うので、予算の判定のために回線を測る（設定をかけるのは映像の相手だけ）
      const connected = this.media
        .peerConnections()
        .filter(([, pc]) => pc.connectionState === "connected");
      await Promise.all(
        connected.map(async ([id, pc]) => {
          let snapshot: StatsSnapshot;
          try {
            // 診断と同じ時期に読むときは 1 回にまとめる（stats-cache.ts）
            snapshot = await callStatsCache.read(pc);
          } catch {
            return;
          }
          if (!current() || !this.media.peerConnections().some(([i, p]) => i === id && p === pc))
            return;
          const items = snapshot.items;
          let quality = this.quality.get(pc);
          if (!quality) this.quality.set(pc, (quality = new LinkQuality()));
          const before = quality.reading;
          const result = quality.push(sampleLink(items, snapshot.at));
          if (quality.reading && quality.reading !== before)
            fresh.push({
              congested: quality.reading.congested,
              observed: quality.reading.observed,
              key: pc,
            });
          if (result && isVideoPeer(id, pc)) changed.push(id);
        }),
      );
      if (!current()) return;
      if (peers.some((p) => this.qualityOf(p.id)?.reading?.cpuLimited))
        this.cpuHoldUntil = now + CPU_HOLD_MS;
      const cpu = now < this.cpuHoldUntil;
      const count = this.encodingPeerCount();
      // 全員（または 1 人を除く全員）で同時に混雑が見えたら、自分の上りが詰まっているとみて、
      // 全員の送信の上限を同じ割合で下げる（Web と同じ）
      const activeConnections = new Set(this.media.peerConnections().map(([, pc]) => pc));
      const budgetChanged = budget.push(now, fresh, activeConnections);
      const all = cpu !== this.cpuLimited || count !== this.lastCount || budgetChanged;
      this.cpuLimited = cpu;
      this.lastCount = count;
      // 前に拒まれた相手も、成功するまでかけ直す（設定済みの相手にはかけない）
      for (const { id } of peers)
        if (this.failed.has(id) && !changed.includes(id)) changed.push(id);
      for (const id of changed) this.failed.delete(id);
      if (all) this.failed.clear();
      if (all || changed.length) await this.media.refreshVideoEncodings(all ? undefined : changed);
      if (!current()) return;
      // 止めた・再開した設定が通って、エンコードしている相手の数が 3 人の境目をまたいだら、新しい数で全員に
      // かけ直す（数は記録する。Web と同じ）
      const after = this.encodingPeerCount();
      this.lastCount = after;
      if (isCrowded(after) !== isCrowded(count)) {
        this.failed.clear();
        await this.media.refreshVideoEncodings();
        if (!current()) return;
      }
      // 表示は、実際に設定できた段階のうち、いちばん低いもの
      // 受信側の依頼で止めている相手は、回線の段階の表示に含めない（Web と同じ）
      const worst = summarizeSendLevels(
        "camera",
        peers
          .filter(({ id }) => !this.media.videoPausedBy(id, "camera"))
          .map(({ id }) => this.applied.get(`${id}:camera`) ?? "high"),
        { distinguishPaused: true },
      );
      // 段階の要約が同じでも、全員に止めたか（プレビューを隠すか）は変わりうる
      const hidden = this.cameraReachesNobody();
      if (worst !== this.sendLevel || hidden !== this.previewHidden) {
        this.sendLevel = worst;
        this.previewHidden = hidden;
        this.render();
      }
    } finally {
      this.inFlight = false;
    }
  }

  /** 今の接続について判定した回線（作り直した接続には、前の接続の判定を使わない）。 */
  private qualityOf(id: string): LinkQuality | undefined {
    const pc = this.media.videoPeers().find((p) => p.id === id)?.pc;
    return pc ? this.quality.get(pc) : undefined;
  }

  /**
   * エンコードする相手の数（人数による上限に使う）。カメラも画面も止めるよう頼まれた相手には送らないので、
   * 数えない（Web と同じ）。
   */
  private encodingPeerCount(): number {
    // まだつながっていない・切れた相手や、送る track のない種類・止めるよう頼まれた種類は数えない。
    // 一時的な disconnected は数える（Web の videoPeerCount と同じ）
    return this.media.videoPeers().filter(({ id, pc, video }) => {
      const state = pc.connectionState;
      return (
        (state === "connected" || state === "disconnected") &&
        VIDEO_SLOTS.some(
          (slot) =>
            video[slot].sender.track &&
            !this.media.videoPausedBy(id, slot) &&
            // 回線の悪化で止めている種類（カメラの paused・audio）もエンコードしていない。送信側に最後に
            // 設定できた段階で見る（止める設定が拒まれたら、送り続けている。Web と同じ）
            sendsVideo(slot, this.applied.get(`${id}:${slot}`) ?? "high"),
        )
      );
    }).length;
  }

  /**
   * つながっている映像の相手がいて、その全員へのカメラの設定が送信停止（`paused`・`audio`）なら true。
   * `summarizeSendLevels` は最も低い段階を返すので、一部の相手にだけ止めているときも `paused` になる。
   * そのときはほかの相手に届いているので、プレビューを出したままにする。
   */
  private cameraReachesNobody(): boolean {
    // 受信側の依頼で止めている相手は、回線のために止めたのではないので数えない
    const peers = this.media
      .videoPeers()
      .filter(
        (p) => p.pc.connectionState === "connected" && !this.media.videoPausedBy(p.id, "camera"),
      );
    if (peers.length === 0) return false;
    return peers.every(({ id }) => {
      const level = this.applied.get(`${id}:camera`);
      return level === "paused" || level === "audio";
    });
  }

  /** 映像タイルを描き直す。相手の状態がオンで、映像の受信トラックがあるときだけ出す（Web と同じ）。 */
  render() {
    if (this.closed) return;
    const wanted: {
      key: string;
      track: MediaStreamTrack;
      label: string;
      screen: boolean;
      self: boolean;
      note: string;
      /** どの相手にも届いていない映像。プレビューを映さず、名前と理由だけを出す（Web と同じ方針） */
      hidden: boolean;
    }[] = [];
    const byId = new Map(this.participants().map((p) => [p.session_id, p]));
    for (const { id, video } of this.media.videoPeers()) {
      const p = byId.get(id);
      if (!p) continue;
      const camera = video.camera.receiver.track;
      const screen = video.screen.receiver.track;
      if (p.is_video_on && camera)
        wanted.push({
          key: `${id}:camera`,
          track: camera,
          label: p.name,
          screen: false,
          self: false,
          note: "",
          hidden: false,
        });
      if (p.is_screen_sharing && screen)
        wanted.push({
          key: `${id}:screen`,
          track: screen,
          label: this.labels.screenOf.replace("{{name}}", () => p.name),
          screen: true,
          self: false,
          note: "",
          hidden: false,
        });
    }
    if (this.camera) {
      const note =
        this.sendLevel === "medium"
          ? this.labels.qualityMedium
          : this.sendLevel === "low"
            ? this.labels.qualityLow
            : this.sendLevel === "pausedAll"
              ? this.labels.qualityPausedAll
              : this.sendLevel === "paused"
                ? this.labels.qualityPaused
                : this.sendLevel === "audio"
                  ? this.labels.qualityAudioOnly
                  : this.sendLevel === "audioSome"
                    ? this.labels.qualityAudioSome
                    : "";
      wanted.push({
        key: "self",
        track: this.camera,
        label: this.labels.you,
        screen: false,
        self: true,
        note,
        hidden: this.cameraReachesNobody(),
      });
    }
    const stage = this.ensureStage();
    // 全画面のタイルが消えた（相手が止めた・退出した）ら、全画面を閉じる
    if (this.fullscreenKey && !wanted.some((w) => w.key === this.fullscreenKey))
      this.setFullscreen(null);
    const full = this.fullscreenKey;
    for (const [key, tile] of this.tiles) {
      if (wanted.some((w) => w.key === key)) continue;
      tile.video.srcObject = null;
      tile.root.remove();
      this.tiles.delete(key);
    }
    // 画面共有を先に、自分のカメラを最後に並べる
    wanted.sort((a, b) => Number(b.screen) - Number(a.screen) || Number(a.self) - Number(b.self));
    const shown = full ? 1 : wanted.length;
    this.shownTiles = shown;
    this.layoutStage();
    for (const w of wanted) {
      let tile = this.tiles.get(w.key);
      if (!tile) {
        tile = this.makeTile(w.key);
        this.tiles.set(w.key, tile);
      }
      stage.appendChild(tile.root);
      const current = tile.video.srcObject as MediaStream | null;
      if (current?.getVideoTracks()[0] !== w.track) {
        tile.video.srcObject = new MediaStream([w.track]);
        void tile.video.play().catch(() => {});
        // 別の映像に替わったら、拡大を引き継がない
        this.applyZoom(tile, ZOOM_RESET);
      }
      const isFull = full === w.key;
      tile.root.style.display = full && !isFull ? "none" : "block";
      tile.root.style.borderRadius = isFull ? "0" : "12px";
      tile.caption.style.bottom = isFull ? `${TARGET_PX + 16}px` : "8px";
      // 拡大の操作（ピンチ・ドラッグ）は全画面のときだけ。小さいタイルでは WebView の既定のままにする
      tile.root.style.touchAction = isFull ? "none" : "auto";
      tile.expanderIcon.setAttribute("d", isFull ? FULLSCREEN_EXIT_ICON : FULLSCREEN_ICON);
      const expanderLabel = isFull ? this.labels.exitFullscreen : this.labels.fullscreen;
      tile.expander.setAttribute("aria-label", expanderLabel);
      tile.expander.title = expanderLabel;
      tile.video.style.objectFit = w.screen ? "contain" : "cover";
      tile.video.style.transform = w.self && this.facing === "user" ? "scaleX(-1)" : "none";
      tile.video.style.visibility = w.hidden ? "hidden" : "visible";
      tile.label.textContent = w.label;
      tile.note.textContent = w.note;
      tile.note.style.display = w.note ? "block" : "none";
      // 自分の映像の右上に、前面・背面の切り替えを置く（カメラが 2 台以上あるときだけ）
      if (w.self && this.switchable && !tile.switcher) tile.switcher = this.makeSwitcher(tile.root);
      if (tile.switcher) tile.switcher.style.display = w.self && this.switchable ? "flex" : "none";
    }
    const fullTile = full ? this.tiles.get(full) : undefined;
    if (fullTile) this.showZoomBar(fullTile);
    else this.zoomBar?.root.remove();
    const summary = `${wanted.filter((w) => !w.self).length}:${this.camera ? 1 : 0}`;
    if (summary !== this.lastTiles) {
      this.lastTiles = summary;
      this.emit("video_tiles", {
        remote: wanted.filter((w) => !w.self).length,
        local: this.camera !== null,
      });
    }
  }

  /**
   * タイルの列数と行数を決める。自分のタイルは左右に 48px のボタン（全画面・カメラ切り替え）を持つので、
   * 1 枚の幅が足りないときは列を減らす。画面の向きが変わったときにも決め直す（stage の大きさを監視する）。
   */
  private layoutStage() {
    const stage = this.stage;
    if (!stage) return;
    const shown = this.shownTiles;
    const full = this.fullscreenKey !== null;
    const fit =
      stage.clientWidth > 0
        ? Math.max(1, Math.floor((stage.clientWidth + 8) / (2 * TARGET_PX + 4 + 8)))
        : 3;
    const columns = Math.min(shown <= 1 ? 1 : shown <= 4 ? 2 : 3, fit);
    const rows = Math.max(1, Math.ceil(shown / columns));
    stage.style.gap = full ? "0" : "8px";
    stage.style.gridTemplateColumns = `repeat(${columns}, minmax(0, 1fr))`;
    // 通常表示では操作ボタンの下に名前一行と上下の余白を確保する。
    const minRow = full ? TARGET_PX : TARGET_PX + 38;
    stage.style.gridTemplateRows = `repeat(${rows}, minmax(${minRow}px, 1fr))`;
  }

  /** 押したら Kotlin に切り替えを頼む（状態の送信と向きの決定は Kotlin が持つ）。 */
  private makeSwitcher(root: HTMLDivElement): HTMLButtonElement {
    const button = iconButton(CAMERA_SWITCH_ICON, this.labels.switchCamera, true, () =>
      this.emit("camera_switch_request", {}),
    );
    Object.assign(button.style, { position: "absolute", top: "0", right: "0" });
    button.addEventListener("pointerdown", (e) => e.stopPropagation());
    root.append(button);
    return button;
  }

  /**
   * タイルを横向きの全画面で開く・閉じる。Kotlin に知らせ、Kotlin が向きと通話画面を切り替える。閉じたら 100% に戻す。
   * Kotlin の戻る操作・画面を離れたときは `video.fullscreen`（`on: false`）で閉じる。
   */
  setFullscreen(key: string | null) {
    if (key === this.fullscreenKey) return;
    const previous = this.fullscreenKey ? this.tiles.get(this.fullscreenKey) : undefined;
    if (previous) this.applyZoom(previous, ZOOM_RESET);
    this.fullscreenKey = key;
    if (key && !this.resizeListener) {
      // 横向きに回ったあとの大きさで、パンをはみ出さない範囲に収め直す
      this.resizeListener = () => {
        const tile = this.fullscreenKey ? this.tiles.get(this.fullscreenKey) : undefined;
        if (tile) this.applyZoom(tile, tile.zoom);
      };
      window.addEventListener("resize", this.resizeListener);
    } else if (!key && this.resizeListener) {
      window.removeEventListener("resize", this.resizeListener);
      this.resizeListener = null;
    }
    this.emit("video_fullscreen", { on: key !== null });
    this.render();
  }

  /** タイルの大きさと、映像の表示寸法（画面共有は contain で余白が出る）。 */
  private metrics(tile: Tile) {
    const width = tile.root.clientWidth;
    const height = tile.root.clientHeight;
    const contain = tile.video.style.objectFit === "contain";
    const content = contain
      ? containSize(width, height, tile.video.videoWidth, tile.video.videoHeight)
      : { width, height };
    return { width, height, content };
  }

  /** ボタン・スライダーで倍率を変える。タイルの中心の下にある映像を動かさない。 */
  private zoomTo(tile: Tile, zoom: number) {
    const m = this.metrics(tile);
    this.applyZoom(tile, zoomAt(tile.zoom, zoom, m.width, m.height, 0, 0, m.content));
  }

  /** 拡大・パンをかける。パンはタイルの今の大きさで、はみ出さない範囲に収める。 */
  private applyZoom(tile: Tile, state: ZoomState) {
    const m = this.metrics(tile);
    const next = clampPan(state, m.width, m.height, m.content);
    tile.zoom = next;
    tile.layer.style.transform =
      next.zoom === 1 ? "none" : `translate(${next.x}px, ${next.y}px) scale(${next.zoom})`;
    if (this.zoomBar && this.fullscreenKey && this.tiles.get(this.fullscreenKey) === tile)
      this.syncZoomBar(tile);
  }

  /** 全画面のタイルの下端の中央に「− ・スライダー・＋」を出す。 */
  private showZoomBar(tile: Tile) {
    if (!this.zoomBar) {
      const root = document.createElement("div");
      Object.assign(root.style, {
        position: "absolute",
        left: "50%",
        bottom: "8px",
        transform: "translateX(-50%)",
        display: "flex",
        alignItems: "center",
        gap: "4px",
        padding: "0 4px",
        borderRadius: `${TARGET_PX / 2}px`,
        background: "rgba(0,0,0,0.55)",
      });
      const current = () => (this.fullscreenKey ? this.tiles.get(this.fullscreenKey) : undefined);
      const minus = iconButton(ZOOM_OUT_ICON, this.labels.zoomOut, false, () => {
        const t = current();
        if (t) this.zoomTo(t, zoomOut(t.zoom.zoom));
      });
      const plus = iconButton(ZOOM_IN_ICON, this.labels.zoomIn, false, () => {
        const t = current();
        if (t) this.zoomTo(t, zoomIn(t.zoom.zoom));
      });
      const slider = document.createElement("input");
      slider.type = "range";
      slider.min = "0";
      slider.max = String(SLIDER_STEPS);
      slider.step = "1";
      slider.setAttribute("aria-label", this.labels.zoom);
      Object.assign(slider.style, {
        width: "min(240px, 40vw)",
        height: `${TARGET_PX}px`,
        margin: "0 4px",
        accentColor: "#fff",
      });
      slider.addEventListener("input", () => {
        const t = current();
        if (t) this.zoomTo(t, sliderToZoom(Number(slider.value) / SLIDER_STEPS));
      });
      root.append(minus, slider, plus);
      // ボタンの上のタップ・ドラッグを、映像のパン・ダブルタップに渡さない
      root.addEventListener("pointerdown", (e) => e.stopPropagation());
      this.zoomBar = { root, slider };
    }
    if (this.zoomBar.root.parentElement !== tile.root) tile.root.append(this.zoomBar.root);
    this.syncZoomBar(tile);
  }

  private syncZoomBar(tile: Tile) {
    if (!this.zoomBar) return;
    const { slider } = this.zoomBar;
    slider.value = String(Math.round(zoomToSlider(tile.zoom.zoom) * SLIDER_STEPS));
    slider.setAttribute("aria-valuetext", `${zoomPercent(tile.zoom.zoom)}%`);
  }

  private makeTile(key: string): Tile {
    const tile = makeTile();
    tile.expander.addEventListener("click", () =>
      this.setFullscreen(this.fullscreenKey === key ? null : key),
    );
    tile.expander.addEventListener("pointerdown", (e) => e.stopPropagation());
    // 共有元のウィンドウの縦横比が変わったら、映像の表示寸法が変わるので、パンを収め直す
    tile.video.addEventListener("resize", () => {
      if (this.fullscreenKey === key) this.applyZoom(tile, tile.zoom);
    });
    this.watchGestures(tile, key);
    return tile;
  }

  /** 全画面のタイルの、ピンチ（拡大）・ドラッグ（パン）・ダブルタップ（100% に戻す）。 */
  private watchGestures(tile: Tile, key: string) {
    const pointers = new Map<number, { x: number; y: number }>();
    let tap: { at: number; x: number; y: number; moved: boolean } | null = null;
    let lastTap: { at: number; x: number; y: number } | null = null;
    const active = () => this.fullscreenKey === key;
    const center = () => {
      const r = tile.root.getBoundingClientRect();
      return {
        x: r.left + r.width / 2,
        y: r.top + r.height / 2,
        w: r.width,
        h: r.height,
        content: this.metrics(tile).content,
      };
    };
    tile.root.addEventListener("pointerdown", (e) => {
      if (!active()) return;
      tile.root.setPointerCapture?.(e.pointerId);
      pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      tap =
        pointers.size === 1 ? { at: e.timeStamp, x: e.clientX, y: e.clientY, moved: false } : null;
    });
    tile.root.addEventListener("pointermove", (e) => {
      const before = pointers.get(e.pointerId);
      if (!active() || !before) return;
      const c = center();
      if (pointers.size >= 2) {
        const [a, b] = [...pointers.entries()].slice(0, 2);
        const other = a![0] === e.pointerId ? b![1] : a![1];
        const prevDist = Math.hypot(before.x - other.x, before.y - other.y);
        const dist = Math.hypot(e.clientX - other.x, e.clientY - other.y);
        const prevMid = { x: (before.x + other.x) / 2, y: (before.y + other.y) / 2 };
        const mid = { x: (e.clientX + other.x) / 2, y: (e.clientY + other.y) / 2 };
        let next = tile.zoom;
        if (prevDist > 0)
          next = zoomAt(
            next,
            (next.zoom * dist) / prevDist,
            c.w,
            c.h,
            prevMid.x - c.x,
            prevMid.y - c.y,
            c.content,
          );
        next = panBy(next, mid.x - prevMid.x, mid.y - prevMid.y, c.w, c.h, c.content);
        this.applyZoom(tile, next);
      } else {
        this.applyZoom(
          tile,
          panBy(tile.zoom, e.clientX - before.x, e.clientY - before.y, c.w, c.h, c.content),
        );
      }
      pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (tap && Math.hypot(e.clientX - tap.x, e.clientY - tap.y) > TAP_SLOP_PX) tap.moved = true;
    });
    const end = (e: PointerEvent) => {
      if (!pointers.delete(e.pointerId)) return;
      if (e.type !== "pointerup" || !active() || !tap || tap.moved || pointers.size > 0) {
        if (pointers.size > 0) tap = null;
        return;
      }
      const near =
        lastTap &&
        e.timeStamp - lastTap.at < DOUBLE_TAP_MS &&
        Math.hypot(e.clientX - lastTap.x, e.clientY - lastTap.y) < TAP_SLOP_PX * 3;
      if (near) {
        this.applyZoom(tile, ZOOM_RESET);
        lastTap = null;
      } else lastTap = { at: e.timeStamp, x: e.clientX, y: e.clientY };
      tap = null;
    };
    tile.root.addEventListener("pointerup", end);
    tile.root.addEventListener("pointercancel", end);
  }

  private ensureStage(): HTMLDivElement {
    if (this.stage) return this.stage;
    // CSP はスタイルの属性を許さないが、スクリプトからの CSSOM の変更は許す
    const body = document.body;
    body.style.margin = "0";
    body.style.background = "transparent";
    body.style.overflow = "hidden";
    const stage = document.createElement("div");
    Object.assign(stage.style, {
      position: "fixed",
      inset: "0",
      display: "grid",
      overflowY: "auto",
      gap: "8px",
      padding: "0",
      boxSizing: "border-box",
    });
    body.appendChild(stage);
    this.stage = stage;
    if (typeof ResizeObserver !== "undefined") {
      this.stageObserver = new ResizeObserver(() => this.layoutStage());
      this.stageObserver.observe(stage);
    }
    return stage;
  }

  close() {
    this.closed = true;
    if (this.resizeListener) window.removeEventListener("resize", this.resizeListener);
    this.resizeListener = null;
    this.fullscreenKey = null;
    this.zoomBar = null;
    this.stageObserver?.disconnect();
    this.stageObserver = null;
    this.stopCamera();
    this.stopQuality();
    for (const tile of this.tiles.values()) {
      tile.video.srcObject = null;
      tile.root.remove();
    }
    this.tiles.clear();
    this.stage?.remove();
    this.stage = null;
    if (this.media.videoEncoder) this.media.videoEncoder = undefined;
  }
}

async function openCamera(facing: CameraFacing, exact: boolean): Promise<MediaStreamTrack> {
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: false,
    video: {
      // 最初は向きを優先するだけ（片側にしかカメラがない端末でも開く）。切り替えでは向きを必須にする
      facingMode: exact ? { exact: facing } : { ideal: facing },
      width: { ideal: CAMERA_CAPTURE.width },
      height: { ideal: CAMERA_CAPTURE.height },
      frameRate: { ideal: CAMERA_CAPTURE.frameRate, max: 30 },
    },
  });
  const track = stream.getVideoTracks()[0];
  if (!track) throw new DOMException("No camera track", "NotFoundError");
  // 向きを報告する端末で、別の向きのカメラが返ったら失敗にする
  const actual = facingOf(track);
  if (exact && actual && actual !== facing) {
    for (const t of stream.getTracks()) t.stop();
    throw new DOMException("Camera facing unavailable", "OverconstrainedError");
  }
  track.contentHint = "motion";
  return track;
}

function makeTile(): Tile {
  const root = document.createElement("div");
  Object.assign(root.style, {
    position: "relative",
    overflow: "hidden",
    borderRadius: "12px",
    background: "#1f1f1f",
    minWidth: "0",
    minHeight: "0",
  });
  const video = document.createElement("video");
  video.autoplay = true;
  video.muted = true;
  video.playsInline = true;
  Object.assign(video.style, { width: "100%", height: "100%", display: "block" });
  // 拡大・パンは映像を包む層にかける（中の video の鏡像はそのまま。タイルの外は root の overflow で切る）
  const layer = document.createElement("div");
  Object.assign(layer.style, { width: "100%", height: "100%", transformOrigin: "50% 50%" });
  layer.append(video);
  const caption = document.createElement("div");
  Object.assign(caption.style, {
    position: "absolute",
    left: "8px",
    right: "8px",
    bottom: "8px",
    display: "flex",
    flexDirection: "column",
    alignItems: "flex-start",
    gap: "4px",
    font: "500 13px/1.3 system-ui, sans-serif",
    color: "#fff",
  });
  const chip = () => {
    const span = document.createElement("span");
    Object.assign(span.style, {
      maxWidth: "100%",
      padding: "2px 8px",
      borderRadius: "8px",
      background: "rgba(0,0,0,0.55)",
      overflow: "hidden",
      textOverflow: "ellipsis",
      whiteSpace: "nowrap",
    });
    return span;
  };
  const note = chip();
  note.style.whiteSpace = "normal";
  const label = chip();
  caption.append(note, label);
  // 押したら全画面で開く・閉じる（AndroidVideo.makeTile が付ける）。左上に置く（右上は自分の映像の切り替え）
  const expander = iconButton(FULLSCREEN_ICON, "", true, () => {});
  Object.assign(expander.style, { position: "absolute", top: "0", left: "0" });
  const expanderIcon = expander.querySelector("path") as SVGPathElement;
  root.append(layer, caption, expander);
  return { root, caption, video, label, note, layer, expander, expanderIcon, zoom: ZOOM_RESET };
}

/**
 * 映像の上に置くアイコンのボタン。押せる範囲は 48px（Android の最小の操作領域）。`circle` なら見た目は 36px の円、
 * そうでなければ背景を付けない（拡大のバーのように、背景をまとめて敷くとき）。
 */
function iconButton(icon: string, label: string, circle: boolean, onClick: () => void) {
  const button = document.createElement("button");
  button.type = "button";
  if (label) {
    button.setAttribute("aria-label", label);
    button.title = label;
  }
  Object.assign(button.style, {
    width: `${TARGET_PX}px`,
    height: `${TARGET_PX}px`,
    flex: "none",
    padding: `${(TARGET_PX - CIRCLE_PX) / 2}px`,
    border: "0",
    background: "transparent",
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    cursor: "pointer",
    WebkitTapHighlightColor: "transparent",
  });
  const face = document.createElement("span");
  Object.assign(face.style, {
    width: `${CIRCLE_PX}px`,
    height: `${CIRCLE_PX}px`,
    borderRadius: "50%",
    background: circle ? "rgba(0,0,0,0.55)" : "transparent",
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
  });
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("width", "20");
  svg.setAttribute("height", "20");
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
  path.setAttribute("fill", "#fff");
  path.setAttribute("d", icon);
  svg.append(path);
  face.append(svg);
  button.append(face);
  button.addEventListener("click", onClick);
  return button;
}

/** トラックが報告するカメラの向き。報告しない端末・前後以外（外付けなど）は undefined。 */
function facingOf(track: MediaStreamTrack): CameraFacing | undefined {
  const mode = track.getSettings().facingMode;
  return mode === "user" || mode === "environment" ? mode : undefined;
}
