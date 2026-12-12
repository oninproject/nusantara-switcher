package com.fallahibagaskara.museswitcher

import android.app.Activity
import android.app.AlertDialog
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.view.WindowManager
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebView
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.HorizontalScrollView
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import android.widget.Toast
import androidx.webkit.ProfileStore
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

/**
 * Single-activity app: dashboard, account WebViews, account management,
 * cookie tutorial, group chats. Screens are built programmatically (Ui.kt)
 * and swapped into one container; group-chat WebViews live in a layer
 * behind the UI while a round runs, attached at real size so Chromium
 * does not throttle them.
 */
class MainActivity : Activity() {

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main)
    private lateinit var ui: Ui
    private lateinit var store: AppStore
    private lateinit var webViews: WebViewManager
    private lateinit var engine: GroupEngine

    private lateinit var webLayer: FrameLayout
    private lateinit var uiLayer: FrameLayout

    private sealed class Screen {
        object Dashboard : Screen()
        object AddAccount : Screen()
        object Manage : Screen()
        object Tutorial : Screen()
        object Groups : Screen()
        data class Account(val id: String) : Screen()
        data class Thread(val groupId: String) : Screen()
        data class GroupSettings(val groupId: String?) : Screen() // null = new
    }

    private var screen: Screen = Screen.Dashboard
    private var manageSelected = mutableSetOf<String>()
    // Thread screen pieces kept across streaming updates, so the composer
    // draft and scroll position are never rebuilt under the user.
    private var threadMessages: LinearLayout? = null
    private var threadScroll: ScrollView? = null
    private var threadComposer: EditText? = null
    private var threadChips: LinearLayout? = null
    private var threadActions: LinearLayout? = null
    private val chipTargets = mutableSetOf<String>()
    private var chipAuto = false
    private var chipGroupId: String? = null

    private var pendingExport: String? = null
    private var webFileCallback: ValueCallback<Array<Uri>>? = null
    // Login popup overlay (window.open / target=_blank, BUG 2): the layer and
    // the one popup currently shown in it, if any.
    private var popupLayer: FrameLayout? = null
    private var activePopupAccountId: String? = null
    private var activePopupView: WebView? = null
    // Anti-phishing host labels (auth-flow containment keeps unknown IdP
    // hosts in-app, so the current host is always on screen): one in the
    // popup bar, one under the account bar. Host only, never a full URL.
    private var popupHostLabel: TextView? = null
    private var accountHostLabel: TextView? = null
    private var accountHostAccountId: String? = null

    companion object {
        private const val REQ_IMPORT_FILE = 41
        private const val REQ_EXPORT_FILE = 42
        private const val REQ_WEB_FILE = 43
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        ui = Ui(this)
        store = AppStore(this)

        if (!WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE)) {
            setContentView(blockingScreen())
            return
        }
        // Finish last process's account deletions BEFORE touching any
        // profile: deleteProfile is only clean for untouched profiles.
        val pending = store.pendingProfileDeletions()
        if (pending.isNotEmpty()) {
            val remaining = mutableListOf<String>()
            for (id in pending) {
                try {
                    ProfileStore.getInstance().deleteProfile(id)
                } catch (e: IllegalStateException) {
                    remaining.add(id) // try again next startup
                } catch (e: Exception) { /* gone or unknown: drop it */ }
            }
            store.setPendingProfileDeletions(remaining)
        }

        webViews = WebViewManager(this, store, Scripts(this), scope)
        webViews.quota = QuotaService(store, scope) { refreshSoft() }
        engine = GroupEngine(store, webViews, scope) { refreshSoft() }
        engine.onMountChanged = { syncWebLayer() }
        webViews.protectedIds = {
            val ids = mutableSetOf<String>()
            (screen as? Screen.Account)?.let { ids.add(it.id) }
            store.accounts.forEach { acc ->
                val v = webViews.existing(acc.id)
                if (v != null && engine.mountedWebViews.any { it === v }) ids.add(acc.id)
            }
            ids
        }
        webViews.onRendererGone = { id ->
            if ((screen as? Screen.Account)?.id == id) {
                toast("Halaman akun itu diambil alih Android. Membukanya lagi…")
                show(Screen.Account(id))
            }
        }
        webViews.fileChooserHandler = { callback, params -> openWebFileChooser(callback, params) }
        webViews.onPopupOpened = { accountId, popup -> showPopup(accountId, popup) }
        webViews.onPopupClosed = { accountId, popup -> hidePopup(accountId, popup) }
        webViews.onHostChanged = { accountId, view, host ->
            if (view === activePopupView) {
                popupHostLabel?.text = host?.let { "Login \u00b7 $it" } ?: "Login"
            } else if (accountId == accountHostAccountId) {
                accountHostLabel?.text = host ?: ""
            }
        }

        webLayer = FrameLayout(this)
        uiLayer = FrameLayout(this)
        popupLayer = FrameLayout(this).apply { visibility = View.GONE }
        val root = FrameLayout(this)
        root.setBackgroundColor(ui.bg)
        root.addView(webLayer, FrameLayout.LayoutParams(ui.match, ui.match))
        root.addView(uiLayer, FrameLayout.LayoutParams(ui.match, ui.match))
        root.addView(popupLayer, FrameLayout.LayoutParams(ui.match, ui.match))
        setContentView(root)
        show(Screen.Dashboard)
    }

    override fun onDestroy() {
        scope.cancel()
        super.onDestroy()
    }

    @Deprecated("Deprecated in Java")
    override fun onBackPressed() {
        // A login popup closes first; only then does Back mean "leave the page".
        val popupId = activePopupAccountId
        if (popupId != null) { webViews.closePopup(popupId); return }
        when (val s = screen) {
            Screen.Dashboard -> super.onBackPressed()
            is Screen.Account -> {
                val view = webViews.existing(s.id)
                if (view != null && view.canGoBack()) view.goBack() else show(Screen.Dashboard)
            }
            is Screen.Thread -> show(Screen.Groups)
            is Screen.GroupSettings ->
                if (s.groupId != null) show(Screen.Thread(s.groupId)) else show(Screen.Groups)
            Screen.Tutorial -> show(Screen.AddAccount)
            else -> show(Screen.Dashboard)
        }
    }

    // ---- Blocking screen: no multi-profile, no app (never cookie-swap) ----

    private fun blockingScreen(): View {
        val pkg = WebViewCompat.getCurrentWebViewPackage(this)
        val version = pkg?.versionName ?: "tidak diketahui"
        val name = pkg?.packageName ?: "tidak diketahui"
        return ui.page(
            ui.spacer(48),
            ui.title("WebView perlu diperbarui"),
            ui.spacer(14),
            ui.label(
                "Nusantara Switcher menyimpan tiap akun di profil browser " +
                    "terisolasi sendiri, yang butuh Multi-Profile API di " +
                    "Android System WebView versi terkini. WebView perangkat ini tidak " +
                    "mendukungnya, dan aplikasi tidak akan beralih ke tukar-menukar " +
                    "cookie — justru begitu login bisa tertukar."
            ),
            ui.spacer(14),
            ui.cardView(ui.column(
                ui.mutedLabel("Paket WebView saat ini"),
                ui.label(name, 15f, ui.text, true),
                ui.spacer(6),
                ui.mutedLabel("Versi"),
                ui.label(version, 15f, ui.text, true)
            )),
            ui.spacer(18),
            ui.button("Perbarui Android System WebView", primary = true) {
                try {
                    startActivity(Intent(Intent.ACTION_VIEW,
                        Uri.parse("market://details?id=com.google.android.webview")))
                } catch (e: Exception) {
                    try {
                        startActivity(Intent(Intent.ACTION_VIEW,
                            Uri.parse("https://play.google.com/store/apps/details?id=com.google.android.webview")))
                    } catch (e2: Exception) { toast("Tidak ada toko aplikasi atau browser di perangkat ini.") }
                }
            },
            ui.spacer(12),
            ui.mutedLabel(
                "Di sebagian HP, WebView berasal dari Chrome — perbarui Chrome " +
                    "bila toko bilang WebView sudah terkini. Emulator butuh " +
                    "image sistem Google APIs / Play yang baru; image lama membawa " +
                    "WebView lama. Lalu buka lagi Nusantara Switcher."
            )
        )
    }

    // ---- Screen plumbing ----

    private fun show(s: Screen) {
        screen = s
        threadMessages = null; threadScroll = null; threadComposer = null
        threadChips = null; threadActions = null
        window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        uiLayer.removeAllViews()
        val view = when (s) {
            Screen.Dashboard -> dashboardScreen()
            Screen.AddAccount -> addAccountScreen()
            Screen.Manage -> manageScreen()
            Screen.Tutorial -> tutorialScreen()
            Screen.Groups -> groupsScreen()
            is Screen.Account -> accountScreen(s.id)
            is Screen.Thread -> threadScreen(s.groupId)
            is Screen.GroupSettings -> groupSettingsScreen(s.groupId)
        }
        uiLayer.addView(view, FrameLayout.LayoutParams(ui.match, ui.match))
        syncWebLayer()
    }

    /** Streaming/quota updates: patch the thread in place, redraw simple screens. */
    private fun refreshSoft() {
        when (val s = screen) {
            is Screen.Thread -> updateThread(s.groupId)
            Screen.Dashboard -> if (!engine.isRunning) show(Screen.Dashboard)
            else -> { }
        }
        if (engine.isRunning) {
            window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        } else {
            window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        }
    }

    private fun syncWebLayer() {
        // Group waves stay attached behind the UI; the account on screen
        // owns its WebView in the UI layer instead.
        val onScreen = (screen as? Screen.Account)?.let { webViews.existing(it.id) }
        val wanted = engine.mountedWebViews.filter { it !== onScreen }
        val current = (0 until webLayer.childCount).map { webLayer.getChildAt(it) }
        for (child in current) if (wanted.none { it === child }) webLayer.removeView(child)
        for (view in wanted) {
            if (view.parent !== webLayer) {
                (view.parent as? ViewGroup)?.removeView(view)
                webLayer.addView(view, FrameLayout.LayoutParams(ui.match, ui.match))
            }
            view.visibility = View.VISIBLE
        }
    }

    // ---- Login popup (window.open / target=_blank), same-profile ----

    private fun showPopup(accountId: String, popup: WebView) {
        val layer = popupLayer ?: return
        // One popup visible at a time; a replaced popup is destroyed by the
        // manager, which calls hidePopup first, so detach anything stale.
        layer.removeAllViews()
        activePopupAccountId = accountId
        activePopupView = popup
        (popup.parent as? ViewGroup)?.removeView(popup)

        val bar = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setBackgroundColor(ui.card)
            setPadding(ui.dp(10), ui.dp(8), ui.dp(10), ui.dp(8))
        }
        val hostLabel = ui.label("Login", 16f, ui.text, true)
        popupHostLabel = hostLabel
        bar.addView(hostLabel, ui.lp(0, weight = 1f))
        bar.addView(ui.button("Tutup") { webViews.closePopup(accountId) }, ui.lp(ui.wrap))

        val col = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundColor(ui.bg)
        }
        col.addView(bar, LinearLayout.LayoutParams(ui.match, ui.wrap))
        col.addView(popup, LinearLayout.LayoutParams(ui.match, 0, 1f))
        layer.addView(col, FrameLayout.LayoutParams(ui.match, ui.match))
        layer.visibility = View.VISIBLE
    }

    private fun hidePopup(accountId: String, popup: WebView) {
        if (activePopupView !== popup) return
        activePopupAccountId = null
        activePopupView = null
        popupHostLabel = null
        popupLayer?.removeAllViews()
        popupLayer?.visibility = View.GONE
    }

    private fun toast(s: String) = Toast.makeText(this, s, Toast.LENGTH_LONG).show()

    private fun alert(title: String, message: String) {
        AlertDialog.Builder(this).setTitle(title).setMessage(message)
            .setPositiveButton("OK", null).show()
    }

    private fun confirm(title: String, message: String, action: String, onYes: () -> Unit) {
        AlertDialog.Builder(this).setTitle(title).setMessage(message)
            .setNegativeButton("Batal", null)
            .setPositiveButton(action) { _, _ -> onYes() }
            .show()
    }

    private fun header(title: String, back: (() -> Unit)? = null): View {
        val row = ui.row()
        if (back != null) {
            row.addView(ui.button("‹ Kembali") { back() }, ui.lp(ui.wrap, end = 10))
        }
        row.addView(ui.title(title, 21f), ui.lp(0, weight = 1f))
        return row
    }

    // ---- Dashboard ----

    private fun quotaRows(acc: MuseAccount): View {
        val snap = store.quota[acc.id]
        val col = ui.column()
        if (snap == null) {
            // iOS quotaSection, unchecked: tinted box, "Buka untuk memeriksa kuota · terakhir dibuka …".
            val box = ui.row()
            box.background = ui.rounded(ui.line, 12)
            box.setPadding(ui.dp(12), ui.dp(10), ui.dp(12), ui.dp(10))
            box.addView(ui.mutedLabel("◉", 15f))
            val text = if (webViews.quota.isRefreshing(acc.id)) "Memeriksa kuota…"
            else "Buka untuk memeriksa kuota" + (acc.lastOpenedAt?.let { " · terakhir dibuka " + ui.relativeTime(it) } ?: "")
            box.addView(ui.mutedLabel(text, 15f), ui.lp(0, weight = 1f, start = 8))
            col.addView(box)
            return col
        }
        // One QuotaMeter per row, like iOS Theme.QuotaMeter: label + "% left"
        // on top, the bar under it, then value + subtext as a caption.
        fun addRow(label: String?, value: String?, sub: String?, remaining: Int?) {
            if (label == null && value == null) return
            val r = ui.row()
            r.addView(ui.label(label ?: "Kuota", 15f, ui.text, true), ui.lp(0, weight = 1f))
            if (remaining != null) {
                r.addView(ui.label("$remaining% tersisa", 15f, ui.quotaColor(remaining), true))
            } else if (!value.isNullOrEmpty()) {
                r.addView(ui.label(value, 15f, ui.text, true))
            }
            col.addView(r)
            if (remaining != null) {
                col.addView(ui.spacer(6)); col.addView(ui.quotaBar(remaining))
            }
            val detail = listOfNotNull(
                if (remaining != null) value?.takeIf { it.isNotBlank() } else null,
                sub?.takeIf { it.isNotBlank() }
            ).joinToString(" · ")
            if (detail.isNotEmpty()) {
                col.addView(ui.spacer(6)); col.addView(ui.mutedLabel(detail, 12f))
            }
            col.addView(ui.spacer(12))
        }
        addRow(snap.planLabel, snap.planValue, snap.planSubtext, snap.planRemainingPercent)
        addRow(snap.extraLabel, snap.extraValue, snap.extraSubtext, snap.extraRemainingPercent)
        col.addView(ui.mutedLabel(
            "◷ " + (if (webViews.quota.isRefreshing(acc.id)) "Memuat ulang… · " else "") +
                "Diperiksa " + ui.relativeTime(snap.checkedAt), 12f
        ))
        return col
    }

    private fun dashboardScreen(): View {
        val col = ui.column()
        // iOS navigation title + "+" toolbar button.
        val titleRow = ui.row()
        titleRow.addView(ui.title("Nusantara Switcher", 27f), ui.lp(0, weight = 1f))
        titleRow.addView(ui.button("+", primary = true) { show(Screen.AddAccount) }, ui.lp(ui.wrap))
        col.addView(titleRow)
        col.addView(ui.spacer(16))

        if (store.accounts.isEmpty()) {
            // iOS emptyState.
            val empty = ui.column()
            empty.gravity = Gravity.CENTER_HORIZONTAL
            empty.addView(ui.gradientTile("👥", 84, 34f, 42))
            empty.addView(ui.spacer(16))
            empty.addView(ui.label("Belum ada akun", 20f, ui.text, true))
            empty.addView(ui.spacer(6))
            val desc = ui.mutedLabel(
                "Tambahkan akun Muse pertamamu dan berpindah antar akun tanpa login lagi. " +
                    "Tiap akun menyimpan sesinya sendiri yang terisolasi, dengan muse.ai desktop asli.", 15f)
            desc.gravity = Gravity.CENTER
            empty.addView(desc)
            empty.addView(ui.spacer(16))
            empty.addView(ui.button("+ Tambah akun", primary = true) { show(Screen.AddAccount) }, ui.lp(ui.match))
            empty.addView(ui.spacer(8))
            empty.addView(ui.textButton("Impor cadangan saja") { pickImportFile() })
            col.addView(ui.cardView(empty))
            col.addView(ui.spacer(24))
        } else {
            // ---- Summary card (iOS DashboardView.summaryCard) ----
            val n = store.accounts.size
            val heroInner = ui.column()
            val headRow = ui.row()
            val headCol = ui.column()
            headCol.addView(ui.whiteLabel(if (n == 1) "1 akun" else "$n akun", 20f, bold = true))
            headCol.addView(ui.spacer(2))
            val loggedIn = store.accounts.count { it.cookies.isNotEmpty() }
            val checked = store.accounts.count { store.quota[it.id] != null }
            headCol.addView(ui.whiteLabel("$loggedIn sudah login · $checked kuota diperiksa", 15f, alpha = 217))
            headRow.addView(headCol, ui.lp(0, weight = 1f))
            if (webViews.liveIds().isNotEmpty()) {
                val refreshing = store.accounts.any { webViews.quota.isRefreshing(it.id) }
                val pill = ui.ghostPillButton(if (refreshing) "↻ Memuat ulang…" else "↻ Kuota") { refreshLiveQuota() }
                if (refreshing) { pill.isEnabled = false; pill.alpha = 0.6f }
                headRow.addView(pill)
            }
            heroInner.addView(headRow)
            heroInner.addView(ui.spacer(14))
            heroInner.addView(ui.dividerWhite())
            heroInner.addView(ui.spacer(14))
            val best = store.accounts.mapNotNull { acc ->
                store.quota[acc.id]?.planRemainingPercent?.let { acc to it }
            }.maxByOrNull { it.second }
            if (best != null) {
                val r = ui.row()
                r.addView(ui.ghostCircle("⚡", 36, 16f))
                val bestCol = ui.column()
                bestCol.addView(ui.whiteLabel("Kuota tersisa terbanyak", 12f, alpha = 217, bold = true))
                bestCol.addView(ui.spacer(1))
                bestCol.addView(ui.whiteLabel("${best.first.name} — ${best.second}% tersisa", 17f, bold = true))
                r.addView(bestCol, ui.lp(0, weight = 1f, start = 12))
                r.addView(ui.whitePillButton("Buka") { show(Screen.Account(best.first.id)) })
                heroInner.addView(r)
            } else {
                val r = ui.row()
                r.addView(ui.whiteLabel("◉", 15f, alpha = 230))
                r.addView(ui.whiteLabel(
                    "Buka satu akun dan kuotanya akan tampil di sini.", 15f, alpha = 230),
                    ui.lp(0, weight = 1f, start = 8))
                heroInner.addView(r)
            }
            col.addView(ui.heroCard(heroInner))
            col.addView(ui.spacer(24))

            // ---- Chat Grup card (iOS DashboardView.groupChatsCard) ----
            val gcInner = ui.row()
            gcInner.addView(ui.gradientTile("👥", 52, 22f))
            val gcCol = ui.column()
            gcCol.addView(ui.label("Chat Grup", 17f, ui.text, true))
            gcCol.addView(ui.spacer(2))
            gcCol.addView(ui.mutedLabel("Grup-grupmu, dengan @mention, peran, tinjauan, dan estafet A2A.", 15f))
            gcInner.addView(gcCol, ui.lp(0, weight = 1f, start = 14))
            gcInner.addView(ui.label("›", 22f, ui.muted))
            col.addView(ui.cardView(gcInner) { show(Screen.Groups) })
            col.addView(ui.spacer(24))

            // ---- Accounts header (iOS DashboardView.accountsSection) ----
            val accHead = ui.row()
            accHead.addView(ui.label("Akun", 17f, ui.text, true))
            accHead.addView(ui.countPill("$n"), ui.lp(ui.wrap, start = 8))
            // Height must be an explicit 0, never WRAP_CONTENT: spacer() is a
            // plain View, and a plain View measured AT_MOST takes the whole
            // spec size (View.getDefaultSize), so lp(0, weight = 1f) — whose
            // height defaults to WRAP_CONTENT — inflated this row to all the
            // height left in the viewport whenever the dashboard content was
            // shorter than the screen (fillViewport remeasure), pushing the
            // account cards below the fold with no scroll range. With two
            // accounts the content exceeded the viewport, no remeasure
            // happened, and the cards appeared — the reported bug.
            accHead.addView(ui.spacer(0), ui.lp(0, 0, weight = 1f))
            accHead.addView(ui.textButton("Kelola") { manageSelected.clear(); show(Screen.Manage) })
            col.addView(accHead)
            col.addView(ui.spacer(12))

            for (acc in store.accounts) {
                val inner = ui.column()
                val r = ui.row()
                r.addView(ui.avatar(acc.name, acc.colorHex, 52))
                val names = ui.column()
                names.addView(ui.label(acc.name, 17f, ui.text, true))
                names.addView(ui.mutedLabel(
                    acc.email ?: if (acc.cookies.isNotEmpty()) "Sudah login" else "Belum login", 15f))
                r.addView(names, ui.lp(0, weight = 1f, start = 12))
                if (webViews.quota.isRefreshing(acc.id)) {
                    r.addView(ui.mutedLabel("…", 17f))
                } else {
                    r.addView(ui.label("›", 22f, ui.muted))
                }
                inner.addView(r)
                inner.addView(ui.spacer(14))
                inner.addView(quotaRows(acc))
                col.addView(ui.cardView(inner) { show(Screen.Account(acc.id)) })
                col.addView(ui.spacer(12))
            }
        }

        // ---- Backup (iOS DashboardView.backupSection; Android's dialog covers export + import) ----
        col.addView(ui.spacer(12))
        col.addView(ui.label("Cadangan", 17f, ui.text, true))
        col.addView(ui.spacer(12))
        val bkInner = ui.row()
        bkInner.addView(ui.colorTile("⇪", "#0F766E", 36, 18f, 9))
        val bkCol = ui.column()
        bkCol.addView(ui.label("Ekspor / Impor cadangan", 15f, ui.text, true))
        bkCol.addView(ui.mutedLabel("Cadangan cookie polos (JSON)", 12f))
        bkInner.addView(bkCol, ui.lp(0, weight = 1f, start = 12))
        bkInner.addView(ui.label("›", 22f, ui.muted))
        col.addView(ui.cardView(bkInner) { backupMenu() })
        col.addView(ui.spacer(8))
        col.addView(ui.mutedLabel(
            "File cadangan tidak terlindungi — perlakukan seperti password. Formatnya sama dengan aplikasi Mac, " +
                "jadi kamu bisa memindahkan akun antar perangkat.", 12f))

        col.addView(ui.spacer(12))
        col.addView(ui.mutedLabel("Nusantara Switcher 1.7.5 · Android", 11f))
        val page = ui.column(col)
        page.setPadding(ui.dp(18), ui.dp(18), ui.dp(18), ui.dp(32))
        return ui.scroll(page)
    }

    private fun refreshLiveQuota() {
        // Only live WebViews, like iOS: the dashboard never opens pages itself.
        val live = webViews.liveIds()
        if (live.isEmpty()) {
            toast("Belum ada halaman akun yang terbuka. Buka satu akun sekali dan kuotanya terisi.")
            return
        }
        for (id in live) webViews.existing(id)?.let { webViews.quota.refresh(id, it, force = true) }
        show(Screen.Dashboard)
    }

    // ---- Account WebView + quick switch ----

    private fun accountScreen(id: String): View {
        val acc = store.account(id) ?: return dashboardScreen()
        acc.lastOpenedAt = System.currentTimeMillis(); store.saveAccounts()
        val view = webViews.webView(acc)
        (view.parent as? ViewGroup)?.removeView(view)

        val bar = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setBackgroundColor(ui.card)
            setPadding(ui.dp(10), ui.dp(8), ui.dp(10), ui.dp(8))
        }
        bar.addView(ui.button("‹") { show(Screen.Dashboard) }, ui.lp(ui.wrap, end = 8))
        val snap = store.quota[acc.id]
        val pillText = acc.name + (snap?.planRemainingPercent?.let { " · $it%" } ?: "") + "  ▾"
        bar.addView(ui.chip(pillText, true) { quickSwitch(acc.id) }, ui.lp(0, weight = 1f, end = 8))
        bar.addView(ui.button("↻") {
            webViews.quota.refresh(acc.id, view, force = true)
            toast("Memeriksa kuota…")
        }, ui.lp(ui.wrap, end = 8))
        bar.addView(ui.button("⌂") { view.loadUrl(WebViewManager.MUSE_URL) }, ui.lp(ui.wrap))

        val col = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundColor(ui.bg)
        }
        col.addView(bar, LinearLayout.LayoutParams(ui.match, ui.wrap))
        // Current host, always visible: a contained sign-in may be on an
        // IdP host inside this view, and the user must see which one.
        val hostLabel = ui.mutedLabel(
            view.url?.let { Uri.parse(it).host } ?: "muse.ai", 11f)
        hostLabel.setPadding(ui.dp(12), ui.dp(2), ui.dp(12), ui.dp(4))
        hostLabel.setBackgroundColor(ui.card)
        accountHostLabel = hostLabel
        accountHostAccountId = acc.id
        col.addView(hostLabel, LinearLayout.LayoutParams(ui.match, ui.wrap))
        col.addView(view, LinearLayout.LayoutParams(ui.match, 0, 1f))
        return col
    }

    private fun quickSwitch(currentId: String) {
        val names = store.accounts.map { acc ->
            val q = store.quota[acc.id]?.planRemainingPercent?.let { " · $it% tersisa" } ?: ""
            (if (acc.id == currentId) "● " else "") + acc.name + q
        }.toTypedArray()
        AlertDialog.Builder(this).setTitle("Ganti akun")
            .setItems(names) { _, which -> show(Screen.Account(store.accounts[which].id)) }
            .setNegativeButton("Batal", null).show()
    }

    // ---- Add account ----

    private fun addAccountScreen(): View {
        val nameInput = ui.input("Nama akun (mis. Utama, Kerja 2)")
        val emailInput = ui.input("Email (opsional, hanya label)")
        val cookieInput = ui.input("Tempel cookie…", multiline = true, minLines = 5)

        fun named(): String? {
            val n = nameInput.text.toString().trim()
            if (n.isEmpty()) { toast("Beri nama akunnya dulu."); return null }
            if (store.accounts.any { it.name.equals(n, true) }) {
                toast("Akun dengan nama itu sudah ada."); return null
            }
            return n
        }

        val col = ui.column()
        col.addView(header("Tambah akun") { show(Screen.Dashboard) })
        col.addView(ui.spacer(16))
        col.addView(nameInput); col.addView(ui.spacer(10)); col.addView(emailInput)
        col.addView(ui.spacer(20))
        col.addView(ui.label("Login di sini", 16f, ui.text, true))
        col.addView(ui.spacer(6))
        col.addView(ui.mutedLabel("Setelah akun dibuat, muse.ai terbuka di tampilannya sendiri yang terisolasi. Login sekali — sesimu tersimpan otomatis."))
        col.addView(ui.spacer(10))
        col.addView(ui.button("Buat dan login", primary = true) {
            val n = named() ?: return@button
            val acc = MuseAccount(
                name = n, email = emailInput.text.toString().trim().ifEmpty { null },
                colorHex = accountPalette[store.accounts.size % accountPalette.size]
            )
            store.accounts.add(acc); store.saveAccounts()
            // The user explicitly asked to sign in: arm auth-flow
            // containment so the login's first hop stays in-app whatever
            // IdP host muse.ai sends it to.
            webViews.armAuthFlow(acc.id)
            show(Screen.Account(acc.id))
        })
        col.addView(ui.spacer(24))
        col.addView(ui.label("Atau impor cookie", 16f, ui.text, true))
        col.addView(ui.spacer(6))
        col.addView(ui.mutedLabel("Array JSON, Netscape cookies.txt, atau header mentah name=value;. Cookie adalah login-mu — jangan pernah kirim ke siapa pun."))
        col.addView(ui.spacer(10))
        col.addView(cookieInput)
        col.addView(ui.spacer(10))
        col.addView(ui.button("Impor cookie", primary = true) {
            val n = named() ?: return@button
            val cookies = CookieLogic.parseCookieInput(cookieInput.text.toString())
            if (cookies.isEmpty()) {
                alert("Cookie tidak ditemukan",
                    "Teks itu tidak berisi cookie dalam bentuk JSON, Netscape, atau header mentah. Tutorialnya menunjukkan persis yang harus disalin.")
                return@button
            }
            createImportedAccount(n, emailInput.text.toString().trim().ifEmpty { null }, cookies)
        })
        col.addView(ui.spacer(10))
        val r = ui.row()
        r.addView(ui.button("Pilih file…") { pickImportFile() }, ui.lp(0, weight = 1f, end = 8))
        r.addView(ui.button("Bagaimana cara dapat cookie?") { show(Screen.Tutorial) }, ui.lp(0, weight = 1f))
        col.addView(r)
        col.addView(ui.spacer(10))
        col.addView(ui.mutedLabel("File bisa berupa cadangan polos Nusantara Switcher (semua akun, duplikat dilewati) atau cookie satu akun."))
        val page = ui.column(col)
        page.setPadding(ui.dp(18), ui.dp(18), ui.dp(18), ui.dp(32))
        return ui.scroll(page)
    }

    private fun createImportedAccount(name: String, email: String?, cookies: List<StoredCookie>) {
        val acc = MuseAccount(
            name = name, email = email,
            colorHex = accountPalette[store.accounts.size % accountPalette.size],
            cookies = cookies.toMutableList()
        )
        store.accounts.add(acc); store.saveAccounts()
        scope.launch {
            val report = webViews.importCookies(acc.id, cookies)
            alert("Akun ditambahkan", report.summary() +
                if (report.accepted == 0) "\n\nTidak ada yang bisa dipakai dari impor — cookie-nya mungkin kedaluwarsa. Salin yang baru atau login di sini sekali."
                else "\n\nMembuka akunnya sekarang.")
            if (report.accepted > 0) show(Screen.Account(acc.id)) else show(Screen.Dashboard)
        }
    }

    // ---- Manage: rename, reorder, multi-select delete ----

    private fun manageScreen(): View {
        val col = ui.column()
        col.addView(header("Kelola akun") { show(Screen.Dashboard) })
        col.addView(ui.spacer(8))
        col.addView(ui.mutedLabel("Ganti nama, geser akun naik atau turun, atau centang beberapa lalu hapus bersama. Menghapus membersihkan profil terisolasi akun itu di HP ini; akun Muse-nya sendiri tidak tersentuh."))
        col.addView(ui.spacer(14))
        val top = ui.row()
        top.addView(ui.button(if (manageSelected.size == store.accounts.size && store.accounts.isNotEmpty()) "Batalkan pilihan" else "Pilih semua") {
            manageSelected = if (manageSelected.size == store.accounts.size) mutableSetOf()
            else store.accounts.map { it.id }.toMutableSet()
            show(Screen.Manage)
        }, ui.lp(0, weight = 1f, end = 8))
        top.addView(ui.button("Hapus terpilih (${manageSelected.size})", dangerBtn = true) {
            if (manageSelected.isEmpty()) { toast("Centang minimal satu akun dulu."); return@button }
            val names = store.accounts.filter { it.id in manageSelected }.joinToString(", ") { it.name }
            confirm("Hapus ${manageSelected.size} akun?",
                "$names\n\nSesi tersimpan mereka di HP ini dibersihkan. Akun Muse dan chat-nya tetap ada. Ini tidak bisa dibatalkan.",
                "Hapus") { deleteAccounts(manageSelected.toSet()) }
        }, ui.lp(0, weight = 1f))
        col.addView(top)
        col.addView(ui.spacer(14))

        store.accounts.forEachIndexed { index, acc ->
            val inner = ui.column()
            val r = ui.row()
            val box = ui.check("", acc.id in manageSelected)
            box.setOnCheckedChangeListener { _, checked ->
                if (checked) manageSelected.add(acc.id) else manageSelected.remove(acc.id)
            }
            r.addView(box)
            r.addView(ui.avatar(acc.name, acc.colorHex, 38))
            r.addView(ui.label("  ${acc.name}", 16f, ui.text, true), ui.lp(0, weight = 1f))
            r.addView(ui.button("↑") { moveAccount(index, -1) }, ui.lp(ui.wrap, end = 6))
            r.addView(ui.button("↓") { moveAccount(index, 1) }, ui.lp(ui.wrap))
            inner.addView(r)
            inner.addView(ui.spacer(8))
            val r2 = ui.row()
            r2.addView(ui.button("Ganti nama") { renameAccount(acc) }, ui.lp(0, weight = 1f, end = 8))
            r2.addView(ui.button("Hapus", dangerBtn = true) {
                confirm("Hapus ${acc.name}?",
                    "Sesi tersimpannya di HP ini dibersihkan. Akun Muse-nya sendiri tetap ada.",
                    "Hapus") { deleteAccounts(setOf(acc.id)) }
            }, ui.lp(0, weight = 1f))
            inner.addView(r2)
            col.addView(ui.cardView(inner))
            col.addView(ui.spacer(10))
        }
        if (store.accounts.isEmpty()) col.addView(ui.mutedLabel("Belum ada akun."))
        val page = ui.column(col)
        page.setPadding(ui.dp(18), ui.dp(18), ui.dp(18), ui.dp(32))
        return ui.scroll(page)
    }

    private fun moveAccount(index: Int, delta: Int) {
        val target = index + delta
        if (target !in store.accounts.indices) return
        val acc = store.accounts.removeAt(index)
        store.accounts.add(target, acc)
        store.saveAccounts()
        show(Screen.Manage)
    }

    private fun renameAccount(acc: MuseAccount) {
        val input = ui.input("Nama", acc.name)
        val email = ui.input("Email (opsional)", acc.email ?: "")
        val box = ui.column(input, ui.spacer(10), email)
        box.setPadding(ui.dp(20), ui.dp(12), ui.dp(20), ui.dp(4))
        AlertDialog.Builder(this).setTitle("Ganti nama akun").setView(box)
            .setNegativeButton("Batal", null)
            .setPositiveButton("Simpan") { _, _ ->
                val n = input.text.toString().trim()
                if (n.isNotEmpty()) {
                    acc.name = n
                    acc.email = email.text.toString().trim().ifEmpty { null }
                    store.saveAccounts()
                }
                show(Screen.Manage)
            }.show()
    }

    private fun deleteAccounts(ids: Set<String>) {
        for (id in ids) webViews.purgeAccount(id)
        webViews.quota.forget(ids)
        store.accounts.removeAll { it.id in ids }
        // Group members are left in place on purpose, like iOS: the engine
        // skips accounts that no longer exist and transcripts keep names.
        manageSelected.removeAll(ids)
        store.saveAccounts()
        toast("Terhapus. Data profil selesai dibersihkan saat aplikasi dibuka lagi.")
        show(Screen.Manage)
    }

    // ---- Backup / files ----

    private fun backupMenu() {
        AlertDialog.Builder(this).setTitle("Cadangan cookie polos (JSON)")
            .setMessage("Format yang sama dengan aplikasi Mac dan iOS. Perlakukan file-nya seperti password: siapa pun yang memegangnya bisa masuk.")
            .setPositiveButton("Ekspor semua") { _, _ -> exportBackup() }
            .setNeutralButton("Impor file…") { _, _ -> pickImportFile() }
            .setNegativeButton("Batal", null).show()
    }

    private fun exportBackup() {
        if (store.accounts.isEmpty()) { toast("Belum ada akun untuk diekspor."); return }
        var live = 0
        for (acc in store.accounts) if (webViews.syncMirror(acc.id)) live++
        pendingExport = CookieLogic.exportBackup(store.accounts)
        val stamp = SimpleDateFormat("yyyy-MM-dd", Locale.US).format(Date())
        val intent = Intent(Intent.ACTION_CREATE_DOCUMENT).apply {
            addCategory(Intent.CATEGORY_OPENABLE)
            type = "application/json"
            putExtra(Intent.EXTRA_TITLE, "nusantara-switcher-cookies-$stamp.json")
        }
        toast(if (live > 0) "Membaca cookie langsung untuk $live akun."
              else "WebView tidak memberi cookie langsung; mengekspor salinan tersimpan.")
        try { startActivityForResult(intent, REQ_EXPORT_FILE) }
        catch (e: Exception) { toast("Tidak ada pemilih file di perangkat ini.") }
    }

    private fun pickImportFile() {
        val intent = Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
            addCategory(Intent.CATEGORY_OPENABLE)
            type = "*/*"
        }
        try { startActivityForResult(intent, REQ_IMPORT_FILE) }
        catch (e: Exception) { toast("Tidak ada pemilih file di perangkat ini.") }
    }

    private fun handleImportedText(text: String) {
        val trimmed = text.trim()
        if (trimmed.startsWith("{")) {
            val result = CookieLogic.importBackup(trimmed, store.accounts)
            if (!result.valid) {
                alert("Bukan file cadangan",
                    "JSON itu tidak punya daftar akun. Cadangan polos Nusantara Switcher, atau cookie satu akun, bisa dipakai di sini. File .musebackup terenkripsi tidak bisa.")
                return
            }
            store.accounts.addAll(result.added); store.saveAccounts()
            scope.launch {
                var accepted = 0; var expired = 0; var rejected = 0
                for (acc in result.added) {
                    val r = webViews.importCookies(acc.id, acc.cookies)
                    accepted += r.accepted; expired += r.expired.size; rejected += r.rejected.size
                }
                alert("Cadangan terimpor",
                    "${result.added.size} akun ditambahkan, ${result.skipped} duplikat dilewati. " +
                        "$accepted cookie diterima, $expired sudah kedaluwarsa, $rejected ditolak WebView.")
                show(Screen.Dashboard)
            }
            return
        }
        val cookies = CookieLogic.parseCookieInput(trimmed)
        if (cookies.isEmpty()) {
            alert("Cookie tidak ditemukan", "File itu tidak berisi cookie dalam bentuk JSON, Netscape, atau header mentah.")
            return
        }
        val input = ui.input("Nama akun")
        val box = ui.column(input)
        box.setPadding(ui.dp(20), ui.dp(12), ui.dp(20), ui.dp(4))
        AlertDialog.Builder(this).setTitle("Beri nama akun ini")
            .setMessage("${cookies.size} cookie ditemukan di file.")
            .setView(box)
            .setNegativeButton("Batal", null)
            .setPositiveButton("Impor") { _, _ ->
                val n = input.text.toString().trim()
                if (n.isEmpty() || store.accounts.any { it.name.equals(n, true) }) {
                    toast("Nama itu kosong atau sudah dipakai.")
                } else createImportedAccount(n, null, cookies)
            }.show()
    }

    private fun openWebFileChooser(
        callback: ValueCallback<Array<Uri>>,
        params: WebChromeClient.FileChooserParams
    ): Boolean {
        webFileCallback?.onReceiveValue(null)
        webFileCallback = callback
        return try {
            startActivityForResult(params.createIntent(), REQ_WEB_FILE); true
        } catch (e: Exception) {
            webFileCallback = null; false
        }
    }

    @Deprecated("Deprecated in Java")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        when (requestCode) {
            REQ_IMPORT_FILE -> {
                val uri = data?.data ?: return
                if (resultCode != RESULT_OK) return
                val text = try {
                    contentResolver.openInputStream(uri)?.bufferedReader(Charsets.UTF_8)?.use { it.readText() }
                } catch (e: Exception) { null }
                if (text.isNullOrEmpty()) toast("File itu tidak bisa dibaca.") else handleImportedText(text)
            }
            REQ_EXPORT_FILE -> {
                val uri = data?.data; val text = pendingExport
                pendingExport = null
                if (resultCode != RESULT_OK || uri == null || text == null) return
                try {
                    contentResolver.openOutputStream(uri)?.use { it.write(text.toByteArray(Charsets.UTF_8)) }
                    toast("Cadangan tersimpan. Jaga seperti password, hapus salinan yang tidak perlu.")
                } catch (e: Exception) { toast("Cadangan tidak bisa ditulis.") }
            }
            REQ_WEB_FILE -> {
                val callback = webFileCallback; webFileCallback = null
                val uris = when {
                    resultCode != RESULT_OK -> null
                    data?.clipData != null -> Array(data.clipData!!.itemCount) { data.clipData!!.getItemAt(it).uri }
                    data?.data != null -> arrayOf(data.data!!)
                    else -> null
                }
                callback?.onReceiveValue(uris)
            }
        }
    }

    // ---- Cookie tutorial (iOS text, phone wording adapted to Android) ----

    private fun tutorialScreen(): View {
        val col = ui.column()
        fun section(title: String) {
            col.addView(ui.spacer(20)); col.addView(ui.label(title, 17f, ui.text, true)); col.addView(ui.spacer(8))
        }
        fun step(n: Int, s: String) { col.addView(ui.label("$n.  $s", 14f)); col.addView(ui.spacer(8)) }
        fun bullet(s: String) { col.addView(ui.label("•  $s", 14f)); col.addView(ui.spacer(6)) }
        fun note(s: String) {
            col.addView(ui.cardView(ui.label(s, 13f, ui.muted))); col.addView(ui.spacer(8))
        }
        col.addView(header("Cara mendapatkan cookie") { show(Screen.AddAccount) })
        col.addView(ui.spacer(10))
        col.addView(ui.mutedLabel("Cookie yang membuatmu tetap login. Salin dari tempat akun itu sudah jalan, tempel di sini sekali, dan HP ini ikut login. Login langsung di aplikasi juga bisa dan tidak butuh semua ini."))

        section("Paling gampang: dari Nusantara Switcher di Mac")
        step(1, "Buka Nusantara Switcher di Mac. Klik akun yang kamu mau sampai terbuka dan kartunya melebar. Pastikan sudah login — chat-nya terlihat.")
        step(2, "Di kartu akun itu, klik ikon cookie kecil di baris bawah. Saat diarahkan, tulisannya “Copy Cookie (Netscape)”. Cookie-nya sekarang tersalin — kamu belum melihatnya.")
        step(3, "Pindahkan salinannya ke HP-mu dengan cara yang hanya kamu pegang: tempel ke file teks dan pindahkan file itu ke HP sendiri (USB, atau penyimpanan pribadi sendiri), lalu buka dan salin semuanya. Jangan kirim cookie lewat chat atau website.")
        step(4, "Kembali ke sini: ketik nama akun, ketuk kotak “Tempel cookie”, lalu tempel. Baris panjang acak-acakan itu normal. Jangan diedit atau dipendekkan.")
        step(5, "Tap “Impor cookie”. The account is added and opened.")
        note("Ikon cookie hanya tampil di akun yang sedang terbuka, jadi selalu klik akun yang benar dulu.")

        section("Semua akun sekaligus: file cadangan")
        step(1, "Di Nusantara Switcher di Mac, klik ikon awan di atas (“Encrypted backup & WebDAV sync”).")
        step(2, "Find “Cadangan cookie polos (JSON)” and click “Ekspor semua cookies”. Save the file.")
        step(3, "Pindahkan file itu ke HP sendiri.")
        step(4, "Back here, tap “Pilih file…” and pick it. Every account in the file is added, and accounts you already have are skipped.")
        note("Do not paste a backup file into the text box — always use “Pilih file…”. The encrypted .musebackup file does not work in this app; you need the plain JSON one, so treat the file like a password and delete it when you are done.")

        section("Dari browser desktop")
        step(1, "Di komputermu, buka muse.ai di browser dan login. Pastikan chat-nya termuat. Pastikan itu akun yang kamu mau.")
        step(2, "Pasang ekstensi pengekspor cookie, misalnya Cookie Editor. Ambil hanya dari toko ekstensi resmi browser-mu.")
        step(3, "Biarkan tab muse.ai terbuka di depan, lalu buka ekstensinya. Ekspor atau salin SEMUA cookie situs ini, sebagai JSON.")
        step(4, "Pindahkan teks atau file-nya ke HP sendiri, lalu tempel ke kotak “Tempel cookie” di sini — atau, bila file .json, pakai “Pilih file…”.")
        step(5, "Type a name and tap “Impor cookie”.")
        note("Ekspor saat kamu di muse.ai, bukan situs lain. Satu profil browser memuat satu akun Muse, jadi ulangi per akun.")

        section("Yang diterima kotak tempel")
        bullet("Array JSON — teks yang mulai dengan [ — seperti ekspor ekstensi browser.")
        bullet("Netscape cookies.txt — baris dipisah tab. Ini yang disalin ikon cookie aplikasi Mac.")
        bullet("Header cookie mentah, seperti name=value; name2=value2. Ini bisa, tapi detailnya kurang, jadi JSON atau Netscape lebih baik.")

        section("Kalau tetap diminta login")
        bullet("Cookie-nya kedaluwarsa atau kepotong di tengah — salin yang baru, atau login sekali di aplikasi ini.")
        bullet("Cookie-nya dari akun atau profil browser lain. Di Mac, klik akun yang benar sebelum ikon cookie.")
        bullet("Laporan impor memberi tahu berapa cookie diterima, kedaluwarsa, atau ditolak — bila cookie login kedaluwarsa, cookie baru satu-satunya perbaikan.")
        note("Penting: cookie adalah login-mu. Siapa pun yang punya bisa masuk akunmu tanpa password, jadi jangan kirim ke siapa pun dan jangan tempel ke website atau chat.")

        section("Ringkasan singkat")
        step(1, "Paling gampang dari Nusantara Switcher di Mac: klik akun yang mau dipindah sampai kartunya terbuka dan pastikan sudah login, lalu klik ikon cookie kecil di kartu itu (“Copy Cookie (Netscape)”). Cookies langsung ter-copy.")
        step(2, "Pindahkan ke HP sendiri lewat cara yang cuma kamu yang pegang — file teks via USB atau penyimpanan pribadi sendiri. Jangan lewat chat atau website.")
        step(3, "Di app ini: isi nama, tempel ke kotak “Tempel cookie” tanpa diedit, lalu ketuk “Impor cookie”. Teks panjang kayak acak-acakan itu normal.")
        bullet("Semua akun sekaligus: di Mac klik ikon awan di atas, cari “Cadangan cookie polos (JSON)”, klik “Ekspor semua cookies”, pindahkan file .json-nya ke HP, lalu di sini pakai “Pilih file…” — jangan di-paste ke kotak teks.")
        bullet("Dari browser: login dulu di muse.ai, lalu pakai ekstensi cookie exporter (misalnya Cookie Editor) untuk ekspor SEMUA cookie situs itu sebagai JSON, baru paste di sini.")
        bullet("Kalau tetap diminta login, cookies-nya sudah kedaluwarsa atau kepotong — login sekali di app ini, atau copy ulang yang masih segar.")
        note("Penting: cookies itu sama dengan login kamu. Siapa pun yang punya bisa masuk akunmu tanpa password, jadi jangan kirim ke siapa pun dan jangan paste ke website atau chat.")

        val page = ui.column(col)
        page.setPadding(ui.dp(18), ui.dp(18), ui.dp(18), ui.dp(32))
        return ui.scroll(page)
    }

    // ---- Chat grup ----

    private fun groupsScreen(): View {
        val col = ui.column()
        col.addView(header("Chat grup") { show(Screen.Dashboard) })
        col.addView(ui.spacer(8))
        col.addView(ui.mutedLabel("Satu prompt ke beberapa akun, jawaban berdampingan. Prompt masuk ke chat tiap akun yang sudah terbuka, seperti aplikasi Mac — grup tidak memulai chat muse.ai baru. Paling banyak ${GroupEngine.MAX_CONCURRENT} akun jalan sekaligus; sisanya antre."))
        col.addView(ui.spacer(14))
        col.addView(ui.button("+ Grup baru", primary = true) {
            if (store.accounts.isEmpty()) toast("Tambahkan minimal satu akun dulu.")
            else show(Screen.GroupSettings(null))
        })
        col.addView(ui.spacer(16))
        if (store.groups.isEmpty()) col.addView(ui.mutedLabel("Belum ada grup."))
        for (group in store.groups) {
            val inner = ui.column()
            val r = ui.row()
            r.addView(ui.label(group.name.ifEmpty { "Grup" }, 17f, ui.text, true), ui.lp(0, weight = 1f))
            r.addView(ui.chip(group.workflowMode.label, false) { show(Screen.Thread(group.id)) })
            inner.addView(r)
            inner.addView(ui.spacer(6))
            val names = group.members.mapNotNull { store.account(it.accountId)?.name }
            inner.addView(ui.mutedLabel(
                "${names.size} anggota" + if (names.isNotEmpty()) ": " + names.joinToString(", ") else ""))
            inner.addView(ui.mutedLabel("${group.messages.size} pesan" +
                if (engine.runningGroupId == group.id) " · ronde berjalan…" else "", 12f))
            col.addView(ui.cardView(inner) { show(Screen.Thread(group.id)) })
            col.addView(ui.spacer(12))
        }
        val page = ui.column(col)
        page.setPadding(ui.dp(18), ui.dp(18), ui.dp(18), ui.dp(32))
        return ui.scroll(page)
    }

    private fun threadScreen(groupId: String): View {
        val group = store.group(groupId) ?: return groupsScreen()
        if (chipGroupId != groupId) {
            chipGroupId = groupId; chipTargets.clear(); chipAuto = false
        }
        val col = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL; setBackgroundColor(ui.bg)
        }
        val bar = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL
            setBackgroundColor(ui.card); setPadding(ui.dp(10), ui.dp(8), ui.dp(10), ui.dp(8))
        }
        bar.addView(ui.button("‹") { show(Screen.Groups) }, ui.lp(ui.wrap, end = 8))
        val titles = ui.column()
        titles.addView(ui.label(group.name.ifEmpty { "Grup" }, 17f, ui.text, true))
        titles.addView(ui.mutedLabel(
            "${group.workflowMode.label} · ${group.members.count { store.account(it.accountId) != null }} anggota · maks ${GroupEngine.MAX_CONCURRENT} sekaligus", 11f))
        bar.addView(titles, ui.lp(0, weight = 1f))
        bar.addView(ui.button("Pengaturan") { show(Screen.GroupSettings(groupId)) }, ui.lp(ui.wrap))
        col.addView(bar)

        val messages = ui.column()
        messages.setPadding(ui.dp(16), ui.dp(14), ui.dp(16), ui.dp(14))
        threadMessages = messages
        val scroll = ScrollView(this).apply { addView(messages); isFillViewport = true }
        threadScroll = scroll
        col.addView(scroll, LinearLayout.LayoutParams(ui.match, 0, 1f))

        val chips = ui.row()
        threadChips = chips
        val chipScroll = HorizontalScrollView(this).apply {
            isHorizontalScrollBarEnabled = false
            setPadding(ui.dp(12), ui.dp(6), ui.dp(12), ui.dp(2))
            addView(chips)
        }
        col.addView(chipScroll)

        val composer = ui.input("Pesan…  @all, @name, atau @Muse", multiline = true, minLines = 2)
        threadComposer = composer
        val inputRow = ui.row()
        inputRow.setPadding(ui.dp(12), ui.dp(6), ui.dp(12), ui.dp(4))
        inputRow.addView(ui.button("@") { mentionPicker(groupId) }, ui.lp(ui.wrap, end = 8))
        inputRow.addView(composer, ui.lp(0, weight = 1f))
        col.addView(inputRow)

        val actions = ui.row()
        actions.setPadding(ui.dp(12), ui.dp(4), ui.dp(12), ui.dp(14))
        threadActions = actions
        col.addView(actions)

        updateThread(groupId, scrollToBottom = true)
        return col
    }

    private fun updateThread(groupId: String, scrollToBottom: Boolean = false) {
        val group = store.group(groupId) ?: return
        val messages = threadMessages ?: return
        messages.removeAllViews()
        if (group.messages.isEmpty()) {
            messages.addView(ui.mutedLabel(
                "Belum ada ronde. Tulis prompt di bawah. Tanpa mention terkirim ke semua; @name memilih anggota, @Muse memilih akun dengan kuota paling sehat."))
        }
        for (m in group.messages) {
            messages.addView(messageView(groupId, m))
            messages.addView(ui.spacer(10))
        }
        // Chips: targets used only when the text names nobody (iOS rule).
        threadChips?.let { chips ->
            chips.removeAllViews()
            chips.addView(ui.chip("@Muse otomatis", chipAuto) {
                chipAuto = !chipAuto; if (chipAuto) chipTargets.clear(); updateThread(groupId)
            }, ui.lp(ui.wrap, end = 6))
            for (member in group.members) {
                val acc = store.account(member.accountId) ?: continue
                chips.addView(ui.chip(acc.name, acc.id in chipTargets) {
                    if (acc.id in chipTargets) chipTargets.remove(acc.id) else chipTargets.add(acc.id)
                    chipAuto = false; updateThread(groupId)
                }, ui.lp(ui.wrap, end = 6))
            }
        }
        threadActions?.let { actions ->
            actions.removeAllViews()
            if (engine.isRunning) {
                actions.addView(ui.button("Batalkan ronde", dangerBtn = true) { engine.cancel() },
                    ui.lp(0, weight = 1f))
            } else {
                actions.addView(ui.button("Kirim", primary = true) {
                    val text = threadComposer?.text?.toString() ?: ""
                    val refusal = engine.send(groupId, text, chipTargets.toList(), chipAuto)
                    if (refusal != null) alert("Tidak terkirim", refusal)
                    else {
                        threadComposer?.setText("")
                        updateThread(groupId, scrollToBottom = true)
                    }
                }, ui.lp(0, weight = 1f))
            }
        }
        if (scrollToBottom || engine.isRunning) {
            threadScroll?.post { threadScroll?.fullScroll(View.FOCUS_DOWN) }
        }
    }

    private fun messageView(groupId: String, m: GroupChatMessage): View {
        val inner = ui.column()
        val r = ui.row()
        if (m.isUser) {
            r.addView(ui.label("Saya", 14f, ui.accent, true), ui.lp(0, weight = 1f))
        } else {
            r.addView(ui.avatar(m.senderName, m.colorHex ?: "#D4A017", 30))
            var head = "  " + m.senderName
            m.stageLabel?.let { head += " · $it" }
            if (m.autoRouted) head += " · @Muse"
            r.addView(ui.label(head, 14f, ui.text, true), ui.lp(0, weight = 1f))
            val statusColor = when (m.status) {
                GroupChatStatus.DONE -> ui.muted
                GroupChatStatus.FAILED, GroupChatStatus.NEEDS_LOGIN,
                GroupChatStatus.TIMED_OUT -> ui.danger
                else -> ui.accent
            }
            r.addView(ui.label(m.status.label, 12f, statusColor, true))
        }
        inner.addView(r)
        val progress = engine.progressByMessage[m.id]
        if (m.content.isNotEmpty()) {
            inner.addView(ui.spacer(6))
            inner.addView(ui.label(m.content, 14f).apply { setTextIsSelectable(true) })
        } else if (!m.isUser && !m.status.isTerminal) {
            inner.addView(ui.spacer(6))
            inner.addView(ui.mutedLabel(progress ?: when (m.status) {
                GroupChatStatus.QUEUED -> "Antre — mulai saat ada slot kosong."
                else -> "Bekerja…"
            }, 13f))
        }
        m.error?.let {
            inner.addView(ui.spacer(6))
            inner.addView(ui.label(it, 13f, ui.danger))
        }
        val card = ui.cardView(inner)
        card.setOnLongClickListener { messageMenu(groupId, m); true }
        if (!m.isUser && m.status in listOf(
                GroupChatStatus.FAILED, GroupChatStatus.NEEDS_LOGIN, GroupChatStatus.TIMED_OUT)
        ) {
            val wrapCol = ui.column()
            wrapCol.addView(card)
            wrapCol.addView(ui.spacer(6))
            val r2 = ui.row()
            r2.addView(ui.button("Coba lagi") {
                engine.retry(groupId, m.id)?.let { alert("Tidak dicoba lagi", it) }
            }, ui.lp(0, weight = 1f, end = 8))
            r2.addView(ui.button("Buka akun") {
                m.accountId?.let { if (store.account(it) != null) show(Screen.Account(it)) }
            }, ui.lp(0, weight = 1f))
            wrapCol.addView(r2)
            return wrapCol
        }
        return card
    }

    private fun messageMenu(groupId: String, m: GroupChatMessage) {
        val options = mutableListOf("Salin teks")
        if (!m.isUser && store.account(m.accountId) != null) options.add("Lanjut di akun")
        if (!m.isUser && m.status in listOf(
                GroupChatStatus.FAILED, GroupChatStatus.NEEDS_LOGIN, GroupChatStatus.TIMED_OUT)
        ) options.add("Coba lagi")
        AlertDialog.Builder(this).setTitle(m.senderName.ifEmpty { "Pesan" })
            .setItems(options.toTypedArray()) { _, which ->
                when (options[which]) {
                    "Salin teks" -> {
                        val cm = getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
                        cm.setPrimaryClip(ClipData.newPlainText("Nusantara Switcher", m.content))
                        toast("Tersalin.")
                    }
                    "Lanjut di akun" -> m.accountId?.let { show(Screen.Account(it)) }
                    "Coba lagi" -> engine.retry(groupId, m.id)?.let { alert("Tidak dicoba lagi", it) }
                }
            }.show()
    }

    private fun mentionPicker(groupId: String) {
        val group = store.group(groupId) ?: return
        val options = mutableListOf("@all — semua orang", "@Muse — kuota paling sehat")
        val tokens = mutableListOf("@all ", "@Muse ")
        for (member in group.members) {
            val acc = store.account(member.accountId) ?: continue
            options.add("@" + acc.name); tokens.add("@" + acc.name + " ")
        }
        AlertDialog.Builder(this).setTitle("Sebutan")
            .setItems(options.toTypedArray()) { _, which ->
                val composer = threadComposer ?: return@setItems
                val at = composer.selectionStart.coerceAtLeast(0)
                composer.text.insert(at, tokens[which])
                composer.requestFocus()
            }.show()
    }

    // ---- Pengaturan grup: members, roles, context, skills, mode ----

    private fun groupSettingsScreen(groupId: String?): View {
        val existing = groupId?.let { store.group(it) }
        val group = existing ?: GroupChatGroup()
        val col = ui.column()
        col.addView(header(if (existing == null) "Grup baru" else "Pengaturan grup") {
            if (existing != null) show(Screen.Thread(group.id)) else show(Screen.Groups)
        })
        col.addView(ui.spacer(14))
        val nameInput = ui.input("Nama grup", group.name)
        col.addView(nameInput)
        col.addView(ui.spacer(18))
        col.addView(ui.label("Alur kerja", 16f, ui.text, true))
        col.addView(ui.spacer(6))
        col.addView(ui.mutedLabel("Paralel: semua menjawab prompt yang sama. Tinjauan: draf, tinjauan silang, sintesis akhir. Estafet A2A: anggota bisa saling menyerahkan lewat @mention."))
        col.addView(ui.spacer(8))
        var mode = group.workflowMode
        val modeRow = ui.row()
        fun drawModes() {
            modeRow.removeAllViews()
            for (m in GroupWorkflowMode.values()) {
                modeRow.addView(ui.chip(m.label, mode == m) { mode = m; drawModes() },
                    ui.lp(ui.wrap, end = 6))
            }
        }
        drawModes()
        col.addView(modeRow)
        col.addView(ui.spacer(10))
        var hops = group.maxRelayHops
        val hopRow = ui.row()
        fun drawHops() {
            hopRow.removeAllViews()
            hopRow.addView(ui.mutedLabel("Estafet A2A:  "), ui.lp(ui.wrap))
            for (h in 1..3) {
                hopRow.addView(ui.chip(h.toString(), hops == h) { hops = h; drawHops() },
                    ui.lp(ui.wrap, end = 6))
            }
        }
        drawHops()
        col.addView(hopRow)

        col.addView(ui.spacer(18))
        col.addView(ui.label("Anggota", 16f, ui.text, true))
        col.addView(ui.mutedLabel("Tidak ada batas atas — tapi tiap anggota adalah muse.ai desktop penuh, jalan bergelombang ${GroupEngine.MAX_CONCURRENT}, dan tiap akun memakai kuotanya sendiri. Dua sampai lima paling pas di HP.", 12f))
        col.addView(ui.spacer(8))
        val memberBoxes = mutableListOf<Triple<MuseAccount, android.widget.CheckBox, EditText>>()
        for (acc in store.accounts) {
            val member = group.members.firstOrNull { it.accountId == acc.id }
            val box = ui.check(acc.name, member != null)
            val role = ui.input("Peran (opsional, mis. peninjau skeptis)", member?.role ?: "")
            col.addView(box)
            col.addView(role)
            col.addView(ui.spacer(8))
            memberBoxes.add(Triple(acc, box, role))
        }

        col.addView(ui.spacer(10))
        col.addView(ui.label("Konteks bersama", 16f, ui.text, true))
        col.addView(ui.mutedLabel("Dikirim bersama giliran pertama anggota (dan lagi saat berubah). Sampai 8000 karakter.", 12f))
        col.addView(ui.spacer(8))
        val contextInput = ui.input("Yang perlu diketahui grup ini…", group.sharedContext,
            multiline = true, minLines = 4)
        col.addView(contextInput)

        col.addView(ui.spacer(18))
        col.addView(ui.label("Skill (grup ini)", 16f, ui.text, true))
        col.addView(ui.mutedLabel("Potongan manual yang dibagikan ke grup, seperti iOS — belum ada pustaka skill di HP.", 12f))
        col.addView(ui.spacer(8))
        val skillsCol = ui.column()
        col.addView(skillsCol)
        fun drawSkills() {
            skillsCol.removeAllViews()
            for (skill in group.skills) {
                val r = ui.row()
                val box = ui.check(skill.name.ifEmpty { "Skill" }, skill.enabled)
                box.setOnCheckedChangeListener { _, checked -> skill.enabled = checked }
                r.addView(box, ui.lp(0, weight = 1f))
                r.addView(ui.button("Ubah") { editSkill(skill) { drawSkills() } }, ui.lp(ui.wrap, end = 6))
                r.addView(ui.button("✕", dangerBtn = true) {
                    group.skills.remove(skill); drawSkills()
                }, ui.lp(ui.wrap))
                skillsCol.addView(r)
                skillsCol.addView(ui.spacer(6))
            }
            if (group.skills.isEmpty()) skillsCol.addView(ui.mutedLabel("Belum ada skill."))
        }
        drawSkills()
        col.addView(ui.spacer(6))
        col.addView(ui.button("+ Tambah skill") {
            val skill = GroupSharedSkill()
            editSkill(skill) {
                if (skill.name.isNotEmpty() || skill.content.isNotEmpty()) group.skills.add(skill)
                drawSkills()
            }
        })

        col.addView(ui.spacer(22))
        col.addView(ui.button(if (existing == null) "Buat grup" else "Simpan", primary = true) {
            val members = memberBoxes.filter { it.second.isChecked }.map {
                GroupChatMember(it.first.id, it.third.text.toString().trim().ifEmpty { null })
            }
            if (members.isEmpty()) { toast("Pilih minimal satu anggota."); return@button }
            group.name = nameInput.text.toString().trim().ifEmpty { "Grup" }
            group.workflowMode = mode
            group.maxRelayHops = hops.coerceIn(1, 3)
            group.members = members.toMutableList()
            group.sharedContext = contextInput.text.toString().take(8000)
            if (existing == null) store.groups.add(group)
            store.saveGroups()
            engine.invalidateKnowledge(group.id)
            show(Screen.Thread(group.id))
        })

        if (existing != null) {
            col.addView(ui.spacer(22))
            col.addView(ui.button("Tambahkan ringkasan ronde terakhir ke konteks bersama") {
                val summary = GroupLogic.summarizeLatestRound(group.messages)
                if (summary == null) toast("Belum ada ronde selesai untuk diringkas.")
                else {
                    group.sharedContext =
                        (group.sharedContext.trim() + "\n\n" + summary).trim().take(8000)
                    store.saveGroups(); engine.invalidateKnowledge(group.id)
                    toast("Ringkasan ditambahkan. Anggota menerimanya di ronde berikutnya.")
                    show(Screen.GroupSettings(group.id))
                }
            })
            col.addView(ui.spacer(10))
            col.addView(ui.button("Topik baru (bersihkan pesan)") {
                confirm("Bersihkan pesan grup ini?",
                    "“${group.name}” mulai dari awal: pesannya di sini dibersihkan dan tiap anggota diberi arahan lagi pada kiriman berikutnya. Anggota, peran, dan skill tetap. Tidak ada yang dihapus di dalam chat muse.ai akun itu sendiri.",
                    "Bersihkan") {
                    group.messages.clear(); store.saveGroups()
                    engine.invalidateKnowledge(group.id)
                    show(Screen.Thread(group.id))
                }
            })
            col.addView(ui.spacer(10))
            col.addView(ui.button("Hapus grup", dangerBtn = true) {
                confirm("Hapus “${group.name}”?",
                    "The group and its whole message history (${group.messages.size} pesan), shared context and skills are removed from this phone. The accounts themselves, and the chats inside muse.ai, are untouched. This cannot be undone.",
                    "Hapus") {
                    store.groups.remove(group); store.saveGroups()
                    show(Screen.Groups)
                }
            })
        }
        val page = ui.column(col)
        page.setPadding(ui.dp(18), ui.dp(18), ui.dp(18), ui.dp(32))
        return ui.scroll(page)
    }

    private fun editSkill(skill: GroupSharedSkill, done: () -> Unit) {
        val name = ui.input("Nama skill", skill.name)
        val desc = ui.input("Deskripsi (opsional)", skill.description)
        val content = ui.input("Isi skill…", skill.content, multiline = true, minLines = 5)
        val box = ui.column(name, ui.spacer(10), desc, ui.spacer(10), content)
        box.setPadding(ui.dp(20), ui.dp(12), ui.dp(20), ui.dp(4))
        val scroll = ScrollView(this).apply { addView(box) }
        AlertDialog.Builder(this).setTitle("Skill").setView(scroll)
            .setNegativeButton("Batal") { _, _ -> done() }
            .setPositiveButton("Simpan") { _, _ ->
                skill.name = name.text.toString().trim()
                skill.description = desc.text.toString().trim()
                skill.content = content.text.toString()
                done()
            }.show()
    }
}
