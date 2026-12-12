import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";

import {
  assessQuality,
  formatKbps,
  formatMs,
  formatPercent,
  formatVideoSize,
  type CallDiagnostics,
  type QualityLevel,
  type SendDiagnostics,
  type SentVideoDiagnostics,
} from "../../lib/call/call-diagnostics";
import { useCall } from "../../lib/call/call-context";
import type { SendReason } from "../../lib/call/media-quality";

const qualityClass: Record<QualityLevel, string> = {
  good: "bg-emerald-500",
  fair: "bg-amber-500",
  poor: "bg-destructive",
  unknown: "bg-muted-foreground/40",
};

function Row({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-baseline justify-between gap-3 text-xs">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="min-w-0 truncate text-right font-medium">{value}</dd>
    </div>
  );
}

/**
 * 送信の値と、その下に、下げている様子（複数あれば行を分ける）。様子は行の幅いっぱいに出し、
 * 「（帯域）」のような短い語の途中で折り返さないようにする。
 */
function SendRow({ label, value, notes }: { label: string; value: string; notes: string[] }) {
  return (
    <div className="flex flex-wrap items-baseline justify-between gap-x-3 text-xs">
      <dt className="shrink-0 text-muted-foreground">{label}</dt>
      <dd className="min-w-0 truncate text-right font-medium">{value}</dd>
      <dd className="basis-full text-right text-pretty text-muted-foreground">
        {notes.map((note) => (
          <span key={note} className="block">
            {note}
          </span>
        ))}
      </dd>
    </div>
  );
}

/** 自分からこの相手への送信を、回線・人数・CPU に合わせてどれだけ下げているか。 */
function SendRows({ sending }: { sending: SendDiagnostics }) {
  const { t } = useTranslation();
  // 翻訳キーは x18n が確かめられるよう、すべて直書きする
  const reasonLabel = (r: SendReason) =>
    r === "link"
      ? t("call.diagReasonLink")
      : r === "crowd"
        ? t("call.diagReasonCrowd")
        : r === "cpu"
          ? t("call.diagReasonCpu")
          : t("call.diagReasonBudget");
  const limitationLabel = (l: NonNullable<SentVideoDiagnostics["limitation"]>) =>
    l === "bandwidth"
      ? t("call.diagReasonBandwidth")
      : l === "cpu"
        ? t("call.diagReasonCpu")
        : t("call.diagReasonOther");
  const slotLabel = (slot: SentVideoDiagnostics["slot"]) =>
    slot === "camera"
      ? t("call.diagSendCamera")
      : slot === "screen"
        ? t("call.diagSendScreen")
        : t("call.diagSendVideo");
  const notesOf = (v: SentVideoDiagnostics): string[] => {
    // 受信側の依頼（表示していない・受信の不調）で止めている。理由は依頼からは分からない
    if (v.pausedByReceiver) return [t("call.diagSendRequested")];
    const notes: string[] = [];
    // 予算で段階の中の刻みだけ下げたとき（解像度は `high` のまま）も、下げていることと理由を出す
    const trimmed = v.level === "high" && v.reasons.includes("budget");
    if ((v.level !== null && v.level !== "high") || trimmed) {
      const note = trimmed
        ? t("call.diagSendTrimmed")
        : v.level === "audio"
          ? t("call.diagSendAudioOnly")
          : v.level === "paused"
            ? t(v.slot === "screen" ? "call.diagSendScreenPaused" : "call.diagSendPaused")
            : t(v.level === "low" ? "call.diagSendLow" : "call.diagSendMedium");
      const reasons = v.reasons.map((r) => reasonLabel(r)).join(t("call.diagReasonJoin"));
      notes.push(reasons ? t("call.diagSendBecause", { note, reasons }) : note);
    }
    // アプリの上限に加えて、ブラウザー自身も下げていれば並べて出す
    if (v.limitation)
      notes.push(t("call.diagSendBrowser", { reason: limitationLabel(v.limitation) }));
    return notes.length > 0 ? notes : [t("call.diagSendNormal")];
  };
  return (
    <>
      {/* 音声の上限は、相手ごとに調整するメッシュでだけ（映像の有無にかかわらず）出す */}
      {sending.mode === "mesh" ? (
        <Row
          label={t("call.diagSendAudio")}
          value={
            sending.audioCapBps === null
              ? t("call.diagSendNormal")
              : t("call.diagSendAudioCapped", { kbps: Math.round(sending.audioCapBps / 1000) })
          }
        />
      ) : null}
      {sending.video.map((v, i) => (
        <SendRow
          key={v.slot ?? i}
          label={slotLabel(v.slot)}
          value={formatVideoSize(v)}
          notes={notesOf(v)}
        />
      ))}
    </>
  );
}

/** 開いている間だけ 2 秒ごとに診断情報を取得する。 */
export function CallStatusPanel() {
  const { t } = useTranslation();
  const { getCallDiagnostics, participants } = useCall();
  const [diag, setDiag] = useState<CallDiagnostics | null>(null);

  useEffect(() => {
    let active = true;
    const tick = () => {
      void getCallDiagnostics().then((d) => {
        if (active) setDiag(d);
      });
    };
    tick();
    const id = window.setInterval(tick, 2000);
    return () => {
      active = false;
      window.clearInterval(id);
    };
  }, [getCallDiagnostics]);

  if (!diag) return null;
  const nameOf = (userId: string) =>
    participants.find((p) => p.user_id === userId)?.display_name ?? userId;
  const yn = (v: boolean) => (v ? t("call.diagYes") : t("call.diagNo"));
  const heartbeat = diag.lastHeartbeatOkAt
    ? `${Math.max(0, Math.round((diag.collectedAt - diag.lastHeartbeatOkAt) / 1000))}s`
    : "-";

  return (
    <div className="space-y-4">
      <section className="space-y-1.5">
        <h3 className="text-xs font-semibold">{t("call.diagMe")}</h3>
        <dl className="space-y-1">
          <Row label={t("call.diagState")} value={diag.connectionState} />
          <Row label={t("call.diagMuted")} value={yn(diag.isMuted)} />
          <Row
            label={t("call.diagMicTrack")}
            value={[diag.micLabel, diag.micTrackState].filter(Boolean).join(" / ") || "-"}
          />
        </dl>
      </section>
      <section className="space-y-1.5">
        <h3 className="text-xs font-semibold">{t("call.diagServer")}</h3>
        <dl className="space-y-1">
          <Row
            label={t("call.diagServerConn")}
            value={diag.sseConnected ? t("call.diagConnected") : t("call.diagDisconnected")}
          />
          <Row label={t("call.diagHeartbeat")} value={heartbeat} />
          <Row label={t("call.diagHeartbeatFailures")} value={String(diag.heartbeatFailures)} />
          <Row
            label={t("call.diagIce")}
            value={diag.iceServerKinds.map((k) => k.toUpperCase()).join(", ") || "-"}
          />
        </dl>
      </section>
      <section className="space-y-2">
        <h3 className="text-xs font-semibold">{t("call.diagPeers")}</h3>
        {diag.peers.length === 0 ? (
          <p className="text-xs text-muted-foreground">{t("call.diagNoPeers")}</p>
        ) : (
          diag.peers.map((p) => {
            const q = assessQuality(p);
            return (
              <div key={p.sessionId} className="space-y-1 rounded-md border p-2">
                <div className="flex items-center gap-2 text-xs font-medium">
                  <span
                    aria-hidden="true"
                    className={`size-2 shrink-0 rounded-full ${qualityClass[q]}`}
                  />
                  <span className="min-w-0 truncate">{nameOf(p.userId)}</span>
                  <span className="ml-auto text-muted-foreground">
                    {t(
                      `call.quality${q[0].toUpperCase()}${q.slice(1)}` as
                        | "call.qualityGood"
                        | "call.qualityFair"
                        | "call.qualityPoor"
                        | "call.qualityUnknown",
                    )}
                  </span>
                </div>
                <dl className="space-y-0.5">
                  <Row
                    label={t("call.diagState")}
                    value={`${p.connectionState} / ${p.iceConnectionState}`}
                  />
                  <Row label={t("call.diagRoute")} value={p.candidateType ?? "-"} />
                  <Row label={t("call.diagRtt")} value={formatMs(p.rttMs)} />
                  <Row label={t("call.diagLoss")} value={formatPercent(p.lossRatio)} />
                  <Row label={t("call.diagJitter")} value={formatMs(p.jitterMs)} />
                  <Row label={t("call.diagInbound")} value={formatKbps(p.inboundKbps)} />
                  <Row label={t("call.diagOutbound")} value={formatKbps(p.outboundKbps)} />
                  {p.sending ? <SendRows sending={p.sending} /> : null}
                </dl>
              </div>
            );
          })
        )}
      </section>
    </div>
  );
}
