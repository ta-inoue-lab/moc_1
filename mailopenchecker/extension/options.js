(function() {
  'use strict';

  function el(id) {
    return document.getElementById(id);
  }

  function showResult(ok, message) {
    const box = el('resultBox');
    box.className = 'status-box ' + (ok ? 'status-ok' : 'status-err');
    box.textContent = message;
  }

  async function loadCurrentConfig() {
    try {
      const res = await chrome.runtime.sendMessage({ type: 'GET_OPTIONS_CONFIG' });
      if (!res || !res.ok) {
        showResult(false, '設定の読み込みに失敗しました。');
        return;
      }
      const d = res.data;
      el('gasUrlInput').value = d.gas_url || '';
      el('deviceIdText').textContent = d.device_id || '—';
      el('workersUrlText').textContent = d.workers_base_url || '未取得';
      el('keySavedHint').textContent = d.has_extension_key
        ? '拡張用キーはローカルストレージに保存済みです（変更時のみ再入力）。'
        : '拡張用キーが未設定です。入力して保存してください。';
      if (!d.has_extension_key) {
        el('extKeyInput').required = true;
      }
    } catch (err) {
      showResult(false, '拡張機能バックグラウンドと通信できませんでした。');
    }
  }

  el('settingsForm').addEventListener('submit', async function(e) {
    e.preventDefault();
    const saveBtn = el('saveBtn');
    saveBtn.disabled = true;
    showResult(true, 'GASへ接続確認中...');

    try {
      const res = await chrome.runtime.sendMessage({
        type: 'SAVE_AND_TEST_CONFIG',
        gas_url: el('gasUrlInput').value,
        extension_key: el('extKeyInput').value
      });

      if (!res || !res.ok) {
        showResult(false, '接続失敗: ' + (res ? res.message : '不明なエラー'));
        el('systemStatusText').textContent = '接続エラー';
        return;
      }

      const d = res.data;
      el('extKeyInput').value = '';
      el('extKeyInput').required = false;
      el('keySavedHint').textContent = '拡張用キーはローカルストレージに保存済みです（変更時のみ再入力）。';
      el('workersUrlText').textContent = d.workers_base_url || '未設定';
      el('apiVersionText').textContent = String(d.api_version || 1);

      if (d.system_status === 'ok') {
        el('systemStatusText').textContent = '正常 (シート準備完了)';
        showResult(true, '設定を保存し、GASおよびスプレッドシートとの接続を確認しました。');
      } else {
        const missing = Array.isArray(d.missing_properties) && d.missing_properties.length > 0
          ? '不足設定: ' + d.missing_properties.join(', ')
          : 'スプレッドシート初期化状態を確認してください';
        el('systemStatusText').textContent = '要設定 (' + missing + ')';
        showResult(false, '認証には成功しましたが、GAS側の設定が未完了です: ' + missing);
      }
    } catch (err) {
      showResult(false, '接続確認中にエラーが発生しました。');
    } finally {
      saveBtn.disabled = false;
    }
  });

  loadCurrentConfig();
})();
