package org.lemma.hardwarelab

/** One raw input sample exactly as delivered by the input backend.
 *  Coordinates, timestamp and pressure are retained verbatim — no SDK coordinate guesses,
 *  scaling or interpretation. */
internal data class RawPoint(val x: Float, val y: Float, val timeMs: Long?, val pressure: Float?) {
    val point get() = Point(x, y)
    val finite get() = x.isFinite() && y.isFinite()
}

/** Whole-list admission rules for raw vendor samples.
 *  Inclusive measured boundaries are accepted; the entire point list is rejected when any
 *  sample's x/y is non-finite or outside `bounds`. */
internal object RawStroke {
    class Offender(val point: Point, val reason: String)

    fun offending(points: List<RawPoint>, bounds: Bounds): Offender? {
        if (points.isEmpty()) return null
        if (!bounds.ordered || bounds.width <= 0f || bounds.height <= 0f) {
            return Offender(points.first().point, "invalid measured page bounds")
        }
        for (sample in points) {
            if (!sample.finite) return Offender(sample.point, "non-finite x/y")
            if (!bounds.contains(sample.point)) {
                return Offender(sample.point, "outside measured page bounds $bounds")
            }
        }
        return null
    }

    /** Converts each accepted raw point exactly once; raw view coordinates remain alongside layout coordinates. */
    fun samples(points: List<RawPoint>, bounds: Bounds): MutableList<Sample>? {
        if (points.isEmpty() || offending(points, bounds) != null) return null
        return points.mapTo(mutableListOf()) { raw ->
            Sample(Point((raw.x - bounds.left) / bounds.width, (raw.y - bounds.top) / bounds.height),
                raw.timeMs, raw.pressure?.takeIf(Float::isFinite), raw.point)
        }
    }
}