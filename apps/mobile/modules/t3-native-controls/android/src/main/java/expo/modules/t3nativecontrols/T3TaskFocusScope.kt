package expo.modules.t3nativecontrols

import android.content.Context
import android.view.View
import android.view.ViewGroup
import android.view.accessibility.AccessibilityEvent
import expo.modules.kotlin.AppContext
import expo.modules.kotlin.viewevent.EventDispatcher
import expo.modules.kotlin.views.ExpoView
import java.lang.ref.WeakReference

internal class T3TaskFocusScope(
  context: Context,
  appContext: AppContext,
) : ExpoView(context, appContext) {
  private val onFocusChanged by EventDispatcher()
  private var focused: WeakReference<View>? = null

  override fun requestSendAccessibilityEvent(child: View, event: AccessibilityEvent): Boolean {
    val accepted = super.requestSendAccessibilityEvent(child, event)
    if (!accepted) return false
    when (event.eventType) {
      AccessibilityEvent.TYPE_VIEW_ACCESSIBILITY_FOCUSED -> {
        val target = child.accessibilityFocusedDescendant()
        focused = target?.let { WeakReference(it) }
        val tags = generateSequence(target) { it.parent as? View }
          .takeWhile { it !== this }
          .map { it.id }
          .toList()
        onFocusChanged(mapOf("tags" to tags))
      }
      AccessibilityEvent.TYPE_VIEW_ACCESSIBILITY_FOCUS_CLEARED -> {
        val released = focused?.get()
        // Removal also emits a clear. Let the mounting transaction distinguish it from a move.
        post {
          if (released != null && released === focused?.get() && released.isAttachedToWindow &&
            released.isEnabled && !released.isAccessibilityFocused
          ) {
            focused = null
            onFocusChanged(mapOf("tags" to emptyList<Int>()))
          }
        }
      }
    }
    return true
  }
}

internal fun View.accessibilityFocusedDescendant(): View? {
  if (isAccessibilityFocused) return this
  if (this is ViewGroup) {
    for (index in 0 until childCount) {
      getChildAt(index).accessibilityFocusedDescendant()?.let { return it }
    }
  }
  return null
}
