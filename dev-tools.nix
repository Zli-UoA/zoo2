# flake.nix (nix develop) と shell.nix (nix-shell) で共有する開発ツールの定義。
# 版は frontend/package.json の devEngines と CI の pnpm/action-setup に合わせる。
{ pkgs }:
rec {
  nodejs = pkgs.nodejs_24;

  # nixpkgs (flake.lock の版) の pnpm は 12.9.0 で、devEngines と CI (12.23.0) より
  # 古い。nixpkgs の pnpm 12 の定義に同じ版のソースとハッシュを渡して 12.23.0 に
  # 揃える（ハードコードされたストアパスは使わない）。
  pnpm = pkgs.pnpm.override {
    version = "12.23.0";
    srcHash = "sha256-8LujKGpWu3jsqy7/xZe7Zx+xt2AyIQtiwZtOT+kjPgQ=";
    cargoHash = "sha256-3GXa7NEx3duTsyusOUIQ7NLS3mChGSNis6J+Gpyqf9I=";
  };
}
