import qrcode from "qrcode-generator";
import { evaluateAccountQuota, formatRemainingExpiry } from "../shared/quota";
import { BUILTIN_SKILL_PRESETS, SAMPLE_CUSTOM_PLUGIN_MANIFEST } from "../shared/skills-plugins";
import type {
  AppSection,
  DownloadItemRecord,
  ExternalAgentKind,
  GroupChatRecord,
  GroupSharedSkill,
  GroupWorkflowMode,
  ManagerSnapshot,
  MemberKey,
  MemberKind,
  MuseAccountRecord,
  SkillScope,
} from "../shared/types";
import type { MuseDesktopApi } from "./bridge";
import { createNativeMuseApi } from "./bridge";
import { BRAND_LOGO_SVG, ICO } from "./icons";

const api: MuseDesktopApi = createNativeMuseApi();
let snapshot: ManagerSnapshot | null = null;
let localToast: { text: string; isError: boolean } | null = null;
let dismissedSnapshotNotice: string | null = null;
let toastTimer: number | null = null;

// Local UI state
let sidebarCollapsed = false;
let accountSearch = "";
let selectedAccountTag = "";
let skillsTab: "skills" | "plugins" = "skills";
let skillSearch = "";
let selectedGroupTargets: MemberKey[] = [];
let selectedAutoChannels: MemberKind[] = [];
let groupDraftInput = "";
let syncPassphrase = "";

const AVATAR_GRADIENTS = [
  "linear-gradient(135deg, #0058d6, #2589ff)",
  "linear-gradient(135deg, #0284c7, #06b6d4)",
  "linear-gradient(135deg, #059669, #10b981)",
  "linear-gradient(135deg, #d97706, #f59e0b)",
  "linear-gradient(135deg, #4f46e5, #6366f1)",
  "linear-gradient(135deg, #0f766e, #0284c7)",
];

function avatarGradientFor(seed: string): string {
  let hash = 0;
  for (let i = 0; i < seed.length; i += 1) {
    hash = (hash * 31 + seed.charCodeAt(i)) >>> 0;
  }
  return AVATAR_GRADIENTS[hash % AVATAR_GRADIENTS.length];
}

// VPN per akun (Psiphon + Proton): dipilih per akun, tidak pernah global.
// Nilai Psiphon = kode negara ("US", "AUTO", ...). Nilai Proton =
// "PROTON:<kode>" dan memakai file config milik pengguna sendiri
// (proton-us.conf, proton-jp.conf, ...) di folder data aplikasi.
const VPN_PSIPHON: Array<[string, string]> = [
  ["AUTO", "Otomatis (tercepat)"],
  ["US", "Amerika"],
  ["JP", "Jepang"],
  ["SG", "Singapura"],
  ["NL", "Belanda"],
  ["DE", "Jerman"],
  ["GB", "Inggris"],
  ["CA", "Kanada"],
  ["BE", "Belgia"],
  ["AU", "Australia"],
  ["FR", "Prancis"],
];
const VPN_PROTON: Array<[string, string]> = [
  ["PROTON:US", "Amerika"],
  ["PROTON:CA", "Kanada"],
  ["PROTON:JP", "Jepang"],
  ["PROTON:NL", "Belanda"],
  ["PROTON:SG", "Singapura"],
  ["PROTON:CH", "Swiss"],
  ["PROTON:MX", "Meksiko"],
  ["PROTON:NO", "Norwegia"],
  ["PROTON:RO", "Rumania"],
  ["PROTON:PL", "Polandia"],
];
function vpnProvider(country?: string | null): string {
  return country?.startsWith("PROTON:") ? "Proton" : "Psiphon";
}
function vpnLabel(country?: string | null): string {
  if (!country) return "Mati";
  const list = country.startsWith("PROTON:") ? VPN_PROTON : VPN_PSIPHON;
  const name = list.find(([k]) => k === country)?.[1] || country.replace("PROTON:", "");
  return `${vpnProvider(country)} · ${name}`;
}

type ModalState =
  | null
  | {
      kind: "account";
      editingId: string | null;
      alias: string;
      email: string;
      note: string;
      tags: string;
      proxyUrl: string;
      timezone: string;
      cookieText: string;
      proxyTestMsg: string;
    }
  | {
      kind: "quick_prompts";
      editingId: string | null;
      label: string;
      content: string;
    }
  | {
      kind: "group";
      editingId: string | null;
      name: string;
      members: MemberKey[];
    }
  | {
      kind: "external_agents";
      editingId: string | null;
      agentKind: ExternalAgentKind;
      name: string;
      baseUrl: string;
      apiKey: string;
      model: string;
      command: string;
      args: string;
      workdir: string;
    }
  | {
      kind: "group_knowledge";
      groupId: string;
      tab: "context" | "skills" | "roles";
      sharedContext: string;
      sharedSkills: GroupSharedSkill[];
      memberRoles: Record<string, string>;
    }
  | {
      kind: "skill_editor";
      editingId: string | null;
      name: string;
      slug: string;
      description: string;
      category: string;
      scope: SkillScope;
      content: string;
    }
  | {
      kind: "plugin_install";
      rawJson: string;
    }
  | {
      kind: "plugin_config";
      pluginId: string;
      customCss: string;
      extraDanger: string;
      cooldownMs: number;
      intervalMins: number;
    }
  | {
      kind: "update";
    }
  | {
      kind: "downloads";
    }
  | {
      kind: "relay";
      tab: "lan" | "remote";
      selectedLanIdx: number;
      portInput: string;
      relayUrlInput: string;
      testing?: boolean;
      diagResult?: {
        ok: boolean;
        normalizedUrl: string;
        summary: string;
        hint: string;
        steps: Array<{ id: string; label: string; ok: boolean; detail: string; ms?: number }>;
      } | null;
      troubleshootOpen?: boolean;
      troubleshootInput?: string;
      troubleshootOutcome?: {
        status: "ok" | "warn" | "err";
        title: string;
        reason: string;
        solution: string;
        fixCommand?: string;
        extractedUrl?: string;
      } | null;
    };

function diagnoseRelayLogText(raw: string): {
  status: "ok" | "warn" | "err";
  title: string;
  reason: string;
  solution: string;
  fixCommand?: string;
  extractedUrl?: string;
} {
  const txt = (raw || "").trim();
  const urlMatch = txt.match(/(?:wss?|https?):\/\/[a-z0-9._-]+(?::\d+)?(?:\/[^\s"'<>]*)?/i);
  const extractedUrl = urlMatch ? urlMatch[0].replace(/[.,;)]+$/, "") : undefined;

  if (/Could not detect a directory containing static files/i.test(txt)) {
    return {
      status: "err",
      title: "Folder atau perintah deploy salah (terdeteksi sebagai situs statis)",
      reason: "Perintah deploy dijalankan dari folder yang salah (relay-worker/wrangler.toml tidak ketemu), jadi Wrangler mengira ini deploy situs statis.",
      solution: "Masuk dulu ke folder relay-worker di repo, lalu jalankan npx wrangler deploy (jangan pakai pages deploy).",
      fixCommand: "cd relay-worker && npx wrangler deploy",
    };
  }
  if (/new_sqlite_classes|must use.*sqlite|Durable Objects.*free plan|10097/i.test(txt)) {
    return {
      status: "err",
      title: "Paket gratis Cloudflare butuh migrasi SQLite Durable Object",
      reason: "Deploy Durable Objects di akun gratis butuh new_sqlite_classes (sudah ada di versi repo terbaru).",
      solution: "Pastikan relay-worker/wrangler.toml sudah versi terbaru, lalu deploy lagi dari folder relay-worker.",
      fixCommand: "cd relay-worker && npx wrangler deploy",
    };
  }
  if (/workers\.dev subdomain|register a workers\.dev|10063/i.test(txt)) {
    return {
      status: "warn",
      title: "Akun Cloudflare belum punya subdomain workers.dev",
      reason: "Sebelum deploy Worker pertama kali, akun Cloudflare baru harus klaim subdomain workers.dev gratis di dashboard web.",
      solution: "Buka dash.cloudflare.com → “Workers & Pages” di kiri → ikuti petunjuk buat subdomain gratis sekali saja, lalu jalankan perintah deploy lagi.",
      fixCommand: "cd relay-worker && npx wrangler deploy",
    };
  }
  if (/Authentication error|not logged in|CLOUDFLARE_API_TOKEN|10000|Unable to authenticate/i.test(txt)) {
    return {
      status: "err",
      title: "Belum login Cloudflare, atau loginnya sudah kedaluwarsa",
      reason: "Wrangler di terminal belum punya token izin Cloudflare.",
      solution: "Jalankan perintah login dulu lalu klik “Allow” di browser buat kasih izin, baru deploy.",
      fixCommand: "cd relay-worker && npx wrangler login && npx wrangler deploy",
    };
  }
  if (/Missing entry-point|No wrangler\.(toml|json)|Could not resolve.*index\.js/i.test(txt)) {
    return {
      status: "err",
      title: "Folder sekarang tidak ada file setelan relay (wrangler.toml)",
      reason: "Terminal belum masuk ke folder relay-worker.",
      solution: "Masuk dulu ke folder relay-worker di repo muse-switcher, baru deploy.",
      fixCommand: "cd relay-worker && npx wrangler deploy",
    };
  }
  if (/ENOTFOUND|ETIMEDOUT|ECONNRESET|ECONNREFUSED|fetch failed|certificate/i.test(txt)) {
    return {
      status: "err",
      title: "Jaringan terminal tidak bisa menjangkau API Cloudflare",
      reason: "Terminal sekarang tidak pakai proxy, atau jaringan lokal memblokir api.cloudflare.com.",
      solution: "Atur variabel proxy (HTTPS_PROXY) di terminal, atau nyalakan mode enhanced sistem, lalu coba deploy lagi.",
    };
  }
  if (/Uploaded|Published|Deployed/i.test(txt) && extractedUrl) {
    return {
      status: "ok",
      title: "Log menunjukkan deploy berhasil! Lagi dites koneksinya…",
      reason: `Alamat relay ketemu dari log: ${extractedUrl}`,
      solution: "Alamatnya sudah diisikan ke kotak di atas, /health dan jabat tangan saluran terenkripsi lagi dites — lihat hasilnya di atas.",
      extractedUrl,
    };
  }
  if (extractedUrl) {
    return {
      status: "ok",
      title: "Alamat relay ketemu, lagi dites bisa dipakai atau tidak…",
      reason: `Alamat ketemu: ${extractedUrl}`,
      solution: "Alamatnya sudah diisikan ke kotak di atas dan 3 cek koneksi lagi jalan — hasilnya muncul beberapa detik lagi.",
      extractedUrl,
    };
  }
  if (/ERROR|✘|failed|Exception|TypeError/i.test(txt)) {
    return {
      status: "err",
      title: "Ada error di terminal",
      reason: "Log ini berisi error; deploy Worker belum selesai.",
      solution: "Cek dulu: 1) Node.js >= 18; 2) terminal ada di folder relay-worker; 3) sudah jalankan npx wrangler login buat login Cloudflare.",
      fixCommand: "cd relay-worker && npx wrangler login && npx wrangler deploy",
    };
  }
  return {
    status: "warn",
    title: "Tidak ketemu error khusus atau domain relay",
    reason: "Tempel saja output terminal lengkapnya (termasuk baris error atau URL workers.dev), atau isi alamat relay di atas lalu klik “Tes relay”.",
    solution: "Perintah deploy standar sekali klik:",
    fixCommand: "cd relay-worker && npx wrangler login && npx wrangler deploy",
  };
}

function makeQrSvg(text: string): string {
  try {
    const qr = qrcode(0, "M");
    qr.addData(text);
    qr.make();
    return qr.createSvgTag({ scalable: true, margin: 2 });
  } catch {
    return `<div class="hint-text">Gagal membuat kode QR</div>`;
  }
}

let modal: ModalState = null;
let modalNeedsAnim = false;
const DISMISSED_UPDATE_KEY = "muse_dismissed_update_ver_v1";
let autoPromptedUpdateVer: string | null = null;

function getDismissedUpdateVersion(): string {
  try {
    return localStorage.getItem(DISMISSED_UPDATE_KEY) || "";
  } catch {
    return "";
  }
}

function rememberDismissedUpdateVersion(ver?: string | null): void {
  if (!ver) return;
  try {
    localStorage.setItem(DISMISSED_UPDATE_KEY, ver);
  } catch {
    // ignore
  }
}

function maybeAutoPromptUpdate(snap: ManagerSnapshot | null): void {
  const upd = snap?.updateState;
  if (!upd?.hasUpdate || !upd.latestVersion || upd.status !== "available") return;
  if (modal !== null) return;
  const ver = upd.latestVersion;
  if (autoPromptedUpdateVer === ver || getDismissedUpdateVersion() === ver) return;
  autoPromptedUpdateVer = ver;
  void openModal({ kind: "update" });
}

function esc(s: unknown): string {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function showToast(text: string, isError = false): void {
  localToast = { text, isError };
  if (toastTimer) window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    localToast = null;
    render();
  }, 4500);
  render();
}

function applyTheme(): void {
  if (snapshot?.platform) {
    document.documentElement.dataset.platform = snapshot.platform;
  }
  const mode = snapshot?.settings.theme ?? "system";
  const prefersDark = window.matchMedia?.("(prefers-color-scheme: dark)").matches;
  const resolved = mode === "system" ? (prefersDark ? "dark" : "light") : mode;
  document.documentElement.dataset.theme = resolved;
}

async function openModal(next: ModalState): Promise<void> {
  modalNeedsAnim = Boolean(next) && (!modal || modal.kind !== next?.kind);
  modal = next;
  await api.setModalOpen(Boolean(next));
  render();
}

async function toggleSidebar(): Promise<void> {
  sidebarCollapsed = !sidebarCollapsed;
  await api.setSidebarCollapsed(sidebarCollapsed);
  render();
}

async function runAction<T>(fn: () => Promise<T>, successMsg?: string): Promise<T | null> {
  try {
    const res = await fn();
    if (successMsg) showToast(successMsg, false);
    return res;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    showToast(msg.replace(/^Error invoking remote method '[^']+':\s*(Error:\s*)?/, ""), true);
    return null;
  }
}

function memberId(k: MemberKey): string {
  return `${k.kind}:${k.id}`;
}

function resolveMemberName(k: MemberKey): string {
  if (!snapshot) return k.id;
  if (k.kind === "muse") {
    return snapshot.accounts.find((a) => a.id === k.id)?.alias || "Akun Muse sudah dihapus";
  }
  return snapshot.externalAgents.find((e) => e.id === k.id)?.name || "Agen Eksternal";
}

function getActiveGroup(): GroupChatRecord | null {
  if (!snapshot || !snapshot.activeGroupId) return null;
  return snapshot.groupChats.find((g) => g.id === snapshot!.activeGroupId) || null;
}

function getActiveAccount(): MuseAccountRecord | null {
  if (!snapshot || !snapshot.activeAccountId) return null;
  return snapshot.accounts.find((a) => a.id === snapshot!.activeAccountId) || null;
}

function formatBytes(bytes?: number | null): string {
  if (!bytes || bytes <= 0) return "";
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatDownloadSize(bytes?: number | null): string {
  const n = Number(bytes || 0);
  if (!Number.isFinite(n) || n <= 0) return "0 KB";
  if (n >= 1024 * 1024 * 1024) return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(n / 1024))} KB`;
}

function summarizeDownloads(items: DownloadItemRecord[] | undefined) {
  const list = items || [];
  const active = list.filter((d) => d.status === "downloading");
  const done = list.filter((d) => d.status === "done");
  const received = active.reduce((acc, d) => acc + Math.max(0, d.receivedBytes || 0), 0);
  const total = active.reduce((acc, d) => acc + Math.max(0, d.totalBytes || 0), 0);
  const hasKnownTotal = active.length > 0 && active.every((d) => (d.totalBytes || 0) > 0) && total > 0;
  const pct = hasKnownTotal ? Math.max(2, Math.min(100, (received / total) * 100)) : 0;
  const metaText = hasKnownTotal
    ? `${formatDownloadSize(received)} / ${formatDownloadSize(total)}`
    : received > 0
      ? `${formatDownloadSize(received)}`
      : "Menyiapkan…";
  return { list, active, done, received, total, hasKnownTotal, pct, metaText };
}

function renderSidebarDownloadPill(): string {
  const summary = summarizeDownloads(snapshot?.downloads);
  if (summary.active.length > 0) {
    const label = `${summary.active.length} file`;
    return `
      <button class="dl-pill" id="btn-open-downloads-modal" title="Lihat progres dan file unduhan">
        <span class="dl-pill-count">${esc(label)}</span>
        <span class="dl-pill-meta" data-dl-pill-meta="1">${esc(summary.metaText)}</span>
        <span class="dl-pill-chev" aria-hidden="true">
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 18 15 12 9 6"/></svg>
        </span>
        <span class="dl-pill-track">
          <span class="dl-pill-fill ${summary.hasKnownTotal ? "" : "indeterminate"}" data-dl-pill-bar="1" style="width:${summary.hasKnownTotal ? summary.pct.toFixed(1) : "38"}%"></span>
        </span>
      </button>
    `;
  }
  if (summary.done.length > 0) {
    const latest = summary.done[0];
    return `
      <button class="dl-pill done" id="btn-open-downloads-modal" title="Lihat file yang baru diunduh">
        <span class="dl-pill-dot"></span>
        <span class="dl-pill-count">${summary.done.length} tersimpan</span>
        <span class="dl-pill-meta">${esc(latest.filename)}</span>
        <span class="dl-pill-chev" aria-hidden="true">
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 18 15 12 9 6"/></svg>
        </span>
        <span class="dl-pill-track">
          <span class="dl-pill-fill done" style="width:100%"></span>
        </span>
      </button>
    `;
  }
  return "";
}

function sectionHasSidebar(sec: AppSection): boolean {
  return sec === "dashboard" || sec === "accounts" || sec === "groups" || sec === "skills_plugins";
}

// ------------------------------------------------------------------ Unified Top Bar

function renderTopBar(): string {
  if (!snapshot) return "";
  const sec = snapshot.activeSection;
  const isDark = document.documentElement.dataset.theme === "dark";
  const hasSidebar = sectionHasSidebar(sec);
  const upd = snapshot.updateState;

  let updateBtnHtml = "";
  if (upd?.status === "downloading" || upd?.status === "installing") {
    const pct = Math.round((upd.progress || 0) * 100);
    updateBtnHtml = `<button class="update-pill" id="btn-open-update-modal" data-no-drag="1">${ICO.download} Memperbarui ${pct}%</button>`;
  } else if (upd?.hasUpdate && upd.latestVersion) {
    updateBtnHtml = `<button class="update-pill pulse" id="btn-open-update-modal" data-no-drag="1" title="Ada versi baru — klik buat lihat dan perbarui otomatis">${ICO.sparkles} Perbarui v${esc(upd.latestVersion)}</button>`;
  }

  let primaryCta = `<button class="btn sm primary" id="btn-top-primary-cta" data-no-drag="1">${ICO.plus} Tambah Akun</button>`;
  if (sec === "groups") {
    primaryCta = `<button class="btn sm primary" id="btn-top-primary-cta" data-no-drag="1">${ICO.plus} Grup Chat Baru</button>`;
  } else if (sec === "skills_plugins") {
    primaryCta =
      skillsTab === "skills"
        ? `<button class="btn sm primary" id="btn-top-primary-cta" data-no-drag="1">${ICO.plus} Skill Baru</button>`
        : `<button class="btn sm primary" id="btn-top-primary-cta" data-no-drag="1">${ICO.plus} Pasang Plugin</button>`;
  } else if (sec === "sync" || sec === "settings") {
    primaryCta = `<button class="btn sm" id="btn-back-workspace" data-no-drag="1">Kembali ke Akun</button>`;
  }

  const pendingAuthIds = new Set(
    (snapshot.accountBotStates || []).filter((b) => b.status === "needs_auth").map((b) => b.accountId)
  );
  const pendingAuthCount = snapshot.accounts.filter((a) => pendingAuthIds.has(a.id)).length;

  return `
    <header class="topbar" data-window-drag="1">
      <div class="topbar-left">
        ${
          hasSidebar
            ? `<button class="top-icon-btn ${sidebarCollapsed ? "" : "active"} ${sidebarCollapsed && pendingAuthCount > 0 ? "has-alert-dot" : ""}" id="btn-toggle-sidebar" data-no-drag="1" title="${pendingAuthCount > 0 ? `${pendingAuthCount} akun menunggu konfirmasi — buka sidebar buat memeriksa` : "Buka / tutup sidebar (⌘\\)"}">${ICO.sidebar}</button>`
            : ""
        }
        <div class="brand-pill">
          <div class="brand-mark">${BRAND_LOGO_SVG}</div>
          <span class="brand-name">Nusantara Switcher</span>
        </div>
      </div>

      <nav class="topbar-nav" data-no-drag="1">
        <button class="nav-pill ${sec === "dashboard" ? "active" : ""}" data-nav="dashboard">
          ${ICO.home}
          <span>Beranda</span>
        </button>
        <button class="nav-pill ${sec === "accounts" ? "active" : ""}" data-nav="accounts">
          ${ICO.layers}
          <span>Akun</span>
          ${
            pendingAuthCount > 0
              ? `<span class="nav-alert-pill" title="${pendingAuthCount} akun menunggu konfirmasi/persetujuan">${pendingAuthCount} menunggu konfirmasi</span>`
              : snapshot.accounts.length > 0
                ? `<span class="nav-count">${snapshot.accounts.length}</span>`
                : ""
          }
        </button>
        <button class="nav-pill ${sec === "groups" ? "active" : ""}" data-nav="groups">
          ${ICO.groups}
          <span>Grup Chat</span>
          ${snapshot.groupChats.length > 0 ? `<span class="nav-count">${snapshot.groupChats.length}</span>` : ""}
        </button>
        <button class="nav-pill ${sec === "skills_plugins" ? "active" : ""}" data-nav="skills_plugins">
          ${ICO.puzzle}
          <span>Skill & Plugin</span>
        </button>
      </nav>

      <div class="topbar-right">
        ${updateBtnHtml}
        <button class="top-icon-btn ${snapshot.relayState?.running ? "has-online-dot" : ""}" id="btn-open-relay-modal" data-no-drag="1" title="${snapshot.relayState?.running ? "Tautan HP jalan · Klik buat lihat QR penyandingan" : "Tautan HP (Muse Relay) · Pindai pakai HP buat menyambungkan banyak akun Muse"}">${ICO.phone}</button>
        <button class="top-icon-btn ${sec === "sync" ? "active" : ""}" data-nav="sync" data-no-drag="1" title="Cadangan terenkripsi & sinkron WebDAV">${ICO.sync}</button>
        <button class="top-icon-btn ${sec === "settings" ? "active" : ""}" data-nav="settings" data-no-drag="1" title="Pengaturan & cek pembaruan">${ICO.settings}</button>
        <button class="top-icon-btn" id="btn-toggle-theme" data-no-drag="1" title="Ganti tema terang/gelap">${isDark ? ICO.sun : ICO.moon}</button>
        <div class="top-divider"></div>
        ${primaryCta}
      </div>
    </header>
  `;
}

// ------------------------------------------------------------------ Sidebar

let draggedAccountId: string | null = null;

function renderAccountCard(acc: MuseAccountRecord, idx: number): string {
  if (!snapshot) return "";
  const isActive = snapshot.activeAccountId === acc.id;
  const isWarm = snapshot.warmAccountIds.includes(acc.id);
  const isSyncing = (snapshot.syncingAccountIds || []).includes(acc.id);
  const pageErr = snapshot.accountErrors.find((e) => e.accountId === acc.id);
  const botState = (snapshot.accountBotStates || []).find((b) => b.accountId === acc.id)?.status || "idle";
  const statusCls = pageErr
    ? "err"
    : acc.authState === "logged_out"
      ? "err"
      : botState === "needs_auth"
        ? "warn pulse"
        : botState === "working"
          ? "working pulse"
          : acc.authState === "authenticated"
            ? "ok"
            : "warn";
  const expiry = formatRemainingExpiry(acc.cookieExpiresAtMs, acc.cookieSessionOnly);
  const initial = (acc.alias || "M").slice(0, 1).toUpperCase();
  const grad = avatarGradientFor(acc.id || acc.alias);

  // Catatan: "正在同步额度…" adalah penanda internal dari sisi Rust yang
  // dibandingkan persis di bawah — bukan teks tampilan, jangan diterjemahkan.
  let quotaHtml = "";
  if (acc.quotaDetail) {
    const d = acc.quotaDetail;
    const pct = d.planUsedPercent ?? 0;
    const fillCls = pct >= 95 ? "danger" : pct >= 80 ? "warn" : "";
    const extraPct = typeof d.extraUsedPercent === "number" ? d.extraUsedPercent : null;
    const extraFillCls = extraPct !== null ? (extraPct >= 95 ? "danger" : extraPct >= 80 ? "warn" : "") : "";
    quotaHtml = `
      <div class="quota-box">
        <div class="quota-row">
          <span>${esc(d.planLabel)}</span>
          <strong>${esc(d.planValue)}</strong>
        </div>
        ${
          typeof d.planUsedPercent === "number"
            ? `<div class="quota-bar"><div class="quota-fill ${fillCls}" style="width:${pct}%"></div></div>`
            : ""
        }
        ${d.planSubtext ? `<div class="quota-row"><span style="color:var(--text-muted)">${esc(d.planSubtext)}</span></div>` : ""}
        ${
          d.extraLabel
            ? `<div class="quota-row" style="margin-top:2px;padding-top:4px;border-top:1px dashed var(--border)">
                <span>${esc(d.extraLabel)}</span>
                <strong>${esc(d.extraValue || "")}</strong>
              </div>
              ${extraPct !== null ? `<div class="quota-bar"><div class="quota-fill ${extraFillCls}" style="width:${extraPct}%"></div></div>` : ""}`
            : ""
        }
      </div>
    `;
  } else if (acc.quotaText && acc.quotaText !== "正在同步额度…") {
    quotaHtml = `<div class="quota-box"><div class="quota-row"><span>Kuota</span><strong>${esc(acc.quotaText)}</strong></div></div>`;
  } else if (isSyncing && acc.authState !== "logged_out") {
    quotaHtml = `<div class="quota-box"><div class="quota-row"><span style="color:var(--text-muted)">Menyinkronkan kuota dan status…</span></div><div class="quota-bar"><div class="quota-fill syncing" style="width:45%"></div></div></div>`;
  }

  // Only the currently active account is expanded; prewarmed background accounts stay cleanly collapsed
  const isExpanded = isActive;
  const subText =
    acc.email ||
    acc.note ||
    (acc.authState === "authenticated"
      ? isSyncing
        ? "Sudah login · Menyinkronkan email dan kuota…"
        : "Sudah login (klik ikon email buat mengenali)"
      : "Menunggu login");

  if (!isExpanded) {
    let compactBarPct: number | null = null;
    let compactBarCls = "";
    let compactQuotaLabel = "";
    if (acc.authState === "logged_out") {
      compactQuotaLabel = "Belum login";
    } else if (pageErr) {
      compactQuotaLabel = "Status error";
    } else if (acc.quotaDetail) {
      const d = acc.quotaDetail;
      const pPct = typeof d.planUsedPercent === "number" ? d.planUsedPercent : null;
      const ePct = typeof d.extraUsedPercent === "number" ? d.extraUsedPercent : null;
      if (pPct !== null && pPct >= 100 && ePct !== null) {
        compactBarPct = ePct;
        compactBarCls = ePct >= 95 ? "danger" : ePct >= 80 ? "warn" : "";
        compactQuotaLabel = `Dasar penuh · Ekstra ${ePct}%`;
      } else if (pPct !== null) {
        compactBarPct = pPct;
        compactBarCls = pPct >= 95 ? "danger" : pPct >= 80 ? "warn" : "";
        compactQuotaLabel = `${d.planLabel} ${pPct}%`;
      } else {
        compactQuotaLabel = d.planValue || d.planLabel;
      }
    } else if (isSyncing) {
      compactQuotaLabel = "Menyinkronkan kuota…";
    } else if (acc.quotaText && acc.quotaText !== "正在同步额度…") {
      compactQuotaLabel = acc.quotaText;
    } else {
      compactQuotaLabel = acc.email || "Klik buat ganti akun";
    }

    const compactExpiry =
      acc.authState !== "logged_out"
        ? expiry.text.replace(/^Sisa\s*/, "").replace(/^剩余\s*/, "").replace(/ remaining$/, "")
        : "Belum login";

    const needsAuth = botState === "needs_auth";
    const compactTitle = `${acc.email || acc.alias}${needsAuth ? " · Menunggu konfirmasi / persetujuan — klik buat menangani" : isWarm ? " · Sudah dipanaskan di latar — klik buat ganti sekejap" : ""}`;
    const warmPill =
      needsAuth
        ? `<span class="compact-warm-pill warn pulse-badge">Menunggu konfirmasi</span>`
        : botState === "working"
          ? `<span class="compact-warm-pill working">Lagi kerja</span>`
          : isWarm
            ? `<span class="compact-warm-pill" title="Sudah dipanaskan di latar — klik buat ganti sekejap">Ganti sekejap</span>`
            : "";
    const pinBadge = acc.pinned ? `<span class="acc-pin-badge" title="Disematkan">${ICO.pin}</span>` : "";
    const tagPills =
      acc.tags && acc.tags.length > 0
        ? `<div class="acc-tag-row compact">${acc.tags.slice(0, 3).map((t) => `<span class="acc-tag-pill">${esc(t)}</span>`).join("")}</div>`
        : "";

    return `
      <div class="acc-card compact ${isWarm ? "warm-ready" : ""} ${acc.pinned ? "pinned" : ""} ${needsAuth ? "needs-auth" : ""}" data-select-account="${esc(acc.id)}" draggable="true" title="${esc(compactTitle)}">
        <div class="acc-head">
          <div class="acc-avatar-wrap">
            <div class="acc-avatar compact ${acc.avatarUrl ? "has-photo" : ""}" style="${acc.avatarUrl ? "" : `background:${grad}`}">
              ${acc.avatarUrl ? `<img src="${esc(acc.avatarUrl)}" alt="" draggable="false" />` : esc(initial)}
            </div>
            <span class="acc-status-ring ${statusCls}"></span>
          </div>
          <div class="acc-main">
            <div class="acc-name-row">
              ${pinBadge}
              <span class="acc-name">${esc(acc.alias)}</span>
              ${warmPill}
              <span class="compact-expiry ${expiry.tone}">${esc(compactExpiry)}</span>
              ${idx < 9 ? `<span class="kbd">⌘${idx + 1}</span>` : ""}
            </div>
            ${
              needsAuth
                ? `<div class="compact-auth-hint">Menunggu konfirmasi / persetujuan · Klik buat menangani</div>`
                : `<div class="compact-quota-row">
                    ${
                      isSyncing && compactBarPct === null
                        ? `<div class="quota-bar compact"><div class="quota-fill syncing" style="width:45%"></div></div>`
                        : compactBarPct !== null
                          ? `<div class="quota-bar compact"><div class="quota-fill ${compactBarCls}" style="width:${compactBarPct}%"></div></div>`
                          : ""
                    }
                    <span class="compact-quota-text ${pageErr || acc.authState === "logged_out" ? "danger" : ""}">${esc(compactQuotaLabel)}</span>
                  </div>`
            }
            ${tagPills}
          </div>
          <div class="compact-hover-ops" data-stop-prop="1">
            <button class="icon-op ${acc.pinned ? "active" : ""}" data-pin-account="${esc(acc.id)}" title="${acc.pinned ? "Lepas sematan akun" : "Sematkan akun"}">${ICO.pin}</button>
            <button class="icon-op" data-edit-account="${esc(acc.id)}" title="Atur akun">${ICO.sliders}</button>
            <button class="icon-op danger" data-delete-account="${esc(acc.id)}" title="Hapus akun">${ICO.trash}</button>
          </div>
        </div>
      </div>
    `;
  }

  return `
    <div class="acc-card ${isActive ? "active" : ""} ${acc.pinned ? "pinned" : ""} ${botState === "needs_auth" ? "needs-auth" : ""}" data-select-account="${esc(acc.id)}" draggable="true">
      <div class="acc-head">
        <div class="acc-avatar-wrap">
          <div class="acc-avatar ${acc.avatarUrl ? "has-photo" : ""}" style="${acc.avatarUrl ? "" : `background:${grad}`}">
            ${acc.avatarUrl ? `<img src="${esc(acc.avatarUrl)}" alt="" draggable="false" />` : esc(initial)}
          </div>
          <span class="acc-status-ring ${statusCls}" title="${esc(pageErr?.message || (botState === "working" ? "Bot Muse lagi kerja" : botState === "needs_auth" ? "Menunggu izin" : acc.authState === "authenticated" ? "Sudah login" : acc.authState === "logged_out" ? "Belum login" : "Status belum diketahui"))}"></span>
        </div>
        <div class="acc-main">
          <div class="acc-name-row">
            ${acc.pinned ? `<span class="acc-pin-badge" title="Disematkan">${ICO.pin}</span>` : ""}
            <span class="acc-name">${esc(acc.alias)}</span>
            ${idx < 9 ? `<span class="kbd">⌘${idx + 1}</span>` : ""}
          </div>
          <div class="acc-sub">${esc(subText)}</div>
        </div>
      </div>

      ${pageErr ? `<div class="msg-err">${esc(pageErr.message)}</div>` : ""}
      ${quotaHtml}

      <div class="acc-meta-row">
        ${acc.authState !== "logged_out" ? `<span class="badge ${expiry.tone}">${esc(expiry.text)}</span>` : `<span class="badge danger">Belum login</span>`}
        ${acc.vpnCountry ? `<span class="badge ok" title="VPN khusus akun ini (${vpnProvider(acc.vpnCountry)})">🌐 VPN ${esc(vpnLabel(acc.vpnCountry))}</span>` : acc.proxyUrl ? `<span class="badge muted" title="${esc(acc.proxyUrl)}">Proxy khusus</span>` : ""}
        ${botState === "working" ? `<span class="badge">Lagi kerja</span>` : botState === "needs_auth" ? `<span class="badge warn">Menunggu izin</span>` : isWarm ? `<span class="badge ok">Aktif</span>` : ""}
        ${isSyncing ? `<span class="badge muted">Menyinkronkan…</span>` : ""}
        ${(acc.tags || []).map((t) => `<span class="acc-tag-pill">${esc(t)}</span>`).join("")}
      </div>

      <div class="acc-ops" data-stop-prop="1">
        <button class="btn xs ghost" data-edit-account="${esc(acc.id)}" title="Pengaturan akun / Label / Proxy / Cookie">${ICO.sliders} Atur</button>
        <label class="vpn-per-akun" title="VPN khusus akun ini saja (Psiphon/Proton), akun lain tidak ikut berubah. Proton memakai file proton-&lt;kode&gt;.conf milikmu di folder data aplikasi.">
          <span>🌐 VPN</span>
          <select class="select vpn-select" data-vpn-account="${esc(acc.id)}">
            <option value="" ${!acc.vpnCountry ? "selected" : ""}>Mati</option>
            <optgroup label="Psiphon">
              ${VPN_PSIPHON.map(([k, n]) => `<option value="${k}" ${acc.vpnCountry === k ? "selected" : ""}>${n}</option>`).join("")}
            </optgroup>
            <optgroup label="Proton (config sendiri)">
              ${VPN_PROTON.map(([k, n]) => `<option value="${k}" ${acc.vpnCountry === k ? "selected" : ""}>${n}</option>`).join("")}
            </optgroup>
          </select>
        </label>
        <div class="acc-icon-ops">
          <button class="icon-op ${acc.pinned ? "active" : ""}" data-pin-account="${esc(acc.id)}" title="${acc.pinned ? "Lepas sematan akun" : "Sematkan akun"}">${ICO.pin}</button>
          <button class="icon-op" data-copy-cookie="${esc(acc.id)}" title="Salin Cookie (Netscape)">${ICO.cookie}</button>
          <button class="icon-op" data-meta-center="${esc(acc.id)}" title="Buka Pusat Akun Meta buat mengenali email">${ICO.mail}</button>
          <button class="icon-op" data-clear-account="${esc(acc.id)}" title="Bersihkan wadah akun dan login lagi">${ICO.logout}</button>
          <button class="icon-op danger" data-delete-account="${esc(acc.id)}" title="Hapus akun">${ICO.trash}</button>
        </div>
      </div>
    </div>
  `;
}

const GITHUB_REPO_URL = "https://github.com/lucaisgrowing/muse-switcher";
const GITHUB_ISSUE_URL = "https://github.com/lucaisgrowing/muse-switcher/issues/new";

function renderSidebarCommunityBanner(): string {
  return `
    <div class="gh-dock">
      <button class="gh-dock-btn star" data-open-url="${GITHUB_REPO_URL}" title="Suka? Kasih bintang di GitHub">
        <span class="gh-dock-ico">${ICO.github}</span>
        <span>Bintang</span>
      </button>
      <span class="gh-dock-sep"></span>
      <button class="gh-dock-btn issue" data-open-url="${GITHUB_ISSUE_URL}" title="Mau fitur lain? Buat laporan">
        <span class="gh-dock-ico">${ICO.messageCircle}</span>
        <span>Buat laporan</span>
      </button>
    </div>
  `;
}

function isWinPlatform(): boolean {
  return snapshot?.platform === "win32";
}

function modKeyLabel(): string {
  return isWinPlatform() ? "Ctrl+" : "⌘";
}

function revealInFolderLabel(): string {
  return isWinPlatform() ? "Tampilkan di Explorer" : "Tampilkan di Finder";
}

function renderSidebar(): string {
  if (!snapshot || !sectionHasSidebar(snapshot.activeSection)) return "";

  const showSnapshotNotice = snapshot.notice && snapshot.notice !== dismissedSnapshotNotice;
  const noticeHtml = localToast
    ? `<div class="notice-bar ${localToast.isError ? "error" : ""}">
        <span class="notice-bar-text">${esc(localToast.text)}</span>
        <button class="notice-bar-close" id="btn-dismiss-notice" title="Tutup">${ICO.close}</button>
      </div>`
    : showSnapshotNotice
      ? `<div class="notice-bar">
          <span class="notice-bar-text">${esc(snapshot.notice!)}</span>
          <button class="notice-bar-close" id="btn-dismiss-notice" title="Tutup">${ICO.close}</button>
        </div>`
      : "";

  const collapsedCls = sidebarCollapsed ? "collapsed" : "";

  if (snapshot.activeSection === "accounts" || snapshot.activeSection === "dashboard") {
    const q = accountSearch.trim().toLowerCase();
    const allTags = Array.from(
      new Set(snapshot.accounts.flatMap((a) => a.tags || []).map((t) => t.trim()).filter(Boolean))
    );
    if (selectedAccountTag && !allTags.includes(selectedAccountTag)) {
      selectedAccountTag = "";
    }
    const filtered = snapshot.accounts
      .map((acc, idx) => ({ acc, idx }))
      .filter(({ acc }) => {
        if (selectedAccountTag && !(acc.tags || []).includes(selectedAccountTag)) return false;
        if (!q) return true;
        return (
          acc.alias.toLowerCase().includes(q) ||
          (acc.email || "").toLowerCase().includes(q) ||
          (acc.note || "").toLowerCase().includes(q) ||
          (acc.tags || []).some((t) => t.toLowerCase().includes(q))
        );
      })
      .sort((a, b) => Number(Boolean(b.acc.pinned)) - Number(Boolean(a.acc.pinned)) || a.idx - b.idx);

    const tagBarHtml =
      allTags.length > 0
        ? `<div class="tag-filter-row">
            <button class="tag-chip ${selectedAccountTag === "" ? "active" : ""}" data-filter-tag="">Semua</button>
            ${allTags.map((t) => `<button class="tag-chip ${selectedAccountTag === t ? "active" : ""}" data-filter-tag="${esc(t)}">${esc(t)}</button>`).join("")}
          </div>`
        : "";

    const cards =
      snapshot.accounts.length === 0
        ? `<div class="hint-text" style="padding:18px 8px;text-align:center">Belum ada akun Muse.<br/>Klik “Tambah Akun” di kanan atas buat mulai.</div>`
        : filtered.length === 0
          ? `<div class="hint-text" style="padding:16px 8px;text-align:center">Tidak ada akun yang cocok.</div>`
          : filtered.map(({ acc, idx }) => renderAccountCard(acc, idx)).join("");

    const bgPendingAuth = snapshot.accounts.filter(
      (a) =>
        a.id !== snapshot!.activeAccountId &&
        (snapshot!.accountBotStates || []).some((b) => b.accountId === a.id && b.status === "needs_auth")
    );
    const pendingAuthBanner =
      bgPendingAuth.length > 0
        ? `<button class="auth-alert-banner" data-select-account="${esc(bgPendingAuth[0].id)}" title="Klik buat pindah ke akun ini dan menangani konfirmasinya">
            <span class="auth-alert-dot"></span>
            <span class="auth-alert-text">${
              bgPendingAuth.length === 1
                ? `“${esc(bgPendingAuth[0].alias)}” menunggu konfirmasi / persetujuan`
                : `${bgPendingAuth.length} akun menunggu konfirmasi: ${bgPendingAuth.slice(0, 2).map((a) => esc(a.alias)).join(", ")}`
            }</span>
            <span class="auth-alert-go">Buka →</span>
          </button>`
        : "";

    return `
      <aside class="sidebar ${collapsedCls}">
        <button class="sidebar-nav-item ${snapshot.activeSection === "dashboard" ? "active" : ""}" data-nav="dashboard">
          <span class="sidebar-nav-left">${ICO.home}<span>Beranda</span></span>
        </button>
        <div class="sidebar-top">
          <div class="search-box">
            <span class="search-box-ico">${ICO.search}</span>
            <input class="search-input" id="account-search-input" placeholder="Saring akun / email / label…" value="${esc(accountSearch)}" />
          </div>
          <button class="icon-op" id="btn-refresh-all" title="Segarkan kuota semua akun">${ICO.refresh}</button>
        </div>
        ${tagBarHtml}
        ${pendingAuthBanner}
        ${noticeHtml}
        <div class="sidebar-body">${cards}</div>
        ${renderSidebarDownloadPill()}
        ${renderSidebarCommunityBanner()}
        <div class="sidebar-foot">
          <span>${snapshot.accounts.length} akun · ${snapshot.warmAccountIds.length} siap sekejap</span>
          <span class="kbd">${modKeyLabel()}1-9 buat ganti akun</span>
        </div>
      </aside>
    `;
  }

  if (snapshot.activeSection === "groups") {
    const groupCards =
      snapshot.groupChats.length === 0
        ? `<div class="hint-text" style="padding:18px 8px;text-align:center">Belum ada grup chat.<br/>Masukkan beberapa akun Muse atau agen eksternal ke satu grup chat buat kerja sama.</div>`
        : snapshot.groupChats
            .map((g) => {
              const active = snapshot!.activeGroupId === g.id;
              const modeLabel =
                g.workflowMode === "review"
                  ? "Alur tinjauan"
                  : g.workflowMode === "a2a_relay"
                    ? "Serah terima A2A"
                    : "Paralel";
              return `
                <div class="acc-card ${active ? "active" : ""}" data-select-group="${esc(g.id)}">
                  <div class="acc-name-row">
                    <span class="acc-name">${esc(g.name)}</span>
                    <span class="badge">${modeLabel}</span>
                    <span class="badge muted">${g.members.length} anggota</span>
                  </div>
                  <div class="acc-sub">${g.messages.length} pesan · ${g.sharedSkills.filter((s) => s.enabled).length} skill aktif</div>
                  <div class="acc-ops" data-stop-prop="1">
                    <button class="btn xs ghost" data-edit-group="${esc(g.id)}">${ICO.edit} Anggota</button>
                    <div class="spacer"></div>
                    <button class="icon-op danger" data-delete-group="${esc(g.id)}" title="Hapus grup chat">${ICO.trash}</button>
                  </div>
                </div>
              `;
            })
            .join("");

    return `
      <aside class="sidebar ${collapsedCls}">
        <div class="sidebar-section-head">
          <span class="sidebar-section-title">Daftar grup chat</span>
          <button class="btn xs" id="btn-manage-ext">${ICO.terminal} API/CLI (${snapshot.externalAgents.length})</button>
        </div>
        ${noticeHtml}
        <div class="sidebar-body">${groupCards}</div>
        ${renderSidebarDownloadPill()}
        <div class="sidebar-foot">
          <span>${snapshot.groupChats.length} grup chat · ${snapshot.externalAgents.length} anggota eksternal</span>
        </div>
      </aside>
    `;
  }

  // skills_plugins
  const enabledSkills = snapshot.skills.filter((s) => s.enabled).length;
  const enabledPlugins = snapshot.plugins.filter((p) => p.enabled).length;
  return `
    <aside class="sidebar ${collapsedCls}">
      <div class="sidebar-section-head">
        <span class="sidebar-section-title">Kategori ekstensi</span>
      </div>
      ${noticeHtml}
      <div class="sidebar-body">
        <button class="sidebar-nav-item ${skillsTab === "skills" ? "active" : ""}" data-sp-tab="skills">
          <span class="sidebar-nav-left">${ICO.book}<span>Pustaka Skill</span></span>
          <span class="badge muted">${enabledSkills}/${snapshot.skills.length}</span>
        </button>
        <button class="sidebar-nav-item ${skillsTab === "plugins" ? "active" : ""}" data-sp-tab="plugins">
          <span class="sidebar-nav-left">${ICO.puzzle}<span>Pengelola plugin Muse</span></span>
          <span class="badge muted">${enabledPlugins}/${snapshot.plugins.length}</span>
        </button>
        <div class="divider-h"></div>
        <span class="sidebar-section-title" style="padding:2px 4px">Aksi cepat</span>
        <button class="btn sm" id="btn-new-skill" style="justify-content:flex-start">${ICO.plus} Skill khusus baru</button>
        <button class="btn sm" id="btn-import-skill-md" style="justify-content:flex-start">${ICO.fileText} Impor file SKILL.md</button>
        <button class="btn sm" id="btn-scan-skill-dir" style="justify-content:flex-start">${ICO.folder} Pindai folder Skill lokal</button>
        <button class="btn sm" id="btn-install-plugin" style="justify-content:flex-start">${ICO.zap} Pasang plugin khusus JSON</button>
        <button class="btn sm" id="btn-import-plugin-file" style="justify-content:flex-start">${ICO.upload} Impor plugin dari file</button>
        <div class="panel-card" style="margin-top:auto;padding:12px">
          <div class="panel-card-title" style="font-size:12px">${ICO.sparkles} Tips</div>
          <div class="hint-text">
            • Ketik <code>/slug</code> di kotak input Muse buat memunculkan pelengkap cepat Skill.<br/>
            • Plugin mendukung persetujuan otomatis, ekspor Markdown, suntik CSS, dan webhook.
          </div>
        </div>
      </div>
    </aside>
  `;
}

// ------------------------------------------------------------------ Stages

function renderDashboardStage(): string {
  if (!snapshot) return `<main class="stage"></main>`;
  if (snapshot.accounts.length === 0) {
    return `
      <main class="stage dotted">
        <div class="atelier-empty">
          <div class="atelier-card">
            <div class="atelier-left">
              <div class="atelier-emblem">${BRAND_LOGO_SVG}</div>
              <div class="atelier-kicker">NUSANTARA SWITCHER</div>
              <h2>Semua akunmu,<br/>sekali lihat</h2>
              <p>Tambahkan akun Muse pertamamu buat melihat kuota, status sesi, dan sinkron terakhirnya di sini — lalu buka sekali klik.</p>
              <div class="atelier-actions">
                <button class="btn primary" id="btn-empty-add">${ICO.plus} Login atau impor akun Muse</button>
              </div>
            </div>
          </div>
        </div>
      </main>
    `;
  }

  const cards = snapshot.accounts
    .map((acc) => {
      const q = evaluateAccountQuota(acc);
      const expiry = formatRemainingExpiry(acc.cookieExpiresAtMs, acc.cookieSessionOnly);
      const sessionLabel =
        acc.authState === "logged_out"
          ? "Belum login"
          : acc.authState === "authenticated"
            ? `Sudah login · ${expiry.text}`
            : `Sesi: ${expiry.text}`;
      const sessionBadgeCls = acc.authState === "logged_out" ? "danger" : q.depleted ? "danger" : q.effectiveUsedPercent >= 80 ? "warn" : "ok";

      let quotaHtml = "";
      if (acc.quotaDetail) {
        const d = acc.quotaDetail;
        const pPct = typeof d.planUsedPercent === "number" ? d.planUsedPercent : null;
        const pCls = pPct !== null && pPct >= 95 ? "danger" : pPct !== null && pPct >= 80 ? "warn" : "";
        quotaHtml = `
          <div class="dash-row"><span class="dash-muted">Kuota · </span>${esc(d.planLabel)}${pPct !== null ? ` · ${pPct}% terpakai` : ""}${d.planValue ? ` (${esc(d.planValue)})` : ""}</div>
          ${pPct !== null ? `<div class="dash-quota-bar"><div class="dash-quota-fill ${pCls}" style="width:${Math.min(100, pPct)}%"></div></div>` : ""}
          ${d.extraLabel ? `<div class="dash-row"><span class="dash-muted">Ekstra · </span>${esc(d.extraLabel)}${typeof d.extraUsedPercent === "number" ? ` · ${d.extraUsedPercent}% terpakai` : ""}${d.extraValue ? ` (${esc(d.extraValue)})` : ""}</div>` : ""}`;
      } else if (acc.quotaText && acc.quotaText !== "正在同步额度…") {
        quotaHtml = `<div class="dash-row"><span class="dash-muted">Kuota · </span>${esc(acc.quotaText)}</div>`;
      } else {
        quotaHtml = `<div class="dash-row"><span class="dash-muted">Kuota · </span>Menyinkronkan kuota…</div>`;
      }

      const lastSynced = acc.lastSyncedAtMs
        ? new Date(acc.lastSyncedAtMs).toLocaleString("id-ID")
        : "Belum pernah sinkron";

      return `
        <div class="dash-card">
          <div class="dash-card-head">
            <div class="dash-card-name">${esc(acc.alias)}${acc.email ? ` <span class="dash-muted">· ${esc(acc.email)}</span>` : ""}</div>
            <span class="badge ${sessionBadgeCls}">${esc(sessionLabel)}</span>
          </div>
          ${quotaHtml}
          <div class="dash-row"><span class="dash-muted">Sinkron terakhir · </span>${esc(lastSynced)}</div>
          <div class="dash-actions">
            <button class="btn primary sm" data-dash-open="${esc(acc.id)}">Buka akun</button>
            <button class="btn sm" data-dash-usage="${esc(acc.id)}">Lihat pemakaian</button>
          </div>
        </div>`;
    })
    .join("");

  return `
    <main class="stage">
      <div class="stage-body">
        <div class="centered-canvas" style="max-width:1020px">
          <div class="dash-head"><h2>Beranda</h2></div>
          <p class="dash-sub">${snapshot.accounts.length} akun · ${snapshot.warmAccountIds.length} siap sekejap · klik tombol di kartu buat membukanya</p>
          <div class="dash-grid">${cards}</div>
        </div>
      </div>
    </main>
  `;
}

function renderAccountsStage(): string {
  const acc = getActiveAccount();
  if (!acc || !snapshot) {
    return `
      <main class="stage dotted">
        <div class="atelier-empty">
          <div class="atelier-card">
            <div class="atelier-left">
              <div class="atelier-emblem">${BRAND_LOGO_SVG}</div>
              <div class="atelier-kicker">NUSANTARA SWITCHER</div>
              <h2>Jalankan banyak akun Muse<br/>sekaligus, dari satu desktop</h2>
              <p>Tidak perlu pindai QR berulang di browser atau cookie bocor antar akun. Tiap akun Meta Muse punya wadah, proxy, dan deteksi kuota sendiri — plus grup chat multi-akun dan ekstensi SKILL.md.</p>
              <div class="atelier-actions">
                <button class="btn primary" id="btn-empty-add">${ICO.plus} Login atau impor akun Muse</button>
                <button class="btn" id="btn-empty-legacy">${ICO.upload} Pindahkan cadangan ekstensi lama</button>
              </div>
              <div class="hint-text" style="margin-top:4px;display:flex;align-items:center;gap:6px;flex-wrap:wrap">
                <span>Versi sekarang v${esc(snapshot?.appVersion || "1.7.5")}</span>
                <span>·</span>
                <button class="btn xs ghost" id="btn-empty-check-update" style="padding:1px 6px">Cek pembaruan</button>
                <span>·</span>
                <button class="btn xs ghost" data-open-url="${GITHUB_REPO_URL}" title="Suka? Kasih bintang di GitHub" style="padding:1px 6px">${ICO.github} Bintang</button>
                <button class="btn xs ghost" data-open-url="${GITHUB_ISSUE_URL}" title="Mau fitur lain? Buat laporan" style="padding:1px 6px">${ICO.messageCircle} Masukan</button>
              </div>
            </div>
            <div class="atelier-right">
              <div class="atelier-steps">
                <div class="atelier-step">
                  <div class="step-num">01</div>
                  <div>
                    <strong>Wadah akun terpisah</strong>
                    <span>Tiap akun punya penyimpanan web, cookie, proxy, dan zona waktu sendiri — ganti akun sekejap tanpa muat ulang dan tanpa bocor antar akun.</span>
                  </div>
                </div>
                <div class="atelier-step">
                  <div class="step-num">02</div>
                  <div>
                    <strong>Grup chat multi-akun</strong>
                    <span>Masukkan beberapa akun Muse dan agen API/CLI eksternal ke satu grup chat, dengan diskusi paralel, alur tinjauan, dan pilihan akun pintar berdasarkan kuota.</span>
                  </div>
                </div>
                <div class="atelier-step">
                  <div class="step-num">03</div>
                  <div>
                    <strong>Alur kerja Skill & plugin</strong>
                    <span>Cocok dengan SKILL.md standar, pelengkap skill /slash di halaman, persetujuan izin alat otomatis, dan ekspor percakapan sekali klik.</span>
                  </div>
                </div>
              </div>
              <div class="atelier-shortcuts">
                <span>Pintasan:</span>
                <span class="kbd" style="margin-left:0">⌘1–9 ganti akun</span>
                <span class="kbd" style="margin-left:0">⌘[ / ] akun sebelum / sesudah</span>
                <span class="kbd" style="margin-left:0">⌘\\ sidebar</span>
              </div>
            </div>
          </div>
        </div>
      </main>
    `;
  }

  const enabledSkills = snapshot.skills.filter((s) => s.enabled && s.scope !== "group_chat");
  const skillOptions = enabledSkills
    .map((s) => `<option value="${esc(s.id)}">/${esc(s.slug)} · ${esc(s.name)}</option>`)
    .join("");
  const grad = avatarGradientFor(acc.id || acc.alias);
  const initial = (acc.alias || "M").slice(0, 1).toUpperCase();
  const hasMultipleAccounts = snapshot.accounts.length > 1;
  const planPct = acc.quotaDetail?.planUsedPercent ?? null;
  const isQuotaTight = planPct !== null && planPct >= 90;
  const quickPrompts = snapshot.quickPrompts || [];

  return `
    <main class="stage">
      <div class="subbar">
        <div class="nav-icon-group">
          <button class="icon-op" id="btn-muse-back" title="Kembali">${ICO.arrowLeft}</button>
          <button class="icon-op" id="btn-muse-forward" title="Maju">${ICO.arrowRight}</button>
          <button class="icon-op" id="btn-muse-home" title="Chat baru / Kembali ke beranda Muse">${ICO.home}</button>
        </div>
        <div class="acc-avatar ${acc.avatarUrl ? "has-photo" : ""}" style="width:22px;height:22px;border-radius:6px;font-size:10.5px;${acc.avatarUrl ? "" : `background:${grad}`}">
          ${acc.avatarUrl ? `<img src="${esc(acc.avatarUrl)}" alt="" draggable="false" />` : esc(initial)}
        </div>
        <span class="subbar-title">${esc(acc.alias)}</span>
        ${acc.proxyUrl ? `<span class="badge muted">${esc(acc.proxyUrl)}</span>` : ""}
        <div class="spacer"></div>
        ${
          hasMultipleAccounts
            ? `<button class="btn sm ${isQuotaTight ? "warn-soft" : ""}" id="btn-switch-best-quota" title="Otomatis pindah ke akun dengan sisa kuota terbanyak">${ICO.zap} ${isQuotaTight ? "Kuota hampir penuh · Pindah ke akun yang lebih lega" : "Akun paling lega"}</button>
               <button class="btn sm" id="btn-continue-best" title="Ambil konteks chat sekarang dan lanjutkan di akun dengan kuota terbanyak">${ICO.cornerUpRight} Lanjut chat</button>`
            : ""
        }
        <button class="btn sm" id="btn-open-spaces" title="Buka Muse Spaces">${ICO.layout} Spaces</button>
        <button class="btn sm" id="btn-export-md" title="Ekspor chat Muse sekarang sebagai Markdown">${ICO.download} Ekspor</button>
        <button class="btn sm" id="btn-refresh-cur-quota" title="Sinkronkan kuota akun sekarang">${ICO.zap} Kuota</button>
        <button class="icon-op" id="btn-muse-copy-url" title="Salin tautan halaman sekarang">${ICO.link}</button>
        <button class="icon-op" id="btn-reload-muse" title="Segarkan halaman sekarang">${ICO.refresh}</button>
      </div>
      <div class="prompt-bar">
        <span class="prompt-bar-label">${ICO.sparkles} Prompt cepat</span>
        <div class="prompt-pills">
          ${quickPrompts
            .map(
              (qp) =>
                `<button class="prompt-pill" data-run-prompt="${esc(qp.id)}" title="${esc(qp.content)}(Klik buat menyisipkan, Shift+Klik buat kirim langsung)">${esc(qp.label)}</button>`
            )
            .join("")}
          <button class="prompt-pill manage" id="btn-manage-prompts" title="Kelola prompt cepat khusus">${ICO.plus} Kelola</button>
        </div>
        <select class="select prompt-skill-select" id="quick-inject-skill">
          <option value="">Suntik Skill cepat…</option>
          ${skillOptions}
        </select>
      </div>
      <div class="stage-empty-simple" style="opacity:0.42;pointer-events:none">
        <p>Memuat wadah sesi Muse khusus buat “${esc(acc.alias)}”…</p>
      </div>
    </main>
  `;
}

function renderGroupStage(): string {
  const g = getActiveGroup();
  if (!g || !snapshot) {
    return `
      <main class="stage dotted">
        <div class="stage-empty-simple">
          <div style="width:54px;height:54px;border-radius:16px;background:var(--primary-soft);color:var(--primary);display:flex;align-items:center;justify-content:center">${ICO.groups}</div>
          <h2 style="font-size:19px;font-weight:750;color:var(--text-main)">Buat grup chat Muse multi-akun</h2>
          <p style="max-width:440px;line-height:1.6">Masukkan beberapa akun Muse terpisah dan agen API yang cocok dengan OpenAI / CLI lokal ke satu grup chat, dengan diskusi paralel, alur tinjauan, serah terima A2A, dan pilihan akun otomatis berdasarkan kuota.</p>
          <button class="btn primary" id="btn-empty-group">${ICO.plus} Buat grup chat</button>
        </div>
      </main>
    `;
  }

  const membersList = g.members.map((m) => ({ key: m, name: resolveMemberName(m) }));
  const isAllSelected = selectedGroupTargets.length === 0 && selectedAutoChannels.length === 0;
  const hasMuseMember = g.members.some((m) => m.kind === "muse");

  const messagesHtml =
    g.messages.length === 0
      ? `<div class="stage-empty-simple"><p>Tulis pertanyaan di bawah. Sebut anggota tertentu, pakai “@Muse pilih otomatis” biar diarahkan berdasarkan sisa kuota, atau kirim ke semua anggota.</p></div>`
      : g.messages
          .map((msg) => {
            const statusText =
              msg.status === "queued"
                ? "Antre…"
                : msg.status === "sending"
                  ? "Mengirim…"
                  : msg.status === "streaming"
                    ? "Membuat jawaban…"
                    : msg.status === "needs_auth"
                      ? "Menunggu izin"
                      : msg.status === "error"
                        ? "Gagal"
                        : "";
            return `
              <div class="msg-card ${msg.role}">
                <div class="msg-head">
                  <span>${esc(msg.senderName)}</span>
                  ${msg.stageLabel ? `<span class="badge">${esc(msg.stageLabel)}</span>` : ""}
                  ${msg.autoRoutedChannel ? `<span class="badge ok">Dipilih otomatis: ${esc(msg.autoRoutedChannel)}</span>` : ""}
                  ${statusText ? `<span class="badge ${msg.status === "error" || msg.status === "needs_auth" ? "danger" : "warn"}">${statusText}</span>` : ""}
                </div>
                <div class="msg-body">${esc(msg.content || (msg.status === "streaming" ? "Menunggu balasan…" : ""))}</div>
                ${msg.error ? `<div class="msg-err">${esc(msg.error)}</div>` : ""}
                ${
                  msg.role === "assistant"
                    ? `<div class="msg-foot">
                        ${msg.content ? `<button class="btn xs ghost" data-pin-msg="${esc(msg.id)}">${ICO.pin} Simpan konteks</button>` : ""}
                        ${
                          msg.status === "error" || msg.status === "needs_auth"
                            ? `<button class="btn xs" data-retry-msg="${esc(msg.id)}">${ICO.refresh} Coba lagi</button>`
                            : ""
                        }
                      </div>`
                    : ""
                }
              </div>
            `;
          })
          .join("");

  return `
    <main class="stage">
      <div class="group-wrap">
        <div class="subbar">
          <span class="subbar-title">${esc(g.name)}</span>
          <span class="badge muted">${g.members.length} anggota</span>
          <div class="spacer"></div>
          <button class="btn sm" id="btn-group-knowledge">${ICO.book} Pengetahuan & skill (${g.sharedSkills.filter((s) => s.enabled).length})</button>
          <button class="btn sm" id="btn-group-pin-round">${ICO.pin} Simpan ronde ini</button>
          <button class="btn sm" id="btn-group-new-topic">${ICO.sparkles} Topik baru</button>
        </div>

        <div class="workflow-bar">
          <span style="color:var(--text-sub);font-weight:550">Mode kerja sama</span>
          <div class="seg-group">
            <button class="seg-btn ${g.workflowMode === "parallel" ? "active" : ""}" data-wf-mode="parallel">Paralel</button>
            <button class="seg-btn ${g.workflowMode === "review" ? "active" : ""}" data-wf-mode="review">Alur tinjauan</button>
            <button class="seg-btn ${g.workflowMode === "a2a_relay" ? "active" : ""}" data-wf-mode="a2a_relay">Serah terima A2A</button>
          </div>
          ${
            g.workflowMode === "a2a_relay"
              ? `<span style="color:var(--text-sub)">Batas serah terima</span>
                 <div class="seg-group">
                   ${[1, 2, 3]
                     .map(
                       (h) =>
                         `<button class="seg-btn ${g.maxRelayHops === h ? "active" : ""}" data-wf-hops="${h}">${h} kali</button>`
                     )
                     .join("")}
                 </div>`
              : ""
          }
          <span class="hint-text">
            ${
              g.workflowMode === "review"
                ? "Anggota pertama membuat draf → anggota tengah saling meninjau → anggota terakhir memfinalkan"
                : g.workflowMode === "a2a_relay"
                  ? "Anggota bisa @ anggota lain di balasan buat serah terima otomatis"
                  : "Semua anggota tujuan menjawab paralel"
            }
          </span>
        </div>

        <div class="chat-feed" id="chat-feed">${messagesHtml}</div>

        <div class="chat-composer">
          <div class="chip-row">
            <button class="chip ${isAllSelected ? "active" : ""}" id="chip-target-all">@Semua anggota</button>
            ${
              hasMuseMember
                ? `<button class="chip ${selectedAutoChannels.includes("muse") ? "active" : ""}" data-auto-channel="muse">${ICO.zap} @Muse pilih otomatis</button>`
                : ""
            }
            ${membersList
              .map((m) => {
                const active = selectedGroupTargets.some((t) => memberId(t) === memberId(m.key));
                return `<button class="chip ${active ? "active" : ""}" data-toggle-target="${esc(memberId(m.key))}">@${esc(m.name)}</button>`;
              })
              .join("")}
          </div>
          <div class="composer-box">
            <textarea id="group-input" rows="2" placeholder="Tulis pertanyaan grup chat (⌘/Ctrl + Enter buat kirim, mendukung @anggota atau @Muse)…">${esc(groupDraftInput)}</textarea>
            <button class="btn primary" id="btn-group-send" style="height:36px;padding:0 16px">${ICO.send} Kirim</button>
          </div>
        </div>
      </div>
    </main>
  `;
}

function renderSkillsPluginsStage(): string {
  if (!snapshot) return `<main class="stage"></main>`;

  if (skillsTab === "skills") {
    const q = skillSearch.trim().toLowerCase();
    const filtered = snapshot.skills.filter(
      (s) =>
        !q ||
        s.name.toLowerCase().includes(q) ||
        s.slug.toLowerCase().includes(q) ||
        s.description.toLowerCase().includes(q) ||
        s.category.toLowerCase().includes(q)
    );

    const presetChips = BUILTIN_SKILL_PRESETS.map((p, idx) => {
      const exists = snapshot!.skills.some((s) => s.slug === p.slug);
      return `<button class="btn xs" data-add-preset-skill="${idx}" ${exists ? "disabled" : ""}>${exists ? "✓" : "+"} ${esc(p.name)}</button>`;
    }).join("");

    const groupOpts = snapshot.groupChats
      .map((g) => `<option value="${esc(g.id)}">${esc(g.name)}</option>`)
      .join("");

    const cards = filtered
      .map(
        (sk) => `
          <div class="panel-card ${sk.enabled ? "" : "disabled-card"}">
            <div class="panel-card-head">
              <div>
                <div class="panel-card-title">
                  <span>${esc(sk.name)}</span>
                  <span class="badge">/${esc(sk.slug)}</span>
                  <span class="badge muted">${esc(sk.category)}</span>
                  ${sk.pluginId ? `<span class="badge ok">Termasuk plugin</span>` : ""}
                </div>
                <div class="panel-card-desc">${esc(sk.description || "Tanpa deskripsi")}</div>
              </div>
              <input type="checkbox" class="switch" data-toggle-skill="${esc(sk.id)}" ${sk.enabled ? "checked" : ""} />
            </div>
            <div class="skill-preview">${esc(sk.content)}</div>
            <div class="card-actions">
              <button class="btn xs primary" data-inject-skill="${esc(sk.id)}" title="Sisipkan ke kotak chat Muse sekarang">${ICO.send} Kirim ke Muse</button>
              ${
                snapshot!.groupChats.length > 0
                  ? `<button class="btn xs" data-attach-skill-group="${esc(sk.id)}">${ICO.plus} Tambah ke grup chat</button>`
                  : ""
              }
              <div class="spacer"></div>
              <button class="icon-op" data-export-skill="${esc(sk.id)}" title="Ekspor SKILL.md">${ICO.download}</button>
              <button class="icon-op" data-edit-skill="${esc(sk.id)}" title="Ubah">${ICO.edit}</button>
              <button class="icon-op danger" data-delete-skill="${esc(sk.id)}" title="Hapus">${ICO.trash}</button>
            </div>
          </div>
        `
      )
      .join("");

    return `
      <main class="stage">
        <div class="subbar">
          <span class="subbar-title">${ICO.book} Pustaka Skill (cocok SKILL.md)</span>
          <div class="spacer"></div>
          <input class="input" id="skill-search-input" style="width:220px;padding:5px 10px;font-size:12px" placeholder="Cari nama skill / slug / kategori…" value="${esc(skillSearch)}" />
          ${
            snapshot.groupChats.length > 0
              ? `<select class="select" id="attach-target-group" style="width:155px;padding:5px 9px;font-size:12px">${groupOpts}</select>`
              : ""
          }
        </div>
        <div class="stage-body">
          <div class="panel-card" style="margin-bottom:14px;padding:12px 14px">
            <div class="field-row" style="flex-wrap:wrap">
              <span style="font-weight:600;font-size:12.5px">Preset bawaan:</span>
              ${presetChips}
              <div class="spacer"></div>
              <span class="hint-text">Folder: <code>${esc(snapshot.settings.skillsWatchDir || snapshot.skillsDir)}</code></span>
            </div>
          </div>
          <div class="section-grid">${cards || `<div class="hint-text">Tidak ada skill yang cocok.</div>`}</div>
        </div>
      </main>
    `;
  }

  const pluginCards = snapshot.plugins
    .map((pl) => {
      const featureBadges = [
        pl.builtin ? `<span class="badge">Bawaan</span>` : `<span class="badge ok">Khusus</span>`,
        `<span class="badge muted">v${esc(pl.version)}</span>`,
        pl.customCss ? `<span class="badge muted">CSS</span>` : "",
        pl.slashCommands?.length ? `<span class="badge muted">${pl.slashCommands.length} Slash</span>` : "",
        pl.webhooks?.length ? `<span class="badge muted">${pl.webhooks.length} Webhook</span>` : "",
        pl.bundledSkills?.length ? `<span class="badge muted">${pl.bundledSkills.length} skill</span>` : "",
      ]
        .filter(Boolean)
        .join("");

      const webhooksHtml =
        pl.enabled && pl.webhooks?.length
          ? `<div style="display:flex;flex-direction:column;gap:6px;padding-top:8px;border-top:1px dashed var(--border)">
              ${pl.webhooks
                .map(
                  (wh) => `
                <div class="field-row">
                  <input class="input" data-wh-input="${esc(pl.id)}:${esc(wh.id)}" placeholder="Isi argumen buat dikirim ke ${esc(wh.name)}…" style="padding:5px 9px;font-size:12px" />
                  <button class="btn xs primary" data-run-wh="${esc(pl.id)}:${esc(wh.id)}">${ICO.play} ${esc(wh.name)}</button>
                </div>`
                )
                .join("")}
            </div>`
          : "";

      return `
        <div class="panel-card ${pl.enabled ? "" : "disabled-card"}">
          <div class="panel-card-head">
            <div>
              <div class="panel-card-title">
                <span>${esc(pl.name)}</span>
                ${featureBadges}
              </div>
              <div class="panel-card-desc">${esc(pl.description)}</div>
            </div>
            <input type="checkbox" class="switch" data-toggle-plugin="${esc(pl.id)}" ${pl.enabled ? "checked" : ""} />
          </div>
          ${webhooksHtml}
          <div class="card-actions">
            ${
              pl.id === "builtin-auto-approve" ||
              pl.id === "builtin-custom-theme-css" ||
              pl.id === "builtin-quota-keepalive" ||
              !pl.builtin
                ? `<button class="btn xs" data-config-plugin="${esc(pl.id)}">${ICO.sliders} Atur</button>`
                : ""
            }
            <div class="spacer"></div>
            <button class="icon-op" data-export-plugin="${esc(pl.id)}" title="Ekspor JSON plugin">${ICO.download}</button>
            ${!pl.builtin ? `<button class="icon-op danger" data-delete-plugin="${esc(pl.id)}" title="Copot plugin">${ICO.trash}</button>` : ""}
          </div>
        </div>
      `;
    })
    .join("");

  return `
    <main class="stage">
      <div class="subbar">
        <span class="subbar-title">${ICO.puzzle} Pengelola plugin Muse</span>
        <div class="spacer"></div>
        <button class="btn sm primary" id="btn-top-install-plugin">${ICO.plus} Pasang plugin khusus</button>
      </div>
      <div class="stage-body">
        <div class="section-grid">${pluginCards}</div>
      </div>
    </main>
  `;
}

function renderSyncStage(): string {
  if (!snapshot) return `<main class="stage"></main>`;
  const wd = snapshot.settings.webdav;
  const noticeHtml = localToast
    ? `<div class="notice-bar ${localToast.isError ? "error" : ""}" style="margin:0">${esc(localToast.text)}</div>`
    : snapshot.notice
      ? `<div class="notice-bar" style="margin:0">${esc(snapshot.notice)}</div>`
      : "";

  return `
    <main class="stage">
      <div class="stage-body">
        <div class="centered-canvas">
          <div class="canvas-header">
            <div>
              <h1>Cadangan terenkripsi & sinkron awan</h1>
              <p>Semua cookie akun, setelan proxy, riwayat grup chat, dan Skill/plugin dilindungi enkripsi ujung-ke-ujung AES-256-GCM lokal.</p>
            </div>
          </div>
          ${noticeHtml}

          <div class="panel-card">
            <div class="panel-card-title">${ICO.lock} File cadangan terenkripsi lokal (.musebackup)</div>
            <div class="panel-card-desc">Kata sandi hanya dipakai lokal buat penurunan kunci PBKDF2-SHA256 dan enkripsi — tidak pernah diunggah. Impor menggabungkan bertahap dan tidak menimpa data lokal yang ada.</div>
            <div class="field">
              <label>Kata sandi enkripsi / dekripsi (minimal 4 karakter)</label>
              <input id="sync-passphrase" class="input" type="password" placeholder="Isi kata sandi buatanmu…" value="${esc(syncPassphrase)}" />
            </div>
            <div class="field-row">
              <button class="btn primary" id="btn-export-backup">${ICO.download} Ekspor cadangan terenkripsi</button>
              <button class="btn" id="btn-import-backup">${ICO.upload} Impor & gabung bertahap</button>
            </div>
          </div>

          <div class="panel-card">
            <div class="panel-card-title">${ICO.cookie} Cadangan cookie polos (JSON)</div>
            <div class="panel-card-desc">Ekspor nama dan cookie semua akun ke satu file JSON polos, atau pulihkan akun dari file seperti itu. Beda dengan cadangan terenkripsi di atas, file ini tidak dilindungi kata sandi — perlakukan seperti kata sandi dan jangan dibagikan.</div>
            <div class="field-row">
              <button class="btn primary" id="btn-export-all-cookies">${ICO.download} Ekspor semua cookie</button>
              <button class="btn" id="btn-import-plain-backup">${ICO.upload} Impor cadangan</button>
            </div>
          </div>

          <div class="panel-card">
            <div class="panel-card-title">${ICO.sync} Sinkron awan WebDAV terenkripsi ujung-ke-ujung</div>
            <div class="panel-card-desc">Cocok dengan layanan WebDAV standar seperti Nutstore, Nextcloud, AList / OpenList, dan NAS (jaringan publik wajib HTTPS, LAN boleh HTTP).</div>
            <div class="field">
              <label>URL folder WebDAV</label>
              <input id="wd-url" class="input" placeholder="mis. https://dav.jianguoyun.com/dav/muse-switcher/" value="${esc(wd.url)}" />
            </div>
            <div class="field-row">
              <div class="field" style="flex:1">
                <label>Nama pengguna</label>
                <input id="wd-user" class="input" value="${esc(wd.username)}" />
              </div>
              <div class="field" style="flex:1">
                <label>Kata sandi aplikasi</label>
                <input id="wd-pass" class="input" type="password" value="${esc(wd.password)}" />
              </div>
              <div class="field" style="flex:1">
                <label>Nama file sinkron</label>
                <input id="wd-file" class="input" value="${esc(wd.filename)}" />
              </div>
            </div>
            <div class="field-row">
              <button class="btn" id="btn-wd-test">Tes koneksi</button>
              <button class="btn primary" id="btn-wd-push">${ICO.upload} Enkripsi & unggah</button>
              <button class="btn" id="btn-wd-pull">${ICO.download} Tarik & gabung</button>
            </div>
          </div>

          <div class="panel-card">
            <div class="panel-card-title">${ICO.puzzle} Pindah dari ekstensi Chrome lama</div>
            <div class="panel-card-desc">Pilih file <code>muse-accounts-YYYY-MM-DD.json</code> hasil ekspor ekstensi lama buat memindahkan semua akun dan status login ke wadah desktop terpisah sekali klik.</div>
            <div><button class="btn" id="btn-import-legacy-chrome">${ICO.upload} Impor JSON ekstensi lama</button></div>
          </div>
        </div>
      </div>
    </main>
  `;
}

function renderSettingsStage(): string {
  if (!snapshot) return `<main class="stage"></main>`;
  const st = snapshot.settings;
  const upd = snapshot.updateState;
  const isChecking = upd?.status === "checking";
  const isUpdating = upd?.status === "downloading" || upd?.status === "installing";
  const pct = Math.round((upd?.progress || 0) * 100);

  const noticeHtml = localToast
    ? `<div class="notice-bar ${localToast.isError ? "error" : ""}" style="margin:0">${esc(localToast.text)}</div>`
    : snapshot.notice
      ? `<div class="notice-bar" style="margin:0">${esc(snapshot.notice)}</div>`
      : "";

  return `
    <main class="stage">
      <div class="stage-body">
        <div class="centered-canvas">
          <div class="canvas-header">
            <div>
              <h1>Pengaturan & pembaruan</h1>
              <p>Nusantara Switcher v${esc(snapshot.appVersion)}</p>
            </div>
          </div>
          ${noticeHtml}

          <div class="panel-card">
            <div class="panel-card-head">
              <div>
                <div class="panel-card-title">
                  ${ICO.sparkles} Pembaruan perangkat lunak & naik versi otomatis
                  <span class="badge muted">Sekarang v${esc(snapshot.appVersion)}</span>
                  ${
                    upd?.hasUpdate && upd.latestVersion
                      ? `<span class="badge">Versi baru v${esc(upd.latestVersion)}</span>`
                      : upd?.status === "up_to_date"
                        ? `<span class="badge ok">Sudah terbaru</span>`
                        : ""
                  }
                </div>
                <div class="panel-card-desc">${esc(upd?.message || "Cek GitHub Releases buat versi baru, unduh sekali klik, ganti otomatis, lalu mulai ulang.")}</div>
              </div>
              <div class="field-row">
                <button class="btn sm" id="btn-check-updates" ${isChecking || isUpdating ? "disabled" : ""}>${ICO.refresh} ${isChecking ? "Mengecek…" : "Cek pembaruan"}</button>
                ${
                  upd?.hasUpdate
                    ? `<button class="btn sm primary" id="btn-open-update-modal-settings" ${isUpdating ? "disabled" : ""}>${ICO.download} ${isUpdating ? `Memperbarui ${pct}%` : "Perbarui otomatis sekarang"}</button>`
                    : ""
                }
              </div>
            </div>
            ${
              isUpdating
                ? `<div class="update-banner">
                    <div class="quota-row"><strong data-upd-progress-msg="1">${esc(upd?.message || "Memperbarui…")}</strong><span data-upd-progress-pct="1">${pct}%</span></div>
                    <div class="quota-bar"><div class="quota-fill" data-upd-progress-bar="1" style="width:${pct}%"></div></div>
                  </div>`
                : ""
            }
            <div class="toggle-row" style="border-top:1px solid var(--border);padding-top:10px">
              <div>
                <strong>Cek pembaruan saat aplikasi dibuka</strong>
                <small>Diam-diam mengecek GitHub Releases di latar dan menampilkan pemberitahuan kecil di bilah atas bila ada pembaruan.</small>
              </div>
              <input type="checkbox" class="switch" id="set-auto-updates" ${st.autoCheckUpdates !== false ? "checked" : ""} />
            </div>
          </div>

          <div class="panel-card">
            <div class="panel-card-title">Umum & jaga tetap aktif</div>
            <div class="toggle-row">
              <div>
                <strong>Persetujuan izin alat otomatis (akun Muse di depan dan yang dijaga aktif di latar)</strong>
                <small>Otomatis mengklik tombol izin sekali pakai (“Allow once”, “Allow”, dll.) sambil tegas memblokir aksi berisiko tinggi seperti menghapus, keluar akun, membayar, atau ganti kata sandi.</small>
              </div>
              <input type="checkbox" class="switch" id="set-auto-approve" ${st.autoApprove ? "checked" : ""} />
            </div>
            <div class="toggle-row">
              <div>
                <strong>Maksimum akun siap sekejap di jaringan yang sama</strong>
                <small>Akun tanpa proxy khusus berbagi jalur keluar jaringan yang sama. Bawaannya, maksimum 2 akun yang baru dipakai disiapkan, menyeimbangkan ganti sekejap dan keamanan akun. Akun dengan proxy khusus tidak kena batas ini.</small>
              </div>
              <select id="set-same-proxy-limit" class="select" style="width:168px">
                ${[
                  { v: 1, label: "Hanya 1 yang sekarang (paling aman)" },
                  { v: 2, label: "Maksimum 2 (disarankan)" },
                  { v: 3, label: "Maksimum 3 (lebih mulus)" },
                  { v: 8, label: "Maksimum 8 (siapkan semua)" },
                ]
                  .map((opt) => {
                    const cur = st.isolateSameProxyKeepAlive ? 1 : (st.sameProxyWarmLimit ?? 2);
                    const matched = cur === opt.v || (opt.v === 8 && cur > 3);
                    return `<option value="${opt.v}" ${matched ? "selected" : ""}>${opt.label}</option>`;
                  })
                  .join("")}
              </select>
            </div>
            <div class="toggle-row">
              <div>
                <strong>Tidurkan diam-diam akun latar (mengurangi kontrol risiko IP sama)</strong>
                <small>Setelah pindah akun, otomatis menjeda koneksi latar dan permintaan detak akun tersembunyi buat mengurangi aktivitas bersamaan di jaringan yang sama serta hemat memori dan baterai; lanjut lagi mulus saat kamu kembali.</small>
              </div>
              <input type="checkbox" class="switch" id="set-pause-bg-conns" ${st.pauseBackgroundConnections !== false ? "checked" : ""} />
            </div>
            <div class="toggle-row">
              <div>
                <strong>Peringatan tugas latar & izin (notifikasi sistem)</strong>
                <small>Mengirim notifikasi sistem saat akun Muse di latar atau diminimalkan selesai membalas atau menunggu izin — klik buat langsung lompat ke akun itu.</small>
              </div>
              <input type="checkbox" class="switch" id="set-desktop-notify" ${st.desktopNotifications !== false ? "checked" : ""} />
            </div>
            <div class="toggle-row">
              <div>
                <strong>Minimalkan ke baki sistem saat jendela ditutup</strong>
                <small>Menjaga pintasan bilah menu dan status jaga aktif di latar.</small>
              </div>
              <input type="checkbox" class="switch" id="set-tray" ${st.minimizeToTray ? "checked" : ""} />
            </div>
            <div class="toggle-row">
              <div>
                <strong>Jeda jaga aktif diam-diam / cek kuota di latar</strong>
                <small>Atur 0 buat segarkan manual saja.</small>
              </div>
              <select id="set-sync-interval" class="select" style="width:140px">
                ${[0, 5, 15, 30, 60]
                  .map(
                    (m) =>
                      `<option value="${m}" ${st.silentSyncIntervalMins === m ? "selected" : ""}>${m === 0 ? "Manual saja (0)" : `Tiap ${m} menit`}</option>`
                  )
                  .join("")}
              </select>
            </div>
            <div class="toggle-row">
              <div>
                <strong>Tema antarmuka</strong>
                <small>Ikuti tampilan sistem, atau kunci tema terang / gelap manual.</small>
              </div>
              <select id="set-theme" class="select" style="width:140px">
                <option value="system" ${st.theme === "system" ? "selected" : ""}>Ikuti sistem</option>
                <option value="light" ${st.theme === "light" ? "selected" : ""}>Mode terang</option>
                <option value="dark" ${st.theme === "dark" ? "selected" : ""}>Mode gelap</option>
              </select>
            </div>
          </div>

          <div class="panel-card">
            <div class="panel-card-title">Timpaan adapter selector situs Muse (Lanjutan)</div>
            <div class="panel-card-desc">Bila pembaruan DOM muse.ai membuat grup chat tidak menemukan kotak input atau area balasan, timpa setelan selector di sini (array JSON).</div>
            <textarea id="site-adapters-json" class="textarea mono" rows="8" placeholder="Kosongkan buat pakai aturan adapter Muse bawaan…">${esc(snapshot.siteAdapters.overrideJson || JSON.stringify(snapshot.siteAdapters.adapters[0], null, 2))}</textarea>
            <div class="field-row">
              <button class="btn primary" id="btn-save-adapters">Simpan timpaan adapter</button>
              <button class="btn" id="btn-reset-adapters">Kembalikan bawaan</button>
            </div>
          </div>

          <div class="panel-card">
            <div class="panel-card-head">
              <div>
                <div class="panel-card-title">${ICO.github} Repo sumber terbuka & masukan</div>
                <div class="panel-card-desc">Kalau suka, kasih Bintang ke repo-nya. Buat permintaan fitur atau masalah, buat laporan Issue.</div>
              </div>
              <div class="field-row">
                <button class="btn sm primary" data-open-url="${GITHUB_REPO_URL}">${ICO.github} Bintang</button>
                <button class="btn sm" data-open-url="${GITHUB_ISSUE_URL}">${ICO.messageCircle} Buat laporan</button>
              </div>
            </div>
          </div>

          <div class="panel-card">
            <div class="panel-card-title">Folder data lokal</div>
            <div class="hint-text">Folder data: <code>${esc(snapshot.userDataDir)}</code><br/>Folder Skill: <code>${esc(snapshot.skillsDir)}</code></div>
          </div>
        </div>
      </div>
    </main>
  `;
}

// ------------------------------------------------------------------ Modals

function renderModal(): string {
  if (!modal || !snapshot) return "";

  const modalBoxCls = modalNeedsAnim ? "modal-box animate-in" : "modal-box";

  if (modal.kind === "relay") {
    const rm = modal;
    const cfg = snapshot.settings.relay || {
      enabled: false,
      port: 17420,
      token: "",
      relayUrl: "",
      roomId: "",
      e2eeKey: "",
      mobileBaseUrl: "https://lucaisgrowing.github.io/muse-switcher/mobile/",
    };
    const st = snapshot.relayState;
    const lanUrls = st?.lanUrls || [];
    const safeIdx = Math.min(rm.selectedLanIdx, Math.max(0, lanUrls.length - 1));
    const activeLanBase = lanUrls[safeIdx] || "";
    const activeLanPairUrl = activeLanBase && cfg.token ? `${activeLanBase}/#pair=${cfg.token}` : st?.pairUrl || "";
    const remotePairUrl = st?.remotePairUrl || "";

    const statusBadge = !cfg.enabled
      ? `<span class="relay-status-pill">Belum aktif</span>`
      : rm.tab === "remote"
        ? st?.remoteConnected
          ? `<span class="relay-status-pill ok">● Relay publik terenkripsi tersambung${st.connectedPeers > 0 ? ` · ${st.connectedPeers} HP aktif` : ""}</span>`
          : `<span class="relay-status-pill">${cfg.relayUrl ? "Menyambung ke relay publik…" : "Alamat relay belum diisi"}</span>`
        : st?.running
          ? `<span class="relay-status-pill ok">● Layanan LAN jalan (port ${st.port})</span>`
          : `<span class="relay-status-pill">Menyalakan layanan LAN…</span>`;

    return `
      <div class="modal-backdrop" id="modal-backdrop">
        <div class="${modalBoxCls}" style="max-width:560px">
          <div class="modal-head">
            <span>${ICO.phone} Tautan HP · Muse Relay</span>
            <button class="icon-op" id="btn-close-modal">${ICO.close}</button>
          </div>
          <div class="modal-body" style="gap:14px">
            <div style="display:flex;align-items:center;justify-content:space-between;gap:12px">
              <div>
                <div style="font-weight:650;font-size:14px">Aktifkan koneksi jarak jauh dari HP</div>
                <div class="hint-text">Selama komputer menyala, pindai kode QR pakai browser HP buat mengendalikan semua akun Muse dan grup chat seperti aplikasi</div>
              </div>
              <button class="btn sm ${cfg.enabled ? "primary" : ""}" id="btn-relay-toggle">
                ${cfg.enabled ? "Aktif · Klik buat matikan" : "Aktifkan sekarang"}
              </button>
            </div>

            <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap">
              <div class="seg-group">
                <button class="seg-btn ${rm.tab === "lan" ? "active" : ""}" id="btn-relay-tab-lan">LAN / Tailscale langsung</button>
                <button class="seg-btn ${rm.tab === "remote" ? "active" : ""}" id="btn-relay-tab-remote">Relay publik terenkripsi (4G/5G)</button>
              </div>
              ${statusBadge}
            </div>

            ${st?.error ? `<div class="msg-err">${esc(st.error)}</div>` : ""}

            ${
              rm.tab === "lan"
                ? `
              ${
                cfg.enabled && activeLanPairUrl
                  ? `
                <div class="relay-qr-wrap">
                  <div class="relay-qr-box">${makeQrSvg(activeLanPairUrl)}</div>
                  <div class="relay-qr-info">
                    <div style="font-weight:650;font-size:13.5px">Pindai pakai kamera HP buat memakai (bisa ditambah ke Layar Utama)</div>
                    ${
                      lanUrls.length > 1
                        ? `<div class="field" style="margin:0">
                            <select id="m-relay-lan-select" class="input" style="padding:5px 8px;font-size:12px">
                              ${lanUrls
                                .map(
                                  (u, i) =>
                                    `<option value="${i}" ${i === safeIdx ? "selected" : ""}>${esc(u)}${u.includes("100.") ? " (Tailscale)" : ""}</option>`
                                )
                                .join("")}
                            </select>
                          </div>`
                        : ""
                    }
                    <div class="relay-url-box">${esc(activeLanPairUrl)}</div>
                    <div style="display:flex;gap:8px;flex-wrap:wrap">
                      <button class="btn sm primary" id="btn-copy-lan-pair">Salin tautan penyandingan</button>
                      <button class="btn sm" id="btn-open-lan-preview">Pratinjau di browser komputer ini</button>
                    </div>
                  </div>
                </div>
              `
                  : `<div class="hint-text" style="padding:18px;text-align:center;background:var(--panel-subtle);border-radius:12px">Setelah klik “Aktifkan sekarang” di atas, kode QR penyandingan LAN / Tailscale dibuat otomatis.</div>`
              }
              <div class="field" style="display:flex;flex-direction:row;align-items:center;gap:10px;margin:0">
                <label style="margin:0;white-space:nowrap">Port dengar</label>
                <input id="m-relay-port" class="input" type="number" min="1024" max="65535" value="${esc(rm.portInput)}" style="width:110px" />
                <button class="btn sm" id="btn-save-relay-port">Terapkan port</button>
                <span class="hint-text">HP harus di Wi-Fi atau LAN virtual Tailscale yang sama dengan komputer</span>
              </div>
            `
                : `
              <div class="field" style="margin:0">
                <label>Alamat relay Cloudflare Worker (enkripsi ujung-ke-ujung AES-256-GCM — server tidak bisa melihat teks asli)</label>
                <div style="display:flex;gap:8px;flex-wrap:wrap">
                  <input id="m-relay-url" class="input mono" value="${esc(rm.relayUrlInput)}" placeholder="mis. wss://muse-switcher-relay.nama-kamu.workers.dev" style="flex:1;min-width:220px" />
                  <button class="btn sm" id="btn-test-relay-url" ${rm.testing ? "disabled" : ""}>${rm.testing ? "Mengecek…" : "Tes relay"}</button>
                  <button class="btn sm primary" id="btn-save-relay-url" ${rm.testing ? "disabled" : ""}>Simpan & sambungkan</button>
                </div>
                <div class="hint-text">
                  Host sendiri gratis (100.000 permintaan gratis per hari — tempel https:// atau wss:// langsung):
                  <a href="#" data-open-url="https://github.com/lucaisgrowing/muse-switcher/tree/main/relay-worker">Lihat panduan deploy 1 menit</a>
                </div>
              </div>

              ${
                rm.diagResult
                  ? `<div class="relay-diag-card ${rm.diagResult.ok ? "ok" : "err"}">
                      <div class="relay-diag-head">
                        <span>${rm.diagResult.ok ? "✅" : "❌"} ${esc(rm.diagResult.summary)}</span>
                      </div>
                      <div class="relay-diag-steps">
                        ${rm.diagResult.steps
                          .map(
                            (step) => `
                            <div class="relay-diag-step ${step.ok ? "ok" : "err"}">
                              <span class="relay-diag-dot">${step.ok ? "✓" : "✕"}</span>
                              <span class="relay-diag-lbl">${esc(step.label)}</span>
                              <span class="relay-diag-det">${esc(step.detail)}</span>
                            </div>`
                          )
                          .join("")}
                      </div>
                      ${rm.diagResult.hint ? `<div class="relay-diag-hint">💡 ${esc(rm.diagResult.hint)}</div>` : ""}
                    </div>`
                  : ""
              }

              <div class="relay-trouble-box">
                <button class="relay-trouble-toggle" id="btn-toggle-troubleshoot" type="button">
                  <span>🔧 Error deploy / tidak yakin berhasil? Tempel output terminal buat diagnosis sekali klik</span>
                  <span>${rm.troubleshootOpen ? "▴" : "▾"}</span>
                </button>
                ${
                  rm.troubleshootOpen
                    ? `<div class="relay-trouble-body">
                        <textarea id="m-relay-troubleshoot" class="input textarea mono" rows="3" placeholder="Tempel error terminal lengkap (mis. ✘ [ERROR] ...) atau URL yang muncul setelah deploy di sini…">${esc(rm.troubleshootInput || "")}</textarea>
                        <div style="display:flex;gap:8px;align-items:center;justify-content:space-between;flex-wrap:wrap">
                          <span class="hint-text">Otomatis mengenali error deploy umum, atau mengambil URL dan mengetes koneksi</span>
                          <button class="btn sm primary" id="btn-run-troubleshoot" ${rm.testing ? "disabled" : ""}>Diagnosis sekarang</button>
                        </div>
                        ${
                          rm.troubleshootOutcome
                            ? `<div class="relay-diag-card ${rm.troubleshootOutcome.status}">
                                <div class="relay-diag-head">${
                                  rm.troubleshootOutcome.status === "ok"
                                    ? "✅"
                                    : rm.troubleshootOutcome.status === "warn"
                                      ? "⚠️"
                                      : "❌"
                                } ${esc(rm.troubleshootOutcome.title)}</div>
                                <div class="relay-diag-hint" style="margin-top:4px"><strong>Penyebab:</strong>${esc(rm.troubleshootOutcome.reason)}</div>
                                <div class="relay-diag-hint" style="margin-top:4px"><strong>Perbaikan:</strong>${esc(rm.troubleshootOutcome.solution)}</div>
                                ${
                                  rm.troubleshootOutcome.fixCommand
                                    ? `<div class="relay-cmd-row">
                                        <code>${esc(rm.troubleshootOutcome.fixCommand)}</code>
                                        <button class="btn sm" id="btn-copy-fix-cmd" data-cmd="${esc(rm.troubleshootOutcome.fixCommand)}">Salin perintah</button>
                                      </div>`
                                    : ""
                                }
                              </div>`
                            : ""
                        }
                      </div>`
                    : ""
                }
              </div>
              ${
                cfg.enabled && remotePairUrl
                  ? `
                <div class="relay-qr-wrap">
                  <div class="relay-qr-box">${makeQrSvg(remotePairUrl)}</div>
                  <div class="relay-qr-info">
                    <div style="font-weight:650;font-size:13.5px">Kode penyandingan publik 4G / 5G terenkripsi ujung-ke-ujung</div>
                    <div class="hint-text">Kunci enkripsi hanya disimpan di kode QR dan perangkat lokal; server relay hanya meneruskan teks terenkripsi.</div>
                    <div class="relay-url-box">${esc(remotePairUrl)}</div>
                    <div style="display:flex;gap:8px;flex-wrap:wrap">
                      <button class="btn sm primary" id="btn-copy-remote-pair">Salin tautan penyandingan publik</button>
                    </div>
                  </div>
                </div>
              `
                  : `<div class="hint-text" style="padding:16px;text-align:center;background:var(--panel-subtle);border-radius:12px">Setelah alamat relay Cloudflare Worker diisi dan layanan diaktifkan, kode QR penyandingan publik terenkripsi ujung-ke-ujung muncul di sini.</div>`
              }
            `
            }
          </div>
          <div class="modal-foot" style="justify-content:space-between">
            <button class="btn sm" id="btn-reset-relay-secrets" title="Langsung batalkan kode QR lama dan HP yang tersanding">Atur ulang kunci penyandingan</button>
            <button class="btn primary" id="btn-cancel-modal">Selesai</button>
          </div>
        </div>
      </div>
    `;
  }

  if (modal.kind === "downloads") {
    const items = snapshot.downloads || [];
    const hasFinished = items.some((d) => d.status !== "downloading");
    const rowsHtml =
      items.length === 0
        ? `<div class="hint-text" style="padding:20px 0;text-align:center">Tidak ada riwayat unduhan</div>`
        : items
            .map((d) => {
              const isDl = d.status === "downloading";
              const isDone = d.status === "done";
              const isErr = d.status === "error";
              const hasTot = (d.totalBytes || 0) > 0;
              const pct = hasTot ? Math.min(100, Math.round((d.receivedBytes / d.totalBytes) * 100)) : 0;
              const meta = isDl
                ? hasTot
                  ? `${formatDownloadSize(d.receivedBytes)} / ${formatDownloadSize(d.totalBytes)} (${pct}%)`
                  : `${formatDownloadSize(d.receivedBytes)} · Mengunduh…`
                : isDone
                  ? `Tersimpan · ${formatDownloadSize(d.totalBytes || d.receivedBytes)}`
                  : isErr
                    ? `Unduhan gagal: ${d.error || "Error tidak diketahui"}`
                    : "Dibatalkan";
              return `
                <div class="dl-modal-item" data-dl-item-id="${esc(d.id)}">
                  <div class="dl-modal-item-top">
                    <div class="dl-modal-item-info">
                      <div class="dl-modal-item-name" title="${esc(d.filename)}">${esc(d.filename)}</div>
                      <div class="dl-modal-item-meta ${isErr ? "danger" : ""}" data-dl-item-meta="${esc(d.id)}">${esc(meta)}</div>
                    </div>
                    <div class="dl-modal-item-ops">
                      ${
                        isDl
                          ? `<button class="btn xs" data-cancel-download="${esc(d.id)}">Batal</button>`
                          : isDone
                            ? `<button class="btn xs primary" data-reveal-download="${esc(d.path)}">${revealInFolderLabel()}</button>`
                            : ""
                      }
                    </div>
                  </div>
                  ${
                    isDl
                      ? `<div class="quota-bar"><div class="quota-fill ${hasTot ? "" : "syncing"}" data-dl-item-bar="${esc(d.id)}" style="width:${hasTot ? pct : 36}%"></div></div>`
                      : ""
                  }
                </div>
              `;
            })
            .join("");

    return `
      <div class="modal-backdrop" id="modal-backdrop">
        <div class="${modalBoxCls}">
          <div class="modal-head">
            <span>Pengelola unduhan · Tersimpan di folder “Downloads”</span>
            <button class="icon-op" id="btn-close-modal">${ICO.close}</button>
          </div>
          <div class="modal-body">
            <div class="dl-modal-list">${rowsHtml}</div>
          </div>
          <div class="modal-foot">
            ${hasFinished ? `<button class="btn" id="btn-clear-downloads">Bersihkan yang selesai</button>` : ""}
            <button class="btn" id="btn-open-downloads-dir">Buka folder unduhan</button>
            <button class="btn primary" id="btn-cancel-modal">Tutup</button>
          </div>
        </div>
      </div>
    `;
  }

  if (modal.kind === "update") {
    const upd = snapshot.updateState;
    const isBusy = upd?.status === "downloading" || upd?.status === "installing" || upd?.status === "checking";
    const pct = Math.round((upd?.progress || 0) * 100);
    return `
      <div class="modal-backdrop" id="modal-backdrop">
        <div class="${modalBoxCls}">
          <div class="modal-head">
            <span>Pembaruan perangkat lunak · Nusantara Switcher</span>
            <button class="icon-op" id="btn-close-modal">${ICO.close}</button>
          </div>
          <div class="modal-body">
            <div class="field-row" style="flex-wrap:wrap">
              <span class="badge muted">Sekarang v${esc(snapshot.appVersion)}</span>
              ${
                upd?.latestVersion
                  ? `${ICO.arrowRight}<span class="badge ${upd.hasUpdate ? "" : "ok"}">Terbaru v${esc(upd.latestVersion)}</span>`
                  : ""
              }
              ${upd?.assetSize ? `<span class="hint-text">Installer sekitar ${esc(formatBytes(upd.assetSize))}</span>` : ""}
            </div>
            ${upd?.releaseTitle ? `<div style="font-weight:700;font-size:14px">${esc(upd.releaseTitle)}</div>` : ""}
            ${
              upd?.status === "downloading" || upd?.status === "installing"
                ? `<div class="update-banner">
                    <div class="quota-row"><strong data-upd-progress-msg="1">${esc(upd.message || "Memperbarui otomatis…")}</strong><span data-upd-progress-pct="1">${pct}%</span></div>
                    <div class="quota-bar"><div class="quota-fill" data-upd-progress-bar="1" style="width:${pct}%"></div></div>
                  </div>`
                : upd?.status === "error"
                  ? `<div class="update-error-banner">
                      <strong>⚠️ Perbarui otomatis gagal (belum mulai ulang)</strong>
                      <div>${esc(upd.message || "Koneksi jaringan terputus, unduhan belum lengkap")}</div>
                      <div class="err-tip">Klik “Coba perbarui otomatis lagi” di bawah buat mencoba lagi lewat saluran kompatibilitas; bila jaringan masih terbatas, klik “Ke GitHub” buat unduh installer manual lalu pasang menimpa yang lama.</div>
                    </div>`
                  : `<div class="hint-text">${esc(upd?.message || "")}</div>`
            }
            ${
              upd?.releaseNotes
                ? `<div class="release-notes-box">${esc(upd.releaseNotes)}</div>`
                : ""
            }
          </div>
          <div class="modal-foot">
            ${
              upd?.releaseUrl
                ? `<button class="btn" id="btn-open-release-url">Ke GitHub</button>`
                : ""
            }
            ${
              upd?.hasUpdate && upd.downloadUrl
                ? `<button class="btn" id="btn-dismiss-update-later" ${isBusy ? "disabled" : ""}>Nanti</button>
                   <button class="btn primary" id="btn-install-update-now" ${isBusy ? "disabled" : ""}>${ICO.download} ${isBusy ? "Memperbarui…" : upd.status === "error" ? "Coba perbarui otomatis lagi" : "Perbarui otomatis & mulai ulang sekarang"}</button>`
                : `<button class="btn" id="btn-modal-recheck" ${isBusy ? "disabled" : ""}>${ICO.refresh} Cek lagi</button>
                   <button class="btn primary" id="btn-cancel-modal">Paham</button>`
            }
          </div>
        </div>
      </div>
    `;
  }

  if (modal.kind === "account") {
    return `
      <div class="modal-backdrop" id="modal-backdrop">
        <div class="modal-box">
          <div class="modal-head">
            <span>${modal.editingId ? "Pengaturan akun & impor Cookie" : "Tambah akun Muse"}</span>
            <button class="icon-op" id="btn-close-modal">${ICO.close}</button>
          </div>
          <div class="modal-body">
            <div class="field">
              <label>Nama akun / nama panggilan (kosongkan biar email terdeteksi otomatis)</label>
              <input id="m-acc-alias" class="input" placeholder="mis. Akun Muse utama / kerja@gmail.com" value="${esc(modal.alias)}" />
            </div>
            ${modal.editingId ? `
            <div class="field">
              <label>Email login (terkunci otomatis setelah diubah dan tidak ditimpa email yang terikat di dalam Muse)</label>
              <input id="m-acc-email" class="input" placeholder="Kosongkan biar terdeteksi lagi dari Pusat Akun Meta" value="${esc(modal.email)}" />
            </div>` : ""}
            <div class="field">
              <label>Catatan (opsional)</label>
              <input id="m-acc-note" class="input" placeholder="mis. Langganan Plus / akun cadangan" value="${esc(modal.note)}" />
            </div>
            <div class="field">
              <label>Label grup (opsional, pisahkan beberapa label dengan koma)</label>
              <input id="m-acc-tags" class="input" placeholder="mis. utama, riset, cadangan gratis" value="${esc(modal.tags)}" />
            </div>
            <div class="field">
              <label>Proxy khusus (opsional, mendukung HTTP / SOCKS5, mis. http://127.0.0.1:7890)</label>
              <div class="field-row">
                <input id="m-acc-proxy" class="input" placeholder="Kosongkan biar ikut proxy sistem" value="${esc(modal.proxyUrl)}" />
                <button class="btn sm" id="btn-test-proxy">Tes koneksi</button>
              </div>
              ${modal.proxyTestMsg ? `<div class="hint-text">${esc(modal.proxyTestMsg)}</div>` : ""}
            </div>
            <div class="field">
              <label>Zona waktu khusus (opsional, mis. Asia/Jakarta, America/Los_Angeles)</label>
              <input id="m-acc-tz" class="input" placeholder="Kosongkan biar ikut zona waktu sistem" value="${esc(modal.timezone)}" />
            </div>
            <div class="field">
              <label>Impor cookie (opsional, mendukung array JSON / Netscape cookies.txt / header HTTP Cookie)</label>
              <textarea id="m-acc-cookie" class="textarea mono" rows="4" placeholder="Tempel cookie muse.ai (dan meta.com bila ada) — domain lain disaring otomatis…">${esc(modal.cookieText)}</textarea>
              <div class="hint-text">Tips: bila cookie .muse.ai dan .meta.com dua-duanya ada, email aslinya bisa dikenali otomatis.</div>
            </div>
          </div>
          <div class="modal-foot">
            <button class="btn" id="btn-cancel-modal">Batal</button>
            <button class="btn primary" id="btn-submit-account">${modal.editingId ? "Simpan perubahan" : "Buat & buka"}</button>
          </div>
        </div>
      </div>
    `;
  }

  if (modal.kind === "quick_prompts") {
    const prompts = snapshot.quickPrompts || [];
    return `
      <div class="modal-backdrop" id="modal-backdrop">
        <div class="modal-box">
          <div class="modal-head">
            <span>Kelola pintasan Prompt cepat</span>
            <button class="icon-op" id="btn-close-modal">${ICO.close}</button>
          </div>
          <div class="modal-body">
            <div class="prompt-manage-list">
              ${
                prompts.length === 0
                  ? `<div class="hint-text">Belum ada prompt cepat — tambahkan di bawah.</div>`
                  : prompts
                      .map(
                        (qp) => `
                          <div class="prompt-manage-item">
                            <div style="min-width:0;flex:1">
                              <strong style="font-size:12.5px">${esc(qp.label)}</strong>
                              <div class="hint-text" style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${esc(qp.content)}</div>
                            </div>
                            <button class="icon-op" data-edit-prompt="${esc(qp.id)}" title="Ubah">${ICO.edit}</button>
                            <button class="icon-op danger" data-delete-prompt="${esc(qp.id)}" title="Hapus">${ICO.trash}</button>
                          </div>
                        `
                      )
                      .join("")
              }
            </div>
            <div class="divider-h"></div>
            <div class="field">
              <label>${modal.editingId ? "Ubah nama prompt" : "Nama prompt baru"}</label>
              <input id="m-qp-label" class="input" placeholder="mis. Terjemahkan ke Inggris / Buat laporan mingguan" value="${esc(modal.label)}" />
            </div>
            <div class="field">
              <label>Isi prompt (klik pilnya buat menyisipkan ke kotak input Muse, Shift+Klik buat kirim langsung)</label>
              <textarea id="m-qp-content" class="textarea" rows="3" placeholder="Isi prompt lengkapnya…">${esc(modal.content)}</textarea>
            </div>
          </div>
          <div class="modal-foot">
            <button class="btn" id="btn-cancel-modal">Tutup</button>
            <button class="btn primary" id="btn-submit-prompt">${modal.editingId ? "Simpan perubahan" : "Tambah prompt"}</button>
          </div>
        </div>
      </div>
    `;
  }

  if (modal.kind === "group") {
    const allCandidates: Array<{ key: MemberKey; label: string; tag: string }> = [
      ...snapshot.accounts.map((a) => ({
        key: { kind: "muse" as const, id: a.id },
        label: a.alias,
        tag: "Muse",
      })),
      ...snapshot.externalAgents.map((e) => ({
        key: { kind: (e.kind === "openai_api" ? "api" : "cli") as MemberKind, id: e.id },
        label: e.name,
        tag: e.kind === "openai_api" ? "API" : "CLI",
      })),
    ];

    return `
      <div class="modal-backdrop" id="modal-backdrop">
        <div class="modal-box">
          <div class="modal-head">
            <span>${modal.editingId ? "Ubah grup chat" : "Grup chat baru"}</span>
            <button class="icon-op" id="btn-close-modal">${ICO.close}</button>
          </div>
          <div class="modal-body">
            <div class="field">
              <label>Nama grup chat</label>
              <input id="m-grp-name" class="input" placeholder="mis. Grup tinjauan arsitektur / Grup diskusi Muse" value="${esc(modal.name)}" />
            </div>
            <div class="field">
              <label>Pilih anggota grup (beberapa akun Muse dan agen API/CLI eksternal)</label>
              <div class="member-check-list">
                ${
                  allCandidates.length === 0
                    ? `<div class="hint-text">Belum ada akun atau agen eksternal — tambahkan dulu.</div>`
                    : allCandidates
                        .map((c) => {
                          const mid = memberId(c.key);
                          const checked = modal!.kind === "group" && modal!.members.some((m) => memberId(m) === mid);
                          return `
                            <label class="member-check-item">
                              <input type="checkbox" data-grp-member="${esc(mid)}" ${checked ? "checked" : ""} />
                              <span>${esc(c.label)}</span>
                              <span class="badge muted">${c.tag}</span>
                            </label>
                          `;
                        })
                        .join("")
                }
              </div>
            </div>
          </div>
          <div class="modal-foot">
            <button class="btn" id="btn-cancel-modal">Batal</button>
            <button class="btn primary" id="btn-submit-group">Simpan grup chat</button>
          </div>
        </div>
      </div>
    `;
  }

  if (modal.kind === "external_agents") {
    const existingHtml =
      snapshot.externalAgents.length === 0
        ? `<div class="hint-text">Belum ada agen API atau CLI eksternal yang ditambahkan.</div>`
        : snapshot.externalAgents
            .map(
              (e) => `
            <div class="field-row" style="padding:7px 10px;border:1px solid var(--border);border-radius:9px;background:var(--panel-subtle)">
              <span class="badge">${e.kind === "openai_api" ? "API" : "CLI"}</span>
              <strong style="flex:1">${esc(e.name)}</strong>
              <span class="hint-text">${esc(e.kind === "openai_api" ? e.model : `${e.command} ${e.args.join(" ")}`)}</span>
              <button class="icon-op danger" data-del-ext="${esc(e.id)}" title="Hapus">${ICO.trash}</button>
            </div>
          `
            )
            .join("");

    return `
      <div class="modal-backdrop" id="modal-backdrop">
        <div class="modal-box">
          <div class="modal-head">
            <span>Pengelolaan agen API eksternal / CLI lokal</span>
            <button class="icon-op" id="btn-close-modal">${ICO.close}</button>
          </div>
          <div class="modal-body">
            <div style="display:flex;flex-direction:column;gap:6px">${existingHtml}</div>
            <div class="divider-h"></div>
            <div class="field-row" style="flex-wrap:wrap">
              <span style="font-size:12px;font-weight:600">Isi cepat:</span>
              <button class="btn xs" data-ext-preset="openai">OpenAI</button>
              <button class="btn xs" data-ext-preset="deepseek">DeepSeek</button>
              <button class="btn xs" data-ext-preset="ollama">Ollama (lokal)</button>
              <button class="btn xs" data-ext-preset="claude">Claude CLI</button>
              <button class="btn xs" data-ext-preset="codex">Codex CLI</button>
            </div>
            <div class="field-row">
              <div class="field" style="flex:1">
                <label>Jenis</label>
                <select id="m-ext-kind" class="select">
                  <option value="openai_api" ${modal.agentKind === "openai_api" ? "selected" : ""}>API yang cocok dengan OpenAI</option>
                  <option value="local_cli" ${modal.agentKind === "local_cli" ? "selected" : ""}>Alat CLI lokal</option>
                </select>
              </div>
              <div class="field" style="flex:1">
                <label>Nama anggota</label>
                <input id="m-ext-name" class="input" value="${esc(modal.name)}" placeholder="mis. DeepSeek / Claude-Code" />
              </div>
            </div>
            ${
              modal.agentKind === "openai_api"
                ? `
              <div class="field">
                <label>API Base URL</label>
                <input id="m-ext-url" class="input" value="${esc(modal.baseUrl)}" placeholder="https://api.openai.com/v1" />
              </div>
              <div class="field-row">
                <div class="field" style="flex:1">
                  <label>Model</label>
                  <input id="m-ext-model" class="input" value="${esc(modal.model)}" placeholder="gpt-4o / deepseek-chat" />
                </div>
                <div class="field" style="flex:1">
                  <label>API Key</label>
                  <input id="m-ext-key" class="input" type="password" value="${esc(modal.apiKey)}" placeholder="sk-..." />
                </div>
              </div>
            `
                : `
              <div class="field-row">
                <div class="field" style="flex:1">
                  <label>Perintah CLI</label>
                  <input id="m-ext-cmd" class="input" value="${esc(modal.command)}" placeholder="claude / codex" />
                </div>
                <div class="field" style="flex:1">
                  <label>Argumen (pisahkan spasi, mendukung {prompt})</label>
                  <input id="m-ext-args" class="input" value="${esc(modal.args)}" placeholder="-p atau exec {prompt}" />
                </div>
              </div>
              <div class="field">
                <label>Folder kerja (opsional)</label>
                <input id="m-ext-workdir" class="input" value="${esc(modal.workdir)}" placeholder="/jalur/ke/proyek" />
              </div>
            `
            }
          </div>
          <div class="modal-foot">
            <button class="btn" id="btn-cancel-modal">Tutup</button>
            <button class="btn primary" id="btn-submit-ext">${ICO.plus} Tambah anggota</button>
          </div>
        </div>
      </div>
    `;
  }

  if (modal.kind === "group_knowledge") {
    const gkModal = modal;
    const g = snapshot.groupChats.find((x) => x.id === gkModal.groupId) || getActiveGroup();
    const tabContent =
      gkModal.tab === "context"
        ? `
          <div class="field">
            <label>Konteks latar bersama (tersinkron otomatis ke semua anggota grup)</label>
            <textarea id="m-gk-ctx" class="textarea" rows="8" placeholder="Isi latar proyek, tujuan, batasan, atau kesimpulan diskusi sebelumnya…">${esc(gkModal.sharedContext)}</textarea>
          </div>
        `
        : gkModal.tab === "skills"
          ? `
            <div class="field-row" style="flex-wrap:wrap">
              <span style="font-size:12px;font-weight:600">Impor dari pustaka Skill global sekali klik:</span>
              ${snapshot.skills
                .map((sk) => {
                  const added = gkModal.sharedSkills.some((s) => s.name === sk.name);
                  return `<button class="btn xs" data-gk-import-skill="${esc(sk.id)}" ${added ? "disabled" : ""}>${added ? "✓" : "+"} ${esc(sk.name)}</button>`;
                })
                .join("")}
            </div>
            <div style="display:flex;flex-direction:column;gap:8px">
              ${
                gkModal.sharedSkills.length === 0
                  ? `<div class="hint-text">Grup chat ini belum punya skill terpasang — klik tombol di atas buat impor dari pustaka Skill.</div>`
                  : gkModal.sharedSkills
                      .map(
                        (s, idx) => `
                      <div class="panel-card" style="padding:11px">
                        <div class="panel-card-head">
                          <label class="field-row">
                            <input type="checkbox" class="switch" data-gk-toggle-skill="${idx}" ${s.enabled ? "checked" : ""} />
                            <strong>${esc(s.name)}</strong>
                          </label>
                          <button class="icon-op danger" data-gk-del-skill="${idx}" title="Buang">${ICO.trash}</button>
                        </div>
                        <div class="hint-text">${esc(s.content.slice(0, 140))}</div>
                      </div>
                    `
                      )
                      .join("")
              }
            </div>
          `
          : `
            <div style="display:flex;flex-direction:column;gap:8px">
              ${(g?.members || [])
                .map((m) => {
                  const mid = memberId(m);
                  return `
                    <div class="field">
                      <label>${esc(resolveMemberName(m))}</label>
                      <input class="input" data-gk-role="${esc(mid)}" placeholder="mis. Arsitek senior / Auditor keamanan / Manajer produk" value="${esc(gkModal.memberRoles[mid] || "")}" />
                    </div>
                  `;
                })
                .join("")}
            </div>
          `;

    return `
      <div class="modal-backdrop" id="modal-backdrop">
        <div class="modal-box">
          <div class="modal-head">
            <span>Basis pengetahuan, skill & peran grup chat</span>
            <button class="icon-op" id="btn-close-modal">${ICO.close}</button>
          </div>
          <div class="modal-body">
            <div class="tabs-row">
              <button class="btn sm ${gkModal.tab === "context" ? "primary" : ""}" data-gk-tab="context">Konteks bersama</button>
              <button class="btn sm ${gkModal.tab === "skills" ? "primary" : ""}" data-gk-tab="skills">Skill grup chat (${gkModal.sharedSkills.filter((s) => s.enabled).length})</button>
              <button class="btn sm ${gkModal.tab === "roles" ? "primary" : ""}" data-gk-tab="roles">Peran anggota</button>
            </div>
            ${tabContent}
          </div>
          <div class="modal-foot">
            <button class="btn" id="btn-cancel-modal">Batal</button>
            <button class="btn primary" id="btn-submit-gk">Simpan pengaturan</button>
          </div>
        </div>
      </div>
    `;
  }

  if (modal.kind === "skill_editor") {
    return `
      <div class="modal-backdrop" id="modal-backdrop">
        <div class="modal-box">
          <div class="modal-head">
            <span>${modal.editingId ? "Ubah Skill" : "Skill khusus baru"}</span>
            <button class="icon-op" id="btn-close-modal">${ICO.close}</button>
          </div>
          <div class="modal-body">
            <div class="field-row">
              <div class="field" style="flex:1">
                <label>Nama Skill</label>
                <input id="m-sk-name" class="input" placeholder="mis. Tinjauan keamanan kode" value="${esc(modal.name)}" />
              </div>
              <div class="field" style="flex:1">
                <label>Pemicu slash (/slug)</label>
                <input id="m-sk-slug" class="input" placeholder="mis. tinjau-keamanan" value="${esc(modal.slug)}" />
              </div>
            </div>
            <div class="field-row">
              <div class="field" style="flex:1">
                <label>Kategori</label>
                <input id="m-sk-cat" class="input" placeholder="Teknik / Riset / Menulis" value="${esc(modal.category)}" />
              </div>
              <div class="field" style="flex:1">
                <label>Cakupan</label>
                <select id="m-sk-scope" class="select">
                  <option value="global" ${modal.scope === "global" ? "selected" : ""}>Global (chat Muse + grup chat)</option>
                  <option value="muse_chat" ${modal.scope === "muse_chat" ? "selected" : ""}>Chat Muse saja</option>
                  <option value="group_chat" ${modal.scope === "group_chat" ? "selected" : ""}>Grup chat saja</option>
                </select>
              </div>
            </div>
            <div class="field">
              <label>Deskripsi singkat</label>
              <input id="m-sk-desc" class="input" value="${esc(modal.description)}" placeholder="Jelaskan fungsi skill ini dalam satu kalimat" />
            </div>
            <div class="field">
              <label>Isi instruksi Skill (mendukung penampung {{input}})</label>
              <textarea id="m-sk-content" class="textarea" rows="6" placeholder="Isi prompt rinci atau instruksi alur kerja…">${esc(modal.content)}</textarea>
            </div>
          </div>
          <div class="modal-foot">
            <button class="btn" id="btn-cancel-modal">Batal</button>
            <button class="btn primary" id="btn-submit-skill">Simpan Skill</button>
          </div>
        </div>
      </div>
    `;
  }

  if (modal.kind === "plugin_install") {
    return `
      <div class="modal-backdrop" id="modal-backdrop">
        <div class="modal-box">
          <div class="modal-head">
            <span>Pasang plugin Muse khusus (manifest JSON)</span>
            <button class="icon-op" id="btn-close-modal">${ICO.close}</button>
          </div>
          <div class="modal-body">
            <div class="field-row">
              <span class="hint-text" style="flex:1">Mendukung deklarasi <code>customCss</code>, <code>slashCommands</code>, <code>webhooks</code>, dan <code>bundledSkills</code>.</span>
              <button class="btn xs" id="btn-fill-sample-plugin">Sisipkan contoh plugin</button>
            </div>
            <textarea id="m-pl-json" class="textarea mono" rows="13" placeholder="Tempel JSON manifest plugin…">${esc(modal.rawJson)}</textarea>
          </div>
          <div class="modal-foot">
            <button class="btn" id="btn-cancel-modal">Batal</button>
            <button class="btn primary" id="btn-submit-plugin">Periksa & pasang</button>
          </div>
        </div>
      </div>
    `;
  }

  if (modal.kind === "plugin_config") {
    const pcModal = modal;
    const pl = snapshot.plugins.find((p) => p.id === pcModal.pluginId);
    return `
      <div class="modal-backdrop" id="modal-backdrop">
        <div class="modal-box">
          <div class="modal-head">
            <span>Atur plugin: ${esc(pl?.name || pcModal.pluginId)}</span>
            <button class="icon-op" id="btn-close-modal">${ICO.close}</button>
          </div>
          <div class="modal-body">
            ${
              pcModal.pluginId === "builtin-auto-approve"
                ? `
              <div class="field">
                <label>Jeda klik (ms)</label>
                <input id="m-pc-cooldown" class="input" type="number" value="${pcModal.cooldownMs}" />
              </div>
              <div class="field">
                <label>Kata kunci berisiko tinggi tambahan buat diblokir (pisahkan koma; tidak pernah klik otomatis bila cocok)</label>
                <input id="m-pc-danger" class="input" value="${esc(pcModal.extraDanger)}" placeholder="mis. drop table, lingkungan produksi, format" />
              </div>
            `
                : pcModal.pluginId === "builtin-quota-keepalive"
                  ? `
              <div class="field">
                <label>Jeda cek latar (menit, 0 = manual saja)</label>
                <input id="m-pc-interval" class="input" type="number" min="0" max="120" value="${pcModal.intervalMins}" />
              </div>
            `
                  : `
              <div class="field">
                <label>CSS khusus yang disuntikkan ke halaman Muse</label>
                <textarea id="m-pc-css" class="textarea mono" rows="8">${esc(pcModal.customCss)}</textarea>
              </div>
            `
            }
          </div>
          <div class="modal-foot">
            <button class="btn" id="btn-cancel-modal">Batal</button>
            <button class="btn primary" id="btn-submit-plugin-cfg">Simpan pengaturan</button>
          </div>
        </div>
      </div>
    `;
  }

  return "";
}

function render(): void {
  applyTheme();
  const root = document.getElementById("app");
  if (!root || !snapshot) return;

  const prevSidebarScroll = document.querySelector(".sidebar-body")?.scrollTop ?? 0;
  const prevStageScroll = document.querySelector(".stage-body")?.scrollTop ?? 0;

  let stageHtml = "";
  if (snapshot.activeSection === "dashboard") stageHtml = renderDashboardStage();
  else if (snapshot.activeSection === "accounts") stageHtml = renderAccountsStage();
  else if (snapshot.activeSection === "groups") stageHtml = renderGroupStage();
  else if (snapshot.activeSection === "skills_plugins") stageHtml = renderSkillsPluginsStage();
  else if (snapshot.activeSection === "sync") stageHtml = renderSyncStage();
  else stageHtml = renderSettingsStage();

  root.innerHTML = `
    <div class="app-frame">
      ${renderTopBar()}
      <div class="workspace">
        ${renderSidebar()}
        ${stageHtml}
      </div>
    </div>
    ${renderModal()}
  `;
  modalNeedsAnim = false;

  bindEvents();

  const nextSidebar = document.querySelector(".sidebar-body");
  if (nextSidebar && prevSidebarScroll > 0) nextSidebar.scrollTop = prevSidebarScroll;
  const nextStage = document.querySelector(".stage-body");
  if (nextStage && prevStageScroll > 0) nextStage.scrollTop = prevStageScroll;
  const feed = document.getElementById("chat-feed");
  if (feed) feed.scrollTop = feed.scrollHeight;
}

// ------------------------------------------------------------------ Event Binding

function openAddAccountModal(): Promise<void> {
  return openModal({
    kind: "account",
    editingId: null,
    alias: "",
    email: "",
    note: "",
    tags: "",
    proxyUrl: "",
    timezone: "",
    cookieText: "",
    proxyTestMsg: "",
  });
}

function openCreateGroupModal(): Promise<void> {
  return openModal({
    kind: "group",
    editingId: null,
    name: "",
    members: snapshot?.accounts.slice(0, 2).map((a) => ({ kind: "muse", id: a.id })) || [],
  });
}

function openNewSkillModal(): Promise<void> {
  return openModal({
    kind: "skill_editor",
    editingId: null,
    name: "",
    slug: "",
    description: "",
    category: "Khusus",
    scope: "global",
    content: "",
  });
}

function bindEvents(): void {
  document.querySelectorAll<HTMLElement>("[data-nav]").forEach((el) => {
    el.onclick = () => {
      const sec = el.dataset.nav as AppSection;
      void runAction(() => api.setSection(sec));
    };
  });

  document.querySelectorAll<HTMLElement>("[data-open-url]").forEach((el) => {
    el.onclick = (e) => {
      e.preventDefault();
      const url = el.dataset.openUrl;
      if (url) void runAction(() => api.openExternalUrl(url));
    };
  });

  document.getElementById("btn-back-workspace")?.addEventListener("click", () => {
    void runAction(() => api.setSection("accounts"));
  });

  document.querySelectorAll<HTMLElement>("[data-dash-open]").forEach((el) => {
    el.addEventListener("click", () => {
      void runAction(() => api.selectAccount(el.dataset.dashOpen!));
    });
  });

  document.querySelectorAll<HTMLElement>("[data-dash-usage]").forEach((el) => {
    el.addEventListener("click", () => {
      void runAction(async () => {
        const id = el.dataset.dashUsage!;
        await api.selectAccount(id);
        await api.refreshAccountQuota(id);
      });
    });
  });

  document.getElementById("btn-toggle-sidebar")?.addEventListener("click", () => {
    void toggleSidebar();
  });

  document.getElementById("btn-toggle-theme")?.addEventListener("click", () => {
    const isDark = document.documentElement.dataset.theme === "dark";
    void runAction(() => api.updateSettings({ theme: isDark ? "light" : "dark" }));
  });

  document.getElementById("btn-top-primary-cta")?.addEventListener("click", () => {
    const sec = snapshot?.activeSection ?? "accounts";
    if (sec === "accounts") void openAddAccountModal();
    else if (sec === "groups") void openCreateGroupModal();
    else if (sec === "skills_plugins") {
      if (skillsTab === "skills") void openNewSkillModal();
      else void openModal({ kind: "plugin_install", rawJson: "" });
    }
  });

  document.getElementById("btn-open-relay-modal")?.addEventListener("click", () => {
    const cfg = snapshot?.settings.relay;
    void openModal({
      kind: "relay",
      tab: cfg?.relayUrl ? "remote" : "lan",
      selectedLanIdx: 0,
      portInput: String(cfg?.port || 17420),
      relayUrlInput: cfg?.relayUrl || "",
      testing: false,
      diagResult: null,
      troubleshootOpen: false,
      troubleshootInput: "",
      troubleshootOutcome: null,
    });
  });

  document.getElementById("btn-open-update-modal")?.addEventListener("click", () => {
    void openModal({ kind: "update" });
  });
  document.getElementById("btn-open-update-modal-settings")?.addEventListener("click", () => {
    void openModal({ kind: "update" });
  });
  document.getElementById("btn-empty-check-update")?.addEventListener("click", () => {
    void runAction(async () => {
      await api.checkForUpdates(false);
      await openModal({ kind: "update" });
    });
  });
  document.getElementById("btn-check-updates")?.addEventListener("click", () => {
    void runAction(() => api.checkForUpdates(false));
  });

  document.getElementById("account-search-input")?.addEventListener("input", (e) => {
    accountSearch = (e.target as HTMLInputElement).value;
    render();
    const inp = document.getElementById("account-search-input") as HTMLInputElement | null;
    if (inp) {
      inp.focus();
      inp.setSelectionRange(accountSearch.length, accountSearch.length);
    }
  });

  document.getElementById("btn-empty-add")?.addEventListener("click", () => void openAddAccountModal());
  document.getElementById("btn-empty-legacy")?.addEventListener("click", () => {
    void runAction(() => api.importLegacyChromeExport());
  });
  document.getElementById("btn-open-downloads-modal")?.addEventListener("click", () => {
    void openModal({ kind: "downloads" });
  });

  document.getElementById("btn-dismiss-notice")?.addEventListener("click", () => {
    if (localToast) {
      localToast = null;
    } else if (snapshot?.notice) {
      dismissedSnapshotNotice = snapshot.notice;
    }
    render();
  });

  document.getElementById("btn-refresh-all")?.addEventListener("click", () => {
    void runAction(() => api.refreshAccountQuota());
  });

  document.querySelectorAll<HTMLElement>("[data-stop-prop]").forEach((el) => {
    el.addEventListener("click", (e) => e.stopPropagation());
  });

  document.querySelectorAll<HTMLElement>("[data-select-account]").forEach((el) => {
    const accId = el.dataset.selectAccount!;
    el.onclick = () => {
      void runAction(() => api.selectAccount(accId));
    };
    el.addEventListener("dragstart", (e) => {
      draggedAccountId = accId;
      el.classList.add("dragging");
      e.dataTransfer?.setData("text/plain", accId);
    });
    el.addEventListener("dragend", () => {
      draggedAccountId = null;
      el.classList.remove("dragging");
      document.querySelectorAll(".acc-card.drag-over").forEach((c) => c.classList.remove("drag-over"));
    });
    el.addEventListener("dragover", (e) => {
      if (!draggedAccountId || draggedAccountId === accId) return;
      e.preventDefault();
      el.classList.add("drag-over");
    });
    el.addEventListener("dragleave", () => {
      el.classList.remove("drag-over");
    });
    el.addEventListener("drop", (e) => {
      e.preventDefault();
      el.classList.remove("drag-over");
      if (!draggedAccountId || draggedAccountId === accId || !snapshot) return;
      const ids = snapshot.accounts.map((a) => a.id);
      const fromIdx = ids.indexOf(draggedAccountId);
      const toIdx = ids.indexOf(accId);
      if (fromIdx < 0 || toIdx < 0) return;
      ids.splice(fromIdx, 1);
      ids.splice(toIdx, 0, draggedAccountId);
      draggedAccountId = null;
      void runAction(() => api.reorderAccounts(ids));
    });
  });

  document.querySelectorAll<HTMLElement>("[data-filter-tag]").forEach((el) => {
    el.onclick = () => {
      selectedAccountTag = el.dataset.filterTag || "";
      render();
    };
  });

  document.querySelectorAll<HTMLSelectElement>("[data-vpn-account]").forEach((el) => {
    el.onchange = () => {
      const country = el.value || null;
      void runAction(() => api.setAccountVpn({ accountId: el.dataset.vpnAccount!, country }));
    };
    el.onclick = (e) => e.stopPropagation();
  });

  document.querySelectorAll<HTMLElement>("[data-pin-account]").forEach((el) => {
    el.onclick = () => {
      void runAction(() => api.togglePinAccount(el.dataset.pinAccount!));
    };
  });

  document.querySelectorAll<HTMLElement>("[data-edit-account]").forEach((el) => {
    el.onclick = () => {
      const acc = snapshot?.accounts.find((a) => a.id === el.dataset.editAccount);
      if (!acc) return;
      void openModal({
        kind: "account",
        editingId: acc.id,
        alias: acc.alias,
        email: acc.email || "",
        note: acc.note,
        tags: (acc.tags || []).join(", "),
        proxyUrl: acc.proxyUrl || "",
        timezone: acc.timezone || "",
        cookieText: "",
        proxyTestMsg: "",
      });
    };
  });

  document.querySelectorAll<HTMLElement>("[data-copy-cookie]").forEach((el) => {
    el.onclick = () => {
      void runAction(() => api.copyAccountCookies(el.dataset.copyCookie!, "netscape"));
    };
  });

  document.querySelectorAll<HTMLElement>("[data-meta-center]").forEach((el) => {
    el.onclick = () => {
      void runAction(() => api.openMetaAccountCenter(el.dataset.metaCenter!));
    };
  });

  document.querySelectorAll<HTMLElement>("[data-clear-account]").forEach((el) => {
    el.onclick = () => {
      if (!confirm("Bersihkan semua status login di wadah terpisah akun ini dan login lagi?")) return;
      void runAction(() => api.clearAccountSession(el.dataset.clearAccount!));
    };
  });

  document.querySelectorAll<HTMLElement>("[data-delete-account]").forEach((el) => {
    el.onclick = () => {
      if (!confirm("Hapus akun ini beserta data wadah terpisahnya?")) return;
      void runAction(() => api.deleteAccount(el.dataset.deleteAccount!));
    };
  });

  document.getElementById("btn-reload-muse")?.addEventListener("click", () => {
    void runAction(() => api.reloadActiveMuse());
  });
  document.getElementById("btn-muse-back")?.addEventListener("click", () => {
    void runAction(() => api.navigateActiveMuse("back"));
  });
  document.getElementById("btn-muse-forward")?.addEventListener("click", () => {
    void runAction(() => api.navigateActiveMuse("forward"));
  });
  document.getElementById("btn-muse-home")?.addEventListener("click", () => {
    void runAction(() => api.navigateActiveMuse("home"));
  });
  document.getElementById("btn-muse-copy-url")?.addEventListener("click", () => {
    void runAction(() => api.copyActiveMuseUrl());
  });
  document.getElementById("btn-switch-best-quota")?.addEventListener("click", () => {
    void runAction(() => api.switchToBestQuotaAccount());
  });
  document.getElementById("btn-continue-best")?.addEventListener("click", () => {
    void runAction(() => api.continueConversationOnBestAccount());
  });
  document.querySelectorAll<HTMLElement>("[data-run-prompt]").forEach((el) => {
    el.onclick = (e) => {
      const qp = (snapshot?.quickPrompts || []).find((p) => p.id === el.dataset.runPrompt);
      if (!qp) return;
      const autoSend = (e as MouseEvent).shiftKey;
      void runAction(async () => {
        const res = await api.injectTextToActiveMuse(qp.content, autoSend);
        if (!res.ok) throw new Error(res.error || "Penyuntikan gagal");
      }, autoSend ? `Terkirim “${qp.label}”` : `“${qp.label}” disisipkan ke kotak input Muse`);
    };
  });
  document.getElementById("btn-manage-prompts")?.addEventListener("click", () => {
    void openModal({ kind: "quick_prompts", editingId: null, label: "", content: "" });
  });
  document.getElementById("btn-refresh-cur-quota")?.addEventListener("click", () => {
    if (snapshot?.activeAccountId) void runAction(() => api.refreshAccountQuota(snapshot!.activeAccountId!));
  });
  document.getElementById("btn-open-spaces")?.addEventListener("click", () => {
    if (snapshot?.activeAccountId) void runAction(() => api.openMuseSpaces(snapshot!.activeAccountId!));
  });
  document.getElementById("btn-export-md")?.addEventListener("click", () => {
    void runAction(() => api.exportActiveConversation());
  });
  document.getElementById("quick-inject-skill")?.addEventListener("change", (e) => {
    const sel = e.target as HTMLSelectElement;
    const sk = snapshot?.skills.find((s) => s.id === sel.value);
    sel.value = "";
    if (!sk) return;
    void runAction(async () => {
      const res = await api.injectTextToActiveMuse(sk.content, false);
      if (!res.ok) throw new Error(res.error || "Penyuntikan gagal");
    }, `Skill “${sk.name}” disisipkan ke kotak input Muse`);
  });

  document.getElementById("btn-empty-group")?.addEventListener("click", () => void openCreateGroupModal());

  document.getElementById("btn-manage-ext")?.addEventListener("click", () => {
    void openModal({
      kind: "external_agents",
      editingId: null,
      agentKind: "openai_api",
      name: "",
      baseUrl: "https://api.openai.com/v1",
      apiKey: "",
      model: "gpt-4o",
      command: "claude",
      args: "-p",
      workdir: "",
    });
  });

  document.querySelectorAll<HTMLElement>("[data-select-group]").forEach((el) => {
    el.onclick = () => {
      selectedGroupTargets = [];
      selectedAutoChannels = [];
      void runAction(() => api.selectGroupChat(el.dataset.selectGroup!));
    };
  });

  document.querySelectorAll<HTMLElement>("[data-edit-group]").forEach((el) => {
    el.onclick = () => {
      const g = snapshot?.groupChats.find((x) => x.id === el.dataset.editGroup);
      if (!g) return;
      void openModal({
        kind: "group",
        editingId: g.id,
        name: g.name,
        members: [...g.members],
      });
    };
  });

  document.querySelectorAll<HTMLElement>("[data-delete-group]").forEach((el) => {
    el.onclick = () => {
      if (!confirm("Hapus grup chat ini?")) return;
      void runAction(() => api.deleteGroupChat(el.dataset.deleteGroup!));
    };
  });

  document.getElementById("btn-group-knowledge")?.addEventListener("click", () => {
    const g = getActiveGroup();
    if (!g) return;
    const roles: Record<string, string> = {};
    for (const r of g.memberRoles) roles[memberId(r.member)] = r.role;
    void openModal({
      kind: "group_knowledge",
      groupId: g.id,
      tab: "context",
      sharedContext: g.sharedContext,
      sharedSkills: g.sharedSkills.map((s) => ({ ...s })),
      memberRoles: roles,
    });
  });

  document.getElementById("btn-group-pin-round")?.addEventListener("click", () => {
    const g = getActiveGroup();
    if (g) void runAction(() => api.pinLatestRoundConclusion(g.id));
  });

  document.getElementById("btn-group-new-topic")?.addEventListener("click", () => {
    const g = getActiveGroup();
    if (!g) return;
    const keep = confirm("Mulai topik baru: klik “OK” buat menyimpan konteks bersama, atau “Cancel” buat membersihkannya sekalian.");
    void runAction(() => api.startGroupNewTopic(g.id, keep));
  });

  document.querySelectorAll<HTMLElement>("[data-wf-mode]").forEach((el) => {
    el.onclick = () => {
      const g = getActiveGroup();
      if (!g) return;
      void runAction(() =>
        api.updateGroupWorkflow(g.id, el.dataset.wfMode as GroupWorkflowMode, g.maxRelayHops)
      );
    };
  });

  document.querySelectorAll<HTMLElement>("[data-wf-hops]").forEach((el) => {
    el.onclick = () => {
      const g = getActiveGroup();
      if (!g) return;
      void runAction(() =>
        api.updateGroupWorkflow(g.id, g.workflowMode, Number(el.dataset.wfHops))
      );
    };
  });

  document.getElementById("chip-target-all")?.addEventListener("click", () => {
    selectedGroupTargets = [];
    selectedAutoChannels = [];
    render();
  });

  document.querySelectorAll<HTMLElement>("[data-auto-channel]").forEach((el) => {
    el.onclick = () => {
      const ch = el.dataset.autoChannel as MemberKind;
      selectedAutoChannels = selectedAutoChannels.includes(ch)
        ? selectedAutoChannels.filter((x) => x !== ch)
        : [...selectedAutoChannels, ch];
      render();
    };
  });

  document.querySelectorAll<HTMLElement>("[data-toggle-target]").forEach((el) => {
    el.onclick = () => {
      const [kind, id] = el.dataset.toggleTarget!.split(":") as [MemberKind, string];
      const key: MemberKey = { kind, id };
      const exists = selectedGroupTargets.some((t) => memberId(t) === memberId(key));
      selectedGroupTargets = exists
        ? selectedGroupTargets.filter((t) => memberId(t) !== memberId(key))
        : [...selectedGroupTargets, key];
      render();
    };
  });

  const groupInput = document.getElementById("group-input") as HTMLTextAreaElement | null;
  if (groupInput) {
    groupInput.addEventListener("input", () => {
      groupDraftInput = groupInput.value;
    });
    groupInput.addEventListener("keydown", (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
        e.preventDefault();
        document.getElementById("btn-group-send")?.click();
      }
    });
  }

  document.getElementById("btn-group-send")?.addEventListener("click", () => {
    const g = getActiveGroup();
    if (!g) return;
    const text = groupDraftInput.trim();
    if (!text) return;
    groupDraftInput = "";
    void runAction(() =>
      api.sendGroupMessage({
        groupId: g.id,
        content: text,
        targetMembers: selectedGroupTargets.length > 0 ? selectedGroupTargets : undefined,
        autoChannels: selectedAutoChannels.length > 0 ? selectedAutoChannels : undefined,
      })
    );
  });

  document.querySelectorAll<HTMLElement>("[data-pin-msg]").forEach((el) => {
    el.onclick = () => {
      const g = getActiveGroup();
      const msg = g?.messages.find((m) => m.id === el.dataset.pinMsg);
      if (!g || !msg) return;
      void runAction(() =>
        api.appendGroupSharedContext(g.id, `[${msg.senderName}] ${msg.content.slice(0, 600)}`)
      );
    };
  });

  document.querySelectorAll<HTMLElement>("[data-retry-msg]").forEach((el) => {
    el.onclick = () => {
      const g = getActiveGroup();
      if (g) void runAction(() => api.retryGroupMessage(g.id, el.dataset.retryMsg!));
    };
  });

  document.querySelectorAll<HTMLElement>("[data-sp-tab]").forEach((el) => {
    el.onclick = () => {
      skillsTab = el.dataset.spTab as "skills" | "plugins";
      render();
    };
  });

  document.getElementById("skill-search-input")?.addEventListener("input", (e) => {
    skillSearch = (e.target as HTMLInputElement).value;
    render();
    const inp = document.getElementById("skill-search-input") as HTMLInputElement | null;
    if (inp) {
      inp.focus();
      inp.setSelectionRange(skillSearch.length, skillSearch.length);
    }
  });

  document.getElementById("btn-new-skill")?.addEventListener("click", () => void openNewSkillModal());
  document.getElementById("btn-import-skill-md")?.addEventListener("click", () => {
    void runAction(() => api.importSkillMarkdownFiles());
  });
  document.getElementById("btn-scan-skill-dir")?.addEventListener("click", () => {
    void runAction(() => api.scanLocalSkillsFolder());
  });

  const openInstallPlugin = () => openModal({ kind: "plugin_install", rawJson: "" });
  document.getElementById("btn-install-plugin")?.addEventListener("click", openInstallPlugin);
  document.getElementById("btn-top-install-plugin")?.addEventListener("click", openInstallPlugin);
  document.getElementById("btn-import-plugin-file")?.addEventListener("click", () => {
    void runAction(() => api.importPluginJsonFile());
  });

  document.querySelectorAll<HTMLElement>("[data-add-preset-skill]").forEach((el) => {
    el.onclick = () => {
      const preset = BUILTIN_SKILL_PRESETS[Number(el.dataset.addPresetSkill)];
      if (!preset) return;
      void runAction(() => api.upsertSkill(preset), `Skill preset “${preset.name}” ditambahkan`);
    };
  });

  document.querySelectorAll<HTMLInputElement>("[data-toggle-skill]").forEach((el) => {
    el.onchange = () => {
      void runAction(() => api.toggleSkill(el.dataset.toggleSkill!, el.checked));
    };
  });

  document.querySelectorAll<HTMLElement>("[data-inject-skill]").forEach((el) => {
    el.onclick = () => {
      const sk = snapshot?.skills.find((s) => s.id === el.dataset.injectSkill);
      if (!sk) return;
      void runAction(async () => {
        await api.setSection("accounts");
        const res = await api.injectTextToActiveMuse(sk.content, false);
        if (!res.ok) throw new Error(res.error || "Pilih dan buka akun Muse dulu");
      }, `“${sk.name}” disisipkan ke kotak input Muse`);
    };
  });

  document.querySelectorAll<HTMLElement>("[data-attach-skill-group]").forEach((el) => {
    el.onclick = () => {
      const sel = document.getElementById("attach-target-group") as HTMLSelectElement | null;
      const gid = sel?.value || snapshot?.groupChats[0]?.id;
      if (!gid) return;
      void runAction(() => api.attachSkillToGroup(el.dataset.attachSkillGroup!, gid));
    };
  });

  document.querySelectorAll<HTMLElement>("[data-export-skill]").forEach((el) => {
    el.onclick = () => {
      void runAction(() => api.exportSkillMarkdown(el.dataset.exportSkill!));
    };
  });

  document.querySelectorAll<HTMLElement>("[data-edit-skill]").forEach((el) => {
    el.onclick = () => {
      const sk = snapshot?.skills.find((s) => s.id === el.dataset.editSkill);
      if (!sk) return;
      void openModal({
        kind: "skill_editor",
        editingId: sk.id,
        name: sk.name,
        slug: sk.slug,
        description: sk.description,
        category: sk.category,
        scope: sk.scope,
        content: sk.content,
      });
    };
  });

  document.querySelectorAll<HTMLElement>("[data-delete-skill]").forEach((el) => {
    el.onclick = () => {
      if (!confirm("Hapus Skill ini?")) return;
      void runAction(() => api.deleteSkill(el.dataset.deleteSkill!));
    };
  });

  document.querySelectorAll<HTMLInputElement>("[data-toggle-plugin]").forEach((el) => {
    el.onchange = () => {
      void runAction(() => api.togglePlugin(el.dataset.togglePlugin!, el.checked));
    };
  });

  document.querySelectorAll<HTMLElement>("[data-config-plugin]").forEach((el) => {
    el.onclick = () => {
      const pl = snapshot?.plugins.find((p) => p.id === el.dataset.configPlugin);
      if (!pl) return;
      void openModal({
        kind: "plugin_config",
        pluginId: pl.id,
        customCss: pl.customCss || "",
        extraDanger: String(pl.config?.extraDangerKeywords ?? ""),
        cooldownMs: Number(pl.config?.cooldownMs ?? 4000),
        intervalMins: Number(pl.config?.intervalMins ?? snapshot?.settings.silentSyncIntervalMins ?? 15),
      });
    };
  });

  document.querySelectorAll<HTMLElement>("[data-export-plugin]").forEach((el) => {
    el.onclick = () => {
      void runAction(() => api.exportPluginJson(el.dataset.exportPlugin!));
    };
  });

  document.querySelectorAll<HTMLElement>("[data-delete-plugin]").forEach((el) => {
    el.onclick = () => {
      if (!confirm("Copot plugin khusus ini beserta skill bawaannya?")) return;
      void runAction(() => api.deletePlugin(el.dataset.deletePlugin!));
    };
  });

  document.querySelectorAll<HTMLElement>("[data-run-wh]").forEach((el) => {
    el.onclick = () => {
      const [pid, wid] = el.dataset.runWh!.split(":");
      const inp = document.querySelector<HTMLInputElement>(`[data-wh-input="${pid}:${wid}"]`);
      void runAction(() => api.runPluginWebhook(pid, wid, inp?.value || ""));
    };
  });

  const syncPassInp = document.getElementById("sync-passphrase") as HTMLInputElement | null;
  if (syncPassInp) {
    syncPassInp.addEventListener("input", () => {
      syncPassphrase = syncPassInp.value;
    });
  }
  const readWebDavForm = () => ({
    url: (document.getElementById("wd-url") as HTMLInputElement)?.value || "",
    username: (document.getElementById("wd-user") as HTMLInputElement)?.value || "",
    password: (document.getElementById("wd-pass") as HTMLInputElement)?.value || "",
    filename: (document.getElementById("wd-file") as HTMLInputElement)?.value || "muse-switcher-sync.musebackup",
  });

  document.getElementById("btn-export-backup")?.addEventListener("click", () => {
    void runAction(() => api.exportEncryptedBackup(syncPassphrase));
  });
  document.getElementById("btn-import-backup")?.addEventListener("click", () => {
    void runAction(() => api.importEncryptedBackup(syncPassphrase));
  });
  document.getElementById("btn-export-all-cookies")?.addEventListener("click", () => {
    void runAction(() => api.exportAllCookies());
  });
  document.getElementById("btn-import-plain-backup")?.addEventListener("click", () => {
    void runAction(() => api.importPlainBackup());
  });
  document.getElementById("btn-wd-test")?.addEventListener("click", () => {
    void runAction(async () => {
      const res = await api.testWebDav(readWebDavForm());
      showToast(res.message, !res.ok);
    });
  });
  document.getElementById("btn-wd-push")?.addEventListener("click", () => {
    void runAction(() => api.pushWebDav(readWebDavForm(), syncPassphrase));
  });
  document.getElementById("btn-wd-pull")?.addEventListener("click", () => {
    void runAction(() => api.pullWebDav(readWebDavForm(), syncPassphrase));
  });
  document.getElementById("btn-import-legacy-chrome")?.addEventListener("click", () => {
    void runAction(() => api.importLegacyChromeExport());
  });

  document.getElementById("set-auto-updates")?.addEventListener("change", (e) => {
    void runAction(() => api.updateSettings({ autoCheckUpdates: (e.target as HTMLInputElement).checked }));
  });
  document.getElementById("set-auto-approve")?.addEventListener("change", (e) => {
    void runAction(() => api.updateSettings({ autoApprove: (e.target as HTMLInputElement).checked }));
  });
  document.getElementById("set-same-proxy-limit")?.addEventListener("change", (e) => {
    const val = Number((e.target as HTMLSelectElement).value);
    void runAction(() =>
      api.updateSettings({
        sameProxyWarmLimit: val,
        isolateSameProxyKeepAlive: val <= 1,
      })
    );
  });
  document.getElementById("set-pause-bg-conns")?.addEventListener("change", (e) => {
    void runAction(() =>
      api.updateSettings({ pauseBackgroundConnections: (e.target as HTMLInputElement).checked })
    );
  });
  document.getElementById("set-desktop-notify")?.addEventListener("change", (e) => {
    void runAction(() =>
      api.updateSettings({ desktopNotifications: (e.target as HTMLInputElement).checked })
    );
  });
  document.getElementById("set-tray")?.addEventListener("change", (e) => {
    void runAction(() => api.updateSettings({ minimizeToTray: (e.target as HTMLInputElement).checked }));
  });
  document.getElementById("set-sync-interval")?.addEventListener("change", (e) => {
    void runAction(() =>
      api.updateSettings({ silentSyncIntervalMins: Number((e.target as HTMLSelectElement).value) })
    );
  });
  document.getElementById("set-theme")?.addEventListener("change", (e) => {
    void runAction(() =>
      api.updateSettings({ theme: (e.target as HTMLSelectElement).value as "system" | "light" | "dark" })
    );
  });
  document.getElementById("btn-save-adapters")?.addEventListener("click", () => {
    const raw = (document.getElementById("site-adapters-json") as HTMLTextAreaElement)?.value || "";
    void runAction(() => api.saveSiteAdapterOverrides(raw));
  });
  document.getElementById("btn-reset-adapters")?.addEventListener("click", () => {
    void runAction(() => api.resetSiteAdapterOverrides());
  });

  const closeCurrentModal = () => {
    if (modal?.kind === "update" && snapshot?.updateState?.hasUpdate && snapshot.updateState.latestVersion) {
      rememberDismissedUpdateVersion(snapshot.updateState.latestVersion);
    }
    void openModal(null);
  };
  document.getElementById("btn-close-modal")?.addEventListener("click", closeCurrentModal);
  document.getElementById("btn-cancel-modal")?.addEventListener("click", closeCurrentModal);
  document.getElementById("modal-backdrop")?.addEventListener("click", (e) => {
    if (e.target === e.currentTarget) closeCurrentModal();
  });

  if (modal?.kind === "relay") {
    const rm = modal;
    const cfg = snapshot?.settings.relay;
    document.getElementById("btn-relay-toggle")?.addEventListener("click", () => {
      const nextEnabled = !(cfg?.enabled);
      void runAction(() => api.updateRelayConfig({ enabled: nextEnabled }));
    });
    document.getElementById("btn-relay-tab-lan")?.addEventListener("click", () => {
      rm.tab = "lan";
      render();
    });
    document.getElementById("btn-relay-tab-remote")?.addEventListener("click", () => {
      rm.tab = "remote";
      render();
    });
    document.getElementById("m-relay-lan-select")?.addEventListener("change", (e) => {
      rm.selectedLanIdx = Number((e.target as HTMLSelectElement).value) || 0;
      render();
    });
    document.getElementById("m-relay-port")?.addEventListener("input", (e) => {
      rm.portInput = (e.target as HTMLInputElement).value;
    });
    document.getElementById("btn-save-relay-port")?.addEventListener("click", () => {
      const p = Number(rm.portInput);
      if (!Number.isFinite(p) || p < 1024 || p > 65535) {
        showToast("Port harus antara 1024 dan 65535", true);
        return;
      }
      void runAction(() => api.updateRelayConfig({ port: Math.round(p) }));
    });
    const runRelayTest = async (targetUrl: string): Promise<void> => {
      const clean = targetUrl.trim();
      if (!clean) {
        rm.diagResult = {
          ok: false,
          normalizedUrl: "",
          summary: "Isi alamat relay dulu",
          hint: "Isi alamat Cloudflare Worker, lalu tes — atau tempel log deploy ke asisten diagnosis di bawah.",
          steps: [],
        };
        render();
        return;
      }
      rm.testing = true;
      render();
      try {
        const res = await api.testRelayEndpoint(clean);
        rm.diagResult = res;
        if (res.normalizedUrl) {
          rm.relayUrlInput = res.normalizedUrl;
        }
        showToast(res.ok ? res.summary : `Cek gagal: ${res.summary}`, !res.ok);
      } catch (err) {
        rm.diagResult = {
          ok: false,
          normalizedUrl: clean,
          summary: "Cek gagal dijalankan",
          hint: String((err as Error)?.message || err),
          steps: [],
        };
      } finally {
        rm.testing = false;
        render();
      }
    };
    document.getElementById("m-relay-url")?.addEventListener("input", (e) => {
      rm.relayUrlInput = (e.target as HTMLInputElement).value;
    });
    document.getElementById("btn-test-relay-url")?.addEventListener("click", () => {
      void runRelayTest(rm.relayUrlInput);
    });
    document.getElementById("btn-save-relay-url")?.addEventListener("click", () => {
      const url = rm.relayUrlInput.trim();
      void (async () => {
        await runAction(() => api.updateRelayConfig({ relayUrl: url, enabled: true }));
        if (url) {
          await runRelayTest(url);
        } else {
          rm.diagResult = null;
          render();
        }
      })();
    });
    document.getElementById("btn-toggle-troubleshoot")?.addEventListener("click", () => {
      rm.troubleshootOpen = !rm.troubleshootOpen;
      render();
    });
    document.getElementById("m-relay-troubleshoot")?.addEventListener("input", (e) => {
      rm.troubleshootInput = (e.target as HTMLTextAreaElement).value;
    });
    document.getElementById("btn-run-troubleshoot")?.addEventListener("click", () => {
      const outcome = diagnoseRelayLogText(rm.troubleshootInput || "");
      rm.troubleshootOutcome = outcome;
      if (outcome.extractedUrl) {
        rm.relayUrlInput = outcome.extractedUrl;
        render();
        void runRelayTest(outcome.extractedUrl);
      } else {
        render();
      }
    });
    document.getElementById("btn-copy-fix-cmd")?.addEventListener("click", (e) => {
      const cmd = (e.currentTarget as HTMLElement).dataset.cmd || "";
      if (cmd) {
        void navigator.clipboard?.writeText(cmd).catch(() => {});
        showToast("Perintah perbaikan tersalin ke clipboard");
      }
    });
    document.getElementById("btn-copy-lan-pair")?.addEventListener("click", () => {
      const lanUrls = snapshot?.relayState?.lanUrls || [];
      const base = lanUrls[Math.min(rm.selectedLanIdx, Math.max(0, lanUrls.length - 1))] || "";
      const link = base && cfg?.token ? `${base}/#pair=${cfg.token}` : snapshot?.relayState?.pairUrl || "";
      if (link) {
        void navigator.clipboard?.writeText(link).catch(() => {});
        showToast("Tautan penyandingan LAN tersalin");
      }
    });
    document.getElementById("btn-open-lan-preview")?.addEventListener("click", () => {
      const lanUrls = snapshot?.relayState?.lanUrls || [];
      const base = lanUrls[Math.min(rm.selectedLanIdx, Math.max(0, lanUrls.length - 1))] || "";
      const link = base && cfg?.token ? `${base}/#pair=${cfg.token}` : snapshot?.relayState?.pairUrl || "";
      if (link) void runAction(() => api.openExternalUrl(link));
    });
    document.getElementById("btn-copy-remote-pair")?.addEventListener("click", () => {
      const link = snapshot?.relayState?.remotePairUrl || "";
      if (link) {
        void navigator.clipboard?.writeText(link).catch(() => {});
        showToast("Tautan penyandingan publik terenkripsi tersalin");
      }
    });
    document.getElementById("btn-reset-relay-secrets")?.addEventListener("click", () => {
      if (!confirm("Atur ulang kunci penyandingan? Kode QR lama dan HP yang tersanding langsung terputus dan harus pindai lagi.")) return;
      void runAction(() => api.resetRelaySecrets());
    });
  }

  if (modal?.kind === "downloads") {
    document.querySelectorAll<HTMLElement>("[data-cancel-download]").forEach((el) => {
      el.onclick = () => void runAction(() => api.cancelDownload(el.dataset.cancelDownload!));
    });
    document.querySelectorAll<HTMLElement>("[data-reveal-download]").forEach((el) => {
      el.onclick = () => void runAction(() => api.revealDownload(el.dataset.revealDownload!));
    });
    document.getElementById("btn-open-downloads-dir")?.addEventListener("click", () => {
      void runAction(() => api.revealDownload(""));
    });
    document.getElementById("btn-clear-downloads")?.addEventListener("click", () => {
      void runAction(async () => {
        await api.clearFinishedDownloads();
        if ((snapshot?.downloads || []).length === 0) await openModal(null);
      });
    });
  }

  if (modal?.kind === "update") {
    document.getElementById("btn-dismiss-update-later")?.addEventListener("click", closeCurrentModal);
    document.getElementById("btn-modal-recheck")?.addEventListener("click", () => {
      void runAction(() => api.checkForUpdates(false));
    });
    document.getElementById("btn-install-update-now")?.addEventListener("click", () => {
      void runAction(() => api.installUpdate());
    });
    document.getElementById("btn-open-release-url")?.addEventListener("click", () => {
      const url = snapshot?.updateState?.releaseUrl;
      if (url) void runAction(() => api.openExternalUrl(url));
    });
  }

  if (modal?.kind === "account") {
    const m = modal;
    document.getElementById("btn-test-proxy")?.addEventListener("click", () => {
      const proxy = (document.getElementById("m-acc-proxy") as HTMLInputElement)?.value || "";
      m.alias = (document.getElementById("m-acc-alias") as HTMLInputElement)?.value || "";
      m.email = (document.getElementById("m-acc-email") as HTMLInputElement)?.value || m.email || "";
      m.note = (document.getElementById("m-acc-note") as HTMLInputElement)?.value || "";
      m.tags = (document.getElementById("m-acc-tags") as HTMLInputElement)?.value || "";
      m.proxyUrl = proxy;
      m.timezone = (document.getElementById("m-acc-tz") as HTMLInputElement)?.value || "";
      m.cookieText = (document.getElementById("m-acc-cookie") as HTMLTextAreaElement)?.value || "";
      m.proxyTestMsg = "Mengetes kecepatan…";
      render();
      void runAction(async () => {
        const res = await api.testProxy(proxy);
        m.proxyTestMsg = res.message;
        render();
      });
    });

    document.getElementById("btn-submit-account")?.addEventListener("click", () => {
      const alias = (document.getElementById("m-acc-alias") as HTMLInputElement)?.value || "";
      const emailEl = document.getElementById("m-acc-email") as HTMLInputElement | null;
      const email = emailEl ? emailEl.value.trim() : undefined;
      const note = (document.getElementById("m-acc-note") as HTMLInputElement)?.value || "";
      const tagsRaw = (document.getElementById("m-acc-tags") as HTMLInputElement)?.value || "";
      const tags = tagsRaw
        .split(/[,，、;；]+/)
        .map((t) => t.trim())
        .filter(Boolean);
      const proxyUrl = (document.getElementById("m-acc-proxy") as HTMLInputElement)?.value || "";
      const timezone = (document.getElementById("m-acc-tz") as HTMLInputElement)?.value || "";
      const cookieText = (document.getElementById("m-acc-cookie") as HTMLTextAreaElement)?.value || "";
      void runAction(async () => {
        if (m.editingId) {
          await api.updateAccount({
            accountId: m.editingId,
            alias,
            email: emailEl ? (email || null) : undefined,
            note,
            tags,
            proxyUrl: proxyUrl || null,
            timezone: timezone || null,
            cookieText: cookieText || undefined,
          });
        } else {
          await api.createAccount({ alias, note, tags, proxyUrl, timezone, cookieText });
        }
        await openModal(null);
      });
    });
  }

  if (modal?.kind === "quick_prompts") {
    const m = modal;
    document.querySelectorAll<HTMLElement>("[data-edit-prompt]").forEach((el) => {
      el.onclick = () => {
        const qp = (snapshot?.quickPrompts || []).find((p) => p.id === el.dataset.editPrompt);
        if (!qp) return;
        m.editingId = qp.id;
        m.label = qp.label;
        m.content = qp.content;
        render();
      };
    });
    document.querySelectorAll<HTMLElement>("[data-delete-prompt]").forEach((el) => {
      el.onclick = () => {
        void runAction(() => api.deleteQuickPrompt(el.dataset.deletePrompt!));
      };
    });
    document.getElementById("btn-submit-prompt")?.addEventListener("click", () => {
      const label = (document.getElementById("m-qp-label") as HTMLInputElement)?.value || "";
      const content = (document.getElementById("m-qp-content") as HTMLTextAreaElement)?.value || "";
      void runAction(async () => {
        await api.upsertQuickPrompt({ id: m.editingId || undefined, label, content });
        m.editingId = null;
        m.label = "";
        m.content = "";
        render();
      });
    });
  }

  if (modal?.kind === "group") {
    const m = modal;
    document.getElementById("btn-submit-group")?.addEventListener("click", () => {
      const name = (document.getElementById("m-grp-name") as HTMLInputElement)?.value || "";
      const members: MemberKey[] = [];
      document.querySelectorAll<HTMLInputElement>("[data-grp-member]:checked").forEach((cb) => {
        const [kind, id] = cb.dataset.grpMember!.split(":") as [MemberKind, string];
        members.push({ kind, id });
      });
      void runAction(async () => {
        if (m.editingId) await api.updateGroupChat(m.editingId, name, members);
        else await api.createGroupChat(name, members);
        await openModal(null);
      });
    });
  }

  if (modal?.kind === "external_agents") {
    const m = modal;
    document.getElementById("m-ext-kind")?.addEventListener("change", (e) => {
      m.agentKind = (e.target as HTMLSelectElement).value as ExternalAgentKind;
      render();
    });
    document.querySelectorAll<HTMLElement>("[data-ext-preset]").forEach((el) => {
      el.onclick = () => {
        const p = el.dataset.extPreset;
        if (p === "openai") Object.assign(m, { agentKind: "openai_api", name: "GPT-4o", baseUrl: "https://api.openai.com/v1", model: "gpt-4o" });
        if (p === "deepseek") Object.assign(m, { agentKind: "openai_api", name: "DeepSeek", baseUrl: "https://api.deepseek.com/v1", model: "deepseek-chat" });
        if (p === "ollama") Object.assign(m, { agentKind: "openai_api", name: "Ollama-Qwen", baseUrl: "http://127.0.0.1:11434/v1", model: "qwen2.5:14b" });
        if (p === "claude") Object.assign(m, { agentKind: "local_cli", name: "Claude-Code", command: "claude", args: "-p" });
        if (p === "codex") Object.assign(m, { agentKind: "local_cli", name: "Codex-CLI", command: "codex", args: "exec {prompt}" });
        render();
      };
    });
    document.querySelectorAll<HTMLElement>("[data-del-ext]").forEach((el) => {
      el.onclick = () => {
        void runAction(() => api.deleteExternalAgent(el.dataset.delExt!));
      };
    });
    document.getElementById("btn-submit-ext")?.addEventListener("click", () => {
      const name = (document.getElementById("m-ext-name") as HTMLInputElement)?.value || "";
      const baseUrl = (document.getElementById("m-ext-url") as HTMLInputElement)?.value || "";
      const model = (document.getElementById("m-ext-model") as HTMLInputElement)?.value || "";
      const apiKey = (document.getElementById("m-ext-key") as HTMLInputElement)?.value || "";
      const command = (document.getElementById("m-ext-cmd") as HTMLInputElement)?.value || "";
      const argsRaw = (document.getElementById("m-ext-args") as HTMLInputElement)?.value || "";
      const workdir = (document.getElementById("m-ext-workdir") as HTMLInputElement)?.value || "";
      void runAction(async () => {
        await api.upsertExternalAgent({
          kind: m.agentKind,
          name,
          baseUrl,
          apiKey,
          model,
          command,
          args: argsRaw.split(/\s+/).filter(Boolean),
          workdir: workdir || null,
        });
        m.name = "";
        render();
      }, "Agen eksternal ditambahkan");
    });
  }

  if (modal?.kind === "group_knowledge") {
    const m = modal;
    const syncDrafts = () => {
      const ctxEl = document.getElementById("m-gk-ctx") as HTMLTextAreaElement | null;
      if (ctxEl) m.sharedContext = ctxEl.value;
      document.querySelectorAll<HTMLInputElement>("[data-gk-role]").forEach((inp) => {
        m.memberRoles[inp.dataset.gkRole!] = inp.value;
      });
    };
    document.querySelectorAll<HTMLElement>("[data-gk-tab]").forEach((el) => {
      el.onclick = () => {
        syncDrafts();
        m.tab = el.dataset.gkTab as "context" | "skills" | "roles";
        render();
      };
    });
    document.querySelectorAll<HTMLElement>("[data-gk-import-skill]").forEach((el) => {
      el.onclick = () => {
        const sk = snapshot?.skills.find((s) => s.id === el.dataset.gkImportSkill);
        if (!sk) return;
        m.sharedSkills.push({
          id: crypto.randomUUID(),
          name: sk.name,
          description: sk.description,
          content: sk.content,
          enabled: true,
          globalSkillId: sk.id,
        });
        render();
      };
    });
    document.querySelectorAll<HTMLInputElement>("[data-gk-toggle-skill]").forEach((el) => {
      el.onchange = () => {
        const idx = Number(el.dataset.gkToggleSkill);
        if (m.sharedSkills[idx]) m.sharedSkills[idx].enabled = el.checked;
      };
    });
    document.querySelectorAll<HTMLElement>("[data-gk-del-skill]").forEach((el) => {
      el.onclick = () => {
        m.sharedSkills.splice(Number(el.dataset.gkDelSkill), 1);
        render();
      };
    });
    document.getElementById("btn-submit-gk")?.addEventListener("click", () => {
      syncDrafts();
      const memberRoles = Object.entries(m.memberRoles)
        .filter(([, role]) => role.trim())
        .map(([keyStr, role]) => {
          const [kind, id] = keyStr.split(":") as [MemberKind, string];
          return { member: { kind, id }, role };
        });
      void runAction(async () => {
        await api.updateGroupKnowledge({
          groupId: m.groupId,
          sharedContext: m.sharedContext,
          sharedSkills: m.sharedSkills,
          memberRoles,
        });
        await openModal(null);
      }, "Pengetahuan & skill grup chat tersimpan");
    });
  }

  if (modal?.kind === "skill_editor") {
    const m = modal;
    document.getElementById("btn-submit-skill")?.addEventListener("click", () => {
      void runAction(async () => {
        await api.upsertSkill({
          id: m.editingId || undefined,
          name: (document.getElementById("m-sk-name") as HTMLInputElement).value,
          slug: (document.getElementById("m-sk-slug") as HTMLInputElement).value,
          category: (document.getElementById("m-sk-cat") as HTMLInputElement).value,
          scope: (document.getElementById("m-sk-scope") as HTMLSelectElement).value as SkillScope,
          description: (document.getElementById("m-sk-desc") as HTMLInputElement).value,
          content: (document.getElementById("m-sk-content") as HTMLTextAreaElement).value,
        });
        await openModal(null);
      }, "Skill tersimpan");
    });
  }

  if (modal?.kind === "plugin_install") {
    const m = modal;
    document.getElementById("btn-fill-sample-plugin")?.addEventListener("click", () => {
      m.rawJson = SAMPLE_CUSTOM_PLUGIN_MANIFEST;
      render();
    });
    document.getElementById("btn-submit-plugin")?.addEventListener("click", () => {
      const raw = (document.getElementById("m-pl-json") as HTMLTextAreaElement).value;
      void runAction(async () => {
        await api.installCustomPlugin(raw);
        await openModal(null);
      });
    });
  }

  if (modal?.kind === "plugin_config") {
    const m = modal;
    document.getElementById("btn-submit-plugin-cfg")?.addEventListener("click", () => {
      void runAction(async () => {
        if (m.pluginId === "builtin-auto-approve") {
          const cooldownMs = Number((document.getElementById("m-pc-cooldown") as HTMLInputElement).value || 4000);
          const extraDangerKeywords = (document.getElementById("m-pc-danger") as HTMLInputElement).value || "";
          await api.updatePluginConfig(m.pluginId, { cooldownMs, extraDangerKeywords });
        } else if (m.pluginId === "builtin-quota-keepalive") {
          const intervalMins = Number((document.getElementById("m-pc-interval") as HTMLInputElement).value || 15);
          await api.updatePluginConfig(m.pluginId, { intervalMins });
        } else {
          const css = (document.getElementById("m-pc-css") as HTMLTextAreaElement).value || "";
          await api.updatePluginConfig(m.pluginId, {}, css);
        }
        await openModal(null);
      });
    });
  }
}

// Global Native macOS Titlebar Drag, Double-Click Zoom & ⌘\ Sidebar Toggle
function setupNativeWindowInteractions(): void {
  const isInteractiveTarget = (target: EventTarget | null): boolean => {
    const el = target instanceof HTMLElement ? target : null;
    if (!el) return true;
    return Boolean(el.closest("button, a, input, select, textarea, [data-no-drag]"));
  };

  document.addEventListener("mousedown", (e) => {
    if (e.button !== 0 || e.detail > 1) return;
    const el = e.target instanceof HTMLElement ? e.target : null;
    if (!el?.closest("[data-window-drag]")) return;
    if (isInteractiveTarget(el)) return;
    e.preventDefault();
    void api.startWindowDrag();
  });

  document.addEventListener("dblclick", (e) => {
    const el = e.target instanceof HTMLElement ? e.target : null;
    if (!el?.closest("[data-window-drag]")) return;
    if (isInteractiveTarget(el)) return;
    void api.toggleWindowZoom();
  });

  document.addEventListener("keydown", (e) => {
    const mod = e.metaKey || e.ctrlKey;
    if (!mod || e.altKey) return;
    if (e.key === "\\") {
      e.preventDefault();
      void toggleSidebar();
      return;
    }
    if (isWinPlatform() && snapshot && snapshot.accounts.length > 0 && !modal) {
      if (e.key >= "1" && e.key <= "9") {
        const idx = Number(e.key) - 1;
        if (idx < snapshot.accounts.length) {
          e.preventDefault();
          void runAction(() => api.selectAccount(snapshot!.accounts[idx].id));
        }
      } else if (e.key === "[" || e.key === "]") {
        const cur = snapshot.accounts.findIndex((a) => a.id === snapshot!.activeAccountId);
        const len = snapshot.accounts.length;
        const nextIdx = e.key === "[" ? (cur <= 0 ? len - 1 : cur - 1) : (cur < 0 ? 0 : (cur + 1) % len);
        e.preventDefault();
        void runAction(() => api.selectAccount(snapshot!.accounts[nextIdx].id));
      }
    }
  });
}

function patchUpdateProgressInPlace(next: ManagerSnapshot): boolean {
  const prevUpd = snapshot?.updateState;
  const nextUpd = next.updateState;
  if (!prevUpd || !nextUpd) return false;
  const bothUpdating =
    (prevUpd.status === "downloading" || prevUpd.status === "installing") &&
    (nextUpd.status === "downloading" || nextUpd.status === "installing");
  if (!bothUpdating) return false;
  if (snapshot?.activeSection !== next.activeSection) return false;
  if (snapshot?.notice !== next.notice) return false;

  const pct = Math.round((nextUpd.progress || 0) * 100);
  const bars = document.querySelectorAll<HTMLElement>("[data-upd-progress-bar]");
  if (bars.length === 0) return false;

  bars.forEach((bar) => {
    bar.style.width = `${pct}%`;
  });
  document.querySelectorAll<HTMLElement>("[data-upd-progress-pct]").forEach((el) => {
    el.textContent = `${pct}%`;
  });
  document.querySelectorAll<HTMLElement>("[data-upd-progress-msg]").forEach((el) => {
    el.textContent = nextUpd.message || "Memperbarui otomatis…";
  });
  const topPill = document.getElementById("btn-open-update-modal");
  if (topPill) topPill.innerHTML = `${ICO.download} Memperbarui ${pct}%`;
  const setBtn = document.getElementById("btn-open-update-modal-settings");
  if (setBtn) setBtn.innerHTML = `${ICO.download} Memperbarui ${pct}%`;
  return true;
}

function patchDownloadProgressInPlace(next: ManagerSnapshot): boolean {
  const prevDls = snapshot?.downloads || [];
  const nextDls = next.downloads || [];
  if (prevDls.length === 0 || prevDls.length !== nextDls.length) return false;
  if (snapshot?.activeSection !== next.activeSection) return false;
  if (snapshot?.notice !== next.notice) return false;
  if (snapshot?.activeAccountId !== next.activeAccountId) return false;
  const sameShape = prevDls.every((d, i) => d.id === nextDls[i].id && d.status === nextDls[i].status);
  if (!sameShape) return false;
  const hasActive = nextDls.some((d) => d.status === "downloading");
  if (!hasActive) return false;

  const summary = summarizeDownloads(nextDls);
  const metaEl = document.querySelector<HTMLElement>("[data-dl-pill-meta]");
  const barEl = document.querySelector<HTMLElement>("[data-dl-pill-bar]");
  if (metaEl) metaEl.textContent = summary.metaText;
  if (barEl) {
    barEl.classList.toggle("indeterminate", !summary.hasKnownTotal);
    barEl.style.width = `${summary.hasKnownTotal ? summary.pct.toFixed(1) : "38"}%`;
  }

  for (const d of nextDls) {
    if (d.status !== "downloading") continue;
    const hasTot = (d.totalBytes || 0) > 0;
    const pct = hasTot ? Math.min(100, Math.round((d.receivedBytes / d.totalBytes) * 100)) : 0;
    const itemMeta = document.querySelector<HTMLElement>(`[data-dl-item-meta="${d.id}"]`);
    if (itemMeta) {
      itemMeta.textContent = hasTot
        ? `${formatDownloadSize(d.receivedBytes)} / ${formatDownloadSize(d.totalBytes)} (${pct}%)`
        : `${formatDownloadSize(d.receivedBytes)} · Mengunduh…`;
    }
    const itemBar = document.querySelector<HTMLElement>(`[data-dl-item-bar="${d.id}"]`);
    if (itemBar) {
      itemBar.classList.toggle("syncing", !hasTot);
      itemBar.style.width = `${hasTot ? pct : 36}%`;
    }
  }
  return Boolean(metaEl || modal?.kind === "downloads");
}

async function init(): Promise<void> {
  setupNativeWindowInteractions();
  api.onSnapshot((next) => {
    document.documentElement.dataset.platform = next.platform || "darwin";
    if (patchUpdateProgressInPlace(next) || patchDownloadProgressInPlace(next)) {
      snapshot = next;
      return;
    }
    snapshot = next;
    render();
    maybeAutoPromptUpdate(next);
  });
  snapshot = await api.getSnapshot();
  document.documentElement.dataset.platform = snapshot.platform || "darwin";
  render();
  maybeAutoPromptUpdate(snapshot);
}

void init();
