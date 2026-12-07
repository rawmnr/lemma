package org.lemma.hardwarelab

import org.json.JSONArray
import org.json.JSONObject

internal object SheetCodec {
    private fun box(b: Bounds) = JSONArray(listOf(b.left, b.top, b.right, b.bottom))
    private fun key(k: PageKey) = JSONArray(listOf(k.document, k.revision, k.layout, k.page)).toString()
    private fun values(items: JSONArray) = 0 until items.length()

    fun encode(page: PageKey, sheet: Sheet): String = encode(page, Sheet.Snapshot(sheet))

    fun encode(page: PageKey, sheet: Sheet.Snapshot): String {
        val strokes = JSONArray()
        for (stroke in sheet.strokes) {
            val samples = JSONArray()
            for (s in stroke.samples) {
                val encoded = JSONArray()
                    .put(s.point.x).put(s.point.y)
                    .put(s.timeMs ?: JSONObject.NULL)
                    .put(s.pressure ?: JSONObject.NULL)
                s.sourcePoint?.let { encoded.put(it.x).put(it.y) }
                samples.put(encoded)
            }
            strokes.put(JSONObject().put("id", stroke.id).put("tool", stroke.tool.name).put("samples", samples))
        }
        val annotations = JSONArray()
        for (a in sheet.annotations) {
            annotations.put(JSONObject().put("id", a.id).put("block", a.blockId)
                .put("strokes", JSONArray(a.strokeIds)).put("bounds", box(a.bounds))
                .put("createdAtMs", a.createdAtMs).put("answer", a.answer))
        }
        return JSONObject().put("format", 3).put("page", JSONArray(key(page)))
            .put("strokes", strokes).put("questionStrokes", JSONArray(sheet.questionIds))
            .put("annotations", annotations).toString()
    }

    fun decode(page: PageKey, json: String): Sheet {
        val root = JSONObject(json)
        val format = root.getInt("format")
        require(format in 1..3 && root.getJSONArray("page").toString() == key(page)) {
            "Sheet belongs to another format, document, revision, layout or page"
        }
        val strokes = root.getJSONArray("strokes")
        val ink = values(strokes).map { index ->
            val obj = strokes.getJSONObject(index)
            val samples = obj.getJSONArray("samples")
            Stroke(obj.getString("id"), Tool.valueOf(obj.getString("tool")), values(samples).map { sampleIndex ->
                val s = samples.getJSONArray(sampleIndex)
                Sample(Point(s.getDouble(0).toFloat(), s.getDouble(1).toFloat()),
                    if (s.isNull(2)) null else s.getLong(2),
                    if (s.isNull(3)) null else s.getDouble(3).toFloat(),
                    if (s.length() < 6 || s.isNull(4) || s.isNull(5)) null
                    else Point(s.getDouble(4).toFloat(), s.getDouble(5).toFloat()))
            })
        }
        require(ink.map(Stroke::id).toSet().size == ink.size) { "Duplicate stroke ID" }
        val annotations = when {
            format >= 3 -> {
                val stored = root.getJSONArray("annotations")
                values(stored).map { annotation(stored.getJSONObject(it)) }
            }
            root.has("annotation") -> listOf(root.getJSONObject("annotation").let { legacy ->
                val migrated = annotation(legacy, "legacy")
                val stable = JSONArray(listOf(key(page), migrated.blockId, migrated.strokeIds.sorted(),
                    migrated.createdAtMs, migrated.answer)).toString().toByteArray(Charsets.UTF_8)
                Annotation(java.util.UUID.nameUUIDFromBytes(stable).toString(), migrated.blockId,
                    migrated.strokeIds, migrated.bounds, migrated.createdAtMs, migrated.answer)
            })
            else -> emptyList()
        }
        val questionSelection = if (format >= 2) {
            val selected = root.getJSONArray("questionStrokes")
            values(selected).map(selected::getString).also {
                require(it.toSet().size == it.size) { "Duplicate question stroke ID" }
            }
        } else null
        return Sheet(ink, annotations, questionSelection)
    }

    private fun annotation(value: JSONObject, id: String = value.getString("id")): Annotation {
        val b = value.getJSONArray("bounds")
        val referenced = value.getJSONArray("strokes")
        val strokeIds = values(referenced).map(referenced::getString)
        return Annotation(id, value.getString("block"), strokeIds,
            Bounds(b.getDouble(0).toFloat(), b.getDouble(1).toFloat(),
                b.getDouble(2).toFloat(), b.getDouble(3).toFloat()),
            value.getLong("createdAtMs"), value.getString("answer"))
    }
}
