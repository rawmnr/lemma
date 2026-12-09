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

    private var activeTarget: View? = null

    fun attach(content: View, ink: InkView) {
        check(!::content.isInitialized) { "InkStage already attached" }
        this.content = content
        this.ink = ink
        addView(content, LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT))
        addView(ink, LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT))
    }

    override fun dispatchTouchEvent(event: MotionEvent): Boolean {
        val action = event.actionMasked
        if (action == MotionEvent.ACTION_DOWN) {
            activeTarget = if (shouldRouteToInk(event)) ink else content
        }
        val target = activeTarget ?: if (shouldRouteToInk(event)) ink else content
        if (action == MotionEvent.ACTION_UP || action == MotionEvent.ACTION_CANCEL) {
            activeTarget = null
        }
        return target.dispatchTouchEvent(event)
    }

    private fun shouldRouteToInk(event: MotionEvent): Boolean {
        if (!isPenEvent(event)) return false
        if (ink.visibility != View.VISIBLE || !ink.inputEligible) return false
        val page = ink.geometry?.page ?: return false
        val index = event.actionIndex
        return page.contains(org.lemma.hardwarelab.Point(event.getX(index), event.getY(index)))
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
