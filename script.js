/* ==========================================================
   CadenceLock (Lite) — keystroke rhythm authenticator
   Pure vanilla JS. Timing comes from performance.now().
   ========================================================== */
(() => {
  'use strict';

  /* ---------------------------------------------------------
     1. Constants
     --------------------------------------------------------- */
  const STORAGE = {
    profile: 'cadencelock.profile.v1',
    history: 'cadencelock.history.v1',
    settings: 'cadencelock.settings.v1',
  };
  const REQUIRED_ATTEMPTS = 3;     // enrollment repetitions
  const MIN_PASSPHRASE = 6;
  const MAX_PASSPHRASE = 64;
  const MAX_GAP_MS = 5000;         // enrollment: a pause longer than this is not "rhythm"
  const MIN_BASE_MS = 60;          // floor so tiny saved gaps do not make scoring hypersensitive
  const PASS_PERCENT = 75;         // similarity needed to unlock
  const HISTORY_LIMIT = 5;
  const SCORING = { STRICT: 'strict', NORMALIZED: 'normalized' };

  // Keys that would move the caret: blocked so typing stays append-only.
  const NAV_KEYS = new Set(['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown']);
  // Input types that could change text without a timed keystroke.
  const BLOCKED_INPUT_TYPES = new Set([
    'insertFromPaste', 'insertFromPasteAsQuotation', 'insertFromDrop',
    'insertFromYank', 'insertReplacementText', 'deleteByCut',
    'historyUndo', 'historyRedo',
  ]);

  /* ---------------------------------------------------------
     2. Pure helpers (no DOM, fully deterministic)
     --------------------------------------------------------- */
  const round1 = (n) => Math.round(n * 10) / 10;
  const mean = (arr) => arr.reduce((sum, v) => sum + v, 0) / arr.length;

  /** Turn raw keydown timestamps into inter-key gaps (flight times). */
  function getIntervals(timestamps) {
    const deltas = [];
    for (let i = 1; i < timestamps.length; i++) {
      deltas.push(timestamps[i] - timestamps[i - 1]);
    }
    return deltas;
  }

  /** Average several attempts position by position. */
  function averageSamples(samples) {
    return samples[0].map((_, i) => round1(mean(samples.map((s) => s[i]))));
  }

  /**
   * Normalized mode: rescale the typed gaps so their total equals the total of
   * the same number of expected gaps. This removes overall speed (typing faster
   * or slower) and keeps only the relative rhythm.
   */
  function normalizeActual(expected, actual) {
    let sumExpected = 0;
    let sumActual = 0;
    for (let i = 0; i < actual.length; i++) {
      sumExpected += expected[i];
      sumActual += actual[i];
    }
    const factor = sumActual > 0 ? sumExpected / sumActual : 1;
    return { values: actual.map((v) => v * factor), factor };
  }

  /**
   * Score for ONE gap, from 0 to 1.
   *   allowed = max(expected, MIN_BASE_MS) * tolerance
   *   score   = max(0, 1 - |actual - expected| / allowed)
   */
  function gapScore(expected, actual, tolerance) {
    const allowed = Math.max(expected, MIN_BASE_MS) * tolerance;
    return Math.max(0, 1 - Math.abs(actual - expected) / allowed);
  }

  const gapState = (score) => (score >= 0.7 ? 'match' : score >= 0.35 ? 'close' : 'miss');

  /**
   * Overall similarity = average of the per-gap scores, as a whole percent.
   * `tolerance` is a ratio (1 = 100%).
   */
  function scoreAttempt(expected, actual, tolerance, scoring) {
    if (!expected.length || actual.length !== expected.length) return null;
    let values = actual;
    let factor = 1;
    if (scoring === SCORING.NORMALIZED) {
      ({ values, factor } = normalizeActual(expected, actual));
    }
    const gaps = values.map((v, i) => ({
      expected: expected[i],
      actual: v,
      score: gapScore(expected[i], v, tolerance),
    }));
    const percent = Math.round(mean(gaps.map((g) => g.score)) * 100);
    return { gaps, percent, granted: percent >= PASS_PERCENT, factor };
  }

  /* ---------------------------------------------------------
     3. Storage (every access guarded: it can throw or be empty)
     --------------------------------------------------------- */
  function loadJSON(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      return raw ? JSON.parse(raw) : fallback;
    } catch {
      return fallback;
    }
  }
  function saveJSON(key, value) {
    try {
      localStorage.setItem(key, JSON.stringify(value));
      return true;
    } catch {
      return false;
    }
  }
  function removeKey(key) {
    try { localStorage.removeItem(key); } catch { /* ignore */ }
  }

  function isValidProfile(p) {
    return Boolean(p)
      && typeof p.passphrase === 'string'
      && Array.isArray(p.gaps)
      && p.gaps.length === p.passphrase.length - 1
      && p.gaps.length > 0
      && p.gaps.every((g) => Number.isFinite(g) && g >= 0);
  }
  function loadHistory() {
    const list = loadJSON(STORAGE.history, []);
    return Array.isArray(list)
      ? list.filter((h) => h && Number.isFinite(h.percent)).slice(0, HISTORY_LIMIT)
      : [];
  }
  function loadSettings() {
    const s = loadJSON(STORAGE.settings, {});
    const tolerance = Number(s && s.tolerance);
    return {
      tolerance: Number.isFinite(tolerance) ? Math.min(150, Math.max(20, tolerance)) : 100,
      scoring: s && s.scoring === SCORING.NORMALIZED ? SCORING.NORMALIZED : SCORING.STRICT,
    };
  }

  /* ---------------------------------------------------------
     4. Keystroke recorder
        Keeps `times` (one performance.now() per typed character)
        in lock-step with the text of the input.
     --------------------------------------------------------- */
  function blockClipboardAndDrop(el) {
    ['paste', 'cut', 'copy', 'drop', 'dragstart'].forEach((type) => {
      el.addEventListener(type, (e) => e.preventDefault());
    });
    el.addEventListener('beforeinput', (e) => {
      if (BLOCKED_INPUT_TYPES.has(e.inputType)) e.preventDefault();
    });
  }

  class Recorder {
    constructor(input, onChange) {
      this.input = input;
      this.onChange = onChange;
      this.times = [];
      blockClipboardAndDrop(input);
      input.addEventListener('keydown', (e) => this.onKeyDown(e));
      input.addEventListener('input', () => this.syncToText());
    }

    get intervals() { return getIntervals(this.times); }
    get inSync() { return this.times.length === this.input.value.length; }

    reset(silent = false) {
      this.input.value = '';
      this.times = [];
      if (!silent) this.onChange(this);
    }

    /**
     * THE KEYDOWN HANDLER.
     * Rule: exactly one timestamp per character that is really in the box.
     *  - Shift / Ctrl / Alt / Tab / arrows have names longer than 1 char, so they are never timed.
     *  - A held key (event.repeat) is ignored, and its text is blocked so text and times agree.
     *  - Backspace pops the last timestamp. Select-all + delete resets the array.
     *  - Editing in the middle is prevented: the caret is always moved to the end.
     */
    onKeyDown(e) {
      if (e.isComposing || e.key === 'Process') return;
      const el = this.input;
      const len = el.value.length;
      const allSelected = len > 0 && el.selectionStart === 0 && el.selectionEnd === len;

      if (e.key === 'Enter') {
        if (e.repeat) e.preventDefault();      // no repeated submits
        return;
      }

      if (NAV_KEYS.has(e.key)) {               // keep typing append-only
        e.preventDefault();
        return;
      }

      if (e.key === 'Backspace' || e.key === 'Delete') {
        if (allSelected) {                     // select-all + delete: wipe everything
          this.times = [];
          return;
        }
        if (e.key === 'Delete') {              // forward-delete would desync the array
          e.preventDefault();
          return;
        }
        if (el.selectionStart !== len || el.selectionEnd !== len) el.setSelectionRange(len, len);
        const plain = !e.ctrlKey && !e.altKey && !e.metaKey;
        // Held Backspace (repeat) and Ctrl+Backspace (word delete) remove several
        // characters, so syncToText() trims the array for those cases.
        if (plain && !e.repeat && len > 0 && this.times.length === len) this.times.pop();
        return;
      }

      const isCharacter = e.key.length === 1
        && (!(e.ctrlKey || e.metaKey) || e.getModifierState('AltGraph'));
      if (!isCharacter) return;                // modifiers, Tab, function keys, shortcuts

      if (e.repeat) {                          // held-down key: ignore timing AND text
        e.preventDefault();
        return;
      }
      if (el.selectionStart !== len || el.selectionEnd !== len) el.setSelectionRange(len, len);
      this.times.push(performance.now());      // the one and only place a timestamp is added
    }

    /** Safety net after every real text change: never keep more timestamps than characters. */
    syncToText() {
      const len = this.input.value.length;
      if (this.times.length > len) this.times.length = len;
      this.onChange(this);
    }
  }

  /* ---------------------------------------------------------
     5. DOM references and app state
     --------------------------------------------------------- */
  const $ = (id) => document.getElementById(id);

  const el = {
    modeEnroll: $('mode-enroll'), modeVerify: $('mode-verify'),
    panelEnroll: $('panel-enroll'), panelVerify: $('panel-verify'),

    setupForm: $('setup-form'), setupInput: $('setup-passphrase'), setupMsg: $('setup-msg'),
    recording: $('recording'), steps: $('steps'), target: $('target'),
    enrollForm: $('enroll-form'), enrollInput: $('enroll-input'), attemptNo: $('attempt-no'),
    enrollClear: $('enroll-clear'), enrollRestart: $('enroll-restart'), enrollMsg: $('enroll-msg'),

    profileInfo: $('profile-info'),
    verifyForm: $('verify-form'), verifyInput: $('verify-input'), verifyClear: $('verify-clear'),
    resetProfile: $('reset-profile'), verifyMsg: $('verify-msg'),

    tolerance: $('tolerance'), toleranceValue: $('tolerance-value'),
    scoringToggle: $('scoring-toggle'), scoringDesc: $('scoring-desc'),

    result: $('result'), resultTitle: $('result-title'), resultScore: $('result-score'),
    resultDetail: $('result-detail'), meter: $('meter'),

    cadence: $('cadence'), cadenceNote: $('cadence-note'),
    historyList: $('history-list'),
  };

  const bootWarning = document.getElementById('boot-warning');
  if (bootWarning) bootWarning.hidden = true;   // script is running, so hide the warning

  const state = {
    mode: 'enroll',
    profile: null,
    enroll: { phase: 'setup', passphrase: '', samples: [] },
    lastAttempt: null,        // { actual: number[] } of the most recent verified attempt
    resultActive: false,      // a result is on screen (cleared when typing restarts)
    history: [],
    settings: loadSettings(),
  };

  function setMsg(node, text, kind = '') {
    node.textContent = text;
    if (kind) node.dataset.kind = kind; else delete node.dataset.kind;
  }

  /* ---------------------------------------------------------
     6. Cadence bar rendering
     --------------------------------------------------------- */
  let cadenceKey = null;
  let cadenceCols = [];
  const showChar = (c) => (c === ' ' ? '\u2423' : c);   // ␣ makes spaces visible

  function buildCadence(chars) {
    el.cadence.replaceChildren();
    cadenceCols = [];
    if (!chars.length) {
      const p = document.createElement('p');
      p.className = 'cadence-empty';
      p.textContent = 'Bars appear here once a passphrase is set.';
      el.cadence.append(p);
      return;
    }
    chars.forEach((c, i) => {
      const col = document.createElement('div');
      col.className = 'col';
      col.innerHTML = '<div class="bars"><span class="bar bar-expected"></span><span class="bar bar-actual"></span></div>'
        + '<span class="ch"></span><span class="ms ms-exp"></span><span class="ms ms-act"></span>';
      col.querySelector('.ch').textContent = showChar(c);
      col.title = i === 0 ? 'First character (starts the clock)' : `Gap before "${showChar(c)}"`;
      el.cadence.append(col);
      cadenceCols.push({
        root: col,
        exp: col.querySelector('.bar-expected'),
        act: col.querySelector('.bar-actual'),
        expMs: col.querySelector('.ms-exp'),
        actMs: col.querySelector('.ms-act'),
      });
    });
  }

  /**
   * view = { chars, expected|null, actual[], scoring, tolerance }
   * Column i (i >= 1) shows the gap between character i-1 and i.
   */
  function renderCadence(view) {
    const key = view.chars.join('');
    if (key !== cadenceKey) { buildCadence(view.chars); cadenceKey = key; }
    if (!view.chars.length) {
      el.cadence.setAttribute('aria-label', 'Cadence bar is empty');
      el.cadenceNote.textContent = '';
      return;
    }

    let shown = view.actual;
    let factor = 1;
    if (view.expected && view.scoring === SCORING.NORMALIZED && view.actual.length) {
      ({ values: shown, factor } = normalizeActual(view.expected, view.actual));
    }
    const scale = Math.max(150, ...(view.expected || []), ...shown);

    let matched = 0;
    cadenceCols.forEach((col, i) => {
      if (i === 0) {
        col.root.dataset.state = 'pending';
        col.exp.style.setProperty('--h', '0%');
        col.act.style.setProperty('--h', '0%');
        col.expMs.textContent = 'start';
        col.actMs.textContent = '';
        return;
      }
      const e = view.expected ? view.expected[i - 1] : undefined;
      const a = shown[i - 1];
      col.exp.style.setProperty('--h', e === undefined ? '0%' : `${(e / scale) * 100}%`);
      col.act.style.setProperty('--h', a === undefined ? '0%' : `${(a / scale) * 100}%`);
      col.expMs.textContent = e === undefined ? '' : String(Math.round(e));
      col.actMs.textContent = a === undefined ? '' : String(Math.round(a));
      if (e !== undefined && a !== undefined) {
        const s = gapScore(e, a, view.tolerance);
        const st = gapState(s);
        col.root.dataset.state = st;
        if (st === 'match') matched++;
      } else {
        col.root.dataset.state = 'pending';
      }
    });

    const total = view.chars.length - 1;
    const typed = view.actual.length;
    const compared = view.expected ? typed : 0;
    el.cadence.setAttribute('aria-label',
      `Cadence bar: ${typed} of ${total} gaps typed`
      + (compared ? `, ${matched} of ${compared} close to the expected rhythm.` : '.'));

    let note = '';
    if (view.expected && typed) {
      note = `${matched} of ${typed} gaps close to expected.`;
      if (view.scoring === SCORING.NORMALIZED) {
        note += ` Pace vs profile: \u00D7${(1 / factor).toFixed(2)} (removed by normalized mode).`;
      }
    } else if (!view.expected && typed) {
      note = 'First attempt: nothing to compare against yet. Bars show your actual gaps in ms.';
    }
    el.cadenceNote.textContent = note;
  }

  const emptyCadenceFor = (chars) => renderCadence({
    chars, expected: null, actual: [],
    scoring: SCORING.STRICT, tolerance: state.settings.tolerance / 100,
  });

  /* ---------------------------------------------------------
     7. Result, history, profile info
     --------------------------------------------------------- */
  function renderResult({ kind, percent, title, detail }) {
    el.result.dataset.state = kind;                 // idle | granted | denied
    el.resultTitle.textContent = title;
    el.resultScore.textContent = percent === null ? '\u2014' : `${percent}%`;
    el.meter.style.setProperty('--value', `${percent === null ? 0 : percent}%`);
    el.resultDetail.textContent = detail;
  }
  function renderIdleResult(detail) {
    state.resultActive = false;
    renderResult({ kind: 'idle', percent: null, title: 'Awaiting attempt', detail });
  }

  function renderHistory() {
    el.historyList.replaceChildren();
    if (!state.history.length) {
      const li = document.createElement('li');
      li.className = 'history-empty';
      li.textContent = 'No attempts yet.';
      el.historyList.append(li);
      return;
    }
    state.history.forEach((h) => {
      const li = document.createElement('li');
      li.dataset.result = h.granted ? 'granted' : 'denied';

      const score = document.createElement('span');
      score.className = 'h-score';
      score.textContent = `${h.percent}%`;

      const meta = document.createElement('span');
      meta.className = 'h-meta';
      const when = new Date(h.at);
      const time = Number.isNaN(when.getTime()) ? '' : when.toLocaleTimeString();
      const modeLabel = h.scoring === SCORING.NORMALIZED ? 'normalized' : 'strict ms';
      meta.textContent = `${time} · ${modeLabel} · tol ${h.tolerance}%${h.note ? ' · ' + h.note : ''}`;

      const badge = document.createElement('span');
      badge.className = 'h-badge';
      badge.textContent = h.granted ? 'UNLOCKED' : 'DENIED';

      li.append(score, meta, badge);
      el.historyList.append(li);
    });
  }

  function addHistory(entry) {
    state.history = [entry, ...state.history].slice(0, HISTORY_LIMIT);
    saveJSON(STORAGE.history, state.history);
    renderHistory();
  }

  function renderProfileInfo() {
    const p = state.profile;
    if (!p) {
      el.profileInfo.textContent = 'No profile saved yet. Switch to Enroll mode and record your rhythm first.';
      el.verifyInput.disabled = true;
      el.verifyForm.querySelector('button[type="submit"]').disabled = true;
      el.verifyClear.disabled = true;
      el.resetProfile.disabled = true;
      return;
    }
    const when = new Date(p.createdAt);
    const saved = Number.isNaN(when.getTime()) ? '' : ` · saved ${when.toLocaleString()}`;
    el.profileInfo.textContent =
      `Profile: ${p.passphrase.length} characters · ${p.gaps.length} gaps · average gap ${Math.round(mean(p.gaps))} ms${saved}`;
    el.verifyInput.disabled = false;
    el.verifyForm.querySelector('button[type="submit"]').disabled = false;
    el.verifyClear.disabled = false;
    el.resetProfile.disabled = false;
  }

  /* ---------------------------------------------------------
     8. Settings (tolerance slider + scoring mode)
     --------------------------------------------------------- */
  function renderSettings() {
    el.tolerance.value = String(state.settings.tolerance);
    el.toleranceValue.textContent = `${state.settings.tolerance}%`;
    el.scoringToggle.checked = state.settings.scoring === SCORING.NORMALIZED;
    el.scoringDesc.textContent = el.scoringToggle.checked
      ? 'Normalized: only the relative rhythm counts. Typing the whole phrase faster or slower is forgiven.'
      : 'Strict milliseconds: every gap is compared to the saved gap in real time.';
  }

  function onSettingsChanged() {
    state.settings.tolerance = Number(el.tolerance.value);
    state.settings.scoring = el.scoringToggle.checked ? SCORING.NORMALIZED : SCORING.STRICT;
    saveJSON(STORAGE.settings, state.settings);
    renderSettings();
    if (state.mode === 'verify' && state.profile && state.lastAttempt) {
      evaluateLastAttempt({ log: false });          // live re-score preview
    } else {
      refreshForMode();
    }
  }

  /* ---------------------------------------------------------
     9. Enrollment flow
     --------------------------------------------------------- */
  function renderSteps() {
    const done = state.enroll.samples.length;
    [...el.steps.children].forEach((li, i) => {
      const n = i + 1;
      const st = n <= done ? 'done' : n === done + 1 ? 'current' : 'todo';
      li.dataset.state = st;
      li.textContent = `Attempt ${n}${st === 'done' ? ' \u2713' : ''}`;
      if (st === 'current') li.setAttribute('aria-current', 'step'); else li.removeAttribute('aria-current');
    });
    el.attemptNo.textContent = String(Math.min(done + 1, REQUIRED_ATTEMPTS));
  }

  function onEnrollChange(rec) {
    const { passphrase, samples } = state.enroll;
    renderCadence({
      chars: passphrase.split(''),
      expected: samples.length ? averageSamples(samples) : null,
      actual: rec.intervals,
      scoring: SCORING.STRICT,
      tolerance: 1,
    });
    if (!rec.inSync && rec.input.value.length) {
      setMsg(el.enrollMsg, 'Timing is out of sync with the text (autofill or IME?). Press Clear and retype.', 'warn');
    } else if (el.enrollMsg.dataset.kind === 'warn') {
      setMsg(el.enrollMsg, '');
    }
  }

  function startEnrollment(ev) {
    ev.preventDefault();
    const p = el.setupInput.value;
    if (p.length < MIN_PASSPHRASE || p.length > MAX_PASSPHRASE) {
      setMsg(el.setupMsg, `Use ${MIN_PASSPHRASE}\u2013${MAX_PASSPHRASE} characters.`, 'error');
      return;
    }
    if (p !== p.trim()) {
      setMsg(el.setupMsg, 'Remove the spaces at the start or end of the passphrase.', 'error');
      return;
    }
    if ([...p].length !== p.length) {
      setMsg(el.setupMsg, 'Use plain characters only (no emoji).', 'error');
      return;
    }
    if (new Set(p).size < 3) {
      setMsg(el.setupMsg, 'Use at least 3 different characters so there is a rhythm to measure.', 'error');
      return;
    }
    state.enroll = { phase: 'recording', passphrase: p, samples: [] };
    setMsg(el.setupMsg, '');
    setMsg(el.enrollMsg, '');
    el.target.textContent = p;
    el.recording.hidden = false;
    enrollRec.reset(true);
    renderSteps();
    emptyCadenceFor(p.split(''));
    renderIdleResult('Enrollment in progress. Record 3 attempts to save your profile.');
    el.enrollInput.focus();
  }

  function stopEnrollment() {
    state.enroll = { phase: 'setup', passphrase: '', samples: [] };
    el.recording.hidden = true;
    enrollRec.reset(true);
    setMsg(el.enrollMsg, '');
  }

  function handleEnrollSubmit(ev) {
    ev.preventDefault();
    const { passphrase } = state.enroll;
    const typed = el.enrollInput.value;

    const reject = (message) => {
      enrollRec.reset(true);
      emptyCadenceFor(passphrase.split(''));
      setMsg(el.enrollMsg, message, 'error');
      el.enrollInput.focus();
    };

    if (!typed) return setMsg(el.enrollMsg, 'Type the passphrase first.', 'error');
    if (typed !== passphrase) return reject('That did not match the passphrase exactly (case and spaces count). Attempt not counted. Try again.');
    if (!enrollRec.inSync) return reject('Keystroke timing was out of sync with the text. Attempt not counted. Try again.');

    const gaps = enrollRec.intervals;
    if (gaps.some((g) => g > MAX_GAP_MS)) return reject('You paused too long between keys. Type in one steady flow. Attempt not counted.');

    state.enroll.samples.push(gaps);
    enrollRec.reset(true);
    renderSteps();

    const count = state.enroll.samples.length;
    if (count < REQUIRED_ATTEMPTS) {
      // Show the attempt just recorded against the running average.
      renderCadence({
        chars: passphrase.split(''),
        expected: averageSamples(state.enroll.samples),
        actual: gaps,
        scoring: SCORING.STRICT,
        tolerance: 1,
      });
      setMsg(el.enrollMsg, `Attempt ${count} saved. ${REQUIRED_ATTEMPTS - count} to go.`, 'ok');
      el.enrollInput.focus();
      return;
    }

    finishEnrollment();
  }

  function finishEnrollment() {
    const { passphrase, samples } = state.enroll;
    const profile = {
      passphrase,
      gaps: averageSamples(samples),
      samples,
      createdAt: new Date().toISOString(),
    };
    const saved = saveJSON(STORAGE.profile, profile);
    state.profile = profile;
    state.lastAttempt = null;

    stopEnrollment();
    setMsg(el.setupMsg, saved
      ? 'Profile saved. You can enroll again at any time to replace it.'
      : 'Profile active for this session, but the browser blocked saving it (private mode?).',
    saved ? 'ok' : 'warn');

    setMode('verify');
    el.modeVerify.checked = true;
    renderProfileInfo();
    setMsg(el.verifyMsg, 'Rhythm profile saved. Now type your passphrase to unlock.', 'ok');
    el.verifyInput.focus();
  }

  /* ---------------------------------------------------------
     10. Verification flow
     --------------------------------------------------------- */
  function onVerifyChange(rec) {
    if (!state.profile) return;
    if (rec.times.length > 0 && state.resultActive) {
      state.lastAttempt = null;
      renderIdleResult('Typing\u2026 press Enter to submit.');
    }
    renderCadence({
      chars: state.profile.passphrase.split(''),
      expected: state.profile.gaps,
      actual: rec.intervals,
      scoring: state.settings.scoring,
      tolerance: state.settings.tolerance / 100,
    });
    if (!rec.inSync && rec.input.value.length) {
      setMsg(el.verifyMsg, 'Timing is out of sync with the text (autofill or IME?). Press Clear and retype.', 'warn');
    } else if (el.verifyMsg.dataset.kind === 'warn') {
      setMsg(el.verifyMsg, '');
    }
  }

  function handleVerifySubmit(ev) {
    ev.preventDefault();
    const profile = state.profile;
    if (!profile) return;
    const typed = el.verifyInput.value;

    if (!typed) return setMsg(el.verifyMsg, 'Type your passphrase first.', 'error');
    if (!verifyRec.inSync) {
      verifyRec.reset();
      return setMsg(el.verifyMsg, 'Keystroke timing was out of sync with the text. Attempt not counted. Try again.', 'error');
    }

    const actual = verifyRec.intervals;
    verifyRec.reset(true);
    setMsg(el.verifyMsg, '');
    const chars = profile.passphrase.split('');

    if (typed !== profile.passphrase) {
      state.lastAttempt = null;
      state.resultActive = true;
      renderResult({
        kind: 'denied', percent: 0, title: '\u2716 ACCESS DENIED',
        detail: 'The passphrase text was wrong, so the rhythm was not even checked.',
      });
      emptyCadenceFor(chars);
      addHistory({
        at: new Date().toISOString(), percent: 0, granted: false,
        scoring: state.settings.scoring, tolerance: state.settings.tolerance, note: 'wrong text',
      });
      el.verifyInput.focus();
      return;
    }

    state.lastAttempt = { actual };
    evaluateLastAttempt({ log: true });
    el.verifyInput.focus();
  }

  function evaluateLastAttempt({ log }) {
    const profile = state.profile;
    const attempt = state.lastAttempt;
    if (!profile || !attempt) return;

    const tolerance = state.settings.tolerance / 100;
    const r = scoreAttempt(profile.gaps, attempt.actual, tolerance, state.settings.scoring);
    if (!r) return;

    state.resultActive = true;
    renderResult({
      kind: r.granted ? 'granted' : 'denied',
      percent: r.percent,
      title: r.granted ? '\u2714 UNLOCKED' : '\u2716 ACCESS DENIED',
      detail: `${r.granted ? 'Rhythm matches' : 'Rhythm does not match'}: ${r.percent}% similarity `
        + `(need ${PASS_PERCENT}%). Tolerance ${state.settings.tolerance}%, `
        + `${state.settings.scoring === SCORING.NORMALIZED ? 'normalized' : 'strict millisecond'} mode.`
        + (log ? '' : ' Live re-score, not logged.'),
    });
    renderCadence({
      chars: profile.passphrase.split(''),
      expected: profile.gaps,
      actual: attempt.actual,
      scoring: state.settings.scoring,
      tolerance,
    });
    if (log) {
      addHistory({
        at: new Date().toISOString(), percent: r.percent, granted: r.granted,
        scoring: state.settings.scoring, tolerance: state.settings.tolerance, note: '',
      });
    }
  }

  function deleteProfile() {
    if (!window.confirm('Delete your saved rhythm profile and attempt history?')) return;
    removeKey(STORAGE.profile);
    removeKey(STORAGE.history);
    state.profile = null;
    state.lastAttempt = null;
    state.history = [];
    verifyRec.reset(true);
    renderHistory();
    renderProfileInfo();
    renderIdleResult('Profile deleted. Enroll a new rhythm.');
    emptyCadenceFor([]);
    setMsg(el.verifyMsg, 'Profile deleted.', 'ok');
  }

  /* ---------------------------------------------------------
     11. Mode switching
     --------------------------------------------------------- */
  function refreshForMode() {
    if (state.mode === 'enroll') {
      if (state.enroll.phase === 'recording') onEnrollChange(enrollRec);
      else emptyCadenceFor([]);
      if (!state.resultActive) {
        renderIdleResult(state.enroll.phase === 'recording'
          ? 'Enrollment in progress. Record 3 attempts to save your profile.'
          : 'Enroll a rhythm, then switch to Unlock.');
      }
    } else if (state.profile) {
      if (state.lastAttempt) {
        evaluateLastAttempt({ log: false });
      } else {
        onVerifyChange(verifyRec);
        if (!state.resultActive) renderIdleResult('Type your passphrase and press Enter.');
      }
    } else {
      emptyCadenceFor([]);
      renderIdleResult('No profile yet. Enroll first.');
    }
  }

  function setMode(mode) {
    state.mode = mode;
    el.panelEnroll.hidden = mode !== 'enroll';
    el.panelVerify.hidden = mode !== 'verify';
    if (mode === 'verify') renderProfileInfo();
    refreshForMode();
  }

  /* ---------------------------------------------------------
     12. Boot
     --------------------------------------------------------- */
  blockClipboardAndDrop(el.setupInput);
  const enrollRec = new Recorder(el.enrollInput, onEnrollChange);
  const verifyRec = new Recorder(el.verifyInput, onVerifyChange);

  const storedProfile = loadJSON(STORAGE.profile, null);
  state.profile = isValidProfile(storedProfile) ? storedProfile : null;
  state.history = loadHistory();

  renderSettings();
  renderHistory();

  el.modeEnroll.addEventListener('change', () => { if (el.modeEnroll.checked) setMode('enroll'); });
  el.modeVerify.addEventListener('change', () => { if (el.modeVerify.checked) setMode('verify'); });

  el.setupForm.addEventListener('submit', startEnrollment);
  el.enrollForm.addEventListener('submit', handleEnrollSubmit);
  el.enrollClear.addEventListener('click', () => {
    enrollRec.reset();
    setMsg(el.enrollMsg, '');
    el.enrollInput.focus();
  });
  el.enrollRestart.addEventListener('click', () => {
    stopEnrollment();
    renderIdleResult('Enroll a rhythm, then switch to Unlock.');
    emptyCadenceFor([]);
    el.setupInput.focus();
  });

  el.verifyForm.addEventListener('submit', handleVerifySubmit);
  el.verifyClear.addEventListener('click', () => {
    verifyRec.reset(true);
    state.lastAttempt = null;
    setMsg(el.verifyMsg, '');
    renderIdleResult('Type your passphrase and press Enter.');
    onVerifyChange(verifyRec);
    el.verifyInput.focus();
  });
  el.resetProfile.addEventListener('click', deleteProfile);

  el.tolerance.addEventListener('input', onSettingsChanged);
  el.scoringToggle.addEventListener('change', onSettingsChanged);

  if (state.profile) {
    setMode('verify');
    el.modeVerify.checked = true;
  } else {
    setMode('enroll');
  }
})();
