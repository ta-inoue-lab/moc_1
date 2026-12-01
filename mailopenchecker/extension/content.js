(function() {
  'use strict';

  const LIMITS = {
    MAX_SUBJECT_LENGTH: 500,
    MAX_EMAIL_LENGTH: 254,
    MAX_LINKS: 100,
    MAX_URL_LENGTH: 2048,
    MAX_BODY_BYTES: 262144
  };

  const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;
  const STRICT_EMAIL_RE = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;

  function parseEmailFromText(text) {
    if (typeof text !== 'string') return '';
    const m = EMAIL_RE.exec(text.trim());
    return m ? m[0] : '';
  }

  function isValidEmail(email) {
    return (
      typeof email === 'string' &&
      email.length > 0 &&
      email.length <= LIMITS.MAX_EMAIL_LENGTH &&
      !/[\x00-\x1f\x7f]/.test(email) &&
      STRICT_EMAIL_RE.test(email)
    );
  }

  function isTrackingUrl(rawUrl, workersBaseUrl) {
    if (!workersBaseUrl || typeof rawUrl !== 'string') return false;
    const prefix = workersBaseUrl.replace(/\/+$/, '').toLowerCase();
    const lower = rawUrl.toLowerCase();
    return lower.startsWith(prefix + '/o/') || lower.startsWith(prefix + '/c/');
  }

  function validateTrackableHref(rawHref, workersBaseUrl) {
    if (typeof rawHref !== 'string') return { skip: true };
    const trimmed = rawHref.trim();
    if (!trimmed) return { skip: true };

    const lower = trimmed.toLowerCase();
    if (
      lower.startsWith('mailto:') ||
      lower.startsWith('tel:') ||
      lower.startsWith('#') ||
      lower.startsWith('javascript:') ||
      lower.startsWith('data:') ||
      lower.startsWith('blob:')
    ) {
      return { skip: true };
    }

    if (!/^https?:\/\//i.test(trimmed)) {
      return { skip: true };
    }

    if (isTrackingUrl(trimmed, workersBaseUrl)) {
      return { skip: true };
    }

    if (/[\x00-\x1f\x7f]/.test(trimmed)) {
      return { error: 'リンクURLに不正な制御文字が含まれています' };
    }

    if (trimmed.length > LIMITS.MAX_URL_LENGTH) {
      return { error: `リンクURLが上限(${LIMITS.MAX_URL_LENGTH}文字)を超えています: ${trimmed.slice(0, 60)}...` };
    }

    let parsed;
    try {
      parsed = new URL(trimmed);
    } catch {
      return { error: `リンクURLの形式が不正です: ${trimmed.slice(0, 60)}` };
    }

    if (parsed.username !== '' || parsed.password !== '') {
      return { error: 'ユーザー名またはパスワードを含むURLは計測送信できません' };
    }

    return { skip: false, url: trimmed };
  }

  function extractUrlsFromBodyElement(bodyEl, workersBaseUrl) {
    const anchors = Array.from(bodyEl.querySelectorAll('a[href]'));
    const uniqueUrls = [];
    const seen = new Set();
    const anchorRefs = [];

    for (const a of anchors) {
      const rawHref = a.getAttribute('href');
      const check = validateTrackableHref(rawHref, workersBaseUrl);
      if (check.error) {
        return { ok: false, error: check.error };
      }
      if (check.skip) continue;

      if (!seen.has(check.url)) {
        seen.add(check.url);
        uniqueUrls.push(check.url);
      }
      anchorRefs.push({ element: a, originalUrl: check.url });
    }

    if (uniqueUrls.length > LIMITS.MAX_LINKS) {
      return { ok: false, error: `リンク数が上限(${LIMITS.MAX_LINKS}件)を超えています` };
    }

    return { ok: true, uniqueUrls, anchorRefs };
  }

  function applyTrackingToBodyElement(bodyEl, anchorRefs, linkMap, openUrl, doc) {
    const ownerDoc = doc || bodyEl.ownerDocument || document;
    for (const ref of anchorRefs) {
      const trackingUrl = linkMap.get(ref.originalUrl);
      if (trackingUrl && ref.element && ref.element.isConnected !== false) {
        ref.element.setAttribute('href', trackingUrl);
      }
    }

    // Remove any stale tracking pixel from a previous failed attempt in same body
    const existingPixels = bodyEl.querySelectorAll('img[data-moc-pixel="1"]');
    for (const p of existingPixels) {
      p.remove();
    }

    const img = ownerDoc.createElement('img');
    img.setAttribute('src', openUrl);
    img.setAttribute('alt', '');
    img.setAttribute('width', '1');
    img.setAttribute('height', '1');
    img.setAttribute('border', '0');
    img.setAttribute('data-moc-pixel', '1');
    img.style.cssText = 'width:1px;height:1px;border:0;margin:0;padding:0;display:inline-block;';
    bodyEl.appendChild(img);
    return img;
  }

  async function sha256Hex(text) {
    const data = new TextEncoder().encode(text);
    const digest = await crypto.subtle.digest('SHA-256', data);
    return Array.from(new Uint8Array(digest))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  }

  // --- Gmail DOM inspection helpers ---

  function isElementVisible(el) {
    if (!el) return false;
    const style = window.getComputedStyle(el);
    return style.display !== 'none' && style.visibility !== 'hidden' && el.offsetParent !== null;
  }

  function findComposeRootFromSendButton(sendBtn) {
    let cur = sendBtn;
    while (cur && cur !== document.body) {
      if (
        cur.querySelector('div[role="textbox"][contenteditable="true"]') &&
        (cur.getAttribute('role') === 'dialog' || cur.classList.contains('M9') || cur.classList.contains('AD') || cur.querySelector('form'))
      ) {
        return cur;
      }
      cur = cur.parentElement;
    }
    return null;
  }

  function findSendButtonInRoot(composeRoot) {
    const buttons = composeRoot.querySelectorAll('[role="button"]');
    for (const btn of buttons) {
      const tooltip = (btn.getAttribute('data-tooltip') || '').trim();
      const label = (btn.getAttribute('aria-label') || '').trim();
      const text = (btn.textContent || '').trim();
      if (
        /^(送信|Send)(\s|\(|$)/.test(text) ||
        /^(送信|Send)(\s|\(|$)/.test(tooltip) ||
        /^(送信|Send)(\s|\(|$)/.test(label)
      ) {
        if (tooltip.includes('オプション') || label.includes('options') || label.includes('オプション')) {
          continue;
        }
        return btn;
      }
    }
    return null;
  }

  function extractEmailsFromContainer(container) {
    if (!container) return [];
    const results = [];
    const seen = new Set();

    // Chips with email / data-hovercard-id
    const chips = container.querySelectorAll('[email], [data-hovercard-id]');
    for (const chip of chips) {
      const raw = chip.getAttribute('email') || chip.getAttribute('data-hovercard-id') || chip.textContent || '';
      const email = parseEmailFromText(raw);
      if (email && !seen.has(email.toLowerCase())) {
        seen.add(email.toLowerCase());
        results.push(email);
      }
    }

    // Raw text inputs / textareas inside container
    const inputs = container.querySelectorAll('input, textarea');
    for (const inp of inputs) {
      const val = (inp.value || '').trim();
      if (!val) continue;
      for (const part of val.split(/[,;\s]+/)) {
        const email = parseEmailFromText(part);
        if (email && !seen.has(email.toLowerCase())) {
          seen.add(email.toLowerCase());
          results.push(email);
        }
      }
    }

    return results;
  }

  function inspectComposeContext(composeRoot) {
    // 1. Check reply / forward / non-new compose
    if (composeRoot.closest('.h7, .adn, .kv, .kQ')) {
      return { eligible: false, reason: '返信・転送は初版の対象外です' };
    }
    const replySwitcher = composeRoot.querySelector(
      '[aria-label*="返信タイプ"], [aria-label*="Type of response"], [data-tooltip*="返信タイプ"], [data-tooltip*="Type of response"]'
    );
    if (replySwitcher) {
      return { eligible: false, reason: '返信・転送は初版の対象外です' };
    }

    const subjectInput = composeRoot.querySelector('input[name="subjectbox"]');
    if (!subjectInput || !isElementVisible(subjectInput)) {
      return { eligible: false, reason: '新規作成画面のみ計測対象です' };
    }

    // 2. Check plain text mode
    const isHtmlInput = composeRoot.querySelector('input[name="ishtml"]');
    if (isHtmlInput && isHtmlInput.value === '0') {
      return { eligible: false, reason: 'プレーンテキスト形式は対象外です' };
    }
    const plainChecked = composeRoot.querySelector(
      '[role="menuitemcheckbox"][aria-checked="true"][aria-label*="プレーン"], [role="menuitemcheckbox"][aria-checked="true"][aria-label*="Plain text"]'
    );
    if (plainChecked) {
      return { eligible: false, reason: 'プレーンテキスト形式は対象外です' };
    }

    // 3. Check body editor
    const bodyEl = composeRoot.querySelector('div[role="textbox"][contenteditable="true"]');
    if (!bodyEl) {
      return { eligible: false, reason: '本文エディタが見つかりません' };
    }

    const findRecipientContainer = (fieldName, labelPrefixes) => {
      const byName = composeRoot.querySelector(`div[name="${fieldName}"], td[name="${fieldName}"], [data-name="${fieldName}"]`);
      if (byName) return byName;
      const ta = composeRoot.querySelector(`textarea[name="${fieldName}"]`);
      if (ta) {
        const row = ta.closest('tr, .aoD, .bzf');
        if (row) return row;
      }
      for (const prefix of labelPrefixes) {
        const el = composeRoot.querySelector(`[aria-label^="${prefix}"]`);
        if (el) {
          const row = el.closest('tr, .aoD, .bzf, [role="region"]');
          if (row) return row;
          if (el.parentElement) return el.parentElement;
        }
      }
      return null;
    };

    // 4. Check Cc / Bcc
    const ccContainer = findRecipientContainer('cc', ['Cc', 'CC']);
    const bccContainer = findRecipientContainer('bcc', ['Bcc', 'BCC']);

    const ccEmails = extractEmailsFromContainer(ccContainer);
    const bccEmails = extractEmailsFromContainer(bccContainer);
    if (ccEmails.length > 0 || bccEmails.length > 0) {
      return { eligible: false, reason: 'Cc / Bcc を含むメールは初版の対象外です' };
    }

    // Also inspect hidden input[name="cc"] / input[name="bcc"] in Gmail compose form
    for (const hiddenCc of composeRoot.querySelectorAll('input[name="cc"], input[name="bcc"]')) {
      if ((hiddenCc.value || '').trim().length > 0) {
        return { eligible: false, reason: 'Cc / Bcc を含むメールは初版の対象外です' };
      }
    }

    // 5. Check To (must be exactly 1 recipient)
    const toContainer = findRecipientContainer('to', ['宛先', 'To']);
    let toEmails = extractEmailsFromContainer(toContainer);
    if (toEmails.length === 0) {
      for (const hiddenTo of composeRoot.querySelectorAll('input[name="to"]')) {
        const email = parseEmailFromText(hiddenTo.value || '');
        if (email) toEmails.push(email);
      }
    }

    if (toEmails.length === 0) {
      return { eligible: false, reason: '宛先（To）が未入力です' };
    }
    if (toEmails.length > 1) {
      return { eligible: false, reason: '複数宛先は初版の対象外です（To 1名のみ）' };
    }

    const recipientEmail = toEmails[0];
    if (!isValidEmail(recipientEmail)) {
      return { eligible: false, reason: '宛先メールアドレスの形式が不正です' };
    }

    // 6. Check Subject length
    const subject = subjectInput.value || '';
    if (subject.length > LIMITS.MAX_SUBJECT_LENGTH) {
      return { eligible: false, reason: `件名が上限(${LIMITS.MAX_SUBJECT_LENGTH}文字)を超えています` };
    }

    // 7. Extract selected From address (do NOT guess from unrelated page parts)
    let senderEmail = '';
    const fromInput = composeRoot.querySelector('input[name="from"]');
    if (fromInput && fromInput.value) {
      senderEmail = parseEmailFromText(fromInput.value);
    }
    if (!senderEmail) {
      const fromEl = composeRoot.querySelector('.az2, [aria-label*="送信元"], [aria-label*="From"]');
      if (fromEl) {
        senderEmail = parseEmailFromText(fromEl.textContent || fromEl.getAttribute('aria-label') || '');
      }
    }

    // 8. Attachment summary for change detection
    const attachmentEls = composeRoot.querySelectorAll('.dL, .vI, .aZo, [aria-label*="添付ファイル"], [aria-label*="Attachment"]');
    const attachmentsSig = Array.from(attachmentEls).map((el) => (el.textContent || '').trim()).join('|');

    return {
      eligible: true,
      subject,
      recipientEmail,
      senderEmail,
      bodyEl,
      subjectInput,
      attachmentsSig
    };
  }

  async function computeComposeHash(ctx, workersBaseUrl) {
    const urlRes = extractUrlsFromBodyElement(ctx.bodyEl, workersBaseUrl);
    const snapshot = JSON.stringify({
      sender: ctx.senderEmail,
      recipient: ctx.recipientEmail,
      subject: ctx.subject,
      bodyHtml: ctx.bodyEl.innerHTML,
      attachments: ctx.attachmentsSig,
      urls: urlRes.ok ? urlRes.uniqueUrls : []
    });
    return sha256Hex(snapshot);
  }

  function promptSenderConfirmationModal(info) {
    return new Promise((resolve) => {
      const backdrop = document.createElement('div');
      backdrop.className = 'moc-modal-backdrop';

      const modal = document.createElement('div');
      modal.className = 'moc-modal';

      const title = document.createElement('h3');
      title.textContent = '送信元メールアドレスの確認';
      modal.appendChild(title);

      const desc = document.createElement('p');
      desc.textContent = 'Gmail画面から送信元アドレスを自動取得できなかったため、計測データに記録する送信元アドレスを入力して確認してください。';
      modal.appendChild(desc);

      const box = document.createElement('div');
      box.className = 'moc-modal-info';
      const line1 = document.createElement('div');
      line1.textContent = `宛先 (To): ${info.recipientEmail}`;
      const line2 = document.createElement('div');
      line2.textContent = `件名: ${info.subject || '(件名なし)'}`;
      const line3 = document.createElement('div');
      line3.textContent = `計測対象リンク数: ${info.linkCount} 件`;
      box.appendChild(line1);
      box.appendChild(line2);
      box.appendChild(line3);
      modal.appendChild(box);

      const label = document.createElement('label');
      label.textContent = '送信元メールアドレス (From)';
      modal.appendChild(label);

      const input = document.createElement('input');
      input.type = 'email';
      input.placeholder = '例: info@example.jp';
      input.value = info.prefillSender || '';
      modal.appendChild(input);

      const errText = document.createElement('div');
      errText.style.cssText = 'color:#b91c1c;font-size:12px;margin-top:6px;min-height:16px;';
      modal.appendChild(errText);

      const actions = document.createElement('div');
      actions.className = 'moc-modal-actions';
      const cancelBtn = document.createElement('button');
      cancelBtn.type = 'button';
      cancelBtn.textContent = '中止';
      const okBtn = document.createElement('button');
      okBtn.type = 'button';
      okBtn.className = 'moc-primary';
      okBtn.textContent = '確認して計測送信';

      cancelBtn.addEventListener('click', () => {
        backdrop.remove();
        resolve(null);
      });
      okBtn.addEventListener('click', () => {
        const val = input.value.trim();
        if (!isValidEmail(val)) {
          errText.textContent = '有効なメールアドレスを入力してください。';
          return;
        }
        backdrop.remove();
        resolve(val);
      });

      actions.appendChild(cancelBtn);
      actions.appendChild(okBtn);
      modal.appendChild(actions);
      backdrop.appendChild(modal);
      document.body.appendChild(backdrop);
      input.focus();
    });
  }

  function waitForGmailSendToast(timeoutMs) {
    return new Promise((resolve) => {
      const start = Date.now();
      const checkToast = () => {
        const alerts = document.querySelectorAll('[role="alert"], .bAq, .vh');
        for (const a of alerts) {
          const txt = (a.textContent || '').trim();
          if (
            txt.includes('メッセージを送信しました') ||
            txt.includes('Message sent')
          ) {
            return true;
          }
        }
        return false;
      };

      if (checkToast()) {
        resolve(true);
        return;
      }

      const observer = new MutationObserver(() => {
        if (checkToast()) {
          clearTimeout(timer);
          observer.disconnect();
          resolve(true);
        }
      });
      observer.observe(document.body, { childList: true, subtree: true, characterData: true });

      const timer = setTimeout(() => {
        observer.disconnect();
        resolve(checkToast() && Date.now() - start <= timeoutMs + 500);
      }, timeoutMs);
    });
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function attachToComposeRoot(composeRoot, sendBtn) {
    if (composeRoot.querySelector('.moc-send-wrap')) return;

    const sendCell = sendBtn.parentElement;
    if (!sendCell) return;

    const wrap = document.createElement('span');
    wrap.className = 'moc-send-wrap';

    const trackBtn = document.createElement('button');
    trackBtn.type = 'button';
    trackBtn.className = 'moc-send-btn';
    trackBtn.textContent = '計測して送信';

    const statusBadge = document.createElement('span');
    statusBadge.className = 'moc-status-badge';
    statusBadge.textContent = '';

    wrap.appendChild(trackBtn);
    wrap.appendChild(statusBadge);
    sendCell.insertAdjacentElement('afterend', wrap);

    let inFlight = false;
    let allowProgrammaticSend = false;
    let rememberedConfirmedSender = '';

    // Prevent double-send via Ctrl+Enter or normal Send click while tracking flow is running
    const guardKeydown = (e) => {
      if (!inFlight) return;
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
      }
    };
    const guardSendClick = (e) => {
      if (!inFlight || allowProgrammaticSend) return;
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
    };

    composeRoot.addEventListener('keydown', guardKeydown, true);
    sendBtn.addEventListener('click', guardSendClick, true);

    const setStatus = (msg, kind) => {
      const nextClass = 'moc-status-badge' + (kind === 'err' ? ' moc-err' : kind === 'ok' ? ' moc-ok' : '');
      if (statusBadge.textContent !== msg) statusBadge.textContent = msg;
      if (statusBadge.title !== msg) statusBadge.title = msg;
      if (statusBadge.className !== nextClass) statusBadge.className = nextClass;
    };

    const refreshEligibility = () => {
      if (inFlight) return;
      if (!composeRoot.isConnected) {
        composeObserver.disconnect();
        return;
      }
      try {
        const ctx = inspectComposeContext(composeRoot);
        const nextDisabled = !ctx.eligible;
        if (trackBtn.disabled !== nextDisabled) {
          trackBtn.disabled = nextDisabled;
        }
        setStatus(ctx.eligible ? '開封・クリック計測可 (To 1名)' : ctx.reason, '');
      } catch (err) {
        console.warn('[moc] refreshEligibility error', err);
      }
    };

    let eligibilityTimer = null;
    const scheduleEligibilityRefresh = () => {
      if (eligibilityTimer !== null) return;
      eligibilityTimer = setTimeout(() => {
        eligibilityTimer = null;
        refreshEligibility();
      }, 200);
    };

    // Observe compose edits (ignoring mutations inside our own .moc-send-wrap UI)
    const composeObserver = new MutationObserver((mutations) => {
      const hasExternalMutation = mutations.some((m) => !wrap.contains(m.target));
      if (hasExternalMutation) {
        scheduleEligibilityRefresh();
      }
    });
    composeObserver.observe(composeRoot, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['aria-checked', 'value', 'style', 'class']
    });
    composeRoot.addEventListener('input', scheduleEligibilityRefresh);
    refreshEligibility();

    trackBtn.addEventListener('click', async () => {
      if (inFlight) return;

      const pubRes = await chrome.runtime.sendMessage({ type: 'GET_PUBLIC_STATUS' });
      if (!pubRes || !pubRes.ok || !pubRes.data || !pubRes.data.configured) {
        setStatus('拡張機能の設定（GAS URL・キー）を完了してください', 'err');
        return;
      }
      const workersBaseUrl = pubRes.data.workers_base_url || '';

      const ctx = inspectComposeContext(composeRoot);
      if (!ctx.eligible) {
        setStatus(ctx.reason, 'err');
        return;
      }

      const urlExtract = extractUrlsFromBodyElement(ctx.bodyEl, workersBaseUrl);
      if (!urlExtract.ok) {
        setStatus(urlExtract.error, 'err');
        return;
      }

      const bodyBytes = new TextEncoder().encode(ctx.bodyEl.innerHTML).length;
      if (bodyBytes > LIMITS.MAX_BODY_BYTES) {
        setStatus('本文サイズが上限(256KB)を超えています', 'err');
        return;
      }

      // If From address was not reliably obtained from Gmail DOM, ask user explicitly
      let senderEmail = ctx.senderEmail;
      if (!senderEmail) {
        senderEmail = await promptSenderConfirmationModal({
          recipientEmail: ctx.recipientEmail,
          subject: ctx.subject,
          linkCount: urlExtract.uniqueUrls.length,
          prefillSender: rememberedConfirmedSender
        });
        if (!senderEmail) {
          setStatus('送信を中止しました', '');
          return;
        }
        rememberedConfirmedSender = senderEmail;
      }
      ctx.senderEmail = senderEmail;

      inFlight = true;
      trackBtn.disabled = true;
      setStatus('計測情報を登録中...', '');

      let userEditedDuringFlow = false;
      const markUserEdited = () => { userEditedDuringFlow = true; };
      ctx.bodyEl.addEventListener('input', markUserEdited);
      ctx.subjectInput.addEventListener('input', markUserEdited);

      const requestId = crypto.randomUUID();
      let registeredMessageId = '';

      try {
        const initialHash = await computeComposeHash(ctx, workersBaseUrl);

        const regRes = await chrome.runtime.sendMessage({
          type: 'GAS_CALL',
          action: 'register_message',
          request_id: requestId,
          payload: {
            sender_email: senderEmail,
            recipient_email: ctx.recipientEmail,
            subject: ctx.subject,
            urls: urlExtract.uniqueUrls,
            preparation_hash: initialHash,
            body_bytes: bodyBytes
          }
        });

        if (!regRes || !regRes.ok) {
          setStatus('登録失敗: ' + (regRes ? regRes.message : '通信エラー') + '（通常送信は利用可）', 'err');
          return;
        }

        registeredMessageId = regRes.data.message_id;

        // Check for mid-flight edits before modifying DOM (Spec Section 4.2, T06)
        const afterCtx = inspectComposeContext(composeRoot);
        if (afterCtx.eligible) afterCtx.senderEmail = senderEmail;
        const currentHash = afterCtx.eligible ? await computeComposeHash(afterCtx, workersBaseUrl) : '';

        if (userEditedDuringFlow || !afterCtx.eligible || currentHash !== initialHash) {
          await chrome.runtime.sendMessage({
            type: 'GAS_CALL',
            action: 'cancel_message',
            request_id: crypto.randomUUID(),
            payload: { message_id: registeredMessageId, reason: '送信前の編集検知により中断' }
          });
          setStatus('登録中にメール内容が変更されたため送信を中断しました。再度押してください。', 'err');
          return;
        }

        // Apply link replacements & 1x1 pixel
        const linkMap = new Map();
        for (const item of (regRes.data.links || [])) {
          linkMap.set(item.destination_url, item.tracking_url);
        }

        applyTrackingToBodyElement(ctx.bodyEl, urlExtract.anchorRefs, linkMap, regRes.data.open_url, document);

        // Notify Gmail editor so draft saves changes
        ctx.bodyEl.dispatchEvent(new InputEvent('input', { bubbles: true }));
        ctx.bodyEl.dispatchEvent(new Event('change', { bubbles: true }));
        await sleep(450);

        // Verify injected elements remain in DOM
        const pixelPresent = Boolean(ctx.bodyEl.querySelector(`img[data-moc-pixel="1"][src="${CSS.escape(regRes.data.open_url)}"]`));
        if (!pixelPresent) {
          await chrome.runtime.sendMessage({
            type: 'GAS_CALL',
            action: 'cancel_message',
            request_id: crypto.randomUUID(),
            payload: { message_id: registeredMessageId, reason: '本文への計測画像反映を確認できず中断' }
          });
          setStatus('本文への計測画像反映を確認できませんでした。再度お試しください。', 'err');
          return;
        }

        setStatus('送信受付を記録中...', '');
        const reqRes = await chrome.runtime.sendMessage({
          type: 'GAS_CALL',
          action: 'mark_send_requested',
          request_id: requestId,
          payload: {
            message_id: registeredMessageId,
            preparation_hash: initialHash
          }
        });

        if (!reqRes || !reqRes.ok) {
          await chrome.runtime.sendMessage({
            type: 'GAS_CALL',
            action: 'cancel_message',
            request_id: crypto.randomUUID(),
            payload: { message_id: registeredMessageId, reason: '送信受付保存失敗' }
          });
          setStatus('送信受付記録に失敗しました: ' + (reqRes ? reqRes.message : '通信エラー'), 'err');
          return;
        }

        // Trigger Gmail's normal send ONCE (never auto-retry!)
        setStatus('Gmail送信を実行中...', '');
        const toastPromise = waitForGmailSendToast(12000);
        allowProgrammaticSend = true;
        try {
          sendBtn.click();
        } finally {
          allowProgrammaticSend = false;
        }

        const sentConfirmed = await toastPromise;
        if (sentConfirmed) {
          await chrome.runtime.sendMessage({
            type: 'GAS_CALL',
            action: 'confirm_sent',
            request_id: crypto.randomUUID(),
            payload: {
              message_id: registeredMessageId,
              confirmation_source: 'gmail_ui',
              confirmed_at: new Date().toISOString()
            }
          });
          setStatus('計測送信完了', 'ok');
        } else {
          await chrome.runtime.sendMessage({
            type: 'GAS_CALL',
            action: 'mark_unknown',
            request_id: crypto.randomUUID(),
            payload: {
              message_id: registeredMessageId,
              reason: 'Gmail送信完了通知を時間内に検知できませんでした'
            }
          });
          setStatus('送信結果未確認（ダッシュボードで確認可能）', 'err');
        }
      } catch (err) {
        if (registeredMessageId) {
          await chrome.runtime.sendMessage({
            type: 'GAS_CALL',
            action: 'mark_unknown',
            request_id: crypto.randomUUID(),
            payload: {
              message_id: registeredMessageId,
              reason: '拡張処理中の予期しないエラー'
            }
          }).catch(() => {});
        }
        setStatus('処理中にエラーが発生しました', 'err');
      } finally {
        ctx.bodyEl.removeEventListener('input', markUserEdited);
        ctx.subjectInput.removeEventListener('input', markUserEdited);
        inFlight = false;
        trackBtn.disabled = false;
        refreshEligibility();
      }
    });
  }

  function scanComposeWindows() {
    const candidates = document.querySelectorAll('[role="button"]');
    for (const btn of candidates) {
      const tooltip = (btn.getAttribute('data-tooltip') || '').trim();
      const label = (btn.getAttribute('aria-label') || '').trim();
      const text = (btn.textContent || '').trim();
      if (
        !(
          /^(送信|Send)(\s|\(|$)/.test(text) ||
          /^(送信|Send)(\s|\(|$)/.test(tooltip) ||
          /^(送信|Send)(\s|\(|$)/.test(label)
        )
      ) {
        continue;
      }
      if (tooltip.includes('オプション') || label.includes('options') || label.includes('オプション')) {
        continue;
      }
      const root = findComposeRootFromSendButton(btn);
      if (root) {
        attachToComposeRoot(root, btn);
      }
    }
  }

  // Test hook export for Node unit tests
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = {
      LIMITS,
      parseEmailFromText,
      isValidEmail,
      isTrackingUrl,
      validateTrackableHref,
      extractUrlsFromBodyElement,
      applyTrackingToBodyElement
    };
  }

  // Initialize Gmail observer only in browser DOM environment
  if (typeof window !== 'undefined' && typeof document !== 'undefined' && document.body && typeof chrome !== 'undefined' && chrome.runtime) {
    let scanScheduled = false;
    const safeScan = () => {
      try {
        scanComposeWindows();
      } catch (err) {
        console.warn('[moc] scanComposeWindows error', err);
      }
    };
    const scheduleScan = (mutations) => {
      if (Array.isArray(mutations)) {
        const hasNonExtensionMutation = mutations.some((m) => {
          const el = m.target && m.target.nodeType === 1 ? m.target : m.target && m.target.parentElement;
          return !el || (!el.closest('.moc-send-wrap') && !el.closest('.moc-modal-backdrop'));
        });
        if (!hasNonExtensionMutation) return;
      }
      if (scanScheduled) return;
      scanScheduled = true;
      setTimeout(() => {
        scanScheduled = false;
        safeScan();
      }, 250);
    };

    const observer = new MutationObserver(scheduleScan);
    observer.observe(document.body, { childList: true, subtree: true });
    safeScan();
  }
})();
