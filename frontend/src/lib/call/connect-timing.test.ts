import { describe, expect, it } from "vite-plus/test";
import { CallConnectTimer, toCandidateType, type CallConnectReport } from "./connect-timing";

function setup() {
  let now = 0;
  const sent: CallConnectReport[] = [];
  const timer = new CallConnectTimer(
    (r) => sent.push(r),
    () => now,
  );
  return { timer, sent, at: (t: number) => (now = t) };
}

describe("CallConnectTimer", () => {
  it("入室・マイク・room_state・接続の時間を 1 回だけ送る", async () => {
    const { timer, sent, at } = setup();
    at(1000);
    timer.start();
    at(1300);
    timer.media();
    at(1500);
    timer.roomState(2, "mesh");
    at(3500);
    timer.connected(() => Promise.resolve("relay"));
    timer.connected(() => Promise.resolve("host"));
    timer.failed();
    timer.abandon();
    await new Promise((r) => setTimeout(r, 0));
    expect(sent).toEqual([
      {
        mode: "mesh",
        outcome: "connected",
        mediaMs: 300,
        roomStateMs: 500,
        connectedMs: 2000,
        peers: 2,
        candidateType: "relay",
      },
    ]);
  });

  it("経路の種類が取れなくても、つながった時刻で送る", async () => {
    const { timer, sent, at } = setup();
    timer.start();
    timer.roomState(1, "mesh");
    at(800);
    timer.connected(() => Promise.reject(new Error("closed")));
    at(5000);
    await new Promise((r) => setTimeout(r, 0));
    expect(sent[0]).toMatchObject({
      outcome: "connected",
      connectedMs: 800,
      candidateType: "unknown",
    });
  });

  it("自分しかいない部屋・SFU の部屋・room_state の前の退出は送らない", () => {
    const { timer, sent } = setup();
    timer.start();
    timer.roomState(0, "mesh");
    timer.connected(() => Promise.resolve("host"));
    timer.start();
    timer.roomState(5, "sfu");
    timer.failed();
    timer.start();
    timer.abandon();
    expect(sent).toEqual([]);
  });

  it("つながる前の失敗と退出を、それぞれ 1 回送る", () => {
    const { timer, sent, at } = setup();
    timer.start();
    at(200);
    timer.roomState(1, "mesh");
    at(9000);
    timer.failed();
    timer.abandon();
    timer.start();
    at(9100);
    timer.roomState(3, "mesh");
    timer.abandon();
    expect(sent.map((r) => [r.outcome, r.connectedMs, r.mediaMs])).toEqual([
      ["failed", undefined, undefined],
      ["abandoned", undefined, undefined],
    ]);
  });

  it("応答の操作の時刻から測る", async () => {
    const { timer, sent, at } = setup();
    at(3000);
    timer.start(1000);
    at(3500);
    timer.roomState(1, "mesh");
    at(4000);
    timer.connected(() => Promise.resolve("host"));
    await new Promise((r) => setTimeout(r, 0));
    expect(sent[0]).toMatchObject({ roomStateMs: 2500, connectedMs: 500 });
  });

  it("room_state の前に抜けたら、送らずに終える（あとから room_state が来ても送らない）", () => {
    const { timer, sent } = setup();
    timer.start();
    timer.abandon();
    timer.roomState(1, "mesh");
    timer.abandon();
    timer.failed();
    expect(sent).toEqual([]);
  });

  it("つながる前に SFU に移ったら送らず、経路の種類も取りに行かない", async () => {
    const { timer, sent } = setup();
    let fetched = 0;
    timer.start();
    timer.roomState(2, "mesh");
    timer.cancel();
    timer.connected(() => {
      fetched += 1;
      return Promise.resolve("host");
    });
    timer.abandon();
    await new Promise((r) => setTimeout(r, 0));
    expect(sent).toEqual([]);
    expect(fetched).toBe(0);
  });

  it("知らない candidate の種類は unknown にする", () => {
    expect(toCandidateType("srflx")).toBe("srflx");
    expect(toCandidateType("10.0.0.1")).toBe("unknown");
    expect(toCandidateType(null)).toBe("unknown");
  });
});
