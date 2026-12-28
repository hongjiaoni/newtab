// Account-scoped local diagnostics. No URLs, search terms or raw errors.
// Negative samples are excluded from latency. -1 is a failure, -2 a version conflict.
(function () {
  const byId = id => document.getElementById(id);
  const toggle = byId('syncToggle');
  const panel = byId('syncPanel');
  const action = byId('syncNow');
  const alert = byId('homeSyncAction');
  let uid;
  let ready;
  let started;
  let elapsed;
  let last;
  let pending;
  let conflict;
  let failure;
  let attempts;
  let failures;
  let slowTimer;

  let operation;
  const metricLabels = {
    zh: ['本机统计 · 最近 100 次','同步失败率','读取 P95','写入 P95','搜索就绪 P95','导出统计','清除记录'],
    en: ['On this device · Last 100','Sync failure rate','Read P95','Write P95','Search ready P95','Export metrics','Clear history'],
    fr: ['Sur cet appareil · 100 dernières mesures','Taux d’échec','Lecture P95','Écriture P95','Recherche P95','Exporter','Effacer'],
    es: ['En este dispositivo · Últimas 100','Tasa de fallos','Lectura P95','Escritura P95','Búsqueda P95','Exportar','Borrar'],
    ja: ['この端末 · 直近100件','同期失敗率','読込 P95','書込 P95','検索準備 P95','統計を保存','履歴を消去'],
    ko: ['이 기기 · 최근 100회','동기화 실패율','읽기 P95','쓰기 P95','검색 준비 P95','통계 저장','기록 지우기']
  };

  function samples() {
    try {
      const data = JSON.parse(localStorage.getItem('home_metrics_' + uid));
      if (Array.isArray(data?.sync) && Array.isArray(data.ready)) {
        return {
          sync: data.sync.slice(-100).filter(s => Array.isArray(s) && ['read','write'].includes(s[0])
            && Number.isSafeInteger(s[1]) && s[1] >= -2),
          ready: data.ready.slice(-100).filter(ms => Number.isSafeInteger(ms) && ms >= 0)
        };
      }
    } catch {}
    return {sync:[], ready:[]};
  }

  function sample(type, value) {
    if (!uid || !type || !Number.isFinite(value)) return;
    const data = samples();
    const list = type === 'ready' ? data.ready : data.sync;
    list.push(type === 'ready' ? value : [type, value]);
    if (list.length > 100) list.shift();
    try { localStorage.setItem('home_metrics_' + uid, JSON.stringify(data)); } catch {}
  }

  function distribution(values) {
    const sorted = values.filter(n => n >= 0).sort((a,b) => a - b);
    const percentile = q => sorted[Math.ceil(sorted.length * q) - 1] ?? null;
    return {count: sorted.length, p50Ms: percentile(.5), p95Ms: percentile(.95)};
  }

  function metrics() {
    const {sync, ready} = samples();
    const latency = type => distribution(sync.filter(s => s[0] === type).map(s => s[1]));
    const failed = sync.filter(s => s[1] === -1).length;
    const conflicts = sync.filter(s => s[1] === -2).length;
    return {attempts:sync.length, failed, conflicts, read:latency('read'), write:latency('write'), searchReady:distribution(ready)};
  }

  function renderMetrics() {
    const labels = metricLabels[window.i18n.currentLocale] || metricLabels.en;
    ['diagnosticsTitle','diagnosticsRate','diagnosticsRead','diagnosticsWrite','diagnosticsReady','downloadMetrics','clearMetrics']
      .forEach((id, i) => { byId(id).textContent = labels[i]; });
    if (!byId('syncDiagnostics').open) return;
    const data = metrics();
    byId('syncRate').textContent = data.attempts ? (100 * data.failed / data.attempts).toFixed(1) + '% (' + data.attempts + ')' : '—';
    const conflictLabels = {zh:'版本冲突',en:'Conflicts',fr:'Conflits',es:'Conflictos',ja:'競合',ko:'충돌'};
    byId('syncConflictsLabel').textContent = conflictLabels[window.i18n.currentLocale] || conflictLabels.en;
    byId('syncConflicts').textContent = String(data.conflicts);
    const show = stat => stat.count ? stat.p95Ms + ' ms (' + stat.count + ')' : '—';
    byId('syncReadP95').textContent = show(data.read);
    byId('syncWriteP95').textContent = show(data.write);
    byId('readyP95').textContent = show(data.searchReady);
  }
  byId('syncDiagnostics').addEventListener('toggle', renderMetrics);
  byId('downloadMetrics').onclick = () => {
    if (!uid) return;
    const a = document.createElement('a');
    a.download = 'newtab-metrics.json';
    a.href = URL.createObjectURL(new Blob([JSON.stringify(metrics(), null, 2)], {type:'application/json'}));
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 30000);
  };
  byId('clearMetrics').onclick = () => {
    try { localStorage.removeItem('home_metrics_' + uid); } catch {}
    renderMetrics();
  };

  function statusKey() {
    if (failure === 'localSaveFailed') return failure;
    if (!navigator.onLine) return pending ? 'syncOfflinePending' : 'syncOffline';
    if (started != null) return 'syncChecking';
    if (failure) return failure;
    if (pending) return 'syncPending';
    if (conflict) return 'syncConflict';
    return last ? 'syncDone' : 'syncWaiting';
  }

  function render() {
    toggle.hidden = !uid;
    alert.hidden = true;
    if (!uid) return;
    const key = statusKey();
    const text = window.i18n.t(key);
    toggle.dataset.state = key;
    toggle.title = window.i18n.t('syncTitle') + ' · ' + text;
    toggle.setAttribute('aria-label', toggle.title);
    const localError = failure === 'localSaveFailed';
    const disabled = started != null || (!localError && !navigator.onLine && (pending || !conflict));
    const label = localError ? 'syncCheck' : pending ? 'syncRetry' : conflict ? 'syncRestore' : 'syncCheck';
    if (conflict || failure || (pending && !navigator.onLine)) {
      alert.hidden = false;
      alert.textContent = window.i18n.t(!navigator.onLine && pending ? key : label);
      alert.title = text;
      alert.disabled = disabled;
    }
    if (panel.hidden) return;
    renderMetrics();
    for (const id of ['syncTitle', 'syncTimeLabel', 'syncDurationLabel', 'startupLabel', 'syncFailuresLabel']) {
      byId(id).textContent = window.i18n.t(id);
    }
    byId('syncMessage').textContent = text;
    byId('syncTime').textContent = last ? new Date(last).toLocaleString(window.i18n.currentLocale, {
      month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit'
    }) : '—';
    byId('syncDuration').textContent = elapsed == null ? '—' : elapsed + ' ms';
    byId('startupTime').textContent = ready == null ? '—' : ready + ' ms';
    byId('syncFailures').textContent = failures + ' / ' + attempts;
    action.disabled = disabled;
    action.textContent = window.i18n.t(label);
  }

  function close() {
    panel.hidden = true;
    toggle.setAttribute('aria-expanded', 'false');
  }
  toggle.addEventListener('click', event => {
    if (!panel.hidden) return close();
    window.closeSettingsLayers?.();
    panel.hidden = false;
    toggle.setAttribute('aria-expanded', 'true');
    render();
    if (event.detail === 0) (action.disabled ? panel : action).focus();
  });
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && !panel.hidden) {
      close();
      toggle.focus();
      event.stopPropagation();
    }
  }, true);
  const outside = e => {
    if (!panel.hidden && !panel.contains(e.target) && !toggle.contains(e.target)) close();
  };
  document.addEventListener('click', outside, true);
  document.addEventListener('focusin', outside);
  window.addEventListener('storage', event => {
    if (!uid || event.key !== 'home_checked_' + uid || !event.newValue) return;
    last = Number(event.newValue) || last;
    if (failure !== 'localSaveFailed') failure = null;
    render();
  });
  window.addEventListener('online', render);
  window.addEventListener('offline', render);

  function finish() {
    clearTimeout(slowTimer);
    if (started != null) elapsed = Math.round(performance.now() - started);
    started = null;
  }

  window.HomeStatus = {
    render,
    close,
    needsLocalSave: () => failure === 'localSaveFailed',
    savedLocally() {
      if (failure === 'localSaveFailed') failure = null;
    },
    searchReady() {
      ready = Math.round(performance.now());
      performance.mark?.('newtab.searchReady');
    },
    connect(account) {
      close();
      finish();
      uid = account;
      byId('syncDiagnostics').open = false;
      sample('ready', ready);
      elapsed = failure = null;
      failures = attempts = last = 0;
      pending = conflict = false;
      if (uid) {
        try { last = Number(localStorage.getItem('home_checked_' + uid)) || 0; } catch {}
      }
      render();
    },
    record(record) {
      pending = !!record?.pendingId;
      conflict = !!record?.conflict;
      render();
    },
    start(type = 'read') {
      operation = type;
      started = performance.now();
      // Fast background checks should never flash the icon.
      if (!panel.hidden) render();
      else slowTimer = setTimeout(render, 350);
    },
    success(result = 'ok') {
      const measured = started != null;
      finish();
      if (measured) sample(operation, result === 'conflict' ? -2 : elapsed);
      attempts++;
      if (failure !== 'localSaveFailed') failure = null;
      if (result !== 'conflict') {
        last = Date.now();
        try { localStorage.setItem('home_checked_' + uid, String(last)); } catch {}
      }
      render();
    },
    failure(key) {
      if (started != null && key !== 'localSaveFailed') sample(operation, -1);
      finish();
      failure = key;
      attempts++;
      failures++;
      render();
    },
    cancel() {
      clearTimeout(slowTimer);
      started = null;
      render();
    }
  };
})();
