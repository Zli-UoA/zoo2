import type { EncryptedMessage } from "@zoo/crypto-wasm";

import type { MegolmCiphertext, TableName, TableRowMap } from "./types";

/**
 * Electric の生行 (`Record<string, unknown>`) をアプリの行型へ戻す。
 *
 * `coerceElectricRow` はスキーマ定義を見て列ごとに値を正規化するが、その戻り値は
 * `Record<string, unknown>` のままになる。実行時の型検査ではアプリの行型を証明できないため、
 * ここで型だけを合わせる。値の正規化は呼び出し元の `coerceElectricRow` が行う。
 */
export function asTableRow<K extends TableName>(row: Record<string, unknown>): TableRowMap[K] {
  return row as unknown as TableRowMap[K];
}

/**
 * メッセージ行の暗号文 (Electric 行型の `MegolmCiphertext`) を wasm 側の `JsonObject` へ渡す。
 *
 * `@zoo/crypto-wasm` が wasm-bindgen 0.2.129 で生成する JSON 型は構造が近いのに代入できない。
 * 暗号文がある行だけを呼び出し元で選別して渡す。値をそのまま渡すだけなので、復号対象の暗号文は変わらない。
 */
export function asWasmCiphertext(value: MegolmCiphertext): EncryptedMessage["ciphertext"] {
  return value as unknown as EncryptedMessage["ciphertext"];
}
