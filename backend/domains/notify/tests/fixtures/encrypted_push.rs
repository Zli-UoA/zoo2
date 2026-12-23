pub(super) fn encrypted_payload(ciphertext_len: usize) -> serde_json::Value {
    serde_json::json!({
        "title": "Alice · #secret",
        "body": "新しいメッセージ",
        "url": "/channels/c?message=m",
        "tag": "zoo-n",
        "notificationType": "mention",
        "e2ee": {
            "recipient_id": "00000000-0000-4000-8000-000000000001",
            "message": {
                "channel_id": "00000000-0000-4000-8000-000000000002",
                "message_id": "00000000-0000-4000-8000-000000000003",
                "parent_id": null,
                "user_id": "00000000-0000-4000-8000-000000000004",
                "message_kind": "message",
                "epoch": 3,
                "revision": 0,
                "ciphertext": {
                    "algorithm": "m.megolm.v1.aes-sha2",
                    "sender_key": "k".repeat(43),
                    "device_id": "00000000-0000-4000-8000-000000000005",
                    "session_id": "s".repeat(43),
                    "ciphertext": "c".repeat(ciphertext_len),
                }
            }
        }
    })
}
