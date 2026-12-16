import Testing
import UIKit
@testable import Zoo

@MainActor @Suite("キーボードの外側のタップ")
struct KeyboardDismissalTests {
    @Test("補助バーと、一部だけ重なるキーボードを区別する", arguments: [
        (CGFloat(320), CGRect.zero, false),
        (74, CGRect(x: 0, y: 950, width: 768, height: 74), false),
        (320, CGRect(x: 0, y: 950, width: 768, height: 74), true),
        (233, CGRect(x: 0, y: 1040, width: 768, height: 233), false),
        (320, CGRect(x: 0, y: 704, width: 768, height: 320), true),
        (225, CGRect(x: 84, y: 300, width: 320, height: 225), true),
    ])
    func keyboardVisibility(height: CGFloat, frame: CGRect, expected: Bool) {
        let bounds = CGRect(x: 0, y: 0, width: 768, height: 1024)
        #expect(KeyboardDismissal.showsSoftwareKeyboard(height: height, layoutFrame: frame, in: bounds) == expected)
    }
}
