import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { globSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const action = readFileSync(new URL('../actions/crypto-wasm/action.yaml', import.meta.url), 'utf8');
const patterns = [...action.match(/hashFiles\((.*?)\)/)[1].matchAll(/'([^']+)'/g)].map(m => m[1]);
const hash = cwd => {
  const files = [...new Set(patterns.flatMap(pattern => globSync(pattern, { cwd })))].filter(path => statSync(join(cwd, path)).isFile()).sort();
  const digest = createHash('sha256');
  for (const file of files) digest.update(createHash('sha256').update(readFileSync(join(cwd, file))).digest());
  return digest.digest('hex');
};

test('Wasm cache changes for source, dependencies, compiler and build settings, but not frontend or tests', () => {
  const dir = mkdtempSync(join(tmpdir(), 'zoo-wasm-key-'));
  const write = (path, data) => { mkdirSync(dirname(join(dir, path)), { recursive: true }); writeFileSync(join(dir, path), data); };
  try {
    write('crates/zoo-crypto/src/lib.rs', 'source');
    const initial = hash(dir);
    for (const path of ['frontend/src/app.tsx', 'crates/zoo-crypto/tests/vectors.rs', 'crates/zoo-crypto-wasm/target/old.wasm']) {
      write(path, 'unrelated'); assert.equal(hash(dir), initial, path);
    }
    for (const path of ['crates/zoo-crypto/src/lib.rs', 'crates/zoo-crypto/Cargo.toml', 'crates/zoo-crypto-wasm/Cargo.lock', 'crates/zoo-crypto-wasm/src/lib.rs', 'crates/zoo-crypto-wasm/build.sh', 'crates/zoo-crypto-wasm/build.rs', 'rust-toolchain.toml', '.cargo/config.toml', '.github/actions/crypto-wasm/action.yaml']) {
      const before = hash(dir); write(path, `new input: ${path}`); assert.notEqual(hash(dir), before, path);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('an exact package hit skips every Rust setup/compile step and still validates the package', () => {
  assert.doesNotMatch(action, /^\s+restore-keys:/m);
  const blocks = action.split(/^    - name: /m).slice(1);
  const installCli = blocks.find(b => b.startsWith('Install wasm-bindgen-cli'));
  assert.ok(installCli, 'Install wasm-bindgen-cli step must exist');
  assert.match(installCli, /if: steps\.package\.outputs\.cache-hit != 'true'/);
  for (const block of blocks.filter(b => /rust-toolchain@|rust-cache@|Install wasm-bindgen-cli|cargo install|\n        crates\/zoo-crypto-wasm\/build\.sh/.test(b))) {
    assert.match(block, /if: steps\.package\.outputs\.cache-hit != 'true'/);
  }
  const verify = blocks.find(b => b.startsWith('Verify generated package'));
  assert.ok(verify.includes('zoo_crypto_wasm_bg.wasm'));
  assert.ok(!verify.includes('if:'));
});

test('iOS ZooCrypto XCFramework cache uses exact keys, validates slices, and saves only on main', () => {
  const iosAction = readFileSync(new URL('../actions/ios-crypto-xcframework/action.yaml', import.meta.url), 'utf8');
  assert.doesNotMatch(iosAction, /^\s+restore-keys:/m);
  assert.match(iosAction, /xcodebuild -version/);
  assert.match(iosAction, /xcrun --sdk iphoneos --show-sdk-build-version/);
  assert.match(iosAction, /xcrun --sdk iphonesimulator --show-sdk-build-version/);
  assert.match(iosAction, /key: ios-zoo-crypto-v2-.*\$\{\{ steps\.xcode\.outputs\.key \}\}/);
  const iosPatterns = [...iosAction.match(/hashFiles\((.*?)\)/)[1].matchAll(/'([^']+)'/g)].map(m => m[1]);
  const iosHash = cwd => {
    const files = [...new Set(iosPatterns.flatMap(pattern => globSync(pattern, { cwd })))].filter(path => statSync(join(cwd, path)).isFile()).sort();
    const digest = createHash('sha256');
    for (const file of files) digest.update(createHash('sha256').update(readFileSync(join(cwd, file))).digest());
    return digest.digest('hex');
  };
  const dir = mkdtempSync(join(tmpdir(), 'zoo-ios-crypto-key-'));
  const write = (path, data) => { mkdirSync(dirname(join(dir, path)), { recursive: true }); writeFileSync(join(dir, path), data); };
  try {
    write('crates/zoo-crypto/src/lib.rs', 'source');
    const initial = iosHash(dir);
    for (const path of ['ios/Sources/App.swift', 'frontend/src/app.tsx', 'crates/zoo-crypto-ffi/target/debug/lib.a']) {
      write(path, 'unrelated'); assert.equal(iosHash(dir), initial, path);
    }
    for (const path of ['crates/zoo-crypto/src/lib.rs', 'crates/zoo-crypto-ffi/src/lib.rs', 'crates/zoo-crypto-ffi/Cargo.lock', 'crates/zoo-crypto-ffi/uniffi.toml', 'rust-toolchain.toml', 'flake.nix', 'flake.lock', '.cargo/config.toml', 'ios/Scripts/build-crypto-xcframework.sh', '.github/actions/ios-crypto-xcframework/action.yaml']) {
      const before = iosHash(dir); write(path, `new input: ${path}`); assert.notEqual(iosHash(dir), before, path);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
  const blocks = iosAction.split(/^    - name: /m).slice(1);
  const build = blocks.find(b => b.startsWith('Build ZooCrypto XCFramework'));
  assert.match(build, /if: steps\.xcframework\.outputs\.cache-hit != 'true'/);
  const verify = blocks.find(b => b.startsWith('Verify generated ZooCrypto package'));
  assert.ok(verify.includes('libzoo_crypto_ffi.a'));
  assert.ok(!verify.includes('if:'));
  const save = blocks.find(b => b.startsWith('Save generated ZooCrypto package'));
  assert.match(save, /github\.ref == 'refs\/heads\/main'/);
});

test('setup-mold action verifies 64-hex SHA-256 digests and scopes RUSTFLAGS to Linux GNU targets', () => {
  const moldAction = readFileSync(new URL('../actions/setup-mold/action.yaml', import.meta.url), 'utf8');
  assert.match(moldAction, /if: runner\.os == 'Linux'/);
  const digests = [...moldAction.matchAll(/sha256="([0-9a-f]+)"/g)].map(m => m[1]);
  assert.ok(digests.length >= 2);
  for (const digest of digests) assert.equal(digest.length, 64, digest);
  assert.match(moldAction, /CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_RUSTFLAGS/);
  assert.match(moldAction, /CARGO_TARGET_AARCH64_UNKNOWN_LINUX_GNU_RUSTFLAGS/);
  assert.match(moldAction, /cc -x c - -fuse-ld=mold/);
});
