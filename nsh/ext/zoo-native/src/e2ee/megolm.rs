use super::*;

impl E2eeStore {
    pub(super) fn megolm_needs_snapshot_impl(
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

    pub(super) fn megolm_evaluate_impl(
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

    pub(super) fn megolm_settle_pins_impl(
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

    pub(super) fn megolm_note_recipients_impl(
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

    pub(super) fn megolm_start_impl(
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

    pub(super) fn megolm_share_impl(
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

    pub(super) fn megolm_mark_shared_impl(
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

    pub(super) fn megolm_discard_impl(&mut self, channel_id: String) {
        self.outbound.remove(&channel_id);
    }

    pub(super) fn encrypt_attachment_impl(
        &self,
        plaintext: Vec<u8>,
    ) -> Result<EncryptedAttachmentData, String> {
        let encrypted = zoo_crypto::encrypt_attachment(&plaintext);
        Ok(EncryptedAttachmentData {
            ciphertext: encrypted.ciphertext,
            file: serde_json::to_string(&encrypted.file).map_err(error_text)?,
        })
    }

    pub(super) fn decrypt_attachment_impl(
        &self,
        file_json: String,
        ciphertext: Vec<u8>,
    ) -> Result<Vec<u8>, String> {
        let file: EncryptedFile = serde_json::from_str(&file_json).map_err(error_text)?;
        zoo_crypto::decrypt_attachment(&file, &ciphertext).map_err(error_text)
    }

    pub(super) fn megolm_encrypt_impl(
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
}
