import SwiftUI

enum AppDesign {
    // Zoo本体の配色に合わせ、黄色は黒文字の主要操作に使う。
    // 原本: https://github.com/Zli-UoA/zoo2/blob/main/frontend/src/styles.css
    static let primary = Color(red: 1, green: 214.0 / 255, blue: 0)
    static let primaryForeground = Color.black
    // ライト表示のガラス製タブでも文字が薄くならないよう、本体の濃いアクセント文字色を使う。
    static let navigationTint = adaptiveColor(light: 0x424242, dark: 0xD9D9D9)
    static let link = adaptiveColor(light: 0x1D4ED8, dark: 0x8AB4FF)
    static let externalLink = Color(uiColor: .link)
    static let messageTarget = primary
    // 背景・カード・選択状態に明度差をつけ、真っ黒の強い対比を和らげる。
    static let background = Color("AppBackground")
    static let surface = adaptiveColor(light: .secondarySystemBackground, dark: 0x242427)
    static let selectionBackground = adaptiveColor(light: 0xFFF6CC, dark: 0x36363A)
    static let selectionForeground = adaptiveColor(light: 0x000000, dark: 0xE5E5E5)
    static let unreadConversationForeground = adaptiveColor(light: .label, dark: 0xFFFFFF)
    static let readConversationForeground = adaptiveColor(light: .secondaryLabel, dark: 0x909095)
    /// 在席のランプ（アクティブは緑の丸、離席は灰色の輪）。
    static let presenceActive = Color(uiColor: .systemGreen)
    static let presenceAway = Color(uiColor: .systemGray)
    static let accentBackground = adaptiveColor(light: 0xFFFBE8, dark: 0x303034)
    static let horizontalInset: CGFloat = 12
    static let spacing: CGFloat = 8
    static let cornerRadius: CGFloat = 16
    static let minimumControlSize: CGFloat = 44
    static let rowInsets = EdgeInsets(top: 8, leading: 12, bottom: 8, trailing: 12)

    private static func adaptiveColor(light: UInt32, dark: UInt32) -> Color {
        adaptiveColor(light: uiColor(light), dark: dark)
    }

    private static func adaptiveColor(light: UIColor, dark: UInt32) -> Color {
        Color(uiColor: UIColor { traits in
            traits.userInterfaceStyle == .dark ? uiColor(dark) : light.resolvedColor(with: traits)
        })
    }

    private static func uiColor(_ rgb: UInt32) -> UIColor {
        UIColor(red: CGFloat((rgb >> 16) & 0xFF) / 255,
                green: CGFloat((rgb >> 8) & 0xFF) / 255,
                blue: CGFloat(rgb & 0xFF) / 255, alpha: 1)
    }
}

struct AppList<Content: View>: View {
    @ViewBuilder var content: Content
    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        List {
            content
                .listRowInsets(AppDesign.rowInsets)
                .listRowBackground(colorScheme == .dark ? AppDesign.background : nil)
        }
        .listStyle(.plain)
        .scrollContentBackground(colorScheme == .dark ? .hidden : .automatic)
        .background((colorScheme == .dark ? AppDesign.background : .clear).ignoresSafeArea())
        .listSectionSpacing(AppDesign.spacing)
        .contentMargins(.horizontal, 0, for: .scrollContent)
        .contentMargins(.top, AppDesign.spacing, for: .scrollContent)
        .environment(\.defaultMinListRowHeight, AppDesign.minimumControlSize)
    }
}

struct AppForm<Content: View>: View {
    @ViewBuilder var content: Content
    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        Form {
            content.listRowBackground(colorScheme == .dark ? AppDesign.surface : nil)
        }
            .listSectionSpacing(12)
            .scrollContentBackground(colorScheme == .dark ? .hidden : .automatic)
            .background((colorScheme == .dark ? AppDesign.background : .clear).ignoresSafeArea())
    }
}

struct AppCloseButton: View {
    let action: () -> Void

    var body: some View {
        Button("閉じる", systemImage: "xmark", action: action)
            .labelStyle(.iconOnly)
            .tint(AppDesign.navigationTint)
    }
}

extension View {
    func appSearch<Actions: View>(text: Binding<String>, prompt: LocalizedStringKey, identifier: String,
                                  @ViewBuilder actions: () -> Actions) -> some View {
        modifier(AppSearch(text: text, prompt: prompt, identifier: identifier, actions: actions()))
    }

    func appSearch(text: Binding<String>, prompt: LocalizedStringKey, identifier: String) -> some View {
        appSearch(text: text, prompt: prompt, identifier: identifier) { EmptyView() }
    }
}

struct AppSearchField: View {
    @Binding var text: String
    let prompt: LocalizedStringKey
    let identifier: String
    @FocusState.Binding var focused: Bool

    var body: some View {
        HStack(spacing: AppDesign.spacing) {
            Image(systemName: "magnifyingglass").font(.system(size: 17))
                .foregroundStyle(.secondary).accessibilityHidden(true)
            TextField(prompt, text: $text)
                .textInputAutocapitalization(.never).autocorrectionDisabled()
                .submitLabel(.search).focused($focused)
                .accessibilityIdentifier("\(identifier)-search-input")
            if !text.isEmpty {
                Button { text = "" } label: {
                    Image(systemName: "xmark.circle.fill").font(.system(size: 17)).foregroundStyle(.secondary)
                        .frame(width: AppDesign.minimumControlSize, height: AppDesign.minimumControlSize)
                        .contentShape(Rectangle())
                }
                .accessibilityLabel("検索語を消去")
                .accessibilityIdentifier("clear-\(identifier)-search")
            }
        }
        .padding(.horizontal, AppDesign.horizontalInset).frame(minHeight: AppDesign.minimumControlSize)
        .glassEffect(.regular, in: Capsule())
        .background { if focused { KeyboardInputArea() } }
    }
}

private struct AppSearch<Actions: View>: ViewModifier {
    @Binding var text: String
    let prompt: LocalizedStringKey
    let identifier: String
    let actions: Actions
    @State private var presented = false
    @FocusState private var focused: Bool
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    func body(content: Content) -> some View {
        content
            .safeAreaInset(edge: .top, spacing: 0) {
                if presented { searchBar }
            }
            .toolbar {
                ToolbarItemGroup(placement: .topBarTrailing) {
                    Button("検索", systemImage: "magnifyingglass") {
                        presented = true
                        focused = true
                    }
                    .accessibilityIdentifier("search-\(identifier)")
                    actions
                }
            }
    }

    private var searchBar: some View {
        let layout = dynamicTypeSize.isAccessibilitySize
            ? AnyLayout(VStackLayout(alignment: .trailing, spacing: 4))
            : AnyLayout(HStackLayout(spacing: AppDesign.spacing))
        return GlassEffectContainer(spacing: AppDesign.spacing) {
            layout {
                AppSearchField(text: $text, prompt: prompt, identifier: identifier, focused: $focused)
                Button {
                    focused = false
                    text = ""
                    presented = false
                } label: {
                    Image(systemName: "xmark").font(.system(size: 17, weight: .semibold))
                        .foregroundStyle(AppDesign.navigationTint)
                        .frame(width: AppDesign.minimumControlSize, height: AppDesign.minimumControlSize)
                        .contentShape(Rectangle())
                }
                .glassEffect(.regular.interactive(), in: Circle())
                .accessibilityLabel("検索を閉じる")
                .accessibilityIdentifier("close-\(identifier)-search")
            }
        }
        .buttonStyle(.plain)
        .padding(.horizontal, AppDesign.horizontalInset).padding(.vertical, AppDesign.spacing)
        .task { focused = true }
    }
}
