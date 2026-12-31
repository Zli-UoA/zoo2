//! E2EE の暗号ストアとプロトコル処理を TSX に公開する nshm クラス。
//!
//! 仕様は `docs/e2ee.md`。暗号と判定は `zoo-crypto` に任せ、ここでは
//! 端末の登録、Olm の to-device、Megolm の配布・送受信、鍵の保存形式を扱う。

mod megolm;
mod revocation;
mod sas;

use std::collections::{BTreeMap, BTreeSet};

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64;
use nsh_core::prelude::*;
use qrcodegen::{QrCode, QrCodeEcc, QrSegment};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use zoo_crypto::{
    AddOutcome, AttachmentInfo, BackupDecryptionKey, BackupRow, BackupUpload, BackupUploadState,
    CryptoError, Curve25519PublicKey, DeviceAccount, DeviceKeys, Ed25519PublicKey, EncryptedFile,
    EncryptedMessage, InboundSessionStore, KeySignature, KeySlot, KeySnapshot, ListedDevice,
    MAX_UPLOAD_SESSIONS, Mentions as CryptoMentions, MessageContent, NewTofuPin, OlmSession,
    OutboundSession, OutgoingMessage, RecoveryKey, RevisionStatus, Revocation, RevocationInput,
    RevocationScope, RevocationStage, RevocationState, SasPhase, SasVerification, SecretStorage,
    ServerKeyState, SessionOrigin, SessionRef, SetupSession, SlotKind, TrustStore,
    UnlockedSecretStorage, UserState, VERIFICATION_REQUEST_TYPE, VerificationIdentity,
    VerificationMessage, VerificationMethod, VerificationOutgoing, VersionChange,
};

const STATE_VERSION: u32 = 1;

fn error_text(error: impl std::fmt::Display) -> String {
    error.to_string()
}

fn fill_random(bytes: &mut [u8]) -> Result<(), String> {
    getrandom::fill(bytes).map_err(|error| format!("乱数を取れません: {error}"))
}

fn uuid_v4() -> Result<String, String> {
    let mut bytes = [0u8; 16];
    fill_random(&mut bytes)?;
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    let hex: String = bytes.iter().map(|byte| format!("{byte:02x}")).collect();
    Ok(format!(
        "{}-{}-{}-{}-{}",
        &hex[0..8],
        &hex[8..12],
        &hex[12..16],
        &hex[16..20],
        &hex[20..32]
    ))
}

fn new_storage_key() -> Result<[u8; 32], String> {
    let mut key = [0u8; 32];
    fill_random(&mut key)?;
    Ok(key)
}

fn decode_storage_key(encoded: &str) -> Result<[u8; 32], String> {
    let bytes = BASE64
        .decode(encoded.trim())
        .map_err(|_| "保存鍵が base64 ではありません".to_owned())?;
    bytes
        .try_into()
        .map_err(|_| "保存鍵が 32 バイトではありません".to_owned())
}

fn base64_encode(bytes: &[u8]) -> String {
    BASE64.encode(bytes)
}

fn inbound_key(session: &SessionRef) -> String {
    serde_json::to_string(&[
        &session.channel_id,
        &session.sender_key,
        &session.session_id,
    ])
    .expect("文字列の配列は JSON にできる")
}

fn parse_inbound_key(key: &str) -> Option<SessionRef> {
    let parts: Vec<String> = serde_json::from_str(key).ok()?;
    if parts.len() != 3 {
        return None;
    }
    Some(SessionRef {
        channel_id: parts[0].clone(),
        sender_key: parts[1].clone(),
        session_id: parts[2].clone(),
    })
}

fn json_u64(value: Option<&Value>) -> Option<u64> {
    match value? {
        Value::Number(number) => number.as_u64(),
        Value::String(text) => text.parse().ok(),
        _ => None,
    }
}

#[derive(Clone, Serialize, Deserialize)]
struct StoredOlmSession {
    their_identity_key: String,
    session_id: String,
    pickle: String,
}

#[derive(Clone, Serialize, Deserialize)]
struct BackupImportProgress {
    version: String,
    after: Option<String>,
    done: bool,
    #[serde(default)]
    rows: usize,
    #[serde(default)]
    pages: usize,
}

#[derive(Serialize, Deserialize)]
struct State {
    version: u32,
    user_id: String,
    device_id: String,
    registered: bool,
    account: String,
    #[serde(default)]
    olm_sessions: Vec<StoredOlmSession>,
    #[serde(default)]
    inbound_sessions: BTreeMap<String, String>,
    #[serde(default)]
    trust_store: Option<String>,
    #[serde(default)]
    processed_to_device: BTreeSet<String>,
    #[serde(default)]
    own_keys: Option<String>,
    #[serde(default)]
    secrets_revision: Option<u64>,
    #[serde(default)]
    outbound_olm: BTreeMap<String, String>,
    #[serde(default)]
    encrypted_channels: BTreeSet<String>,
    #[serde(default)]
    recipients: BTreeMap<String, Vec<String>>,
    /// 鍵バックアップの版の検証状態（`BackupUploadState::to_json`。秘密は入らない）。
    #[serde(default)]
    backup_upload: Option<String>,
    /// 鍵バックアップからの取り込みの進み具合。
    #[serde(default)]
    backup_import: Option<BackupImportProgress>,
    /// まだ鍵バックアップに上げていない受信用セッションのキー。
    #[serde(default)]
    pending_backup_sessions: BTreeSet<String>,
    /// 進めている失効の記録（`RevocationState::pickle`。秘密鍵を含むので封筒に入れる）。
    #[serde(default)]
    revocation: Option<String>,
    /// 端末を削除したあと、失効の記録を保存する前に止まったときの範囲と端末（秘密は入らない）。
    #[serde(default)]
    revocation_intent: Option<String>,
}

#[derive(Deserialize)]
struct RevocationBeginInput {
    scope: String,
    keys_query: Value,
    versions: Value,
    #[serde(default)]
    pins: Vec<Value>,
    #[serde(default)]
    targets_query: Value,
    #[serde(default)]
    deleted_devices: Vec<String>,
    #[serde(default)]
    replacing: Option<String>,
}

fn coded_error(code: &str, message: impl std::fmt::Display) -> String {
    format!("{code}|{message}")
}

fn revocation_id(state: &RevocationState) -> String {
    state.new_keys.self_signing.clone().unwrap_or_default()
}

fn revocation_summary(state: &RevocationState) -> Value {
    let notes: serde_json::Map<String, Value> = state
        .resign
        .notes
        .iter()
        .map(|(user, notes)| (user.clone(), json!(notes)))
        .collect();
    json!({
        "scope": state.scope,
        "stage": state.stage,
        "deleted_devices": state.deleted_devices,
        "resigned_users": state.resign.pins.iter().map(|pin| &pin.target_user_id).collect::<Vec<_>>(),
        "resigned_master_keys": state.resign.master_keys.iter().map(|entry| &entry.target_user_id).collect::<Vec<_>>(),
        "notes": notes,
        "versions_without_key": state.versions_without_key,
        "key_id": state.key_id,
        "new_backup_version": state.new_backup_version,
        "dropped_sessions": state.dropped_total(),
        "revocation_id": revocation_id(state),
    })
}

fn slot_error(error: CryptoError) -> String {
    match error {
        CryptoError::InvalidRecoveryKey(_) => coded_error("InvalidRecoveryKey", error),
        CryptoError::KeySlotUnlock => coded_error("KeySlotUnlock", error),
        CryptoError::NoKeySlot => coded_error("NoKeySlot", error),
        CryptoError::SsssKeyMismatch => coded_error("SsssKeyMismatch", error),
        other => error_text(other),
    }
}

fn verification_error(error: CryptoError) -> String {
    match error {
        CryptoError::Verification(_) => coded_error("Verification", error),
        CryptoError::InvalidPayload(_) => coded_error("InvalidPayload", error),
        other => error_text(other),
    }
}

fn sas_unknown() -> String {
    coded_error("SasUnknown", "検証が見つかりません")
}

fn parse_device_keys(value: &Value) -> Result<DeviceKeys, String> {
    let object = value
        .as_object()
        .ok_or_else(|| "端末鍵が JSON オブジェクトではありません".to_owned())?;
    let field = |name: &str| {
        object
            .get(name)
            .and_then(Value::as_str)
            .map(str::to_owned)
            .ok_or_else(|| format!("端末鍵に {name} がありません"))
    };
    let algorithms = object
        .get("algorithms")
        .and_then(Value::as_array)
        .ok_or_else(|| "端末鍵に algorithms がありません".to_owned())?
        .iter()
        .filter_map(Value::as_str)
        .map(str::to_owned)
        .collect();
    Ok(DeviceKeys {
        user_id: field("user_id")?,
        device_id: field("device_id")?,
        algorithms,
        curve25519: Curve25519PublicKey::from_base64(&field("curve25519")?).map_err(error_text)?,
        ed25519: Ed25519PublicKey::from_base64(&field("ed25519")?).map_err(error_text)?,
    })
}

fn qr_matrix_data(bytes: &[u8]) -> Option<Value> {
    let code = QrCode::encode_segments(&[QrSegment::make_bytes(bytes)], QrCodeEcc::Medium).ok()?;
    let border = 4usize;
    let size = usize::try_from(code.size()).ok()?;
    let total = size + border * 2;
    let rows: Vec<String> = (0..total)
        .map(|y| {
            (0..total)
                .map(|x| {
                    let mx = x as i32 - border as i32;
                    let my = y as i32 - border as i32;
                    if mx >= 0
                        && my >= 0
                        && mx < size as i32
                        && my < size as i32
                        && code.get_module(mx, my)
                    {
                        '1'
                    } else {
                        '0'
                    }
                })
                .collect()
        })
        .collect();
    Some(json!({"size": total, "rows": rows}))
}

fn sas_view_json(view: &SasVerification) -> Value {
    let phase = match view.phase() {
        SasPhase::Requested => "requested",
        SasPhase::Incoming => "incoming",
        SasPhase::ChooseMethod => "choose_method",
        SasPhase::QrScanned => "qr_scanned",
        SasPhase::QrConfirm => "qr_confirm",
        SasPhase::Exchanging => "exchanging",
        SasPhase::Compare => "compare",
        SasPhase::Confirmed => "confirmed",
        SasPhase::Done => "done",
        SasPhase::Cancelled => "cancelled",
    };
    let qr_bytes = view.qr_code();
    let qr = qr_bytes.as_deref().and_then(qr_matrix_data);
    json!({
        "transaction_id": view.transaction_id(),
        "their_user_id": view.their_user_id(),
        "their_device_id": view.their_device_id(),
        "we_requested": view.we_requested(),
        "started_at": view.started_at_ms(),
        "phase": phase,
        "emoji": view.emoji_indices().map(|indices| indices.to_vec()),
        "cancel": view.cancellation().map(|cancel| json!({
            "code": cancel.code,
            "by_us": cancel.by_us,
        })),
        "verified_master_key": view.verified_master_key().map(|key| key.to_base64()),
        "method": view.method().map(|method| match method {
            VerificationMethod::Sas => "sas",
            VerificationMethod::QrCode => "qr",
        }),
        "qr_code": qr_bytes.is_some(),
        "qr": qr,
        "can_scan_qr_code": view.can_scan_qr_code(),
        "can_start_sas": view.can_start_sas(),
    })
}

fn verification_outgoing_json(out: &VerificationOutgoing) -> Value {
    json!({
        "type": out.event_type,
        "content": out.content,
        "devices": out.devices.iter().map(|device| json!({
            "user_id": device.user_id,
            "device_id": device.device_id,
            "algorithms": device.algorithms,
            "curve25519": device.curve25519.to_base64(),
            "ed25519": device.ed25519.to_base64(),
        })).collect::<Vec<_>>(),
    })
}

fn revocation_error(error: CryptoError) -> String {
    match error {
        CryptoError::RevocationRestart => {
            coded_error("RevocationRestart", "失効を最初からやり直してください")
        }
        CryptoError::ServerKeyMismatch(message) => coded_error("ServerKeyMismatch", message),
        other => error_text(other),
    }
}

fn parse_revocation_scope(value: &str) -> Result<RevocationScope, String> {
    match value {
        "device_only" => Ok(RevocationScope::DeviceOnly),
        "full" => Ok(RevocationScope::Full),
        _ => Err(format!("失効の範囲が正しくありません: {value}")),
    }
}

struct PendingBackupUpload {
    upload: BackupUpload,
    snapshots: BTreeMap<String, String>,
}

struct Outbound {
    session: OutboundSession,
    shared: BTreeSet<(String, String)>,
}

struct PendingDistribution {
    epoch: u64,
    devices: Vec<DeviceKeys>,
}

#[derive(Deserialize)]
struct ToDeviceInput {
    id: String,
    #[serde(rename = "type")]
    event_type: String,
    content: Value,
}

#[derive(Deserialize)]
struct DecryptInput {
    channel_id: String,
    message_id: String,
    #[serde(default)]
    parent_id: Option<String>,
    user_id: String,
    #[serde(default = "default_message_kind")]
    message_kind: String,
    #[serde(default)]
    epoch: Option<u64>,
    #[serde(default)]
    revision: u64,
    ciphertext: Value,
}

fn default_message_kind() -> String {
    "message".to_owned()
}

/// 暗号化した添付。`ciphertext` を S3 に上げ、`file` を平文の `attachments[].file` に入れる。
#[derive(JsObject)]
pub struct EncryptedAttachmentData {
    /// S3 にアップロードする暗号文。
    pub ciphertext: Vec<u8>,
    /// 平文の `attachments[].file` に入れる `EncryptedFile` の JSON。
    pub file: String,
}

fn pin_to_json(pin: &NewTofuPin) -> Value {
    json!({
        "targetUserId": pin.target_user_id,
        "masterKey": pin.master_key,
        "pin": pin.pin,
    })
}

fn pin_from_json(value: &Value) -> Result<NewTofuPin, String> {
    let target = value
        .get("targetUserId")
        .or_else(|| value.get("target_user_id"))
        .and_then(Value::as_str)
        .ok_or_else(|| "ピンに targetUserId がありません".to_owned())?;
    let master = value
        .get("masterKey")
        .or_else(|| value.get("master_key"))
        .and_then(Value::as_str)
        .ok_or_else(|| "ピンに masterKey がありません".to_owned())?;
    let pin = value
        .get("pin")
        .cloned()
        .ok_or_else(|| "ピンに pin がありません".to_owned())?;
    Ok(NewTofuPin {
        target_user_id: target.to_owned(),
        master_key: master.to_owned(),
        pin,
    })
}

/// 端末の暗号ストア。TSX から状態を `stateJson` で保存し、次回 `new E2eeStore(...)` で戻す。
#[class]
pub struct E2eeStore {
    storage_key: [u8; 32],
    user_id: String,
    device_id: String,
    account: DeviceAccount,
    olm_sessions: Vec<OlmSession>,
    inbound: InboundSessionStore,
    loaded_inbound: BTreeSet<String>,
    trust: TrustStore,
    state: State,
    outbound: BTreeMap<String, Outbound>,
    pending: BTreeMap<String, PendingDistribution>,
    inbound_generation: u64,
    setup: Option<SetupSession>,
    pending_backup_uploads: BTreeMap<u64, PendingBackupUpload>,
    next_backup_upload_id: u64,
    backup_state: Option<BackupUploadState>,
    revocation: Option<Revocation>,
    revocation_slots: Vec<KeySlot>,
    revocation_migration: BTreeMap<String, BackupDecryptionKey>,
    /// 進行中の他のユーザーの検証（SAS と QR）。vodozemac の状態は保存できないのでメモリーだけ。
    sas: BTreeMap<String, SasVerification>,
}

#[class]
impl E2eeStore {
    /// `state_json` がなければ新しい端末を作る。作成した保存鍵は `storageKey` で取り出す。
    #[allow(clippy::new_ret_no_self)]
    pub(crate) fn new(
        user_id: String,
        state_json: Option<String>,
        storage_key: Option<String>,
    ) -> Result<Self, String> {
        if let Some(raw) = state_json {
            let state: State =
                serde_json::from_str(&raw).map_err(|e| format!("E2EE の状態を読めません: {e}"))?;
            if state.version != STATE_VERSION {
                return Err(format!(
                    "E2EE の状態の版 {} には対応していません",
                    state.version
                ));
            }
            if state.user_id != user_id {
                return Err("E2EE の状態が別のユーザーのものです".to_owned());
            }
            let encoded_key = storage_key.ok_or_else(|| "E2EE の保存鍵がありません".to_owned())?;
            let storage_key = decode_storage_key(&encoded_key)?;
            let account = DeviceAccount::from_pickle(
                &state.account,
                &storage_key,
                &state.user_id,
                &state.device_id,
            )
            .map_err(error_text)?;
            let olm_sessions = state
                .olm_sessions
                .iter()
                .map(|session| {
                    OlmSession::from_pickle(&session.pickle, &account, &storage_key)
                        .map_err(error_text)
                })
                .collect::<Result<Vec<_>, String>>()?;
            let trust = match state.trust_store.as_deref() {
                Some(pickle) => {
                    TrustStore::from_pickle(pickle, &account, &storage_key).map_err(error_text)?
                }
                None => TrustStore::new(&state.user_id).map_err(error_text)?,
            };
            return Ok(Self {
                storage_key,
                user_id: state.user_id.clone(),
                device_id: state.device_id.clone(),
                account,
                olm_sessions,
                inbound: InboundSessionStore::new(),
                loaded_inbound: BTreeSet::new(),
                trust,
                state,
                outbound: BTreeMap::new(),
                pending: BTreeMap::new(),
                inbound_generation: 0,
                setup: None,
                pending_backup_uploads: BTreeMap::new(),
                next_backup_upload_id: 0,
                backup_state: None,
                revocation: None,
                revocation_slots: Vec::new(),
                revocation_migration: BTreeMap::new(),
                sas: BTreeMap::new(),
            });
        }
        let storage_key = match storage_key {
            Some(encoded) => decode_storage_key(&encoded)?,
            None => new_storage_key()?,
        };
        let device_id = uuid_v4()?;
        let mut account = DeviceAccount::new(&user_id, &device_id).map_err(error_text)?;
        account.generate_one_time_keys(account.max_number_of_one_time_keys());
        account.generate_fallback_key();
        let trust = TrustStore::new(&user_id).map_err(error_text)?;
        let state = State {
            version: STATE_VERSION,
            user_id: user_id.clone(),
            device_id: device_id.clone(),
            registered: false,
            account: account.pickle(&storage_key),
            olm_sessions: Vec::new(),
            inbound_sessions: BTreeMap::new(),
            trust_store: Some(trust.pickle(&account, &storage_key)),
            processed_to_device: BTreeSet::new(),
            own_keys: None,
            secrets_revision: None,
            outbound_olm: BTreeMap::new(),
            encrypted_channels: BTreeSet::new(),
            recipients: BTreeMap::new(),
            backup_upload: None,
            backup_import: None,
            pending_backup_sessions: BTreeSet::new(),
            revocation: None,
            revocation_intent: None,
        };
        Ok(Self {
            storage_key,
            user_id,
            device_id,
            account,
            olm_sessions: Vec::new(),
            inbound: InboundSessionStore::new(),
            loaded_inbound: BTreeSet::new(),
            trust,
            state,
            outbound: BTreeMap::new(),
            pending: BTreeMap::new(),
            inbound_generation: 0,
            setup: None,
            pending_backup_uploads: BTreeMap::new(),
            next_backup_upload_id: 0,
            backup_state: None,
            revocation: None,
            revocation_slots: Vec::new(),
            revocation_migration: BTreeMap::new(),
            sas: BTreeMap::new(),
        })
    }

    /// 保存しているユーザー ID を返す。
    pub(crate) fn user_id(&self) -> String {
        self.user_id.clone()
    }

    /// この端末の ID を返す。
    pub(crate) fn device_id(&self) -> String {
        self.device_id.clone()
    }

    /// 状態を暗号化する保存鍵を base64 で返す。
    pub(crate) fn storage_key(&self) -> String {
        base64_encode(&self.storage_key)
    }

    /// 端末がサーバーに登録済みかを返す。
    pub(crate) fn is_registered(&self) -> bool {
        self.state.registered
    }

    /// アップロード済みの端末鍵を保持しているかを返す。
    pub(crate) fn has_own_keys(&self) -> bool {
        self.state.own_keys.is_some()
    }

    /// 鍵バックアップを解錠する必要があるかを返す。
    pub(crate) fn needs_unlock(&self) -> bool {
        self.has_own_keys() && self.state.secrets_revision.is_none()
    }

    /// Secret Storage の版を返す。
    pub(crate) fn secrets_revision(&self) -> Option<u64> {
        self.state.secrets_revision
    }

    /// 登録用の端末鍵を JSON で返す。
    pub(crate) fn device_keys(&self) -> String {
        self.account.device_keys().to_string()
    }

    /// 現在の状態を JSON にする。TSX はこれを NSH の Storage に保存する。
    pub(crate) fn state_json(&mut self) -> Result<String, String> {
        self.state.account = self.account.pickle(&self.storage_key);
        self.state.trust_store = Some(self.trust.pickle(&self.account, &self.storage_key));
        for session in &self.olm_sessions {
            let sender_key = session.their_identity_key().to_base64();
            let stored = StoredOlmSession {
                their_identity_key: sender_key.clone(),
                session_id: session.session_id(),
                pickle: session.pickle(&self.account, &self.storage_key),
            };
            match self.state.olm_sessions.iter_mut().find(|item| {
                item.their_identity_key == sender_key && item.session_id == stored.session_id
            }) {
                Some(existing) => *existing = stored,
                None => self.state.olm_sessions.push(stored),
            }
        }
        serde_json::to_string(&self.state).map_err(error_text)
    }

    /// 端末登録のためのリクエスト本文を返す。
    pub(crate) fn registration_request(&self) -> String {
        json!({
            "device_keys": self.account.device_keys(),
            "one_time_keys": self.account.one_time_keys(),
            "fallback_keys": self.account.fallback_keys(),
        })
        .to_string()
    }

    /// 端末登録が完了したことを記録する。
    pub(crate) fn mark_registered(&mut self) -> Result<(), String> {
        self.account.mark_keys_as_published();
        self.state.account = self.account.pickle(&self.storage_key);
        self.state.registered = true;
        Ok(())
    }

    /// ワンタイム鍵のアップロード本文を準備する。
    pub(crate) fn prepare_key_upload(
        &mut self,
        one_time_key_count: i64,
        has_unused_fallback_key: bool,
    ) -> Result<Option<String>, String> {
        let unpublished = self.account.one_time_keys().len();
        let max = self.account.max_number_of_one_time_keys();
        let current = usize::try_from(one_time_key_count.max(0)).unwrap_or(0);
        let missing = max.saturating_sub(current + unpublished);
        let mut changed = false;
        if missing > 0 {
            self.account.generate_one_time_keys(missing);
            changed = true;
        }
        if !has_unused_fallback_key && self.account.fallback_keys().is_empty() {
            self.account.generate_fallback_key();
            changed = true;
        }
        if changed {
            self.state.account = self.account.pickle(&self.storage_key);
        }
        let one_time_keys = self.account.one_time_keys();
        let fallback_keys = self.account.fallback_keys();
        if one_time_keys.is_empty() && fallback_keys.is_empty() {
            return Ok(None);
        }
        Ok(Some(
            json!({
                "one_time_keys": Value::Object(one_time_keys),
                "fallback_keys": Value::Object(fallback_keys),
            })
            .to_string(),
        ))
    }

    /// ワンタイム鍵がサーバーに公開されたことを記録する。
    pub(crate) fn mark_keys_published(&mut self) -> Result<(), String> {
        self.account.mark_keys_as_published();
        self.state.account = self.account.pickle(&self.storage_key);
        Ok(())
    }

    /// 初回設定を始める。リカバリーキー（表示用）と、`POST /api/e2ee/secret_storage/keys` に送る本文を返す。
    pub(crate) fn begin_setup(&mut self) -> Result<String, String> {
        let (session, recovery) = SetupSession::begin(&self.user_id).map_err(error_text)?;
        let request = session.secret_storage_request().map_err(error_text)?;
        let response = json!({
            "recoveryKey": recovery.as_str(),
            "keyId": session.key_id(),
            "secretStorageRequest": request,
        });
        self.setup = Some(session);
        Ok(response.to_string())
    }

    /// E2EE のリセットを始める。`secret_storage_json` は `GET /api/e2ee/secret_storage` の応答で、
    /// 今の既定の鍵と `secrets_revision` を `expected_*` に入れる。
    pub(crate) fn begin_reset(&mut self, secret_storage_json: String) -> Result<String, String> {
        let storage: Value = serde_json::from_str(&secret_storage_json).map_err(error_text)?;
        let default_key_id = storage
            .get("default_key_id")
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
            .ok_or_else(|| "Secret Storage がまだ設定されていません".to_owned())?;
        let secrets_revision = storage.get("secrets_revision").and_then(Value::as_u64);
        let (session, recovery) = SetupSession::begin(&self.user_id).map_err(error_text)?;
        let request = session
            .reset_secret_storage_request(Some(default_key_id), secrets_revision)
            .map_err(error_text)?;
        let response = json!({
            "recoveryKey": recovery.as_str(),
            "keyId": session.key_id(),
            "secretStorageRequest": request,
            "expectedDefaultKeyId": default_key_id,
            "expectedSecretsRevision": secrets_revision,
        });
        self.setup = Some(session);
        Ok(response.to_string())
    }

    /// 始めた初回設定・解錠・リセットのメモリー上の続きを捨てる（別の端末と競合したときなど）。
    pub(crate) fn discard_setup(&mut self) {
        self.setup = None;
    }

    /// リカバリーキーで鍵バックアップを解錠する。
    pub(crate) fn unlock_with_recovery_key(
        &mut self,
        secret_storage_json: String,
        recovery_key: String,
    ) -> Result<String, String> {
        let response: Value = serde_json::from_str(&secret_storage_json)
            .map_err(|e| format!("Secret Storage の応答を読めません: {e}"))?;
        let Some(session) =
            SetupSession::unlock_with_recovery_key(&self.user_id, &response, &recovery_key)
                .map_err(error_text)?
        else {
            return Ok("null".to_owned());
        };
        let body = json!({
            "keyId": session.key_id(),
            "secretsRevision": session.secrets_revision(),
        });
        self.setup = Some(session);
        Ok(body.to_string())
    }

    /// 解錠済みの端末で、リカバリーキーで SSSS を開け直し、新しいリカバリーキーの
    /// スロットを作る。SSSS 鍵は変えず、`POST /api/e2ee/secret_storage/slots` に送る
    /// 本文（`slot`）と、利用者に表示する新しいリカバリーキーを返す。
    pub(crate) fn prepare_recovery_slot(
        &self,
        secret_storage_json: String,
        recovery_key: String,
    ) -> Result<String, String> {
        let response: Value = serde_json::from_str(&secret_storage_json).map_err(error_text)?;
        let storage = SecretStorage::from_json(&self.user_id, &response)
            .map_err(slot_error)?
            .ok_or_else(|| coded_error("NotSetUp", "Secret Storage がまだ設定されていません"))?;
        let recovery = RecoveryKey::parse(&recovery_key).map_err(slot_error)?;
        let unlocked = storage
            .unlock_with_recovery_key(&recovery)
            .map_err(slot_error)?;
        let new_recovery = RecoveryKey::generate();
        let slot = KeySlot::new_recovery(&self.user_id, unlocked.key(), &new_recovery)
            .map_err(slot_error)?;
        let display = new_recovery.to_display();
        Ok(json!({
            "keyId": unlocked.key().key_id(),
            "recoveryKey": display.as_str(),
            "slot": slot,
        })
        .to_string())
    }

    /// `keys/query`（自分）と `GET /api/e2ee/key_backup/versions` の応答から、続きに送る要求を作る。
    pub(crate) fn plan_resume(
        &mut self,
        keys_query_json: String,
        backup_versions_json: String,
    ) -> Result<String, String> {
        let session = self
            .setup
            .as_ref()
            .ok_or_else(|| "先に初回設定か解錠を始めてください".to_owned())?;
        let keys: Value = serde_json::from_str(&keys_query_json).map_err(error_text)?;
        let versions: Value = serde_json::from_str(&backup_versions_json).map_err(error_text)?;
        let server = zoo_crypto::ServerKeyState::from_json(&self.user_id, &keys, &versions)
            .map_err(error_text)?;
        let plan = session
            .plan(&server, &self.account.device_keys())
            .map_err(error_text)?;
        Ok(json!({
            "crossSigning": plan.cross_signing,
            "deviceSignature": plan.device_signature,
            "backupVersion": plan.backup_version,
            "currentBackupVersion": plan.current_backup_version,
            "requiresReauth": plan.requires_reauth(),
            "isCreated": session.is_created(),
            "secretsRevision": session.secrets_revision(),
            "keyId": session.key_id(),
        })
        .to_string())
    }

    /// リセットで、サーバーの今の鍵と版を新しく作った鍵に差し替える要求を作る。
    pub(crate) fn plan_reset(
        &mut self,
        keys_query_json: String,
        backup_versions_json: String,
    ) -> Result<String, String> {
        let session = self
            .setup
            .as_ref()
            .ok_or_else(|| "先にリセットを始めてください".to_owned())?;
        let keys: Value = serde_json::from_str(&keys_query_json).map_err(error_text)?;
        let versions: Value = serde_json::from_str(&backup_versions_json).map_err(error_text)?;
        let server = zoo_crypto::ServerKeyState::from_json(&self.user_id, &keys, &versions)
            .map_err(error_text)?;
        let plan = session
            .plan_reset(&server, &self.account.device_keys())
            .map_err(error_text)?;
        Ok(json!({
            "crossSigning": plan.cross_signing,
            "deviceSignature": plan.device_signature,
            "backupVersion": plan.backup_version,
            "currentBackupVersion": plan.current_backup_version,
            "requiresReauth": true,
            "isCreated": session.is_created(),
            "secretsRevision": session.secrets_revision(),
            "keyId": session.key_id(),
            "reset": true,
        })
        .to_string())
    }

    /// 解錠・初回設定の要求を送り終えたあとに、自分の鍵を暗号ストアへ保存する。
    pub(crate) fn complete_setup(&mut self, secrets_revision: Option<u64>) -> Result<(), String> {
        let session = self
            .setup
            .take()
            .ok_or_else(|| "初回設定か解錠が始まっていません".to_owned())?;
        let revision = secrets_revision.or(session.secrets_revision());
        if let Err(error) = self.save_own_keys(session.secrets(), revision) {
            self.setup = Some(session);
            return Err(error);
        }
        Ok(())
    }

    fn save_own_keys(
        &mut self,
        secrets: &zoo_crypto::OwnSecrets,
        secrets_revision: Option<u64>,
    ) -> Result<(), String> {
        let mut trust =
            TrustStore::from_json(&self.trust.to_json(), &self.user_id).map_err(error_text)?;
        trust
            .trust_own_master_key(&secrets.cross_signing.master)
            .map_err(error_text)?;
        trust
            .record_own_user_signing_key(&secrets.cross_signing.user_signing)
            .map_err(error_text)?;
        self.state.own_keys = Some(secrets.own_keys().pickle(&self.account, &self.storage_key));
        self.state.secrets_revision = secrets_revision;
        self.trust = trust;
        Ok(())
    }

    fn own_keys(&self) -> Result<Option<zoo_crypto::OwnKeys>, String> {
        self.state
            .own_keys
            .as_deref()
            .map(|sealed| {
                zoo_crypto::OwnKeys::from_pickle(sealed, &self.account, &self.storage_key)
                    .map_err(error_text)
            })
            .transpose()
    }

    fn take_backup_state(&mut self) -> Result<BackupUploadState, String> {
        let mut backup = match self.backup_state.take() {
            Some(backup) => backup,
            None => match self.state.backup_upload.as_deref() {
                Some(raw) => {
                    BackupUploadState::from_json(raw, &self.user_id).map_err(error_text)?
                }
                None => BackupUploadState::new(&self.user_id).map_err(error_text)?,
            },
        };
        backup.set_secrets_revision(self.state.secrets_revision);
        Ok(backup)
    }

    fn store_backup_state(&mut self, backup: BackupUploadState) {
        self.state.backup_upload = Some(backup.to_json());
        self.backup_state = Some(backup);
    }

    /// 鍵バックアップの今の版を検証し、取り込む版と続きのカーソルを返す。
    pub(crate) fn prepare_backup_import(
        &mut self,
        current_version_json: String,
    ) -> Result<String, String> {
        if !self.has_own_keys() || self.needs_unlock() {
            return Ok(json!({"status": "none"}).to_string());
        }
        let Some(own) = self.own_keys()? else {
            return Ok(json!({"status": "none"}).to_string());
        };
        let current: Value = serde_json::from_str(&current_version_json).map_err(error_text)?;
        let mut backup = self.take_backup_state()?;
        if current.is_null() {
            backup.suspend();
            self.store_backup_state(backup);
            return Ok(json!({"status": "none"}).to_string());
        }
        let accepted =
            backup.accept_current_version(&current, &own.master_public_key, &own.backup_key);
        let version = backup.current_version().map(|v| v.version.clone());
        self.store_backup_state(backup);
        if let Err(error) = accepted {
            return Ok(json!({"status": "rejected", "message": error.to_string()}).to_string());
        }
        let Some(version) = version else {
            return Ok(json!({"status": "none"}).to_string());
        };
        match &self.state.backup_import {
            Some(progress) if progress.version == version && progress.done => {
                Ok(json!({"status": "done", "version": version}).to_string())
            }
            Some(progress) if progress.version == version => Ok(json!({
                "status": "import",
                "version": version,
                "after": progress.after,
            })
            .to_string()),
            _ => Ok(json!({"status": "import", "version": version, "after": null}).to_string()),
        }
    }

    /// 鍵バックアップの 1 ページを取り込み、進み具合を更新する。取り込んだ件数を返す。
    pub(crate) fn import_backup_page(
        &mut self,
        version: String,
        rows_json: String,
        next: Option<String>,
    ) -> Result<i64, String> {
        if self.needs_unlock() {
            return Err("needs_unlock".to_owned());
        }
        let Some(own) = self.own_keys()? else {
            return Err("needs_unlock".to_owned());
        };
        let backup = self.take_backup_state()?;
        if backup.current_version().map(|v| v.version.as_str()) != Some(version.as_str()) {
            self.store_backup_state(backup);
            return Err("鍵バックアップの今の版が変わりました".to_owned());
        }
        let previous = self
            .state
            .backup_import
            .as_ref()
            .filter(|progress| progress.version == version)
            .cloned();
        let pages = previous.as_ref().map_or(1, |progress| progress.pages + 1);
        if pages > 1000 {
            self.store_backup_state(backup);
            return Err("鍵バックアップのページ数が上限を超えました".to_owned());
        }
        let values: Vec<Value> = match serde_json::from_str(&rows_json) {
            Ok(values) => values,
            Err(error) => {
                self.store_backup_state(backup);
                return Err(error_text(error));
            }
        };
        let rows: Vec<BackupRow> = values
            .into_iter()
            .filter_map(|value| match value {
                Value::String(text) => serde_json::from_str(&text).ok(),
                other => serde_json::from_value(other).ok(),
            })
            .collect();
        let mut imported = 0usize;
        for row in &rows {
            let Ok(session) = own.backup_key.decrypt_row(row) else {
                continue;
            };
            let session_ref = SessionRef {
                channel_id: session.channel_id.clone(),
                sender_key: session.sender_key.to_base64(),
                session_id: session.session_id.clone(),
            };
            let key = inbound_key(&session_ref);
            if let Err(error) = self.load_inbound(&key) {
                self.store_backup_state(backup);
                return Err(error);
            }
            let Ok(outcome) = self.inbound.import_backup_session(session) else {
                continue;
            };
            if outcome == AddOutcome::Kept {
                continue;
            }
            if let Some(pickle) =
                self.inbound
                    .pickle_session(&session_ref, &self.account, &self.storage_key)
            {
                self.state.inbound_sessions.insert(key, pickle);
                self.inbound_generation += 1;
                imported += 1;
            }
        }
        self.store_backup_state(backup);
        let total_rows = previous.as_ref().map_or(0, |progress| progress.rows) + rows.len();
        let done = next.is_none() && total_rows > 0;
        self.state.backup_import = Some(BackupImportProgress {
            version,
            after: if done || next.is_none() { None } else { next },
            done,
            rows: total_rows,
            pages,
        });
        Ok(imported as i64)
    }

    /// 鍵バックアップへ送る次の要求を作る。`current_version_json` は
    /// `GET /api/e2ee/key_backup/versions/current` の応答（なければ `"null"`）。
    pub(crate) fn prepare_backup_upload(
        &mut self,
        current_version_json: String,
        limit: i64,
    ) -> Result<String, String> {
        if !self.has_own_keys() || self.needs_unlock() {
            return Ok(json!({"status": "none"}).to_string());
        }
        let Some(own) = self.own_keys()? else {
            return Ok(json!({"status": "none"}).to_string());
        };
        let current: Value = serde_json::from_str(&current_version_json).map_err(error_text)?;
        let mut backup = self.take_backup_state()?;
        if current.is_null() {
            backup.suspend();
            self.store_backup_state(backup);
            return Ok(json!({"status": "none"}).to_string());
        }
        let change = match backup.accept_current_version(
            &current,
            &own.master_public_key,
            &own.backup_key,
        ) {
            Ok(change) => change,
            Err(error) => {
                self.store_backup_state(backup);
                return Ok(json!({"status": "rejected", "message": error.to_string()}).to_string());
            }
        };
        if change == VersionChange::Changed {
            for key in self.state.inbound_sessions.keys() {
                self.state.pending_backup_sessions.insert(key.clone());
            }
        }
        self.state
            .pending_backup_sessions
            .retain(|key| self.state.inbound_sessions.contains_key(key));
        let keys: Vec<String> = self.state.pending_backup_sessions.iter().cloned().collect();
        if keys.is_empty() {
            self.store_backup_state(backup);
            return Ok(json!({"status": "none"}).to_string());
        }
        for key in &keys {
            if let Err(error) = self.load_inbound(key) {
                self.store_backup_state(backup);
                return Err(error);
            }
            if let Some(session_ref) = parse_inbound_key(key) {
                backup.enqueue(session_ref);
            }
        }
        let limit = usize::try_from(limit.clamp(1, MAX_UPLOAD_SESSIONS as i64)).unwrap_or(1);
        let upload = match backup.next_upload(&self.inbound, limit) {
            Ok(Some(upload)) => upload,
            Ok(None) => {
                self.store_backup_state(backup);
                return Ok(json!({"status": "none"}).to_string());
            }
            Err(error) => {
                self.store_backup_state(backup);
                return Err(error_text(error));
            }
        };
        let proof = match current.get("upload_key") {
            None => Value::Null,
            Some(Value::String(upload_key)) => {
                let parsed = match Curve25519PublicKey::from_base64(upload_key) {
                    Ok(parsed) => parsed,
                    Err(_) => {
                        backup.suspend();
                        self.store_backup_state(backup);
                        return Ok(json!({
                            "status": "rejected",
                            "message": "upload_key が Curve25519 の公開鍵ではありません",
                        })
                        .to_string());
                    }
                };
                match own
                    .backup_key
                    .upload_proof(&parsed, &self.user_id, &upload.version)
                {
                    Ok(value) => Value::String(value),
                    Err(error) => {
                        self.store_backup_state(backup);
                        return Ok(json!({
                            "status": "rejected",
                            "message": error.to_string(),
                        })
                        .to_string());
                    }
                }
            }
            Some(_) => {
                backup.suspend();
                self.store_backup_state(backup);
                return Ok(json!({
                    "status": "rejected",
                    "message": "upload_key が鍵ではありません",
                })
                .to_string());
            }
        };
        let mut snapshots = BTreeMap::new();
        for session in &upload.sessions {
            let key = inbound_key(session);
            if let Some(pickle) = self.state.inbound_sessions.get(&key) {
                snapshots.insert(key, pickle.clone());
            }
        }
        self.next_backup_upload_id += 1;
        let upload_id = self.next_backup_upload_id;
        let response = json!({
            "status": "upload",
            "uploadId": upload_id,
            "version": upload.version,
            "secretsRevision": upload.secrets_revision,
            "body": upload.body,
            "count": upload.sessions.len(),
            "proof": proof,
        })
        .to_string();
        self.pending_backup_uploads
            .insert(upload_id, PendingBackupUpload { upload, snapshots });
        self.store_backup_state(backup);
        Ok(response)
    }

    /// 鍵バックアップのアップロード成功を記録する。
    pub(crate) fn backup_upload_succeeded(&mut self, upload_id: u64) -> Result<(), String> {
        let Some(pending) = self.pending_backup_uploads.remove(&upload_id) else {
            return Ok(());
        };
        let mut backup = self.take_backup_state()?;
        backup.upload_succeeded(&pending.upload);
        self.store_backup_state(backup);
        for (key, snapshot) in pending.snapshots {
            if self.state.inbound_sessions.get(&key) == Some(&snapshot) {
                self.state.pending_backup_sessions.remove(&key);
            }
        }
        Ok(())
    }

    /// 鍵バックアップのアップロード失敗を記録する。
    pub(crate) fn backup_upload_failed(
        &mut self,
        upload_id: u64,
        conflict: bool,
    ) -> Result<(), String> {
        self.pending_backup_uploads.remove(&upload_id);
        if conflict {
            let mut backup = self.take_backup_state()?;
            backup.suspend();
            self.store_backup_state(backup);
        }
        Ok(())
    }

    fn load_inbound(&mut self, key: &str) -> Result<(), String> {
        if self.loaded_inbound.contains(key) {
            return Ok(());
        }
        if let Some(pickle) = self.state.inbound_sessions.get(key) {
            self.inbound
                .restore_session(pickle, &self.account, &self.storage_key)
                .map_err(error_text)?;
        }
        self.loaded_inbound.insert(key.to_owned());
        Ok(())
    }

    /// to-device の行を処理する。`query_json` は送信者と自分を含む `keys/query` の応答。
    /// `now_ms` は検証の要求の時刻を確かめるのに使う（Unix 時間のミリ秒）。
    pub(crate) fn process_to_device(
        &mut self,
        rows_json: String,
        query_json: String,
        now_ms: Option<i64>,
    ) -> Result<String, String> {
        let now = match now_ms {
            Some(now_ms) => {
                u64::try_from(now_ms).map_err(|_| "時刻が正しくありません".to_owned())?
            }
            None => 0,
        };
        let rows: Vec<ToDeviceInput> = serde_json::from_str(&rows_json)
            .map_err(|e| format!("to-device の行を読めません: {e}"))?;
        let query: Value = serde_json::from_str(&query_json)
            .map_err(|e| format!("keys/query を読めません: {e}"))?;
        let snapshot = if self.needs_unlock() {
            None
        } else {
            KeySnapshot::from_json(&query).ok()
        };
        let own = if self.needs_unlock() {
            None
        } else {
            self.own_keys().ok().flatten()
        };
        let own_self_signing = own.as_ref().map(|keys| keys.self_signing.public_key());
        let mut processed = Vec::new();
        let mut room_keys = 0usize;
        let mut dropped = 0usize;
        let mut new_olm_sessions = 0usize;
        let mut verification_updates = Vec::new();
        for row in rows {
            if self.state.processed_to_device.contains(&row.id) {
                processed.push(row.id);
                continue;
            }
            if row.event_type == "m.room.encrypted" {
                let before = self.olm_sessions.len();
                match self
                    .account
                    .decrypt_to_device(&mut self.olm_sessions, &row.content)
                {
                    Ok(decrypted) => {
                        new_olm_sessions += self.olm_sessions.len().saturating_sub(before);
                        self.state.account = self.account.pickle(&self.storage_key);
                        let sender_key = decrypted.sender_key().to_base64();
                        for session in &self.olm_sessions {
                            if session.their_identity_key().to_base64() != sender_key {
                                continue;
                            }
                            let stored = StoredOlmSession {
                                their_identity_key: sender_key.clone(),
                                session_id: session.session_id(),
                                pickle: session.pickle(&self.account, &self.storage_key),
                            };
                            match self.state.olm_sessions.iter_mut().find(|item| {
                                item.their_identity_key == sender_key
                                    && item.session_id == stored.session_id
                            }) {
                                Some(existing) => *existing = stored,
                                None => self.state.olm_sessions.push(stored),
                            }
                        }
                        let listed = decrypted.sender().zip(decrypted.sender_device()).and_then(
                            |(user, device)| {
                                query
                                    .get("device_keys")
                                    .and_then(|keys| keys.get(user))
                                    .and_then(|devices| devices.get(device))
                            },
                        );
                        let listed = match listed {
                            Some(keys) => ListedDevice::Listed(keys),
                            None => ListedDevice::NotListed,
                        };
                        let trust = match (snapshot.as_ref(), decrypted.sender()) {
                            (Some(snapshot), Some(sender)) => self.trust.sender_trust(
                                snapshot,
                                sender,
                                decrypted.sender_device().unwrap_or_default(),
                                own_self_signing.as_ref(),
                            ),
                            _ => None,
                        };
                        if decrypted
                            .plaintext()
                            .get("type")
                            .and_then(Value::as_str)
                            .is_some_and(|event| event.starts_with("m.key.verification."))
                        {
                            let mut handled = false;
                            if let Some(snapshot) = snapshot.as_ref()
                                && let Ok(message) =
                                    decrypted.verify_verification(&self.account, listed)
                                && let Some(update) =
                                    self.handle_verification_message(&message, snapshot, now)
                            {
                                verification_updates.push(update);
                                handled = true;
                            }
                            if !handled {
                                dropped += 1;
                            }
                        } else if let Ok(room_key) =
                            decrypted.verify_room_key(&self.account, listed, trust.as_ref())
                        {
                            let session_ref = SessionRef {
                                channel_id: room_key.channel_id().to_owned(),
                                sender_key: room_key.sender_key().to_base64(),
                                session_id: room_key.session_id(),
                            };
                            let key = inbound_key(&session_ref);
                            self.load_inbound(&key)?;
                            let outcome = self.inbound.add_room_key(room_key);
                            if outcome != AddOutcome::Kept
                                && let Some(pickle) = self.inbound.pickle_session(
                                    &session_ref,
                                    &self.account,
                                    &self.storage_key,
                                )
                            {
                                self.state.inbound_sessions.insert(key.clone(), pickle);
                                self.state.pending_backup_sessions.insert(key);
                                self.inbound_generation += 1;
                                room_keys += 1;
                            }
                        } else {
                            dropped += 1;
                        }
                    }
                    Err(_) => dropped += 1,
                }
            } else {
                dropped += 1;
            }
            self.state.processed_to_device.insert(row.id.clone());
            processed.push(row.id);
        }
        Ok(json!({
            "processed": processed,
            "roomKeys": room_keys,
            "dropped": dropped,
            "newOlmSessions": new_olm_sessions,
            "inboundGeneration": self.inbound_generation,
            "verificationUpdates": verification_updates,
        })
        .to_string())
    }

    fn verification_identity(&self) -> Result<VerificationIdentity, String> {
        if !self.has_own_keys() || self.needs_unlock() {
            return Err(coded_error("SasNeedsUnlock", "解錠していません"));
        }
        VerificationIdentity::new(&self.account, &self.trust).map_err(verification_error)
    }

    fn sas_update_json(&self, transaction_id: &str, outgoing: Vec<VerificationOutgoing>) -> Value {
        let view = self
            .sas
            .get(transaction_id)
            .map(sas_view_json)
            .unwrap_or(Value::Null);
        json!({
            "view": view,
            "outgoing": outgoing
                .iter()
                .map(verification_outgoing_json)
                .collect::<Vec<_>>(),
        })
    }

    fn handle_verification_message(
        &mut self,
        message: &VerificationMessage,
        snapshot: &KeySnapshot,
        now_ms: u64,
    ) -> Option<Value> {
        let transaction_id = message.transaction_id()?.to_owned();
        let sender_matches = self
            .sas
            .get(&transaction_id)
            .is_some_and(|verification| verification.their_user_id() == message.sender_user_id);
        if sender_matches {
            let outgoing = self
                .sas
                .get_mut(&transaction_id)
                .map(|verification| verification.receive(message, snapshot))
                .unwrap_or_default();
            return Some(self.sas_update_json(&transaction_id, outgoing));
        }
        if message.event_type != VERIFICATION_REQUEST_TYPE {
            return None;
        }
        let identity = self.verification_identity().ok()?;
        let verification =
            SasVerification::from_request(identity, message, snapshot, now_ms).ok()?;
        let transaction_id = verification.transaction_id().to_owned();
        self.sas.insert(transaction_id.clone(), verification);
        Some(self.sas_update_json(&transaction_id, Vec::new()))
    }

    /// 他のユーザーに検証を求める。`keys_query_json` は相手の `keys/query` の応答。
    pub(crate) fn sas_request(
        &mut self,
        their_user_id: String,
        keys_query_json: String,
        now_ms: i64,
    ) -> Result<String, String> {
        self.sas_request_impl(their_user_id, keys_query_json, now_ms)
    }
    /// 進行中の SAS 検証の表示用 JSON を返す。
    pub(crate) fn sas_views(&self) -> String {
        self.sas_views_impl()
    }
    /// SAS 検証の要求を受け入れる。
    pub(crate) fn sas_accept(&mut self, transaction_id: String) -> Result<String, String> {
        self.sas_accept_impl(transaction_id)
    }
    /// SAS の絵文字比較を開始する。
    pub(crate) fn sas_start_sas(&mut self, transaction_id: String) -> Result<String, String> {
        self.sas_start_sas_impl(transaction_id)
    }
    /// SAS の一致を確認する。
    pub(crate) fn sas_confirm(&mut self, transaction_id: String) -> Result<String, String> {
        self.sas_confirm_impl(transaction_id)
    }
    /// QR コードの一致を確認する。
    pub(crate) fn sas_confirm_qr(&mut self, transaction_id: String) -> Result<String, String> {
        self.sas_confirm_qr_impl(transaction_id)
    }
    /// SAS の不一致を記録して検証を止める。
    pub(crate) fn sas_mismatch(&mut self, transaction_id: String) -> Result<String, String> {
        self.sas_mismatch_impl(transaction_id)
    }
    /// SAS 検証をキャンセルする。
    pub(crate) fn sas_cancel(&mut self, transaction_id: String) -> Result<String, String> {
        self.sas_cancel_impl(transaction_id)
    }
    /// 終わった SAS 検証の状態を破棄する。
    pub(crate) fn sas_forget(&mut self, transaction_id: String) {
        self.sas_forget_impl(transaction_id)
    }
    /// 期限切れの SAS 検証を整理する。
    pub(crate) fn sas_expire(&mut self, now_ms: i64) -> Result<String, String> {
        self.sas_expire_impl(now_ms)
    }
    /// 受信した QR コードの内容を使って検証を進める。
    pub(crate) fn sas_scan_qr(
        &mut self,
        transaction_id: String,
        bytes: Vec<u8>,
    ) -> Result<String, String> {
        self.sas_scan_qr_impl(transaction_id, bytes)
    }
    /// 検証メッセージを Olm で暗号化する。
    pub(crate) fn sas_encrypt(
        &mut self,
        outgoing_json: String,
        claimed_json: String,
    ) -> Result<String, String> {
        self.sas_encrypt_impl(outgoing_json, claimed_json)
    }
    /// 検証済みの相手のマスター鍵に署名する。
    pub(crate) fn sas_sign_master_key(
        &mut self,
        transaction_id: String,
        master_key_json: String,
    ) -> Result<String, String> {
        self.sas_sign_master_key_impl(transaction_id, master_key_json)
    }
    /// 相手の検証完了を記録する。
    pub(crate) fn sas_confirm_accepted(&mut self, target_user_id: String, master_key: String) {
        self.sas_confirm_accepted_impl(target_user_id, master_key)
    }

    /// 処理済みの to-device イベント ID を消す。
    pub(crate) fn acknowledged(&mut self, ids_json: String) -> Result<(), String> {
        let ids: Vec<String> = serde_json::from_str(&ids_json).map_err(error_text)?;
        for id in ids {
            self.state.processed_to_device.remove(&id);
        }
        Ok(())
    }

    /// `messages` の暗号化された行を復号し、行と照合する。
    pub(crate) fn decrypt_message(&mut self, row_json: String) -> String {
        let input: DecryptInput = match serde_json::from_str(&row_json) {
            Ok(value) => value,
            Err(error) => {
                return json!({
                    "status": "undecryptable",
                    "reason": "invalid",
                    "detail": error.to_string(),
                })
                .to_string();
            }
        };
        if input.ciphertext.is_null() {
            return json!({"status": "undecryptable", "reason": "unencrypted"}).to_string();
        }
        let Some(sender_key) = input.ciphertext.get("sender_key").and_then(Value::as_str) else {
            return json!({"status": "undecryptable", "reason": "invalid"}).to_string();
        };
        let Some(session_id) = input.ciphertext.get("session_id").and_then(Value::as_str) else {
            return json!({"status": "undecryptable", "reason": "invalid"}).to_string();
        };
        let Some(epoch) = input.epoch else {
            return json!({"status": "undecryptable", "reason": "invalid"}).to_string();
        };
        let key = inbound_key(&SessionRef {
            channel_id: input.channel_id.clone(),
            sender_key: sender_key.to_owned(),
            session_id: session_id.to_owned(),
        });
        if let Err(error) = self.load_inbound(&key) {
            return json!({
                "status": "undecryptable",
                "reason": "failed",
                "detail": error,
            })
            .to_string();
        }
        let message_kind = if input.message_kind.is_empty() {
            "message".to_owned()
        } else {
            input.message_kind.clone()
        };
        let result = self.inbound.decrypt(&EncryptedMessage {
            channel_id: &input.channel_id,
            message_id: &input.message_id,
            parent_id: input.parent_id.as_deref(),
            user_id: &input.user_id,
            message_kind: &message_kind,
            epoch,
            revision: input.revision,
            ciphertext: &input.ciphertext,
        });
        match result {
            Ok(decrypted) => {
                let sender = match (decrypted.origin, decrypted.sender_verified) {
                    (SessionOrigin::Backup, _) => "unauthenticated",
                    (SessionOrigin::Olm, true) => "verified",
                    (SessionOrigin::Olm, false) => "unverified",
                };
                let revision = match decrypted.revision {
                    RevisionStatus::Latest => json!({"status": "latest"}),
                    RevisionStatus::Stale { latest } => {
                        json!({"status": "stale", "latest": latest})
                    }
                    RevisionStatus::Conflict => json!({"status": "conflict"}),
                };
                let mut output = json!({
                    "status": "decrypted",
                    "body": decrypted.payload.content.body,
                    "kind": decrypted.payload.content.kind,
                    "sender": sender,
                    "revision": revision,
                    "mentions": {
                        "user_ids": decrypted.payload.mentions.user_ids,
                        "channel": decrypted.payload.mentions.channel,
                        "here": decrypted.payload.mentions.here,
                    },
                    "attachments": decrypted.payload.attachments,
                });
                if output
                    .get("attachments")
                    .and_then(Value::as_array)
                    .is_some_and(Vec::is_empty)
                    && let Some(object) = output.as_object_mut()
                {
                    object.remove("attachments");
                }
                output.to_string()
            }
            Err(CryptoError::MissingRoomKey { .. }) => {
                json!({"status": "undecryptable", "reason": "key_missing"}).to_string()
            }
            Err(CryptoError::Rejected(zoo_crypto::Rejection::EpochMismatch)) => {
                json!({"status": "undecryptable", "reason": "stale_epoch"}).to_string()
            }
            Err(CryptoError::Rejected(_)) => {
                json!({"status": "undecryptable", "reason": "invalid"}).to_string()
            }
            Err(_) => json!({"status": "undecryptable", "reason": "failed"}).to_string(),
        }
    }

    /// 受信 Megolm セッションの世代番号を返す。
    pub(crate) fn inbound_generation(&self) -> u64 {
        self.inbound_generation
    }

    /// 暗号化チャンネルとして記憶する。
    pub(crate) fn remember_encrypted_channel(&mut self, channel_id: String) -> Result<(), String> {
        self.state.encrypted_channels.insert(channel_id);
        Ok(())
    }

    /// 暗号化チャンネル ID の一覧を返す。
    pub(crate) fn encrypted_channels(&self) -> String {
        serde_json::to_string(&self.state.encrypted_channels).unwrap_or_else(|_| "[]".to_owned())
    }

    /// Megolm のスナップショットが必要かを返す。
    pub(crate) fn megolm_needs_snapshot(
        &mut self,
        channel_id: String,
        epoch: u64,
        now_ms: u64,
    ) -> bool {
        self.megolm_needs_snapshot_impl(channel_id, epoch, now_ms)
    }
    /// 配布先の端末鍵を評価してピンを更新する。
    pub(crate) fn megolm_evaluate(
        &mut self,
        channel_id: String,
        pages_json: String,
    ) -> Result<String, String> {
        self.megolm_evaluate_impl(channel_id, pages_json)
    }
    /// 新しい TOFU ピンを保存する。
    pub(crate) fn megolm_settle_pins(
        &mut self,
        confirmed_json: String,
        discarded_json: String,
    ) -> Result<(), String> {
        self.megolm_settle_pins_impl(confirmed_json, discarded_json)
    }
    /// 送信可能な端末を記録する。
    pub(crate) fn megolm_note_recipients(
        &mut self,
        channel_id: String,
        user_ids_json: String,
    ) -> Result<String, String> {
        self.megolm_note_recipients_impl(channel_id, user_ids_json)
    }
    /// Megolm の送信セッションを開始する。
    pub(crate) fn megolm_start(
        &mut self,
        channel_id: String,
        now_ms: u64,
    ) -> Result<String, String> {
        self.megolm_start_impl(channel_id, now_ms)
    }
    /// Megolm のセッション鍵を相手端末へ配布する。
    pub(crate) fn megolm_share(
        &mut self,
        channel_id: String,
        claimed_json: String,
    ) -> Result<String, String> {
        self.megolm_share_impl(channel_id, claimed_json)
    }
    /// セッション鍵の配布完了を記録する。
    pub(crate) fn megolm_mark_shared(
        &mut self,
        channel_id: String,
        targets_json: String,
    ) -> Result<(), String> {
        self.megolm_mark_shared_impl(channel_id, targets_json)
    }
    /// Megolm の送信セッションを破棄する。
    pub(crate) fn megolm_discard(&mut self, channel_id: String) {
        self.megolm_discard_impl(channel_id)
    }
    /// 平文を AES-256-CTR で暗号化し、暗号文と `EncryptedFile` の JSON を返す。
    pub(crate) fn encrypt_attachment(
        &self,
        plaintext: Vec<u8>,
    ) -> Result<EncryptedAttachmentData, String> {
        self.encrypt_attachment_impl(plaintext)
    }
    /// `file` の形式と暗号文の SHA-256 を確かめてから復号する。
    pub(crate) fn decrypt_attachment(
        &self,
        file_json: String,
        ciphertext: Vec<u8>,
    ) -> Result<Vec<u8>, String> {
        self.decrypt_attachment_impl(file_json, ciphertext)
    }
    /// メッセージを Megolm で暗号化する。
    pub(crate) fn megolm_encrypt(
        &mut self,
        channel_id: String,
        message_json: String,
    ) -> Result<String, String> {
        self.megolm_encrypt_impl(channel_id, message_json)
    }

    /// 保存した失効の進み具合（なければ `null`）。
    pub(crate) fn revocation_status(&self) -> Result<String, String> {
        self.revocation_status_impl()
    }
    /// 端末を削除したあと、失効の記録を保存する前に止まったときの範囲と端末（なければ `null`）。
    pub(crate) fn revocation_intent(&self) -> String {
        self.revocation_intent_impl()
    }
    /// 端末失効の意図を保存する。
    pub(crate) fn save_revocation_intent(&mut self, intent_json: String) -> Result<(), String> {
        self.save_revocation_intent_impl(intent_json)
    }
    /// 端末失効の意図を消す。
    pub(crate) fn clear_revocation_intent(&mut self) {
        self.clear_revocation_intent_impl()
    }
    /// 失効を始める前に、リカバリーキーが今の SSSS のスロットで開けるか確かめる。
    pub(crate) fn check_recovery_key(
        &self,
        secret_storage_json: String,
        recovery_key: String,
    ) -> Result<(), String> {
        self.check_recovery_key_impl(secret_storage_json, recovery_key)
    }
    /// 記録がある相手（失効で署名し直す候補を集めるため）。
    pub(crate) fn trust_recorded_users(&self) -> String {
        self.trust_recorded_users_impl()
    }
    /// 失効を始める。SSSS をリカバリーキーで開け直し、署名し直す一覧を集めて新しい鍵を作る。
    pub(crate) fn revocation_begin(
        &mut self,
        recovery_key: String,
        secret_storage_json: String,
        input_json: String,
    ) -> Result<String, String> {
        self.revocation_begin_impl(recovery_key, secret_storage_json, input_json)
    }
    /// 止まった失効を、リカバリーキーで開け直した SSSS で続ける。
    pub(crate) fn revocation_resume(
        &mut self,
        recovery_key: String,
        secret_storage_json: String,
        expected_id: Option<String>,
    ) -> Result<String, String> {
        self.revocation_resume_impl(recovery_key, secret_storage_json, expected_id)
    }
    /// 失効の記録を捨てる（やり直すとき、終えたとき）。
    pub(crate) fn revocation_abandon(&mut self, expected_id: Option<String>) -> Result<(), String> {
        self.revocation_abandon_impl(expected_id)
    }
    /// 2〜5 の新しい SSSS 鍵のリカバリーキーを作り、スロットを覚える。
    pub(crate) fn revocation_new_recovery(&mut self) -> Result<String, String> {
        self.revocation_new_recovery_impl()
    }
    /// SSSS の保存の要求（2〜5 は `POST /api/e2ee/secret_storage/keys`、端末だけは `.../secrets`）。
    pub(crate) fn revocation_secret_storage_request(&self) -> Result<String, String> {
        self.revocation_secret_storage_request_impl()
    }
    /// 新しい Secret Storage の保存を記録する。
    pub(crate) fn revocation_secret_storage_saved(
        &mut self,
        secrets_revision: Option<u64>,
    ) -> Result<String, String> {
        self.revocation_secret_storage_saved_impl(secrets_revision)
    }
    /// クロス署名鍵の作成要求を返す。
    pub(crate) fn revocation_cross_signing_request(&self) -> Result<String, String> {
        self.revocation_cross_signing_request_impl()
    }
    /// クロス署名鍵の保存を記録する。
    pub(crate) fn revocation_cross_signing_saved(
        &mut self,
        secrets_revision: Option<u64>,
    ) -> Result<String, String> {
        self.revocation_cross_signing_saved_impl(secrets_revision)
    }
    /// 端末鍵への署名を返す。
    pub(crate) fn revocation_signatures(&self) -> Result<String, String> {
        self.revocation_signatures_impl()
    }
    /// 古いマスター鍵を捨てる。
    pub(crate) fn revocation_drop_stale_master_keys(
        &mut self,
        master_keys_json: String,
    ) -> Result<String, String> {
        self.revocation_drop_stale_master_keys_impl(master_keys_json)
    }
    /// 失効手順の段階を進める。
    pub(crate) fn revocation_advance(&mut self, stage: String) -> Result<String, String> {
        self.revocation_advance_impl(stage)
    }
    /// 新しいバックアップ版の要求を返す。
    pub(crate) fn revocation_backup_version_request(&self) -> Result<String, String> {
        self.revocation_backup_version_request_impl()
    }
    /// 新しいバックアップ版の作成を記録する。
    pub(crate) fn revocation_backup_created(&mut self, version: String) -> Result<String, String> {
        self.revocation_backup_created_impl(version)
    }
    /// 移行するバックアップ版の一覧を返す。
    pub(crate) fn revocation_versions_to_migrate(
        &mut self,
        versions_json: String,
    ) -> Result<String, String> {
        self.revocation_versions_to_migrate_impl(versions_json)
    }
    /// バックアップの行を新しい版へ再暗号化する。
    pub(crate) fn revocation_reencrypt(
        &mut self,
        version: String,
        rows_json: String,
    ) -> Result<String, String> {
        self.revocation_reencrypt_impl(version, rows_json)
    }
    /// バックアップ移行の証明を返す。
    pub(crate) fn revocation_upload_proof(
        &self,
        upload_key: String,
        version: String,
    ) -> Result<String, String> {
        self.revocation_upload_proof_impl(upload_key, version)
    }
    /// 失効後のバックアップを検証する。
    pub(crate) fn revocation_verify(
        &mut self,
        secret_storage_json: String,
        keys_query_json: String,
        current_version_json: String,
    ) -> Result<(), String> {
        self.revocation_verify_impl(secret_storage_json, keys_query_json, current_version_json)
    }
}

#[cfg(test)]
mod tests;
