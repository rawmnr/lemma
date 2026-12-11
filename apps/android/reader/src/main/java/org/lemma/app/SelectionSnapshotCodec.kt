package org.lemma.app

import org.json.JSONArray
import org.json.JSONObject
import org.lemma.hardwarelab.PageKey
import org.lemma.hardwarelab.Sheet
import org.lemma.hardwarelab.Stroke
import org.lemma.hardwarelab.Tool

/**
 * P1.2-D2: builds the bounded immutable snapshot of the selected original
 * strokes for one selection event. Pure and isolated: it reads the capture
 * engine's immutable [Sheet] and the immutable [PageKey], and encodes the
 * exact page-normalized samples the engine recorded (view-pixel source points
 * are never included — they are layout-relative and would relocate ink).
 *
 * Every limit is a hard refusal (null), never a silent truncation: a selection
 * that cannot be expressed within the transport budget falls back to the bare
 * block/stroke-count selection message.
 */
internal object SelectionSnapshotCodec {

    private const val MAX_SAMPLES_PER_STROKE = 4_096

    fun build(
        pageKey: PageKey,
        blocks: List<String>,
        selected: List<Stroke>,
        sheet: Sheet,
    ): InkMessages.SelectionSnapshot? {
        if (selected.isEmpty() || selected.size > InkMessages.MAX_SNAPSHOT_STROKES) return null
        if (blocks.isEmpty() || blocks.size > InkMessages.MAX_SNAPSHOT_BLOCKS) return null
        val order = sheet.strokes.withIndex().associate { (index, stroke) -> stroke.id to index }
        val encoded = ArrayList<InkMessages.SnapshotStroke>(selected.size)
        for (stroke in selected) {
            if (stroke.samples.isEmpty() || stroke.samples.size > MAX_SAMPLES_PER_STROKE) return null
            val rows = JSONArray()
            for (sample in stroke.samples) {
                rows.put(
                    JSONArray()
                        .put(sample.point.x.toDouble())
                        .put(sample.point.y.toDouble())
                        .put(sample.timeMs ?: JSONObject.NULL)
                        .put(sample.pressure?.toDouble() ?: JSONObject.NULL),
                )
            }
            encoded.add(
                InkMessages.SnapshotStroke(
                    id = stroke.id,
                    tool = if (stroke.tool == Tool.PEN) "pen" else "eraser",
                    order = order[stroke.id] ?: 0,
                    samples = rows,
                ),
            )
        }
        return InkMessages.SelectionSnapshot(
            pageKey = InkMessages.SnapshotPageKey(
                document = pageKey.document,
                revision = pageKey.revision,
                layout = pageKey.layout,
                page = pageKey.page,
            ),
            blocks = blocks,
            strokes = encoded,
        )
    }
}
