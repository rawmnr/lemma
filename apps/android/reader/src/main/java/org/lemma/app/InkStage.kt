package org.lemma.app

import android.content.Context
import android.view.MotionEvent
import android.view.View
import android.widget.FrameLayout
import org.lemma.hardwarelab.InkView

/**
 * Overlay stage: the WebView content below, the native vector ink view above
 * it, both filling the stage. Touch routing separates pen from finger by
 * pointer tool type (the documented discriminator; source bits overlap on
 * combined touchscreen/stylus digitizers): STYLUS and ERASER pointers go to
 * the ink surface, finger and everything else go to the WebView, so
 * scrolling, taps and the Ask panel keep working while the pen draws.
 */
internal class InkStage(context: Context) : FrameLayout(context) {

    lateinit var content: View
        private set
    lateinit var ink: InkView
        private set

    fun attach(content: View, ink: InkView) {
        check(!::content.isInitialized) { "InkStage already attached" }
        this.content = content
        this.ink = ink
        addView(content, LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT))
        addView(ink, LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT))
    }

    override fun dispatchTouchEvent(event: MotionEvent): Boolean {
        val target = if (isPenEvent(event)) ink else content
        return target.dispatchTouchEvent(event)
    }

    companion object {
        fun isPenEvent(event: MotionEvent): Boolean {
            for (index in 0 until event.pointerCount) {
                when (event.getToolType(index)) {
                    MotionEvent.TOOL_TYPE_STYLUS, MotionEvent.TOOL_TYPE_ERASER -> return true
                }
            }
            return false
        }
    }
}
