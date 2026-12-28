//! Generated protobuf messages and Connect service bindings.

pub mod proto {
    pub mod zoo {
        pub mod keywords {
            pub mod v1 {
                include!("generated/messages/zoo.keywords.v1.mod.rs");
                include!("generated/services/zoo.keywords.v1.mod.rs");
            }
        }
        pub mod session {
            pub mod v1 {
                include!("generated/messages/zoo.session.v1.mod.rs");
                include!("generated/services/zoo.session.v1.mod.rs");
            }
        }
        pub mod mentions {
            pub mod v1 {
                include!("generated/messages/zoo.mentions.v1.mod.rs");
            }
        }
    }
}
