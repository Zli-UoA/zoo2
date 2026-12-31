//! E2EE の暗号ストアとプロトコル処理を TSX に公開する nshm クラス。
//!
//! 仕様は `docs/e2ee.md`。暗号と判定は `zoo-crypto` に任せ、ここでは
//! 端末の登録、Olm の to-device、Megolm の配布・送受信、鍵の保存形式を扱う。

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
    sender_user_id: String,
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

    pub(crate) fn user_id(&self) -> String {
        self.user_id.clone()
    }

    pub(crate) fn device_id(&self) -> String {
        self.device_id.clone()
    }

    pub(crate) fn storage_key(&self) -> String {
        base64_encode(&self.storage_key)
    }

    pub(crate) fn is_registered(&self) -> bool {
        self.state.registered
    }

    pub(crate) fn has_own_keys(&self) -> bool {
        self.state.own_keys.is_some()
    }

    pub(crate) fn needs_unlock(&self) -> bool {
        self.has_own_keys() && self.state.secrets_revision.is_none()
    }

    pub(crate) fn secrets_revision(&self) -> Option<u64> {
        self.state.secrets_revision
    }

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

    pub(crate) fn registration_request(&self) -> String {
        json!({
            "device_keys": self.account.device_keys(),
            "one_time_keys": self.account.one_time_keys(),
            "fallback_keys": self.account.fallback_keys(),
        })
        .to_string()
    }

    pub(crate) fn mark_registered(&mut self) -> Result<(), String> {
        self.account.mark_keys_as_published();
        self.state.account = self.account.pickle(&self.storage_key);
        self.state.registered = true;
        Ok(())
    }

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
        let now = u64::try_from(now_ms).map_err(|_| "時刻が正しくありません".to_owned())?;
        let query: Value = serde_json::from_str(&keys_query_json).map_err(error_text)?;
        let snapshot = KeySnapshot::from_json(&query).map_err(verification_error)?;
        let identity = self.verification_identity()?;
        let (verification, outgoing) =
            SasVerification::request(identity, &snapshot, &their_user_id, now)
                .map_err(verification_error)?;
        let transaction_id = verification.transaction_id().to_owned();
        self.sas.insert(transaction_id.clone(), verification);
        Ok(self
            .sas_update_json(&transaction_id, vec![outgoing])
            .to_string())
    }

    pub(crate) fn sas_views(&self) -> String {
        serde_json::to_string(&self.sas.values().map(sas_view_json).collect::<Vec<_>>())
            .unwrap_or_else(|_| "[]".to_owned())
    }

    pub(crate) fn sas_accept(&mut self, transaction_id: String) -> Result<String, String> {
        if self.needs_unlock() {
            return Err(coded_error("SasNeedsUnlock", "解錠していません"));
        }
        let outgoing = self
            .sas
            .get_mut(&transaction_id)
            .ok_or_else(sas_unknown)?
            .accept()
            .map_err(verification_error)?;
        Ok(self.sas_update_json(&transaction_id, outgoing).to_string())
    }

    pub(crate) fn sas_start_sas(&mut self, transaction_id: String) -> Result<String, String> {
        let outgoing = self
            .sas
            .get_mut(&transaction_id)
            .ok_or_else(sas_unknown)?
            .start_sas()
            .map_err(verification_error)?;
        Ok(self.sas_update_json(&transaction_id, outgoing).to_string())
    }

    pub(crate) fn sas_confirm(&mut self, transaction_id: String) -> Result<String, String> {
        let outgoing = self
            .sas
            .get_mut(&transaction_id)
            .ok_or_else(sas_unknown)?
            .confirm()
            .map_err(verification_error)?;
        Ok(self.sas_update_json(&transaction_id, outgoing).to_string())
    }

    pub(crate) fn sas_confirm_qr(&mut self, transaction_id: String) -> Result<String, String> {
        let outgoing = self
            .sas
            .get_mut(&transaction_id)
            .ok_or_else(sas_unknown)?
            .confirm_qr_scanned()
            .map_err(verification_error)?;
        Ok(self.sas_update_json(&transaction_id, outgoing).to_string())
    }

    pub(crate) fn sas_mismatch(&mut self, transaction_id: String) -> Result<String, String> {
        let outgoing = self
            .sas
            .get_mut(&transaction_id)
            .ok_or_else(sas_unknown)?
            .mismatch();
        Ok(self.sas_update_json(&transaction_id, outgoing).to_string())
    }

    pub(crate) fn sas_cancel(&mut self, transaction_id: String) -> Result<String, String> {
        let outgoing = self
            .sas
            .get_mut(&transaction_id)
            .ok_or_else(sas_unknown)?
            .cancel();
        Ok(self.sas_update_json(&transaction_id, outgoing).to_string())
    }

    pub(crate) fn sas_forget(&mut self, transaction_id: String) {
        self.sas.remove(&transaction_id);
    }

    pub(crate) fn sas_expire(&mut self, now_ms: i64) -> Result<String, String> {
        let now = u64::try_from(now_ms).map_err(|_| "時刻が正しくありません".to_owned())?;
        let ids: Vec<String> = self.sas.keys().cloned().collect();
        let mut updates = Vec::new();
        for transaction_id in ids {
            let outgoing = self
                .sas
                .get_mut(&transaction_id)
                .map(|verification| verification.expire(now))
                .unwrap_or_default();
            if !outgoing.is_empty() {
                updates.push(self.sas_update_json(&transaction_id, outgoing));
            }
        }
        serde_json::to_string(&updates).map_err(error_text)
    }

    pub(crate) fn sas_scan_qr(
        &mut self,
        transaction_id: String,
        bytes: Vec<u8>,
    ) -> Result<String, String> {
        let outgoing = self
            .sas
            .get_mut(&transaction_id)
            .ok_or_else(sas_unknown)?
            .scan_qr_code(&bytes)
            .map_err(|error| match error {
                CryptoError::InvalidPayload(_) | CryptoError::Verification(_) => {
                    coded_error("SasRetry", "この QR コードは今の検証のものではありません")
                }
                other => verification_error(other),
            })?;
        Ok(self.sas_update_json(&transaction_id, outgoing).to_string())
    }

    pub(crate) fn sas_encrypt(
        &mut self,
        outgoing_json: String,
        claimed_json: String,
    ) -> Result<String, String> {
        let outgoing: Value = serde_json::from_str(&outgoing_json).map_err(error_text)?;
        let event_type = outgoing
            .get("type")
            .and_then(Value::as_str)
            .ok_or_else(|| "検証のメッセージの type がありません".to_owned())?;
        let content = outgoing
            .get("content")
            .cloned()
            .ok_or_else(|| "検証のメッセージの content がありません".to_owned())?;
        let device_values = outgoing
            .get("devices")
            .and_then(Value::as_array)
            .ok_or_else(|| "検証のメッセージの宛先がありません".to_owned())?;
        let devices: Vec<DeviceKeys> = device_values
            .iter()
            .map(parse_device_keys)
            .collect::<Result<_, _>>()?;
        let claimed_value: Value = serde_json::from_str(&claimed_json).map_err(error_text)?;
        let claimed = if claimed_value.is_null() {
            None
        } else {
            Some(claimed_value.as_object().cloned().unwrap_or_default())
        };
        let mut claim: BTreeMap<String, Vec<String>> = BTreeMap::new();
        for device in &devices {
            let identity = device.curve25519.to_base64();
            if self.state.outbound_olm.contains_key(&identity) {
                continue;
            }
            let has_claimed = claimed
                .as_ref()
                .and_then(|map| map.get(&device.user_id))
                .and_then(Value::as_object)
                .and_then(|devices| devices.get(&device.device_id))
                .and_then(Value::as_object)
                .is_some_and(|keys| !keys.is_empty());
            if !has_claimed {
                claim
                    .entry(device.user_id.clone())
                    .or_default()
                    .push(device.device_id.clone());
            }
        }
        if claimed.is_none() && !claim.is_empty() {
            return Ok(json!({
                "batches": [],
                "claim": claim,
                "missing": [],
            })
            .to_string());
        }
        let mut sessions: BTreeMap<String, String> = BTreeMap::new();
        let mut batch: BTreeMap<String, BTreeMap<String, Value>> = BTreeMap::new();
        let mut missing = Vec::new();
        for device in &devices {
            let identity = device.curve25519.to_base64();
            let stored = sessions
                .get(&identity)
                .or_else(|| self.state.outbound_olm.get(&identity));
            let mut olm = match stored {
                Some(pickle) => OlmSession::from_pickle(pickle, &self.account, &self.storage_key)
                    .map_err(error_text)?,
                None => {
                    let one_time_key = claimed
                        .as_ref()
                        .and_then(|map| map.get(&device.user_id))
                        .and_then(Value::as_object)
                        .and_then(|devices| devices.get(&device.device_id))
                        .and_then(Value::as_object)
                        .and_then(|keys| keys.values().next());
                    let Some(one_time_key) = one_time_key else {
                        missing.push(json!({
                            "userId": device.user_id,
                            "deviceId": device.device_id,
                        }));
                        continue;
                    };
                    match self
                        .account
                        .create_outbound_olm_session(device, one_time_key)
                    {
                        Ok(olm) => olm,
                        Err(_) => {
                            missing.push(json!({
                                "userId": device.user_id,
                                "deviceId": device.device_id,
                            }));
                            continue;
                        }
                    }
                }
            };
            let encrypted = self
                .account
                .encrypt_verification(&mut olm, device, event_type, &content)
                .map_err(error_text)?;
            batch
                .entry(device.user_id.clone())
                .or_default()
                .insert(device.device_id.clone(), encrypted);
            sessions.insert(identity, olm.pickle(&self.account, &self.storage_key));
        }
        self.state.outbound_olm.extend(sessions);
        Ok(json!({
            "batches": if batch.is_empty() { Vec::new() } else { vec![batch] },
            "claim": {},
            "missing": missing,
        })
        .to_string())
    }

    pub(crate) fn sas_sign_master_key(
        &mut self,
        transaction_id: String,
        master_key_json: String,
    ) -> Result<String, String> {
        if self.needs_unlock() {
            return Err(coded_error("SasNeedsUnlock", "解錠していません"));
        }
        let master_key: Value = serde_json::from_str(&master_key_json).map_err(error_text)?;
        let own = self
            .own_keys()?
            .ok_or_else(|| coded_error("SasNeedsUnlock", "解錠していません"))?;
        let accepted = self
            .sas
            .get(&transaction_id)
            .ok_or_else(sas_unknown)?
            .sign_master_key(&mut self.trust, &own.user_signing, &master_key)
            .map_err(verification_error)?;
        Ok(json!({
            "target_user_id": accepted.target_user_id,
            "master_key": accepted.master_key,
            "pin": accepted.pin,
            "signature": serde_json::to_value(&accepted.signature).map_err(error_text)?,
        })
        .to_string())
    }

    pub(crate) fn sas_confirm_accepted(&mut self, target_user_id: String, master_key: String) {
        self.trust
            .confirm_accepted_master_key(&target_user_id, &master_key);
    }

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

    pub(crate) fn inbound_generation(&self) -> u64 {
        self.inbound_generation
    }

    pub(crate) fn remember_encrypted_channel(&mut self, channel_id: String) -> Result<(), String> {
        self.state.encrypted_channels.insert(channel_id);
        Ok(())
    }

    pub(crate) fn encrypted_channels(&self) -> String {
        serde_json::to_string(&self.state.encrypted_channels).unwrap_or_else(|_| "[]".to_owned())
    }

    pub(crate) fn megolm_needs_snapshot(
        &mut self,
        channel_id: String,
        epoch: u64,
        now_ms: u64,
    ) -> bool {
        let Some(current) = self.outbound.get(&channel_id) else {
            return true;
        };
        if current.session.needs_rotation(now_ms, epoch) {
            self.outbound.remove(&channel_id);
            self.pending.remove(&channel_id);
            return true;
        }
        false
    }

    pub(crate) fn megolm_evaluate(
        &mut self,
        channel_id: String,
        pages_json: String,
    ) -> Result<String, String> {
        let pages: Vec<Value> = serde_json::from_str(&pages_json).map_err(error_text)?;
        let (first, rest) = pages
            .split_first()
            .ok_or_else(|| "配布先のスナップショットがありません".to_owned())?;
        if !self.has_own_keys() || self.needs_unlock() {
            return Err("needs_unlock".to_owned());
        }
        let own = self.own_keys()?.ok_or_else(|| "needs_unlock".to_owned())?;
        let epoch = json_u64(first.get("membership_epoch"))
            .ok_or_else(|| "配布先に membership_epoch がありません".to_owned())?;
        let mut snapshot = KeySnapshot::from_json(first).map_err(error_text)?;
        for page in rest {
            snapshot.extend(KeySnapshot::from_json(page).map_err(error_text)?);
        }
        let distribution = self
            .trust
            .evaluate(&snapshot, &self.device_id, Some(&own.user_signing));
        let mut undeliverable = Vec::new();
        for (user_id, user) in &distribution.users {
            let reason = match user.state {
                UserState::Trusted(_) | UserState::NeedsUnlock => None,
                UserState::NoCrossSigningKeys => Some("not_set_up"),
                UserState::InvalidCrossSigningKeys => Some("invalid_keys"),
                UserState::NeedsReverification(_) => Some("needs_reverification"),
                UserState::PinPending => Some("pin_pending"),
                UserState::Blocked => Some("blocked"),
            };
            if let Some(reason) = reason {
                undeliverable.push(json!({"userId": user_id, "reason": reason}));
            }
        }
        let user_ids: Vec<String> = distribution.users.keys().cloned().collect();
        let user_count = user_ids.len().saturating_sub(undeliverable.len());
        let device_count = distribution.devices.len();
        self.pending.insert(
            channel_id.clone(),
            PendingDistribution {
                epoch,
                devices: distribution.devices,
            },
        );
        Ok(json!({
            "epoch": epoch,
            "newPins": distribution.new_pins.iter().map(pin_to_json).collect::<Vec<_>>(),
            "undeliverable": undeliverable,
            "deviceCount": device_count,
            "userCount": user_count,
            "userIds": user_ids,
        })
        .to_string())
    }

    pub(crate) fn megolm_settle_pins(
        &mut self,
        confirmed_json: String,
        discarded_json: String,
    ) -> Result<(), String> {
        let confirmed: Vec<Value> = serde_json::from_str(&confirmed_json).map_err(error_text)?;
        let discarded: Vec<Value> = serde_json::from_str(&discarded_json).map_err(error_text)?;
        for value in confirmed {
            let pin = pin_from_json(&value)?;
            self.trust.confirm_tofu_pin(&pin);
        }
        for value in discarded {
            let pin = pin_from_json(&value)?;
            self.trust.discard_tofu_pin(&pin);
        }
        Ok(())
    }

    pub(crate) fn megolm_note_recipients(
        &mut self,
        channel_id: String,
        user_ids_json: String,
    ) -> Result<String, String> {
        let mut next: Vec<String> = serde_json::from_str(&user_ids_json).map_err(error_text)?;
        next.sort();
        next.dedup();
        let previous = self.state.recipients.get(&channel_id).cloned();
        if previous.as_ref() != Some(&next) {
            self.state
                .recipients
                .insert(channel_id.clone(), next.clone());
        }
        let Some(previous) = previous else {
            return Ok("[]".to_owned());
        };
        let known: BTreeSet<&String> = previous.iter().collect();
        let added: Vec<String> = next.into_iter().filter(|id| !known.contains(id)).collect();
        Ok(serde_json::to_string(&added).map_err(error_text)?)
    }

    pub(crate) fn megolm_start(
        &mut self,
        channel_id: String,
        now_ms: u64,
    ) -> Result<String, String> {
        let epoch = self
            .pending
            .get(&channel_id)
            .ok_or_else(|| "no_snapshot".to_owned())?
            .epoch;
        if self
            .outbound
            .get(&channel_id)
            .is_some_and(|current| current.session.epoch() != epoch)
        {
            self.outbound.remove(&channel_id);
        }
        let mut created = false;
        if !self.outbound.contains_key(&channel_id) {
            let session = OutboundSession::new(&channel_id, epoch, now_ms);
            let session_ref = SessionRef {
                channel_id: channel_id.clone(),
                sender_key: self.account.identity_keys().curve25519.to_base64(),
                session_id: session.session_id(),
            };
            let key = inbound_key(&session_ref);
            self.load_inbound(&key)?;
            self.inbound.add_outbound(&self.account, &session);
            if let Some(pickle) =
                self.inbound
                    .pickle_session(&session_ref, &self.account, &self.storage_key)
            {
                self.state.inbound_sessions.insert(key.clone(), pickle);
                self.state.pending_backup_sessions.insert(key);
            }
            self.inbound_generation += 1;
            self.outbound.insert(
                channel_id.clone(),
                Outbound {
                    session,
                    shared: BTreeSet::new(),
                },
            );
            created = true;
        }
        let current = self
            .outbound
            .get(&channel_id)
            .ok_or_else(|| "no_outbound_session".to_owned())?;
        let pending = self
            .pending
            .get(&channel_id)
            .ok_or_else(|| "no_snapshot".to_owned())?;
        let mut claim: BTreeMap<String, Vec<String>> = BTreeMap::new();
        let mut pending_count = 0usize;
        for device in &pending.devices {
            if current
                .shared
                .contains(&(device.user_id.clone(), device.device_id.clone()))
            {
                continue;
            }
            pending_count += 1;
            if !self
                .state
                .outbound_olm
                .contains_key(&device.curve25519.to_base64())
            {
                claim
                    .entry(device.user_id.clone())
                    .or_default()
                    .push(device.device_id.clone());
            }
        }
        Ok(json!({
            "created": created,
            "pending": pending_count,
            "claim": claim,
        })
        .to_string())
    }

    pub(crate) fn megolm_share(
        &mut self,
        channel_id: String,
        claimed_json: String,
    ) -> Result<String, String> {
        let claimed: Value = serde_json::from_str(&claimed_json)
            .map_err(|e| format!("keys/claim を読めません: {e}"))?;
        let claimed = claimed.as_object().cloned().unwrap_or_default();
        let (Some(pending), Some(current)) = (
            self.pending.get(&channel_id),
            self.outbound.get(&channel_id),
        ) else {
            return Err("no_outbound_session".to_owned());
        };
        let room_key = current.session.room_key();
        let mut messages: BTreeMap<String, BTreeMap<String, Value>> = BTreeMap::new();
        let mut missing = Vec::new();
        let mut sessions: BTreeMap<String, String> = BTreeMap::new();
        for device in &pending.devices {
            if current
                .shared
                .contains(&(device.user_id.clone(), device.device_id.clone()))
            {
                continue;
            }
            let identity = device.curve25519.to_base64();
            let stored = sessions
                .get(&identity)
                .or_else(|| self.state.outbound_olm.get(&identity));
            let mut olm = match stored {
                Some(pickle) => OlmSession::from_pickle(pickle, &self.account, &self.storage_key)
                    .map_err(error_text)?,
                None => {
                    let one_time_key = claimed
                        .get(&device.user_id)
                        .and_then(|devices| devices.get(&device.device_id))
                        .and_then(Value::as_object)
                        .and_then(|keys| keys.values().next());
                    let Some(one_time_key) = one_time_key else {
                        missing.push(json!({
                            "user_id": device.user_id,
                            "device_id": device.device_id,
                        }));
                        continue;
                    };
                    match self
                        .account
                        .create_outbound_olm_session(device, one_time_key)
                    {
                        Ok(olm) => olm,
                        Err(_) => {
                            missing.push(json!({
                                "user_id": device.user_id,
                                "device_id": device.device_id,
                            }));
                            continue;
                        }
                    }
                }
            };
            let content = self
                .account
                .encrypt_room_key(&mut olm, device, &room_key)
                .map_err(error_text)?;
            messages
                .entry(device.user_id.clone())
                .or_default()
                .insert(device.device_id.clone(), content);
            sessions.insert(identity, olm.pickle(&self.account, &self.storage_key));
        }
        self.state.outbound_olm.extend(sessions);
        Ok(json!({
            "messages": messages,
            "missing": missing,
        })
        .to_string())
    }

    pub(crate) fn megolm_mark_shared(
        &mut self,
        channel_id: String,
        targets_json: String,
    ) -> Result<(), String> {
        let targets: Vec<Value> = serde_json::from_str(&targets_json).map_err(error_text)?;
        let Some(current) = self.outbound.get_mut(&channel_id) else {
            return Ok(());
        };
        for target in targets {
            let user_id = target
                .get("user_id")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned();
            let device_id = target
                .get("device_id")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned();
            if !user_id.is_empty() && !device_id.is_empty() {
                current.shared.insert((user_id, device_id));
            }
        }
        Ok(())
    }

    pub(crate) fn megolm_discard(&mut self, channel_id: String) {
        self.outbound.remove(&channel_id);
    }

    /// 平文を AES-256-CTR で暗号化し、暗号文と `EncryptedFile` の JSON を返す。
    pub(crate) fn encrypt_attachment(
        &self,
        plaintext: Vec<u8>,
    ) -> Result<EncryptedAttachmentData, String> {
        let encrypted = zoo_crypto::encrypt_attachment(&plaintext);
        Ok(EncryptedAttachmentData {
            ciphertext: encrypted.ciphertext,
            file: serde_json::to_string(&encrypted.file).map_err(error_text)?,
        })
    }

    /// `file` の形式と暗号文の SHA-256 を確かめてから復号する。
    pub(crate) fn decrypt_attachment(
        &self,
        file_json: String,
        ciphertext: Vec<u8>,
    ) -> Result<Vec<u8>, String> {
        let file: EncryptedFile = serde_json::from_str(&file_json).map_err(error_text)?;
        zoo_crypto::decrypt_attachment(&file, &ciphertext).map_err(error_text)
    }

    pub(crate) fn megolm_encrypt(
        &mut self,
        channel_id: String,
        message_json: String,
    ) -> Result<String, String> {
        let message: Value = serde_json::from_str(&message_json).map_err(error_text)?;
        let message_id = message
            .get("message_id")
            .and_then(Value::as_str)
            .ok_or_else(|| "message_id がありません".to_owned())?
            .to_owned();
        let parent_id = message
            .get("parent_id")
            .and_then(Value::as_str)
            .map(str::to_owned);
        let revision = message.get("revision").and_then(Value::as_u64).unwrap_or(0);
        let body = message
            .get("body")
            .and_then(Value::as_str)
            .ok_or_else(|| "body がありません".to_owned())?
            .to_owned();
        let kind = message
            .get("kind")
            .and_then(Value::as_str)
            .unwrap_or("message")
            .to_owned();
        let mentions_value = message.get("mentions").cloned().unwrap_or(Value::Null);
        let attachments: Vec<AttachmentInfo> = match message.get("attachments") {
            None | Some(Value::Null) => Vec::new(),
            Some(value @ Value::Array(_)) => serde_json::from_value(value.clone())
                .map_err(|error| format!("attachments を読めません: {error}"))?,
            Some(_) => return Err("attachments は配列にしてください".to_owned()),
        };
        let string_list = |field: &str| -> Vec<String> {
            mentions_value
                .get(field)
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .filter_map(|item| item.as_str().map(str::to_owned))
                .collect()
        };
        let mentions = CryptoMentions {
            user_ids: string_list("user_ids"),
            channel: mentions_value
                .get("channel")
                .and_then(Value::as_bool)
                .unwrap_or(false),
            here: mentions_value
                .get("here")
                .and_then(Value::as_bool)
                .unwrap_or(false),
        };
        let outgoing = OutgoingMessage {
            message_id,
            parent_id,
            revision,
            content: MessageContent {
                body,
                format: "mfm".to_owned(),
                kind,
            },
            mentions,
            attachments,
        };
        let current = self
            .outbound
            .get_mut(&channel_id)
            .ok_or_else(|| "no_outbound_session".to_owned())?;
        let ciphertext = current
            .session
            .encrypt(&self.account, &outgoing)
            .map_err(error_text)?;
        Ok(json!({
            "ciphertext": ciphertext,
            "epoch": current.session.epoch(),
        })
        .to_string())
    }

    // ------------------------------------------------------------------
    // 端末の失効（docs/e2ee.md の「失効の手順」。#362）

    fn stored_revocation_state(&self) -> Result<Option<RevocationState>, String> {
        self.state
            .revocation
            .as_deref()
            .map(|sealed| {
                RevocationState::from_pickle(sealed, &self.account, &self.storage_key)
                    .map_err(error_text)
            })
            .transpose()
    }

    fn unlock_secret_storage_for_revocation(
        &self,
        secret_storage_json: &str,
        recovery_key: &str,
    ) -> Result<UnlockedSecretStorage, String> {
        let response: Value = serde_json::from_str(secret_storage_json).map_err(error_text)?;
        let storage = SecretStorage::from_json(&self.user_id, &response)
            .map_err(error_text)?
            .ok_or_else(|| "Secret Storage がありません".to_owned())?;
        let recovery = RecoveryKey::parse(recovery_key).map_err(error_text)?;
        storage
            .unlock_with_recovery_key(&recovery)
            .map_err(error_text)
    }

    fn store_revocation_sealed(&mut self) -> Result<(), String> {
        let revocation = self
            .revocation
            .as_ref()
            .ok_or_else(|| "失効を始めていません".to_owned())?;
        let sealed = revocation.state().pickle(&self.account, &self.storage_key);
        self.state.revocation = Some(sealed);
        Ok(())
    }

    /// 保存した失効の進み具合（なければ `null`）。
    pub(crate) fn revocation_status(&self) -> Result<String, String> {
        Ok(self
            .stored_revocation_state()?
            .map(|state| revocation_summary(&state).to_string())
            .unwrap_or_else(|| "null".to_owned()))
    }

    /// 端末を削除したあと、失効の記録を保存する前に止まったときの範囲と端末（なければ `null`）。
    pub(crate) fn revocation_intent(&self) -> String {
        self.state
            .revocation_intent
            .clone()
            .unwrap_or_else(|| "null".to_owned())
    }

    pub(crate) fn save_revocation_intent(&mut self, intent_json: String) -> Result<(), String> {
        let _: Value = serde_json::from_str(&intent_json).map_err(error_text)?;
        self.state.revocation_intent = Some(intent_json);
        Ok(())
    }

    pub(crate) fn clear_revocation_intent(&mut self) {
        self.state.revocation_intent = None;
    }

    /// 失効を始める前に、リカバリーキーが今の SSSS のスロットで開けるか確かめる。
    pub(crate) fn check_recovery_key(
        &self,
        secret_storage_json: String,
        recovery_key: String,
    ) -> Result<(), String> {
        self.unlock_secret_storage_for_revocation(&secret_storage_json, &recovery_key)
            .map(|_| ())
    }

    /// 記録がある相手（失効で署名し直す候補を集めるため）。
    pub(crate) fn trust_recorded_users(&self) -> String {
        let users: Vec<&String> = self.trust.records().map(|(user, _)| user).collect();
        serde_json::to_string(&users).unwrap_or_else(|_| "[]".to_owned())
    }

    /// 失効を始める。SSSS をリカバリーキーで開け直し、署名し直す一覧を集めて新しい鍵を作る。
    pub(crate) fn revocation_begin(
        &mut self,
        recovery_key: String,
        secret_storage_json: String,
        input_json: String,
    ) -> Result<String, String> {
        let input: RevocationBeginInput = serde_json::from_str(&input_json).map_err(error_text)?;
        if let Some(existing) = self.stored_revocation_state()? {
            let allowed = input
                .replacing
                .as_deref()
                .is_some_and(|id| id == revocation_id(&existing));
            if !allowed {
                return Err(coded_error(
                    "RevocationPending",
                    "終わっていない失効があります",
                ));
            }
        }
        let scope = parse_revocation_scope(&input.scope)?;
        let server = ServerKeyState::from_json(&self.user_id, &input.keys_query, &input.versions)
            .map_err(error_text)?;
        let signatures: Vec<KeySignature> = match input.targets_query.get("signatures") {
            None | Some(Value::Null) => Vec::new(),
            Some(value) => serde_json::from_value(value.clone()).map_err(error_text)?,
        };
        let master_keys: BTreeMap<String, Value> = match input.targets_query.get("master_keys") {
            None | Some(Value::Null) => BTreeMap::new(),
            Some(value) => serde_json::from_value(value.clone()).map_err(error_text)?,
        };
        let unlocked =
            self.unlock_secret_storage_for_revocation(&secret_storage_json, &recovery_key)?;
        let own = self.own_keys()?;
        let revocation = Revocation::begin(RevocationInput {
            scope,
            unlocked: &unlocked,
            trust: &self.trust,
            server: &server,
            pins: &input.pins,
            signatures: &signatures,
            master_keys: &master_keys,
            local_backup_key: own.as_ref().map(|keys| &keys.backup_key),
            old_user_signing: own.as_ref().map(|keys| &keys.user_signing),
            deleted_devices: input.deleted_devices,
        })
        .map_err(revocation_error)?;
        let summary = revocation_summary(revocation.state()).to_string();
        let sealed = revocation.state().pickle(&self.account, &self.storage_key);
        self.state.revocation = Some(sealed);
        self.state.revocation_intent = None;
        self.revocation = Some(revocation);
        self.revocation_slots.clear();
        self.revocation_migration.clear();
        Ok(summary)
    }

    /// 止まった失効を、リカバリーキーで開け直した SSSS で続ける。
    pub(crate) fn revocation_resume(
        &mut self,
        recovery_key: String,
        secret_storage_json: String,
        expected_id: Option<String>,
    ) -> Result<String, String> {
        let state = self
            .stored_revocation_state()?
            .ok_or_else(|| "続ける失効がありません".to_owned())?;
        if let Some(expected) = expected_id.as_deref()
            && revocation_id(&state) != expected
        {
            return Err(coded_error(
                "RevocationChanged",
                "続けようとした失効が別の失効に置き換わりました",
            ));
        }
        let unlocked =
            self.unlock_secret_storage_for_revocation(&secret_storage_json, &recovery_key)?;
        let revocation = Revocation::resume(state, &unlocked).map_err(revocation_error)?;
        let summary = revocation_summary(revocation.state()).to_string();
        self.revocation = Some(revocation);
        self.revocation_slots.clear();
        self.revocation_migration.clear();
        Ok(summary)
    }

    /// 失効の記録を捨てる（やり直すとき、終えたとき）。
    pub(crate) fn revocation_abandon(&mut self, expected_id: Option<String>) -> Result<(), String> {
        if let Some(expected) = expected_id.as_deref()
            && let Some(state) = self.stored_revocation_state()?
            && revocation_id(&state) != expected
        {
            return Err(coded_error(
                "RevocationChanged",
                "捨てようとした失効が別の失効に置き換わりました",
            ));
        }
        self.state.revocation = None;
        self.state.revocation_intent = None;
        self.revocation = None;
        self.revocation_slots.clear();
        self.revocation_migration.clear();
        Ok(())
    }

    /// 2〜5 の新しい SSSS 鍵のリカバリーキーを作り、スロットを覚える。
    pub(crate) fn revocation_new_recovery(&mut self) -> Result<String, String> {
        let revocation = self
            .revocation
            .as_ref()
            .ok_or_else(|| "失効を始めていません".to_owned())?;
        let recovery = RecoveryKey::generate();
        let slot = KeySlot::new_recovery(&self.user_id, revocation.ssss_key(), &recovery)
            .map_err(error_text)?;
        let recovery_display = recovery.to_display().as_str().to_owned();
        self.revocation_slots
            .retain(|existing| existing.kind != SlotKind::Recovery);
        self.revocation_slots.push(slot);
        Ok(recovery_display)
    }

    /// SSSS の保存の要求（2〜5 は `POST /api/e2ee/secret_storage/keys`、端末だけは `.../secrets`）。
    pub(crate) fn revocation_secret_storage_request(&self) -> Result<String, String> {
        let revocation = self
            .revocation
            .as_ref()
            .ok_or_else(|| "失効を始めていません".to_owned())?;
        let body = revocation
            .secret_storage_request(&self.revocation_slots)
            .map_err(error_text)?;
        Ok(body.to_string())
    }

    pub(crate) fn revocation_secret_storage_saved(
        &mut self,
        secrets_revision: Option<u64>,
    ) -> Result<String, String> {
        let (summary, scope) = {
            let revocation = self
                .revocation
                .as_mut()
                .ok_or_else(|| "失効を始めていません".to_owned())?;
            revocation.secret_storage_saved(secrets_revision);
            (
                revocation_summary(revocation.state()).to_string(),
                revocation.state().scope,
            )
        };
        self.store_revocation_sealed()?;
        if scope == RevocationScope::Full {
            self.setup = None;
        }
        Ok(summary)
    }

    pub(crate) fn revocation_cross_signing_request(&self) -> Result<String, String> {
        let revocation = self
            .revocation
            .as_ref()
            .ok_or_else(|| "失効を始めていません".to_owned())?;
        Ok(revocation.cross_signing_request().to_string())
    }

    pub(crate) fn revocation_cross_signing_saved(
        &mut self,
        secrets_revision: Option<u64>,
    ) -> Result<String, String> {
        let mut trust =
            TrustStore::from_json(&self.trust.to_json(), &self.user_id).map_err(error_text)?;
        let (summary, sealed, own_keys, trust_store) = {
            let revocation = self
                .revocation
                .as_mut()
                .ok_or_else(|| "失効を始めていません".to_owned())?;
            revocation.advance(RevocationStage::CrossSigningSaved);
            let keys = &revocation.secrets().cross_signing;
            trust
                .apply_revocation(&keys.master, &keys.user_signing, &revocation.state().resign)
                .map_err(error_text)?;
            let own_keys = revocation
                .secrets()
                .own_keys()
                .pickle(&self.account, &self.storage_key);
            let trust_store = trust.pickle(&self.account, &self.storage_key);
            let summary = revocation_summary(revocation.state()).to_string();
            let sealed = revocation.state().pickle(&self.account, &self.storage_key);
            (summary, sealed, own_keys, trust_store)
        };
        self.state.own_keys = Some(own_keys);
        self.state.secrets_revision = secrets_revision;
        self.state.trust_store = Some(trust_store);
        self.state.revocation = Some(sealed);
        self.trust = trust;
        if let Some(backup) = &mut self.backup_state {
            backup.set_secrets_revision(secrets_revision);
            backup.suspend();
        }
        Ok(summary)
    }

    pub(crate) fn revocation_signatures(&self) -> Result<String, String> {
        let revocation = self
            .revocation
            .as_ref()
            .ok_or_else(|| "失効を始めていません".to_owned())?;
        let signatures = revocation
            .signatures(&self.account.device_keys())
            .map_err(error_text)?;
        Ok(json!({
            "device": signatures.device,
            "master_keys": signatures.master_keys,
            "pins": signatures.pins,
        })
        .to_string())
    }

    pub(crate) fn revocation_drop_stale_master_keys(
        &mut self,
        master_keys_json: String,
    ) -> Result<String, String> {
        let master_keys: BTreeMap<String, Value> =
            serde_json::from_str(&master_keys_json).map_err(error_text)?;
        let dropped = {
            let revocation = self
                .revocation
                .as_mut()
                .ok_or_else(|| "失効を始めていません".to_owned())?;
            revocation.drop_stale_master_keys(&master_keys)
        };
        if !dropped.is_empty() {
            self.store_revocation_sealed()?;
        }
        Ok(serde_json::to_string(&dropped).unwrap_or_else(|_| "[]".to_owned()))
    }

    pub(crate) fn revocation_advance(&mut self, stage: String) -> Result<String, String> {
        let target = match stage.as_str() {
            "signatures_saved" => RevocationStage::SignaturesSaved,
            "migrated" => RevocationStage::Migrated,
            _ => return Err(format!("進められない段です: {stage}")),
        };
        let summary = {
            let revocation = self
                .revocation
                .as_mut()
                .ok_or_else(|| "失効を始めていません".to_owned())?;
            revocation.advance(target);
            revocation_summary(revocation.state()).to_string()
        };
        self.store_revocation_sealed()?;
        Ok(summary)
    }

    pub(crate) fn revocation_backup_version_request(&self) -> Result<String, String> {
        let revocation = self
            .revocation
            .as_ref()
            .ok_or_else(|| "失効を始めていません".to_owned())?;
        Ok(revocation
            .backup_version_request()
            .map_err(error_text)?
            .to_string())
    }

    pub(crate) fn revocation_backup_created(&mut self, version: String) -> Result<String, String> {
        let summary = {
            let revocation = self
                .revocation
                .as_mut()
                .ok_or_else(|| "失効を始めていません".to_owned())?;
            revocation.backup_created(version);
            revocation_summary(revocation.state()).to_string()
        };
        self.store_revocation_sealed()?;
        Ok(summary)
    }

    pub(crate) fn revocation_versions_to_migrate(
        &mut self,
        versions_json: String,
    ) -> Result<String, String> {
        let versions: Value = serde_json::from_str(&versions_json).map_err(error_text)?;
        let server =
            ServerKeyState::from_json(&self.user_id, &json!({}), &versions).map_err(error_text)?;
        let revocation = self
            .revocation
            .as_ref()
            .ok_or_else(|| "失効を始めていません".to_owned())?;
        let pairs = revocation.versions_to_migrate(&server.backup_versions);
        self.revocation_migration.clear();
        let mut names = Vec::with_capacity(pairs.len());
        for (version, key) in pairs {
            names.push(version.clone());
            self.revocation_migration.insert(version, key);
        }
        Ok(serde_json::to_string(&names).unwrap_or_else(|_| "[]".to_owned()))
    }

    pub(crate) fn revocation_reencrypt(
        &mut self,
        version: String,
        rows_json: String,
    ) -> Result<String, String> {
        let values: Vec<Value> = serde_json::from_str(&rows_json).map_err(error_text)?;
        let mut rows = Vec::with_capacity(values.len());
        for value in values {
            let row: BackupRow = match value {
                Value::String(text) => serde_json::from_str(&text).map_err(error_text)?,
                other => serde_json::from_value(other).map_err(error_text)?,
            };
            rows.push(row);
        }
        let old_key = self
            .revocation_migration
            .get(&version)
            .cloned()
            .ok_or_else(|| format!("版 {version} の鍵がありません"))?;
        let (out, dropped) = {
            let revocation = self
                .revocation
                .as_mut()
                .ok_or_else(|| "失効を始めていません".to_owned())?;
            let (out, dropped) = revocation.reencrypt_rows(&old_key, &rows);
            revocation.record_dropped(&version, dropped);
            (out, dropped)
        };
        self.store_revocation_sealed()?;
        Ok(json!({
            "rows": out,
            "dropped": dropped,
        })
        .to_string())
    }

    pub(crate) fn revocation_upload_proof(
        &self,
        upload_key: String,
        version: String,
    ) -> Result<String, String> {
        let revocation = self
            .revocation
            .as_ref()
            .ok_or_else(|| "失効を始めていません".to_owned())?;
        let upload_key = Curve25519PublicKey::from_base64(&upload_key).map_err(error_text)?;
        revocation
            .secrets()
            .backup_key
            .upload_proof(&upload_key, &self.user_id, &version)
            .map_err(error_text)
    }

    pub(crate) fn revocation_verify(
        &mut self,
        secret_storage_json: String,
        keys_query_json: String,
        current_version_json: String,
    ) -> Result<(), String> {
        let secret_storage: Value =
            serde_json::from_str(&secret_storage_json).map_err(error_text)?;
        let keys_query: Value = serde_json::from_str(&keys_query_json).map_err(error_text)?;
        let current_version: Value =
            serde_json::from_str(&current_version_json).map_err(error_text)?;
        let revocation = self
            .revocation
            .as_ref()
            .ok_or_else(|| "失効を始めていません".to_owned())?;
        revocation
            .verify(&secret_storage, &keys_query, &current_version)
            .map_err(|error| revocation_error(error))?;
        self.state.revocation = None;
        self.state.revocation_intent = None;
        self.revocation = None;
        self.revocation_slots.clear();
        self.revocation_migration.clear();
        self.setup = None;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct TestDevice {
        store: E2eeStore,
        device: Value,
        cross: Value,
        signature: Value,
        one_time_keys: Value,
    }

    fn setup_device(user_id: &str) -> TestDevice {
        let mut store = E2eeStore::new(user_id.to_owned(), None, None).expect("new store");
        let begin: Value = serde_json::from_str(&store.begin_setup().unwrap()).unwrap();
        assert!(begin["recoveryKey"].is_string());
        let plan: Value = serde_json::from_str(
            &store
                .plan_resume("{}".to_owned(), json!({"versions": []}).to_string())
                .unwrap(),
        )
        .unwrap();
        store.complete_setup(Some(1)).unwrap();
        let registration: Value = serde_json::from_str(&store.registration_request()).unwrap();
        TestDevice {
            device: serde_json::from_str(&store.device_keys()).unwrap(),
            cross: plan["crossSigning"].clone(),
            signature: plan["deviceSignature"].clone(),
            one_time_keys: registration["one_time_keys"].clone(),
            store,
        }
    }

    fn server_signature(user_id: &str, signature: &Value) -> Value {
        json!({
            "signer_user_id": user_id,
            "signer_key_id": signature["signer_key_id"],
            "target_user_id": signature["target_user_id"],
            "target_key_id": signature["target_key_id"],
            "signature": signature["signature"],
        })
    }

    fn claimed_for(user_id: &str, device_id: &str, one_time_keys: &Value) -> Value {
        let key_id = one_time_keys
            .as_object()
            .and_then(|map| map.keys().next())
            .expect("one-time key");
        json!({
            user_id: {
                device_id: {
                    key_id.clone(): one_time_keys[key_id].clone(),
                },
            },
        })
    }

    fn relay(
        from: &mut E2eeStore,
        to: &mut E2eeStore,
        from_id: &str,
        to_id: &str,
        from_claimed: &Value,
        to_claimed: &Value,
        query: &Value,
        outgoing: &[Value],
        counter: &mut usize,
        now: i64,
    ) {
        for item in outgoing {
            let mut encrypted: Value = serde_json::from_str(
                &from
                    .sas_encrypt(item.to_string(), "null".to_owned())
                    .unwrap(),
            )
            .unwrap();
            if encrypted["batches"].as_array().is_none_or(Vec::is_empty) {
                encrypted = serde_json::from_str(
                    &from
                        .sas_encrypt(item.to_string(), to_claimed.to_string())
                        .unwrap(),
                )
                .unwrap();
            }
            assert!(encrypted["missing"].as_array().unwrap().is_empty());
            for batch in encrypted["batches"].as_array().unwrap() {
                let content = batch
                    .as_object()
                    .and_then(|map| map.values().next())
                    .and_then(Value::as_object)
                    .and_then(|map| map.values().next())
                    .expect("encrypted content")
                    .clone();
                let rows = json!([{
                    "id": format!("td-{}", *counter),
                    "sender_user_id": from_id,
                    "type": "m.room.encrypted",
                    "content": content,
                }]);
                *counter += 1;
                let processed: Value = serde_json::from_str(
                    &to.process_to_device(rows.to_string(), query.to_string(), Some(now))
                        .unwrap(),
                )
                .unwrap();
                for update in processed["verificationUpdates"].as_array().unwrap() {
                    let reply = update["outgoing"].as_array().cloned().unwrap_or_default();
                    if !reply.is_empty() {
                        relay(
                            to,
                            from,
                            to_id,
                            from_id,
                            to_claimed,
                            from_claimed,
                            query,
                            &reply,
                            counter,
                            now,
                        );
                    }
                }
            }
        }
    }

    fn view_of(store: &E2eeStore) -> Value {
        let mut views: Value = serde_json::from_str(&store.sas_views()).unwrap();
        views.as_array_mut().unwrap().remove(0)
    }

    #[test]
    fn verifies_a_user_with_qr_code_and_saves_the_signature() {
        let user_a = "11111111-1111-4111-8111-111111111111";
        let user_b = "22222222-2222-4222-8222-222222222222";
        let mut a = setup_device(user_a);
        let mut b = setup_device(user_b);
        let device_a = a.store.device_id();
        let device_b = b.store.device_id();
        let query = json!({
            "device_keys": {
                user_a: { device_a.clone(): a.device },
                user_b: { device_b.clone(): b.device },
            },
            "master_keys": { user_a: a.cross["master_key"], user_b: b.cross["master_key"] },
            "self_signing_keys": {
                user_a: a.cross["self_signing_key"],
                user_b: b.cross["self_signing_key"],
            },
            "user_signing_keys": {
                user_a: a.cross["user_signing_key"],
                user_b: b.cross["user_signing_key"],
            },
            "signatures": [
                server_signature(user_a, &a.signature),
                server_signature(user_b, &b.signature),
            ],
            "tofu_pins": {},
        });
        let claimed_a = claimed_for(user_a, &device_a, &a.one_time_keys);
        let claimed_b = claimed_for(user_b, &device_b, &b.one_time_keys);
        let now = 1_700_000_000_000i64;
        let mut counter = 0usize;

        let request: Value = serde_json::from_str(
            &a.store
                .sas_request(user_b.to_owned(), query.to_string(), now)
                .unwrap(),
        )
        .unwrap();
        let txn = request["view"]["transaction_id"]
            .as_str()
            .unwrap()
            .to_owned();
        assert_eq!(request["view"]["phase"], "requested");
        assert!(request["view"]["qr"]["rows"].is_array());
        relay(
            &mut a.store,
            &mut b.store,
            user_a,
            user_b,
            &claimed_a,
            &claimed_b,
            &query,
            request["outgoing"].as_array().unwrap(),
            &mut counter,
            now,
        );
        assert_eq!(view_of(&b.store)["phase"], "incoming");

        let accept: Value =
            serde_json::from_str(&b.store.sas_accept(txn.clone()).unwrap()).unwrap();
        relay(
            &mut b.store,
            &mut a.store,
            user_b,
            user_a,
            &claimed_b,
            &claimed_a,
            &query,
            accept["outgoing"].as_array().unwrap(),
            &mut counter,
            now,
        );
        let a_view = view_of(&a.store);
        assert_eq!(a_view["phase"], "choose_method");

        let qr_bytes = a.store.sas.get(&txn).unwrap().qr_code().expect("QR");
        let scan: Value =
            serde_json::from_str(&b.store.sas_scan_qr(txn.clone(), qr_bytes).unwrap()).unwrap();
        assert_eq!(scan["view"]["phase"], "qr_scanned");
        relay(
            &mut b.store,
            &mut a.store,
            user_b,
            user_a,
            &claimed_b,
            &claimed_a,
            &query,
            scan["outgoing"].as_array().unwrap(),
            &mut counter,
            now,
        );
        assert_eq!(view_of(&a.store)["phase"], "qr_confirm");

        let confirm: Value =
            serde_json::from_str(&a.store.sas_confirm_qr(txn.clone()).unwrap()).unwrap();
        assert_eq!(confirm["view"]["phase"], "done");
        relay(
            &mut a.store,
            &mut b.store,
            user_a,
            user_b,
            &claimed_a,
            &claimed_b,
            &query,
            confirm["outgoing"].as_array().unwrap(),
            &mut counter,
            now,
        );
        let b_done = view_of(&b.store);
        assert_eq!(b_done["phase"], "done");
        let expected = a.cross["master_key"]["keys"]
            .as_object()
            .unwrap()
            .values()
            .next()
            .unwrap()
            .as_str()
            .unwrap();
        assert_eq!(b_done["verified_master_key"], expected);
        let accepted: Value = serde_json::from_str(
            &b.store
                .sas_sign_master_key(txn.clone(), a.cross["master_key"].to_string())
                .unwrap(),
        )
        .unwrap();
        assert_eq!(accepted["target_user_id"], user_a);
        assert_eq!(accepted["pin"]["target_user_id"], user_a);
        b.store.sas_confirm_accepted(
            user_a.to_owned(),
            accepted["master_key"].as_str().unwrap().to_owned(),
        );
        assert_eq!(view_of(&a.store)["phase"], "done");
    }
}
