use super::*;

impl E2eeStore {
    pub(super) fn sas_request_impl(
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

    pub(super) fn sas_views_impl(&self) -> String {
        serde_json::to_string(&self.sas.values().map(sas_view_json).collect::<Vec<_>>())
            .unwrap_or_else(|_| "[]".to_owned())
    }

    pub(super) fn sas_accept_impl(&mut self, transaction_id: String) -> Result<String, String> {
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

    pub(super) fn sas_start_sas_impl(&mut self, transaction_id: String) -> Result<String, String> {
        let outgoing = self
            .sas
            .get_mut(&transaction_id)
            .ok_or_else(sas_unknown)?
            .start_sas()
            .map_err(verification_error)?;
        Ok(self.sas_update_json(&transaction_id, outgoing).to_string())
    }

    pub(super) fn sas_confirm_impl(&mut self, transaction_id: String) -> Result<String, String> {
        let outgoing = self
            .sas
            .get_mut(&transaction_id)
            .ok_or_else(sas_unknown)?
            .confirm()
            .map_err(verification_error)?;
        Ok(self.sas_update_json(&transaction_id, outgoing).to_string())
    }

    pub(super) fn sas_confirm_qr_impl(&mut self, transaction_id: String) -> Result<String, String> {
        let outgoing = self
            .sas
            .get_mut(&transaction_id)
            .ok_or_else(sas_unknown)?
            .confirm_qr_scanned()
            .map_err(verification_error)?;
        Ok(self.sas_update_json(&transaction_id, outgoing).to_string())
    }

    pub(super) fn sas_mismatch_impl(&mut self, transaction_id: String) -> Result<String, String> {
        let outgoing = self
            .sas
            .get_mut(&transaction_id)
            .ok_or_else(sas_unknown)?
            .mismatch();
        Ok(self.sas_update_json(&transaction_id, outgoing).to_string())
    }

    pub(super) fn sas_cancel_impl(&mut self, transaction_id: String) -> Result<String, String> {
        let outgoing = self
            .sas
            .get_mut(&transaction_id)
            .ok_or_else(sas_unknown)?
            .cancel();
        Ok(self.sas_update_json(&transaction_id, outgoing).to_string())
    }

    pub(super) fn sas_forget_impl(&mut self, transaction_id: String) {
        self.sas.remove(&transaction_id);
    }

    pub(super) fn sas_expire_impl(&mut self, now_ms: i64) -> Result<String, String> {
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

    pub(super) fn sas_scan_qr_impl(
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

    pub(super) fn sas_encrypt_impl(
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

    pub(super) fn sas_sign_master_key_impl(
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

    pub(super) fn sas_confirm_accepted_impl(&mut self, target_user_id: String, master_key: String) {
        self.trust
            .confirm_accepted_master_key(&target_user_id, &master_key);
    }
}
