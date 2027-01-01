use super::*;

impl E2eeStore {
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

    pub(super) fn revocation_status_impl(&self) -> Result<String, String> {
        Ok(self
            .stored_revocation_state()?
            .map(|state| revocation_summary(&state).to_string())
            .unwrap_or_else(|| "null".to_owned()))
    }

    pub(super) fn revocation_intent_impl(&self) -> String {
        self.state
            .revocation_intent
            .clone()
            .unwrap_or_else(|| "null".to_owned())
    }

    pub(super) fn save_revocation_intent_impl(&mut self, intent_json: String) -> Result<(), String> {
        let _: Value = serde_json::from_str(&intent_json).map_err(error_text)?;
        self.state.revocation_intent = Some(intent_json);
        Ok(())
    }

    pub(super) fn clear_revocation_intent_impl(&mut self) {
        self.state.revocation_intent = None;
    }

    pub(super) fn check_recovery_key_impl(
        &self,
        secret_storage_json: String,
        recovery_key: String,
    ) -> Result<(), String> {
        self.unlock_secret_storage_for_revocation(&secret_storage_json, &recovery_key)
            .map(|_| ())
    }

    pub(super) fn trust_recorded_users_impl(&self) -> String {
        let users: Vec<&String> = self.trust.records().map(|(user, _)| user).collect();
        serde_json::to_string(&users).unwrap_or_else(|_| "[]".to_owned())
    }

    pub(super) fn revocation_begin_impl(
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

    pub(super) fn revocation_resume_impl(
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

    pub(super) fn revocation_abandon_impl(&mut self, expected_id: Option<String>) -> Result<(), String> {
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

    pub(super) fn revocation_new_recovery_impl(&mut self) -> Result<String, String> {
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

    pub(super) fn revocation_secret_storage_request_impl(&self) -> Result<String, String> {
        let revocation = self
            .revocation
            .as_ref()
            .ok_or_else(|| "失効を始めていません".to_owned())?;
        let body = revocation
            .secret_storage_request(&self.revocation_slots)
            .map_err(error_text)?;
        Ok(body.to_string())
    }

    pub(super) fn revocation_secret_storage_saved_impl(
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

    pub(super) fn revocation_cross_signing_request_impl(&self) -> Result<String, String> {
        let revocation = self
            .revocation
            .as_ref()
            .ok_or_else(|| "失効を始めていません".to_owned())?;
        Ok(revocation.cross_signing_request().to_string())
    }

    pub(super) fn revocation_cross_signing_saved_impl(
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

    pub(super) fn revocation_signatures_impl(&self) -> Result<String, String> {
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

    pub(super) fn revocation_drop_stale_master_keys_impl(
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

    pub(super) fn revocation_advance_impl(&mut self, stage: String) -> Result<String, String> {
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

    pub(super) fn revocation_backup_version_request_impl(&self) -> Result<String, String> {
        let revocation = self
            .revocation
            .as_ref()
            .ok_or_else(|| "失効を始めていません".to_owned())?;
        Ok(revocation
            .backup_version_request()
            .map_err(error_text)?
            .to_string())
    }

    pub(super) fn revocation_backup_created_impl(&mut self, version: String) -> Result<String, String> {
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

    pub(super) fn revocation_versions_to_migrate_impl(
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

    pub(super) fn revocation_reencrypt_impl(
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

    pub(super) fn revocation_upload_proof_impl(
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

    pub(super) fn revocation_verify_impl(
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
