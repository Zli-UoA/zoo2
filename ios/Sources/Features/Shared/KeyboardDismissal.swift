import SwiftUI
import UIKit

// SwiftUI のボタンや余白も含め、入力を続ける領域を実際の表示位置で判定する。
struct KeyboardInputArea: UIViewRepresentable {
    private static let areas = NSHashTable<UIView>.weakObjects()

    func makeUIView(context: Context) -> UIView {
        let view = UIView()
        view.isUserInteractionEnabled = false
        Self.areas.add(view)
        return view
    }

    func updateUIView(_ view: UIView, context: Context) {}

    static func contains(_ touch: UITouch) -> Bool {
        areas.allObjects.contains { area in
            area.window === touch.window && area.bounds.contains(touch.location(in: area))
        }
    }
}

struct KeyboardDismissal: UIViewRepresentable {
    func makeUIView(context: Context) -> Observer {
        let view = Observer()
        view.isUserInteractionEnabled = false
        return view
    }

    func updateUIView(_ view: Observer, context: Context) {}

    final class Observer: UIView, UIGestureRecognizerDelegate {
        private weak var input: UIView?
        private lazy var tap = UITapGestureRecognizer(target: self, action: #selector(dismissKeyboard))

        override func didMoveToWindow() {
            super.didMoveToWindow()
            tap.view?.removeGestureRecognizer(tap)
            NotificationCenter.default.removeObserver(self)
            guard window != nil else { return }
            tap.delegate = self
            tap.cancelsTouchesInView = false
            for name in [UITextField.textDidBeginEditingNotification, UITextView.textDidBeginEditingNotification] {
                NotificationCenter.default.addObserver(self, selector: #selector(editingBegan), name: name, object: nil)
            }
            for name in [UITextField.textDidEndEditingNotification, UITextView.textDidEndEditingNotification] {
                NotificationCenter.default.addObserver(self, selector: #selector(editingEnded), name: name, object: nil)
            }
        }

        @objc private func editingBegan(_ notification: Notification) {
            guard let field = notification.object as? UIView, let window, field.window === window else { return }
            input = field
            window.addGestureRecognizer(tap)
        }

        @objc private func editingEnded(_ notification: Notification) {
            guard notification.object as? UIView === input else { return }
            input = nil
            tap.view?.removeGestureRecognizer(tap)
        }

        func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldReceive touch: UITouch) -> Bool {
            guard input?.isFirstResponder == true, !KeyboardInputArea.contains(touch) else { return false }
            var view = touch.view
            while let current = view {
                if current is UITextField || current is UISearchBar || (current as? UITextView)?.isEditable == true {
                    return false
                }
                view = current.superview
            }
            return true
        }

        func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer,
                               shouldRecognizeSimultaneouslyWith otherGestureRecognizer: UIGestureRecognizer) -> Bool {
            true
        }

        @objc private func dismissKeyboard() {
            input?.resignFirstResponder()
        }
    }
}
