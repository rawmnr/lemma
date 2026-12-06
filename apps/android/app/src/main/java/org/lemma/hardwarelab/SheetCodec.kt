package org.lemma.hardwarelab

import org.json.JSONArray
import org.json.JSONObject

internal object SheetCodec {
    private fun box(b: Bounds) = JSONArray(listOf(b.left, b.top, b.right, b.bottom))
    private fun key(k: PageKey) = JSONArray(listOf(k.document, k.revision, k.layout, k.page)).toString()
    private fun values(items: JSONArray) = 0 until items.length()

    fun encode(page: PageKey, sheet: Sheet): String {
        val strokes = JSONArray()
        for (stroke in sheet.strokes) {
            val samples = JSONArray()
            for (s in stroke.samples) {
                samples.put(JSONArray(listOf(s.point.x, s.point.y, s.timeMs ?: JSONObject.NULL,
                    s.pressure ?: JSONObject.NULL)))
            }
            strokes.put(JSONObject().put("id", stroke.id).put("tool", stroke.tool.name).put("samples", samples))
        }
        val root = JSONObject().put("format", 1).put("page", JSONArray(key(page))).put("strokes", strokes)
        sheet.annotation?.let {
            root.put("annotation", JSONObject().put("block", it.blockId).put("strokes", JSONArray(it.strokeIds))
                .put("bounds", box(it.bounds)).put("createdAtMs", it.createdAtMs).put("answer", it.answer))
        }
        return root.toString()
    }

    fun decode(page: PageKey, json: String): Sheet {
        val root = JSONObject(json)
        require(root.getInt("format") == 1 && root.getJSONArray("page").toString() == key(page)) {
            "Sheet belongs to another format, document, revision, layout or page"
        }
        val strokes = root.getJSONArray("strokes")
        val ink = values(strokes).mapTo(mutableListOf()) { index ->
            val obj = strokes.getJSONObject(index)
            val samples = obj.getJSONArray("samples")
            Stroke(obj.getString("id"), Tool.valueOf(obj.getString("tool")), values(samples).map {
                val s = samples.getJSONArray(it)
                Sample(Point(s.getDouble(0).toFloat(), s.getDouble(1).toFloat()),
                    if (s.isNull(2)) null else s.getLong(2), if (s.isNull(3)) null else s.getDouble(3).toFloat())
            })
        }
        val ids = ink.map(Stroke::id).toSet()
        require(ids.size == ink.size) { "Duplicate stroke ID" }
        val annotation = root.optJSONObject("annotation")?.let {
            val b = it.getJSONArray("bounds")
            val referenced = it.getJSONArray("strokes")
            val strokeIds = values(referenced).map(referenced::getString)
            require(strokeIds.isNotEmpty() && ids.containsAll(strokeIds)) { "Missing annotation strokes" }
            Annotation(it.getString("block"), strokeIds,
                Bounds(b.getDouble(0).toFloat(), b.getDouble(1).toFloat(), b.getDouble(2).toFloat(), b.getDouble(3).toFloat()),
                it.getLong("createdAtMs"), it.getString("answer"))
        }
        return Sheet(ink, annotation)
    }
}
