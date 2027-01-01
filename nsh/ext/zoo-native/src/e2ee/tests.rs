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
