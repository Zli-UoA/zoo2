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
  };
}

/** 切り替えボタンのアイコン（Android の UiIcon.CameraSwitch と同じ Material Icons の cameraswitch）。 */
const CAMERA_SWITCH_ICON =
  "M16 7h-1l-1-1h-4L9 7H8c-1.1 0-2 .9-2 2v6c0 1.1.9 2 2 2h8c1.1 0 2-.9 2-2V9c0-1.1-.9-2-2-2zm0 8H8V9h1.83l1-1h2.34l1 1H16v6zM12 14c1.1 0 2-.9 2-2s-.9-2-2-2-2 .9-2 2 .9 2 2 2zM8.57.51l4.48 4.48V2.04c4.72.47 8.48 4.23 8.95 8.95h2C23.34 3.02 15.49-1.59 8.57.51zM10.95 21.96C6.23 21.49 2.47 17.73 2 13.01H0c.66 7.97 8.51 12.58 15.43 10.48l-4.48-4.48v2.95z";

/** CPU が足りないと見たら、この間は全員の送信を抑えたままにする（Web と同じ）。 */
const CPU_HOLD_MS = 30_000;

interface Tile {
  root: HTMLDivElement;
  video: HTMLVideoElement;
  label: HTMLSpanElement;
  note: HTMLSpanElement;
  /** 自分の映像だけに付ける、前面・背面の切り替えボタン。 */
  switcher?: HTMLButtonElement;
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
    for (const [key, tile] of this.tiles) {
      if (wanted.some((w) => w.key === key)) continue;
      tile.video.srcObject = null;
      tile.root.remove();
      this.tiles.delete(key);
    }
    // 画面共有を先に、自分のカメラを最後に並べる
    wanted.sort((a, b) => Number(b.screen) - Number(a.screen) || Number(a.self) - Number(b.self));
    const columns = wanted.length <= 1 ? 1 : wanted.length <= 4 ? 2 : 3;
    const rows = Math.max(1, Math.ceil(wanted.length / columns));
    stage.style.gridTemplateColumns = `repeat(${columns}, minmax(0, 1fr))`;
    stage.style.gridTemplateRows = `repeat(${rows}, minmax(0, 1fr))`;
    for (const w of wanted) {
      let tile = this.tiles.get(w.key);
      if (!tile) {
        tile = makeTile();
        this.tiles.set(w.key, tile);
      }
      stage.appendChild(tile.root);
      const current = tile.video.srcObject as MediaStream | null;
      if (current?.getVideoTracks()[0] !== w.track) {
        tile.video.srcObject = new MediaStream([w.track]);
        void tile.video.play().catch(() => {});
      }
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
    const summary = `${wanted.filter((w) => !w.self).length}:${this.camera ? 1 : 0}`;
    if (summary !== this.lastTiles) {
      this.lastTiles = summary;
      this.emit("video_tiles", {
        remote: wanted.filter((w) => !w.self).length,
        local: this.camera !== null,
      });
    }
  }

  /** 押したら Kotlin に切り替えを頼む（状態の送信と向きの決定は Kotlin が持つ）。 */
  private makeSwitcher(root: HTMLDivElement): HTMLButtonElement {
    const button = document.createElement("button");
    button.type = "button";
    button.setAttribute("aria-label", this.labels.switchCamera);
    button.title = this.labels.switchCamera;
    // 押せる範囲は 48px（Android の最小の操作領域）、見た目の円は 36px
    Object.assign(button.style, {
      position: "absolute",
      top: "0",
      right: "0",
      width: "48px",
      height: "48px",
      padding: "6px",
      border: "0",
      background: "transparent",
      display: "flex",
      alignItems: "center",
      justifyContent: "center",
      cursor: "pointer",
      WebkitTapHighlightColor: "transparent",
    });
    const circle = document.createElement("span");
    Object.assign(circle.style, {
      width: "36px",
      height: "36px",
      borderRadius: "50%",
      background: "rgba(0,0,0,0.55)",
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
    path.setAttribute("d", CAMERA_SWITCH_ICON);
    svg.append(path);
    circle.append(svg);
    button.append(circle);
    button.addEventListener("click", () => this.emit("camera_switch_request", {}));
    root.append(button);
    return button;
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
      gap: "8px",
      padding: "0",
      boxSizing: "border-box",
    });
    body.appendChild(stage);
    this.stage = stage;
    return stage;
  }

  close() {
    this.closed = true;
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
  root.append(video, caption);
  return { root, video, label, note };
}

/** トラックが報告するカメラの向き。報告しない端末・前後以外（外付けなど）は undefined。 */
function facingOf(track: MediaStreamTrack): CameraFacing | undefined {
  const mode = track.getSettings().facingMode;
  return mode === "user" || mode === "environment" ? mode : undefined;
}
