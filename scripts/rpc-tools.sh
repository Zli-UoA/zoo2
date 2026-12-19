#!/bin/sh
# Install pinned standalone generators into a caller-owned directory.
set -eu
destination=${1:?Usage: scripts/rpc-tools.sh DIRECTORY}
mkdir -p "$destination"
destination=$(cd "$destination" && pwd)
mkdir -p "$destination/bin"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

case "$(uname -s)-$(uname -m)" in
  Darwin-arm64) buf_platform=Darwin-arm64; rust_platform=darwin-aarch64; protoc_platform=osx-aarch_64 ;;
  Darwin-x86_64) buf_platform=Darwin-x86_64; rust_platform=darwin-x86_64; protoc_platform=osx-x86_64 ;;
  Linux-aarch64) buf_platform=Linux-aarch64; rust_platform=linux-aarch64; protoc_platform=linux-aarch_64 ;;
  Linux-x86_64) buf_platform=Linux-x86_64; rust_platform=linux-x86_64; protoc_platform=linux-x86_64 ;;
  *) echo "Unsupported generator platform: $(uname -sm)" >&2; exit 1 ;;
esac

download() {
  curl --fail --silent --show-error --location --retry 3 "$1" -o "$2"
}

download "https://github.com/bufbuild/buf/releases/download/v1.76.0/buf-$buf_platform" "$destination/bin/buf"
download "https://github.com/protocolbuffers/protobuf/releases/download/v37.1/protoc-37.1-$protoc_platform.zip" "$tmp/protoc.zip"
unzip -p "$tmp/protoc.zip" bin/protoc > "$destination/bin/protoc"
download "https://github.com/anthropics/buffa/releases/download/v0.9.2/protoc-gen-buffa-v0.9.2-$rust_platform" "$destination/bin/protoc-gen-buffa"
download "https://github.com/connectrpc/connect-rust/releases/download/v0.10.0/protoc-gen-connect-rust-v0.10.0-$rust_platform" "$destination/bin/protoc-gen-connect-rust"
download "https://github.com/connectrpc/connect-kotlin/releases/download/v0.7.0/protoc-gen-connect-kotlin-0.7.0.jar" "$destination/bin/connect-kotlin.jar"
printf '#!/bin/sh\nexec java -jar "$(dirname "$0")/connect-kotlin.jar" "$@"\n' > "$destination/bin/protoc-gen-connect-kotlin"
chmod +x "$destination/bin/buf" "$destination/bin/protoc" "$destination/bin"/protoc-gen-*
if [ "$rust_platform" = darwin-aarch64 ]; then
  download "https://github.com/connectrpc/connect-swift/releases/download/1.2.3/protoc-gen-connect-swift.tar.gz" "$tmp/swift-connect.tgz"
  tar -xzf "$tmp/swift-connect.tgz" -C "$destination/bin"
else
  git clone --quiet --depth 1 --branch 1.2.3 https://github.com/connectrpc/connect-swift.git "$tmp/connect-swift"
  swift build --package-path "$tmp/connect-swift" --configuration release --product protoc-gen-connect-swift
  connect_bin=$(swift build --package-path "$tmp/connect-swift" --configuration release --show-bin-path)
  cp "$connect_bin/protoc-gen-connect-swift" "$destination/bin/"
fi
npm install --prefix "$destination" --no-audit --no-fund --save-exact @bufbuild/protoc-gen-es@2.17.0
ln -sf ../node_modules/.bin/protoc-gen-es "$destination/bin/protoc-gen-es"

git clone --quiet --depth 1 --branch 1.31.0 https://github.com/apple/swift-protobuf.git "$tmp/swift-protobuf"
swift build --package-path "$tmp/swift-protobuf" --configuration release --product protoc-gen-swift
swift_bin=$(swift build --package-path "$tmp/swift-protobuf" --configuration release --show-bin-path)
cp "$swift_bin/protoc-gen-swift" "$destination/bin/"
