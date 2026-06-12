/* eslint-disable no-console */
(function () {
  const STORAGE_KEY = "english-tutor-settings";
  const VOLC_TTS_SSE_URL = "https://openspeech.bytedance.com/api/v3/tts/unidirectional/sse";
  const MINIMAX_TTS_URL = "https://api.minimaxi.com/v1/t2a_v2";
  const TTS_PROXY_PATH = "/tts";
  const CHAT_PROXY_PATH = "/api/chat";
  const CONFIG_STATUS_PATH = "/api/config/status";

  const SAMPLE_TEXT = `AI is here, and it's probably going to stick around for a while. There will be more and more artificially generated podcasts. How do we set ourselves apart?

One obvious solution is interviewing actual people, but that's not a strategy or format that works for everyone.

What about not driving ourselves crazy with editing every little thing out? Leave mistakes in. (As long as they're not glaring or slanderous.) Humans screw up. And it could take some of the work out of the editing process. The occasional filler word or dead air might actually benefit creators.

Just spitballing a thought I had. Curious what other folks think and what y'all might be doing to set yourselves apart from our incoming robot overlords.`;

  const DEFAULT_SETTINGS = {
    deepseekModel: "deepseek-v4-pro",
    deepseekThinking: false,
    volcResourceId: "seed-tts-2.0",
    volcSpeaker: "en_female_stokie_uranus_bigtts",
    volcSpeakerZh: "zh_female_xiaohe_uranus_bigtts",
    ttsEngine: "volcengine",
    minimaxModel: "speech-2.8-hd",
    minimaxSpeaker: "English_radiant_girl",
    minimaxSpeakerZh: "Chinese (Mandarin)_Lyrical_Voice",
    ttsSpeed: 1,
    ttsPitch: 0,
    repeat05: 2,
    repeat07: 2,
    repeat10: 1,
    sentenceGap: 600,
    speakWords: true,
  };

  const state = {
    settings: loadSettings(),
    sentences: [],
    selected: new Set(),
    dragging: false,
    dragAnchor: null,
    didDrag: false,
    dragStartX: 0,
    dragStartY: 0,
    dragBase: null,
    currentSentenceIdx: -1,
    playing: false,
    paused: false,
    abortController: null,
    ttsStatus: "checking",
    audioCache: new Map(),
    currentSessionId: null,
    wordMeanings: new Map(),
    serverOk: false,
    apiConfig: {
      deepseek: false,
      minimax: false,
      volcengine: false,
      volcAuthMode: "app",
    },
    sessionCache: null,
  };

  const $ = (id) => document.getElementById(id);

  const els = {
    textInput: $("textInput"),
    reader: $("reader"),
    selectionCount: $("selectionCount"),
    btnParse: $("btnParse"),
    btnClearSelection: $("btnClearSelection"),
    btnClearReaderSelection: $("btnClearReaderSelection"),
    btnLoadSample: $("btnLoadSample"),
    btnLearnWords: $("btnLearnWords"),
    btnStart: $("btnStart"),
    btnPause: $("btnPause"),
    btnPrev: $("btnPrev"),
    btnNext: $("btnNext"),
    btnSettings: $("btnSettings"),
    btnCloseSettings: $("btnCloseSettings"),
    drawer: $("settingsDrawer"),
    drawerBackdrop: $("drawerBackdrop"),
    settingsForm: $("settingsForm"),
    btnTestTts: $("btnTestTts"),
    vocabCards: $("vocabCards"),
    learnPlaceholder: $("learnPlaceholder"),
    progressLabel: $("progressLabel"),
    statusText: $("statusText"),
    ttsBadge: $("ttsBadge"),
    recordsList: $("recordsList"),
    btnNewConversation: $("btnNewConversation"),
    recordsSidebar: $("recordsSidebar"),
    recordsBackdrop: $("recordsBackdrop"),
    btnToggleRecords: $("btnToggleRecords"),
  };

  const blobUrlCache = new Map();

  function loadSettings() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return { ...DEFAULT_SETTINGS };
      const parsed = JSON.parse(raw);
      delete parsed.deepseekKey;
      delete parsed.volcAuthMode;
      delete parsed.volcKey;
      delete parsed.volcAppId;
      delete parsed.volcAccessKey;
      delete parsed.minimaxApiKey;
      return { ...DEFAULT_SETTINGS, ...parsed };
    } catch {
      return { ...DEFAULT_SETTINGS };
    }
  }

  function saveSettings(s) {
    state.settings = { ...state.settings, ...s };
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state.settings));
  }

  function uuid() {
    return crypto.randomUUID ? crypto.randomUUID() : `req-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  }

  function normalizeWord(w) {
    return w.toLowerCase().replace(/^[^a-z']+|[^a-z']+$/gi, "");
  }

  function wordKey(sentenceIdx, tokenIdx) {
    return `${sentenceIdx}:${tokenIdx}`;
  }

  function splitSentences(text) {
    const cleaned = text.replace(/\s+/g, " ").trim();
    if (!cleaned) return [];

    const protectedText = cleaned
      .replace(/\b(Mr|Mrs|Ms|Dr|Prof|Sr|Jr|vs|etc|i\.e|e\.g)\./gi, "$1<DOT>")
      .replace(/\b([A-Z])\./g, "$1<DOT>");

    const parts = protectedText.split(/(?<=[.!?])\s+(?=[A-Z"'])/);
    return parts.map((p) => p.replace(/<DOT>/g, ".").trim()).filter(Boolean);
  }

  function tokenize(sentence) {
    const tokens = [];
    const re = /[A-Za-z]+(?:'[A-Za-z]+)?|[^A-Za-z\s]+|\s+/g;
    let m;
    while ((m = re.exec(sentence)) !== null) {
      const raw = m[0];
      if (/^\s+$/.test(raw)) {
        tokens.push({ type: "space", text: raw });
      } else if (/^[A-Za-z]/.test(raw)) {
        tokens.push({ type: "word", text: raw, norm: normalizeWord(raw) });
      } else {
        tokens.push({ type: "punct", text: raw });
      }
    }
    return tokens;
  }

  function getWordMeaningKey(sentenceIdx, tokenIdx) {
    return wordKey(sentenceIdx, tokenIdx);
  }

  function setWordMeaning(sentenceIdx, phrase, meaning) {
    phrase.tokenIndices.forEach((ti) => {
      state.wordMeanings.set(getWordMeaningKey(sentenceIdx, ti), meaning);
    });
  }

  function renderReader() {
    els.reader.innerHTML = "";
    els.reader.classList.remove("empty");

    if (!state.sentences.length) {
      els.reader.classList.add("empty");
      els.reader.innerHTML =
        '<p class="empty-msg">解析文本后显示英文与中文对照，在英文段落中划选生词</p>';
      updateSelectionCount();
      return;
    }

    state.sentences.forEach((sent, si) => {
      const block = document.createElement("div");
      block.className = "sentence-block";
      block.dataset.sentenceIdx = String(si);

      const en = document.createElement("p");
      en.className = "sentence sentence-en";

      sent.tokens.forEach((tok, ti) => {
        if (tok.type === "space") {
          en.appendChild(document.createTextNode(tok.text));
          return;
        }
        if (tok.type === "punct") {
          const span = document.createElement("span");
          span.className = "punct";
          span.textContent = tok.text;
          en.appendChild(span);
          return;
        }
        const meaning = state.wordMeanings.get(getWordMeaningKey(si, ti));
        const wrap = document.createElement("span");
        wrap.className = "word-wrap";
        const span = document.createElement("span");
        span.className = "word";
        span.textContent = tok.text;
        span.dataset.sentenceIdx = String(si);
        span.dataset.tokenIdx = String(ti);
        span.dataset.norm = tok.norm;
        if (state.selected.has(wordKey(si, ti))) span.classList.add("unknown");
        if (meaning) span.classList.add("learned");
        wrap.appendChild(span);
        if (meaning) {
          const gloss = document.createElement("span");
          gloss.className = "word-gloss";
          gloss.textContent = meaning;
          wrap.appendChild(gloss);
        }
        en.appendChild(wrap);
      });

      const ctrl = document.createElement("div");
      ctrl.className = "sentence-controls";
      const rate = sent.playRate || 1;

      const rateBtn = document.createElement("button");
      rateBtn.type = "button";
      rateBtn.className = "btn btn-xs sentence-rate-btn" + (rate !== 1 ? " active" : "");
      rateBtn.dataset.sentenceIdx = String(si);
      rateBtn.textContent = `${rate}×`;
      rateBtn.title = "切换播放速度：0.8× 为减速播放（不重新合成音频）";

      const replayBtn = document.createElement("button");
      replayBtn.type = "button";
      replayBtn.className = "btn btn-xs sentence-replay-btn";
      replayBtn.dataset.sentenceIdx = String(si);
      replayBtn.textContent = "🔊 再一遍";

      ctrl.appendChild(rateBtn);
      ctrl.appendChild(replayBtn);

      const zh = document.createElement("p");
      zh.className = "sentence-zh";
      if (sent.translationZh === undefined) {
        zh.textContent = "翻译加载中...";
        zh.classList.add("loading");
      } else if (sent.translationZh) {
        zh.textContent = sent.translationZh;
      } else {
        zh.textContent = "（暂无翻译）";
        zh.classList.add("muted");
      }

      block.appendChild(en);
      block.appendChild(ctrl);
      block.appendChild(zh);
      els.reader.appendChild(block);
    });

    updateSelectionCount();
  }

  function updateSelectionCount() {
    const phrases = getAllSelectedPhrases();
    const phraseCount = phrases.length;
    const wordCount = state.selected.size;
    els.selectionCount.textContent =
      phraseCount === wordCount
        ? `已选 ${wordCount} 个生词`
        : `已选 ${phraseCount} 个词/词组（${wordCount} 词）`;
  }

  function setStatus(text) {
    els.statusText.textContent = text;
  }

  function setTtsBadge(status, label) {
    state.ttsStatus = status;
    els.ttsBadge.textContent = label;
    els.ttsBadge.className = "badge " + (status === "ok" ? "ok" : status === "warn" ? "warn" : status === "err" ? "err" : "");
  }

  function highlightSentence(idx) {
    document.querySelectorAll(".sentence-block").forEach((el) => {
      el.classList.toggle("current", Number(el.dataset.sentenceIdx) === idx);
    });
  }

  function highlightPhrase(sentenceIdx, phrase) {
    document.querySelectorAll(".word").forEach((el) => {
      const si = Number(el.dataset.sentenceIdx);
      const ti = Number(el.dataset.tokenIdx);
      const match =
        si === sentenceIdx && phrase?.tokenIndices?.includes(ti);
      el.classList.toggle("current-word", match);
    });
  }

  function clearWordHighlight() {
    document.querySelectorAll(".word.current-word").forEach((el) => {
      el.classList.remove("current-word");
    });
  }

  function areWordTokensConnected(sent, fromTi, toTi) {
    for (let i = fromTi + 1; i < toTi; i++) {
      if (sent.tokens[i].type === "word") return false;
    }
    return true;
  }

  function buildPhraseText(sent, fromTi, toTi) {
    return sent.tokens
      .slice(fromTi, toTi + 1)
      .map((t) => t.text)
      .join("")
      .replace(/\s+/g, " ")
      .trim();
  }

  function getSelectedPhrasesInSentence(sentenceIdx) {
    const sent = state.sentences[sentenceIdx];
    const wordIndices = [];
    sent.tokens.forEach((tok, ti) => {
      if (tok.type === "word" && state.selected.has(wordKey(sentenceIdx, ti))) {
        wordIndices.push(ti);
      }
    });
    wordIndices.sort((a, b) => a - b);
    if (!wordIndices.length) return [];

    const groups = [[wordIndices[0]]];
    for (let i = 1; i < wordIndices.length; i++) {
      const prev = groups[groups.length - 1];
      const cur = wordIndices[i];
      const last = prev[prev.length - 1];
      if (areWordTokensConnected(sent, last, cur)) {
        prev.push(cur);
      } else {
        groups.push([cur]);
      }
    }

    return groups.map((indices) => {
      const fromTi = indices[0];
      const toTi = indices[indices.length - 1];
      const text = buildPhraseText(sent, fromTi, toTi);
      return {
        text,
        norm: normalizeWord(text.replace(/\s+/g, " ")),
        tokenIndices: indices,
        fromTi,
        toTi,
        isPhrase: indices.length > 1,
      };
    });
  }

  function getAllSelectedPhrases() {
    const items = [];
    state.sentences.forEach((_, si) => {
      getSelectedPhrasesInSentence(si).forEach((p) => items.push({ ...p, sentenceIdx: si }));
    });
    return items;
  }

  function selectionSignature() {
    return [...state.selected].sort().join("|");
  }

  async function fetchSentenceTranslations(sentences) {
    const s = state.settings;

    const numbered = sentences.map((t, i) => `${i + 1}. ${t}`).join("\n");
    const prompt = `将以下英文句子逐句翻译成自然流畅的中文。返回 JSON：
{"translations": ["第1句中文", "第2句中文", ...]}
句子数量必须与输入一致（共 ${sentences.length} 句）。

${numbered}`;

    const data = await callDeepseek(
      buildDeepseekPayload(s, {
        model: s.deepseekModel,
        messages: [
          { role: "system", content: "Return valid JSON only. Natural Chinese translation." },
          { role: "user", content: prompt },
        ],
        response_format: { type: "json_object" },
        temperature: 0.2,
      })
    );
    const parsed = parseJsonLoose(data.choices?.[0]?.message?.content || "{}");
    const list = parsed.translations || [];
    if (list.length < sentences.length) {
      while (list.length < sentences.length) list.push("");
    }
    return list.slice(0, sentences.length);
  }

  async function parseText() {
    const text = els.textInput.value.trim();
    if (!text) {
      setStatus("请先输入文本");
      return;
    }
    state.sentences = splitSentences(text).map((s) => ({
      text: s,
      tokens: tokenize(s),
      translationZh: undefined,
    }));
    state.selected.clear();
    state.wordMeanings.clear();
    state.currentSentenceIdx = -1;
    lastExplainedSig = "";
    explainAbort?.abort();
    renderReader();
    updateControls();
    try {
      await syncSessionSourceText();
    } catch (err) {
      console.warn("保存原文到本地失败", err);
    }
    setStatus(`已解析 ${state.sentences.length} 句，正在翻译...`);
    els.progressLabel.textContent = "未开始";

    let translations = [];
    try {
      translations = await fetchSentenceTranslations(state.sentences.map((x) => x.text));
      state.sentences.forEach((sent, i) => {
        sent.translationZh = translations[i] || "";
      });
      renderReader();
      setStatus(`已解析 ${state.sentences.length} 句并完成中文翻译，可在英文段落划选生词`);
    } catch (err) {
      state.sentences.forEach((sent) => {
        sent.translationZh = "";
      });
      renderReader();
      setStatus(`翻译失败: ${err.message}`);
      return;
    }

    try {
      await saveTranslationsToSession(translations);
    } catch (err) {
      console.warn("保存翻译到本地失败", err);
      if (!state.serverOk) {
        setStatus("翻译已完成。本地保存失败：请用 python3 server.py 启动（不要用 http.server）");
      }
    }
  }

  function toggleWord(sentenceIdx, tokenIdx) {
    const key = wordKey(sentenceIdx, tokenIdx);
    if (state.selected.has(key)) state.selected.delete(key);
    else state.selected.add(key);
    renderReader();
  }

  function clearSelection() {
    state.selected.clear();
    lastExplainedSig = "";
    explainAbort?.abort();
    renderReader();
    hideVocabCards();
    updateControls();
  }

  const DRAG_THRESHOLD = 4;

  function applyRange(sentenceIdx, fromIdx, toIdx, mode) {
    const min = Math.min(fromIdx, toIdx);
    const max = Math.max(fromIdx, toIdx);
    const sent = state.sentences[sentenceIdx];
    sent.tokens.forEach((tok, idx) => {
      if (tok.type !== "word" || idx < min || idx > max) return;
      const key = wordKey(sentenceIdx, idx);
      if (mode === "select") state.selected.add(key);
      else state.selected.delete(key);
    });
    renderReader();
  }

  function finishSelectionChange(action) {
    const sig = selectionSignature();
    if (!sig) {
      explainAbort?.abort();
      hideVocabCards();
      lastExplainedSig = "";
      setStatus("已取消划选");
      updateControls();
      return;
    }

    lastExplainedSig = "";
    if (action === "add") {
      setStatus(`已选 ${getAllSelectedPhrases().length} 个词/词组，点击「学习生词」开始讲解`);
    } else {
      setStatus("已取消部分划选");
    }
    updateControls();
  }

  function findWordEl(target) {
    const direct = target.closest(".word");
    if (direct) return direct;
    const wrap = target.closest(".word-wrap");
    return wrap ? wrap.querySelector(".word") : null;
  }

  function beginWordDrag(e, word) {
    e.preventDefault();
    const si = Number(word.dataset.sentenceIdx);
    const ti = Number(word.dataset.tokenIdx);
    const key = wordKey(si, ti);
    state.dragging = true;
    state.didDrag = false;
    state.dragStartX = e.clientX;
    state.dragStartY = e.clientY;
    state.dragBase = new Set(state.selected);
    state.dragAnchor = {
      si,
      ti,
      mode: state.selected.has(key) ? "deselect" : "select",
    };
    if (els.reader.setPointerCapture) {
      try {
        els.reader.setPointerCapture(e.pointerId);
      } catch {
        /* ignore */
      }
    }
  }

  function updateWordDrag(e) {
    if (!state.dragging || !state.dragAnchor) return;
    const word = findWordEl(e.target);
    if (!word) return;
    const si = Number(word.dataset.sentenceIdx);
    const ti = Number(word.dataset.tokenIdx);
    if (si !== state.dragAnchor.si) return;

    const dx = Math.abs(e.clientX - state.dragStartX);
    const dy = Math.abs(e.clientY - state.dragStartY);
    if (dx < DRAG_THRESHOLD && dy < DRAG_THRESHOLD && ti === state.dragAnchor.ti) return;

    if (e.cancelable) e.preventDefault();
    state.didDrag = true;
    state.selected = new Set(state.dragBase);
    applyRange(si, state.dragAnchor.ti, ti, state.dragAnchor.mode);
  }

  function endWordDrag(e) {
    if (!state.dragging || !state.dragAnchor) return;

    const { si, ti, mode } = state.dragAnchor;
    if (!state.didDrag) {
      const key = wordKey(si, ti);
      const wasSelected = state.selected.has(key);
      toggleWord(si, ti);
      finishSelectionChange(wasSelected ? "remove" : "add");
    } else {
      finishSelectionChange(mode === "select" ? "add" : "remove");
    }

    if (els.reader.releasePointerCapture) {
      try {
        els.reader.releasePointerCapture(e.pointerId);
      } catch {
        /* ignore */
      }
    }

    state.dragging = false;
    state.dragAnchor = null;
    state.dragBase = null;
    state.didDrag = false;
  }

  function bindReaderEvents() {
    els.reader.addEventListener("pointerdown", (e) => {
      if (e.pointerType === "mouse" && e.button !== 0) return;
      const word = findWordEl(e.target);
      if (!word) return;
      beginWordDrag(e, word);
    });

    els.reader.addEventListener("pointermove", updateWordDrag);

    document.addEventListener("pointerup", endWordDrag);
    document.addEventListener("pointercancel", endWordDrag);

    els.reader.addEventListener("click", (e) => {
      const rateBtn = e.target.closest(".sentence-rate-btn");
      if (rateBtn) {
        toggleSentenceRate(Number(rateBtn.dataset.sentenceIdx), rateBtn);
        return;
      }
      const replayBtn = e.target.closest(".sentence-replay-btn");
      if (replayBtn) {
        playSentenceManual(Number(replayBtn.dataset.sentenceIdx));
      }
    });

    els.reader.addEventListener("dblclick", (e) => {
      const word = findWordEl(e.target);
      if (!word) return;
      const si = Number(word.dataset.sentenceIdx);
      const ti = Number(word.dataset.tokenIdx);
      const phrase = getSelectedPhrasesInSentence(si).find((p) => p.tokenIndices.includes(ti));
      if (!phrase) return;
      phrase.tokenIndices.forEach((idx) => state.selected.delete(wordKey(si, idx)));
      renderReader();
      finishSelectionChange("remove");
    });

    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && state.selected.size > 0) {
        clearSelection();
        setStatus("已清空划选");
      }
    });
  }

  function fillSettingsForm() {
    const s = state.settings;
    $("deepseekModel").value = s.deepseekModel;
    $("deepseekThinking").checked = !!s.deepseekThinking;
    $("volcResourceId").value = s.volcResourceId;
    $("volcSpeaker").value = s.volcSpeaker;
    $("volcSpeakerZh").value = s.volcSpeakerZh || "zh_female_xiaohe_uranus_bigtts";
    $("ttsEngine").value = s.ttsEngine || "volcengine";
    $("minimaxModel").value = s.minimaxModel || "speech-2.8-hd";
    $("minimaxSpeaker").value = s.minimaxSpeaker || "English_radiant_girl";
    $("minimaxSpeakerZh").value = s.minimaxSpeakerZh || "Chinese (Mandarin)_Lyrical_Voice";
    $("ttsSpeed").value = s.ttsSpeed ?? 1;
    $("ttsPitch").value = s.ttsPitch ?? 0;
    updateTtsEngineFields();
    $("repeat05").value = s.repeat05;
    $("repeat07").value = s.repeat07;
    $("repeat10").value = s.repeat10;
    $("sentenceGap").value = s.sentenceGap;
    $("speakWords").checked = s.speakWords;
  }

  function readSettingsForm() {
    return {
      deepseekModel: $("deepseekModel").value.trim() || "deepseek-chat",
      deepseekThinking: $("deepseekThinking").checked,
      volcResourceId: $("volcResourceId").value.trim() || "seed-tts-2.0",
      volcSpeaker: $("volcSpeaker").value,
      volcSpeakerZh: $("volcSpeakerZh").value,
      ttsEngine: $("ttsEngine").value || "volcengine",
      minimaxModel: $("minimaxModel").value || "speech-2.8-hd",
      minimaxSpeaker: $("minimaxSpeaker").value,
      minimaxSpeakerZh: $("minimaxSpeakerZh").value,
      ttsSpeed: clampNumber(Number($("ttsSpeed").value), 0.5, 2, 1),
      ttsPitch: clampNumber(Number($("ttsPitch").value), -12, 12, 0),
      repeat05: Number($("repeat05").value) || 0,
      repeat07: Number($("repeat07").value) || 0,
      repeat10: Number($("repeat10").value) || 0,
      sentenceGap: Number($("sentenceGap").value) || 0,
      speakWords: $("speakWords").checked,
    };
  }

  function openDrawer() {
    closeRecordsSidebar();
    fillSettingsForm();
    els.drawer.classList.add("open");
    els.drawer.setAttribute("aria-hidden", "false");
  }

  function closeDrawer() {
    els.drawer.classList.remove("open");
    els.drawer.setAttribute("aria-hidden", "true");
  }

  function openRecordsSidebar() {
    closeDrawer();
    els.recordsSidebar?.classList.add("open");
    els.recordsBackdrop?.classList.add("open");
    els.recordsBackdrop?.setAttribute("aria-hidden", "false");
    document.body.style.overflow = "hidden";
  }

  function closeRecordsSidebar() {
    els.recordsSidebar?.classList.remove("open");
    els.recordsBackdrop?.classList.remove("open");
    els.recordsBackdrop?.setAttribute("aria-hidden", "true");
    document.body.style.overflow = "";
  }

  function parseJsonLoose(text) {
    try {
      return JSON.parse(text);
    } catch {
      const start = text.indexOf("{");
      const end = text.lastIndexOf("}");
      if (start >= 0 && end > start) {
        return JSON.parse(text.slice(start, end + 1));
      }
      throw new Error("无法解析 JSON");
    }
  }

  function buildDeepseekPayload(s, base) {
    const body = { ...base };
    const isV4 = /^deepseek-v4/i.test(s.deepseekModel);
    if (isV4 && !s.deepseekThinking) {
      body.thinking = { type: "disabled" };
    } else if (isV4 && s.deepseekThinking) {
      body.thinking = { type: "enabled" };
    }
    return body;
  }

  async function callDeepseek(payload) {
    if (!state.apiConfig.deepseek) {
      throw new Error("DeepSeek API Key 未在服务端配置，请在 .env 中设置 DEEPSEEK_API_KEY");
    }
    if (!state.serverOk) {
      throw new Error("需要本地 server.py 代理 DeepSeek 请求");
    }

    const res = await fetch(CHAT_PROXY_PATH, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });

    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`DeepSeek 错误 ${res.status}: ${errText.slice(0, 200)}`);
    }

    return res.json();
  }

  async function fetchBatchPhraseDefinitions(phraseItems) {
    const s = state.settings;
    if (!phraseItems.length) return [];

    const itemList = phraseItems
      .map((item, i) => {
        const p = item.phrase;
        const label = p.isPhrase ? `词组「${p.text}」` : `单词「${p.text}」`;
        return `${i + 1}. ${label}\n   原句: "${item.sentence}"`;
      })
      .join("\n\n");

    const prompt = `你是面向中文学习者的英语词典助教。根据各原句和用户划选的单词或词组，返回 JSON。

划选内容（共 ${phraseItems.length} 项，按序号一一对应）:
${itemList}

要求:
1. 连续划选视为一个词组，不要拆成单个词
2. 按词典格式给出释义：区分英式/美式音标，释义按词性分行列出（可有多个词性）
3. definitions 数组每项格式为 { "pos": "adj.", "meaning": "中文释义" }，pos 用英文缩写（n./v./adj./adv./prep. 等），meaning 用中文
4. ipaUk、ipaUs 分别填写英式、美式 IPA，带斜杠，如 "/ˈkɔːnəd/"；词组可留空字符串
5. inSentence 说明该词/词组在本句中的具体含义（一句话）
6. narration 是一段适合朗读的讲解（30-60字），先读英文再读中文，如："cornered，英 /ˈkɔːnəd/，美 /ˈkɔːrnərd/。形容词，被逼入绝境的、走投无路的。"
7. items 数组长度必须等于 ${phraseItems.length}，顺序与序号一致，每项带 index 字段

返回格式:
{
  "items": [
    {
      "index": 1,
      "text": "与输入一致的原文",
      "ipaUk": "/英式音标/",
      "ipaUs": "/美式音标/",
      "definitions": [
        { "pos": "adj.", "meaning": "释义1" },
        { "pos": "v.", "meaning": "释义2" }
      ],
      "inSentence": "在本句中的含义",
      "narration": "适合 TTS 朗读的讲解口播稿"
    }
  ]
}`;

    const data = await callDeepseek(
      buildDeepseekPayload(s, {
        model: s.deepseekModel,
        messages: [
          { role: "system", content: "Return valid JSON only. No markdown." },
          { role: "user", content: prompt },
        ],
        response_format: { type: "json_object" },
        temperature: 0.2,
      })
    );
    const content = data.choices?.[0]?.message?.content || "";
    const parsed = parseJsonLoose(content);
    return parsed.items || parsed.words || [];
  }

  function matchDefinition(definitions, phrase, index = null) {
    if (index != null) {
      const byIndex = definitions.find((d) => Number(d.index) === index + 1);
      if (byIndex) return byIndex;
      if (definitions[index]) return definitions[index];
    }
    const target = phrase.text.toLowerCase();
    return (
      definitions.find((d) => (d.text || d.word || "").toLowerCase() === target) ||
      definitions.find((d) => normalizeWord(d.text || d.word || "") === phrase.norm) ||
      definitions.find((d) => target.includes((d.text || d.word || "").toLowerCase())) ||
      null
    );
  }

  function formatIpa(ipa) {
    const trimmed = (ipa || "").trim();
    if (!trimmed) return "";
    if (trimmed.startsWith("/") && trimmed.endsWith("/")) return trimmed;
    return `/${trimmed.replace(/^\/|\/$/g, "")}/`;
  }

  function normalizeDefinitions(d = {}) {
    if (Array.isArray(d.definitions) && d.definitions.length) {
      return d.definitions
        .map((item) => ({
          pos: (item.pos || "").trim(),
          meaning: (item.meaning || "").trim(),
        }))
        .filter((item) => item.meaning);
    }
    if (d.meaning) {
      return [{ pos: (d.pos || "").trim(), meaning: String(d.meaning).trim() }];
    }
    return [];
  }

  function buildMeaningText(definitions) {
    return definitions
      .map((item) => (item.pos ? `${item.pos} ${item.meaning}` : item.meaning))
      .join("\n");
  }

  function buildCardInfo(phrase, definition) {
    const d = definition || {};
    const definitions = normalizeDefinitions(d);
    const meaning = definitions.length
      ? buildMeaningText(definitions)
      : d.meaning || "（未能获取释义）";
    const ipaUk = formatIpa(d.ipaUk || d.ipa_uk || "");
    const ipaUs = formatIpa(d.ipaUs || d.ipa_us || "");
    const legacyIpa = formatIpa(d.ipa || "");
    return {
      text: phrase.text,
      word: phrase.text,
      ipaUk: ipaUk || legacyIpa,
      ipaUs: ipaUs,
      ipa: ipaUk || ipaUs || legacyIpa,
      definitions,
      pos: d.pos || definitions[0]?.pos || (phrase.isPhrase ? "词组" : ""),
      meaning,
      inSentence: d.inSentence || "",
      narration: d.narration || meaning.split("\n")[0] || "",
    };
  }

  function hashString(str) {
    let h = 0;
    for (let i = 0; i < str.length; i++) h = ((h << 5) - h + str.charCodeAt(i)) | 0;
    return Math.abs(h).toString(36);
  }

  function makeRecordId(phraseText, sentence) {
    return `${normalizeWord(phraseText.replace(/\s+/g, " "))}_${hashString(sentence)}`;
  }

  function makeSentenceAudioId(sentence, s = state.settings) {
    return `sentence_${hashString(sentence)}:en:${getTtsSpeed(s)}:${getTtsPitch(s)}`;
  }

  function clampNumber(value, min, max, fallback) {
    if (!Number.isFinite(value)) return fallback;
    return Math.min(max, Math.max(min, value));
  }

  function getTtsSpeed(s = state.settings) {
    return clampNumber(Number(s.ttsSpeed), 0.5, 2, 1);
  }

  function getTtsPitch(s = state.settings) {
    return clampNumber(Number(s.ttsPitch), -12, 12, 0);
  }

  function getVolcSpeechRate(s = state.settings) {
    return clampNumber(Math.round((getTtsSpeed(s) - 1) * 100), -50, 100, 0);
  }

  function getVolcPitchRate(s = state.settings) {
    return clampNumber(Math.round((getTtsPitch(s) * 50) / 12), -50, 50, 0);
  }

  function cacheKey(text, speaker, s = state.settings) {
    return `${speaker}::${getTtsSpeed(s)}::${getTtsPitch(s)}::${text}`;
  }

  function isMinimaxEngine(s = state.settings) {
    return s.ttsEngine === "minimax";
  }

  function hasTtsCredentials(s = state.settings) {
    return isMinimaxEngine(s) ? state.apiConfig.minimax : state.apiConfig.volcengine;
  }

  function getSpeakerForLanguage(s = state.settings, language = "en") {
    if (isMinimaxEngine(s)) {
      return language === "zh" ? s.minimaxSpeakerZh : s.minimaxSpeaker;
    }
    return language === "zh" ? s.volcSpeakerZh : s.volcSpeaker;
  }

  function validateTtsConfig(s = state.settings) {
    if (!state.serverOk) {
      throw new Error("TTS 需要本地 server.py 代理，请先启动 server.py");
    }
    if (isMinimaxEngine(s)) {
      if (!state.apiConfig.minimax) {
        throw new Error("MiniMax API Key 未在服务端配置，请在 .env 中设置 MINIMAX_API_KEY");
      }
    } else if (!state.apiConfig.volcengine) {
      throw new Error("火山 TTS 未在服务端配置，请在 .env 中设置火山凭证");
    }
  }

  async function parseTtsStream(reader) {
    const chunks = [];
    const decoder = new TextDecoder();
    let buffer = "";
    let finished = false;
    let lastError = null;

    while (!finished) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      let boundary = buffer.indexOf("\n");
      while (boundary >= 0) {
        const rawLine = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 1);
        boundary = buffer.indexOf("\n");
        const line = rawLine.trim();
        if (!line) continue;

        let payload = line;
        if (line.startsWith("data:")) payload = line.slice(5).trim();
        else if (line.startsWith("event:")) continue;

        let json;
        try {
          json = JSON.parse(payload);
        } catch {
          continue;
        }

        if (json.code === 0 && json.data) {
          chunks.push(json.data);
        } else if (json.code === 20000000) {
          finished = true;
        } else if (json.code && json.code !== 0) {
          lastError = json.message || `TTS error code ${json.code}`;
        }
      }
    }

    if (lastError && !chunks.length) throw new Error(lastError);
    return chunks;
  }

  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function formatTime(ts) {
    if (!ts) return "";
    const d = new Date(ts);
    return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  }

  function blobToUrl(audioId, blob) {
    if (blobUrlCache.has(audioId)) return blobUrlCache.get(audioId);
    const url = URL.createObjectURL(blob);
    blobUrlCache.set(audioId, url);
    state.audioCache.set(audioId, url);
    return url;
  }

  async function getPersistedAudioUrl(audioId) {
    if (!audioId) return null;
    if (state.audioCache.has(audioId)) return state.audioCache.get(audioId);
    const blob = await RecordStore.getAudioBlob(audioId);
    if (!blob) return null;
    return blobToUrl(audioId, blob);
  }

  async function synthesizeVolcengineBlob(text, options = {}) {
    const s = state.settings;
    validateTtsConfig(s);

    const speaker = options.speaker || s.volcSpeaker;
    const language = options.language || "en";

    const additions = { explicit_language: language === "zh" ? "zh" : "en" };
    const payload = {
      provider: "volcengine",
      endpoint: VOLC_TTS_SSE_URL,
      headers: {
        "X-Api-Resource-Id": s.volcResourceId || "seed-tts-2.0",
        "X-Api-Request-Id": uuid(),
      },
      body: {
        user: { uid: "english-tutor" },
        req_params: {
          text,
          speaker,
          audio_params: {
            format: "mp3",
            sample_rate: 24000,
            speech_rate: getVolcSpeechRate(s),
            pitch_rate: getVolcPitchRate(s),
          },
          additions: JSON.stringify(additions),
        },
      },
    };

    let res;
    try {
      res = await fetch(TTS_PROXY_PATH, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
    } catch (err) {
      throw new Error(`火山 TTS 请求失败: ${err.message}`);
    }

    if (!res.ok) {
      const errBody = await res.text().catch(() => "");
      let errMsg = errBody.slice(0, 120);
      try {
        const j = JSON.parse(errBody);
        errMsg = j.error || errMsg;
      } catch {
        /* ignore */
      }
      throw new Error(`TTS HTTP ${res.status} ${errMsg}`);
    }

    const chunks = await parseTtsStream(res.body.getReader());
    if (!chunks.length) {
      const logid = res.headers.get("X-Tt-Logid") || "";
      throw new Error(`TTS 未返回音频数据${logid ? ` logid=${logid}` : ""}`);
    }

    const binary = Uint8Array.from(atob(chunks.join("")), (c) => c.charCodeAt(0));
    return new Blob([binary], { type: "audio/mpeg" });
  }

  function hexToMp3Blob(hex) {
    const bytes = new Uint8Array(hex.length / 2);
    for (let i = 0; i < hex.length; i += 2) {
      bytes[i / 2] = parseInt(hex.slice(i, i + 2), 16);
    }
    return new Blob([bytes], { type: "audio/mpeg" });
  }

  async function synthesizeMinimaxBlob(text, options = {}) {
    const s = state.settings;
    validateTtsConfig(s);

    const language = options.language || "en";
    const speaker = options.speaker || getSpeakerForLanguage(s, language);
    const payload = {
      provider: "minimax",
      endpoint: MINIMAX_TTS_URL,
      body: {
        model: s.minimaxModel || "speech-2.8-hd",
        text,
        stream: false,
        voice_setting: {
          voice_id: speaker,
          speed: getTtsSpeed(s),
          vol: 1,
          pitch: getTtsPitch(s),
        },
        audio_setting: {
          format: "mp3",
          sample_rate: 32000,
          bitrate: 128000,
          channel: 1,
        },
        language_boost: language === "zh" ? "Chinese" : "English",
      },
    };

    let res;
    try {
      res = await fetch(TTS_PROXY_PATH, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
    } catch (err) {
      throw new Error(`MiniMax TTS 请求失败: ${err.message}`);
    }

    const json = await res.json().catch(async () => {
      const errBody = await res.text().catch(() => "");
      throw new Error(`MiniMax TTS HTTP ${res.status} ${errBody.slice(0, 120)}`);
    });

    if (!res.ok) {
      throw new Error(json.error || json.base_resp?.status_msg || `MiniMax TTS HTTP ${res.status}`);
    }
    if (json.base_resp?.status_code !== 0) {
      throw new Error(json.base_resp?.status_msg || "MiniMax TTS 失败");
    }
    if (!json.data?.audio) {
      throw new Error("MiniMax TTS 未返回音频数据");
    }

    return hexToMp3Blob(json.data.audio);
  }

  async function synthesizeAudioBlob(text, options = {}) {
    if (isMinimaxEngine()) return synthesizeMinimaxBlob(text, options);
    return synthesizeVolcengineBlob(text, options);
  }

  async function synthesizeVolcengine(text, options = {}) {
    const speaker = options.speaker || getSpeakerForLanguage(state.settings, options.language || "en");
    const memKey = cacheKey(text, speaker);
    if (state.audioCache.has(memKey)) return state.audioCache.get(memKey);
    const blob = await synthesizeAudioBlob(text, options);
    return blobToUrl(memKey, blob);
  }

  async function savePhraseAudio(recordId, phraseText, narration) {
    const audioEnId = `${recordId}:en`;
    const audioZhId = `${recordId}:zh`;
    let audioEnIdSaved = null;
    let audioZhIdSaved = null;

    if (hasTtsCredentials()) {
      try {
        const enBlob = await synthesizeAudioBlob(phraseText, {
          speaker: getSpeakerForLanguage(state.settings, "en"),
          language: "en",
        });
        await RecordStore.putAudio(audioEnId, enBlob);
        blobToUrl(audioEnId, enBlob);
        audioEnIdSaved = audioEnId;
      } catch (err) {
        console.warn("保存英文音频失败", err);
      }

      if (narration) {
        try {
          const zhBlob = await synthesizeAudioBlob(narration, {
            speaker: getSpeakerForLanguage(state.settings, "zh"),
            language: "zh",
          });
          await RecordStore.putAudio(audioZhId, zhBlob);
          blobToUrl(audioZhId, zhBlob);
          audioZhIdSaved = audioZhId;
        } catch (err) {
          console.warn("保存中文音频失败", err);
        }
      }
    }

    return { audioEnId: audioEnIdSaved, audioZhId: audioZhIdSaved };
  }

  async function persistPhraseRecord(phrase, sentence, info, recordId, fromCache = false) {
    let audioEnId = info.audioEnId || null;
    let audioZhId = info.audioZhId || null;

    if (!fromCache || !audioEnId) {
      const saved = await savePhraseAudio(recordId, phrase.text, info.narration || info.meaning);
      audioEnId = saved.audioEnId || audioEnId;
      audioZhId = saved.audioZhId || audioZhId;
    }

    const record = {
      id: recordId,
      phraseText: phrase.text,
      text: info.text,
      sentence,
      isPhrase: phrase.isPhrase,
      ipa: info.ipa,
      ipaUk: info.ipaUk || "",
      ipaUs: info.ipaUs || "",
      definitions: info.definitions || [],
      pos: info.pos,
      meaning: info.meaning,
      inSentence: info.inSentence,
      narration: info.narration,
      audioEnId,
      audioZhId,
      speaker: getSpeakerForLanguage(state.settings, "en"),
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    try {
      await RecordStore.putRecord(record);
      await addToCurrentSession(phrase, sentence, {
        ...info,
        audioEnId,
        audioZhId,
        isPhrase: phrase.isPhrase,
      });
    } catch (err) {
      console.warn("保存生词到本地失败", err);
      if (!state.serverOk) {
        setStatus("释义已生成，但本地保存失败，请确认 server.py 已启动");
      }
    }
    applyPhraseMeaningToReader(phrase, { ...info, audioEnId, audioZhId });
    return { ...info, recordId, audioEnId, audioZhId };
  }

  async function resolveBatchPhraseLearning(phrases, signal) {
    const ordered = [];

    for (const phrase of phrases) {
      const sentence = state.sentences[phrase.sentenceIdx].text;
      const recordId = makeRecordId(phrase.text, sentence);
      const cached = await RecordStore.getRecord(recordId);
      ordered.push({
        phrase,
        sentence,
        recordId,
        fromCache: !!cached,
        cached,
        info: cached
          ? {
              ...buildCardInfo(phrase, cached),
              audioEnId: cached.audioEnId,
              audioZhId: cached.audioZhId,
            }
          : null,
      });
    }

    const pending = ordered.filter((item) => !item.fromCache);
    if (pending.length) {
      if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
      setStatus(`正在一次性获取 ${pending.length} 个生词释义...`);
      const definitions = await fetchBatchPhraseDefinitions(pending);
      pending.forEach((item, i) => {
        const def = matchDefinition(definitions, item.phrase, i);
        item.info = buildCardInfo(item.phrase, def);
      });
    }

    const allItems = ordered;

    showVocabCards(
      allItems.map((r) => ({
        ...r.info,
        recordId: r.recordId,
        audioEnId: r.info.audioEnId,
        audioZhId: r.info.audioZhId,
      }))
    );

    const results = [];
    for (let i = 0; i < allItems.length; i++) {
      if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
      const item = allItems[i];
      setStatus(`正在生成音频 ${i + 1}/${allItems.length}: ${item.phrase.text}`);
      const saved = await persistPhraseRecord(
        item.phrase,
        item.sentence,
        item.info,
        item.recordId,
        item.fromCache
      );
      results.push({
        phrase: item.phrase,
        sentence: item.sentence,
        info: saved,
        fromCache: item.fromCache,
      });
      showVocabCards([
        ...results.map((r) => r.info),
        ...allItems.slice(i + 1).map((r) => ({ ...r.info, recordId: r.recordId })),
      ]);
    }

    if (state.serverOk) await renderSessionsList();
    return results;
  }

  function applyPhraseMeaningToReader(phrase, info) {
    const si = phrase.sentenceIdx;
    if (si === undefined) return;
    const gloss = info.inSentence || info.meaning || "";
    if (gloss) {
      setWordMeaning(si, phrase, gloss);
      renderReader();
    }
  }

  function createEmptySession() {
    return {
      id: uuid(),
      title: "新对话",
      summary: "",
      sourceText: "",
      items: [],
      vocabDone: false,
      listenDone: false,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
  }

  async function loadPersistedSession() {
    try {
      const sessionId = await RecordStore.getCurrentSessionId();
      if (!sessionId) return;
      const session = await RecordStore.getSession(sessionId);
      if (!session) return;
      // 与侧边栏点击对话一致：恢复分句、划选、生词卡片与音频引用
      await loadSession(sessionId);
    } catch (err) {
      console.warn("加载本地对话失败，请确认已运行 python3 server.py", err);
      setStatus("请运行 python3 server.py 启动本地数据服务");
    }
  }

  function bindSessionCache(session) {
    state.sessionCache = session;
    state.currentSessionId = session.id;
    return session;
  }

  async function persistSession(session) {
    state.sessionCache = session;
    state.currentSessionId = session.id;
    if (!state.serverOk) return session;
    await RecordStore.putSession(session);
    await RecordStore.setCurrentSessionId(session.id);
    return session;
  }

  // 仅把某个会话写盘，不改动“当前会话”指针。
  // 用于后台总结等不应抢占当前激活会话的场景。
  async function saveSessionFile(session) {
    if (!session) return session;
    if (state.currentSessionId === session.id) {
      state.sessionCache = session;
    }
    if (!state.serverOk) return session;
    await RecordStore.putSession(session);
    return session;
  }

  async function ensureCurrentSession() {
    if (state.sessionCache && state.sessionCache.id === state.currentSessionId) {
      return state.sessionCache;
    }

    if (state.serverOk && state.currentSessionId) {
      const existing = await RecordStore.getSession(state.currentSessionId);
      if (existing) return bindSessionCache(existing);
    }

    const session = createEmptySession();
    bindSessionCache(session);
    if (state.serverOk) {
      try {
        await RecordStore.putSession(session);
        await RecordStore.setCurrentSessionId(session.id);
      } catch (err) {
        console.warn("创建对话失败", err);
      }
    }
    return session;
  }

  async function loadApiConfig() {
    try {
      const res = await fetch(CONFIG_STATUS_PATH);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      state.apiConfig = await res.json();
    } catch {
      state.apiConfig = { deepseek: false, minimax: false, volcengine: false, volcAuthMode: "app" };
    }
  }

  async function checkLocalServer() {
    try {
      const res = await fetch("/api/sessions");
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const ct = res.headers.get("content-type") || "";
      if (!ct.includes("application/json")) throw new Error("not api server");
      state.serverOk = true;
      await loadApiConfig();
      setTtsBadge("ok", "本地服务: 正常");
      return true;
    } catch {
      state.serverOk = false;
      setTtsBadge("err", "请运行 server.py");
      setStatus("⚠ 请用 python3 server.py 启动（当前无法保存对话/记录）");
      return false;
    }
  }

  async function saveTranslationsToSession(translations) {
    const session = await ensureCurrentSession();
    session.translations = translations;
    collectSessionSnapshot(session);
    await persistSession(session);
  }

  async function syncSessionSourceText() {
    const session = await ensureCurrentSession();
    const text = els.textInput.value.trim();
    if (session.sourceText !== text) {
      session.sourceText = text;
      session.updatedAt = Date.now();
      await persistSession(session);
    }
  }

  function collectSessionSnapshot(session) {
    const text = els.textInput.value.trim();
    session.sourceText = text;
    if (state.sentences.length) {
      session.translations = state.sentences.map((s) => s.translationZh ?? "");
    }
    session.updatedAt = Date.now();
    return session;
  }

  async function saveCurrentSession({ announce = true } = {}) {
    if (!state.serverOk) {
      if (announce) setStatus("请先运行 python3 server.py 启动本地服务");
      return false;
    }

    const text = els.textInput.value.trim();
    const itemCount = state.sessionCache?.items?.length || 0;
    if (!text && !itemCount) {
      if (announce) setStatus("没有可保存的内容（请先输入文本或学习生词）");
      return false;
    }

    try {
      const session = collectSessionSnapshot(await ensureCurrentSession());
      await persistSession(session);
      await renderSessionsList();

      const savedId = session.id;
      const hasItems = (session.items?.length || 0) > 0;
      if (state.apiConfig.deepseek && hasItems) {
        if (announce) setStatus("对话已保存，正在用 DeepSeek 生成标题...");
        await summarizeSession(savedId);
        if (announce) {
          const title = state.sessionCache?.title || "新对话";
          setStatus(`对话已保存：${title}`);
        }
      } else if (announce) {
        const wordLabel = itemCount ? `，${itemCount} 个生词` : "";
        const tip = hasItems ? "" : "（学习生词后可自动生成标题）";
        setStatus(`对话已保存${wordLabel}${tip}`);
      }
      return true;
    } catch (err) {
      console.warn("保存对话失败", err);
      if (announce) setStatus(`保存失败: ${err.message}`);
      return false;
    }
  }

  async function addToCurrentSession(phrase, sentence, info) {
    const session = await ensureCurrentSession();
    const exists = session.items.some(
      (it) => it.phraseText === phrase.text && it.sentence === sentence
    );
    if (exists) return;

    session.items.push({
      phraseText: phrase.text,
      sentence,
      isPhrase: info.isPhrase,
      ipa: info.ipa || "",
      ipaUk: info.ipaUk || "",
      ipaUs: info.ipaUs || "",
      definitions: info.definitions || [],
      pos: info.pos || "",
      meaning: info.meaning || "",
      inSentence: info.inSentence || "",
      narration: info.narration || "",
      audioEnId: info.audioEnId || null,
      audioZhId: info.audioZhId || null,
      learnedAt: Date.now(),
    });
    session.sourceText = els.textInput.value.trim() || session.sourceText;
    session.vocabDone = true;
    session.updatedAt = Date.now();
    await persistSession(session);
  }

  async function summarizeSession(sessionId) {
    if (!sessionId || !state.apiConfig.deepseek) return;
    const session = await RecordStore.getSession(sessionId);
    if (!session || !session.items.length) return;

    const words = session.items.map((it) => it.phraseText).join("、");
    const excerpt = (session.sourceText || "").slice(0, 300);
    const prompt = `你是英语学习助手。根据本次学习对话内容，生成 JSON。

学习的单词/词组：${words}
原文摘要：${excerpt || "（无）"}
是否完成生词学习：${session.vocabDone ? "是" : "否"}
是否完成听力练习：${session.listenDone ? "是" : "否"}

要求：
1. title：中文对话标题，4-14字，概括本次学习主题
2. summary：中文一句话总结，30-60字

返回格式：
{"title":"...","summary":"..."}`;

    try {
      const data = await callDeepseek(
        buildDeepseekPayload(state.settings, {
          model: state.settings.deepseekModel,
          messages: [
            { role: "system", content: "Return valid JSON only." },
            { role: "user", content: prompt },
          ],
          response_format: { type: "json_object" },
          temperature: 0.3,
        })
      );
      const parsed = parseJsonLoose(data.choices?.[0]?.message?.content || "{}");
      if (!parsed.title && !parsed.summary) return;

      // 重新读盘，避免覆盖 deepseek 调用期间产生的新数据（如新学的生词）。
      const latest = (await RecordStore.getSession(sessionId)) || session;
      if (parsed.title) latest.title = parsed.title;
      if (parsed.summary) latest.summary = parsed.summary;
      latest.updatedAt = Date.now();
      await saveSessionFile(latest);

      if (state.currentSessionId === sessionId) {
        els.progressLabel.textContent = latest.summary || latest.title || "历史对话";
      }
      await renderSessionsList();
    } catch (err) {
      console.warn("对话总结失败", err);
    }
  }

  async function finalizeCurrentSession() {
    if (!state.currentSessionId) return;
    await summarizeSession(state.currentSessionId);
  }

  function restoreTranslationsFromSession(session) {
    if (!session?.translations?.length || !state.sentences.length) return;
    state.sentences.forEach((sent, i) => {
      if (session.translations[i]) sent.translationZh = session.translations[i];
    });
  }

  function restoreWordMeaningsFromSession(session) {
    state.wordMeanings.clear();
    if (!session?.items?.length || !state.sentences.length) return;
    session.items.forEach((item) => {
      const gloss = item.inSentence || item.meaning;
      if (!gloss) return;
      const phraseParts = item.phraseText.split(/\s+/).map(normalizeWord);
      state.sentences.forEach((sent, si) => {
        if (sent.text !== item.sentence && !sent.text.includes(item.phraseText)) return;
        const wordSlots = [];
        sent.tokens.forEach((tok, ti) => {
          if (tok.type === "word") wordSlots.push({ tok, ti });
        });
        for (let i = 0; i <= wordSlots.length - phraseParts.length; i++) {
          const matched = phraseParts.every(
            (pw, j) => normalizeWord(wordSlots[i + j].tok.text) === pw
          );
          if (matched) {
            for (let j = 0; j < phraseParts.length; j++) {
              state.wordMeanings.set(getWordMeaningKey(si, wordSlots[i + j].ti), gloss);
            }
            break;
          }
        }
      });
    });
  }

  function restoreSelectionFromSession(session) {
    state.selected.clear();
    if (!session?.items?.length || !state.sentences.length) return;

    session.items.forEach((item) => {
      const phraseParts = item.phraseText.split(/\s+/).map(normalizeWord);
      state.sentences.forEach((sent, si) => {
        if (sent.text !== item.sentence && !sent.text.includes(item.phraseText)) return;
        const wordSlots = [];
        sent.tokens.forEach((tok, ti) => {
          if (tok.type === "word") wordSlots.push({ tok, ti });
        });
        for (let i = 0; i <= wordSlots.length - phraseParts.length; i++) {
          const matched = phraseParts.every(
            (pw, j) => normalizeWord(wordSlots[i + j].tok.text) === pw
          );
          if (matched) {
            const indices = [];
            for (let j = 0; j < phraseParts.length; j++) {
              indices.push(wordSlots[i + j].ti);
              state.selected.add(wordKey(si, wordSlots[i + j].ti));
            }
            const gloss = item.inSentence || item.meaning || "";
            if (gloss) {
              indices.forEach((ti) => state.wordMeanings.set(getWordMeaningKey(si, ti), gloss));
            }
            break;
          }
        }
      });
    });
    renderReader();
    updateControls();
  }

  async function parseTextFromSession(session) {
    const text = (session?.sourceText || els.textInput.value).trim();
    if (!text) return;
    state.sentences = splitSentences(text).map((s, i) => ({
      text: s,
      tokens: tokenize(s),
      translationZh: session?.translations?.[i] ?? undefined,
    }));
    state.selected.clear();
    state.wordMeanings.clear();
    state.currentSentenceIdx = -1;
    renderReader();
    updateControls();

    const needTranslate = state.sentences.some((s) => s.translationZh === undefined);
    if (needTranslate && state.apiConfig.deepseek) {
      setStatus("正在翻译...");
      try {
        const translations = await fetchSentenceTranslations(state.sentences.map((x) => x.text));
        state.sentences.forEach((sent, i) => {
          sent.translationZh = translations[i] || "";
        });
        if (state.serverOk) await saveTranslationsToSession(translations);
      } catch (err) {
        state.sentences.forEach((s) => {
          s.translationZh = "";
        });
        setStatus(`翻译失败: ${err.message}`);
      }
    }

    restoreTranslationsFromSession(session);
    restoreWordMeaningsFromSession(session);
    renderReader();
  }

  async function loadSession(sessionId) {
    const session = await RecordStore.getSession(sessionId);
    if (!session) return;

    bindSessionCache(session);
    await RecordStore.setCurrentSessionId(session.id);
    els.textInput.value = session.sourceText || "";
    await parseTextFromSession(session);
    restoreSelectionFromSession(session);
    showVocabCardsFromSession(session);
    renderReader();
    lastExplainedSig = selectionSignature();
    setStatus(`已加载对话：${session.title}`);
    els.progressLabel.textContent = session.summary || "历史对话";
    await renderSessionsList();
  }

  async function startNewConversation() {
    const oldSessionId = state.currentSessionId;
    let previous = null;
    if (oldSessionId) {
      try {
        previous = await RecordStore.getSession(oldSessionId);
      } catch (err) {
        console.warn("读取当前对话失败", err);
      }
    }

    resetConversationUI();
    setStatus("已开始新对话");

    if (previous && (previous.items?.length || previous.sourceText) && oldSessionId) {
      summarizeSession(oldSessionId).catch((err) => console.warn("对话总结失败", err));
    }

    const session = createEmptySession();
    bindSessionCache(session);
    if (state.serverOk) {
      try {
        await RecordStore.putSession(session);
        await RecordStore.setCurrentSessionId(session.id);
      } catch (err) {
        console.warn("创建新对话失败", err);
        setStatus("新对话已打开，但保存失败，请确认 server.py 已启动");
      }
    }
    await renderSessionsList();
  }

  async function getSentenceAudioUrl(sentenceText) {
    const audioId = makeSentenceAudioId(sentenceText);
    const cached = await getPersistedAudioUrl(audioId);
    if (cached) return cached;

    if (!hasTtsCredentials()) return null;

    try {
      const blob = await synthesizeAudioBlob(sentenceText, {
        speaker: getSpeakerForLanguage(state.settings, "en"),
        language: "en",
      });
      await RecordStore.putAudio(audioId, blob);
      return blobToUrl(audioId, blob);
    } catch (err) {
      console.warn("句子音频缓存失败", err);
      return null;
    }
  }

  function toggleSentenceRate(si, btn) {
    const sent = state.sentences[si];
    if (!sent) return;
    sent.playRate = (sent.playRate || 1) === 1 ? 0.8 : 1;
    if (btn) {
      btn.textContent = `${sent.playRate}×`;
      btn.classList.toggle("active", sent.playRate !== 1);
    }
  }

  // 手动重播单句：用句子当前倍速（前端 playbackRate）播放一遍，可反复点击。
  async function playSentenceManual(si) {
    const sent = state.sentences[si];
    if (!sent) return;

    // 停止正在进行的自动练习与上一段手动音频
    stopLearning();
    if (state._currentAudio) {
      state._currentAudio.pause();
      state._currentAudio = null;
    }

    const rate = sent.playRate || 1;
    state.currentSentenceIdx = si;
    highlightSentence(si);
    setStatus(`播放第 ${si + 1} 句（${rate}×）...`);

    try {
      const url = await getSentenceAudioUrl(sent.text);
      if (!url) {
        setStatus("未配置 TTS，无法播放音频（请在设置中配置）");
        return;
      }
      await playAudioUrl(url, rate);
      setStatus(`第 ${si + 1} 句播放完成，可点「再一遍」重复`);
    } catch (err) {
      if (err.name !== "AbortError") setStatus(`播放失败: ${err.message}`);
    }
  }

  async function renderSessionsList() {
    if (!els.recordsList) return;
    const sessions = await RecordStore.listSessions();
    els.recordsList.innerHTML = "";
    if (!sessions.length) {
      els.recordsList.innerHTML = '<p class="records-empty">暂无对话，点击「新建对话」开始</p>';
      return;
    }

    sessions.forEach((session) => {
      const item = document.createElement("div");
      item.className = "record-item";
      if (session.id === state.currentSessionId) item.classList.add("active");
      item.dataset.id = session.id;
      const wordCount = session.items?.length || 0;
      item.innerHTML = `
        <div class="record-title">${escapeHtml(session.title || "新对话")}</div>
        <div class="record-meaning">${escapeHtml(session.summary || `学习了 ${wordCount} 个词/词组`)}</div>
        ${wordCount ? `<span class="record-badge">${wordCount} 个生词</span>` : ""}
        <div class="record-meta">
          <span class="record-time">${formatTime(session.updatedAt || session.createdAt)}</span>
          <div class="record-actions">
            <button type="button" class="btn btn-sm btn-ghost" data-del>删</button>
          </div>
        </div>`;

      item.addEventListener("click", (e) => {
        if (e.target.closest("[data-del]")) return;
        closeRecordsSidebar();
        loadSession(session.id);
      });
      item.querySelector("[data-del]").addEventListener("click", async (e) => {
        e.stopPropagation();
        if (!confirm(`删除对话「${session.title}」？`)) return;
        await RecordStore.deleteSession(session.id);
        if (state.currentSessionId === session.id) {
          state.currentSessionId = null;
          state.sessionCache = null;
          await RecordStore.setCurrentSessionId(null);
          resetConversationUI();
        }
        await renderSessionsList();
        setStatus("对话已删除");
      });
      els.recordsList.appendChild(item);
    });
  }

  async function speakVolcText(text, options = {}) {
    if (!text) return;
    const rate = options.rate ?? 1;
    const language = options.language || "en";
    const speaker =
      options.speaker ||
      getSpeakerForLanguage(state.settings, language);

    if (state.paused) await waitWhilePaused();
    if (state.abortController?.signal.aborted) throw new DOMException("Aborted", "AbortError");

    validateTtsConfig();
    const cachedUrl = await getPersistedAudioUrl(options.audioId);
    if (cachedUrl) {
      await playAudioUrl(cachedUrl, rate);
      return;
    }

    const url = await synthesizeVolcengine(text, { speaker, language });
    await playAudioUrl(url, rate);
  }

  async function speakExplanation(info, audioZhId = null) {
    if (!info) return;
    const narration = info.narration || info.meaning;
    if (!narration && !audioZhId) return;

    setStatus(`朗读讲解: ${info.text}`);
    await speakVolcText(narration, {
      language: "zh",
      speaker: getSpeakerForLanguage(state.settings, "zh"),
      audioId: audioZhId,
    });
  }

  async function getAudioUrl(text, audioId = null, language = "en") {
    const persisted = await getPersistedAudioUrl(audioId);
    if (persisted) return persisted;
    validateTtsConfig();
    return synthesizeVolcengine(text, {
      speaker: getSpeakerForLanguage(state.settings, language),
      language,
    });
  }

  function playAudioUrl(url, rate) {
    return new Promise((resolve, reject) => {
      const audio = new Audio(url);
      audio.preservesPitch = true;
      audio.playbackRate = rate;
      audio.onended = () => resolve();
      audio.onerror = () => reject(new Error("音频播放失败"));
      audio.play().catch(reject);
      state._currentAudio = audio;
    });
  }

  async function speakText(text, rate = 1, audioId = null) {
    await speakVolcText(text, { rate, language: "en", audioId });
  }

  async function playWithRateRepeat(text, rate, times, audioId = null) {
    for (let i = 0; i < times; i++) {
      if (state.abortController?.signal.aborted) throw new DOMException("Aborted", "AbortError");
      if (state.paused) await waitWhilePaused();
      setStatus(`${rate}× 第 ${i + 1}/${times} 遍: ${text.slice(0, 40)}...`);
      await speakText(text, rate, audioId);
      if (i < times - 1) await sleep(300);
    }
  }

  function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
  }

  function waitWhilePaused() {
    return new Promise((resolve) => {
      const check = () => {
        if (!state.paused || state.abortController?.signal.aborted) resolve();
        else setTimeout(check, 120);
      };
      check();
    });
  }

  function renderVocabCardItem(info, active = false) {
    const text = info.word || info.text || info.phraseText || "";
    const pos = info.pos ? `<span class="tag">${escapeHtml(info.pos)}</span>` : "";
    const ipa = info.ipa ? `<span class="card-ipa">${escapeHtml(info.ipa)}</span>` : "";
    const inSentence = info.inSentence
      ? `<p class="card-context">句中含义：${escapeHtml(info.inSentence)}</p>`
      : "";
    const audioTag =
      info.audioEnId || info.audioZhId
        ? '<span class="vocab-audio-tag">🔊</span>'
        : '<span class="vocab-audio-tag muted">音频生成中</span>';
    return `
      <div class="vocab-card-item${active ? " active" : ""}" data-text="${escapeHtml(text)}">
        <div class="word-main">
          <span class="card-word">${escapeHtml(text)}</span>
          ${ipa}
          ${audioTag}
        </div>
        <div class="word-meta">${pos}<span class="card-meaning">${escapeHtml(info.meaning || "")}</span></div>
        ${inSentence}
      </div>`;
  }

  function showVocabCards(infos) {
    if (!els.vocabCards) return;
    if (!infos?.length) {
      hideVocabCards();
      return;
    }
    els.learnPlaceholder.style.display = "none";
    els.vocabCards.classList.remove("hidden");
    els.vocabCards.innerHTML = infos.map((info) => renderVocabCardItem(info)).join("");
  }

  function setActiveVocabCard(text) {
    if (!els.vocabCards) return;
    els.vocabCards.querySelectorAll(".vocab-card-item").forEach((el) => {
      el.classList.toggle("active", el.dataset.text === text);
    });
  }

  function showVocabCardsFromSession(session) {
    if (!session?.items?.length) {
      hideVocabCards();
      return;
    }
    showVocabCards(
      session.items.map((item) => ({
        text: item.phraseText,
        word: item.phraseText,
        ipa: item.ipa,
        pos: item.pos,
        meaning: item.meaning,
        inSentence: item.inSentence,
        narration: item.narration,
        audioEnId: item.audioEnId,
        audioZhId: item.audioZhId,
      }))
    );
  }

  function hideVocabCards() {
    if (!els.vocabCards) return;
    els.vocabCards.classList.add("hidden");
    els.vocabCards.innerHTML = "";
    els.learnPlaceholder.style.display = "block";
  }

  let explainAbort = null;
  let lastExplainedSig = "";

  async function explainCurrentSelection(trigger = "学习生词", force = false) {
    if (state.playing) return;
    const sig = selectionSignature();
    if (!sig) return;
    if (!force && sig === lastExplainedSig) {
      setStatus("当前划选已学习过，可调整划选后重新学习");
      return;
    }

    const phrases = getAllSelectedPhrases();
    if (!phrases.length) {
      setStatus("请先划选生词或词组");
      return;
    }

    if (!state.apiConfig.deepseek) {
      setStatus("DeepSeek API Key 未在服务端配置，请在 .env 中设置 DEEPSEEK_API_KEY");
      return;
    }

    explainAbort?.abort();
    explainAbort = new AbortController();
    const { signal } = explainAbort;

    state.playing = true;
    state.paused = false;
    state.abortController = explainAbort;
    updateControls();
    try {
      let results;
      try {
        results = await resolveBatchPhraseLearning(phrases, signal);
      } catch (err) {
        if (err.name === "AbortError") return;
        setStatus(`释义获取失败: ${err.message}`);
        return;
      }

      if (signal.aborted) return;

      for (const { phrase, info } of results) {
        if (signal.aborted) return;
        const si = phrase.sentenceIdx;
        highlightPhrase(si, phrase);
        setActiveVocabCard(phrase.text);
        if (state.settings.speakWords) {
          await speakText(phrase.text, 1, info.audioEnId);
        }
        await speakExplanation(info, info.audioZhId);
        await sleep(300);
      }

      if (!signal.aborted) {
        lastExplainedSig = sig;
        clearWordHighlight();
        setStatus("生词学习完成，正在生成对话总结...");
        els.progressLabel.textContent = "生词已学完";
        const session = await ensureCurrentSession();
        session.vocabDone = true;
        session.updatedAt = Date.now();
        await persistSession(session);
        await renderSessionsList();
        await finalizeCurrentSession();
        setStatus("生词学习完成，可开始听力练习");
      }
    } catch (err) {
      if (err.name !== "AbortError") setStatus(`讲解失败: ${err.message}`);
    } finally {
      state.playing = false;
      state.paused = false;
      state.abortController = null;
      updateControls();
      if (window.speechSynthesis) speechSynthesis.cancel();
      if (state._currentAudio) {
        state._currentAudio.pause();
        state._currentAudio = null;
      }
    }
  }

  async function startVocabLearning() {
    await checkLocalServer();
    lastExplainedSig = "";
    await explainCurrentSelection("学习生词", true);
  }

  function resetConversationUI() {
    explainAbort?.abort();
    stopLearning();
    els.textInput.value = "";
    state.sentences = [];
    state.selected.clear();
    state.wordMeanings.clear();
    state.currentSentenceIdx = -1;
    state.sessionCache = null;
    state.currentSessionId = null;
    lastExplainedSig = "";
    renderReader();
    hideVocabCards();
    els.progressLabel.textContent = "未开始";
    document.querySelectorAll(".sentence-block.current").forEach((el) => {
      el.classList.remove("current");
    });
    updateControls();
  }

  function updateControls() {
    const active = state.playing;
    const hasSentences = state.sentences.length > 0;
    const hasSelection = state.selected.size > 0;
    if (els.btnLearnWords) els.btnLearnWords.disabled = active || !hasSelection;
    els.btnStart.disabled = active || !hasSentences;
    els.btnPause.disabled = !active;
    els.btnPrev.disabled = !hasSentences || state.currentSentenceIdx <= 0;
    els.btnNext.disabled = !hasSentences || state.currentSentenceIdx >= state.sentences.length - 1;
  }

  async function runSentence(sentenceIdx) {
    const sent = state.sentences[sentenceIdx];

    state.currentSentenceIdx = sentenceIdx;
    highlightSentence(sentenceIdx);
    els.progressLabel.textContent = `第 ${sentenceIdx + 1} / ${state.sentences.length} 句`;

    hideVocabCards();

    const speeds = [
      { rate: 0.5, times: state.settings.repeat05 },
      { rate: 0.7, times: state.settings.repeat07 },
      { rate: 1.0, times: state.settings.repeat10 },
    ];

    setStatus("听力练习：跟读整句...");
    const sentenceAudioId = makeSentenceAudioId(sent.text);
    await getSentenceAudioUrl(sent.text);

    const anyRepeat = speeds.some((s) => s.times > 0);
    if (anyRepeat) {
      for (const { rate, times } of speeds) {
        if (times > 0) await playWithRateRepeat(sent.text, rate, times, sentenceAudioId);
      }
    } else {
      // 重复次数全为 0：点一遍放一遍，自动练习时每句按句子倍速播放一遍
      await playWithRateRepeat(sent.text, sent.playRate || 1, 1, sentenceAudioId);
    }

    await sleep(state.settings.sentenceGap);
  }

  async function startLearning(fromIdx = 0) {
    if (!state.sentences.length) {
      setStatus("请先解析文本");
      return;
    }

    explainAbort?.abort();
    state.playing = true;
    state.paused = false;
    state.abortController = new AbortController();
    updateControls();
    hideVocabCards();

    try {
      for (let i = fromIdx; i < state.sentences.length; i++) {
        if (state.abortController.signal.aborted) break;
        await runSentence(i);
      }
      if (!state.abortController.signal.aborted) {
        const session = await ensureCurrentSession();
        session.listenDone = true;
        session.updatedAt = Date.now();
        await persistSession(session);
        setStatus("听力练习完成，正在更新对话总结...");
        await finalizeCurrentSession();
        setStatus("听力练习完成");
        els.progressLabel.textContent = "听力练习已完成";
      }
    } catch (err) {
      if (err.name !== "AbortError") {
        setStatus(`错误: ${err.message}`);
      }
    } finally {
      state.playing = false;
      state.paused = false;
      updateControls();
      if (window.speechSynthesis) speechSynthesis.cancel();
      if (state._currentAudio) {
        state._currentAudio.pause();
        state._currentAudio = null;
      }
    }
  }

  function stopLearning() {
    state.abortController?.abort();
    state.playing = false;
    state.paused = false;
    if (window.speechSynthesis) speechSynthesis.cancel();
    if (state._currentAudio) {
      state._currentAudio.pause();
      state._currentAudio = null;
    }
    updateControls();
  }

  function togglePause() {
    if (!state.playing) return;
    state.paused = !state.paused;
    els.btnPause.textContent = state.paused ? "继续" : "暂停";
    if (state.paused) {
      if (window.speechSynthesis) speechSynthesis.pause();
      if (state._currentAudio) state._currentAudio.pause();
      setStatus("已暂停");
    } else {
      if (window.speechSynthesis) speechSynthesis.resume();
      if (state._currentAudio) state._currentAudio.play();
      setStatus("继续学习");
    }
  }

  async function testTts() {
    const form = readSettingsForm();
    saveSettings(form);
    const engineLabel = form.ttsEngine === "minimax" ? "MiniMax" : "火山引擎";
    setStatus(`测试 ${engineLabel} TTS 中...`);
    try {
      validateTtsConfig(form);
      const speaker = getSpeakerForLanguage(form, "en");
      await synthesizeVolcengine("Hello, this is a test.", { speaker, language: "en" });
      const url = state.audioCache.get(cacheKey("Hello, this is a test.", speaker));
      await playAudioUrl(url, 1);
      setTtsBadge("ok", `TTS: ${engineLabel}`);
      setStatus(`${engineLabel} TTS 测试成功`);
    } catch (err) {
      setTtsBadge("err", `TTS: ${engineLabel}失败`);
      setStatus(`${engineLabel} TTS 测试失败: ${err.message}`);
    }
  }

  async function probeTts() {
    const s = state.settings;
    const engineLabel = isMinimaxEngine(s) ? "MiniMax" : "火山引擎";
    if (!hasTtsCredentials(s)) {
      setTtsBadge("warn", "TTS: 未配置凭证");
      return;
    }
    try {
      await synthesizeVolcengine("Hi", {
        speaker: getSpeakerForLanguage(s, "en"),
        language: "en",
      });
      setTtsBadge("ok", `TTS: ${engineLabel}`);
    } catch {
      setTtsBadge("err", `TTS: ${engineLabel}失败`);
    }
  }

  function updateTtsEngineFields() {
    const engine = $("ttsEngine")?.value || "volcengine";
    const volcFieldset = $("volcTtsFieldset");
    const minimaxFieldset = $("minimaxTtsFieldset");
    if (volcFieldset) volcFieldset.style.display = engine === "volcengine" ? "" : "none";
    if (minimaxFieldset) minimaxFieldset.style.display = engine === "minimax" ? "" : "none";
  }

  function bindUi() {
    els.btnParse.addEventListener("click", parseText);
    const onClearSelection = () => {
      clearSelection();
      setStatus("已清空划选");
    };
    els.btnClearSelection?.addEventListener("click", onClearSelection);
    els.btnClearReaderSelection?.addEventListener("click", onClearSelection);
    els.btnLoadSample.addEventListener("click", () => {
      els.textInput.value = SAMPLE_TEXT;
      parseText();
    });

    els.btnSettings.addEventListener("click", openDrawer);
    els.btnCloseSettings.addEventListener("click", closeDrawer);
    els.drawerBackdrop.addEventListener("click", closeDrawer);

    els.settingsForm.addEventListener("submit", (e) => {
      e.preventDefault();
      saveSettings(readSettingsForm());
      closeDrawer();
      setStatus("设置已保存");
      probeTts();
    });

    els.btnTestTts.addEventListener("click", testTts);
    $("ttsEngine")?.addEventListener("change", updateTtsEngineFields);

    document.querySelectorAll(".btn-save-session").forEach((btn) => {
      btn.addEventListener("click", () => saveCurrentSession());
    });

    els.btnNewConversation?.addEventListener("click", () => {
      startNewConversation();
      closeRecordsSidebar();
    });

    els.btnToggleRecords?.addEventListener("click", () => {
      if (els.recordsSidebar?.classList.contains("open")) closeRecordsSidebar();
      else openRecordsSidebar();
    });
    els.recordsBackdrop?.addEventListener("click", closeRecordsSidebar);

    els.btnLearnWords.addEventListener("click", startVocabLearning);

    els.btnStart.addEventListener("click", () => {
      const startIdx =
        state.currentSentenceIdx >= 0 && state.currentSentenceIdx < state.sentences.length
          ? state.currentSentenceIdx
          : 0;
      startLearning(startIdx);
    });

    els.btnPause.addEventListener("click", togglePause);

    els.btnPrev.addEventListener("click", () => {
      if (state.playing) stopLearning();
      const base = state.currentSentenceIdx >= 0 ? state.currentSentenceIdx : 0;
      startLearning(Math.max(0, base - 1));
    });

    els.btnNext.addEventListener("click", () => {
      if (state.playing) stopLearning();
      const base = state.currentSentenceIdx >= 0 ? state.currentSentenceIdx : -1;
      startLearning(Math.min(state.sentences.length - 1, base + 1));
    });
  }

  function init() {
    bindUi();
    bindReaderEvents();
    fillSettingsForm();
    if (window.speechSynthesis) {
      speechSynthesis.onvoiceschanged = () => {};
    }
    checkLocalServer().then(() => {
      probeTts();
      loadPersistedSession().then(() => {
        renderSessionsList();
        updateControls();
      });
    });
    setStatus("就绪 — 解析文本后点「保存对话」可手动存档");
  }

  init();
})();
