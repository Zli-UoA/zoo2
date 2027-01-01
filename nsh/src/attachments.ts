import type { EncryptedAttachmentInfo } from "./types";

/** `zoo_crypto::ENCRYPTED_ATTACHMENT_FILE_NAME`。暗号化チャンネルの presign に渡すファイル名。 */
export const ENCRYPTED_ATTACHMENT_FILE_NAME = "encrypted.bin";
/** `zoo_crypto::ENCRYPTED_ATTACHMENT_CONTENT_TYPE`。presign と S3 へのアップロードに使う Content-Type。 */
export const ENCRYPTED_ATTACHMENT_CONTENT_TYPE = "application/octet-stream";
export const MAX_ATTACHMENT_FILE_SIZE = 50 * 1024 * 1024;
export const MAX_ATTACHMENTS_PER_MESSAGE = 10;
export const MAX_ENCRYPTED_ATTACHMENT_CACHE_BYTES = 64 * 1024 * 1024;
export const MAX_ENCRYPTED_ATTACHMENT_CACHE_ENTRIES = 100;
export const MAX_TEXT_PREVIEW_BYTES = 64 * 1024;
export const MAX_PDF_PREVIEW_BYTES = 12 * 1024 * 1024;

const DISALLOWED_UPLOAD_TYPES = new Set([
  "application/x-msdownload",
  "application/x-executable",
  "application/x-dosexec",
  "application/x-msdos-program",
  "application/x-sharedlib",
  "application/x-batch",
  "application/x-sh",
]);

const DISALLOWED_UPLOAD_EXTENSIONS = new Set([
  "exe",
  "com",
  "scr",
  "msi",
  "dll",
  "so",
  "dylib",
  "bat",
  "cmd",
  "sh",
]);

const EXTENSION_TO_CONTENT_TYPE: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  avif: "image/avif",
  eml: "message/rfc822",
  msg: "application/vnd.ms-outlook",
  odt: "application/vnd.oasis.opendocument.text",
  ods: "application/vnd.oasis.opendocument.spreadsheet",
  odp: "application/vnd.oasis.opendocument.presentation",
  yaml: "text/yaml",
  yml: "text/yaml",
  ics: "text/calendar",
  vcf: "text/vcard",
  pdf: "application/pdf",
  txt: "text/plain",
  md: "text/markdown",
  csv: "text/csv",
  json: "application/json",
  xml: "application/xml",
  zip: "application/zip",
  gz: "application/gzip",
  tar: "application/x-tar",
  "7z": "application/x-7z-compressed",
  rar: "application/vnd.rar",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xls: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ppt: "application/vnd.ms-powerpoint",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  mp3: "audio/mpeg",
  m4a: "audio/mp4",
  aac: "audio/aac",
  wav: "audio/wav",
  ogg: "audio/ogg",
  oga: "audio/ogg",
  flac: "audio/flac",
  opus: "audio/ogg",
  mp4: "video/mp4",
  m4v: "video/mp4",
  webm: "video/webm",
  ogv: "video/ogg",
  mov: "video/quicktime",
};

const CONTENT_TYPE_TO_EXTENSION: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
  "image/avif": "avif",
  "application/pdf": "pdf",
  "text/plain": "txt",
  "text/markdown": "md",
  "text/csv": "csv",
  "application/json": "json",
  "application/xml": "xml",
  "application/zip": "zip",
  "application/gzip": "gz",
  "application/x-tar": "tar",
  "application/x-7z-compressed": "7z",
  "application/vnd.rar": "rar",
  "application/msword": "doc",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
  "application/vnd.ms-excel": "xls",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx",
  "application/vnd.ms-powerpoint": "ppt",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": "pptx",
  "audio/mpeg": "mp3",
  "audio/mp4": "m4a",
  "audio/wav": "wav",
  "audio/ogg": "ogg",
  "audio/flac": "flac",
  "video/mp4": "mp4",
  "video/webm": "webm",
  "video/quicktime": "mov",
};

const SUPPORTED_IMAGE_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
  "image/avif",
]);

const VIDEO_PREVIEW_TYPES = new Set([
  "video/mp4",
  "video/webm",
  "video/ogg",
  "video/quicktime",
]);

const AUDIO_PREVIEW_TYPES = new Set([
  "audio/mpeg",
  "audio/mp4",
  "audio/wav",
  "audio/x-wav",
  "audio/ogg",
  "audio/webm",
  "audio/flac",
  "audio/aac",
]);

export type MediaPreviewKind = "image" | "video" | "audio" | "pdf" | null;

/** アプリ内でプレビューできる種類か（画像・動画・音声・PDF）。 */
export function mediaPreviewKind(
  contentType: string,
  name = "",
): MediaPreviewKind {
  let mime = baseMime(contentType);
  if (
    mime === "" ||
    mime === "application/octet-stream" ||
    mime === "binary/octet-stream"
  ) {
    mime = EXTENSION_TO_CONTENT_TYPE[fileExtension(name)] ?? "";
  }
  if (SUPPORTED_IMAGE_TYPES.has(mime)) return "image";
  if (VIDEO_PREVIEW_TYPES.has(mime)) return "video";
  if (AUDIO_PREVIEW_TYPES.has(mime)) return "audio";
  if (mime === "application/pdf") return "pdf";
  return null;
}

const TEXT_APPLICATION_TYPES = new Set([
  "application/json",
  "application/xml",
  "application/javascript",
  "application/x-javascript",
  "application/yaml",
  "application/x-yaml",
  "application/toml",
  "message/rfc822",
]);

const TEXT_EXTENSIONS = new Set([
  "txt",
  "md",
  "csv",
  "json",
  "xml",
  "yaml",
  "yml",
  "toml",
  "ini",
  "log",
  "ics",
  "vcf",
  "eml",
  "js",
  "mjs",
  "cjs",
  "ts",
  "tsx",
  "jsx",
  "css",
  "html",
  "htm",
  "sql",
  "py",
  "rs",
  "kt",
  "kts",
  "go",
  "java",
  "c",
  "h",
  "cc",
  "cpp",
  "hpp",
  "cs",
  "rb",
  "php",
  "lua",
  "scala",
  "dart",
  "zig",
  "nix",
  "sh",
  "conf",
  "cfg",
  "properties",
]);

/** 表示や保存の向きを変える双方向の制御文字（U+202E などで拡張子を偽装させない）。 */
const BIDI_CONTROLS = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/g;

export function replaceBidiControls(value: string): string {
  return value.replace(BIDI_CONTROLS, "_");
}

/** 受信した添付名の双方向の制御文字と制御文字を `_` に置き換える。 */
export function sanitizeAttachmentName(value: string): string {
  return replaceBidiControls(value.replace(CONTROL_CHARS, "_"));
}

function baseMime(value: string): string {
  return value.split(";")[0]?.trim().toLowerCase() ?? "";
}

/** 末尾の空白とピリオド（Windows が無視する）と双方向の制御文字を除いた名前。 */
function normalizedNameForRules(name: string): string {
  const stripped = name.replace(BIDI_CONTROLS, "").replace(CONTROL_CHARS, "");
  let end = stripped.length;
  while (end > 0 && /[\s.]/.test(stripped[end - 1])) end -= 1;
  return stripped.slice(0, end);
}

function fileExtension(name: string): string {
  const normalized = normalizedNameForRules(name);
  const dot = normalized.lastIndexOf(".");
  return (dot >= 0 ? normalized.slice(dot + 1) : normalized).toLowerCase();
}

/** 平文の添付と同じ規則で MIME を決める。危険な種類は null。 */
export function resolveAttachmentContentType(file: {
  name: string;
  type: string;
}): string | null {
  const extension = fileExtension(file.name);
  if (DISALLOWED_UPLOAD_EXTENSIONS.has(extension)) return null;
  const inferred = EXTENSION_TO_CONTENT_TYPE[extension];
  const declared = baseMime(file.type);
  if (
    declared === "application/octet-stream" ||
    declared === "binary/octet-stream" ||
    declared.length > 128 ||
    !/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/.test(declared)
  ) {
    return inferred ?? ENCRYPTED_ATTACHMENT_CONTENT_TYPE;
  }
  return DISALLOWED_UPLOAD_TYPES.has(declared) ? null : declared;
}

/** アップロード・受信で開かせない種類か。 */
export function isBlockedAttachment(file: { name: string; type: string }): boolean {
  return resolveAttachmentContentType(file) === null;
}

function contentTypeExtension(contentType: string): string {
  const known = CONTENT_TYPE_TO_EXTENSION[baseMime(contentType)];
  if (known) return known;
  const subtype = baseMime(contentType).split("/")[1] ?? "";
  return subtype.replace(/[^a-z0-9]+/g, "").slice(0, 12) || "bin";
}

/** 平文の添付と同じく、ファイル名から制御文字を除き、拡張子を補い、255 文字に収める。 */
export function attachmentFileName(file: { name: string }, contentType: string): string {
  const cleaned = Array.from(file.name)
    .map((char) => {
      const code = char.codePointAt(0) ?? 0;
      return code < 32 || code === 127 ? "_" : char;
    })
    .join("")
    .trim();
  const extension = contentTypeExtension(contentType);
  if (cleaned) {
    const truncated = Array.from(cleaned).slice(0, 255).join("");
    if (/\.[^./\\]+$/.test(truncated)) return truncated;
    return `${Array.from(truncated)
      .slice(0, 254 - extension.length)
      .join("")}.${extension}`;
  }
  const suffix = Math.random().toString(36).slice(2, 8);
  return `attachment-${Date.now()}-${suffix}.${extension}`;
}

export interface ReceivedAttachmentView {
  name: string;
  mimetype: string;
  blocked: boolean;
}

/**
 * 受け取った暗号化添付の表示用の名前と MIME。
 *
 * サーバーは名前と MIME を見られないので、平文の添付ならサーバーが拒否する種類は
 * 受信側で開かせない（`blocked`）。名前の双方向の制御文字と制御文字は `_` に置き換える。
 */
export function receivedAttachmentView(
  info: Pick<EncryptedAttachmentInfo, "name" | "mimetype">,
): ReceivedAttachmentView {
  const name = sanitizeAttachmentName(info.name);
  const mimetype = resolveAttachmentContentType({ name: info.name, type: info.mimetype });
  return mimetype
    ? { name, mimetype, blocked: false }
    : { name, mimetype: ENCRYPTED_ATTACHMENT_CONTENT_TYPE, blocked: true };
}

/** バイト列を data URL やリクエスト本文に使う base64 文字列にする。 */
export function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x2000;
  for (let index = 0; index < bytes.length; index += chunk) {
    binary += String.fromCharCode(...bytes.subarray(index, index + chunk));
  }
  return btoa(binary);
}

/** アプリ内で画像として表示できる種類か。 */
export function isImagePreviewType(contentType: string): boolean {
  return SUPPORTED_IMAGE_TYPES.has(baseMime(contentType));
}

/** テキストとして表示できる種類か（HTML なども文字列として表示するだけで描画しない）。 */
export function isTextPreviewType(contentType: string, name: string): boolean {
  const mime = baseMime(contentType);
  if (mime.startsWith("text/")) return true;
  if (TEXT_APPLICATION_TYPES.has(mime)) return true;
  if (
    mime === ENCRYPTED_ATTACHMENT_CONTENT_TYPE ||
    mime === "application/octet-stream" ||
    mime === ""
  ) {
    return TEXT_EXTENSIONS.has(fileExtension(name));
  }
  return false;
}

/** 復号した平文のメモリキャッシュのキー。鍵、IV、ハッシュ、MIME、大きさを含める。 */
export function encryptedAttachmentCacheKey(info: EncryptedAttachmentInfo): string {
  const hashes = Object.entries(info.file.hashes).sort(([a], [b]) =>
    a.localeCompare(b),
  );
  return JSON.stringify([
    info.attachment_id,
    info.name,
    info.mimetype,
    info.size,
    info.width ?? null,
    info.height ?? null,
    info.sensitive === true,
    info.file.v,
    info.file.key.kty,
    info.file.key.key_ops,
    info.file.key.alg,
    info.file.key.k,
    info.file.key.ext,
    info.file.iv,
    hashes,
  ]);
}
