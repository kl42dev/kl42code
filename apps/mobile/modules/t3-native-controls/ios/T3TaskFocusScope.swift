import ExpoModulesCore
import UIKit

final class T3TaskFocusScope: ExpoView {
  private let onFocusChanged = EventDispatcher()

  override func didMoveToWindow() {
    super.didMoveToWindow()
    NotificationCenter.default.removeObserver(self, name: UIAccessibility.elementFocusedNotification, object: nil)
    guard window != nil else { return }
    NotificationCenter.default.addObserver(
      self,
      selector: #selector(accessibilityFocusChanged),
      name: UIAccessibility.elementFocusedNotification,
      object: nil
    )
  }

  @objc private func accessibilityFocusChanged(_ notification: Notification) {
    let element = notification.userInfo?[UIAccessibility.focusedElementUserInfoKey]
    var view = Self.hostView(for: element)
    var tags: [Int] = []
    while let current = view, current !== self {
      tags.append(current.tag)
      view = current.superview
    }
    onFocusChanged(["tags": view === self ? tags : []])
  }

  static func hostView(for element: Any?) -> UIView? {
    (element as? UIView) ?? (element as? UIAccessibilityElement)?.accessibilityContainer as? UIView
  }
}
