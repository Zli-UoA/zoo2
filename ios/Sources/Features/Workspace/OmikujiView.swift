import SwiftUI

private enum OmikujiPalette {
    static let sky = Color(uiColor: UIColor { traits in
        traits.userInterfaceStyle == .dark
            ? UIColor(red: 0.09, green: 0.125, blue: 0.227, alpha: 1)
            : UIColor(red: 1, green: 0.91, blue: 0.76, alpha: 1)
    })
    static let sun = Color(uiColor: UIColor { traits in
        traits.userInterfaceStyle == .dark
            ? UIColor(red: 1, green: 0.714, blue: 0.361, alpha: 1)
            : UIColor(red: 0.961, green: 0.62, blue: 0.239, alpha: 1)
    })
    static let paper = Color(red: 1, green: 0.984, blue: 0.949)
    static let paperForeground = Color(red: 0.173, green: 0.11, blue: 0.063)
    static let vermilion = Color(red: 0.725, green: 0.22, blue: 0.176)
}

/// 元旦のおみくじ。年の運勢はユーザー ID と年から決まり、同じ年は何度開いても同じ結果になる。
struct OmikujiView: View {
    let presentation: OmikujiPresentation
    @Environment(\.dismiss) private var dismiss

    private var zodiac: String {
        let emojis = ["🐭", "🐮", "🐯", "🐰", "🐲", "🐍", "🐴", "🐑", "🐵", "🐔", "🐶", "🐷"]
        let value = presentation.year - 4
        return emojis[((value % 12) + 12) % 12]
    }

    var body: some View {
        ScrollView {
            VStack(spacing: 0) {
                header
                fortunePaper
                Text("今年もよい一年になりますように")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .padding(.top, 16)
                Button("閉じる") { dismiss() }
                    .buttonStyle(.borderedProminent)
                    .tint(AppDesign.primary)
                    .foregroundStyle(AppDesign.primaryForeground)
                    .accessibilityIdentifier("omikuji-close")
                    .padding(.top, 12)
            }
            .padding(.bottom, 24)
        }
        .background(OmikujiPalette.sky.ignoresSafeArea())
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
        .accessibilityIdentifier("omikuji-sheet")
    }

    private var header: some View {
        ZStack {
            Image(systemName: "sunrise.fill")
                .font(.system(size: 120))
                .foregroundStyle(OmikujiPalette.sun.opacity(0.4))
                .offset(y: 26)
                .accessibilityHidden(true)
            VStack(spacing: 8) {
                Text("🎍")
                    .font(.system(size: 32))
                    .frame(width: 52, height: 52)
                    .background(OmikujiPalette.paper.opacity(0.9), in: Circle())
                    .accessibilityHidden(true)
                // 数値の補間は桁区切り（2,027）になるので、年は文字列で入れる。
                Text("\(String(presentation.year))年 元旦おみくじ")
                    .font(.title2.bold())
                    .multilineTextAlignment(.center)
                Text("今年の運勢を占いました。何度でも見られます。")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .multilineTextAlignment(.center)
            }
            .padding(.vertical, 20)
        }
        .frame(maxWidth: .infinity)
        .overlay(alignment: .topLeading) {
            Text(zodiac)
                .font(.title2)
                .frame(width: 40, height: 40)
                .background(OmikujiPalette.paper.opacity(0.9), in: Circle())
                .padding(.leading, 16)
                .padding(.top, 12)
                .accessibilityHidden(true)
        }
        .overlay(alignment: .topTrailing) {
            VStack(spacing: 0) {
                Text("元")
                Text("旦")
            }
            .font(.caption2.bold())
            .foregroundStyle(OmikujiPalette.vermilion)
            .frame(width: 40, height: 44)
            .background(OmikujiPalette.paper.opacity(0.9), in: RoundedRectangle(cornerRadius: 6))
            .overlay(RoundedRectangle(cornerRadius: 6).stroke(OmikujiPalette.vermilion, lineWidth: 2))
            .rotationEffect(.degrees(-6))
            .padding(.trailing, 16)
            .padding(.top, 12)
            .accessibilityHidden(true)
        }
    }

    private var fortunePaper: some View {
        VStack(spacing: 14) {
            HStack {
                Text("御神籤")
                    .font(.caption2.bold())
                    .tracking(2)
                    .foregroundStyle(OmikujiPalette.vermilion)
                    .accessibilityHidden(true)
                Spacer()
                Text("\(zodiac) \(String(presentation.year))")
                    .font(.caption2.weight(.medium))
                    .foregroundStyle(OmikujiPalette.paperForeground.opacity(0.75))
            }
            HStack(spacing: 12) {
                Rectangle()
                    .fill(OmikujiPalette.vermilion.opacity(0.25))
                    .frame(height: 1)
                Text(presentation.rank.label)
                    .font(.system(size: 40, weight: .black))
                    .tracking(6)
                    .foregroundStyle(OmikujiPalette.vermilion)
                    .accessibilityIdentifier("omikuji-rank")
                Rectangle()
                    .fill(OmikujiPalette.vermilion.opacity(0.25))
                    .frame(height: 1)
            }
            Text(presentation.rank.message)
                .font(.subheadline)
                .multilineTextAlignment(.center)
                .foregroundStyle(OmikujiPalette.paperForeground.opacity(0.85))
            HStack {
                HStack(spacing: 5) {
                    ForEach(0..<3, id: \.self) { _ in
                        Circle().fill(OmikujiPalette.vermilion.opacity(0.35)).frame(width: 5, height: 5)
                    }
                }
                Spacer()
                Text("福")
                    .font(.subheadline.bold())
                    .foregroundStyle(OmikujiPalette.vermilion)
                    .frame(width: 44, height: 44)
                    .overlay(RoundedRectangle(cornerRadius: 6).stroke(OmikujiPalette.vermilion, lineWidth: 2))
                    .rotationEffect(.degrees(-6))
                    .accessibilityHidden(true)
            }
            .accessibilityHidden(true)
        }
        .padding(.horizontal, 20)
        .padding(.vertical, 18)
        .background(OmikujiPalette.paper, in: RoundedRectangle(cornerRadius: 20))
        .foregroundStyle(OmikujiPalette.paperForeground)
        .overlay(
            RoundedRectangle(cornerRadius: 20)
                .stroke(OmikujiPalette.vermilion.opacity(0.2), lineWidth: 1)
        )
        .shadow(color: .black.opacity(0.12), radius: 12, y: 4)
        .padding(.horizontal, 16)
    }
}
