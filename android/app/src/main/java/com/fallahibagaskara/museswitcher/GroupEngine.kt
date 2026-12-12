package com.fallahibagaskara.museswitcher

import android.webkit.WebView
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import java.util.UUID
import kotlin.coroutines.coroutineContext

/**
 * Group-chat engine, ported from iOS GroupChatEngine.swift (itself the
 * desktop engine): one batch at a time, at most 3 turns in flight with the
 * rest visibly Queued, per-account lock, 800 ms start stagger, @Muse
 * auto-routing with sticky account / cooldown / one failover, Parallel /
 * Review / A2A, draft protection, no blind resend, logged-out accounts
 * reported per turn, partial replies kept on timeout/cancel.
 *
 * Android differences, deliberate: running WebViews stay attached behind
 * the thread UI at real size (a detached or GONE WebView gets throttled),
 * and a dead renderer fails only its own turn (WebViewManager handles
 * onRenderProcessGone; the poll then goes silent and times the turn out
 * cleanly). WebViews this batch created cold are discarded while a queue
 * still needs the memory, exactly as on iOS.
 */
class GroupEngine(
    private val store: AppStore,
    private val webViews: WebViewManager,
    private val scope: CoroutineScope,
    private val onUpdate: () -> Unit
) {
    companion object {
        const val MAX_CONCURRENT = 3
        private const val POLL_DEADLINE_MS = 300_000L
        private const val COOLDOWN_MS = 120_000L
        private const val STICKY_MAX_USED = 85
    }

    var isRunning = false; private set
    var runningGroupId: String? = null; private set
    /** WebViews the UI must keep attached, at real size, while listed. */
    val mountedWebViews = mutableListOf<WebView>()
    val progressByMessage = mutableMapOf<String, String>()
    var onMountChanged: (() -> Unit)? = null

    private var batchId: String? = null
    private var batchGroupId: String? = null
    private var batchJob: Job? = null
    private val batchMessageIds = mutableSetOf<String>()
    private val sentMessageIds = mutableSetOf<String>()
    private val sentAccountIds = mutableSetOf<String>()
    private val webViewsByAccount = mutableMapOf<String, WebView>()
    private val pageJobs = mutableMapOf<String, Pair<WebView, String>>()
    private val activeAccountIds = mutableSetOf<String>()
    private var nextStartAllowed = 0L

    private val stickyByGroup = mutableMapOf<String, String>()
    private val cooldownUntil = mutableMapOf<String, Long>()
    private val lastAssignedAt = mutableMapOf<String, Long>()
    private val knowledgeSynced = mutableMapOf<String, String>()

    private data class Member(val account: MuseAccount, val role: String?)
    private data class JobSpec(val accountId: String, val messageId: String, val autoRouted: Boolean)
    private data class Success(val accountId: String, val name: String, val reply: String)
    private sealed class Outcome {
        data class Ok(val success: Success) : Outcome()
        object Failed : Outcome()
        object Cancelled : Outcome()
    }

    // ---- Public API ----

    /** Returns null when the round started, else an English refusal. */
    fun send(groupId: String, text: String, chipTargetIds: List<String>, autoClaude: Boolean): String? {
        if (isRunning) return "Ronde chat grup lain masih berjalan. Tunggu selesai, atau batalkan dulu."
        if (text.trim().isEmpty()) return "Pesannya kosong."
        val group = store.group(groupId) ?: return "Grup ini sudah tidak ada."
        val eligible = eligibleMembers(group)
        if (eligible.isEmpty()) return "Grup ini tidak punya anggota yang akunnya masih ada."

        val parsed = GroupLogic.parseMentions(text, eligible.map { it.account.id to it.account.name })
        val dispatch = mutableListOf<Pair<Member, Boolean>>()
        if (parsed.mentionAll) {
            eligible.forEach { dispatch.add(it to false) }
        } else {
            val explicitIds = if (parsed.memberIds.isNotEmpty()) parsed.memberIds else chipTargetIds
            for (id in explicitIds) {
                eligible.firstOrNull { it.account.id == id }?.let { hit ->
                    if (dispatch.none { it.first.account.id == id }) dispatch.add(hit to false)
                }
            }
            val wantsAuto = autoClaude || "muse" in parsed.channels
            if (wantsAuto && dispatch.isEmpty()) {
                val picked = pickAutoAccount(groupId, eligible, emptySet())
                    ?: return "Semua akun Muse di grup ini kuotanya habis menurut pembacaan terakhir, jadi @Muse tidak punya tujuan."
                dispatch.add(picked to true)
            }
            if (dispatch.isEmpty()) eligible.forEach { dispatch.add(it to false) }
        }

        val now = System.currentTimeMillis()
        group.messages.add(GroupChatMessage(
            isUser = true, senderName = "Me", content = text, date = now,
            status = GroupChatStatus.DONE,
            targets = dispatch.map { it.first.account.id }.toMutableList()
        ))
        val jobs = mutableListOf<JobSpec>()
        val total = dispatch.size
        dispatch.forEachIndexed { index, item ->
            var stage: String? = null
            if (group.workflowMode == GroupWorkflowMode.REVIEW && total >= 2) {
                stage = when {
                    index == 0 -> "Draf awal"
                    index == total - 1 && total >= 3 -> "Sintesis akhir"
                    else -> "Tinjauan silang"
                }
            }
            val m = GroupChatMessage(
                accountId = item.first.account.id,
                senderName = item.first.account.name,
                colorHex = item.first.account.colorHex,
                date = now + index + 1,
                status = GroupChatStatus.QUEUED,
                stageLabel = stage, hopDepth = 0, autoRouted = item.second
            )
            group.messages.add(m)
            jobs.add(JobSpec(item.first.account.id, m.id, item.second))
        }
        store.saveGroups()
        val mode = group.workflowMode
        launch(groupId, jobs.map { it.messageId }.toSet()) { id ->
            when {
                mode == GroupWorkflowMode.REVIEW && jobs.size >= 2 ->
                    runReview(id, groupId, jobs, text)
                mode == GroupWorkflowMode.A2A_RELAY -> {
                    val visited = jobs.map { it.accountId }.toSet()
                    runConcurrently(jobs) { job -> runA2a(id, groupId, job, text, 0, visited) }
                }
                else -> runConcurrently(jobs) { job -> runJob(id, groupId, job, text, null, null) }
            }
        }
        return null
    }

    fun retry(groupId: String, messageId: String): String? {
        if (isRunning) return "Ronde chat grup lain masih berjalan. Tunggu selesai, atau batalkan dulu."
        val group = store.group(groupId) ?: return "Pesan itu sudah tidak ada."
        val index = group.messages.indexOfFirst { it.id == messageId }
        if (index < 0) return "Pesan itu sudah tidak ada."
        val message = group.messages[index]
        if (message.isUser || message.status !in listOf(
                GroupChatStatus.FAILED, GroupChatStatus.NEEDS_LOGIN, GroupChatStatus.TIMED_OUT)
        ) return "Hanya balasan yang gagal yang bisa dicoba lagi."
        val account = store.account(message.accountId)
            ?: return "Akun itu sudah tidak ada, jadi balasannya tidak bisa dicoba lagi."
        val question = group.messages.subList(0, index).lastOrNull { it.isUser }?.content
        if (question.isNullOrBlank()) return "Pertanyaan aslinya tidak ditemukan."
        message.status = GroupChatStatus.QUEUED
        message.content = ""; message.error = null
        message.senderName = account.name; message.colorHex = account.colorHex
        store.saveGroups()
        val job = JobSpec(account.id, messageId, message.autoRouted)
        launch(groupId, setOf(messageId)) { id -> runJob(id, groupId, job, question, null, null) }
        return null
    }

    fun cancel() {
        val groupId = batchGroupId ?: return
        batchId = null // invalidate first: stragglers write nowhere
        batchJob?.cancel()
        val owned = batchMessageIds.toSet()
        val sent = sentMessageIds.toSet()
        store.group(groupId)?.let { group ->
            for (m in group.messages) {
                if (m.id in owned && !m.status.isTerminal) {
                    val wasSending = m.status == GroupChatStatus.SENDING
                    m.status = GroupChatStatus.CANCELLED
                    m.error = when {
                        m.id in sent -> "Berhenti memantau. Prompt-nya sudah terkirim, jadi Muse mungkin tetap menjawab di chat itu."
                        wasSending -> "Dibatalkan saat mengirim, jadi prompt-nya mungkin terkirim atau mungkin tidak. Buka akunnya untuk memeriksa chat."
                        else -> "Dibatalkan sebelum prompt ini terkirim."
                    }
                }
            }
            store.saveGroups()
        }
        cleanupPageJobs()
        teardown(groupId)
    }

    fun invalidateKnowledge(groupId: String) {
        knowledgeSynced.keys.removeAll { it.startsWith("$groupId|") }
    }

    // ---- Batch lifecycle ----

    private fun launch(groupId: String, messageIds: Set<String>, work: suspend (String) -> Unit) {
        val id = newId()
        batchId = id; batchGroupId = groupId
        batchMessageIds.clear(); batchMessageIds.addAll(messageIds)
        sentMessageIds.clear(); sentAccountIds.clear(); webViewsByAccount.clear()
        pageJobs.clear(); activeAccountIds.clear(); mountedWebViews.clear()
        progressByMessage.clear(); nextStartAllowed = 0L
        isRunning = true; runningGroupId = groupId
        onUpdate()
        batchJob = scope.launch {
            try { work(id) } catch (e: Exception) { /* cancellation lands here */ }
            if (batchId == id) { batchId = null; teardown(groupId) }
        }
    }

    private fun teardown(groupId: String) {
        for (accountId in sentAccountIds) {
            val view = webViewsByAccount[accountId] ?: continue
            if (store.account(accountId) != null && webViews.existing(accountId) === view) {
                webViews.quota.refresh(accountId, view, force = true)
            }
        }
        batchJob = null; batchGroupId = null
        batchMessageIds.clear(); sentMessageIds.clear(); sentAccountIds.clear()
        webViewsByAccount.clear(); pageJobs.clear(); activeAccountIds.clear()
        mountedWebViews.clear(); progressByMessage.clear()
        isRunning = false; runningGroupId = null
        onMountChanged?.invoke(); onUpdate()
    }

    private fun cleanupPageJobs() {
        for ((view, jobId) in pageJobs.values) {
            try {
                view.evaluateJavascript(
                    "(() => { try { const j = window.__museGroupJobs && window.__museGroupJobs['$jobId']; " +
                        "if (j && j.observer) j.observer.disconnect(); " +
                        "if (window.__museGroupJobs) delete window.__museGroupJobs['$jobId']; } catch (_) {} })();",
                    null
                )
            } catch (e: Exception) { }
        }
    }

    private suspend fun runConcurrently(jobs: List<JobSpec>, work: suspend (JobSpec) -> Unit) =
        coroutineScope { jobs.map { async { work(it) } }.awaitAll() }

    private fun isCurrent(id: String) = batchId == id

    private suspend fun alive(id: String) = isCurrent(id) && coroutineContext.isActive

    /**
     * Permit = a free wave slot AND the account free. Polling on the main
     * dispatcher keeps this single-threaded and race-free; 150 ms is far
     * below any turn's timescale.
     */
    private suspend fun acquirePermit(id: String, accountId: String): Boolean {
        while (true) {
            if (!alive(id)) return false
            if (activeAccountIds.size < MAX_CONCURRENT && accountId !in activeAccountIds) {
                activeAccountIds.add(accountId); return true
            }
            delay(150)
        }
    }

    private suspend fun waitForStartSlot(id: String): Boolean {
        val now = System.currentTimeMillis()
        val startAt = maxOf(now, nextStartAllowed)
        nextStartAllowed = startAt + 800
        if (startAt > now) delay(startAt - now)
        return alive(id)
    }

    // ---- Modes ----

    private suspend fun runReview(id: String, groupId: String, jobs: List<JobSpec>, rawText: String) {
        val draft = when (val o = runJob(id, groupId, jobs[0], rawText, GroupLogic.reviewDraftInstruction(), null)) {
            is Outcome.Ok -> o.success
            Outcome.Cancelled -> return
            Outcome.Failed -> {
                for (rest in jobs.drop(1)) updateMessage(id, groupId, rest.messageId, true) {
                    it.status = GroupChatStatus.FAILED; it.error = "Draf gagal, tinjauan dilewati"
                }
                return
            }
        }
        val hasSynthesis = jobs.size >= 3
        val critiqueJobs = if (hasSynthesis) jobs.subList(1, jobs.size - 1) else jobs.drop(1)
        val instruction = GroupLogic.reviewCritiqueInstruction(draft.name, draft.reply)
        val critiques = mutableListOf<Pair<String, String>>()
        for (job in critiqueJobs) {
            if (!alive(id)) return
            (runJob(id, groupId, job, rawText, instruction, null) as? Outcome.Ok)?.let {
                critiques.add(it.success.name to it.success.reply)
            }
        }
        if (hasSynthesis && alive(id)) {
            runJob(id, groupId, jobs.last(), rawText,
                GroupLogic.reviewSynthesisInstruction(draft.name, draft.reply, critiques), null)
        }
    }

    private suspend fun runA2a(
        id: String, groupId: String, job: JobSpec, rawText: String,
        hopDepth: Int, visitedIn: Set<String>
    ) {
        val success = (runJob(id, groupId, job, rawText, null, hopDepth) as? Outcome.Ok)?.success ?: return
        if (!alive(id)) return
        val group = store.group(groupId) ?: return
        if (hopDepth >= group.maxRelayHops) return
        val eligible = eligibleMembers(group)
        val parsed = GroupLogic.parseMentions(success.reply, eligible.map { it.account.id to it.account.name })
        val visited = visitedIn + success.accountId
        val nextIds = parsed.memberIds.filter { it !in visited }.take(2)
        for (nextId in nextIds) {
            if (!alive(id)) return
            val member = eligible.firstOrNull { it.account.id == nextId } ?: continue
            val m = GroupChatMessage(
                accountId = nextId, senderName = member.account.name,
                colorHex = member.account.colorHex, status = GroupChatStatus.QUEUED,
                stageLabel = "A2A Handoff #${hopDepth + 1}", hopDepth = hopDepth + 1
            )
            batchMessageIds.add(m.id)
            store.group(groupId)?.messages?.add(m); store.saveGroups(); onUpdate()
            val handoff = "Anggota sebelumnya \"${success.name}\" menyerahkan ke kamu:\n---\n" +
                success.reply.take(3200) + "\n---\nPertanyaan asli: $rawText"
            runA2a(id, groupId, JobSpec(nextId, m.id, false), handoff, hopDepth + 1, visited + nextId)
        }
    }

    /** One job with desktop failover: auto-routed jobs get exactly one retry elsewhere. */
    private suspend fun runJob(
        id: String, groupId: String, job: JobSpec, rawText: String,
        stageInstruction: String?, a2aHop: Int?
    ): Outcome {
        when (val first = runSingleTurn(id, groupId, job.accountId, job.messageId, rawText, stageInstruction, a2aHop)) {
            is Outcome.Ok -> { recordSuccess(first.success.accountId, groupId); return first }
            Outcome.Cancelled -> return Outcome.Cancelled
            Outcome.Failed -> cooldownUntil[job.accountId] = System.currentTimeMillis() + COOLDOWN_MS
        }
        if (!job.autoRouted || !alive(id)) return Outcome.Failed
        val group = store.group(groupId) ?: return Outcome.Failed
        val replacement = pickAutoAccount(groupId, eligibleMembers(group), setOf(job.accountId))
            ?: return Outcome.Failed
        progressByMessage.remove(job.messageId)
        updateMessage(id, groupId, job.messageId, true) {
            it.accountId = replacement.account.id
            it.senderName = replacement.account.name
            it.colorHex = replacement.account.colorHex
            it.autoRouted = true; it.status = GroupChatStatus.QUEUED
            it.content = ""; it.error = null
        }
        val second = runSingleTurn(id, groupId, replacement.account.id, job.messageId, rawText, stageInstruction, a2aHop)
        when (second) {
            is Outcome.Ok -> recordSuccess(second.success.accountId, groupId)
            Outcome.Failed -> cooldownUntil[replacement.account.id] = System.currentTimeMillis() + COOLDOWN_MS
            Outcome.Cancelled -> { }
        }
        return second
    }

    private fun recordSuccess(accountId: String, groupId: String) {
        stickyByGroup[groupId] = accountId
        cooldownUntil.remove(accountId)
    }

    // ---- @Muse auto-routing (iOS evaluateQuota / pickAutoAccount) ----

    private data class QuotaEval(val depleted: Boolean, val stickyOk: Boolean, val tier: Int, val used: Int)

    private fun evaluateQuota(accountId: String): QuotaEval {
        fun depleted(s: String?): Boolean {
            val v = (s ?: "").lowercase()
            return v.contains("已用尽") || v.contains("耗尽") || v.contains("depleted") ||
                v == "0%" || v == "已使用 100%"
        }
        fun low(s: String?): Boolean {
            val v = (s ?: "").lowercase(); return v.contains("偏低") || v.contains("low")
        }
        fun unlimited(s: String?): Boolean {
            val v = (s ?: "").lowercase(); return v.contains("无限") || v.contains("unlimited")
        }
        val d = store.quota[accountId] ?: return QuotaEval(false, true, 3, 50)
        if (unlimited(d.planValue)) return QuotaEval(false, true, 0, 0)
        val planDepleted = (d.planUsedPercent ?: -1) >= 100 || depleted(d.planValue)
        val planLow = !planDepleted && ((d.planUsedPercent ?: -1) >= STICKY_MAX_USED || low(d.planValue))
        val hasExtra = d.extraLabel != null || d.extraValue != null || d.extraUsedPercent != null
        val extraDepleted = hasExtra && ((d.extraUsedPercent ?: -1) >= 100 || depleted(d.extraValue))
        val extraLow = hasExtra && !extraDepleted &&
            ((d.extraUsedPercent ?: -1) >= STICKY_MAX_USED || low(d.extraValue))
        if (planDepleted) {
            return if (hasExtra && !extraDepleted) {
                QuotaEval(false, !extraLow, if (extraLow) 4 else 2,
                    d.extraUsedPercent ?: if (extraLow) 90 else 35)
            } else QuotaEval(true, false, 9, 100)
        }
        return QuotaEval(false, !planLow, if (planLow) 4 else 1,
            d.planUsedPercent ?: if (planLow) 90 else 40)
    }

    private fun pickAutoAccount(groupId: String, eligible: List<Member>, excluded: Set<String>): Member? {
        data class Candidate(
            val member: Member, val index: Int, val cooling: Boolean,
            val busy: Boolean, val eval: QuotaEval, val lastAssigned: Long
        )
        val now = System.currentTimeMillis()
        val usable = mutableListOf<Candidate>()
        eligible.forEachIndexed { index, member ->
            if (member.account.id in excluded) return@forEachIndexed
            val eval = evaluateQuota(member.account.id)
            if (eval.depleted) return@forEachIndexed
            usable.add(Candidate(
                member, index,
                (cooldownUntil[member.account.id] ?: 0L) > now,
                member.account.id in activeAccountIds,
                eval, lastAssignedAt[member.account.id] ?: 0L
            ))
        }
        if (usable.isEmpty()) return null
        val sticky = stickyByGroup[groupId]
        val picked = usable.firstOrNull {
            it.member.account.id == sticky && !it.busy && !it.cooling && it.eval.stickyOk
        }?.member ?: usable.sortedWith(
            compareBy({ it.cooling }, { it.busy }, { it.eval.tier },
                { it.eval.used }, { it.lastAssigned }, { it.index })
        )[0].member
        lastAssignedAt[picked.account.id] = now
        return picked
    }

    // ---- One turn ----

    private suspend fun runSingleTurn(
        id: String, groupId: String, accountId: String, messageId: String,
        rawText: String, stageInstruction: String?, a2aHop: Int?
    ): Outcome {
        if (!acquirePermit(id, accountId)) return Outcome.Cancelled
        updateMessage(id, groupId, messageId, true) {
            it.status = GroupChatStatus.PREPARING; it.error = null
        }
        var view: WebView? = null
        var wasCold = false
        val outcome = try {
            performTurn(id, groupId, accountId, messageId, rawText, stageInstruction, a2aHop) { v, cold ->
                view = v; wasCold = cold
            }
        } finally {
            if (isCurrent(id)) {
                progressByMessage.remove(messageId)
                view?.let { v ->
                    mountedWebViews.removeAll { it === v }
                    onMountChanged?.invoke()
                    if (wasCold && queueRemains(groupId, messageId) &&
                        webViews.existing(accountId) === v
                    ) webViews.discard(accountId)
                }
            }
            activeAccountIds.remove(accountId)
        }
        return outcome
    }

    private fun queueRemains(groupId: String, excluding: String): Boolean {
        val group = store.group(groupId) ?: return false
        return group.messages.any {
            it.id != excluding && it.id in batchMessageIds && it.status == GroupChatStatus.QUEUED
        }
    }

    private sealed class SendOutcome {
        object Sent : SendOutcome()
        object Cancelled : SendOutcome()
        data class NoComposer(val message: String) : SendOutcome()
        data class NeedsLogin(val message: String) : SendOutcome()
        data class Failed(val message: String) : SendOutcome()
    }

    private suspend fun performTurn(
        id: String, groupId: String, accountId: String, messageId: String,
        rawText: String, stageInstruction: String?, a2aHop: Int?,
        onView: (WebView, Boolean) -> Unit
    ): Outcome {
        fun fail(status: GroupChatStatus, message: String): Outcome {
            updateMessage(id, groupId, messageId, true) { it.status = status; it.error = message }
            return Outcome.Failed
        }
        if (!waitForStartSlot(id)) return Outcome.Cancelled
        val account = store.account(accountId)
            ?: return fail(GroupChatStatus.FAILED, "Akun ini dihapus sebelum prompt-nya sempat terkirim.")
        val group = store.group(groupId) ?: return Outcome.Failed

        val eligible = eligibleMembers(group)
        val role = group.members.firstOrNull { it.accountId == accountId }?.role
        val fingerprint = group.sharedContext + "|" +
            group.skills.filter { it.enabled }.joinToString(",") { it.name } + "|" + (role ?: "")
        val syncKey = "$groupId|$accountId"
        var a2aInstruction: String? = null
        if (a2aHop != null && group.workflowMode == GroupWorkflowMode.A2A_RELAY &&
            a2aHop < group.maxRelayHops
        ) {
            val peers = eligible.filter { it.account.id != accountId }.map { it.account.name }
            if (peers.isNotEmpty()) {
                a2aInstruction = GroupLogic.a2aRules(account.name, peers, group.maxRelayHops - a2aHop)
            }
        }
        val prompt = GroupLogic.buildPrompt(
            question = GroupLogic.stripRoutingMentions(rawText, eligible.map { it.account.name }),
            role = role, sharedContext = group.sharedContext, skills = group.skills,
            includeKnowledge = knowledgeSynced[syncKey] != fingerprint,
            stageInstruction = stageInstruction, a2aInstruction = a2aInstruction
        )

        val wasCold = webViews.existing(accountId) == null
        val view = webViews.webView(account)
        onView(view, wasCold)
        webViewsByAccount[accountId] = view
        if (mountedWebViews.none { it === view }) {
            mountedWebViews.add(view); onMountChanged?.invoke()
        }
        delay(300) // let the UI attach it; send-script visibility is geometry
        if (!alive(id)) return Outcome.Cancelled

        if (!waitForPage(id, view)) {
            if (!alive(id)) return Outcome.Cancelled
            return fail(GroupChatStatus.FAILED,
                "muse.ai tidak selesai dimuat untuk akun ini. Periksa koneksi, buka akunnya sekali, lalu coba lagi.")
        }
        installHooksAndWake(view)
        if (composerHasDraft(view)) {
            if (!alive(id)) return Outcome.Cancelled
            return fail(GroupChatStatus.FAILED,
                "Akun ini punya draf belum terkirim di kotak chat-nya, jadi tidak ada yang dikirim — mengirim akan menimpanya. Buka akunnya, kirim atau hapus draf itu, lalu coba lagi.")
        }
        if (!alive(id)) return Outcome.Cancelled

        updateMessage(id, groupId, messageId, true) { it.status = GroupChatStatus.SENDING }
        val jobId = "job_" + UUID.randomUUID().toString().take(8)
        pageJobs[jobId] = view to jobId
        val sendJs = webViews.scripts.groupSend(jobId, prompt)

        var outcome = attemptSend(id, view, sendJs, jobId, 10)
        if (outcome is SendOutcome.NoComposer && alive(id)) {
            val path = android.net.Uri.parse(view.url ?: "").path ?: ""
            if (path != "/" && path.isNotEmpty()) {
                updateMessage(id, groupId, messageId, true) { it.status = GroupChatStatus.PREPARING }
                progressByMessage[messageId] = "Tidak ada kotak chat di halaman itu — membuka beranda muse.ai…"
                onUpdate()
                view.loadUrl(WebViewManager.MUSE_URL)
                waitForPage(id, view)
                if (!alive(id)) return Outcome.Cancelled
                installHooksAndWake(view)
                if (composerHasDraft(view)) {
                    progressByMessage.remove(messageId)
                    return fail(GroupChatStatus.FAILED,
                        "Akun ini punya draf belum terkirim di kotak chat-nya, jadi tidak ada yang dikirim — mengirim akan menimpanya. Buka akunnya, kirim atau hapus draf itu, lalu coba lagi.")
                }
                progressByMessage.remove(messageId)
                updateMessage(id, groupId, messageId, true) { it.status = GroupChatStatus.SENDING }
            }
            outcome = attemptSend(id, view, sendJs, jobId, 24)
        }

        if (!alive(id)) {
            if (outcome is SendOutcome.Sent) knowledgeSynced[syncKey] = fingerprint
            return Outcome.Cancelled
        }
        when (outcome) {
            SendOutcome.Cancelled -> return Outcome.Cancelled
            is SendOutcome.NeedsLogin -> return fail(GroupChatStatus.NEEDS_LOGIN, outcome.message)
            is SendOutcome.Failed -> return fail(GroupChatStatus.FAILED, outcome.message)
            is SendOutcome.NoComposer -> return fail(GroupChatStatus.FAILED, outcome.message)
            SendOutcome.Sent -> { }
        }
        knowledgeSynced[syncKey] = fingerprint
        sentMessageIds.add(messageId); sentAccountIds.add(accountId)
        progressByMessage.remove(messageId)
        updateMessage(id, groupId, messageId, true) {
            it.status = GroupChatStatus.WAITING; it.error = null
        }
        return poll(id, groupId, accountId, account.name, messageId, view, jobId)
    }

    private suspend fun attemptSend(
        id: String, view: WebView, sendJs: String, jobId: String, attempts: Int
    ): SendOutcome {
        var lastNoComposer =
            "Kotak chat tidak ditemukan di halaman ini. Buka halaman akun itu untuk memeriksa status login-nya."
        for (attempt in 0 until attempts) {
            if (!alive(id)) return SendOutcome.Cancelled
            val result = view.evalJson(sendJs)
            if (result != null) {
                if (result.optBoolean("ok")) return SendOutcome.Sent
                val status = result.optString("status").ifEmpty { "error" }
                val message = result.optString("error").trim().ifEmpty { "Gagal mengirim." }
                when (status) {
                    "no_composer", "retry_soon" -> lastNoComposer = message
                    "needs_auth", "logged_out" -> return SendOutcome.NeedsLogin(message)
                    else -> return SendOutcome.Failed(message)
                }
            } else if (pageHasJob(view, jobId)) {
                // Result lost but the in-page job exists: may already have
                // sent. Retrying could deliver the prompt twice.
                return SendOutcome.Sent
            }
            if (attempt < attempts - 1) delay(500)
        }
        return SendOutcome.NoComposer(lastNoComposer)
    }

    private suspend fun poll(
        id: String, groupId: String, accountId: String, accountName: String,
        messageId: String, view: WebView, jobId: String
    ): Outcome {
        val pollJs = webViews.scripts.groupPoll(jobId, accountName)
        val deadline = System.currentTimeMillis() + POLL_DEADLINE_MS
        var silent = 0
        var lastRealText = ""
        while (System.currentTimeMillis() < deadline) {
            delay(700)
            if (!alive(id)) return Outcome.Cancelled
            val result = view.evalJson(pollJs)
            if (result == null) {
                if (!alive(id)) return Outcome.Cancelled
                silent++
                if (silent >= 25) {
                    updateMessage(id, groupId, messageId, true) {
                        it.status = GroupChatStatus.FAILED
                        it.error = "Halaman akun ini berhenti merespons (Android mungkin mengambil alih renderer-nya demi memori). Prompt-nya sudah terkirim — buka akunnya untuk melihat chat-nya."
                    }
                    return Outcome.Failed
                }
                continue
            }
            if (!alive(id)) return Outcome.Cancelled
            silent = 0
            val text = result.optString("text").trim()
            when (result.optString("state").ifEmpty { "streaming" }) {
                "streaming" -> {
                    if (result.optBoolean("transient")) {
                        if (lastRealText.isEmpty() && text.isNotEmpty() &&
                            progressByMessage[messageId] != text
                        ) { progressByMessage[messageId] = text; onUpdate() }
                    } else if (text.isNotEmpty() && text != lastRealText) {
                        lastRealText = text
                        progressByMessage.remove(messageId)
                        updateMessage(id, groupId, messageId, false) { it.content = text }
                    }
                }
                "done" -> {
                    val reply = text.ifEmpty { lastRealText }
                    updateMessage(id, groupId, messageId, true) {
                        if (reply.isNotEmpty()) it.content = reply
                        it.status = GroupChatStatus.DONE; it.error = null
                    }
                    return Outcome.Ok(Success(accountId, accountName, reply))
                }
                "stalled_retry" -> {
                    // Desktop reloads and resends; we will not risk a duplicate.
                    updateMessage(id, groupId, messageId, true) {
                        it.status = GroupChatStatus.FAILED
                        it.error = "Pesan ini kelihatan macet di \"mengirim\" pada akun ini. Tidak dikirim ulang otomatis supaya tidak dobel — buka akunnya untuk memeriksa chat."
                    }
                    return Outcome.Failed
                }
                "needs_auth" -> {
                    updateMessage(id, groupId, messageId, true) {
                        it.status = GroupChatStatus.NEEDS_LOGIN
                        it.error = result.optString("error").trim()
                            .ifEmpty { "Akun ini perlu perhatian di halamannya sendiri." }
                    }
                    return Outcome.Failed
                }
                else -> {
                    val message = result.optString("error").trim().ifEmpty { "Balasan error." }
                    updateMessage(id, groupId, messageId, true) {
                        it.status = if (isTimeoutMessage(message)) GroupChatStatus.TIMED_OUT
                        else GroupChatStatus.FAILED
                        it.error = message
                    }
                    return Outcome.Failed
                }
            }
        }
        updateMessage(id, groupId, messageId, true) {
            it.status = GroupChatStatus.TIMED_OUT
            it.error = if (lastRealText.isEmpty())
                "Tidak ada balasan setelah 5 menit. Prompt-nya sudah terkirim — buka akunnya untuk memeriksa chat."
            else "Masih bekerja setelah 5 menit, jadi ini mungkin balasan sebagian. Buka akunnya untuk melihat sisanya."
        }
        return Outcome.Failed
    }

    private fun isTimeoutMessage(m: String): Boolean =
        m.contains("tetapi tidak ada balasan baru yang diterima") ||
            m.contains("Tidak ada balasan baru terdeteksi setelah mengirim") ||
            m.contains("Tidak ada permintaan kirim terdeteksi") ||
            m.contains("pengiriman tidak terpicu otomatis")

    private suspend fun waitForPage(id: String, view: WebView): Boolean {
        val start = System.currentTimeMillis()
        while (System.currentTimeMillis() - start < 35_000) {
            if (!alive(id)) return false
            val url = view.url
            if (url != null && (android.net.Uri.parse(url).host ?: "").endsWith("muse.ai")) {
                if (view.progress >= 100) return true
                if (System.currentTimeMillis() - start > 20_000) return true
            }
            delay(250)
        }
        return view.url != null
    }

    private suspend fun installHooksAndWake(view: WebView) {
        view.evalJs(webViews.scripts.raf)
        view.evalJs(webViews.scripts.netHook)
        val connecting = view.evalJson(webViews.scripts.wake)?.optBoolean("connecting") == true
        delay(380)
        if (connecting) {
            for (i in 0 until 7) {
                delay(450)
                if (view.evalJson(webViews.scripts.wake)?.optBoolean("connecting") != true) break
            }
        }
    }

    private suspend fun composerHasDraft(view: WebView): Boolean =
        view.evalJson(webViews.scripts.composerDraft())?.optBoolean("draft") == true

    private suspend fun pageHasJob(view: WebView, jobId: String): Boolean =
        JsResult.asBoolean(view.evalJs(
            "Boolean(window.__museGroupJobs && window.__museGroupJobs['$jobId'])"
        ))

    private fun eligibleMembers(group: GroupChatGroup): List<Member> {
        val seen = mutableSetOf<String>()
        val out = mutableListOf<Member>()
        for (member in group.members) {
            if (!seen.add(member.accountId)) continue
            store.account(member.accountId)?.let { out.add(Member(it, member.role)) }
        }
        return out
    }

    private fun updateMessage(
        id: String, groupId: String, messageId: String, persist: Boolean,
        mutate: (GroupChatMessage) -> Unit
    ) {
        if (!isCurrent(id)) return
        val group = store.group(groupId) ?: return
        group.messages.firstOrNull { it.id == messageId }?.let {
            mutate(it)
            if (persist) store.saveGroups()
            onUpdate()
        }
    }
}
