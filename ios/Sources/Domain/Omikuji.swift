import Foundation

/// 元旦のおみくじの結果。ユーザー ID と年から決め、Web・Android・TUI と同じ計算式としきい値を使う。
enum OmikujiRank: String, CaseIterable, Hashable {
    case daikichi
    case chukichi
    case shokichi
    case kichi
    case suekichi
    case kyo
    case daikyo

    var label: String {
        switch self {
        case .daikichi: "大吉"
        case .chukichi: "中吉"
        case .shokichi: "小吉"
        case .kichi: "吉"
        case .suekichi: "末吉"
        case .kyo: "凶"
        case .daikyo: "大凶"
        }
    }

    var message: String {
        switch self {
        case .daikichi: "今年は何をはじめてもいい流れ。思いついたことを気軽に投稿してみよう。"
        case .chukichi: "積み重ねが形になりやすい年。いつもの会話がいい縁を連れてくるよ。"
        case .shokichi: "小さな一歩がうれしい結果に。気になるチャンネルをのぞいてみて。"
        case .kichi: "落ち着いて進める年。だれかの一言が新しいヒントになるかも。"
        case .suekichi: "これから運気が上がっていく年。あわてず自分のペースで。"
        case .kyo: "休むのも大事な力。無理せず、ゆっくりいこう。"
        case .daikyo: "ここからは上がるだけ。今年も笑っていこう。"
        }
    }
}

struct OmikujiPresentation: Hashable, Identifiable {
    let year: Int
    let rank: OmikujiRank
    var id: Int { year }
}

enum Omikuji {
    /// FNV-1a の 32 ビットハッシュ。
    static func hash(_ input: String) -> UInt32 {
        var hash: UInt32 = 0x811c_9dc5
        for byte in input.utf8 {
            hash ^= UInt32(byte)
            hash = hash &* 0x0100_0193
        }
        return hash
    }

    static func rank(userID: String, year: Int) -> OmikujiRank {
        switch hash("\(userID):\(year)") % 100 {
        case 0..<20: return .daikichi
        case 20..<40: return .chukichi
        case 40..<55: return .shokichi
        case 55..<70: return .kichi
        case 70..<80: return .suekichi
        case 80..<95: return .kyo
        default: return .daikyo
        }
    }

    /// 端末のタイムゾーンで元日ならその年。端末の暦設定に左右されないよう、グレゴリオ暦で判定する。
    static func newYear(for date: Date, timeZone: TimeZone = .current) -> Int? {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = timeZone
        let components = calendar.dateComponents([.year, .month, .day], from: date)
        return components.month == 1 && components.day == 1 ? components.year : nil
    }

    /// 最後に自動で開いた年をアカウントごとに覚えるキー。
    static func seenKey(server: String, userID: String) -> String {
        "zoo.omikuji.v1.\(server):\(userID)"
    }
}
