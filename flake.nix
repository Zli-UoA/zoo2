{
  description = "Zoo2 - Zli cOmmunication tOol";

  inputs = {
    nixpkgs.url = "github:nixos/nixpkgs/nixpkgs-unstable";
    flake-utils.url = "github:numtide/flake-utils";
    fenix = {
      url = "github:nix-community/fenix/monthly";
      inputs.nixpkgs.follows = "nixpkgs";
    };
  };

  outputs = { self, fenix, flake-utils, nixpkgs, ... }:
    flake-utils.lib.eachDefaultSystem (system:
      let
        toolchain = fenix.packages.${system}.fromToolchainFile {
          file = ./rust-toolchain.toml;
          sha256 = "sha256-zm3dyIY2T414ZRR3EhLOvptzG6gta4WZUcawzMUWtqI=";
        };
        pkgs = nixpkgs.legacyPackages.${system};
        devTools = import ./dev-tools.nix { inherit pkgs; };
        # Native Shell (NSH) CLI。Zoo NSH（nsh/）の検証・ビルドに使う。
        # 版は nsh/nsh.json の "nsh" と合わせる。
        nshVersion = "0.12.0";
        nshAsset =
          {
            x86_64-linux = {
              url = "https://github.com/longbridge/nsh/releases/download/v${nshVersion}/nsh-linux-x86_64.tar.gz";
              hash = "sha256-Ub+sGtSgzaZZFCqnhvuQ3i8UHvJsjJNXE0jBOpppPLA=";
            };
            aarch64-linux = {
              url = "https://github.com/longbridge/nsh/releases/download/v${nshVersion}/nsh-linux-arm64.tar.gz";
              hash = "sha256-+USwcjghTR5iXUnd56FWUtg491nkRST75io6m6DTy/M=";
            };
            x86_64-darwin = {
              url = "https://github.com/longbridge/nsh/releases/download/v${nshVersion}/nsh-macos-x86_64.tar.gz";
              hash = "sha256-yRasjuN1n34A21G3t0PkrMNn1jc2MvN+YdmwGdV4oQ8=";
            };
            aarch64-darwin = {
              url = "https://github.com/longbridge/nsh/releases/download/v${nshVersion}/nsh-macos-arm64.tar.gz";
              hash = "sha256-Ywvxn1pcBWApo9bYcFO6NDJ3Ow1avJNmY8iTLdde1bI=";
            };
          }.${system} or (throw "nsh ${nshVersion} has no prebuilt CLI for ${system}");
        nshCli = pkgs.stdenvNoCC.mkDerivation {
          pname = "nsh";
          version = nshVersion;
          src = pkgs.fetchurl { inherit (nshAsset) url hash; };
          sourceRoot = "nsh";
          dontStrip = true;
          dontPatchELF = true;
          dontFixup = true;
          installPhase = ''
            runHook preInstall
            mkdir -p $out
            cp -a . $out/
            runHook postInstall
          '';
          meta = {
            description = "Native Shell CLI";
            homepage = "https://nsh.dev";
            license = pkgs.lib.licenses.asl20;
            mainProgram = "nsh";
          };
        };
        # Nix のストアは読み取り専用で、`nsh package --target android` が
        # 実行時に android ランタイムを CLI の隣へ追加できない。利用者の
        # キャッシュに CLI を複製し、ランタイムを追加できるようにする。
        nshAndroidCli = pkgs.writeShellScriptBin "nsh" ''
          set -eu
          cache="''${XDG_CACHE_HOME:-$HOME/.cache}/zoo2-nsh/${nshVersion}"
          if [ ! -x "$cache/bin/nsh" ]; then
            mkdir -p "$cache/bin" "$cache/runtime"
            cp "${nshCli}/bin/nsh" "$cache/bin/nsh"
            chmod u+w "$cache/bin/nsh"
            ln -sfn "${nshCli}/runtime/linux" "$cache/runtime/linux"
          fi
          exec "$cache/bin/nsh" "$@"
        '';
        rustPlatform = pkgs.makeRustPlatform {
          cargo = toolchain;
          rustc = toolchain;
        };
        zoo2-tui = rustPlatform.buildRustPackage rec {
          pname = "zoo2-tui";
          version = (builtins.fromTOML (builtins.readFile ./tui/Cargo.toml)).package.version;
          src = pkgs.lib.fileset.toSource {
            root = ./.;
            fileset = pkgs.lib.fileset.unions [
              ./client-core
              ./client-types
              ./crates/zoo-rpc
              ./tui
            ];
          };
          sourceRoot = "${src.name}/tui";
          cargoLock.lockFile = ./tui/Cargo.lock;
          # テストは CI TUI で実行するので、ビルドだけにする。
          doCheck = false;
          meta = {
            description = "zoo2 をターミナルから使うチャットクライアント";
            homepage = "https://github.com/Zli-UoA/zoo2/tree/main/tui";
            license = pkgs.lib.licenses.mit;
            mainProgram = "zoo2-tui";
          };
        };
        linuxDesktopLibs = with pkgs; [
          alsa-lib
          fontconfig
          freetype
          libx11
          libxcb
          libxcursor
          libxi
          libxkbcommon
          libxrandr
          vulkan-loader
          wayland
        ];
        # デスクトップの起動時間・メモリの測定 (scripts/desktop-bench.sh) 用。
        # 仮想ディスプレイ (Xvfb) と WM (openbox) の上で動かす。
        desktopScreenshotTools = with pkgs; [
          xvfb
          openbox
          xwd
          xprop
          imagemagick
        ];
        # Tauri 版（desktop-tauri）の WebKitGTK と、そのランタイムで読まれるもの。
        # libayatana-appindicator はトレイのために dlopen されるので LD_LIBRARY_PATH にも入れる。
        tauriLibs = with pkgs; [
          webkitgtk_4_1
          libsoup_3
          gtk3
          glib
          glib-networking
          librsvg
          cairo
          pango
          gdk-pixbuf
          atk
          dbus
          openssl
          libayatana-appindicator
          gst_all_1.gstreamer
          gst_all_1.gst-plugins-base
          gst_all_1.gst-plugins-good
          gst_all_1.gst-plugins-bad
        ];
        # デスクトップ版（desktop-tauri）。同梱の画面（desktop-tauri/ui/public の静的な HTML と JS）は、tauri::generate_context! が Rust 側に埋め込む。
        # Nix で入れた版は自分では更新しない（ストアは書き換えられず、bundle_type() も取れないため）。
        # 更新は flake の入力を上げて行う（desktop-tauri/README.md）。
        desktopTauriVersion = (builtins.fromTOML (builtins.readFile ./desktop-tauri/src-tauri/Cargo.toml)).package.version;
        desktopTauriSrc = pkgs.lib.fileset.toSource {
          root = ./.;
          fileset = pkgs.lib.fileset.unions [
            ./client-core
            ./client-types
            ./crates/zoo-rpc
            (pkgs.lib.fileset.difference ./desktop-tauri (pkgs.lib.fileset.unions [
              (pkgs.lib.fileset.maybeMissing ./desktop-tauri/src-tauri/target)
              (pkgs.lib.fileset.maybeMissing ./desktop-tauri/src-tauri/gen)
            ]))
          ];
        };
        zoo2-desktop-tauri = rustPlatform.buildRustPackage {
          pname = "zoo2-desktop-tauri";
          version = desktopTauriVersion;
          src = desktopTauriSrc;
          sourceRoot = "${desktopTauriSrc.name}/desktop-tauri/src-tauri";
          cargoLock.lockFile = ./desktop-tauri/src-tauri/Cargo.lock;
          # cargo tauri build と同じく、埋め込んだ画面を custom protocol で配る（devUrl を使わない）。
          buildFeatures = [ "tauri/custom-protocol" ];
          # リンクした WebKitGTK などを RUNPATH に入れる (入れないと起動時に見つからない)。
          nativeBuildInputs = with pkgs; [ pkg-config wrapGAppsHook3 copyDesktopItems autoPatchelfHook ];
          buildInputs = tauriLibs;
          # トレイの libayatana-appindicator は dlopen で読まれる。
          preFixup = ''
            gappsWrapperArgs+=(--prefix LD_LIBRARY_PATH : "${pkgs.lib.makeLibraryPath [ pkgs.libayatana-appindicator ]}")
          '';
          postInstall = ''
            for size in 32x32 64x64 128x128; do
              install -Dm644 icons/$size.png $out/share/icons/hicolor/$size/apps/zoo2-desktop-tauri.png
            done
            install -Dm644 icons/128x128@2x.png $out/share/icons/hicolor/256x256/apps/zoo2-desktop-tauri.png
          '';
          desktopItems = [
            (pkgs.makeDesktopItem {
              name = "zoo2-desktop-tauri";
              desktopName = "zoo2";
              comment = "zoo2 のデスクトップクライアント";
              exec = "zoo2-desktop-tauri";
              icon = "zoo2-desktop-tauri";
              categories = [ "Network" "Chat" ];
              startupWMClass = "zoo2-desktop-tauri";
            })
          ];
          # テストは CI Desktop Tauri で実行するので、ビルドだけにする。
          doCheck = false;
          meta = {
            description = "zoo2 のデスクトップクライアント (Tauri)";
            homepage = "https://github.com/Zli-UoA/zoo2/tree/main/desktop-tauri";
            license = pkgs.lib.licenses.mit;
            mainProgram = "zoo2-desktop-tauri";
            platforms = pkgs.lib.platforms.linux;
          };
        };
        # Android（frontend-compose）の zoo-crypto のバインディング（crates/zoo-crypto-ffi、#353）。
        # Android SDK と NDK のライセンスに同意したうえで使う。既定の devShell には入れず、
        # `nix develop .#android` だけで使う（SDK と NDK は大きいので、Android を触らない人には入れない）。
        androidPkgs = import nixpkgs {
          inherit system;
          config = {
            allowUnfree = true;
            android_sdk.accept_license = true;
          };
        };
        # CI Android（.github/workflows/ci-android.yaml）の setup-android と同じ版にそろえる。
        androidNdkVersion = "29.0.14206865";
        androidTestEmulator = system == "x86_64-linux";
        androidComposition = androidPkgs.androidenv.composeAndroidPackages ({
          platformVersions = [ "35" "36" ];
          # 35.0.0 は Compose のビルド用、35.0.1 は NSH の Android パッケージが探す版。
          buildToolsVersions = [ "35.0.0" "35.0.1" ];
          includeNDK = true;
          ndkVersions = [ androidNdkVersion ];
        } // pkgs.lib.optionalAttrs androidTestEmulator {
          includeEmulator = true;
          includeSystemImages = true;
          systemImageTypes = [ "default" ];
          abiVersions = [ "x86_64" ];
        });
        # frontend-compose/core/crypto/build.gradle.kts の cryptoAbis に対応する Rust ターゲット。
        # rust-toolchain.toml には足さない（Android を触らない人の rustup に std を入れないため）。
        # 版は rust-toolchain.toml と同じで、sha256 も同じ版のマニフェストのもの。
        androidRustTargets = [ "aarch64-linux-android" "armv7-linux-androideabi" "x86_64-linux-android" ];
        androidToolchain = fenix.packages.${system}.combine ([ toolchain ] ++ map
          (target: (fenix.packages.${system}.targets.${target}.fromToolchainName {
            name = (builtins.fromTOML (builtins.readFile ./rust-toolchain.toml)).toolchain.channel;
            sha256 = "sha256-zm3dyIY2T414ZRR3EhLOvptzG6gta4WZUcawzMUWtqI=";
          }).rust-std)
          androidRustTargets);
        # ブラウザーテスト用の Chromium。CI と同じく
        # サンドボックスを外したラッパーを CHROME_BIN に渡す。Nix の chromium は Linux のみ。
        zooChrome = pkgs.writeShellScriptBin "zoo-chrome" ''
          exec ${pkgs.chromium}/bin/chromium --no-sandbox "$@"
        '';
        # iOS（ios/）の zoo-crypto の XCFramework（crates/zoo-crypto-ffi、#685）。
        # iosRustTargets は ios/Scripts/build-crypto-xcframework.sh の IOS_TARGETS と同じ。
        # watchOS と x86_64 のシミュレーターは対象外。rust-toolchain.toml には足さない（iOS を触らない人の rustup に std を入れないため）。
        iosRustTargets = [ "aarch64-apple-ios" "aarch64-apple-ios-sim" ];
        iosToolchain = fenix.packages.${system}.combine ([ toolchain ] ++ map
          (target: (fenix.packages.${system}.targets.${target}.fromToolchainName {
            name = (builtins.fromTOML (builtins.readFile ./rust-toolchain.toml)).toolchain.channel;
            sha256 = "sha256-zm3dyIY2T414ZRR3EhLOvptzG6gta4WZUcawzMUWtqI=";
          }).rust-std)
          iosRustTargets);
        # Linux の Rust CI（.github/actions/setup-mold）と合わせて、対象 Linux GNU ターゲットだけ mold を使う。
        linuxMoldEnv =
          pkgs.lib.optionalAttrs (pkgs.stdenv.hostPlatform.isLinux && pkgs.stdenv.hostPlatform.isx86_64) {
            CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_RUSTFLAGS = "-C link-arg=-fuse-ld=mold";
          }
          // pkgs.lib.optionalAttrs (pkgs.stdenv.hostPlatform.isLinux && pkgs.stdenv.hostPlatform.isAarch64) {
            CARGO_TARGET_AARCH64_UNKNOWN_LINUX_GNU_RUSTFLAGS = "-C link-arg=-fuse-ld=mold";
          };
      in
      {
        formatter = pkgs.nixpkgs-fmt;
        packages = {
          inherit zoo2-tui;
        } // pkgs.lib.optionalAttrs pkgs.stdenv.hostPlatform.isLinux {
          inherit zoo2-desktop-tauri;
        };
        apps = {
          zoo2-tui = flake-utils.lib.mkApp { drv = zoo2-tui; };
        } // pkgs.lib.optionalAttrs pkgs.stdenv.hostPlatform.isLinux {
          zoo2-desktop-tauri = flake-utils.lib.mkApp { drv = zoo2-desktop-tauri; };
        };
        devShells = {
        rpc = pkgs.mkShell {
          name = "zoo2-rpc";
          nativeBuildInputs = with pkgs; [
            curl
            git
            gnumake
            devTools.nodejs
            jdk21
            unzip
          ] ++ pkgs.lib.optionals pkgs.stdenv.hostPlatform.isLinux [ pkgs.swift ];
          JAVA_HOME = "${pkgs.jdk21}";
        };
        android = pkgs.mkShell ({
          name = "zoo2-android";
          nativeBuildInputs = with pkgs; [
            androidToolchain
            # Compose の共有アセット生成で CI Android と同じ Node.js を使う。
            devTools.nodejs
            devTools.pnpm
            # nixpkgs の版（4.1.2）は CI Android の `cargo-ndk` と同じ。nixpkgs を上げたら合わせる。
            cargo-ndk
            gnumake
            jdk21
            nshAndroidCli
            androidComposition.androidsdk
          ] ++ pkgs.lib.optionals pkgs.stdenv.hostPlatform.isLinux (with pkgs; [
            # CI の .github/actions/setup-mold・infra/Dockerfile-backend-deploy の mold 版（2.42.1）と合わせる。
            mold
            # NSH の Android パッケージはビルド時にホストの describe バイナリを動かし、
            # それが nsh-secure-storage の Linux バックエンド（GTK 4）をリンクする。
            pkg-config
            gtk4
            graphene
            harfbuzz
            libepoxy
            cairo
            pango
            gdk-pixbuf
            glib
            vulkan-loader
          ]);
          JAVA_HOME = "${pkgs.jdk21}";
          ANDROID_HOME = "${androidComposition.androidsdk}/libexec/android-sdk";
          ANDROID_NDK_HOME = "${androidComposition.androidsdk}/libexec/android-sdk/ndk/${androidNdkVersion}";
          LD_LIBRARY_PATH = pkgs.lib.optionalString pkgs.stdenv.hostPlatform.isLinux (
            pkgs.lib.makeLibraryPath (with pkgs; [
              gtk4
              graphene
              harfbuzz
              libepoxy
              cairo
              pango
              gdk-pixbuf
              glib
              vulkan-loader
            ])
          );
        } // linuxMoldEnv);
        default = pkgs.stdenv.mkDerivation ({
          name = "rust-env";
          nativeBuildInputs = with pkgs; [
            toolchain
            gcc
            gnumake
            devTools.nodejs
            devTools.pnpm
            openssl.dev
            pkg-config
            rust-analyzer
            atlas
            postgresql_16
            # 通話の sfu-bridge（docs/calls-sfu.md）。server-sdk-go v2.20 が Go 1.26.8 以上を要る。
            # Dockerfile の golang イメージも同じ版にそろえる
            go_1_26
            # Android (frontend-compose) の Gradle ビルド。Gradle 本体はラッパーを使う
            jdk21
            # infra/terraform（R2）。CI の TOFU_VERSION はこの版にそろえる
            opentofu
            sops
            age
            # Tauri 版（desktop-tauri）と E2EE の wasm（crates/zoo-crypto-wasm）。wasm-bindgen-cli の版は
            # crates/zoo-crypto-wasm/Cargo.toml の wasm-bindgen（= で固定）と合わせる
            cargo-tauri
            wasm-bindgen-cli
            # 通話の AI ノイズ除去（高品質）の配信物を作る crates/zoo-deepfilter-wasm/build.sh が、
            # 固定した版の上流ファイルを取るのに使う
            curl
            # NSH（nsh/）の CLI。Linux の実行には GTK 4 などのライブラリも LD_LIBRARY_PATH に入れる
            nshCli
            # zoo-crypto のテストベクター（crates/zoo-crypto/tests/vectors/gen_secret_storage_v1.py）を、
            # zoo-crypto とは別の実装で計算し直すのに使う
            (python3.withPackages (p: [ p.cryptography ]))
          ] ++ pkgs.lib.optionals pkgs.stdenv.hostPlatform.isLinux ([
            # Linux の Rust CI（.github/actions/setup-mold）と infra/Dockerfile-backend-deploy の mold 版（2.42.1）と合わせる。
            pkgs.mold
            zooChrome
          ] ++ linuxDesktopLibs ++ tauriLibs ++ desktopScreenshotTools ++ (with pkgs; [ gtk4 graphene harfbuzz libepoxy llvmPackages.clang-unwrapped llvmPackages.llvm ]));
          RUST_SRC_PATH = "${pkgs.rust.packages.stable.rustPlatform.rustLibSrc}";
          JAVA_HOME = "${pkgs.jdk21}";
          # lavapipe の Vulkan ICD。desktop-bench.sh が VK_ICD_FILENAMES に使う。
          ZOO_LVP_ICD = pkgs.lib.optionalString pkgs.stdenv.hostPlatform.isLinux "${pkgs.mesa}/share/vulkan/icd.d/lvp_icd.${pkgs.stdenv.hostPlatform.uname.processor}.json";
          CHROME_BIN = pkgs.lib.optionalString pkgs.stdenv.hostPlatform.isLinux "${zooChrome}/bin/zoo-chrome";
          # nsh の wasm ビルドでは cc-rs が zstd-sys などをコンパイルする。devShell の CC=gcc を拾わないよう、
          # wasm32 向けの C コンパイラーとアーカイバーを明示する。
          CC_wasm32_unknown_unknown = "${pkgs.llvmPackages.clang-unwrapped}/bin/clang";
          AR_wasm32_unknown_unknown = "${pkgs.llvmPackages.llvm}/bin/llvm-ar";
          LD_LIBRARY_PATH = pkgs.lib.optionalString pkgs.stdenv.hostPlatform.isLinux (pkgs.lib.makeLibraryPath (linuxDesktopLibs ++ tauriLibs ++ (with pkgs; [ gtk4 graphene harfbuzz libepoxy ])));
          # WebKitGTK の TLS（glib-networking）と、GTK のファイル選択などが使う schema。
          GIO_MODULE_DIR = pkgs.lib.optionalString pkgs.stdenv.hostPlatform.isLinux "${pkgs.glib-networking}/lib/gio/modules";
          shellHook = pkgs.lib.optionalString pkgs.stdenv.hostPlatform.isLinux ''
            export XDG_DATA_DIRS="${pkgs.gsettings-desktop-schemas}/share/gsettings-schemas/${pkgs.gsettings-desktop-schemas.name}:${pkgs.gtk3}/share/gsettings-schemas/${pkgs.gtk3.name}:''${XDG_DATA_DIRS:-/usr/local/share:/usr/share}"
          '';
        } // linuxMoldEnv);
        # `nix develop .#ios` で iOS 向けの XCFramework を作る（`make crypto-ffi-ios`）。xcodegen は Darwin 専用なので、
        # Linux には公開しない（`nix flake check` が未対応のプラットフォームで止まらないように）。
        # Xcode 本体（xcodebuild・xcrun・iOS SDK）は mac に入れたものを使う。
        } // pkgs.lib.optionalAttrs pkgs.stdenv.hostPlatform.isDarwin {
          ios = pkgs.mkShell {
            name = "zoo2-ios";
            nativeBuildInputs = [
              iosToolchain
              pkgs.gnumake
              pkgs.git
              pkgs.nodejs_24
              pkgs.xcodegen
              # Homebrewを使う配布準備もローカルで検証できるようにする。
              pkgs.rustup
            ];
          };
          # ZooCrypto XCFramework のキャッシュがヒットした CI 実行では Rust ツールチェインが不要なため、
          # xcodegen と Node.js だけの軽量シェルを分けて Nix の取得時間を短縮する。
          ios-xcode = pkgs.mkShell {
            name = "zoo2-ios-xcode";
            nativeBuildInputs = [
              pkgs.gnumake
              pkgs.git
              pkgs.nodejs_24
              pkgs.xcodegen
            ];
          };
        };
      }
    );
}
