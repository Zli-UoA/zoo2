#[cfg(test)]
mod media_metadata_tests {
    use crate::activitypub::WORKER as ports;
    use crate::activitypub::*;
    use citadel_federation::activitypub::emoji::*;

    #[test]
    fn preserves_passive_media_without_registering_them_as_images() {
        for mime in [
            "application/pdf",
            "video/mp4",
            "audio/mpeg",
            "message/rfc822",
            "text/plain",
            "application/zip",
            "application/x-zip-compressed",
        ] {
            let received = media(
                &ports,
                &json!({"url":"https://peer.example/file", "mediaType":mime}),
            );
            assert_eq!(received.len(), 1);
            assert_eq!(received[0]["media_type"], mime);
            assert!(received[0].get("image_id").is_none());
        }
        for mime in [
            "image/svg+xml",
            "application/javascript",
            "application/x-msdownload",
        ] {
            assert!(
                media(
                    &ports,
                    &json!({"url":"https://peer.example/file", "mediaType":mime})
                )
                .is_empty()
            );
        }
        assert!(
            media(
                &ports,
                &json!({"url":"http://peer.example/file", "mediaType":"video/mp4"})
            )
            .is_empty()
        );
    }

    #[test]
    fn preserves_federated_metadata_and_ignores_invalid_optional_values() {
        let hash = "LEHV6nWB2yk8pyo0adR*.7kCMdnj";
        let mut attachment = json!({"type":"Document","url":"https://peer.example/photo.png",
            "mediaType":"image/png","width":640,"height":480,"blurhash":hash});
        let received = media(&ports, &attachment);
        assert_eq!(received[0]["width"], 640);
        assert_eq!(received[0]["height"], 480);
        assert_eq!(received[0]["blurhash"], hash);
        for invalid in [
            json!("bad"),
            json!("0000000"),
            json!("00000!"),
            json!("~00000"),
            json!("é00000"),
            json!(42),
        ] {
            attachment["blurhash"] = invalid;
            attachment["width"] = json!(-1);
            attachment["height"] = json!(2147483648_u64);
            let received = media(&ports, &attachment);
            assert_eq!(received.len(), 1);
            for key in ["blurhash", "width", "height"] {
                assert!(received[0].get(key).is_none());
            }
        }
        for key in ["blurhash", "width", "height"] {
            attachment.as_object_mut().unwrap().remove(key);
        }
        assert_eq!(media(&ports, &attachment).len(), 1);
        let wrapped = json!([attachment]);
        assert_eq!(media(&ports, &wrapped).len(), 1);
    }
}
