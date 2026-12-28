// @vitest-environment node
import { describe, test, expect, afterEach } from 'vitest';
import { JSDOM } from 'jsdom';
import { readFileSync } from 'node:fs';

const source = file => readFileSync(new URL('../public/' + file, import.meta.url), 'utf8');
let page;
function setup() {
  page = new JSDOM(source('index.html'), { url: 'https://example.test/', runScripts: 'outside-only' });
  const { window } = page;
  window.i18n = { currentLocale: 'zh', t: key => key };
  window.eval(source('home-status.js'));
  const status = window.HomeStatus;
  const el = id => window.document.getElementById(id);
  const network = online => {
    Object.defineProperty(window.navigator, 'onLine', { configurable: true, value: online });
    window.dispatchEvent(new window.Event(online ? 'online' : 'offline'));
  };
  status.searchReady();
  status.connect('alice');
  return { status, el, window, network };
}

afterEach(() => page?.window.close());

describe('home sync feedback', () => {
  test('shows page timings, scopes last success to the signed-in account and hides for guests', () => {
    const { status, el, window } = setup();
    status.start();
    status.success();
    el('syncToggle').click();
    expect(el('syncMessage').textContent).toBe('syncDone');
    expect(el('startupTime').textContent).toMatch(/^\d+ ms$/);
    expect(el('syncDuration').textContent).toMatch(/^\d+ ms$/);
    expect(el('syncFailures').textContent).toBe('0 / 1');
    expect(window.localStorage.length).toBe(2);
    expect(window.localStorage.getItem('home_checked_alice')).toBeTruthy();
    status.connect('bob');
    el('syncToggle').click();
    expect(el('syncTime').textContent).toBe('—');
    expect(el('syncFailures').textContent).toBe('0 / 0');
    status.connect(null);
    expect(el('syncPanel').hidden).toBe(true);
    expect(el('syncToggle').hidden).toBe(true);
    expect(el('homeSyncAction').hidden).toBe(true);
  });

  test('bounds device history, excludes failures from P95 and clears only the current account', () => {
    const {status, el, window} = setup();
    let time = 0;
    window.performance.now = () => time;
    for (let i = 0; i <= 100; i++) {
      status.start('read');
      time += i;
      if (i === 100) status.failure('syncLoadFailed');
      else status.success();
    }
    el('syncToggle').click();
    el('syncDiagnostics').open = true;
    status.render();
    expect(el('syncRate').textContent).toBe('1.0% (100)');
    expect(el('syncReadP95').textContent).toBe('95 ms (99)');
    expect(el('syncWriteP95').textContent).toBe('—');
    status.connect('bob');
    el('clearMetrics').click();
    expect(window.localStorage.getItem('home_metrics_bob')).toBeNull();
    expect(JSON.parse(window.localStorage.getItem('home_metrics_alice')).sync).toHaveLength(100);
  });

  test('offline changes are visible before opening the panel and support retry on reconnect', () => {
    const { status, el, network } = setup();
    status.record({pendingId: 'edit'});
    expect(el('homeSyncAction').hidden).toBe(true);
    network(false);
    expect(el('homeSyncAction').hidden).toBe(false);
    expect(el('homeSyncAction').disabled).toBe(true);
    expect(el('syncToggle').dataset.state).toBe('syncOfflinePending');
    network(true);
    status.start();
    status.failure('syncSaveFailed');
    expect(el('homeSyncAction').textContent).toBe('syncRetry');
    expect(el('homeSyncAction').disabled).toBe(false);
    el('syncToggle').click();
    status.start();
    expect(el('syncNow').disabled).toBe(true);
    status.record({});
    status.success();
    expect(el('homeSyncAction').hidden).toBe(true);
    expect(el('syncFailures').textContent).toBe('1 / 2');
  });

  test('a version conflict keeps recovery visible after a successful fetch', () => {
    const { status, el, window } = setup();
    status.start();
    status.record({conflict: {sites: []}});
    status.success('conflict');
    expect(el('homeSyncAction').textContent).toBe('syncRestore');
    el('syncToggle').click();
    el('syncDiagnostics').open = true;
    status.render();
    expect(el('syncTime').textContent).toBe('—');
    expect(el('syncConflicts').textContent).toBe('1');
    expect(el('syncNow').textContent).toBe('syncRestore');
    expect(window.document.activeElement).toBe(el('syncNow'));
    window.document.dispatchEvent(new window.KeyboardEvent('keydown', {key: 'Escape'}));
    expect(window.document.activeElement).toBe(el('syncToggle'));
    expect(el('syncPanel').hidden).toBe(true);
  });

  test('an earlier cloud response cannot clear a failed local save', () => {
    const { status, el, network } = setup();
    status.start();
    status.failure('localSaveFailed');
    status.success();
    network(false);
    expect(status.needsLocalSave()).toBe(true);
    expect(el('homeSyncAction').disabled).toBe(false);
    status.savedLocally();
    status.record({pendingId: 'retry'});
    expect(el('syncToggle').dataset.state).toBe('syncOfflinePending');
  });
});
