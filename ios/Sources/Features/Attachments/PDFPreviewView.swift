import PDFKit
import SwiftUI

enum AttachmentPDF {
    static func decode(_ data: Data) throws -> PDFDocument {
        guard let document = PDFDocument(data: data) else { throw PDFPreviewError.invalidDocument }
        guard !document.isLocked else { throw PDFPreviewError.passwordProtected }
        guard document.pageCount > 0 else { throw PDFPreviewError.invalidDocument }
        return document
    }

    @concurrent
    static func thumbnail(_ data: Data) async throws -> UIImage {
        try Task.checkCancellation()
        let document = try decode(data)
        guard let page = document.page(at: 0) else { throw PDFPreviewError.invalidDocument }
        // 閲覧用のPDFDocumentを共有せず、一覧には小さな画像だけを残す。
        let image = page.thumbnail(of: CGSize(width: 600, height: 800), for: .cropBox)
        try Task.checkCancellation()
        return image
    }
}

enum PDFPreviewError: LocalizedError, Equatable {
    case invalidDocument, passwordProtected

    var errorDescription: String? {
        switch self {
        case .invalidDocument: "このファイルをPDFとして開けません。ファイルが破損している可能性があります。"
        case .passwordProtected: "パスワードで保護されたPDFには対応していません。"
        }
    }
}

/// 全画面のPDFで、表示中のページと、前後・番号入力による移動を橋渡しする。
@MainActor @Observable
final class PDFPageState {
    private(set) var count: Int
    /// 表示中のページ（1始まり）。
    private(set) var current = 1
    @ObservationIgnored var jump: ((Int) -> Void)?

    init(count: Int) { self.count = count }

    func clamped(_ page: Int) -> Int { min(max(page, 1), max(count, 1)) }
    func go(to page: Int) { jump?(clamped(page)) }
    func go(by offset: Int) { go(to: current + offset) }
    fileprivate func show(_ page: Int) { current = clamped(page) }
}

struct PDFPreviewView: UIViewRepresentable {
    let document: PDFDocument
    let pages: PDFPageState
    var onDismiss: () -> Void

    func makeUIView(context: Context) -> AttachmentPDFView {
        let view = AttachmentPDFView(document: document, onDismiss: onDismiss)
        view.bind(pages)
        return view
    }

    func updateUIView(_ view: AttachmentPDFView, context: Context) {
        view.onDismiss = onDismiss
        if view.document !== document { view.document = document }
    }
}

final class AttachmentPDFView: PDFView {
    var onDismiss: () -> Void
    private lazy var dismissGesture = AttachmentPreviewDismissGesture(view: self, canDismiss: { [weak self] in
        self?.canDismissByDragging == true
    }, onDismiss: { [weak self] in self?.onDismiss() })

    init(document: PDFDocument, onDismiss: @escaping () -> Void) {
        self.onDismiss = onDismiss
        super.init(frame: .zero)
        displayMode = .singlePageContinuous
        displayDirection = .vertical
        autoScales = true
        backgroundColor = .secondarySystemBackground
        accessibilityIdentifier = "attachment-pdf-view"
        accessibilityHint = "ピンチで拡大縮小。拡大していない状態で、先頭から下へ強くスワイプすると閉じます。"
        self.document = document
        _ = dismissGesture
    }

    required init?(coder: NSCoder) { nil }

    func bind(_ pages: PDFPageState) {
        pages.jump = { [weak self] page in
            guard let self, let target = document?.page(at: page - 1) else { return }
            go(to: target)
        }
        NotificationCenter.default.addObserver(forName: .PDFViewPageChanged, object: self, queue: .main) { [weak self, weak pages] _ in
            MainActor.assumeIsolated {
                guard let self, let pages, let document = self.document, let page = self.currentPage else { return }
                pages.show(document.index(for: page) + 1)
            }
        }
    }

    var canDismissByDragging: Bool {
        guard scaleFactor <= scaleFactorForSizeToFit * 1.01 else { return false }
        // PDFKitの非公開クラス名に依存せず、文書を保持するスクロール領域を探す。
        var ancestor = documentView?.superview
        while let view = ancestor, view !== self {
            if let scrollView = view as? UIScrollView {
                return !scrollView.isZooming && scrollView.contentOffset.y <= -scrollView.adjustedContentInset.top + 1
            }
            ancestor = view.superview
        }
        return false
    }
}

/// 前後のページへのボタンと、ページ番号の入力（Web版のPDFプレビューと同じ操作）。
struct PDFPageControls: View {
    let pages: PDFPageState
    @State private var input = "1"
    @FocusState private var focused: Bool

    var body: some View {
        HStack(spacing: 12) {
            Button { pages.go(by: -1) } label: { Image(systemName: "chevron.left") }
                .disabled(pages.current <= 1)
                .accessibilityLabel("前のページ")
                .accessibilityIdentifier("pdf-page-previous")
            TextField("ページ番号", text: $input)
                .keyboardType(.numberPad)
                .multilineTextAlignment(.center)
                .frame(width: 56)
                .textFieldStyle(.roundedBorder)
                .focused($focused)
                .accessibilityLabel("ページ番号")
                .accessibilityIdentifier("pdf-page-input")
                .onSubmit(commit)
                .toolbar {
                    ToolbarItemGroup(placement: .keyboard) {
                        Spacer()
                        Button("移動", action: commit)
                    }
                }
            Text("/ \(pages.count)").foregroundStyle(.secondary)
                .accessibilityLabel("全\(pages.count)ページ")
                .accessibilityIdentifier("pdf-page-count")
            Button { pages.go(by: 1) } label: { Image(systemName: "chevron.right") }
                .disabled(pages.current >= pages.count)
                .accessibilityLabel("次のページ")
                .accessibilityIdentifier("pdf-page-next")
        }
        .font(.callout)
        .padding(8)
        .onChange(of: pages.current) { if !focused { input = String(pages.current) } }
        .onChange(of: focused) { if !focused { input = String(pages.current) } }
    }

    private func commit() {
        if let page = Int(input) { pages.go(to: page) }
        focused = false
        input = String(pages.clamped(Int(input) ?? pages.current))
    }
}

/// PDF本体とページ操作。文書ごとに状態を作り直す。
struct PDFPreviewContent: View {
    let document: PDFDocument
    var onDismiss: () -> Void
    @State private var pages: PDFPageState

    init(document: PDFDocument, onDismiss: @escaping () -> Void) {
        self.document = document
        self.onDismiss = onDismiss
        _pages = State(initialValue: PDFPageState(count: document.pageCount))
    }

    var body: some View {
        VStack(spacing: 0) {
            PDFPreviewView(document: document, pages: pages, onDismiss: onDismiss)
            PDFPageControls(pages: pages)
        }
    }
}
