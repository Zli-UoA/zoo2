use std::process::Command;

fn main() {
    // One check for the application, shared by all binaries and domain crates.
    for input in [
        "Cargo.toml",
        "Cargo.lock",
        "check_domains.py",
        "legacy-writes.json",
        "src",
        "domains",
    ] {
        println!("cargo::rerun-if-changed={input}");
    }
    let status = Command::new("python3")
        .args(["-B", "check_domains.py", "--build"])
        .status()
        .expect("python3 is required for domain ownership checks");
    assert!(status.success(), "domain ownership check failed");
}
