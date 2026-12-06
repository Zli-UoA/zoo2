import Foundation

/// チャンネルの退出・メンバー変更・アーカイブ解除の失敗を、利用者向けの文言にする。
enum ChannelOperationMessage {
    static func text(for error: Error) -> String {
        guard case ZooError.rejected(let status, let detail) = error else { return error.localizedDescription }
        let lower = detail.lowercased()
        if lower.contains("creator cannot leave") { return "チャンネルの作成者は退出できません。" }
        if lower.contains("integration users") { return "アプリはメンバーに追加できません。" }
        if lower.contains("archived") { return "アーカイブ済みのチャンネルでは、この操作はできません。" }
        if lower.contains("limit") { return "メンバーの上限に達しています。" }
        switch status {
        case 403: return "この操作をする権限がありません。"
        case 404: return "対象が見つかりません。すでに変更された可能性があります。"
        case 409: return "混み合っています。しばらくしてからもう一度お試しください。"
        default: return error.localizedDescription
        }
    }
}
