package com.fallahibagaskara.museswitcher

/**
 * Pure group-chat logic, ported 1:1 from iOS GroupChatLogic
 * (GroupChatModels.swift), which is itself the desktop GroupEngine:
 * the mention parser, routing strip, prompt sections, review / A2A /
 * summary templates and their truncation limits. Mandarin everyone-words
 * are page/routing matchers, kept verbatim — muse.ai can render in
 * either language.
 */

data class GroupMentionParse(
    var mentionAll: Boolean = false,
    var memberIds: MutableList<String> = mutableListOf(),
    var channels: MutableList<String> = mutableListOf()
)

object GroupLogic {

    private fun isAlnum(c: Char?): Boolean =
        c != null && c.code < 128 && (c.isLetter() || c.isDigit())

    /**
     * A mention starts with @ or full-width ＠ and only counts when the
     * character before it is not an ASCII letter/digit (keeps a@all.com an
     * email). Everyone-words, then members by exact name case-insensitively
     * longest first (names with spaces work; deliberately no boundary
     * check after a member name, like desktop), then channel tokens.
     */
    fun parseMentions(text: String, members: List<Pair<String, String>>): GroupMentionParse {
        val sorted = members.filter { it.second.isNotEmpty() }
            .sortedByDescending { it.second.length }
        val result = GroupMentionParse()
        var i = 0
        while (i < text.length) {
            val ch = text[i]
            if (ch != '@' && ch != '＠') { i++; continue }
            if (i > 0 && isAlnum(text[i - 1])) { i++; continue }
            val after = text.substring(i + 1)
            val lowerAfter = after.lowercase()
            if (after.startsWith("全体成员") || after.startsWith("全体") ||
                after.startsWith("所有人") ||
                (lowerAfter.startsWith("all") && !isAlnum(after.getOrNull(3)))
            ) {
                result.mentionAll = true; i++; continue
            }
            var matched = false
            for (member in sorted) {
                if (lowerAfter.startsWith(member.second.lowercase())) {
                    if (member.first !in result.memberIds) result.memberIds.add(member.first)
                    i += 1 + member.second.length; matched = true; break
                }
            }
            if (matched) continue
            for (channel in listOf("muse", "api", "cli")) {
                if (lowerAfter.startsWith(channel) && !isAlnum(after.getOrNull(channel.length))) {
                    if (channel !in result.channels) result.channels.add(channel)
                    i += 1 + channel.length; matched = true; break
                }
            }
            if (!matched) i++
        }
        return result
    }

    /** Desktop strip + the iOS boundary fix (a@all.com keeps its @all). */
    fun stripRoutingMentions(text: String, memberNames: List<String>): String {
        val aliases = (memberNames.filter { it.isNotEmpty() } +
            listOf("全体成员", "全体", "所有人", "all", "muse", "api", "cli"))
            .sortedByDescending { it.length }
        val out = StringBuilder()
        var i = 0
        while (i < text.length) {
            val ch = text[i]
            if ((ch == '@' || ch == '＠') && !(i > 0 && isAlnum(text[i - 1]))) {
                val after = text.substring(i + 1)
                val lowerAfter = after.lowercase()
                val hit = aliases.firstOrNull { lowerAfter.startsWith(it.lowercase()) }
                if (hit != null) {
                    i += 1 + hit.length
                    while (i < text.length && (text[i] == ' ' || text[i] == '\t' || text[i] == '、')) i++
                    continue
                }
            }
            out.append(ch); i++
        }
        val trimChars = " \t\n\r，,、：:".toCharArray()
        val cleaned = out.toString().trim(*trimChars)
        return cleaned.ifEmpty { text.trim() }
    }

    fun buildPrompt(
        question: String,
        role: String?,
        sharedContext: String,
        skills: List<GroupSharedSkill>,
        includeKnowledge: Boolean,
        stageInstruction: String?,
        a2aInstruction: String?
    ): String {
        val myRole = role?.trim() ?: ""
        val enabledSkills = skills.filter { it.enabled && it.content.trim().isNotEmpty() }
        val sys = mutableListOf<String>()
        if (includeKnowledge) {
            if (myRole.isNotEmpty()) sys.add("Peranmu di chat grup: $myRole (jawab terutama dari sudut pandang ini).")
            val ctx = sharedContext.trim()
            if (ctx.isNotEmpty()) sys.add("[Konteks bersama]\n" + ctx.take(3200))
            if (enabledSkills.isNotEmpty()) {
                val lines = enabledSkills.joinToString("\n") { "- \"${it.name}\": ${it.content}" }
                sys.add("[Skill aktif]\n" + lines.take(4200))
            }
        }
        val a2a = a2aInstruction?.trim() ?: ""
        if (a2a.isNotEmpty()) sys.add(a2a)
        val stage = stageInstruction?.trim() ?: ""
        if (stage.isNotEmpty()) sys.add("[Ketentuan tahap]\n$stage")
        val sysPrompt = sys.joinToString("\n\n")
        if (sysPrompt.isEmpty()) return question
        return listOf(
            sysPrompt,
            "[Pertanyaan saat ini]\n$question",
            "(Jawab \"Pertanyaan saat ini\" langsung; jangan ulangi judul dalam kurung di atas.)"
        ).joinToString("\n\n")
    }

    fun reviewDraftInstruction(): String =
        "Kamu bertanggung jawab atas tahap \"Draf usulan\": berikan dulu draf awal atau jawaban inti yang jelas dan bisa ditindaklanjuti, untuk ditinjau silang anggota lain."

    fun reviewCritiqueInstruction(draftAuthor: String, draft: String): String =
        "Kamu bertanggung jawab atas tahap \"Tinjauan silang\". Ini draf usulan dari \"$draftAuthor\":\n---\n" +
            draft.take(3500) +
            "\n---\nFokus pada celah, risiko kasus tepi, atau bagian yang bisa diperbaiki, dan usulkan perbaikan konkret."

    fun reviewSynthesisInstruction(draftAuthor: String, draft: String, critiques: List<Pair<String, String>>): String {
        val summary = critiques.joinToString("\n\n") { "[Masukan tinjauan dari ${it.first}]\n" + it.second.take(1800) }
        return "Kamu bertanggung jawab atas tahap \"Draf akhir\". Ini draf dari \"$draftAuthor\" dan masukan tinjauannya:\n--- Draft ---\n" +
            draft.take(2500) + "\n--- Masukan tinjauan ---\n" + summary.take(4000) +
            "\n---\nMasukkan usulan yang masuk akal dan buat versi akhirnya."
    }

    fun a2aRules(alias: String, peers: List<String>, hopsRemaining: Int): String {
        val mentions = peers.filter { it.isNotEmpty() }
            .map { if (it.startsWith("@") || it.startsWith("＠")) it else "@$it" }
        if (mentions.isEmpty()) return ""
        return "[Aturan estafet A2A] Kamu adalah \"$alias\". Bila perlu anggota lain menambah atau memeriksa jawabanmu, sebut mereka di akhir balasanmu dengan " +
            mentions.joinToString(" / ") + " untuk menyerahkan (sisa $hopsRemaining estafet)."
    }

    fun summarizeLatestRound(messages: List<GroupChatMessage>): String? {
        val lastUserIdx = messages.indexOfLast { it.isUser }
        if (lastUserIdx < 0) return null
        val replies = messages.drop(lastUserIdx + 1).filter {
            !it.isUser && it.status == GroupChatStatus.DONE && it.content.trim().isNotEmpty()
        }
        if (replies.isEmpty()) return null
        val topic = messages[lastUserIdx].content.replace(Regex("\\s+"), " ").take(42)
        val lines = mutableListOf("[Ringkasan ronde · $topic]")
        for (reply in replies) {
            val snip = reply.content.replace(Regex("\\s+"), " ").take(320)
            val stage = reply.stageLabel?.let { "($it)" } ?: ""
            lines.add("- ${reply.senderName}$stage: $snip")
        }
        return lines.joinToString("\n")
    }
}
