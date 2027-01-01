import { expect, test } from "nsh/test";
import {
  QR_CAMERA_HTML,
  decodeQrCameraFrame,
  parseQrScannerEvent,
} from "./qrScanner";

test("parses camera scanner messages and validates frames", () => {
  expect(parseQrScannerEvent('{"source":"zoo-qr","type":"ready"}')).toEqual({
    type: "ready",
  });
  expect(
    parseQrScannerEvent('{"source":"zoo-qr","type":"error","code":"denied"}'),
  ).toEqual({ type: "error", code: "denied" });
  expect(
    parseQrScannerEvent('{"source":"zoo-qr","type":"error","code":"other"}'),
  ).toEqual({ type: "error", code: "failed" });
  const frame = parseQrScannerEvent(
    '{"source":"zoo-qr","type":"frame","data":"AQID"}',
  );
  expect(frame?.type).toBe("frame");
  if (frame?.type === "frame") {
    expect([...frame.image]).toEqual([1, 2, 3]);
  }
  expect(parseQrScannerEvent('{"source":"other","type":"ready"}')).toBeNull();
  expect(
    parseQrScannerEvent('{"source":"zoo-qr","type":"frame","data":"%%%"}'),
  ).toBeNull();
  expect(
    parseQrScannerEvent('{"source":"zoo-qr","type":"frame","data":""}'),
  ).toBeNull();
  expect(parseQrScannerEvent("not json")).toBeNull();
});

test("camera scanner page requests the rear camera and stops tracks", () => {
  expect(QR_CAMERA_HTML).toContain('facingMode: { ideal: "environment" }');
  expect(QR_CAMERA_HTML).toContain("audio: false");
  expect(QR_CAMERA_HTML).toContain("mediaDevices.getUserMedia");
  expect(QR_CAMERA_HTML).toContain('post({ type: "ready" })');
  expect(QR_CAMERA_HTML).toContain('canvas.toDataURL("image/jpeg"');
  expect(QR_CAMERA_HTML).toContain("track.stop()");
  expect(QR_CAMERA_HTML).toContain('message.source === "zoo-app" && message.type === "stop"');
  expect(QR_CAMERA_HTML).toContain('window.addEventListener("pagehide", stop)');
});


test("decodes browser camera frames and rejects malformed base64", () => {
  expect([...(decodeQrCameraFrame("AQID") ?? [])]).toEqual([1, 2, 3]);
  expect(decodeQrCameraFrame("")).toBeNull();
  expect(decodeQrCameraFrame("%%%")).toBeNull();
  expect(decodeQrCameraFrame("AQI")).toBeNull();
  expect(decodeQrCameraFrame("A".repeat(1_500_001))).toBeNull();
});
