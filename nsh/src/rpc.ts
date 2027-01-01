import type { NotificationKeyword } from "./types";

// Connect unary binary (application/proto) for zoo.keywords.v1.KeywordService.
// The messages are tiny, so encode/decode the few fields directly instead of
// pulling a protobuf runtime into the app bundle.

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function pushVarint(out: number[], value: number) {
  let remaining = value;
  while (remaining >= 0x80) {
    out.push((remaining % 0x80) | 0x80);
    remaining = Math.floor(remaining / 0x80);
  }
  out.push(remaining);
}

function encodeStringField(field: number, value: string, out: number[]) {
  const bytes = encoder.encode(value);
  pushVarint(out, (field << 3) | 2);
  pushVarint(out, bytes.length);
  for (const byte of bytes) out.push(byte);
}

function encodeKeywordMessage(keyword: NotificationKeyword, out: number[]) {
  encodeStringField(1, keyword.keyword, out);
  if (keyword.in_app_only) {
    pushVarint(out, (2 << 3) | 0);
    pushVarint(out, 1);
  }
}

function encodeMessageField(field: number, message: number[], out: number[]) {
  pushVarint(out, (field << 3) | 2);
  pushVarint(out, message.length);
  for (const byte of message) out.push(byte);
}

export function encodeGetNotificationKeywordsRequest(): Uint8Array {
  return new Uint8Array();
}

export function encodeAddNotificationKeyword(
  keyword: NotificationKeyword,
): Uint8Array {
  const message: number[] = [];
  encodeKeywordMessage(keyword, message);
  const out: number[] = [];
  encodeMessageField(1, message, out);
  return new Uint8Array(out);
}

export function encodeRemoveNotificationKeyword(keyword: string): Uint8Array {
  const out: number[] = [];
  encodeStringField(2, keyword, out);
  return new Uint8Array(out);
}

export function encodeSetNotificationKeywordDelivery(
  keyword: NotificationKeyword,
): Uint8Array {
  const message: number[] = [];
  encodeKeywordMessage(keyword, message);
  const out: number[] = [];
  encodeMessageField(3, message, out);
  return new Uint8Array(out);
}

function readVarint(bytes: Uint8Array, start: number): [number, number] {
  let result = 0;
  let multiplier = 1;
  let offset = start;
  for (let i = 0; i < 10 && offset < bytes.length; i++) {
    const byte = bytes[offset++];
    result += (byte & 0x7f) * multiplier;
    if ((byte & 0x80) === 0) return [result, offset];
    multiplier *= 128;
  }
  throw new Error("Malformed protobuf varint");
}

function skipField(bytes: Uint8Array, offset: number, wireType: number): number {
  if (wireType === 0) {
    return readVarint(bytes, offset)[1];
  }
  if (wireType === 1) return offset + 8;
  if (wireType === 2) {
    const [length, next] = readVarint(bytes, offset);
    return next + length;
  }
  if (wireType === 5) return offset + 4;
  throw new Error(`Unsupported protobuf wire type ${wireType}`);
}

function decodeKeywordMessage(bytes: Uint8Array): NotificationKeyword {
  const keyword: NotificationKeyword = { keyword: "", in_app_only: false };
  let offset = 0;
  while (offset < bytes.length) {
    const [tag, next] = readVarint(bytes, offset);
    offset = next;
    const field = Math.floor(tag / 8);
    const wireType = tag & 7;
    if (field === 1 && wireType === 2) {
      const [length, start] = readVarint(bytes, offset);
      const end = start + length;
      if (end > bytes.length) throw new Error("Truncated protobuf string");
      keyword.keyword = decoder.decode(bytes.subarray(start, end));
      offset = end;
    } else if (field === 2 && wireType === 0) {
      const [value, end] = readVarint(bytes, offset);
      keyword.in_app_only = value !== 0;
      offset = end;
    } else {
      offset = skipField(bytes, offset, wireType);
    }
    if (offset > bytes.length) throw new Error("Truncated protobuf message");
  }
  return keyword;
}

export function decodeNotificationKeywordsResponse(
  bytes: Uint8Array,
): NotificationKeyword[] {
  const keywords: NotificationKeyword[] = [];
  let offset = 0;
  while (offset < bytes.length) {
    const [tag, next] = readVarint(bytes, offset);
    offset = next;
    const field = Math.floor(tag / 8);
    const wireType = tag & 7;
    if (field === 1 && wireType === 2) {
      const [length, start] = readVarint(bytes, offset);
      const end = start + length;
      if (end > bytes.length) throw new Error("Truncated protobuf field");
      keywords.push(decodeKeywordMessage(bytes.subarray(start, end)));
      offset = end;
    } else {
      offset = skipField(bytes, offset, wireType);
    }
    if (offset > bytes.length) throw new Error("Truncated protobuf message");
  }
  return keywords;
}
