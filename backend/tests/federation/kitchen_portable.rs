#[cfg(test)]
mod tests {
    use crate::activitypub::WORKER as ports;
    use crate::activitypub::*;
    use citadel_federation::activitypub::kitchen::*;
    #[test]
    fn resolves_catalog_orientation_and_rejects_unknown_pairs() {
        let first = emoji(&ports, "kitchen:1f431_1f600").unwrap();
        let reversed = emoji(&ports, "kitchen:1f600_1f431").unwrap();
        assert_eq!(first, reversed);
        assert_eq!(first["name"], ":kitchen_1f431_1f600:");
        assert!(
            first["url"]
                .as_str()
                .unwrap()
                .starts_with("https://www.gstatic.com/android/keyboard/emojikitchen/")
        );
        assert_eq!(
            first["url"],
            "https://www.gstatic.com/android/keyboard/emojikitchen/20230301/u1f600/u1f600_u1f431.png"
        );
        assert_eq!(emoji(&ports, "kitchen:😀_🐱").unwrap(), first);
        assert!(emoji(&ports, ":kitchen_263a_2615:").is_some());
        assert!(emoji(&ports, "kitchen:hello_world").is_none());
        assert!(emoji(&ports, ":kitchen_0_1:").is_none());
        assert!(emoji(&ports, "kitchen:1f600_1f431_extra").is_none());
        let content = ":kitchen_1f431_1f600: :kitchen_1f431_1f600: :kitchen_0_1:";
        assert_eq!(content_emojis(&ports, content), vec![first.clone()]);
        let tag = crate::activitypub::emoji::as_tag(&first);
        let received = crate::activitypub::emoji::reaction(&json!({
            "_misskey_reaction": first["name"], "tag": [tag]
        }))
        .unwrap();
        assert_eq!(received.0, first["name"].as_str().unwrap());
        assert_eq!(received.1.unwrap()["image_id"], first["image_id"]);
    }
}
