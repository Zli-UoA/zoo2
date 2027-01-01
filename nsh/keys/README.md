# Zoo NSH の公開鍵

ここにあるのは公開鍵です。秘密鍵は zoo2-infra の sops で管理します。

- `ota-release.pub`: OTA パッケージを署名する release key。`nsh certify` で証明書を更新するときに使います。
- `root.pub`: release key を証明する root key。`nsh verify` と `nsh/nsh.json` の `updater.packages.roots` に使います。
- `update.pub`: `latest.json` を署名する update key。`nsh/nsh.json` の `updater.publicKey` に使います。
