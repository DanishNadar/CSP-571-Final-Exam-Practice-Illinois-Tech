const topics = exams[0].map(t => t[0]);
const examTitles = exams.map((_, i) => i === 0 ? 'Original paper' : `Practice variation ${i}`);
const appEl = document.getElementById('app');
const backupKey = 'csp571-lab-backup';
const legacyKey = 'csp571-history';
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;

const state = { settings: { id: 'settings', theme: 'duality', mode: 'study', legacyMigrated: false }, sessions: {}, attempts: [] };
let db = null;
let storageLabel = 'Browser storage';
let activeSessionId = null;
let lastTick = 0;
let tickCount = 0;
let hintOpen = false;
const sessionSaveTimers = {};
let backupTimer = null;

const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmt = x => Number(x.toFixed(4)).toString();
const question = ([e, i]) => exams[e][i];
const itemKey = ([e, i]) => `${e}-${i}`;

function fmtTime(ms) {
  const total = Math.floor(ms / 1000);
  const h = Math.floor(total / 3600), m = Math.floor(total % 3600 / 60), s = total % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`;
}
function fmtDate(iso) {
  const d = new Date(iso);
  return isNaN(d) ? '' : d.toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

// ---------- storage: IndexedDB primary, localStorage mirror for recovery ----------

function openDb() {
  return new Promise((resolve, reject) => {
    if (!window.indexedDB) return reject(new Error('IndexedDB unavailable'));
    const request = indexedDB.open('csp571-lab', 1);
    request.onupgradeneeded = () => {
      const handle = request.result;
      handle.createObjectStore('meta', { keyPath: 'id' });
      handle.createObjectStore('sessions', { keyPath: 'id' });
      handle.createObjectStore('attempts', { keyPath: 'id' }).createIndex('finishedAt', 'finishedAt');
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error('IndexedDB blocked'));
  });
}

function dbRun(storeName, mode, action) {
  if (!db) return Promise.resolve(null);
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(storeName, mode);
    const request = action(transaction.objectStore(storeName));
    transaction.oncomplete = () => resolve(request ? request.result : null);
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error);
  });
}

function reportStorageError(error) {
  console.warn('Storage write failed', error);
  storageLabel = 'Backup storage';
}

const dbPut = (storeName, value) => dbRun(storeName, 'readwrite', s => s.put(value)).catch(reportStorageError);
const dbDelete = (storeName, key) => dbRun(storeName, 'readwrite', s => s.delete(key)).catch(reportStorageError);
const dbAll = storeName => dbRun(storeName, 'readonly', s => s.getAll());
const dbClear = storeName => dbRun(storeName, 'readwrite', s => s.clear()).catch(reportStorageError);

function snapshot() {
  return { app: 'csp571-practice-lab', version: 2, savedAt: new Date().toISOString(), settings: state.settings, sessions: Object.values(state.sessions), attempts: state.attempts };
}

function writeBackup() {
  clearTimeout(backupTimer);
  try { localStorage.setItem(backupKey, JSON.stringify(snapshot())); } catch (error) { console.warn('Backup failed', error); }
}

function scheduleBackup() {
  clearTimeout(backupTimer);
  backupTimer = setTimeout(writeBackup, 400);
}

function saveSettings() {
  dbPut('meta', state.settings);
  scheduleBackup();
}

function saveSession(session, immediate = false) {
  session.updatedAt = Date.now();
  clearTimeout(sessionSaveTimers[session.id]);
  const write = () => dbPut('sessions', session);
  if (immediate) write(); else sessionSaveTimers[session.id] = setTimeout(write, 250);
  scheduleBackup();
}

function removeSession(id) {
  clearTimeout(sessionSaveTimers[id]);
  delete state.sessions[id];
  dbDelete('sessions', id);
  scheduleBackup();
}

function flushAll() {
  Object.values(state.sessions).forEach(s => { clearTimeout(sessionSaveTimers[s.id]); dbPut('sessions', s); });
  writeBackup();
}

// merges records by id; sessions keep whichever copy was edited last
function mergeRecords(source) {
  if (!source) return false;
  let changed = false;
  const knownAttempts = new Set(state.attempts.map(a => a.id));
  for (const attempt of source.attempts || []) {
    if (attempt && attempt.id && !knownAttempts.has(attempt.id)) { state.attempts.push(attempt); dbPut('attempts', attempt); changed = true; }
  }
  for (const session of source.sessions || []) {
    const current = state.sessions[session?.id];
    if (session && session.id && (!current || (session.updatedAt || 0) > (current.updatedAt || 0))) {
      state.sessions[session.id] = session; dbPut('sessions', session); changed = true;
    }
  }
  return changed;
}

function migrateLegacy() {
  if (state.settings.legacyMigrated) return;
  try {
    const legacy = JSON.parse(localStorage.getItem(legacyKey) || '[]');
    legacy.forEach((h, k) => {
      const date = new Date(h.date);
      const attempt = { id: `legacy-${k}-${h.score}`, kind: 'exam', examIdx: h.e, title: `Exam ${h.e + 1} · ${examTitles[h.e]}`, mode: h.mode, score: h.score, finishedAt: (isNaN(date) ? new Date() : date).toISOString(), durationMs: 0, legacy: true };
      if (!state.attempts.some(a => a.id === attempt.id)) { state.attempts.push(attempt); dbPut('attempts', attempt); }
    });
  } catch {}
  state.settings.legacyMigrated = true;
  saveSettings();
}

async function loadState() {
  let backup = null;
  try { backup = JSON.parse(localStorage.getItem(backupKey) || 'null'); } catch {}
  try {
    db = await openDb();
    const [meta, sessions, attempts] = await Promise.all([dbAll('meta'), dbAll('sessions'), dbAll('attempts')]);
    const settings = meta.find(m => m.id === 'settings');
    if (settings) Object.assign(state.settings, settings);
    sessions.forEach(s => { state.sessions[s.id] = s; });
    state.attempts = attempts;
    if (!settings && backup?.settings) { Object.assign(state.settings, backup.settings); saveSettings(); }
    if (mergeRecords(backup)) scheduleBackup();
    storageLabel = 'IndexedDB database';
  } catch (error) {
    console.warn('IndexedDB unavailable, using backup storage', error);
    db = null;
    if (backup) { Object.assign(state.settings, backup.settings || {}); mergeRecords(backup); }
  }
  migrateLegacy();
  sortAttempts();
  navigator.storage?.persist?.().catch(() => {});
}

const sortAttempts = () => state.attempts.sort((a, b) => String(a.finishedAt).localeCompare(String(b.finishedAt)));

// ---------- grading + analytics ----------

function parseAnswer(raw) {
  const s = String(raw).trim().replace(/,/g, '').replace(/%$/, '');
  if (!s) return NaN;
  if (/^[-+]?\d+(\.\d+)?\s*\/\s*\d+(\.\d+)?$/.test(s)) { const [a, b] = s.split('/').map(Number); return a / b; }
  return Number(s);
}

function isCorrect(item, answer) {
  const value = parseAnswer(answer);
  const t = question(item);
  const accepted = [t[2], ...(t[5] === 'dense' ? [t[6]] : [])];
  return Number.isFinite(value) && accepted.some(v => Math.abs(value - v) <= (Number.isInteger(v) ? 1e-6 : 0.011));
}

function questionHistory() {
  const history = {};
  for (const attempt of state.attempts) {
    if (!attempt.items) continue;
    attempt.items.forEach((item, k) => {
      const record = history[itemKey(item)] ||= { seen: 0, right: 0, last: null };
      record.seen++;
      if (attempt.results[k]) record.right++;
      record.last = attempt.results[k];
    });
  }
  return history;
}

function topicMastery(history) {
  return topics.map((name, i) => {
    let seen = 0, right = 0;
    exams.forEach((_, e) => { const r = history[`${e}-${i}`]; if (r) { seen += r.seen; right += r.right; } });
    return { name, seen, right, pct: seen ? Math.round(right / seen * 100) : null };
  });
}

function studyStreak() {
  const days = new Set(state.attempts.map(a => new Date(a.finishedAt).toDateString()));
  let streak = 0;
  const cursor = new Date();
  if (!days.has(cursor.toDateString())) cursor.setDate(cursor.getDate() - 1);
  while (days.has(cursor.toDateString())) { streak++; cursor.setDate(cursor.getDate() - 1); }
  return streak;
}

// weights questions by personal misses, topic weakness and novelty, max two per topic
function buildDrill() {
  const history = questionHistory();
  const mastery = topicMastery(history);
  const pool = [];
  exams.forEach((exam, e) => exam.forEach((_, i) => {
    const r = history[`${e}-${i}`];
    const topicMiss = mastery[i].seen ? 1 - mastery[i].right / mastery[i].seen : .5;
    const personal = r ? (r.seen - r.right) * 2 + (r.last === false ? 3 : 0) : 1.5;
    pool.push({ item: [e, i], weight: personal + topicMiss * 4 + Math.random() * 1.5 });
  }));
  pool.sort((a, b) => b.weight - a.weight);
  const perTopic = {}, picked = [];
  for (const { item } of pool) {
    if ((perTopic[item[1]] || 0) >= 2) continue;
    perTopic[item[1]] = (perTopic[item[1]] || 0) + 1;
    picked.push(item);
    if (picked.length === 10) break;
  }
  return picked;
}

// ---------- sessions ----------

function createSession(kind, examIdx, items, title) {
  const id = kind === 'exam' ? `exam-${examIdx}` : 'drill';
  const session = {
    id, kind, examIdx, title, mode: state.settings.mode, items,
    answers: items.map(() => ''), checked: items.map(() => false), flagged: items.map(() => false),
    current: 0, elapsedMs: 0, startedAt: new Date().toISOString(), updatedAt: Date.now()
  };
  state.sessions[id] = session;
  saveSession(session, true);
  return session;
}

const hasProgress = s => s && s.answers.some(a => a.trim());

function startExam(e) {
  const id = `exam-${e}`;
  if (!state.sessions[id]) createSession('exam', e, exams[e].map((_, i) => [e, i]), `Exam ${e + 1} · ${examTitles[e]}`);
  location.hash = `#/session/${id}`;
}

async function restartExam(e) {
  const existing = state.sessions[`exam-${e}`];
  if (hasProgress(existing) && !await confirmModal('Restart this exam?', 'Your in-progress answers for this exam will be discarded. Completed attempts stay in your history.', 'Restart')) return;
  removeSession(`exam-${e}`);
  createSession('exam', e, exams[e].map((_, i) => [e, i]), `Exam ${e + 1} · ${examTitles[e]}`);
  location.hash = `#/session/exam-${e}`;
}

async function startDrill(items, title = 'Weak-spot drill') {
  const existing = state.sessions.drill;
  if (hasProgress(existing) && !await confirmModal('Replace your current drill?', `You have an unfinished drill (${existing.answers.filter(a => a.trim()).length}/${existing.items.length} answered). Starting a new one discards it.`, 'Start new drill')) return;
  removeSession('drill');
  createSession('drill', null, items || buildDrill(), title);
  location.hash = '#/session/drill';
}

function startMissedDrill(attemptId) {
  const attempt = state.attempts.find(a => a.id === attemptId);
  const missed = attempt.items.filter((_, k) => !attempt.results[k]);
  startDrill(missed, `Missed-question review · ${attempt.title.split(' · ')[0]}`);
}

function startRandomExam() {
  const scores = exams.map((_, e) => {
    const tries = state.attempts.filter(a => a.kind === 'exam' && a.examIdx === e);
    return { e, n: tries.length };
  });
  const fewest = Math.min(...scores.map(s => s.n));
  const options = scores.filter(s => s.n === fewest);
  startExam(options[Math.floor(Math.random() * options.length)].e);
}

const currentSession = () => state.sessions[activeSessionId];

function recordAnswer(value) {
  const s = currentSession();
  if (!s) return;
  s.answers[s.current] = value;
  saveSession(s);
  updateSessionUi(s);
}

function goQuestion(k) {
  const s = currentSession();
  if (!s || k < 0 || k >= s.items.length) return;
  s.current = k;
  hintOpen = false;
  saveSession(s);
  renderSession(s.id);
}

function toggleFlag() {
  const s = currentSession();
  s.flagged[s.current] = !s.flagged[s.current];
  saveSession(s);
  renderSession(s.id);
}

function toggleHint() {
  hintOpen = !hintOpen;
  const s = currentSession();
  document.getElementById('hint').innerHTML = hintOpen ? `<div class="hint"><b>Hint:</b> ${esc(question(s.items[s.current])[4])}</div>` : '';
}

function submitAnswer() {
  const s = currentSession();
  const input = document.getElementById('answerInput');
  const value = s.answers[s.current];
  if (!value.trim() || !Number.isFinite(parseAnswer(value))) {
    input.classList.remove('shake'); void input.offsetWidth; input.classList.add('shake');
    return toast(value.trim() ? 'Use a number, percentage or simple fraction.' : 'Enter a numerical answer first.');
  }
  if (s.mode === 'study') {
    s.checked[s.current] = true;
    saveSession(s, true);
    renderSession(s.id);
    const right = isCorrect(s.items[s.current], value);
    burst(document.querySelector('.feedback .verdict'), right ? 26 : 10, right);
  } else if (s.current < s.items.length - 1) {
    goQuestion(s.current + 1);
  } else {
    toast('All saved. Review flagged questions or finish when ready.');
  }
}

async function finishSession() {
  const s = currentSession();
  const blank = s.answers.filter(a => !a.trim()).length;
  if (blank && !await confirmModal('Submit with blanks?', `${blank} unanswered question${blank > 1 ? 's' : ''} will score zero.`, 'Submit anyway')) return;
  const results = s.items.map((item, k) => isCorrect(item, s.answers[k]));
  const attempt = {
    id: `a-${Date.now()}`, kind: s.kind, examIdx: s.examIdx, title: s.title, mode: s.mode,
    items: s.items, answers: s.answers.slice(), results,
    score: Math.round(results.filter(Boolean).length / results.length * 100),
    finishedAt: new Date().toISOString(), durationMs: s.elapsedMs
  };
  state.attempts.push(attempt);
  await dbPut('attempts', attempt);
  removeSession(s.id);
  writeBackup();
  activeSessionId = null;
  location.hash = `#/results/${attempt.id}`;
}

async function deleteAttempt(id, ev) {
  ev?.stopPropagation();
  if (!await confirmModal('Delete this attempt?', 'It will be removed from your history and topic mastery.', 'Delete', true)) return;
  state.attempts = state.attempts.filter(a => a.id !== id);
  dbDelete('attempts', id);
  scheduleBackup();
  route();
}

// ---------- data management ----------

function exportData() {
  const blob = new Blob([JSON.stringify(snapshot(), null, 2)], { type: 'application/json' });
  const link = document.createElement('a');
  link.href = URL.createObjectURL(blob);
  link.download = `csp571-practice-backup-${new Date().toISOString().slice(0, 10)}.json`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  toast('Backup downloaded.');
}

function importData() {
  const picker = document.createElement('input');
  picker.type = 'file';
  picker.accept = 'application/json,.json';
  picker.onchange = async () => {
    try {
      const data = JSON.parse(await picker.files[0].text());
      if (data.app !== 'csp571-practice-lab' || !Array.isArray(data.attempts)) throw new Error('Not a Practice Lab backup');
      const before = state.attempts.length;
      mergeRecords(data);
      sortAttempts();
      writeBackup();
      toast(`Imported ${state.attempts.length - before} new attempt${state.attempts.length - before === 1 ? '' : 's'}.`);
      route();
    } catch (error) {
      toast(`Import failed: ${error.message}`);
    }
  };
  picker.click();
}

async function resetData() {
  if (!await confirmModal('Erase all progress?', 'This deletes every attempt, in-progress exam and drill on this device. Export a backup first if you might want it.', 'Erase everything', true)) return;
  state.attempts = [];
  Object.keys(state.sessions).forEach(id => clearTimeout(sessionSaveTimers[id]));
  state.sessions = {};
  await Promise.all([dbClear('sessions'), dbClear('attempts')]);
  writeBackup();
  toast('All progress erased.');
  route();
}

function setMode(mode) {
  state.settings.mode = mode;
  saveSettings();
  document.querySelectorAll('[data-mode]').forEach(b => b.classList.toggle('active', b.dataset.mode === mode));
  document.getElementById('modeNote').textContent = modeNote(mode);
}

const modeNote = mode => mode === 'study' ? 'Instant feedback with worked solutions after every answer.' : 'Timed, no feedback until you submit, just like the real final.';

function setTheme(theme) {
  state.settings.theme = theme;
  document.documentElement.dataset.theme = theme;
  document.querySelectorAll('[data-theme-pick]').forEach(b => b.classList.toggle('active', b.dataset.themePick === theme));
  sparks.refreshColors();
}

// ---------- ui helpers ----------

function ring(pct, size, stroke) {
  const r = (size - stroke) / 2, c = 2 * Math.PI * r;
  const offset = pct == null ? c : c * (1 - pct / 100);
  return `<svg viewBox="0 0 ${size} ${size}"><circle class="ring-track" cx="${size / 2}" cy="${size / 2}" r="${r}" stroke-width="${stroke}"/><circle class="ring-fill" cx="${size / 2}" cy="${size / 2}" r="${r}" stroke-width="${stroke}" stroke-dasharray="${c}" stroke-dashoffset="${c}" data-target="${offset}"/></svg>`;
}

const scoreClass = score => score >= 80 ? 'hi' : score >= 50 ? 'mid' : 'lo';

function confirmModal(title, body, okLabel = 'Confirm', danger = false) {
  return new Promise(resolve => {
    const wrap = document.createElement('div');
    wrap.className = 'modal-wrap';
    wrap.innerHTML = `<div class="modal glass glow-border" role="dialog" aria-modal="true" aria-labelledby="modalTitle"><h3 id="modalTitle">${esc(title)}</h3><p class="muted">${esc(body)}</p><div class="row end"><button class="btn btn-ghost" data-choice="0">Cancel</button><button class="btn btn-primary ${danger ? 'btn-danger' : ''}" data-choice="1">${esc(okLabel)}</button></div></div>`;
    const close = value => {
      document.removeEventListener('keydown', onKey, true);
      wrap.classList.add('out');
      setTimeout(() => wrap.remove(), 200);
      resolve(value);
    };
    const onKey = ev => { if (ev.key === 'Escape') { ev.stopPropagation(); close(false); } };
    wrap.addEventListener('click', ev => {
      const choice = ev.target.closest('[data-choice]');
      if (choice) close(choice.dataset.choice === '1');
      else if (ev.target === wrap) close(false);
    });
    document.addEventListener('keydown', onKey, true);
    document.body.append(wrap);
    wrap.querySelector('[data-choice="1"]').focus();
  });
}

function toast(message) {
  const node = document.createElement('div');
  node.className = 'toast';
  node.textContent = message;
  document.getElementById('toasts').append(node);
  setTimeout(() => { node.classList.add('out'); setTimeout(() => node.remove(), 300); }, 2600);
}

function burst(anchor, count, celebrate) {
  if (!anchor || reducedMotion) return;
  const box = anchor.getBoundingClientRect();
  const styles = getComputedStyle(document.documentElement);
  const palette = celebrate ? [styles.getPropertyValue('--a1'), styles.getPropertyValue('--a2'), '#2ee6a6', '#ffffff'] : ['#ff4d6d', '#ff8aa0'];
  for (let k = 0; k < count; k++) {
    const spark = document.createElement('span');
    const angle = Math.random() * Math.PI * 2, distance = 50 + Math.random() * (celebrate ? 140 : 50);
    const color = palette[k % palette.length].trim();
    spark.className = 'spark';
    spark.style.cssText = `left:${box.left + Math.min(box.width, 160) / 2}px;top:${box.top + box.height / 2}px;background:${color};box-shadow:0 0 12px ${color};--dx:${Math.cos(angle) * distance}px;--dy:${Math.sin(angle) * distance}px;animation-delay:${Math.random() * 80}ms`;
    document.body.append(spark);
    setTimeout(() => spark.remove(), 1100);
  }
}

function animateRings() {
  requestAnimationFrame(() => requestAnimationFrame(() => {
    document.querySelectorAll('.animate-ring .ring-fill').forEach(circle => { circle.style.strokeDashoffset = circle.dataset.target; });
  }));
}

function countUp(node, target) {
  if (!node) return;
  if (reducedMotion) { node.firstChild.textContent = target; return; }
  const start = performance.now();
  const step = now => {
    const t = Math.min(1, (now - start) / 1400);
    node.firstChild.textContent = Math.round(target * (1 - Math.pow(1 - t, 3)));
    if (t < 1) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}

// ---------- views ----------

function examCard(e) {
  const tries = state.attempts.filter(a => a.kind === 'exam' && a.examIdx === e);
  const best = tries.length ? Math.max(...tries.map(a => a.score)) : null;
  const last = tries.at(-1);
  const s = state.sessions[`exam-${e}`];
  const answered = s ? s.answers.filter(a => a.trim()).length : 0;
  const status = s
    ? `<div class="resume-line"><span class="live-dot"></span>In progress · ${answered}/10 · ${s.mode === 'study' ? 'Study' : 'Mock'} · ${fmtTime(s.elapsedMs)}</div><div class="bar thin"><i style="width:${answered * 10}%"></i></div>`
    : `<div class="muted small">${tries.length ? `${tries.length} attempt${tries.length > 1 ? 's' : ''} · last ${last.score}%` : 'Not attempted yet'}</div>`;
  const actions = s
    ? `<button class="btn btn-primary" onclick="startExam(${e})">Resume →</button><button class="btn btn-ghost" onclick="restartExam(${e})">Restart</button>`
    : `<button class="btn btn-primary" onclick="startExam(${e})">Start exam</button>`;
  return `<article class="exam-card glass spot ${s ? 'glow-border' : ''}">
    <div class="exam-top"><span class="exam-num">0${e + 1}</span><div class="mini-ring animate-ring" title="Best score">${ring(best, 58, 5)}<span>${best == null ? '—' : best}</span></div></div>
    <h3>Exam ${e + 1}</h3>
    <p class="muted">${examTitles[e]} · 10 questions · 100 pts</p>
    ${status}
    <div class="row">${actions}<a class="btn btn-ghost" href="#/key/${e}">Answer key</a></div>
  </article>`;
}

function renderHome() {
  activeSessionId = null;
  const history = questionHistory();
  const mastery = topicMastery(history);
  const attempts = state.attempts;
  const best = attempts.length ? Math.max(...attempts.map(a => a.score)) : null;
  const recent = attempts.slice(-5);
  const average = recent.length ? Math.round(recent.reduce((sum, a) => sum + a.score, 0) / recent.length) : null;
  const mastered = Object.values(history).filter(r => r.last).length;
  const latestSession = Object.values(state.sessions).sort((a, b) => b.updatedAt - a.updatedAt)[0];
  const latestAnswered = latestSession ? latestSession.answers.filter(a => a.trim()).length : 0;
  const weakest = mastery.filter(m => m.pct != null).sort((a, b) => a.pct - b.pct)[0];
  const mode = state.settings.mode;

  appEl.innerHTML = `<div class="view">
    <section class="hero glass glow-border" style="--d:0">
      <div class="hero-orb"></div>
      <span class="chip">Final exam trainer · ${exams.length} exams · ${exams.length * 10} questions</span>
      <h1>Practice until<br>it's automatic.</h1>
      <p class="lead">${latestSession
        ? `You're mid-way through <b>${esc(latestSession.title)}</b> (${latestAnswered}/${latestSession.items.length} answered). Pick up exactly where you left off.`
        : weakest && weakest.pct < 100 ? `Your weakest topic right now is <b>${esc(weakest.name)}</b> at ${weakest.pct}%. A weak-spot drill will target it.` : 'Numerical questions, worked solutions and smart drills that focus on what you keep missing.'}</p>
      <div class="row">
        ${latestSession ? `<a class="btn btn-primary btn-lg" href="#/session/${latestSession.id}">Continue session →</a>` : `<button class="btn btn-primary btn-lg" onclick="startRandomExam()">Start practicing →</button>`}
        <button class="btn btn-lg" onclick="startDrill()">Weak-spot drill</button>
        <div class="seg glass" role="radiogroup" aria-label="Mode for new sessions">
          <button data-mode="study" class="${mode === 'study' ? 'active' : ''}" onclick="setMode('study')">Study</button>
          <button data-mode="exam" class="${mode === 'exam' ? 'active' : ''}" onclick="setMode('exam')">Mock exam</button>
        </div>
      </div>
      <p class="muted small" id="modeNote" style="margin:12px 0 0">${modeNote(mode)}</p>
    </section>

    <section class="stats" style="--d:1">
      <div class="stat glass spot"><b>${attempts.length}</b><span>Attempts</span></div>
      <div class="stat glass spot"><b>${best ?? '—'}${best != null ? '%' : ''}</b><span>Best score</span></div>
      <div class="stat glass spot"><b>${average ?? '—'}${average != null ? '%' : ''}</b><span>Avg · last 5</span></div>
      <div class="stat glass spot"><b>${mastered}<small style="font-size:16px">/${exams.length * 10}</small></b><span>Nailed · ${studyStreak()}-day streak</span></div>
    </section>

    <div class="section-title" style="--d:2"><h2>Exam library</h2><span class="muted small">Progress saves automatically. Leave any time.</span></div>
    <section class="grid" style="--d:3">${exams.map((_, e) => examCard(e)).join('')}</section>

    <section class="two-col" style="--d:4;margin-top:34px">
      <div class="glass panel">
        <div class="row between"><h2 style="margin:0;font-size:20px">Topic mastery</h2><button class="btn btn-sm" onclick="startDrill()">Drill weakest</button></div>
        <div style="margin-top:12px">${mastery.map(m => `<div class="mastery-row"><span>${esc(m.name)}</span><div class="bar"><i class="${m.pct != null && m.pct < 60 ? 'weak' : ''}" style="width:${m.pct ?? 0}%"></i></div><span class="pct">${m.pct == null ? '—' : m.pct + '%'}</span></div>`).join('')}</div>
      </div>
      <div class="glass panel">
        <div class="row between"><h2 style="margin:0;font-size:20px">Attempt history</h2><span class="muted small">${attempts.length} saved</span></div>
        <div class="history-list" style="margin-top:14px">${attempts.length ? attempts.slice().reverse().map(a => `
          <div class="history-item" onclick="location.hash='#/results/${a.id}'" role="link" tabindex="0" onkeydown="if(event.key==='Enter')this.click()">
            <span class="score-pill ${scoreClass(a.score)}">${a.score}%</span>
            <span><b>${esc(a.title.split(' · ')[0])}</b><br><span class="muted small">${a.mode === 'study' ? 'Study' : 'Mock'} · ${fmtDate(a.finishedAt)}${a.durationMs ? ' · ' + fmtTime(a.durationMs) : ''}</span></span>
            <button class="icon-btn" title="Delete attempt" aria-label="Delete attempt" onclick="deleteAttempt('${a.id}', event)">✕</button>
          </div>`).join('') : '<div class="empty">No completed attempts yet. Your first one will show up here.</div>'}</div>
      </div>
    </section>

    <section class="glass panel" style="--d:5;margin-top:18px">
      <div class="row between">
        <div><b>Your data</b><div class="muted small">Stored in this browser's ${storageLabel}, mirrored to a local backup, and available offline.</div></div>
        <div class="row"><button class="btn btn-sm" onclick="exportData()">Export backup</button><button class="btn btn-sm" onclick="importData()">Import backup</button><button class="btn btn-sm btn-ghost" onclick="resetData()">Erase all</button></div>
      </div>
    </section>
  </div>`;
  animateRings();
}

function feedbackHtml(item, answer) {
  const t = question(item);
  const right = isCorrect(item, answer);
  return `<div class="feedback ${right ? 'is-right' : 'is-wrong'}">
    <div class="verdict">${right ? '✓ Correct · full marks' : '✗ Not quite · 0 marks'}</div>
    <p><b>Answer:</b> <span class="key-answer">${fmt(t[2])}</span>${t[5] === 'dense' ? ` weights · ${t[6]} including biases (both accepted)` : ''}</p>
    <p><b>Worked solution:</b> ${esc(t[3])}</p>
    <p class="muted"><b>Common trap:</b> ${esc(t[4])}</p>
  </div>`;
}

function updateSessionUi(s) {
  const answered = s.answers.filter(a => a.trim()).length;
  const n = s.items.length;
  const fill = document.getElementById('progressFill');
  if (!fill) return;
  fill.style.width = `${answered / n * 100}%`;
  document.getElementById('answeredCount').textContent = `${answered}/${n} answered`;
  document.querySelectorAll('.qdot').forEach((dot, k) => {
    const studied = s.mode === 'study' && s.checked[k];
    dot.className = 'qdot' + (k === s.current ? ' current' : '') + (s.flagged[k] ? ' flagged' : '')
      + (studied ? (isCorrect(s.items[k], s.answers[k]) ? ' right' : ' wrong') : s.answers[k].trim() ? ' answered' : '');
  });
}

function renderSession(id) {
  const s = state.sessions[id];
  if (!s) { toast('That session is already finished.'); location.hash = '#/'; return; }
  activeSessionId = id;
  lastTick = performance.now();
  const i = s.current, n = s.items.length, item = s.items[i], t = question(item);
  const locked = s.mode === 'study' && s.checked[i];
  const points = Math.round(100 / n * 10) / 10;
  appEl.innerHTML = `<div class="view session">
    <div class="glass toolbar" style="--d:0">
      <a class="btn btn-ghost" href="#/">← Library</a>
      <div class="toolbar-title"><span class="eyebrow">${s.mode === 'study' ? 'Study mode' : 'Mock exam'} · autosaved</span><b>${esc(s.title)}</b></div>
      <div class="toolbar-meta"><span class="pill" id="timer">⏱ ${fmtTime(s.elapsedMs)}</span><span class="pill" id="answeredCount"></span></div>
    </div>
    <div class="bar" style="--d:1"><i id="progressFill"></i></div>
    <nav class="qnav" style="--d:1" aria-label="Questions">${s.items.map((_, k) => `<button class="qdot" onclick="goQuestion(${k})" aria-label="Question ${k + 1}">${k + 1}</button>`).join('')}</nav>
    <article class="glass question-card glow-border" style="--d:2">
      <div class="q-head">
        <span class="chip">${esc(t[0])}</span>
        <span class="muted">Question ${i + 1} of ${n} · ${points} pts${s.kind === 'drill' ? ` · from Exam ${item[0] + 1}` : ''}</span>
        <button class="btn btn-sm ${s.flagged[i] ? 'on' : ''}" onclick="toggleFlag()">⚑ ${s.flagged[i] ? 'Flagged' : 'Flag'}</button>
      </div>
      <p class="question">${esc(t[1])}</p>
      <form class="answer-row" onsubmit="event.preventDefault();submitAnswer()">
        <input id="answerInput" class="field" autocomplete="off" inputmode="decimal" aria-label="Your numerical answer" placeholder="e.g. 0.971, 5, 13/3" value="${esc(s.answers[i])}" ${locked ? 'disabled' : ''} oninput="recordAnswer(this.value)">
        <button class="btn btn-primary btn-lg" ${locked ? 'disabled' : ''}>${s.mode === 'study' ? 'Check answer' : i < n - 1 ? 'Save & next →' : 'Save answer'}</button>
        ${s.mode === 'study' && !locked ? '<button type="button" class="btn btn-lg btn-ghost" onclick="toggleHint()">Hint</button>' : ''}
      </form>
      <div id="hint">${hintOpen && !locked ? `<div class="hint"><b>Hint:</b> ${esc(t[4])}</div>` : ''}</div>
      ${locked ? feedbackHtml(item, s.answers[i]) : ''}
    </article>
    <div class="session-foot" style="--d:3">
      <div class="row"><button class="btn" onclick="goQuestion(${i - 1})" ${i === 0 ? 'disabled' : ''}>← Prev</button><button class="btn" onclick="goQuestion(${i + 1})" ${i === n - 1 ? 'disabled' : ''}>Next →</button></div>
      <span class="muted kbd-hint"><kbd>Enter</kbd> submit · <kbd>←</kbd><kbd>→</kbd> move · <kbd>F</kbd> flag</span>
      <button class="btn btn-primary" onclick="finishSession()">Finish & grade</button>
    </div>
  </div>`;
  updateSessionUi(s);
  const input = document.getElementById('answerInput');
  if (!locked && matchMedia('(pointer: fine)').matches) input.focus({ preventScroll: true });
}

function renderResults(id) {
  activeSessionId = null;
  const a = state.attempts.find(x => x.id === id);
  if (!a) { location.hash = '#/'; return; }
  const n = a.items?.length || 10;
  const rightCount = a.results ? a.results.filter(Boolean).length : null;
  const missed = a.results ? a.results.filter(r => !r).length : 0;
  const message = a.score >= 90 ? 'Outstanding. Exam-ready.' : a.score >= 70 ? 'Solid work. Polish the misses.' : a.score >= 50 ? 'Getting there. Drill the gaps.' : 'Every miss is a lesson. Run it back.';
  const retake = a.kind === 'exam' ? `restartExam(${a.examIdx})` : `startDrill(${JSON.stringify(a.items)}, ${JSON.stringify(a.title)})`.replace(/"/g, '&quot;');
  appEl.innerHTML = `<div class="view">
    <section class="results-hero glass glow-border" style="--d:0">
      <div class="big-ring animate-ring">${ring(a.score, 190, 12)}<div class="score" id="scoreNum">0<small>%</small></div></div>
      <div>
        <span class="eyebrow">${a.mode === 'study' ? 'Study session' : 'Mock exam'} · ${fmtDate(a.finishedAt)}</span>
        <h1>${esc(a.title)}</h1>
        <p class="muted" style="font-size:18px;margin:0 0 20px">${message}${rightCount != null ? ` ${rightCount}/${n} correct` : ''}${a.durationMs ? ` in ${fmtTime(a.durationMs)}` : ''}.</p>
        <div class="row">
          <button class="btn btn-primary" onclick="${retake}">Retake</button>
          ${missed && a.items ? `<button class="btn" onclick="startMissedDrill('${a.id}')">Drill my ${missed} miss${missed > 1 ? 'es' : ''}</button>` : ''}
          <a class="btn" href="#/">Library</a>
          ${a.kind === 'exam' ? `<a class="btn btn-ghost" href="#/key/${a.examIdx}">Answer key</a>` : ''}
        </div>
      </div>
    </section>
    ${a.items ? a.items.map((item, k) => `<section class="review-card glass" style="--d:${Math.min(k + 1, 8)}">
      <h4>${k + 1}. ${esc(question(item)[0])} <span class="${a.results[k] ? 'tag-ok' : 'tag-bad'}">${a.results[k] ? 'Correct' : 'Missed'}</span>${a.kind === 'drill' ? `<span class="muted small">Exam ${item[0] + 1}</span>` : ''}</h4>
      <p>${esc(question(item)[1])}</p>
      <p>Your answer: <b class="key-answer">${esc(a.answers[k] || 'Blank')}</b></p>
      ${feedbackHtml(item, a.answers[k])}
    </section>`).join('') : '<section class="glass panel" style="--d:1"><p class="muted">This attempt came from the older version of the lab, so only the score was recorded.</p></section>'}
  </div>`;
  animateRings();
  countUp(document.getElementById('scoreNum'), a.score);
  if (a.score >= 70 && Date.now() - new Date(a.finishedAt).getTime() < 5000) setTimeout(() => burst(document.querySelector('.big-ring'), 46, true), 900);
}

function renderKey(e) {
  activeSessionId = null;
  if (!exams[e]) { location.hash = '#/'; return; }
  appEl.innerHTML = `<div class="view">
    <section class="glass panel glow-border" style="--d:0">
      <span class="eyebrow">Worked answer sheet</span>
      <h1 style="margin:6px 0">Exam ${e + 1} · ${examTitles[e]}</h1>
      <p class="muted">${e === 0 ? 'Corrections are independently derived, not an official instructor key. Q6 is ambiguous; Q8 accepts both conventions.' : 'AI-generated practice variation.'}</p>
      <div class="row"><a class="btn" href="#/">← Library</a><button class="btn btn-primary" onclick="startExam(${e})">${state.sessions[`exam-${e}`] ? 'Resume this exam' : 'Take this exam'}</button><button class="btn btn-ghost" onclick="print()">Print</button></div>
    </section>
    ${exams[e].map((t, j) => `<section class="key-card glass" style="--d:${Math.min(j + 1, 8)}">
      <h4 style="margin:0 0 8px">${j + 1}. ${esc(t[0])}</h4>
      <p>${esc(t[1])}</p>
      <p>Answer: <span class="key-answer">${fmt(t[2])}</span>${t[5] === 'dense' ? ` weights · ${t[6]} total parameters` : ''}</p>
      <p>${esc(t[3])}</p>
      <p class="muted">${esc(t[4])}</p>
    </section>`).join('')}
  </div>`;
}

function route() {
  const [view, arg] = location.hash.replace(/^#\/?/, '').split('/');
  if (activeSessionId && state.sessions[activeSessionId]) saveSession(state.sessions[activeSessionId], true);
  if (view !== 'session') hintOpen = false;
  if (view === 'session') renderSession(arg);
  else if (view === 'results') renderResults(arg);
  else if (view === 'key') renderKey(Number(arg));
  else renderHome();
  window.scrollTo({ top: 0, behavior: reducedMotion ? 'auto' : 'smooth' });
}

// ---------- ambient effects ----------

const sparks = (() => {
  const canvas = document.getElementById('sparks');
  const ctx = canvas.getContext('2d');
  let colors = ['255,46,77', '47,123,255'], width = 0, height = 0;
  const particles = [];
  const spawn = anywhere => ({
    x: Math.random() * width, y: anywhere ? Math.random() * height : height + 10,
    r: Math.random() * 1.8 + .4, vy: -(Math.random() * .35 + .08), vx: (Math.random() - .5) * .15,
    tone: Math.random() < .5 ? 0 : 1, phase: Math.random() * Math.PI * 2
  });
  function resize() {
    const dpr = Math.min(devicePixelRatio || 1, 2);
    width = innerWidth; height = innerHeight;
    canvas.width = width * dpr; canvas.height = height * dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }
  function frame() {
    if (!document.hidden) {
      ctx.clearRect(0, 0, width, height);
      for (const p of particles) {
        p.x += p.vx; p.y += p.vy; p.phase += .02;
        if (p.y < -10) Object.assign(p, spawn(false));
        const color = colors[p.tone];
        ctx.beginPath();
        ctx.fillStyle = `rgba(${color},${.35 + Math.sin(p.phase) * .25})`;
        ctx.shadowBlur = 12; ctx.shadowColor = `rgba(${color},.9)`;
        ctx.arc(p.x, p.y, p.r, 0, Math.PI * 2);
        ctx.fill();
      }
    }
    requestAnimationFrame(frame);
  }
  return {
    start() {
      if (reducedMotion) return;
      resize();
      addEventListener('resize', resize);
      for (let k = 0; k < (innerWidth < 700 ? 28 : 60); k++) particles.push(spawn(true));
      frame();
    },
    refreshColors() {
      const styles = getComputedStyle(document.documentElement);
      colors = [styles.getPropertyValue('--a1rgb').trim(), styles.getPropertyValue('--a2rgb').trim()];
    }
  };
})();

// session timer only runs while the session is on screen and the tab is visible
setInterval(() => {
  const s = currentSession();
  const now = performance.now();
  if (s && !document.hidden) {
    s.elapsedMs += Math.min(now - lastTick, 5000);
    const timer = document.getElementById('timer');
    if (timer) timer.textContent = `⏱ ${fmtTime(s.elapsedMs)}`;
    if (++tickCount % 5 === 0) saveSession(s);
  }
  lastTick = now;
}, 1000);

document.addEventListener('pointermove', ev => {
  const card = ev.target.closest?.('.spot');
  if (!card) return;
  const box = card.getBoundingClientRect();
  card.style.setProperty('--mx', `${ev.clientX - box.left}px`);
  card.style.setProperty('--my', `${ev.clientY - box.top}px`);
});

document.addEventListener('keydown', ev => {
  const s = currentSession();
  if (!s || document.querySelector('.modal-wrap') || ev.ctrlKey || ev.metaKey || ev.altKey) return;
  const typing = ev.target.matches?.('input, textarea');
  if (typing && ev.key === 'Escape') ev.target.blur();
  if (typing) return;
  if (ev.key === 'ArrowLeft') goQuestion(s.current - 1);
  else if (ev.key === 'ArrowRight') goQuestion(s.current + 1);
  else if (ev.key.toLowerCase() === 'f') toggleFlag();
});

document.addEventListener('visibilitychange', () => { if (document.hidden) flushAll(); else lastTick = performance.now(); });
addEventListener('pagehide', flushAll);
addEventListener('hashchange', route);
addEventListener('storage', ev => { if (ev.key === backupKey && ev.newValue && !activeSessionId) { try { mergeRecords(JSON.parse(ev.newValue)); sortAttempts(); route(); } catch {} } });
document.querySelectorAll('[data-theme-pick]').forEach(b => b.addEventListener('click', () => { setTheme(b.dataset.themePick); saveSettings(); }));

(async () => {
  await loadState();
  setTheme(state.settings.theme);
  sparks.start();
  route();
  if ('serviceWorker' in navigator && location.protocol.startsWith('http')) navigator.serviceWorker.register('/sw.js').catch(() => {});
})();
