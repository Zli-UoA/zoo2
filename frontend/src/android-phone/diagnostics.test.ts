import { expect, it } from "vite-plus/test";
import { iceServerKinds } from "./diagnostics";

it("includes only ICE server kinds in peer_stats, without URLs or credentials", () => {
  expect(
    iceServerKinds([
      { urls: "turns:turn.example:443?transport=tcp", username: "u", credential: "c" },
      { urls: ["stun:stun.example:3478", "turn:turn.example:3478?transport=udp"] },
      { urls: "https://not-ice.example" },
    ]),
  ).toEqual(["stun", "turn", "turns"]);
});
