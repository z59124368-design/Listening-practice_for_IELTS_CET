(() => {
  "use strict";

  const PROVIDER_PRESETS = {
    deepseek: { base_url: "https://api.deepseek.com/v1", model: "deepseek-chat" },
    openai: { base_url: "https://api.openai.com/v1", model: "gpt-4o-mini" },
    qwen: { base_url: "https://dashscope.aliyuncs.com/compatible-mode/v1", model: "qwen-plus" },
    kimi: { base_url: "https://api.moonshot.cn/v1", model: "moonshot-v1-8k" },
    siliconflow: { base_url: "https://api.siliconflow.cn/v1", model: "Qwen/Qwen2.5-7B-Instruct" },
  };

  const TRANSLATE_BATCH_SIZE = 15;
  const HEARTBEAT_INTERVAL_MS = 10000;

  function readStorage(key, fallback = null) {
    try {
      const val = localStorage.getItem(key);
      return val === null ? fallback : val;
    } catch (_) {
      return fallback;
    }
  }

  function writeStorage(key, value) {
    try {
      localStorage.setItem(key, value);
    } catch (_) {}
  }

  function createClientId() {
    if (typeof crypto !== "undefined" && crypto.randomUUID) {
      return crypto.randomUUID();
    }
    return `c-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`;
  }

  const state = {
    projects: [],
    currentProject: null,
    spokenSentences: [],
    activeSentenceId: null,
    playMode: "continuous", // "continuous" | "single" | "loop"
    soloOverride: null,     // { id, start, end, mode: "once" | "loop" }
    autoScroll: true,
    userScrolling: false,
    blindMode: false,
    showTranslation: readStorage("ls.showTranslation", "1") !== "0",
    notesOnly: false,
    sidebarCollapsed: readStorage("ls.sidebarCollapsed", "0") === "1",
    editingSentenceId: null,
    editingNoteId: null,
    searchQuery: "",
    loopGapMs: 500,
    loopGapTimer: null,
    pollTimer: null,
    rafId: null,
    pendingClickTimer: null,
    transcriptTab: "pdf",
    selectedAudioFile: null,
    selectedPdfFile: null,
    pausedAtSentenceEnd: false,
    lastSeekMs: 0,
    translateJob: null,
    settingsCache: null,
    clearApiKeyPending: false,
    clientId: createClientId(),
    lifecycleSource: null,
    heartbeatTimer: null,
    clientClosedSent: false,
    isShutDown: false,
    confirmResolver: null,
  };

  // DOM helpers
  const $ = (id) => document.getElementById(id);
  const audio = $("audioPlayer");

  const SPEAKER_PALETTE = [
    ["rgba(99,102,241,0.18)", "#a5b4fc"],
    ["rgba(14,165,233,0.18)", "#7dd3fc"],
    ["rgba(16,185,129,0.18)", "#6ee7b7"],
    ["rgba(245,158,11,0.18)", "#fcd34d"],
    ["rgba(236,72,153,0.18)", "#f9a8d4"],
  ];

  function speakerStyle(name) {
    let hash = 0;
    for (let i = 0; i < name.length; i++) hash = (hash * 31 + name.charCodeAt(i)) | 0;
    const [bg, fg] = SPEAKER_PALETTE[Math.abs(hash) % SPEAKER_PALETTE.length];
    return document.body.classList.contains("theme-light")
      ? `background:${bg};color:var(--accent);`
      : `background:${bg};color:${fg};`;
  }

  function updateSpeakerBadgeStyles() {
    document.querySelectorAll(".speaker-badge[data-speaker]").forEach((el) => {
      el.setAttribute("style", speakerStyle(el.dataset.speaker || ""));
    });
  }

  function escapeHtml(str) {
    return String(str ?? "")
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll('"', "&quot;");
  }

  function projectInitial(title) {
    const trimmed = String(title || "").trim();
    if (!trimmed) return "L";
    const chars = Array.from(trimmed);
    return (chars[0] || "L").toUpperCase();
  }

  function formatTime(sec, withTenths = true) {
    if (!Number.isFinite(sec) || sec < 0) sec = 0;
    const mins = Math.floor(sec / 60);
    const rem = sec - mins * 60;
    if (withTenths) {
      const s = rem.toFixed(1).padStart(4, "0");
      return `${String(mins).padStart(2, "0")}:${s}`;
    }
    const s = String(Math.floor(rem)).padStart(2, "0");
    return `${String(mins).padStart(2, "0")}:${s}`;
  }

  function clearLoopTimer() {
    if (state.loopGapTimer) {
      clearTimeout(state.loopGapTimer);
      state.loopGapTimer = null;
    }
  }

  function stopPolling() {
    if (state.pollTimer) {
      clearTimeout(state.pollTimer);
      state.pollTimer = null;
    }
  }

  function cancelPendingSentenceClick() {
    if (state.pendingClickTimer) {
      clearTimeout(state.pendingClickTimer);
      state.pendingClickTimer = null;
    }
  }

  function hasAnyTextSelection() {
    const sel = window.getSelection ? window.getSelection() : null;
    if (!sel || sel.isCollapsed) return false;
    return sel.toString().length > 0;
  }

  function hasTextSelectionIn(container) {
    const sel = window.getSelection ? window.getSelection() : null;
    if (!sel || sel.isCollapsed || sel.toString().length === 0) return false;
    if (!container) return true;
    const anchor = sel.anchorNode;
    const focus = sel.focusNode;
    return (
      (anchor && container.contains(anchor)) ||
      (focus && container.contains(focus)) ||
      (typeof sel.containsNode === "function" && sel.containsNode(container, true))
    );
  }

  // Toast Notifications
  function showToast(message, type = "info", duration = 3200) {
    const container = $("toastContainer");
    if (!container) return;
    const toast = document.createElement("div");
    toast.className = `toast toast-${type}`;
    toast.textContent = message;
    container.appendChild(toast);

    const dismiss = () => {
      toast.classList.add("toast-leave");
      setTimeout(() => toast.remove(), 220);
    };
    const timer = setTimeout(dismiss, duration);
    toast.addEventListener("click", () => {
      clearTimeout(timer);
      dismiss();
    });
  }

  // Custom Confirm Dialog
  function confirmDialog({ title = "确认操作", message = "", confirmText = "确定", danger = false }) {
    return new Promise((resolve) => {
      if (state.confirmResolver) {
        state.confirmResolver(false);
      }
      state.confirmResolver = resolve;
      $("confirmTitle").textContent = title;
      $("confirmMessage").textContent = message;
      const okBtn = $("confirmOkBtn");
      okBtn.textContent = confirmText;
      okBtn.className = danger ? "btn-danger" : "btn-primary";
      $("confirmModal").classList.remove("hidden");
      okBtn.focus();
    });
  }

  function resolveConfirm(result) {
    $("confirmModal").classList.add("hidden");
    const resolver = state.confirmResolver;
    state.confirmResolver = null;
    if (resolver) resolver(result);
  }

  // API Helpers
  async function apiJson(url, options = {}) {
    const res = await fetch(url, options);
    if (!res.ok) {
      let msg = `请求失败 (${res.status})`;
      try {
        const data = await res.json();
        if (data && data.detail) msg = data.detail;
      } catch (_) {}
      const err = new Error(msg);
      err.status = res.status;
      throw err;
    }
    return res.json();
  }

  // Theme & Sidebar State
  function syncThemeButton() {
    const isLight = document.body.classList.contains("theme-light");
    const icon = isLight ? "☀️" : "🌙";
    const tip = isLight ? "切换到深色主题" : "切换到浅色主题";
    for (const id of ["themeToggleBtn", "themeToggleBtnTop"]) {
      const btn = $(id);
      if (btn) {
        btn.textContent = icon;
        btn.title = tip;
      }
    }
  }

  function initTheme() {
    const saved = readStorage("ls.theme");
    const prefersLight = window.matchMedia && window.matchMedia("(prefers-color-scheme: light)").matches;
    const isLight = saved ? saved === "light" : prefersLight;
    document.body.classList.toggle("theme-light", isLight);
    document.body.classList.toggle("theme-dark", !isLight);
    syncThemeButton();
  }

  function isMobileViewport() {
    return window.innerWidth <= 960;
  }

  function applySidebarCollapsedState() {
    const sidebar = $("sidebar");
    sidebar.classList.toggle("collapsed", state.sidebarCollapsed);
    document.body.classList.toggle("sidebar-hidden", state.sidebarCollapsed);
    const collapseBtn = $("collapseSidebarBtn");
    if (collapseBtn) {
      collapseBtn.textContent = "«";
      collapseBtn.title = "隐藏侧边栏 (⌘\\)";
    }
    const toggleBtn = $("toggleSidebarBtn");
    if (toggleBtn) {
      toggleBtn.setAttribute("aria-expanded", String(!state.sidebarCollapsed));
      toggleBtn.title = state.sidebarCollapsed ? "显示侧边栏 (⌘\\)" : "隐藏侧边栏 (⌘\\)";
    }
  }

  function closeMobileDrawer() {
    $("sidebar").classList.remove("open");
    $("sidebarBackdrop").classList.add("hidden");
  }

  function toggleMobileDrawer() {
    const isOpen = $("sidebar").classList.toggle("open");
    $("sidebarBackdrop").classList.toggle("hidden", !isOpen);
  }

  function toggleDesktopSidebar() {
    state.sidebarCollapsed = !state.sidebarCollapsed;
    writeStorage("ls.sidebarCollapsed", state.sidebarCollapsed ? "1" : "0");
    applySidebarCollapsedState();
    setTimeout(drawWaveform, 260);
  }

  function toggleSidebar() {
    if (isMobileViewport()) {
      toggleMobileDrawer();
    } else {
      toggleDesktopSidebar();
    }
  }

  // Views switching
  function showView(viewName) {
    $("uploadView").classList.toggle("hidden", viewName !== "upload");
    $("processingView").classList.toggle("hidden", viewName !== "processing");
    $("lyricsStage").classList.toggle("hidden", viewName !== "player");
    $("playerDock").classList.toggle("hidden", viewName !== "player");
    $("playerTools").classList.toggle("hidden", viewName !== "player");
  }

  function resetToUploadView() {
    stopPolling();
    clearLoopTimer();
    cancelBatchTranslate(true);
    audio.pause();
    audio.removeAttribute("src");
    audio.load();
    state.currentProject = null;
    state.spokenSentences = [];
    state.activeSentenceId = null;
    state.editingSentenceId = null;
    state.editingNoteId = null;
    showView("upload");
    $("trackTitle").textContent = "欢迎使用 ListenSync";
    $("trackSub").textContent = "上传 MP3 音频与 PDF 原文，像看歌词一样听听力、逐句精听";
    renderProjectList();
  }

  // Library Sidebar
  async function loadProjectList() {
    try {
      state.projects = await apiJson("/api/projects");
      renderProjectList();
    } catch (err) {
      console.error(err);
    }
  }

  function renderProjectList() {
    const list = $("projectList");
    if (!state.projects.length) {
      list.innerHTML = `<div class="empty-library">暂无听力项目，点击上方上传</div>`;
      return;
    }
    list.innerHTML = "";
    for (const p of state.projects) {
      const item = document.createElement("div");
      item.className = "project-item" + (state.currentProject?.id === p.id ? " active" : "");
      item.title = p.title;
      const statusBadge =
        p.status === "processing"
          ? "对齐中..."
          : p.status === "error"
          ? "对齐失败"
          : `${formatTime(p.duration, false)} · ${p.sentence_count}句`;

      item.innerHTML = `
        <div class="project-rail-badge" aria-hidden="true">${escapeHtml(projectInitial(p.title))}</div>
        <div class="project-item-title">${escapeHtml(p.title)}</div>
        <div class="project-item-meta">
          <span>${statusBadge}</span>
        </div>
        <button class="project-delete-btn" title="删除">✕</button>
      `;

      item.addEventListener("click", (e) => {
        if (e.target.closest(".project-delete-btn")) return;
        closeMobileDrawer();
        openProject(p.id);
      });

      item.querySelector(".project-delete-btn").addEventListener("click", async (e) => {
        e.stopPropagation();
        const ok = await confirmDialog({
          title: "删除听力项目",
          message: `确定删除「${p.title}」吗？音频、译文和笔记将一并移除且无法恢复。`,
          confirmText: "删除",
          danger: true,
        });
        if (!ok) return;
        try {
          await apiJson(`/api/projects/${p.id}`, { method: "DELETE" });
          if (state.currentProject?.id === p.id) {
            resetToUploadView();
          }
          await loadProjectList();
          showToast("项目已删除", "success");
        } catch (err) {
          showToast(err.message || "删除失败", "error");
        }
      });

      list.appendChild(item);
    }
  }

  // Open & Render Project
  async function openProject(projectId) {
    closeOpenNoteEditorIfAny(null);
    stopPolling();
    clearLoopTimer();
    cancelBatchTranslate(true);
    state.soloOverride = null;
    state.pausedAtSentenceEnd = false;
    state.editingSentenceId = null;
    state.editingNoteId = null;

    let proj;
    try {
      proj = await apiJson(`/api/projects/${projectId}`);
    } catch (err) {
      if (err.status === 404) {
        showToast("该项目不存在或已被删除，已刷新听力库", "warn");
        resetToUploadView();
        await loadProjectList();
        return;
      }
      showToast(err.message || "无法加载听力项目", "error");
      return;
    }

    state.currentProject = proj;
    renderProjectList();

    $("trackTitle").textContent = proj.title;
    $("trackSub").textContent = `${proj.audio_filename} · ${proj.transcript_filename}`;

    if (proj.status === "processing") {
      showView("processing");
      renderProcessing(proj);
      pollProjectStatus(proj.id);
      return;
    }

    if (proj.status === "error") {
      showView("processing");
      renderProcessing(proj);
      return;
    }

    loadReadyProject(proj);
  }

  function renderProcessing(proj) {
    const pct = proj.progress ?? 0;
    $("processingTitle").textContent = `正在对齐：${proj.title}`;
    $("processingMessage").textContent = proj.progress_message || "处理中...";
    $("processingFill").style.width = `${pct}%`;
    $("processingPct").textContent = `${pct}%`;

    const hasErr = proj.status === "error";
    document.querySelector(".spinner-ring")?.classList.toggle("hidden", hasErr);
    $("processingErrorBox").classList.toggle("hidden", !hasErr);
    if (hasErr) {
      $("processingErrorText").textContent = proj.error || "处理过程中发生未知错误";
    }
  }

  function pollProjectStatus(projectId) {
    stopPolling();
    state.pollTimer = setTimeout(async () => {
      try {
        const proj = await apiJson(`/api/projects/${projectId}`);
        if (state.currentProject?.id !== projectId) return;
        state.currentProject = proj;

        if (proj.status === "processing") {
          renderProcessing(proj);
          pollProjectStatus(projectId);
        } else if (proj.status === "error") {
          renderProcessing(proj);
          loadProjectList();
        } else {
          loadProjectList();
          loadReadyProject(proj);
        }
      } catch (err) {
        if (err.status === 404) {
          showToast("该项目已被删除", "warn");
          resetToUploadView();
          loadProjectList();
          return;
        }
        pollProjectStatus(projectId);
      }
    }, 800);
  }

  function loadReadyProject(proj) {
    state.currentProject = proj;
    state.spokenSentences = (proj.sentences || []).filter((s) => s.kind !== "header");
    state.activeSentenceId = state.spokenSentences[0]?.id ?? null;

    showView("player");

    audio.pause();
    audio.src = `/api/projects/${proj.id}/audio?t=${Date.now()}`;
    audio.playbackRate = parseFloat($("speedSelect").value) || 1.0;
    audio.volume = parseFloat($("volumeRange").value) ?? 1.0;

    $("totalTimeLabel").textContent = formatTime(proj.duration || 0);
    $("currentTimeLabel").textContent = "00:00.0";
    updateSentenceCounter();
    syncTranslationToggleUi();

    renderLyrics();
    drawWaveform();
    startSyncLoop();
  }

  function updateSentenceCounter() {
    const total = state.spokenSentences.length;
    const idx = state.spokenSentences.findIndex((s) => s.id === state.activeSentenceId);
    const num = idx >= 0 ? idx + 1 : 0;
    $("sentenceCounter").textContent = `第 ${num} / ${total} 句`;
  }

  function syncTranslationToggleUi() {
    const list = $("lyricsList");
    if (list) {
      list.classList.toggle("hide-translations", !state.showTranslation);
    }
    const toggleBtn = $("toggleTranslationBtn");
    if (toggleBtn) {
      toggleBtn.textContent = state.showTranslation ? "隐藏译文" : "显示译文";
    }
  }

  function updateRowTranslationDom(sentenceId, translation) {
    const row = document.querySelector(`.lyric-row[data-id="${sentenceId}"]`);
    if (!row) return;
    const body = row.querySelector(".lyric-body");
    if (!body) return;
    let transEl = body.querySelector(".lyric-translation");
    const text = (translation || "").trim();
    if (!text) {
      if (transEl) transEl.remove();
      return;
    }
    if (!transEl) {
      transEl = document.createElement("div");
      transEl.className = "lyric-translation";
      body.appendChild(transEl);
    }
    transEl.textContent = text;
  }

  function updateSoloButtonStates() {
    const list = $("lyricsList");
    if (list) {
      list.classList.toggle("mode-continuous", state.playMode === "continuous");
    }
    document.querySelectorAll(".lyric-row").forEach((row) => {
      const sid = Number(row.dataset.id);
      const isSoloOnce = state.soloOverride?.id === sid && state.soloOverride?.mode === "once";
      const isSoloLoop =
        (state.soloOverride?.id === sid && state.soloOverride?.mode === "loop") ||
        (state.playMode === "loop" && state.activeSentenceId === sid && !state.soloOverride);
      const soloBtn = row.querySelector(".btn-solo");
      const loopBtn = row.querySelector(".btn-loop");
      if (soloBtn) soloBtn.classList.toggle("solo-active", isSoloOnce);
      if (loopBtn) loopBtn.classList.toggle("solo-active", isSoloLoop);
      row.classList.toggle("has-active-action", isSoloOnce || isSoloLoop || state.editingNoteId === sid || state.editingSentenceId === sid);
    });
  }

  // Note Rendering & Autosave (Local DOM update, NO full renderLyrics)
  function updateRowNoteBadge(row, sentence) {
    const hasNote = Boolean(sentence.note && sentence.note.trim());
    const idxEl = row.querySelector(".lyric-idx");
    if (idxEl) {
      let badge = idxEl.querySelector(".note-indicator");
      if (hasNote && !badge) {
        badge = document.createElement("span");
        badge.className = "note-indicator";
        badge.title = "此句有笔记";
        badge.textContent = "📝";
        idxEl.appendChild(badge);
      } else if (!hasNote && badge) {
        badge.remove();
      }
    }
    const noteBtn = row.querySelector(".btn-note");
    if (noteBtn) {
      noteBtn.classList.toggle("has-note", hasNote);
      noteBtn.classList.toggle("note-open", state.editingNoteId === sentence.id);
    }
    const isSolo =
      (state.soloOverride?.id === sentence.id) ||
      (state.playMode === "loop" && state.activeSentenceId === sentence.id && !state.soloOverride);
    row.classList.toggle(
      "has-active-action",
      isSolo || state.editingNoteId === sentence.id || state.editingSentenceId === sentence.id
    );
  }

  function autoResizeTextarea(el) {
    el.style.height = "auto";
    el.style.height = `${Math.max(54, el.scrollHeight)}px`;
  }

  function closeOpenNoteEditorIfAny(exceptId = null) {
    if (state.editingNoteId == null || state.editingNoteId === exceptId) return;
    const prevId = state.editingNoteId;
    const prevRow = document.querySelector(`.lyric-row[data-id="${prevId}"]`);
    const prevSent = state.currentProject?.sentences?.find((x) => x.id === prevId);
    if (prevRow && typeof prevRow._flushNoteSave === "function") {
      if (prevSent && typeof prevRow._currentNoteValue === "function") {
        prevSent.note = prevRow._currentNoteValue().trim();
      }
      prevRow._flushNoteSave();
    }
    state.editingNoteId = null;
    if (prevRow && prevSent) {
      renderRowNoteSlot(prevRow, prevSent, false);
    }
  }

  function renderRowNoteSlot(row, sentence, focusEditor = false) {
    const slot = row.querySelector(".lyric-note-slot");
    if (!slot) return;
    slot.innerHTML = "";
    row._flushNoteSave = null;
    row._flushNoteKeepalive = null;
    row._currentNoteValue = null;

    const isEditing = state.editingNoteId === sentence.id;
    const noteText = (sentence.note || "").trim();

    if (isEditing) {
      const editor = document.createElement("div");
      editor.className = "note-editor";
      editor.innerHTML = `
        <textarea class="note-textarea" placeholder="记下生词、连读、表达或错题笔记..."></textarea>
        <div class="note-editor-footer">
          <span class="note-save-status">${noteText ? "已保存" : "输入后自动保存"}</span>
          <div class="note-editor-actions">
            <span>⌘↵ 保存 · Esc 关闭</span>
            <button type="button" class="mini-btn note-done-btn">完成</button>
          </div>
        </div>
      `;
      const textarea = editor.querySelector(".note-textarea");
      const statusEl = editor.querySelector(".note-save-status");
      const doneBtn = editor.querySelector(".note-done-btn");

      textarea.value = sentence.note || "";
      let lastSaved = (sentence.note || "").trim();
      let savingValue = null;
      let inFlightPromise = null;
      let debounceTimer = null;
      let saveSeq = 0;

      const clearDebounce = () => {
        if (debounceTimer) {
          clearTimeout(debounceTimer);
          debounceTimer = null;
        }
      };

      const performSave = async (rawValue) => {
        clearDebounce();
        const trimmed = rawValue.trim();
        if (trimmed === lastSaved && savingValue === null) {
          statusEl.textContent = trimmed ? "已保存 ✓" : "";
          statusEl.className = "note-save-status" + (trimmed ? " saved" : "");
          return;
        }
        if (inFlightPromise && savingValue === trimmed) {
          return inFlightPromise;
        }
        const seq = ++saveSeq;
        savingValue = trimmed;
        statusEl.textContent = "保存中...";
        statusEl.className = "note-save-status";
        const run = (async () => {
          try {
            const updated = await patchSentence(sentence.id, { note: rawValue }, { rerender: false });
            if (seq !== saveSeq) return;
            sentence.note = updated.note || "";
            lastSaved = (updated.note || "").trim();
            statusEl.textContent = lastSaved ? "已保存 ✓" : "已清空 ✓";
            statusEl.className = "note-save-status saved";
            updateRowNoteBadge(row, sentence);
          } catch (err) {
            if (seq !== saveSeq) return;
            statusEl.textContent = "保存失败";
            statusEl.className = "note-save-status error";
            showToast(err.message || "保存笔记失败", "error");
          } finally {
            if (seq === saveSeq) {
              savingValue = null;
              inFlightPromise = null;
            }
          }
        })();
        inFlightPromise = run;
        return run;
      };

      row._flushNoteSave = () => performSave(textarea.value);
      row._flushNoteKeepalive = () => {
        clearDebounce();
        const raw = textarea.value;
        const trimmed = raw.trim();
        if (trimmed === lastSaved || !state.currentProject) return;
        lastSaved = trimmed;
        sentence.note = trimmed;
        fetch(`/api/projects/${state.currentProject.id}/sentences/${sentence.id}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ note: raw }),
          keepalive: true,
        }).catch(() => {});
      };
      row._currentNoteValue = () => textarea.value;

      const closeEditor = async () => {
        await performSave(textarea.value);
        if (state.editingNoteId === sentence.id) {
          state.editingNoteId = null;
          renderRowNoteSlot(row, sentence, false);
          if (state.notesOnly && !(sentence.note && sentence.note.trim())) {
            renderLyrics();
          }
        }
      };

      textarea.addEventListener("input", () => {
        autoResizeTextarea(textarea);
        statusEl.textContent = "待保存...";
        statusEl.className = "note-save-status";
        clearDebounce();
        debounceTimer = setTimeout(() => {
          performSave(textarea.value);
        }, 800);
      });

      textarea.addEventListener("blur", () => {
        performSave(textarea.value);
      });

      textarea.addEventListener("keydown", (e) => {
        if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
          e.preventDefault();
          e.stopPropagation();
          closeEditor();
        } else if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          closeEditor();
        }
      });

      doneBtn.addEventListener("mousedown", (e) => {
        e.preventDefault();
      });

      doneBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        closeEditor();
      });

      slot.appendChild(editor);
      autoResizeTextarea(textarea);
      if (focusEditor) {
        textarea.focus();
        textarea.setSelectionRange(textarea.value.length, textarea.value.length);
      }
    } else if (noteText) {
      const card = document.createElement("div");
      card.className = "lyric-note-card";
      card.title = "点击编辑笔记";
      card.textContent = noteText;

      let ndX = 0;
      let ndY = 0;
      card.addEventListener("mousedown", (e) => {
        ndX = e.clientX;
        ndY = e.clientY;
      });
      card.addEventListener("click", (e) => {
        e.stopPropagation();
        if (Math.hypot(e.clientX - ndX, e.clientY - ndY) > 4) return;
        if (e.detail > 1 || hasTextSelectionIn(card)) return;
        closeOpenNoteEditorIfAny(sentence.id);
        state.editingNoteId = sentence.id;
        renderRowNoteSlot(row, sentence, true);
      });

      slot.appendChild(card);
    }

    updateRowNoteBadge(row, sentence);
  }

  // Lyrics Rendering
  function renderLyrics() {
    const container = $("lyricsList");
    const sentences = state.currentProject?.sentences || [];
    const q = state.searchQuery.trim().toLowerCase();
    container.innerHTML = "";
    container.classList.toggle("mode-continuous", state.playMode === "continuous");
    container.classList.toggle("blind-mode", state.blindMode);
    container.classList.toggle("hide-translations", !state.showTranslation);

    let spokenOrdinal = 0;
    let lastSpeaker = "";
    let renderedCount = 0;

    for (const s of sentences) {
      if (s.kind === "header") {
        if (state.notesOnly) continue;
        const div = document.createElement("div");
        div.className = "section-divider";
        div.textContent = s.text;
        div.title = "点击跳转到此章节";
        div.addEventListener("click", () => {
          seekAndPlayTime(s.start);
        });
        container.appendChild(div);
        lastSpeaker = "";
        continue;
      }

      spokenOrdinal += 1;
      const hasNote = Boolean(s.note && s.note.trim());
      if (state.notesOnly && !hasNote && state.editingNoteId !== s.id) {
        lastSpeaker = s.speaker || "";
        continue;
      }

      const isMatch =
        !q ||
        (s.text && s.text.toLowerCase().includes(q)) ||
        (s.speaker && s.speaker.toLowerCase().includes(q)) ||
        (s.translation && s.translation.toLowerCase().includes(q)) ||
        (s.note && s.note.toLowerCase().includes(q));

      const row = document.createElement("div");
      const isSoloOnce = state.soloOverride?.id === s.id && state.soloOverride?.mode === "once";
      const isSoloLoop =
        (state.soloOverride?.id === s.id && state.soloOverride?.mode === "loop") ||
        (state.playMode === "loop" && state.activeSentenceId === s.id && !state.soloOverride);
      const hasActiveAction =
        isSoloOnce || isSoloLoop || state.editingNoteId === s.id || state.editingSentenceId === s.id;

      row.className =
        "lyric-row" +
        (s.id === state.activeSentenceId ? " active" : "") +
        (isMatch ? "" : " search-dim") +
        (hasActiveAction ? " has-active-action" : "");
      row.dataset.id = String(s.id);

      const showSpeaker = s.speaker && s.speaker !== lastSpeaker;
      lastSpeaker = s.speaker || "";
      const lowConf = (s.confidence ?? 1) < 0.35;
      const transText = (s.translation || "").trim();

      row.innerHTML = `
        <div class="lyric-time-col" title="点击立即从该句开始播放">
          <span class="lyric-idx">#${String(spokenOrdinal).padStart(2, "0")}${
            lowConf ? '<span class="conf-dot" title="自动插值边界，可点击右侧微调"></span>' : ""
          }${hasNote ? '<span class="note-indicator" title="此句有笔记">📝</span>' : ""}</span>
          <span class="lyric-time">${formatTime(s.start)}</span>
        </div>
        <div class="lyric-body">
          ${
            showSpeaker
              ? `<div class="speaker-badge" data-speaker="${escapeHtml(s.speaker)}" style="${speakerStyle(s.speaker)}">${escapeHtml(s.speaker)}</div>`
              : ""
          }
          <div class="lyric-text">${escapeHtml(s.text)}</div>
          ${transText ? `<div class="lyric-translation">${escapeHtml(transText)}</div>` : ""}
        </div>
        <div class="lyric-actions">
          <button type="button" class="pill-btn btn-solo ${isSoloOnce ? "solo-active" : ""}" title="仅播放这一句，播完自动暂停">▶</button>
          <button type="button" class="pill-btn btn-loop ${isSoloLoop ? "solo-active" : ""}" title="单句循环听这一句">🔁</button>
          <button type="button" class="pill-btn btn-translate" title="翻译 / 重新翻译此句">译</button>
          <button type="button" class="pill-btn btn-note ${hasNote ? "has-note" : ""} ${state.editingNoteId === s.id ? "note-open" : ""}" title="添加 / 编辑笔记">📝</button>
          <button type="button" class="pill-btn btn-edit" title="微调开始/结束时间或修改文本">✎</button>
        </div>
        <div class="lyric-note-slot"></div>
      `;

      // Clicking the timestamp column jumps immediately (non-selectable area)
      row.querySelector(".lyric-time-col").addEventListener("click", (e) => {
        e.stopPropagation();
        cancelPendingSentenceClick();
        if (state.blindMode) {
          row.classList.toggle("revealed");
        }
        onSentenceClicked(s);
      });

      // Selection-safe sentence body click handling (drag, double-click, triple-click, or click-to-deselect never triggers playback)
      const bodyEl = row.querySelector(".lyric-body");
      let downX = 0;
      let downY = 0;
      let dragMoved = false;
      let hadSelectionOnDown = false;

      bodyEl.addEventListener("mousedown", (e) => {
        if (e.button !== 0) return;
        downX = e.clientX;
        downY = e.clientY;
        dragMoved = false;
        hadSelectionOnDown = hasAnyTextSelection();
        cancelPendingSentenceClick();
      });

      bodyEl.addEventListener("mousemove", (e) => {
        if (!(e.buttons & 1) || dragMoved) return;
        if (Math.hypot(e.clientX - downX, e.clientY - downY) > 3) {
          dragMoved = true;
          cancelPendingSentenceClick();
        }
      });

      bodyEl.addEventListener("dblclick", () => {
        cancelPendingSentenceClick();
      });

      bodyEl.addEventListener("click", (e) => {
        if (e.button !== 0) return;
        if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) {
          cancelPendingSentenceClick();
          return;
        }
        const dist = Math.hypot(e.clientX - downX, e.clientY - downY);
        if (hadSelectionOnDown || dragMoved || dist > 3 || e.detail > 1 || hasAnyTextSelection()) {
          cancelPendingSentenceClick();
          return;
        }
        cancelPendingSentenceClick();
        state.pendingClickTimer = setTimeout(() => {
          state.pendingClickTimer = null;
          if (hasAnyTextSelection()) return;
          if (state.blindMode) {
            row.classList.toggle("revealed");
          }
          onSentenceClicked(s);
        }, 300);
      });

      // Prevent note interactions from bubbling into playback
      const noteSlot = row.querySelector(".lyric-note-slot");
      noteSlot.addEventListener("mousedown", (e) => e.stopPropagation());
      noteSlot.addEventListener("click", (e) => e.stopPropagation());
      noteSlot.addEventListener("dblclick", (e) => e.stopPropagation());

      // Solo play once
      row.querySelector(".btn-solo").addEventListener("click", (e) => {
        e.stopPropagation();
        playSentenceSolo(s, "once");
      });

      // Solo loop
      row.querySelector(".btn-loop").addEventListener("click", (e) => {
        e.stopPropagation();
        if (state.soloOverride?.id === s.id && state.soloOverride?.mode === "loop") {
          state.soloOverride = null;
          updateSoloButtonStates();
        } else {
          playSentenceSolo(s, "loop");
        }
      });

      // Translate single sentence
      const transBtn = row.querySelector(".btn-translate");
      transBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        translateSingleSentence(s, transBtn);
      });

      // Toggle note editor (local update only)
      row.querySelector(".btn-note").addEventListener("click", (e) => {
        e.stopPropagation();
        if (state.editingNoteId === s.id) {
          closeOpenNoteEditorIfAny(null);
        } else {
          closeOpenNoteEditorIfAny(s.id);
          state.editingNoteId = s.id;
          renderRowNoteSlot(row, s, true);
        }
      });

      // Inline timestamp & text editor
      row.querySelector(".btn-edit").addEventListener("click", (e) => {
        e.stopPropagation();
        closeOpenNoteEditorIfAny(null);
        state.editingSentenceId = state.editingSentenceId === s.id ? null : s.id;
        renderLyrics();
      });

      renderRowNoteSlot(row, s, false);

      if (state.editingSentenceId === s.id) {
        row.appendChild(buildSentenceEditor(s));
      }

      container.appendChild(row);
      renderedCount += 1;
    }

    if (renderedCount === 0) {
      const empty = document.createElement("div");
      empty.className = "lyrics-empty-state";
      empty.textContent = state.notesOnly ? "当前还没有记过笔记的句子，点击任意句子右侧 📝 开始记录。" : "暂无可显示的句子。";
      container.appendChild(empty);
    }
  }

  function buildSentenceEditor(s) {
    const box = document.createElement("div");
    box.className = "sentence-editor";
    box.addEventListener("click", (e) => e.stopPropagation());
    box.addEventListener("mousedown", (e) => e.stopPropagation());
    box.innerHTML = `
      <textarea class="editor-text">${escapeHtml(s.text)}</textarea>
      <div class="editor-controls">
        <div class="time-nudge-group">
          <span>开始 <strong>${s.start.toFixed(2)}s</strong></span>
          <button type="button" class="nudge-btn" data-nudge="start:-0.2">-0.2s</button>
          <button type="button" class="nudge-btn" data-nudge="start:0.2">+0.2s</button>
          <button type="button" class="nudge-btn" data-set-now="start">设为当前播放时刻</button>
          <span style="margin-left:8px;">结束 <strong>${s.end.toFixed(2)}s</strong></span>
          <button type="button" class="nudge-btn" data-nudge="end:-0.2">-0.2s</button>
          <button type="button" class="nudge-btn" data-nudge="end:0.2">+0.2s</button>
          <button type="button" class="nudge-btn" data-set-now="end">设为当前播放时刻</button>
        </div>
        <div style="display:flex;gap:6px;flex-wrap:wrap;">
          <button type="button" class="mini-btn" data-action="test">▶ 试听</button>
          <button type="button" class="mini-btn" data-action="split">✂ 居中拆分</button>
          <button type="button" class="mini-btn" data-action="merge">⊕ 合并下句</button>
          <button type="button" class="mini-btn solo-active" data-action="save">保存文本</button>
        </div>
      </div>
    `;

    box.querySelectorAll("[data-nudge]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const [field, deltaStr] = btn.dataset.nudge.split(":");
        const nextVal = Math.max(0, Number(s[field]) + parseFloat(deltaStr));
        try {
          const updated = await patchSentence(s.id, { [field]: nextVal });
          playSentenceSolo(updated, "once");
        } catch (err) {
          showToast(err.message || "微调时间失败", "error");
        }
      });
    });

    box.querySelectorAll("[data-set-now]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const field = btn.dataset.setNow;
        try {
          await patchSentence(s.id, { [field]: audio.currentTime });
        } catch (err) {
          showToast(err.message || "更新时间失败", "error");
        }
      });
    });

    box.querySelector('[data-action="test"]').addEventListener("click", () => {
      playSentenceSolo(s, "once");
    });

    box.querySelector('[data-action="save"]').addEventListener("click", async () => {
      const txt = box.querySelector(".editor-text").value.trim();
      if (!txt) return;
      try {
        await patchSentence(s.id, { text: txt });
        showToast("句子文本已保存", "success");
      } catch (err) {
        showToast(err.message || "保存文本失败", "error");
      }
    });

    function applyUpdatedSentences(sentences) {
      state.currentProject.sentences = sentences;
      state.spokenSentences = sentences.filter((x) => x.kind !== "header");
      state.editingSentenceId = null;
      state.editingNoteId = null;
      updateSentenceCounter();
      renderLyrics();
      drawWaveform();
    }

    box.querySelector('[data-action="split"]').addEventListener("click", async () => {
      const txt = s.text;
      let mid = Math.floor(txt.length / 2);
      const spacePos = txt.indexOf(" ", mid);
      if (spacePos > 1 && spacePos < txt.length - 1) mid = spacePos;
      try {
        const res = await apiJson(`/api/projects/${state.currentProject.id}/sentences/${s.id}/split`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ split_index: mid }),
        });
        applyUpdatedSentences(res.sentences);
        showToast("已拆分为两句", "success");
      } catch (err) {
        showToast(err.message || "拆分句子失败", "error");
      }
    });

    box.querySelector('[data-action="merge"]').addEventListener("click", async () => {
      try {
        const res = await apiJson(`/api/projects/${state.currentProject.id}/sentences/${s.id}/merge-next`, {
          method: "POST",
        });
        applyUpdatedSentences(res.sentences);
        showToast("已与下一句合并", "success");
      } catch (err) {
        showToast(err.message || "合并句子失败", "error");
      }
    });

    return box;
  }

  async function patchSentence(sentenceId, body, { rerender = true } = {}) {
    const updated = await apiJson(`/api/projects/${state.currentProject.id}/sentences/${sentenceId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const list = state.currentProject.sentences;
    const idx = list.findIndex((x) => x.id === sentenceId);
    if (idx >= 0) list[idx] = updated;
    state.spokenSentences = list.filter((x) => x.kind !== "header");
    if (rerender) {
      renderLyrics();
      drawWaveform();
    }
    return updated;
  }

  // Translation Logic
  function cancelBatchTranslate(silent = false) {
    if (!state.translateJob) return;
    state.translateJob.cancelled = true;
    try {
      state.translateJob.controller.abort();
    } catch (_) {}
    state.translateJob = null;
    $("translateProgressBar").classList.add("hidden");
    if (!silent) {
      showToast("已取消批量翻译", "info");
    }
  }

  async function translateSingleSentence(sentence, btnEl) {
    if (!state.currentProject) return;
    const pid = state.currentProject.id;
    const origLabel = btnEl ? btnEl.textContent : "译";
    if (btnEl) {
      btnEl.classList.add("loading");
      btnEl.textContent = "…";
    }
    try {
      const res = await apiJson(`/api/projects/${pid}/translate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sentence_ids: [sentence.id], force: true }),
      });
      if (state.currentProject?.id !== pid) return;
      const live = state.currentProject.sentences.find((x) => x.id === sentence.id);
      const t = res.translations?.[String(sentence.id)];
      if (t) {
        if (live) live.translation = t;
        sentence.translation = t;
        if (!state.showTranslation) {
          state.showTranslation = true;
          writeStorage("ls.showTranslation", "1");
          syncTranslationToggleUi();
        }
        updateRowTranslationDom(sentence.id, t);
      }
    } catch (err) {
      if (err.status === 400) {
        showToast(err.message || "请先在设置中配置翻译 API", "warn");
        openSettingsModal();
      } else {
        showToast(err.message || "单句翻译失败", "error");
      }
    } finally {
      if (btnEl) {
        btnEl.classList.remove("loading");
        btnEl.textContent = origLabel;
      }
    }
  }

  async function startBatchTranslate(force) {
    if (!state.currentProject) return;
    if (state.translateJob) {
      showToast("正在进行批量翻译，请等待完成或点击取消", "warn");
      return;
    }

    const pid = state.currentProject.id;
    const targets = state.spokenSentences.filter((s) => force || !(s.translation && s.translation.trim()));
    if (!targets.length) {
      showToast("当前所有句子均已翻译", "info");
      return;
    }

    if (!state.showTranslation) {
      state.showTranslation = true;
      writeStorage("ls.showTranslation", "1");
      syncTranslationToggleUi();
    }

    const total = targets.length;
    let completed = 0;
    const controller = new AbortController();
    const job = { projectId: pid, cancelled: false, controller };
    state.translateJob = job;

    const bar = $("translateProgressBar");
    const progressText = $("translateProgressText");
    progressText.textContent = `翻译中 0/${total}`;
    bar.classList.remove("hidden");

    try {
      for (let i = 0; i < targets.length; i += TRANSLATE_BATCH_SIZE) {
        if (job.cancelled || state.currentProject?.id !== pid) break;
        const batch = targets.slice(i, i + TRANSLATE_BATCH_SIZE);
        const ids = batch.map((s) => s.id);
        const res = await apiJson(`/api/projects/${pid}/translate`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ sentence_ids: ids, force }),
          signal: controller.signal,
        });
        if (job.cancelled || state.currentProject?.id !== pid) break;

        const map = res.translations || {};
        for (const s of batch) {
          const translated = map[String(s.id)];
          if (translated) {
            const live = state.currentProject.sentences.find((x) => x.id === s.id);
            if (live) live.translation = translated;
            s.translation = translated;
            updateRowTranslationDom(s.id, translated);
          }
        }
        completed = Math.min(total, i + batch.length);
        progressText.textContent = `翻译中 ${completed}/${total}`;
      }

      if (!job.cancelled && state.currentProject?.id === pid) {
        showToast(`已完成 ${completed} 句翻译`, "success");
      }
    } catch (err) {
      if (job.cancelled || err.name === "AbortError") {
        // Already handled by cancelBatchTranslate
      } else if (err.status === 400) {
        showToast(err.message || "请先在设置中配置翻译 API", "warn");
        openSettingsModal();
      } else {
        showToast(err.message || "批量翻译失败", "error", 4500);
      }
    } finally {
      if (state.translateJob === job) {
        state.translateJob = null;
      }
      bar.classList.add("hidden");
    }
  }

  // Translation Settings Modal
  function detectPreset(baseUrl) {
    const norm = String(baseUrl || "").trim().replace(/\/+$/, "");
    for (const [key, cfg] of Object.entries(PROVIDER_PRESETS)) {
      if (cfg.base_url === norm) return key;
    }
    return "custom";
  }

  async function openSettingsModal() {
    $("settingsTestResult").classList.add("hidden");
    state.clearApiKeyPending = false;
    $("settingsApiKey").value = "";
    try {
      const cfg = await apiJson("/api/settings");
      state.settingsCache = cfg;
      $("settingsBaseUrl").value = cfg.base_url || "";
      $("settingsModel").value = cfg.model || "";
      $("settingsTargetLang").value = cfg.target_lang || "简体中文";
      $("settingsPreset").value = detectPreset(cfg.base_url);
      if (cfg.has_api_key) {
        $("settingsApiKey").placeholder = `已保存 ${cfg.api_key_hint || "••••"}（留空保持不变）`;
        $("clearApiKeyBtn").classList.remove("hidden");
      } else {
        $("settingsApiKey").placeholder = "输入 API Key (sk-...)";
        $("clearApiKeyBtn").classList.add("hidden");
      }
    } catch (err) {
      showToast(err.message || "读取设置失败", "error");
    }
    $("settingsModal").classList.remove("hidden");
  }

  function closeSettingsModal() {
    $("settingsModal").classList.add("hidden");
  }

  // Playback Logic
  function onSentenceClicked(sentence) {
    clearLoopTimer();
    state.pausedAtSentenceEnd = false;
    $("pauseCue").classList.add("hidden");

    if (state.playMode === "continuous") {
      state.soloOverride = null;
      setActiveSentence(sentence.id, true);
      updateSoloButtonStates();
      seekAndPlayTime(sentence.start);
    } else if (state.playMode === "single") {
      playSentenceSolo(sentence, "once");
    } else if (state.playMode === "loop") {
      playSentenceSolo(sentence, "loop");
    }
  }

  function playSentenceSolo(sentence, mode) {
    clearLoopTimer();
    state.pausedAtSentenceEnd = false;
    $("pauseCue").classList.add("hidden");

    state.soloOverride = {
      id: sentence.id,
      start: sentence.start,
      end: sentence.end,
      mode,
    };
    setActiveSentence(sentence.id, true);
    updateSoloButtonStates();
    seekAndPlayTime(sentence.start);
  }

  function seekAndPlayTime(sec) {
    const target = Math.max(0, Math.min(state.currentProject?.duration || 99999, sec));
    state.lastSeekMs = performance.now();
    audio.currentTime = target;
    audio.play().catch((err) => console.warn("Audio play blocked:", err));
    updatePlayButton();
  }

  function setActiveSentence(id, scrollIfAuto = false) {
    if (state.activeSentenceId === id && !scrollIfAuto) return;
    const changed = state.activeSentenceId !== id;
    state.activeSentenceId = id;
    updateSentenceCounter();

    if (changed) {
      document.querySelectorAll(".lyric-row.active").forEach((el) => el.classList.remove("active"));
      const row = document.querySelector(`.lyric-row[data-id="${id}"]`);
      if (row) row.classList.add("active");
      updateSoloButtonStates();
    }

    if (scrollIfAuto && state.autoScroll && !state.userScrolling) {
      scrollToSentence(id);
    }
    drawWaveform();
  }

  function scrollToSentence(id) {
    const row = document.querySelector(`.lyric-row[data-id="${id}"]`);
    if (row) {
      row.scrollIntoView({ behavior: "smooth", block: "center" });
    }
  }

  function findSentenceAtTime(t) {
    const list = state.spokenSentences;
    if (!list.length) return null;
    let lo = 0;
    let hi = list.length - 1;
    let best = list[0];
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (list[mid].start <= t + 0.04) {
        best = list[mid];
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return best;
  }

  function startSyncLoop() {
    if (state.rafId) cancelAnimationFrame(state.rafId);

    const tick = () => {
      if (state.currentProject && state.currentProject.status === "ready") {
        const t = audio.currentTime || 0;
        $("currentTimeLabel").textContent = formatTime(t);

        if (!audio.paused && !audio.seeking && performance.now() - state.lastSeekMs > 90) {
          const activeTarget =
            state.soloOverride ||
            (state.playMode !== "continuous"
              ? state.spokenSentences.find((s) => s.id === state.activeSentenceId)
              : null);

          if (activeTarget) {
            const loopMode = state.soloOverride ? state.soloOverride.mode === "loop" : state.playMode === "loop";
            if (t >= activeTarget.end - 0.015) {
              if (loopMode) {
                if (state.loopGapMs > 0) {
                  audio.pause();
                  updatePlayButton();
                  clearLoopTimer();
                  state.loopGapTimer = setTimeout(() => {
                    if (!state.currentProject) return;
                    state.lastSeekMs = performance.now();
                    audio.currentTime = activeTarget.start;
                    audio.play().catch(() => {});
                    updatePlayButton();
                  }, state.loopGapMs);
                } else {
                  state.lastSeekMs = performance.now();
                  audio.currentTime = activeTarget.start;
                }
              } else {
                audio.pause();
                audio.currentTime = activeTarget.end;
                state.soloOverride = null;
                state.pausedAtSentenceEnd = true;
                $("pauseCue").classList.remove("hidden");
                updatePlayButton();
                updateSoloButtonStates();
              }
            }
          } else {
            const s = findSentenceAtTime(t);
            if (s && s.id !== state.activeSentenceId) {
              setActiveSentence(s.id, true);
            }
          }
        }

        drawWaveform();
      }
      state.rafId = requestAnimationFrame(tick);
    };

    state.rafId = requestAnimationFrame(tick);
  }

  function updatePlayButton() {
    $("playPauseBtn").textContent = audio.paused ? "▶" : "⏸";
  }

  function togglePlayPause() {
    clearLoopTimer();
    if (!state.currentProject) return;

    if (!audio.paused) {
      audio.pause();
      updatePlayButton();
      return;
    }

    $("pauseCue").classList.add("hidden");
    if (state.playMode === "single" && state.pausedAtSentenceEnd) {
      state.pausedAtSentenceEnd = false;
      jumpRelativeSentence(1);
      return;
    }

    if (state.playMode === "single" || state.playMode === "loop") {
      const cur =
        state.spokenSentences.find((s) => s.id === state.activeSentenceId) ||
        findSentenceAtTime(audio.currentTime || 0) ||
        state.spokenSentences[0];
      if (cur) {
        if (audio.currentTime < cur.start - 0.05 || audio.currentTime >= cur.end - 0.05) {
          audio.currentTime = cur.start;
        }
        setActiveSentence(cur.id, true);
      }
    }

    audio.play().catch(() => {});
    updatePlayButton();
  }

  function jumpRelativeSentence(delta) {
    const list = state.spokenSentences;
    if (!list.length) return;
    let idx = list.findIndex((s) => s.id === state.activeSentenceId);
    if (idx < 0) idx = 0;
    const nextIdx = Math.max(0, Math.min(list.length - 1, idx + delta));
    const target = list[nextIdx];
    onSentenceClicked(target);
  }

  function replayCurrentSentence() {
    const list = state.spokenSentences;
    if (!list.length) return;
    const cur =
      list.find((s) => s.id === state.activeSentenceId) ||
      findSentenceAtTime(audio.currentTime || 0) ||
      list[0];
    if (!cur) return;
    if (state.playMode === "continuous") {
      playSentenceSolo(cur, "once");
    } else {
      onSentenceClicked(cur);
    }
  }

  function setPlayMode(mode) {
    clearLoopTimer();
    state.playMode = mode;
    state.soloOverride = null;
    state.pausedAtSentenceEnd = false;
    $("pauseCue").classList.add("hidden");

    document.querySelectorAll(".mode-btn").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.mode === mode);
    });
    $("loopGapSelect").classList.toggle("hidden", mode !== "loop");
    updateSoloButtonStates();
  }

  // Waveform Canvas (Theme-aware via CSS custom properties)
  function drawWaveform() {
    const canvas = $("waveformCanvas");
    const wrap = $("waveformWrap");
    const proj = state.currentProject;
    if (!canvas || !wrap || !proj) return;

    const dpr = window.devicePixelRatio || 1;
    const w = wrap.clientWidth;
    const h = wrap.clientHeight;
    if (w <= 0 || h <= 0) return;

    if (canvas.width !== Math.floor(w * dpr) || canvas.height !== Math.floor(h * dpr)) {
      canvas.width = Math.floor(w * dpr);
      canvas.height = Math.floor(h * dpr);
    }

    const styles = getComputedStyle(document.body);
    const activeSpanColor = styles.getPropertyValue("--wf-active-span").trim() || "rgba(99, 102, 241, 0.22)";
    const tickColor = styles.getPropertyValue("--wf-tick").trim() || "rgba(148, 163, 184, 0.24)";
    const playedColor = styles.getPropertyValue("--wf-played").trim() || "#22d3ee";
    const unplayedColor = styles.getPropertyValue("--wf-unplayed").trim() || "rgba(148, 163, 184, 0.36)";
    const cursorColor = styles.getPropertyValue("--wf-cursor").trim() || "#ffffff";

    const ctx = canvas.getContext("2d");
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    const dur = proj.duration || audio.duration || 1;
    const curTime = audio.currentTime || 0;
    const curRatio = Math.max(0, Math.min(1, curTime / dur));

    // Highlight active sentence span
    const activeSent = state.spokenSentences.find((s) => s.id === state.activeSentenceId);
    if (activeSent) {
      const x0 = (activeSent.start / dur) * w;
      const x1 = (activeSent.end / dur) * w;
      ctx.fillStyle = activeSpanColor;
      ctx.fillRect(x0, 0, Math.max(2, x1 - x0), h);
    }

    // Sentence boundary ticks
    ctx.fillStyle = tickColor;
    for (const s of state.spokenSentences) {
      const sx = (s.start / dur) * w;
      ctx.fillRect(sx, 0, 1, 6);
      ctx.fillRect(sx, h - 6, 1, 6);
    }

    // Waveform bars
    const peaks = proj.waveform && proj.waveform.length ? proj.waveform : new Array(160).fill(0.35);
    const barCount = Math.min(peaks.length, Math.max(1, Math.floor(w / 3)));
    const step = w / barCount;
    const barW = Math.max(1.5, step * 0.62);

    for (let i = 0; i < barCount; i++) {
      const pIdx = Math.floor((i / barCount) * peaks.length);
      const amp = Math.max(0.08, peaks[pIdx]);
      const barH = amp * (h - 12);
      const x = i * step;
      const y = (h - barH) / 2;
      const isPlayed = i / barCount <= curRatio;
      ctx.fillStyle = isPlayed ? playedColor : unplayedColor;
      ctx.fillRect(x, y, barW, barH);
    }

    // Playhead cursor
    const px = curRatio * w;
    ctx.fillStyle = cursorColor;
    ctx.fillRect(px - 1, 0, 2, h);
  }

  // Lifecycle Stream (SSE) + Heartbeat Fallback for Instant Auto-Exit
  function sendHeartbeat() {
    if (state.isShutDown) return;
    if (state.lifecycleSource && state.lifecycleSource.readyState === EventSource.OPEN) {
      return;
    }
    fetch("/api/heartbeat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ client_id: state.clientId }),
      keepalive: true,
    }).catch(() => {});
  }

  function closeLifecycleStream() {
    if (state.lifecycleSource) {
      try {
        state.lifecycleSource.close();
      } catch (_) {}
      state.lifecycleSource = null;
    }
  }

  function notifyClientClosed() {
    if (state.isShutDown || state.clientClosedSent) return;
    state.clientClosedSent = true;
    // Flush any unsaved note edit with keepalive before leaving
    if (state.editingNoteId != null) {
      const openRow = document.querySelector(`.lyric-row[data-id="${state.editingNoteId}"]`);
      if (openRow && typeof openRow._flushNoteKeepalive === "function") {
        openRow._flushNoteKeepalive();
      }
    }
    closeLifecycleStream();
    const payload = JSON.stringify({ client_id: state.clientId });
    if (navigator.sendBeacon) {
      navigator.sendBeacon("/api/client-closed", payload);
    } else {
      fetch("/api/client-closed", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: payload,
        keepalive: true,
      }).catch(() => {});
    }
  }

  function openLifecycleStream() {
    if (state.isShutDown || state.lifecycleSource) return;
    if (typeof EventSource !== "undefined") {
      try {
        state.lifecycleSource = new EventSource(`/api/lifecycle?client_id=${encodeURIComponent(state.clientId)}`);
        return;
      } catch (_) {}
    }
    sendHeartbeat();
  }

  function startHeartbeat() {
    openLifecycleStream();
    state.heartbeatTimer = setInterval(sendHeartbeat, HEARTBEAT_INTERVAL_MS);

    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") {
        state.clientClosedSent = false;
        if (!state.lifecycleSource) openLifecycleStream();
        sendHeartbeat();
      }
    });

    window.addEventListener("pageshow", (e) => {
      if (e.persisted) {
        state.clientClosedSent = false;
        openLifecycleStream();
      }
    });

    window.addEventListener("pagehide", notifyClientClosed);
  }

  async function requestShutdown() {
    const ok = await confirmDialog({
      title: "退出 ListenSync",
      message: "确定要退出程序吗？退出后将安全停止本地服务进程。",
      confirmText: "退出程序",
      danger: true,
    });
    if (!ok) return;

    state.isShutDown = true;
    if (state.heartbeatTimer) {
      clearInterval(state.heartbeatTimer);
      state.heartbeatTimer = null;
    }
    closeLifecycleStream();
    stopPolling();
    clearLoopTimer();
    cancelBatchTranslate(true);
    audio.pause();

    try {
      await fetch("/api/shutdown", { method: "POST" });
    } catch (_) {}

    $("shutdownOverlay").classList.remove("hidden");
  }

  function closeAllDropdowns() {
    $("exportDropdown").classList.add("hidden");
    $("translateDropdown").classList.add("hidden");
  }

  function hasOpenModal() {
    return (
      !$("realignModal").classList.contains("hidden") ||
      !$("settingsModal").classList.contains("hidden") ||
      !$("confirmModal").classList.contains("hidden")
    );
  }

  // Event Bindings
  function initEvents() {
    // Theme toggle (sidebar + topbar when sidebar is hidden)
    const onThemeToggle = () => {
      const isLight = document.body.classList.toggle("theme-light");
      document.body.classList.toggle("theme-dark", !isLight);
      writeStorage("ls.theme", isLight ? "light" : "dark");
      syncThemeButton();
      updateSpeakerBadgeStyles();
      drawWaveform();
    };
    $("themeToggleBtn").addEventListener("click", onThemeToggle);
    $("themeToggleBtnTop")?.addEventListener("click", onThemeToggle);

    // Cancel any pending single-click playback as soon as text is selected or copied
    document.addEventListener("selectionchange", () => {
      if (hasAnyTextSelection()) {
        cancelPendingSentenceClick();
      }
    });
    document.addEventListener("copy", cancelPendingSentenceClick);

    // Sidebar controls
    $("toggleSidebarBtn").addEventListener("click", toggleSidebar);
    $("collapseSidebarBtn").addEventListener("click", toggleDesktopSidebar);
    $("sidebarBackdrop").addEventListener("click", closeMobileDrawer);
    $("sidebar").addEventListener("transitionend", (e) => {
      if (e.propertyName === "width") drawWaveform();
    });

    // Settings & Shutdown buttons (sidebar + topbar when sidebar is hidden)
    const onOpenSettings = () => {
      closeMobileDrawer();
      openSettingsModal();
    };
    const onRequestShutdown = () => {
      closeMobileDrawer();
      requestShutdown();
    };
    $("settingsBtn").addEventListener("click", onOpenSettings);
    $("settingsBtnTop")?.addEventListener("click", onOpenSettings);
    $("shutdownBtn").addEventListener("click", onRequestShutdown);
    $("shutdownBtnTop")?.addEventListener("click", onRequestShutdown);

    $("newProjectBtn").addEventListener("click", () => {
      closeOpenNoteEditorIfAny(null);
      stopPolling();
      clearLoopTimer();
      cancelBatchTranslate(true);
      audio.pause();
      showView("upload");
      $("trackTitle").textContent = "上传新听力";
      $("trackSub").textContent = "上传 MP3 音频与 PDF 原文，自动对齐每句话";
      closeMobileDrawer();
    });

    // Confirm modal controls
    $("confirmCancelBtn").addEventListener("click", () => resolveConfirm(false));
    $("confirmOkBtn").addEventListener("click", () => resolveConfirm(true));
    $("confirmModal").addEventListener("click", (e) => {
      if (e.target === $("confirmModal")) resolveConfirm(false);
    });

    // Settings modal controls
    $("settingsPreset").addEventListener("change", (e) => {
      const preset = PROVIDER_PRESETS[e.target.value];
      if (preset) {
        $("settingsBaseUrl").value = preset.base_url;
        $("settingsModel").value = preset.model;
      }
    });

    $("settingsBaseUrl").addEventListener("input", (e) => {
      $("settingsPreset").value = detectPreset(e.target.value);
    });

    $("clearApiKeyBtn").addEventListener("click", () => {
      state.clearApiKeyPending = true;
      $("settingsApiKey").value = "";
      $("settingsApiKey").placeholder = "已标记清除（点击保存生效）";
      $("clearApiKeyBtn").classList.add("hidden");
    });

    $("settingsApiKey").addEventListener("input", () => {
      if ($("settingsApiKey").value.trim()) {
        state.clearApiKeyPending = false;
      }
    });

    $("cancelSettingsBtn").addEventListener("click", closeSettingsModal);
    $("settingsModal").addEventListener("click", (e) => {
      if (e.target === $("settingsModal")) closeSettingsModal();
    });

    $("testSettingsBtn").addEventListener("click", async () => {
      const resultEl = $("settingsTestResult");
      const testBtn = $("testSettingsBtn");
      resultEl.classList.add("hidden");

      if (state.clearApiKeyPending && !$("settingsApiKey").value.trim()) {
        resultEl.textContent = "API Key 已标记清除，请先输入新的 Key 再测试。";
        resultEl.className = "settings-test-result err";
        resultEl.classList.remove("hidden");
        return;
      }

      testBtn.disabled = true;
      testBtn.textContent = "测试中...";
      try {
        const body = {
          base_url: $("settingsBaseUrl").value.trim(),
          model: $("settingsModel").value.trim(),
          target_lang: $("settingsTargetLang").value.trim() || "简体中文",
        };
        const rawKey = $("settingsApiKey").value.trim();
        if (rawKey) body.api_key = rawKey;

        const res = await apiJson("/api/settings/test", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
        resultEl.textContent = `连接成功！测试译文：${res.sample || "OK"}`;
        resultEl.className = "settings-test-result ok";
        resultEl.classList.remove("hidden");
      } catch (err) {
        resultEl.textContent = `连接失败：${err.message || "未知错误"}`;
        resultEl.className = "settings-test-result err";
        resultEl.classList.remove("hidden");
      } finally {
        testBtn.disabled = false;
        testBtn.textContent = "测试连接";
      }
    });

    $("saveSettingsBtn").addEventListener("click", async () => {
      const saveBtn = $("saveSettingsBtn");
      saveBtn.disabled = true;
      try {
        const payload = {
          base_url: $("settingsBaseUrl").value.trim(),
          api_key: $("settingsApiKey").value.trim(),
          clear_api_key: state.clearApiKeyPending,
          model: $("settingsModel").value.trim(),
          target_lang: $("settingsTargetLang").value.trim() || "简体中文",
        };
        state.settingsCache = await apiJson("/api/settings", {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        });
        state.clearApiKeyPending = false;
        closeSettingsModal();
        showToast("翻译 API 设置已保存", "success");
      } catch (err) {
        showToast(err.message || "保存设置失败", "error");
      } finally {
        saveBtn.disabled = false;
      }
    });

    // Transcript tabs (PDF vs paste text)
    document.querySelectorAll(".tab-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.transcriptTab = btn.dataset.tab;
        document.querySelectorAll(".tab-btn").forEach((b) => b.classList.toggle("active", b === btn));
        $("pdfDropzone").classList.toggle("hidden", state.transcriptTab !== "pdf");
        $("textPasteBox").classList.toggle("hidden", state.transcriptTab !== "text");
      });
    });

    // Drag & drop helpers
    function bindDropzone(zoneEl, inputEl, onFile) {
      zoneEl.addEventListener("dragover", (e) => {
        e.preventDefault();
        zoneEl.classList.add("drag-over");
      });
      zoneEl.addEventListener("dragleave", () => zoneEl.classList.remove("drag-over"));
      zoneEl.addEventListener("drop", (e) => {
        e.preventDefault();
        zoneEl.classList.remove("drag-over");
        const f = e.dataTransfer?.files?.[0];
        if (f) onFile(f);
      });
      inputEl.addEventListener("change", () => {
        const f = inputEl.files?.[0];
        if (f) onFile(f);
      });
    }

    bindDropzone($("audioDropzone"), $("audioFileInput"), (file) => {
      state.selectedAudioFile = file;
      const pill = $("audioFilePill");
      pill.textContent = `✓ ${file.name} (${(file.size / 1024 / 1024).toFixed(1)} MB)`;
      pill.classList.remove("hidden");
      if (!$("titleInput").value.trim()) {
        $("titleInput").value = file.name.replace(/\.[^.]+$/, "");
      }
    });

    bindDropzone($("pdfDropzone"), $("pdfFileInput"), (file) => {
      state.selectedPdfFile = file;
      const pill = $("pdfFilePill");
      pill.textContent = `✓ ${file.name} (${(file.size / 1024).toFixed(0)} KB)`;
      pill.classList.remove("hidden");
    });

    // Upload Form submit
    $("uploadForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      const errBox = $("uploadError");
      errBox.classList.add("hidden");

      if (!state.selectedAudioFile) {
        errBox.textContent = "请先选择听力 MP3 / 音频文件。";
        errBox.classList.remove("hidden");
        return;
      }

      const pasted = $("transcriptTextarea").value.trim();
      if (state.transcriptTab === "pdf" && !state.selectedPdfFile && !pasted) {
        errBox.textContent = "请上传听力原文 PDF 文件（或切换到直接粘贴原文）。";
        errBox.classList.remove("hidden");
        return;
      }
      if (state.transcriptTab === "text" && !pasted) {
        errBox.textContent = "请粘贴听力原文文本。";
        errBox.classList.remove("hidden");
        return;
      }

      const fd = new FormData();
      fd.append("audio", state.selectedAudioFile);
      if (state.transcriptTab === "pdf" && state.selectedPdfFile) {
        fd.append("pdf", state.selectedPdfFile);
      } else {
        fd.append("transcript_text", pasted);
      }
      fd.append("title", $("titleInput").value.trim());
      fd.append("language", $("languageSelect").value);
      fd.append("model_size", $("modelSelect").value);

      const submitBtn = $("submitUploadBtn");
      submitBtn.disabled = true;
      submitBtn.textContent = "正在上传并解析原文...";

      try {
        const res = await apiJson("/api/projects", { method: "POST", body: fd });
        state.selectedAudioFile = null;
        state.selectedPdfFile = null;
        $("audioFileInput").value = "";
        $("pdfFileInput").value = "";
        $("audioFilePill").classList.add("hidden");
        $("pdfFilePill").classList.add("hidden");
        $("titleInput").value = "";

        await loadProjectList();
        await openProject(res.id);
      } catch (err) {
        errBox.textContent = err.message || "上传失败";
        errBox.classList.remove("hidden");
      } finally {
        submitBtn.disabled = false;
        submitBtn.textContent = "开始智能同步对齐";
      }
    });

    // Player controls
    $("playPauseBtn").addEventListener("click", togglePlayPause);
    $("prevSentenceBtn").addEventListener("click", () => jumpRelativeSentence(-1));
    $("nextSentenceBtn").addEventListener("click", () => jumpRelativeSentence(1));
    $("replaySentenceBtn").addEventListener("click", replayCurrentSentence);

    document.querySelectorAll(".mode-btn").forEach((btn) => {
      btn.addEventListener("click", () => setPlayMode(btn.dataset.mode));
    });

    $("loopGapSelect").addEventListener("change", (e) => {
      state.loopGapMs = parseInt(e.target.value, 10) || 0;
    });

    $("speedSelect").addEventListener("change", (e) => {
      audio.playbackRate = parseFloat(e.target.value) || 1.0;
    });

    $("volumeRange").addEventListener("input", (e) => {
      audio.volume = parseFloat(e.target.value);
    });

    audio.addEventListener("play", updatePlayButton);
    audio.addEventListener("pause", updatePlayButton);
    audio.addEventListener("ended", () => {
      updatePlayButton();
      clearLoopTimer();
      const activeTarget =
        state.soloOverride ||
        (state.playMode !== "continuous"
          ? state.spokenSentences.find((s) => s.id === state.activeSentenceId)
          : null);
      const loopMode = state.soloOverride ? state.soloOverride.mode === "loop" : state.playMode === "loop";
      if (activeTarget && loopMode) {
        state.loopGapTimer = setTimeout(() => {
          if (!state.currentProject) return;
          state.lastSeekMs = performance.now();
          audio.currentTime = activeTarget.start;
          audio.play().catch(() => {});
          updatePlayButton();
        }, state.loopGapMs);
      } else if (activeTarget) {
        state.soloOverride = null;
        state.pausedAtSentenceEnd = true;
        $("pauseCue").classList.remove("hidden");
        updateSoloButtonStates();
      }
    });

    // Waveform scrubbing
    const wfWrap = $("waveformWrap");
    let scrubbing = false;
    const seekFromPointer = (clientX, playNow = false) => {
      const rect = wfWrap.getBoundingClientRect();
      const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
      const dur = state.currentProject?.duration || audio.duration || 0;
      const target = ratio * dur;
      clearLoopTimer();
      state.soloOverride = null;
      state.pausedAtSentenceEnd = false;
      state.lastSeekMs = performance.now();
      $("pauseCue").classList.add("hidden");
      audio.currentTime = target;
      const s = findSentenceAtTime(target);
      if (s) setActiveSentence(s.id, true);
      if (playNow && audio.paused) {
        audio.play().catch(() => {});
      }
      drawWaveform();
    };

    wfWrap.addEventListener("mousedown", (e) => {
      scrubbing = true;
      seekFromPointer(e.clientX, false);
    });
    window.addEventListener("mousemove", (e) => {
      if (scrubbing) seekFromPointer(e.clientX, false);
    });
    window.addEventListener("mouseup", () => {
      scrubbing = false;
    });
    wfWrap.addEventListener("mousemove", (e) => {
      const rect = wfWrap.getBoundingClientRect();
      const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
      const dur = state.currentProject?.duration || audio.duration || 0;
      const hint = $("waveformHoverTime");
      hint.style.left = `${ratio * 100}%`;
      hint.textContent = formatTime(ratio * dur);
    });

    // Lyrics scroll & auto-scroll pause detection
    const lScroll = $("lyricsScroll");
    let scrollReleaseTimer = null;
    lScroll.addEventListener("wheel", () => {
      state.userScrolling = true;
      $("jumpActiveBtn").classList.toggle("hidden", state.activeSentenceId == null);
      if (scrollReleaseTimer) clearTimeout(scrollReleaseTimer);
      scrollReleaseTimer = setTimeout(() => {
        state.userScrolling = false;
        $("jumpActiveBtn").classList.add("hidden");
      }, 4000);
    });

    $("jumpActiveBtn").addEventListener("click", () => {
      state.userScrolling = false;
      $("jumpActiveBtn").classList.add("hidden");
      if (state.activeSentenceId != null) scrollToSentence(state.activeSentenceId);
    });

    $("autoScrollBtn").addEventListener("click", () => {
      state.autoScroll = !state.autoScroll;
      $("autoScrollBtn").classList.toggle("active", state.autoScroll);
    });

    $("blindModeBtn").addEventListener("click", () => {
      state.blindMode = !state.blindMode;
      $("blindModeBtn").classList.toggle("active", state.blindMode);
      $("lyricsList").classList.toggle("blind-mode", state.blindMode);
      document.querySelectorAll(".lyric-row.revealed").forEach((el) => el.classList.remove("revealed"));
    });

    $("notesFilterBtn").addEventListener("click", () => {
      closeOpenNoteEditorIfAny(null);
      state.notesOnly = !state.notesOnly;
      $("notesFilterBtn").classList.toggle("note-filter-active", state.notesOnly);
      renderLyrics();
    });

    $("searchInput").addEventListener("input", (e) => {
      closeOpenNoteEditorIfAny(null);
      state.searchQuery = e.target.value;
      renderLyrics();
    });

    // Translate dropdown & cancel
    $("translateMenuBtn").addEventListener("click", (e) => {
      e.stopPropagation();
      $("exportDropdown").classList.add("hidden");
      $("translateDropdown").classList.toggle("hidden");
    });

    document.querySelectorAll("[data-translate]").forEach((btn) => {
      btn.addEventListener("click", () => {
        closeAllDropdowns();
        const action = btn.dataset.translate;
        if (action === "untranslated") {
          startBatchTranslate(false);
        } else if (action === "all") {
          startBatchTranslate(true);
        } else if (action === "toggle") {
          state.showTranslation = !state.showTranslation;
          writeStorage("ls.showTranslation", state.showTranslation ? "1" : "0");
          syncTranslationToggleUi();
        } else if (action === "settings") {
          openSettingsModal();
        }
      });
    });

    $("cancelTranslateBtn").addEventListener("click", () => cancelBatchTranslate(false));

    // Export menu
    $("exportMenuBtn").addEventListener("click", (e) => {
      e.stopPropagation();
      $("translateDropdown").classList.add("hidden");
      $("exportDropdown").classList.toggle("hidden");
    });
    document.addEventListener("click", closeAllDropdowns);
    document.querySelectorAll("[data-export]").forEach((btn) => {
      btn.addEventListener("click", () => {
        if (!state.currentProject) return;
        const link = document.createElement("a");
        link.href = `/api/projects/${state.currentProject.id}/export?format=${btn.dataset.export}`;
        link.download = "";
        document.body.appendChild(link);
        link.click();
        link.remove();
      });
    });

    // Realign modal & retry
    const openRealign = () => {
      if (!state.currentProject) return;
      $("realignLanguage").value = state.currentProject.language || "auto";
      $("realignModel").value = state.currentProject.model_size || "base";
      $("realignModal").classList.remove("hidden");
    };
    $("realignBtn").addEventListener("click", openRealign);
    $("retryRealignBtn").addEventListener("click", openRealign);
    $("cancelRealignBtn").addEventListener("click", () => $("realignModal").classList.add("hidden"));
    $("realignModal").addEventListener("click", (e) => {
      if (e.target === $("realignModal")) $("realignModal").classList.add("hidden");
    });
    $("confirmRealignBtn").addEventListener("click", async () => {
      if (!state.currentProject) return;
      const pid = state.currentProject.id;
      $("realignModal").classList.add("hidden");
      try {
        await apiJson(`/api/projects/${pid}/realign`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            language: $("realignLanguage").value,
            model_size: $("realignModel").value,
          }),
        });
        await openProject(pid);
      } catch (err) {
        showToast(err.message || "重新对齐请求失败", "error");
      }
    });

    // Keyboard shortcuts
    document.addEventListener("keydown", (e) => {
      // Escape closes open modals
      if (e.key === "Escape") {
        if (!$("confirmModal").classList.contains("hidden")) {
          e.preventDefault();
          resolveConfirm(false);
          return;
        }
        if (!$("settingsModal").classList.contains("hidden")) {
          e.preventDefault();
          closeSettingsModal();
          return;
        }
        if (!$("realignModal").classList.contains("hidden")) {
          e.preventDefault();
          $("realignModal").classList.add("hidden");
          return;
        }
      }

      // Cmd/Ctrl + \ toggles sidebar
      if ((e.metaKey || e.ctrlKey) && !e.altKey && e.code === "Backslash") {
        e.preventDefault();
        toggleSidebar();
        return;
      }

      // Never trigger playback shortcuts when modifier keys are held (e.g., Cmd+C / Ctrl+C / Cmd+R)
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (hasOpenModal()) return;

      const activeEl = document.activeElement;
      const tag = activeEl?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || activeEl?.isContentEditable) return;
      if (!state.currentProject || state.currentProject.status !== "ready") return;

      if (e.code === "Space") {
        e.preventDefault();
        togglePlayPause();
      } else if (e.code === "ArrowLeft" || e.code === "ArrowUp") {
        e.preventDefault();
        jumpRelativeSentence(-1);
      } else if (e.code === "ArrowRight" || e.code === "ArrowDown") {
        e.preventDefault();
        jumpRelativeSentence(1);
      } else if (e.key === "r" || e.key === "R") {
        e.preventDefault();
        replayCurrentSentence();
      } else if (e.key === "b" || e.key === "B") {
        e.preventDefault();
        $("blindModeBtn").click();
      } else if (e.key === "1") {
        setPlayMode("continuous");
      } else if (e.key === "2") {
        setPlayMode("single");
      } else if (e.key === "3") {
        setPlayMode("loop");
      }
    });

    window.addEventListener("resize", () => {
      if (!isMobileViewport()) {
        closeMobileDrawer();
      }
      drawWaveform();
    });
  }

  // Boot
  if (window.location.search && window.location.search.includes("v=")) {
    try {
      window.history.replaceState(null, "", window.location.pathname + window.location.hash);
    } catch (_) {}
  }
  initTheme();
  applySidebarCollapsedState();
  syncTranslationToggleUi();
  initEvents();
  startHeartbeat();
  loadProjectList().then(() => {
    if (state.projects.length > 0 && state.projects[0].status === "ready") {
      openProject(state.projects[0].id);
    } else {
      showView("upload");
    }
  });
})();
