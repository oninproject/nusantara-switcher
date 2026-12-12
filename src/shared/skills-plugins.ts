import type {
  PluginRecord,
  PluginSlashCommand,
  PluginWebhookAction,
  SkillRecord,
  SkillScope,
} from "./types";

function shortRandHex(len = 6): string {
  return Math.random().toString(16).slice(2, 2 + len).padEnd(len, "0");
}

export function slugifySkillName(name: string): string {
  const cleaned = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned.slice(0, 32) || "skill";
}

export const BUILTIN_SKILL_PRESETS: Array<{
  id: string;
  name: string;
  slug: string;
  description: string;
  category: string;
  scope: SkillScope;
  content: string;
}> = [
  {
    id: "preset-concise-zh",
    name: "Bahasa Indonesia Super Ringkas",
    slug: "concise",
    description: "Balasan hanya kesimpulan dan poin penting — tanpa salam atau pembuka.",
    category: "Umum",
    scope: "global",
    content: "Selalu balas dalam Bahasa Indonesia; sampaikan kesimpulan, alasan utama, dan rencana yang bisa dijalankan langsung, tanpa basa-basi atau pembuka berlebih.",
  },
  {
    id: "preset-arch-review",
    name: "Tinjauan Arsitektur & Risiko",
    slug: "arch-review",
    description: "Tinjau dari empat sisi: stabilitas, kasus tepi, keamanan, dan kinerja.",
    category: "Teknik",
    scope: "global",
    content:
      "Saat menganalisis usulan teknis, utamakan kasus tepi, balapan konkurensi, keamanan izin, dan pemakaian sumber daya; sampaikan trade-off, risiko potensial, dan perbaikan yang bisa dijalankan dengan jelas.",
  },
  {
    id: "preset-fact-check",
    name: "Cek Silang Fakta",
    slug: "fact-check",
    description: "Tunjukkan dulu kekeliruan di pesan atau premis sebelumnya, lalu tambahkan kesimpulan baru.",
    category: "Tinjauan",
    scope: "group_chat",
    content:
      "Bila konteks bersama atau pesan anggota sebelumnya berisi kesalahan fakta, kontradiksi logika, asumsi keliru, atau kelalaian, tunjukkan dan betulkan satu per satu sebelum memberi penilaian tambahanmu.",
  },
  {
    id: "preset-deep-research",
    name: "Laporan Riset Mendalam",
    slug: "research",
    description: "Keluaran terstruktur: latar, tabel perbandingan multi-sisi, kesimpulan utama, dan sumber.",
    category: "Riset",
    scope: "global",
    content:
      "Jawab sebagai laporan riset terstruktur: 1) Ringkasan kesimpulan utama (maks 3); 2) Tabel perbandingan sisi-sisi penting; 3) Risiko dan titik buta; 4) Langkah berikutnya yang disarankan.",
  },
  {
    id: "preset-code-refactor",
    name: "Ahli Refaktor Kode",
    slug: "refactor",
    description: "Fokus pada keterbacaan, modularitas, keamanan tipe, dan perubahan minimal.",
    category: "Teknik",
    scope: "muse_chat",
    content:
      "Saat meninjau atau merefaktor kode, ikuti prinsip perubahan minimal: utamakan membuang bug tersembunyi, cacat kasus tepi, dan logika ganda; jaga antarmuka tetap kompatibel ke belakang, sertakan catatan perubahan penting dan saran pengujian.",
  },
];

export function createDefaultBuiltinPlugins(nowMs = Date.now()): PluginRecord[] {
  return [
    {
      id: "builtin-auto-approve",
      name: "Persetujuan Izin Alat Otomatis",
      version: "1.0.0",
      description:
        "Otomatis mendeteksi pop-up izin alat/perintah sekali pakai di halaman Muse dan mengklik “Allow”, sambil tegas memblokir aksi berisiko tinggi seperti menghapus, keluar akun, membayar, atau ganti kata sandi.",
      author: "Nusantara Switcher",
      builtin: true,
      enabled: false,
      category: "automation",
      config: {
        preferSingleAllow: true,
        cooldownMs: 4000,
        extraDangerKeywords: "",
      },
      updatedAtMs: nowMs,
    },
    {
      id: "builtin-quick-skill-palette",
      name: "Pintasan Skill di Halaman (/slash)",
      version: "1.0.0",
      description:
        "Ketik / di kotak tulis Muse buat memicu pelengkap pintasan Skill global dan plugin, mengembangkan templat skill sekali klik, dan menyuntik cepat dari pojok kanan atas.",
      author: "Nusantara Switcher",
      builtin: true,
      enabled: true,
      category: "prompt",
      config: {
        triggerPrefix: "/",
        showFloatingHint: true,
      },
      slashCommands: [
        {
          command: "summary",
          title: "Ringkas Poin Penting",
          description: "Saring isi sekarang jadi 3–5 kesimpulan utama",
          template: "Saring isi berikut jadi 3–5 kesimpulan utama dan daftar tindak lanjutnya:\n\n{{input}}",
        },
        {
          command: "translate",
          title: "Terjemahan Indonesia–Inggris",
          description: "Deteksi bahasa otomatis dan beri terjemahan alami yang lancar",
          template: "Terjemahkan isi berikut secara alami dan lancar (Indonesia ke Inggris; bahasa lain ke Bahasa Indonesia), jaga istilah tetap akurat:\n\n{{input}}",
        },
      ],
      updatedAtMs: nowMs,
    },
    {
      id: "builtin-conversation-exporter",
      name: "Ekspor Chat Muse ke Markdown",
      version: "1.0.0",
      description: "Ambil riwayat pesan lengkap percakapan Muse sekarang sekali klik dan ekspor sebagai file Markdown terstruktur atau salin ke clipboard.",
      author: "Nusantara Switcher",
      builtin: true,
      enabled: true,
      category: "automation",
      config: {
        includeTimestamp: true,
        includeUrlHeader: true,
      },
      updatedAtMs: nowMs,
    },
    {
      id: "builtin-custom-theme-css",
      name: "Peningkatan Tata Letak & Gaya Halaman Muse",
      version: "1.0.0",
      description: "Suntikkan CSS khusus dengan aman ke halaman Muse (mis. chat lebar, tata letak ringkas, sembunyikan banner berlebih).",
      author: "Nusantara Switcher",
      builtin: true,
      enabled: false,
      category: "ui",
      config: {
        wideChat: true,
        maxWidthPx: 1080,
      },
      customCss:
        "/* Muse baca layar lebar */\nmain [class*='max-w-'] { max-width: 1080px !important; }",
      updatedAtMs: nowMs,
    },
    {
      id: "builtin-quota-keepalive",
      name: "Jaga Aktif Latar & Cek Kuota Otomatis",
      version: "1.0.0",
      description: "Berkala mengecek keabsahan sesi dan kuota langganan/ekstra akun Muse yang login, dengan pemisahan proxy sama buat menghindari pembatasan laju.",
      author: "Nusantara Switcher",
      builtin: true,
      enabled: true,
      category: "automation",
      config: {
        intervalMins: 15,
        isolateSameProxy: true,
      },
      updatedAtMs: nowMs,
    },
  ];
}

export function ensureBuiltinPlugins(existing: PluginRecord[]): PluginRecord[] {
  const defaults = createDefaultBuiltinPlugins();
  const byId = new Map(existing.map((p) => [p.id, p]));
  const result: PluginRecord[] = [];
  for (const def of defaults) {
    const prev = byId.get(def.id);
    if (prev) {
      result.push({
        ...def,
        ...prev,
        builtin: true,
        config: { ...def.config, ...(prev.config || {}) },
      });
      byId.delete(def.id);
    } else {
      result.push(def);
    }
  }
  for (const custom of byId.values()) {
    if (!custom.builtin) {
      result.push(custom);
    }
  }
  return result;
}

/**
 * Parses a standard SKILL.md document with optional YAML frontmatter:
 * ---
 * name: Code Review
 * description: Review PRs carefully
 * slug: code-review
 * category: Engineering
 * scope: global
 * ---
 * # Instructions ...
 */
export function parseSkillMarkdown(
  raw: string,
  fallbackName = "Skill tanpa nama",
  sourcePath: string | null = null
): Omit<SkillRecord, "id" | "updatedAtMs"> {
  const text = raw.replace(/^\uFEFF/, "").trim();
  if (!text) {
    throw new Error("Isi SKILL.md kosong");
  }

  let frontmatter: Record<string, string> = {};
  let body = text;

  const fmMatch = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (fmMatch) {
    const yamlBlock = fmMatch[1];
    body = fmMatch[2].trim();
    for (const line of yamlBlock.split(/\r?\n/)) {
      const m = line.match(/^\s*([a-zA-Z0-9_-]+)\s*:\s*(.*)$/);
      if (!m) continue;
      const key = m[1].toLowerCase();
      let val = m[2].trim();
      if (
        (val.startsWith('"') && val.endsWith('"')) ||
        (val.startsWith("'") && val.endsWith("'"))
      ) {
        val = val.slice(1, -1);
      }
      frontmatter[key] = val;
    }
  }

  let name = (frontmatter.name || "").trim();
  if (!name) {
    const h1 = body.match(/^#\s+(.+)$/m);
    name = h1 ? h1[1].trim() : fallbackName;
  }
  name = name.slice(0, 48);

  const description = (frontmatter.description || "").trim().slice(0, 160);
  const category = (frontmatter.category || "Khusus").trim().slice(0, 24);
  const rawScope = (frontmatter.scope || "global").trim().toLowerCase();
  const scope: SkillScope =
    rawScope === "muse_chat" || rawScope === "group_chat" ? rawScope : "global";
  const slug = slugifySkillName(frontmatter.slug || name);
  const content = body.slice(0, 6000);
  if (!content) {
    throw new Error(`Skill "${name}" tidak punya isi instruksi`);
  }

  return {
    name,
    slug,
    description,
    category,
    content,
    enabled: frontmatter.enabled !== "false",
    scope,
    sourcePath,
    pluginId: null,
  };
}

export function serializeSkillMarkdown(skill: Pick<SkillRecord, "name" | "slug" | "description" | "category" | "scope" | "enabled" | "content">): string {
  const esc = (s: string) => s.replace(/\r?\n/g, " ").replace(/"/g, '\\"');
  return [
    "---",
    `name: "${esc(skill.name)}"`,
    `slug: "${esc(skill.slug)}"`,
    `description: "${esc(skill.description)}"`,
    `category: "${esc(skill.category)}"`,
    `scope: "${skill.scope}"`,
    `enabled: ${skill.enabled ? "true" : "false"}`,
    "---",
    "",
    skill.content.trim(),
    "",
  ].join("\n");
}

export function renderMacroTemplate(
  template: string,
  vars: {
    input?: string;
    selection?: string;
    url?: string;
    account?: string;
    date?: string;
  }
): string {
  const nowDate = vars.date || new Date().toISOString().slice(0, 10);
  return template
    .replace(/\{\{\s*input\s*\}\}/gi, vars.input ?? "")
    .replace(/\{\{\s*selection\s*\}\}/gi, vars.selection ?? "")
    .replace(/\{\{\s*url\s*\}\}/gi, vars.url ?? "")
    .replace(/\{\{\s*account\s*\}\}/gi, vars.account ?? "")
    .replace(/\{\{\s*date\s*\}\}/gi, nowDate);
}

export function validateAndNormalizePluginManifest(rawJson: string): PluginRecord {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson.trim());
  } catch (err) {
    throw new Error(`Sintaks JSON plugin tidak valid: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Manifest plugin harus berupa objek JSON");
  }
  const obj = parsed as Record<string, unknown>;
  const name = typeof obj.name === "string" ? obj.name.trim().slice(0, 48) : "";
  if (!name) throw new Error("Plugin tidak punya kolom nama yang valid");

  const rawId = typeof obj.id === "string" ? obj.id.trim() : "";
  const id =
    rawId && !rawId.startsWith("builtin-")
      ? rawId.replace(/[^a-zA-Z0-9._-]/g, "-").slice(0, 48)
      : `plugin-${slugifySkillName(name)}-${shortRandHex(6)}`;

  const version = typeof obj.version === "string" && obj.version.trim() ? obj.version.trim().slice(0, 24) : "1.0.0";
  const description = typeof obj.description === "string" ? obj.description.trim().slice(0, 240) : "";
  const author = typeof obj.author === "string" && obj.author.trim() ? obj.author.trim().slice(0, 48) : "Khusus";

  const rawCat = typeof obj.category === "string" ? obj.category.trim().toLowerCase() : "bundle";
  const category: PluginRecord["category"] =
    rawCat === "automation" || rawCat === "ui" || rawCat === "prompt" || rawCat === "connector"
      ? rawCat
      : "bundle";

  const customCss =
    typeof obj.customCss === "string" && obj.customCss.trim()
      ? obj.customCss.slice(0, 20_000)
      : undefined;

  const slashCommands: PluginSlashCommand[] = [];
  if (Array.isArray(obj.slashCommands)) {
    for (const item of obj.slashCommands) {
      if (!item || typeof item !== "object") continue;
      const sc = item as Record<string, unknown>;
      const command = String(sc.command ?? "")
        .trim()
        .replace(/^\/+/, "")
        .replace(/\s+/g, "-")
        .slice(0, 32);
      const template = String(sc.template ?? "").trim().slice(0, 4000);
      if (!command || !template) continue;
      slashCommands.push({
        command,
        title: String(sc.title ?? command).trim().slice(0, 48),
        description: String(sc.description ?? "").trim().slice(0, 120),
        template,
      });
    }
  }

  const webhooks: PluginWebhookAction[] = [];
  if (Array.isArray(obj.webhooks)) {
    for (const item of obj.webhooks) {
      if (!item || typeof item !== "object") continue;
      const wh = item as Record<string, unknown>;
      const wName = String(wh.name ?? "").trim().slice(0, 48);
      const wUrl = String(wh.url ?? "").trim();
      if (!wName || !wUrl) continue;
      let parsedUrl: URL;
      try {
        parsedUrl = new URL(wUrl);
      } catch {
        throw new Error(`Format URL webhook "${wName}" tidak valid`);
      }
      const isLocalHttp =
        parsedUrl.protocol === "http:" &&
        ["localhost", "127.0.0.1", "::1", "[::1]"].includes(parsedUrl.hostname.toLowerCase());
      if (parsedUrl.protocol !== "https:" && !isLocalHttp) {
        throw new Error(`Webhook "${wName}" hanya boleh https:// atau http://localhost lokal`);
      }
      const method = String(wh.method ?? "POST").toUpperCase() === "GET" ? "GET" : "POST";
      const insertRaw = String(wh.insertMode ?? "append_composer");
      const insertMode: PluginWebhookAction["insertMode"] =
        insertRaw === "copy" || insertRaw === "notify" ? insertRaw : "append_composer";
      const headers: Record<string, string> = {};
      if (wh.headers && typeof wh.headers === "object" && !Array.isArray(wh.headers)) {
        for (const [k, v] of Object.entries(wh.headers as Record<string, unknown>)) {
          if (k.trim() && typeof v === "string") headers[k.trim()] = v;
        }
      }
      webhooks.push({
        id:
          typeof wh.id === "string" && wh.id.trim()
            ? wh.id.trim().slice(0, 48)
            : `wh-${shortRandHex(8)}`,
        name: wName,
        description: String(wh.description ?? "").trim().slice(0, 120),
        url: parsedUrl.toString(),
        method,
        headers,
        bodyTemplate:
          typeof wh.bodyTemplate === "string"
            ? wh.bodyTemplate.slice(0, 4000)
            : '{"input": "{{input}}", "account": "{{account}}"}',
        insertMode,
      });
    }
  }

  const bundledSkills: PluginRecord["bundledSkills"] = [];
  if (Array.isArray(obj.bundledSkills)) {
    for (const item of obj.bundledSkills) {
      if (!item || typeof item !== "object") continue;
      const sk = item as Record<string, unknown>;
      const sName = String(sk.name ?? "").trim().slice(0, 48);
      const sContent = String(sk.content ?? "").trim().slice(0, 6000);
      if (!sName || !sContent) continue;
      bundledSkills.push({
        name: sName,
        slug: typeof sk.slug === "string" && sk.slug.trim() ? slugifySkillName(sk.slug) : slugifySkillName(sName),
        description: String(sk.description ?? "").trim().slice(0, 160),
        category: typeof sk.category === "string" && sk.category.trim() ? sk.category.trim().slice(0, 24) : name,
        content: sContent,
      });
    }
  }

  if (!customCss && slashCommands.length === 0 && webhooks.length === 0 && bundledSkills.length === 0) {
    throw new Error("Plugin khusus harus berisi minimal satu dari customCss, slashCommands, webhooks, atau bundledSkills");
  }

  return {
    id,
    name,
    version,
    description,
    author,
    builtin: false,
    enabled: obj.enabled !== false,
    category,
    config:
      obj.config && typeof obj.config === "object" && !Array.isArray(obj.config)
        ? (obj.config as Record<string, unknown>)
        : {},
    customCss,
    slashCommands: slashCommands.length > 0 ? slashCommands : undefined,
    webhooks: webhooks.length > 0 ? webhooks : undefined,
    bundledSkills: bundledSkills.length > 0 ? bundledSkills : undefined,
    updatedAtMs: Date.now(),
  };
}

export const SAMPLE_CUSTOM_PLUGIN_MANIFEST = JSON.stringify(
  {
    id: "muse-dev-toolkit",
    name: "Kit Produktivitas Pengembang Muse",
    version: "1.0.0",
    author: "Komunitas",
    category: "bundle",
    description: "Berisi perintah slash tinjauan kode, CSS baca ringkas, dan paket skill tinjauan PR.",
    customCss: "/* Tinggi baris percakapan lebih ringkas */\nmain p { line-height: 1.62; }",
    slashCommands: [
      {
        command: "pr-review",
        title: "Tinjau Perubahan PR",
        description: "Keluarkan masukan tinjauan kode berdasarkan tingkat keparahan",
        template:
          "Tinjau perubahan kode berikut, kelompokkan sebagai [Masalah penghambat / Risiko potensial / Saran gaya], dan beri kode perbaikannya:\n\n{{input}}",
      },
    ],
    bundledSkills: [
      {
        name: "Pola Pikir Cek Tipe Ketat",
        slug: "strict-types",
        description: "Periksa eksplisit nilai null, jalur error, dan tipe kasus tepi saat menjawab pertanyaan pemrograman.",
        category: "Teknik",
        content: "Saat menulis atau menganalisis kode, periksa eksplisit null/undefined, pengecualian async, dan balapan konkurensi — jangan pernah lewatkan penanganan error.",
      },
    ],
  },
  null,
  2
);
