/* payment-app.js — School Finance & Payment Module (Pesapal) */
(function () {
  'use strict';

  const FN = `${SUPABASE_URL}/functions/v1`;
  const FIN_IDLE_MS = 12 * 60 * 1000;
  const FIN_KEY = 'lba_finance_session';
  const PARENT_KEY = 'lba_parent_session';
  const IS_FINANCE = new URLSearchParams(location.search).get('mode') === 'finance';
  const URL_PARAMS = new URLSearchParams(location.search);
  const FROM_MAIN_PORTAL = URL_PARAMS.get('from') === 'portal';
  const FROM_ADMIN = URL_PARAMS.get('from') === 'admin';
  /** Add ?pay_debug=1 to payment.html for longer diagnostic toasts (checkoutRequestId, redirect host, phone). */
  const PAY_DEBUG = URL_PARAMS.get('pay_debug') === '1';

  let sb = null;
  let settings = {};
  let parentSession = null;
  let activeStudent = null;
  let parentChildren = [];
  let financeSession = null;
  let financeIdleTimer = null;
  let realtimeChannels = [];
  let charts = {};
  let parentLegacyMode = true;
  let pesapalConfigured = null;

  // ── Helpers ────────────────────────────────────────────────
  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function toast(msg, type, durationMs) {
    const w = document.getElementById('toastWrap');
    const t = document.createElement('div');
    t.className = 'toast ' + (type || '');
    t.textContent = msg;
    w.appendChild(t);
    setTimeout(() => t.remove(), durationMs ?? 4000);
  }

  /** Optional diagnostics when ?pay_debug=1 is set. */
  function showPayDiagnostics(flow, fields) {
    if (!PAY_DEBUG) return;
    const parts = [];
    if (fields.phone) parts.push(`Phone: ${fields.phone}`);
    if (fields.paymentId) parts.push(`Payment: ${fields.paymentId}`);
    if (fields.checkoutRequestId) parts.push(`CheckoutReq: ${fields.checkoutRequestId}`);
    if (fields.orderTrackingId) parts.push(`Pesapal: ${fields.orderTrackingId}`);
    if (fields.redirectUrl) {
      try {
        parts.push(`Redirect: ${new URL(fields.redirectUrl).host}`);
      } catch {
        parts.push(`Redirect: ${String(fields.redirectUrl).slice(0, 48)}…`);
      }
    }
    if (fields.responseCode != null && fields.responseCode !== '') {
      parts.push(`Daraja code: ${fields.responseCode}`);
    }
    if (fields.sandboxHint) parts.push(fields.sandboxHint);
    if (PAY_DEBUG && fields.redirectUrl) parts.push(fields.redirectUrl);
    const label = flow === 'pesapal'
      ? 'Pesapal checkout'
      : (flow === 'parent_mpesa' ? 'Parent M-Pesa STK' : 'Finance Daraja STK');
    const msg = `${label} — ${parts.join(' · ')}`;
    toast(msg, fields.warn ? 'warn' : 'success', PAY_DEBUG ? 12000 : 8000);
  }

  function fmtKes(n) {
    const v = Number(n) || 0;
    return 'KES ' + v.toLocaleString('en-KE');
  }

  function parseKes(s) {
    if (typeof s === 'number') return s;
    return Number(String(s).replace(/[^0-9.]/g, '')) || 0;
  }

  /** Kenya MSISDN → 2547XXXXXXXX / 2541XXXXXXXX (matches mpesa-stk-push). */
  function normalizeKenyaPhone(phone) {
    const digits = String(phone || '').replace(/\D/g, '');
    if (digits.startsWith('254')) return digits;
    if (digits.startsWith('0')) return `254${digits.slice(1)}`;
    if (digits.length === 9 && /^[17]/.test(digits)) return `254${digits}`;
    return digits;
  }

  function isValidKenyaPhone(normalized) {
    return /^254[17]\d{8}$/.test(normalized);
  }

  const KENYA_TZ = 'Africa/Nairobi';

  /** Parse Postgres timestamptz / ISO strings; treat offset-less values as UTC. */
  function parseDbTimestamp(ts) {
    if (ts == null || ts === '') return null;
    const s = String(ts).trim();
    if (!s) return null;
    if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(s) && !/[zZ]|[+-]\d{2}:\d{2}$/.test(s)) {
      return new Date(s.replace(' ', 'T') + 'Z');
    }
    const d = new Date(s);
    return Number.isNaN(d.getTime()) ? null : d;
  }

  function formatKenyaDateTime(ts, opts) {
    const d = parseDbTimestamp(ts);
    if (!d) return '—';
    return d.toLocaleString('en-KE', {
      timeZone: KENYA_TZ,
      year: 'numeric',
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
      ...(opts || {}),
    });
  }

  function paymentDisplayTime(p) {
    const ts =
      p?.status === 'completed' && p?.paid_at
        ? p.paid_at
        : (p?.paid_at || p?.created_at);
    return formatKenyaDateTime(ts);
  }

  function studentAdmissionNo(s) {
    return String(s?.admission_no || s?.admissionNo || '').trim().toUpperCase();
  }

  function invoiceBalance(inv) {
    if (inv?.balance != null && inv.balance !== '') return Number(inv.balance);
    return Math.max(0, Number(inv.total_amount || 0) - Number(inv.amount_paid || 0));
  }

  function badge(status) {
    const m = {
      paid: 'badge-green', completed: 'badge-green', sent: 'badge-green',
      partial: 'badge-amber', processing: 'badge-amber', pending: 'badge-amber', unpaid: 'badge-amber',
      overdue: 'badge-red', failed: 'badge-red', cancelled: 'badge-red', waived: 'badge-dark',
    };
    return `<span class="badge ${m[status] || 'badge-dark'}">${esc(status || '—')}</span>`;
  }

  function openModal(id) { document.getElementById(id).classList.add('open'); }
  function closeModal(id) { document.getElementById(id).classList.remove('open'); }

  function openPesapalMpesaSteps() {
    openModal('modalPesapalMpesaSteps');
  }

  async function authHeaders() {
    const sess = await LBA_DB.getAdminSession();
    const token = sess?.access_token || SUPABASE_ANON_KEY;
    return {
      'Content-Type': 'application/json',
      apikey: SUPABASE_ANON_KEY,
      Authorization: `Bearer ${token}`,
    };
  }

  /** M-Pesa STK is primary for all parent logins (legacy admission + Parent ID supported). */
  function updateParentMpesaUi() {
    const btn = document.getElementById('payMpesaStkBtn');
    if (!btn) return;
    btn.disabled = false;
    btn.title = 'Safaricom STK push to this phone (school Paybill / Daraja)';
    const note = document.getElementById('payMpesaLegacyNote');
    if (note) note.style.display = 'none';
    updatePesapalUi();
  }

  function updatePesapalUi() {
    const wrap = document.getElementById('payPesapalWrap');
    const btn = document.getElementById('payPesapalBtn');
    const hint = document.getElementById('payPesapalUnavailable');
    if (!wrap || !btn) return;
    if (pesapalConfigured === false) {
      wrap.style.display = 'none';
      if (hint) {
        hint.style.display = 'block';
        hint.textContent = 'Pesapal is not available. Use M-Pesa above or contact the school.';
      }
      return;
    }
    wrap.style.display = '';
    if (hint) hint.style.display = 'none';
    if (pesapalConfigured === null) {
      btn.title = 'Opens Pesapal checkout (card or M-Pesa on their page)';
    }
  }

  function isLegacyParentSession(sess) {
    if (!sess) return false;
    if (sess.authMode === 'legacy') return true;
    return !!(sess.parentId && !sess.userId && sess.authMode !== 'supabase');
  }

  /** Legacy login must use anon JWT + parentId/admissionNo body — not a stale email session. */
  async function parentMpesaAuthHeaders() {
    const sess = loadParentSession();
    if (isLegacyParentSession(sess)) {
      const client = getSupabase();
      try { await client.auth.signOut(); } catch (_) {}
      return {
        'Content-Type': 'application/json',
        apikey: SUPABASE_ANON_KEY,
        Authorization: `Bearer ${SUPABASE_ANON_KEY}`,
      };
    }
    const client = getSupabase();
    const { data } = await client.auth.getSession();
    const token = data?.session?.access_token;
    if (token) {
      return {
        'Content-Type': 'application/json',
        apikey: SUPABASE_ANON_KEY,
        Authorization: `Bearer ${token}`,
      };
    }
    return {
      'Content-Type': 'application/json',
      apikey: SUPABASE_ANON_KEY,
      Authorization: `Bearer ${SUPABASE_ANON_KEY}`,
    };
  }

  function parentMpesaLegacyFields() {
    const sess = loadParentSession();
    const adm = String(sess?.admissionNo || studentAdmissionNo(activeStudent) || '').trim().toUpperCase();
    let parentId = '';
    if (isLegacyParentSession(sess)) {
      parentId = String(sess.parentId || '').trim().toUpperCase();
    }
    if (!parentId && activeStudent) {
      parentId = String(activeStudent.parent_id || activeStudent.parentID || '').trim().toUpperCase();
    }
    if (!parentId || !adm) return {};
    return { parentId, admissionNo: adm };
  }

  async function probePesapalConfigured() {
    if (pesapalConfigured !== null) return pesapalConfigured;
    try {
      const res = await fetch(`${FN}/create-payment`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          apikey: SUPABASE_ANON_KEY,
          Authorization: `Bearer ${SUPABASE_ANON_KEY}`,
        },
        body: JSON.stringify({
          method: 'pesapal',
          studentId: 'PROBE',
          amount: 1,
          phone: '254700000000',
        }),
      });
      const data = await res.json().catch(() => ({}));
      const err = String(data.error || '');
      pesapalConfigured = !/not configured|PESAPAL_IPN_ID|PESAPAL_CALLBACK_URL/i.test(err);
    } catch {
      pesapalConfigured = true;
    }
    updatePesapalUi();
    return pesapalConfigured;
  }

  async function callEdge(name, body, extra) {
    const headers = { ...(await authHeaders()), ...(extra || {}) };
    const res = await fetch(`${FN}/${name}`, { method: 'POST', headers, body: JSON.stringify(body || {}) });
    const data = await res.json().catch(() => ({}));
    if (data.error && (!res.ok || data.ok === false)) {
      const err = new Error(data.error);
      if (data.retryBlocked) err.retryBlocked = true;
      if (data.retryAfterSeconds != null) err.retryAfterSeconds = data.retryAfterSeconds;
      if (data.blockingPaymentId) err.blockingPaymentId = data.blockingPaymentId;
      throw err;
    }
    if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
    return data;
  }

  /** Public edge calls (e.g. receipt verification) — anon JWT only. */
  async function callPublicEdge(name, body) {
    const headers = {
      'Content-Type': 'application/json',
      apikey: SUPABASE_ANON_KEY,
      Authorization: `Bearer ${SUPABASE_ANON_KEY}`,
    };
    const res = await fetch(`${FN}/${name}`, { method: 'POST', headers, body: JSON.stringify(body || {}) });
    const data = await res.json().catch(() => ({}));
    if (data.error && (!res.ok || data.ok === false)) {
      throw new Error(data.error);
    }
    if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
    return data;
  }

  /** receipt-generator: parent JWT/legacy anon or finance admin + finance token. */
  async function callReceiptEdge(body) {
    const headers = {
      'Content-Type': 'application/json',
      apikey: SUPABASE_ANON_KEY,
    };
    if (IS_FINANCE) {
      Object.assign(headers, await authHeaders());
      if (financeSession?.token) headers['x-finance-token'] = financeSession.token;
    } else {
      Object.assign(headers, await parentMpesaAuthHeaders());
    }
    const res = await fetch(`${FN}/receipt-generator`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body || {}),
    });
    const data = await res.json().catch(() => ({}));
    if (data.error && (!res.ok || data.ok === false)) {
      throw new Error(data.error);
    }
    if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
    return data;
  }

  function resetPayButtonState() {
    const btn = document.getElementById('payPesapalBtn');
    if (btn) btn.disabled = false;
    const mpesaBtn = document.getElementById('payMpesaStkBtn');
    if (mpesaBtn) mpesaBtn.disabled = false;
    const stkBtn = document.getElementById('stkPushBtn');
    if (stkBtn) stkBtn.disabled = false;
  }

  async function parseFinanceResponse(res) {
    const text = await res.text();
    let data = {};
    if (text) {
      try { data = JSON.parse(text); } catch { data = { error: text.slice(0, 240) }; }
    }
    if (!res.ok) {
      return {
        ok: false,
        error: data.error || `Finance request failed (${res.status})`,
        status: res.status,
      };
    }
    return { ok: true, ...data };
  }

  async function financeAuth(route, body) {
    const sess = await LBA_DB.getAdminSession();
    const bearer = sess?.access_token || SUPABASE_ANON_KEY;
    const headers = {
      'Content-Type': 'application/json',
      apikey: SUPABASE_ANON_KEY,
      Authorization: `Bearer ${bearer}`,
    };
    if (route === 'check-setup') {
      const res = await fetch(`${FN}/finance-login/check-setup`, { method: 'GET', headers });
      return parseFinanceResponse(res);
    }
    const res = await fetch(`${FN}/finance-login/${route}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body || {}),
    });
    return parseFinanceResponse(res);
  }

  function setFinAdminLoginPhase(phase) {
    const pw = document.getElementById('admPasswordBlock');
    const mfa = document.getElementById('admMfaBlock');
    if (pw) pw.style.display = phase === 'mfa' ? 'none' : 'block';
    if (mfa) mfa.style.display = phase === 'mfa' ? 'block' : 'none';
  }

  function showFinanceAdminLogin(resolved) {
    document.getElementById('financeGate')?.classList.remove('open');
    document.getElementById('adminLoginScreen').style.display = 'flex';
    const admErr = document.getElementById('admLoginErr');
    if (admErr) {
      if (resolved?.error) {
        admErr.textContent = resolved.error;
        admErr.style.display = 'block';
      } else {
        admErr.textContent = '';
        admErr.style.display = 'none';
      }
    }
    if (resolved?.needsMfa) {
      setFinAdminLoginPhase('mfa');
      document.getElementById('admMfaCode').value = '';
    } else {
      setFinAdminLoginPhase('password');
    }
    if (resolved?.email) {
      const admEmail = document.getElementById('admEmail');
      if (admEmail && !admEmail.value) admEmail.value = resolved.email;
    }
  }

  function formatPaymentMethod(method) {
    const m = String(method || '').toLowerCase();
    if (m === 'pesapal' || m === 'pesaflow') return 'Pesapal';
    if (m === 'mpesa') return 'M-Pesa';
    return method || '—';
  }

  function showFinanceGateError(message) {
    const err = document.getElementById('financeGateErr');
    if (!err) return;
    err.textContent = message;
    err.style.display = 'block';
  }

  function clearFinanceGateError() {
    const err = document.getElementById('financeGateErr');
    if (!err) return;
    err.textContent = '';
    err.style.display = 'none';
  }

  async function requireFinanceAdminEmail() {
    await LBA_DB.refreshAdminSession?.();
    const resolved = await LBA_DB.resolveFinanceAdminEmail?.();
    if (!resolved?.ok) {
      if (resolved?.isParentSession) {
        await LBA_DB.parentLogout?.();
      }
      showFinanceAdminLogin(resolved);
      return null;
    }
    const email = resolved.email || await LBA_DB.getAdminAuthEmail?.() || '';
    if (!email) {
      showFinanceGateError('Could not read your admin email from the session. Sign out and sign in again.');
      return null;
    }
    return email;
  }

  /** Admin email for finance API calls; prefers unlocked finance session (no login redirect). */
  async function getFinanceAdminEmailForApi() {
    loadFinanceSession();
    if (financeSession?.adminEmail) return financeSession.adminEmail;
    const email = await LBA_DB.getAdminAuthEmail?.();
    if (email) return email;
    const resolved = await LBA_DB.resolveFinanceAdminEmail?.();
    return resolved?.ok ? resolved.email : '';
  }

  function getSupabase() {
    const shared = window.LBA_DB?.getSupabaseClient?.();
    if (shared) {
      sb = shared;
      return sb;
    }
    if (sb) return sb;
    if (typeof window.supabase !== 'undefined' && SUPABASE_CONFIGURED) {
      sb = window.supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
        auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: false },
      });
    }
    return sb;
  }

  function tableMissing(err) {
    return err && (err.code === '42P01' || /does not exist|relation/i.test(err.message || ''));
  }

  // ── Finance session (sessionStorage only) ──────────────────
  function loadFinanceSession() {
    try {
      const raw = sessionStorage.getItem(FIN_KEY);
      financeSession = raw ? JSON.parse(raw) : null;
    } catch { financeSession = null; }
    return financeSession;
  }

  function saveFinanceSession(obj) {
    financeSession = obj;
    sessionStorage.setItem(FIN_KEY, JSON.stringify(obj));
    setFinanceUnlocked(true);
    resetFinanceIdle();
  }

  function clearFinanceSession() {
    financeSession = null;
    sessionStorage.removeItem(FIN_KEY);
    setFinanceUnlocked(false);
    if (financeIdleTimer) clearTimeout(financeIdleTimer);
  }

  function setFinanceUnlocked(unlocked) {
    const wrap = document.getElementById('financeContentWrap');
    if (wrap) wrap.classList.toggle('locked', !unlocked);
    document.getElementById('financeGate')?.classList.toggle('open', !unlocked && IS_FINANCE);
  }

  function resetFinanceIdle() {
    if (financeIdleTimer) clearTimeout(financeIdleTimer);
    if (!financeSession) return;
    financeSession.lastActivity = Date.now();
    sessionStorage.setItem(FIN_KEY, JSON.stringify(financeSession));
    financeIdleTimer = setTimeout(() => {
      toast('Finance session locked due to inactivity', 'warn');
      clearFinanceSession();
      showFinanceGate();
    }, FIN_IDLE_MS);
  }

  function isFinanceTokenValid() {
    if (!financeSession?.token || !financeSession?.lastActivity) return false;
    return Date.now() - financeSession.lastActivity < FIN_IDLE_MS;
  }

  function financeHeaders() {
    return financeSession?.token ? { 'x-finance-token': financeSession.token } : {};
  }

  async function showFinanceGate() {
    await LBA_DB.refreshAdminSession?.();
    const resolved = await LBA_DB.resolveFinanceAdminEmail?.();
    if (!resolved?.ok) {
      showFinanceAdminLogin(resolved);
      return;
    }

    const gate = document.getElementById('financeGate');
    gate.classList.add('open');
    setFinanceUnlocked(false);
    clearFinanceGateError();
    const data = await financeAuth('check-setup', {});
    if (!data.ok) {
      showFinanceGateError(data.error || 'Could not reach finance-login/check-setup. Deploy the edge function and run finance-schema.sql.');
      document.getElementById('financeSetupBlock').style.display = 'none';
      document.getElementById('financeVerifyBlock').style.display = 'none';
      return;
    }
    const setup = data.setupComplete === true;
    document.getElementById('financeSetupBlock').style.display = setup ? 'none' : 'block';
    document.getElementById('financeVerifyBlock').style.display = setup ? 'block' : 'none';
    document.getElementById('financeGateHint').textContent = setup
      ? 'Enter the finance password to unlock admin features. Session locks after 12 minutes of inactivity.'
      : 'First-time setup: create a strong finance password (12+ chars, uppercase, number, special character).';
  }

  // ── Parent session ─────────────────────────────────────────
  function loadParentSession() {
    try {
      if (window.LBA_DB?.loadParentPortalSession) {
        parentSession = LBA_DB.loadParentPortalSession();
        return parentSession;
      }
      const raw = sessionStorage.getItem(PARENT_KEY);
      parentSession = raw ? JSON.parse(raw) : null;
    } catch { parentSession = null; }
    return parentSession;
  }

  function saveParentSession(obj) {
    parentSession = obj;
    if (window.LBA_DB?.saveParentPortalSession) {
      LBA_DB.saveParentPortalSession(obj);
      return;
    }
    sessionStorage.setItem(PARENT_KEY, JSON.stringify(obj));
  }

  function clearParentSession() {
    parentSession = null;
    if (window.LBA_DB?.clearParentPortalSession) LBA_DB.clearParentPortalSession();
    else sessionStorage.removeItem(PARENT_KEY);
  }

  function activateParentTab(tabName) {
    const tab = document.querySelector(`#parentTabs .inner-tab[data-ptab="${tabName}"]`);
    if (tab) tab.click();
  }

  function updatePortalBackLink() {
    const el = document.getElementById('portalBackLink');
    if (!el) return;
    const show = FROM_MAIN_PORTAL || !!window.LBA_DB?.getParentPaymentReturnUrl?.();
    el.style.display = show ? 'inline-flex' : 'none';
  }

  function appendReturnLink(html) {
    const ret = window.LBA_DB?.getParentPaymentReturnUrl?.() || sessionStorage.getItem('lba_payment_return');
    if (!ret) return html;
    return html + ` <a href="${esc(ret)}" style="display:inline-block;margin-top:10px;color:#264653;font-weight:700;">← Return to Parent Portal</a>`;
  }

  // ── Pesapal callback ───────────────────────────────────────
  function handlePesapalCallback() {
    const p = new URLSearchParams(location.search);
    const tracking = p.get('OrderTrackingId');
    const merchant = p.get('OrderMerchantReference');
    if (!tracking && !merchant) return;

    const banner = document.getElementById('pesapalCallbackBanner');
    banner.classList.add('show');
    banner.innerHTML = '<strong><i class="fas fa-spinner fa-spin"></i> Verifying Pesapal payment…</strong>';

    pollPaymentStatus(merchant || tracking, tracking).then((result) => {
      if (result?.status === 'completed') {
        banner.classList.remove('error');
        banner.innerHTML = appendReturnLink(`<strong>Payment successful.</strong> Reference: ${esc(result.transaction_reference || tracking)}.`);
        refreshAfterPayment(result.id);
      } else if (result?.status === 'failed') {
        banner.classList.add('error');
        const failNote = result?.notes
          ? ` ${esc(String(result.notes).slice(0, 120))}`
          : '';
        banner.innerHTML = appendReturnLink('<strong>Payment failed or was cancelled.</strong>' + failNote);
      } else {
        banner.innerHTML = appendReturnLink('<strong>⏳ Payment processing.</strong> Status updates automatically — refresh if needed.');
        setTimeout(() => pollPaymentStatus(merchant || tracking, tracking).then(r => {
          if (r?.status === 'completed') handlePesapalCallback();
        }), 5000);
      }
    }).catch(() => {
      banner.innerHTML = appendReturnLink('<strong>Payment received.</strong> Confirmation may take a moment via Pesapal IPN.');
    });

    const suffix = IS_FINANCE ? '?mode=finance' : (FROM_MAIN_PORTAL ? '?from=portal' : '');
    history.replaceState({}, '', location.pathname + suffix);
  }

  async function pollPaymentStatus(paymentId, trackingId) {
    const client = getSupabase();
    if (!client) return null;
    if (paymentId) {
      const { data } = await client.from('payments').select('*').eq('id', paymentId).maybeSingle();
      if (data) return data;
    }
    if (trackingId) {
      const { data } = await client.from('payments').select('*').eq('provider_reference', trackingId).maybeSingle();
      if (data) return data;
    }
    return null;
  }

  function setParentLoginMode(legacy) {
    parentLegacyMode = !!legacy;
    const auth = document.getElementById('pAuthFields');
    const leg = document.getElementById('pLegacyFields');
    const hint = document.getElementById('pLoginHint');
    const toggle = document.getElementById('pLegacyToggle');
    if (auth) auth.style.display = legacy ? 'none' : 'block';
    if (leg) leg.style.display = legacy ? 'block' : 'none';
    if (hint) {
      hint.textContent = legacy
        ? 'Sign in with admission number and Parent ID'
        : 'Sign in with the email and password from the school';
    }
    if (toggle) {
      toggle.textContent = legacy ? 'Use email and password instead' : 'Use admission number + Parent ID instead';
    }
  }

  async function loadParentChildrenRows(admissionNos) {
    const client = getSupabase();
    if (!client || !admissionNos?.length) return [];
    const { data, error } = await client.from('students').select('*').in('admission_no', admissionNos);
    if (error || !data?.length) return [];
    return data;
  }

  // ── Parent portal ──────────────────────────────────────────
  async function parentLogin() {
    const err = document.getElementById('pLoginErr');
    err.style.display = 'none';

    if (!parentLegacyMode) {
      const email = document.getElementById('pEmail')?.value?.trim() || '';
      const password = document.getElementById('pPassword')?.value || '';
      const res = await LBA_DB.parentLogin(email, password);
      if (!res.ok) {
        err.textContent = res.error || 'Login failed';
        err.style.display = 'block';
        return;
      }
      const children = await loadParentChildrenRows(res.children || [res.student?.admissionNo]);
      if (!children.length) {
        err.textContent = 'Could not load linked student records.';
        err.style.display = 'block';
        return;
      }
      parentChildren = children;
      const pickAdm = res.student?.admissionNo || res.student?.admission_no;
      activeStudent = children.find(c => studentAdmissionNo(c) === String(pickAdm || '').toUpperCase()) || children[0];
      const payEmail = document.getElementById('payEmail');
      if (payEmail && res.user?.email && !payEmail.value) payEmail.value = res.user.email;
      showParentDash(URL_PARAMS.get('tab'));
      return;
    }

    const adm = document.getElementById('pAdmNo').value.trim().toUpperCase();
    const pid = document.getElementById('pParentId').value.trim().toUpperCase();
    if (!adm || !pid) { err.textContent = 'Enter admission number and Parent ID.'; err.style.display = 'block'; return; }

    const client = getSupabase();
    try { await client.auth.signOut(); } catch (_) {}
    const { data: student, error } = await client.from('students').select('*').eq('admission_no', adm).single();
    const rowPid = String(student?.parent_id || '').trim().toUpperCase();
    if (error || !student || rowPid !== pid) {
      err.textContent = 'Invalid credentials. Check admission number and Parent ID.';
      err.style.display = 'block';
      return;
    }

    const { data: siblings } = await client.from('students').select('*').eq('parent_id', student.parent_id);
    saveParentSession({
      authMode: 'legacy',
      parentId: pid,
      admissionNo: adm,
      children: (siblings || []).map(s => studentAdmissionNo(s)),
    });
    parentChildren = siblings || [student];
    activeStudent = student;
    showParentDash(URL_PARAMS.get('tab'));
  }

  function showParentDash(openTab) {
    document.getElementById('parentLoginView').style.display = 'none';
    document.getElementById('parentDashView').style.display = 'block';
    updatePortalBackLink();
    updateParentMpesaUi();
    probePesapalConfigured();
    renderChildSwitch();
    renderParentStudent();
    setupParentRealtime();
    if (openTab) activateParentTab(openTab);
  }

  function renderChildSwitch() {
    const el = document.getElementById('childSwitch');
    if (parentChildren.length <= 1) { el.innerHTML = ''; return; }
    el.innerHTML = parentChildren.map(c =>
      `<button class="child-pill ${c.admission_no === activeStudent.admission_no ? 'active' : ''}" data-adm="${esc(c.admission_no)}">${esc(c.name)}</button>`
    ).join('');
    el.querySelectorAll('.child-pill').forEach(btn => {
      btn.addEventListener('click', async () => {
        const adm = btn.dataset.adm;
        const client = getSupabase();
        const { data } = await client.from('students').select('*').eq('admission_no', adm).single();
        if (data) { activeStudent = data; renderChildSwitch(); renderParentStudent(); }
      });
    });
  }

  async function renderParentStudent() {
    if (!activeStudent) return;
    const s = activeStudent;
    document.getElementById('pStudentName').textContent = s.name;
    document.getElementById('pStudentSub').textContent = `${s.grade} · ${studentAdmissionNo(s)}`;
    document.getElementById('pBalance').textContent = s.fee_balance || fmtKes(Math.max(0, (s.fee_total || 0) - (s.fee_paid_amount || 0)));

    await Promise.all([
      renderParentOverview(s),
      renderParentInvoices(studentAdmissionNo(s)),
      renderParentHistory(studentAdmissionNo(s)),
      renderParentReceipts(studentAdmissionNo(s)),
      loadPayInvoices(studentAdmissionNo(s)),
    ]);
  }

  async function renderParentOverview(s) {
    const el = document.getElementById('pOverviewContent');
    const paid = s.fee_paid || fmtKes(s.fee_paid_amount || 0);
    let instHtml = '';
    const client = getSupabase();
    const { data: inst, error } = await client.from('installments').select('*').eq('student_id', s.admission_no).order('due_date');
    if (!error && inst?.length) {
      instHtml = inst.map(i => `<div class="installment-item"><div><strong>${esc(i.label || 'Installment')}</strong><br><small>Due ${esc(i.due_date || '—')}</small></div><div>${fmtKes(i.amount)} ${badge(i.status)}</div></div>`).join('');
    } else {
      instHtml = (Array.isArray(s.fee_rows) ? s.fee_rows : []).map(r =>
        `<div class="installment-item"><div>${esc(r.label || r.desc || 'Fee item')}</div><div>${esc(r.val || r.amount || '')}</div></div>`
      ).join('') || '<div class="empty-state"><i class="fas fa-info-circle"></i>No fee breakdown available</div>';
    }
    el.innerHTML = `
      <div class="stats-row" style="margin-bottom:16px;">
        <div class="stat-card"><div class="sc-label">Total Paid</div><div class="sc-val" style="font-size:1.2rem;color:#2a9d8f;">${esc(paid)}</div></div>
        <div class="stat-card"><div class="sc-label">Grade</div><div class="sc-val" style="font-size:1.2rem;">${esc(s.grade)}</div></div>
      </div>
      <h4 style="margin-bottom:12px;color:#264653;">Fee Breakdown / Installments</h4>${instHtml}`;
  }

  async function renderParentInvoices(studentId) {
    const el = document.getElementById('pInvoicesList');
    const client = getSupabase();
    const { data, error } = await client.from('invoices').select('*').eq('student_id', studentId).order('created_at', { ascending: false });
    if (error) {
      el.innerHTML = tableMissing(error)
        ? '<div class="empty-state"><i class="fas fa-database"></i>Invoices table not deployed yet. Contact admin to run finance schema migration.</div>'
        : `<div class="empty-state">${esc(error.message)}</div>`;
      return;
    }
    if (!data?.length) {
      el.innerHTML = '<div class="empty-state"><i class="fas fa-file-invoice"></i>No invoices yet. Balances shown are from student records.</div>';
      return;
    }
    el.innerHTML = `<div class="table-wrap"><table class="dt"><thead><tr><th>Invoice</th><th>Term</th><th>Total</th><th>Balance</th><th>Status</th><th>Due</th></tr></thead><tbody>
      ${data.map(i => `<tr><td>${esc(i.invoice_number || i.id.slice(0, 8))}</td><td>${esc(i.term)} ${i.year || ''}</td><td>${fmtKes(i.total_amount)}</td><td>${fmtKes(i.balance)}</td><td>${badge(i.status)}</td><td>${esc(i.due_date || '—')}</td></tr>`).join('')}
    </tbody></table></div>`;
  }

  async function loadPayInvoices(studentId) {
    const sel = document.getElementById('payInvoiceSelect');
    const client = getSupabase();
    const { data, error } = await client.from('invoices').select('*').eq('student_id', studentId).in('status', ['unpaid', 'partial', 'overdue']).order('due_date');
    if (error || !data?.length) {
      const bal = parseKes(activeStudent?.fee_balance);
      sel.innerHTML = `<option value="" data-balance="${bal}">General balance — ${fmtKes(bal)}</option>`;
      document.getElementById('payAmount').value = bal > 0 ? bal : '';
      return;
    }
    sel.innerHTML = data.map(i => {
      const bal = invoiceBalance(i);
      return `<option value="${esc(i.id)}" data-balance="${bal}">${esc(i.invoice_number || i.id.slice(0, 8))} — ${fmtKes(bal)} due</option>`;
    }).join('');
    const opt = sel.options[0];
    if (opt) document.getElementById('payAmount').value = opt.dataset.balance || '';
    sel.onchange = () => {
      const o = sel.options[sel.selectedIndex];
      document.getElementById('payAmount').value = o?.dataset?.balance || '';
    };
  }

  async function renderParentHistory(studentId) {
    const el = document.getElementById('pHistoryList');
    const client = getSupabase();
    const { data, error } = await client.from('payments').select('*').eq('student_id', studentId).order('created_at', { ascending: false }).limit(50);
    if (!error && data?.length) {
      el.innerHTML = `<div class="table-wrap"><table class="dt"><thead><tr><th>Date</th><th>Amount</th><th>Method</th><th>Ref</th><th>Status</th></tr></thead><tbody>
        ${data.map(p => `<tr><td>${esc(paymentDisplayTime(p))}</td><td>${fmtKes(p.amount)}</td><td>${esc(formatPaymentMethod(p.payment_method))}</td><td>${esc(p.transaction_reference || p.provider_reference || '—')}</td><td>${badge(p.status)}</td></tr>`).join('')}
      </tbody></table></div>`;
      return;
    }
    const legacy = Array.isArray(activeStudent?.payments) ? activeStudent.payments : [];
    if (legacy.length) {
      el.innerHTML = legacy.map(p => `<div class="installment-item"><div><strong>${esc(p.desc || p.date)}</strong><br><small>${esc(p.ref || '')}</small></div><div>${esc(p.amount)}</div></div>`).join('');
    } else {
      el.innerHTML = '<div class="empty-state"><i class="fas fa-history"></i>No payment history</div>';
    }
  }

  function receiptMatchesStudent(row, adm) {
    const sid = String(row?.student_id || '').trim().toUpperCase();
    const ano = String(row?.admission_no || row?.student_id || '').trim().toUpperCase();
    return sid === adm || ano === adm;
  }

  /** Load receipts for a student (admission_no); normalizes student_id case. */
  async function loadReceipts(studentId) {
    const adm = String(studentId || '').trim().toUpperCase();
    if (!adm) return { data: [], error: null };
    const client = getSupabase();
    if (!client) return { data: [], error: { message: 'Database not connected' } };

    let { data, error } = await client
      .from('receipts')
      .select('*')
      .eq('student_id', adm)
      .order('created_at', { ascending: false });

    if (!error && !(data?.length)) {
      const alt = await client
        .from('receipts')
        .select('*')
        .eq('admission_no', adm)
        .order('created_at', { ascending: false });
      if (!alt.error && alt.data?.length) data = alt.data;
      else if (alt.error && !/admission_no|column/i.test(alt.error.message || '')) error = alt.error;
    }

    if (error) return { data: [], error };
    const rows = (data || []).filter((r) => receiptMatchesStudent(r, adm));
    return { data: rows, error: null };
  }

  async function renderParentReceipts(studentId) {
    const el = document.getElementById('pReceiptsList');
    if (!el) return;
    const adm = String(studentId || studentAdmissionNo(activeStudent) || '').trim().toUpperCase();
    const { data, error } = await loadReceipts(adm);
    if (error) {
      el.innerHTML = tableMissing(error)
        ? '<div class="empty-state"><i class="fas fa-database"></i>Receipts table not deployed yet. Contact admin to run finance schema migration.</div>'
        : `<div class="empty-state"><i class="fas fa-exclamation-circle"></i>${esc(error.message)}</div>`;
      return;
    }
    if (!data?.length) {
      el.innerHTML = '<div class="empty-state"><i class="fas fa-receipt"></i>Receipts appear here after online payments complete.</div>';
      return;
    }
    el.innerHTML = data.map(r => {
      const canDl = !!r.payment_id;
      return `
      <div class="installment-item">
        <div><strong>${esc(r.receipt_number)}</strong><br><small>${esc(r.term || '')} ${r.year || ''} · ${fmtKes(r.amount)}</small></div>
        ${canDl
          ? `<button class="btn-sm btn-teal" data-rcp="${esc(r.payment_id)}">Download</button>`
          : '<span style="font-size:.78rem;color:#888;">Processing</span>'}
      </div>`;
    }).join('');
    el.querySelectorAll('[data-rcp]').forEach(btn => {
      btn.addEventListener('click', () => downloadReceipt(btn.dataset.rcp));
    });
  }

  /** Generate or fetch receipt; failures are non-blocking for payment success. */
  async function tryGenerateReceipt(paymentId, { silent = false, inline = false } = {}) {
    const id = String(paymentId || '').trim();
    if (!id) return null;
    try {
      const body = { paymentId: id };
      if (inline) body.inline = true;
      const adm = studentAdmissionNo(activeStudent);
      if (adm) body.admissionNo = adm;
      const data = await callReceiptEdge(body);
      if (!IS_FINANCE && adm) {
        await renderParentReceipts(adm);
      }
      if (IS_FINANCE) renderTransactions();
      return data;
    } catch (e) {
      if (!silent) {
        toast(e.message || 'Receipt is not ready yet. Try again from the Receipts tab.', 'warn');
      }
      return null;
    }
  }

  async function refreshAfterPayment(paymentId) {
    await tryGenerateReceipt(paymentId, { silent: true });
    if (!IS_FINANCE && activeStudent) {
      const adm = studentAdmissionNo(activeStudent);
      await Promise.all([
        renderParentStudent(),
        renderParentReceipts(adm),
      ]);
    }
  }

  function resolveReceiptMime(meta, fallbackType) {
    const declared = String(meta?.contentType || '').split(';')[0].trim().toLowerCase();
    if (declared === 'application/pdf' || declared === 'text/html') return declared;
    const name = String(meta?.fileName || '').toLowerCase();
    if (name.endsWith('.pdf')) return 'application/pdf';
    if (name.endsWith('.html') || name.endsWith('.htm')) return 'text/html';
    return fallbackType || 'text/html';
  }

  /** Open printable receipt in a new tab (correct MIME, not raw JSON/octet-stream). */
  async function openReceiptDocument(meta) {
    if (!meta) throw new Error('Receipt is not available yet.');

    const fileName = meta.fileName || `receipt-${meta.receiptNumber || 'download'}.html`;
    const preferredMime = resolveReceiptMime(meta, 'text/html');

    if (meta.html && typeof meta.html === 'string') {
      const blob = new Blob([meta.html], { type: `${preferredMime};charset=utf-8` });
      const url = URL.createObjectURL(blob);
      const opened = window.open(url, '_blank');
      if (!opened) triggerReceiptDownload(url, fileName);
      setTimeout(() => URL.revokeObjectURL(url), 120000);
      return;
    }

    if (meta.downloadUrl) {
      const res = await fetch(meta.downloadUrl);
      if (!res.ok) throw new Error('Could not load receipt file.');
      const serverMime = String(res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
      if (serverMime === 'application/json' || serverMime === 'text/json') {
        const j = await res.json().catch(() => null);
        if (j?.html && typeof j.html === 'string') {
          const blob = new Blob([j.html], { type: 'text/html;charset=utf-8' });
          const url = URL.createObjectURL(blob);
          const opened = window.open(url, '_blank');
          if (!opened) triggerReceiptDownload(url, fileName);
          setTimeout(() => URL.revokeObjectURL(url), 120000);
          return;
        }
      }
      const buf = await res.arrayBuffer();
      const mime = (serverMime === 'application/pdf' || serverMime === 'text/html')
        ? serverMime
        : preferredMime;
      const blob = new Blob([buf], { type: mime === 'text/html' ? 'text/html;charset=utf-8' : mime });
      const url = URL.createObjectURL(blob);
      const opened = window.open(url, '_blank');
      if (!opened) triggerReceiptDownload(url, fileName);
      setTimeout(() => URL.revokeObjectURL(url), 120000);
      return;
    }

    throw new Error('Receipt file is not ready. Try again in a moment.');
  }

  function triggerReceiptDownload(objectUrl, fileName) {
    const a = document.createElement('a');
    a.href = objectUrl;
    a.download = fileName;
    a.rel = 'noopener';
    document.body.appendChild(a);
    a.click();
    a.remove();
  }

  async function downloadReceipt(paymentId) {
    const id = String(paymentId || '').trim();
    if (!id) {
      toast('Receipt is not linked to this payment yet.', 'warn');
      return;
    }
    try {
      const data = await tryGenerateReceipt(id, { inline: true });
      if (!data || data.ok === false) throw new Error(data?.error || 'Receipt is not ready yet.');
      if (!data.html && !data.downloadUrl) {
        throw new Error('Receipt file is not ready. Try again in a moment.');
      }
      await openReceiptDocument(data);
    } catch (e) {
      toast(e.message || 'Could not open receipt. Try again shortly.', 'warn');
    }
  }

  async function payWithPesapal() {
    if (!activeStudent) return;
    if (pesapalConfigured === false) {
      toast('Pesapal is not configured. Use Pay with M-Pesa (STK) instead.', 'warn', 7000);
      return;
    }
    const sel = document.getElementById('payInvoiceSelect');
    const invoiceId = sel?.value?.trim() || '';
    const amount = Number(document.getElementById('payAmount').value);
    const email = document.getElementById('payEmail').value.trim();
    const phone = document.getElementById('payPhone').value.trim();
    const statusEl = document.getElementById('payStatus');
    const admNo = studentAdmissionNo(activeStudent);

    if (!admNo) { toast('Student admission number missing. Log out and sign in again.', 'error'); return; }
    if (!amount || amount < 1) { toast('Enter a valid amount', 'error'); return; }
    if (!phone) {
      toast('Enter your M-Pesa phone number', 'error');
      return;
    }
    const normalizedPhone = normalizeKenyaPhone(phone);
    if (!isValidKenyaPhone(normalizedPhone)) {
      toast('Invalid phone. Use 07XXXXXXXX, 01XXXXXXXX, or 2547XXXXXXXX.', 'error');
      return;
    }

    const btn = document.getElementById('payPesapalBtn');
    let redirecting = false;
    btn.disabled = true;
    statusEl.style.display = 'block';
    statusEl.innerHTML = '<i class="fas fa-spinner fa-spin"></i> Opening checkout…';

    try {
      const payload = {
        method: 'pesapal',
        studentId: admNo,
        admissionNo: admNo,
        amount,
        email,
        phone: normalizedPhone,
        description: `School fees — ${activeStudent.name || admNo}`,
      };
      if (invoiceId) payload.invoiceId = invoiceId;

      const data = await callEdge('create-payment', payload);
      if (data.redirectUrl) {
        redirecting = true;
        if (FROM_MAIN_PORTAL && window.LBA_DB?.setParentPaymentReturnUrl) {
          LBA_DB.setParentPaymentReturnUrl('index.html?portal=open');
        } else if (FROM_MAIN_PORTAL) {
          sessionStorage.setItem('lba_payment_return', 'index.html?portal=open');
        }
        statusEl.innerHTML = 'Redirecting to Pesapal… Choose M-Pesa on the checkout page if paying by phone.';
        if (!/^https:\/\/(cybqa\.pesapal\.com|pay\.pesapal\.com)/i.test(data.redirectUrl)) {
          throw new Error('Unexpected Pesapal redirect URL — check PESAPAL_ENV and Edge Function secrets.');
        }
        showPayDiagnostics('pesapal', {
          phone: stkPhone,
          paymentId: data.paymentId,
          orderTrackingId: data.orderTrackingId,
          redirectUrl: data.redirectUrl,
          sandboxHint: /cybqa\.pesapal/i.test(data.redirectUrl)
            ? 'Pesapal sandbox — use Pesapal test M-Pesa numbers per developer.pesapal.com'
            : undefined,
        });
        const go = () => { location.href = data.redirectUrl; };
        if (PAY_DEBUG) setTimeout(go, 2000);
        else go();
      } else {
        throw new Error(data.error || 'No redirect URL from Pesapal');
      }
    } catch (e) {
      const msg = e.message || 'Pesapal checkout failed';
      if (/not configured|PESAPAL_IPN_ID|PESAPAL_CALLBACK_URL/i.test(msg)) {
        pesapalConfigured = false;
        updatePesapalUi();
      }
      const retryHint = e.retryBlocked && e.retryAfterSeconds
        ? ` Retry in about ${Math.max(1, Math.ceil(e.retryAfterSeconds / 60))} minute(s), or after cancelling any M-Pesa prompt on your phone.`
        : '';
      statusEl.innerHTML =
        `<span style="color:#e76f51;">${esc(msg)}</span>` +
        (retryHint ? `<br><small>${esc(retryHint.trim())}</small>` : '');
      toast(msg + retryHint, e.retryBlocked ? 'warn' : 'error', e.retryBlocked ? 9000 : 4000);
    } finally {
      if (!redirecting && btn) btn.disabled = false;
    }
  }

  async function payWithParentMpesa() {
    if (!activeStudent) return;
    const sel = document.getElementById('payInvoiceSelect');
    const invoiceId = sel?.value?.trim() || '';
    const amount = Number(document.getElementById('payAmount').value);
    const phone = document.getElementById('payPhone').value.trim();
    const statusEl = document.getElementById('payStatus');
    const admNo = studentAdmissionNo(activeStudent);
    const btn = document.getElementById('payMpesaStkBtn');

    if (!admNo) { toast('Student admission number missing. Log out and sign in again.', 'error'); return; }
    if (!invoiceId) {
      toast('Select an invoice to pay with M-Pesa (STK).', 'error');
      return;
    }
    if (!amount || amount < 1) { toast('Enter a valid amount', 'error'); return; }
    if (!phone) {
      toast('Enter the M-Pesa phone number that will receive the STK prompt', 'error');
      return;
    }
    const normalizedPhone = normalizeKenyaPhone(phone);
    if (!isValidKenyaPhone(normalizedPhone)) {
      toast('Invalid phone. Use 07XXXXXXXX, 01XXXXXXXX, or 2547XXXXXXXX.', 'error');
      return;
    }

    if (btn) btn.disabled = true;
    statusEl.style.display = 'block';
    statusEl.innerHTML = '<i class="fas fa-spinner fa-spin"></i> Sending M-Pesa STK push to your phone…';

    try {
      const headers = await parentMpesaAuthHeaders();
      const res = await fetch(`${FN}/parent-mpesa-stk`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          phone: normalizedPhone,
          amount,
          invoiceId,
          studentId: admNo,
          accountRef: `INV-${invoiceId.slice(0, 8)}`,
          ...parentMpesaLegacyFields(),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (data.error && (!res.ok || data.ok === false)) {
        const detail = data.authCheck ? ` [${data.authCheck}]` : '';
        const err = new Error(String(data.error) + detail);
        if (data.retryBlocked) err.retryBlocked = true;
        if (data.retryAfterSeconds != null) err.retryAfterSeconds = data.retryAfterSeconds;
        if (data.blockingPaymentId) err.blockingPaymentId = data.blockingPaymentId;
        throw err;
      }
      if (!res.ok) {
        const detail = data.authCheck ? ` [${data.authCheck}]` : '';
        throw new Error((data.error || `Request failed (${res.status})`) + detail);
      }

      const msg = data.message || 'Check your phone for the M-Pesa prompt.';
      const sandboxNote = data.sandboxHint
        ? `<br><small style="color:#856404;">${esc(data.sandboxHint)}</small>`
        : '';
      const debugRef = PAY_DEBUG && data.checkoutRequestId
        ? `<br><small>Ref: <code>${esc(data.checkoutRequestId)}</code></small>`
        : '';
      statusEl.innerHTML =
        `<strong style="color:#2a9d8f;">${esc(msg)}</strong><br>` +
        `<small>Approve the prompt on <strong>${esc(data.phone || normalizedPhone)}</strong>.</small>` +
        debugRef +
        sandboxNote;
      showPayDiagnostics('parent_mpesa', {
        phone: data.phone || normalizedPhone,
        paymentId: data.paymentId,
        checkoutRequestId: data.checkoutRequestId,
        responseCode: data.responseCode ?? '0',
        sandboxHint: data.sandboxHint,
        warn: !!data.sandboxHint,
      });
      if (!data.sandboxHint) toast(msg, 'success');
      else if (PAY_DEBUG) toast('STK sent (sandbox — whitelist phone in Daraja if needed)', 'warn', 6000);
      pollParentMpesaStatus(data.paymentId);
    } catch (e) {
      const retryHint = e.retryBlocked && e.retryAfterSeconds
        ? ` Wait about ${Math.max(1, Math.ceil(e.retryAfterSeconds / 60))} minute(s), or cancel any M-Pesa prompt on your phone, then try again.`
        : '';
      statusEl.innerHTML =
        `<span style="color:#e76f51;">${esc(e.message)}</span>` +
        (retryHint ? `<br><small>${esc(retryHint.trim())}</small>` : '');
      toast((e.message || 'M-Pesa STK failed') + retryHint, e.retryBlocked ? 'warn' : 'error', e.retryBlocked ? 9000 : 4000);
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  function pollParentMpesaStatus(paymentId) {
    let n = 0;
    const statusEl = document.getElementById('payStatus');
    const t = setInterval(async () => {
      n++;
      const client = getSupabase();
      const { data } = await client.from('payments').select('status, transaction_reference, notes').eq('id', paymentId).single();
      if (data?.status === 'completed') {
        clearInterval(t);
        statusEl.innerHTML =
          `<strong style="color:#2a9d8f;">Payment successful.</strong>` +
          (data.transaction_reference ? ` Code: <strong>${esc(data.transaction_reference)}</strong>.` : '');
        toast('Payment completed', 'success');
        refreshAfterPayment(paymentId);
      } else if (data?.status === 'failed' || data?.status === 'cancelled') {
        clearInterval(t);
        const note = data.notes ? ` ${esc(String(data.notes).slice(0, 120))}` : '';
        statusEl.innerHTML = `<span style="color:#e76f51;">Payment failed or cancelled.${note}</span>`;
        toast('M-Pesa payment failed or was cancelled', 'warn');
        renderParentStudent();
      } else if (n > 40) {
        clearInterval(t);
        statusEl.innerHTML += '<br><small>Still processing — refresh the page or check Payment History in a few minutes.</small>';
      }
    }, 3000);
  }

  function formatVerifyReceiptHtml(data) {
    if (!data?.valid) {
      return `<div style="background:#fde8e8;padding:16px;border-radius:12px;">❌ ${esc(data?.error || 'Invalid or expired verification code.')}</div>`;
    }
    const r = data.receipt || data.payload || {};
    return `<div style="background:#d4edda;padding:16px;border-radius:12px;">
      <strong>✅ Valid receipt</strong>
      <div style="margin-top:12px;font-size:.9rem;line-height:1.65;">
        <div><strong>Receipt #</strong> ${esc(r.receiptNumber || r.receipt_number || '—')}</div>
        <div><strong>Student</strong> ${esc(r.studentName || r.student_name || '—')} (${esc(r.admissionNo || r.admission_no || '—')})</div>
        <div><strong>Amount</strong> ${fmtKes(r.amount)}</div>
        <div><strong>Term</strong> ${esc(r.term || '—')} ${r.year ? esc(String(r.year)) : ''}</div>
        <div><strong>Reference</strong> ${esc(r.transactionReference || r.transaction_reference || '—')}</div>
      </div>
    </div>`;
  }

  async function verifyQr(tokenOrCode) {
    const raw = String(tokenOrCode || '').trim();
    if (!raw) return '<div class="empty-state">Enter the verification code printed on the receipt.</div>';
    try {
      const payload = { action: 'verify' };
      if (raw.includes('.')) payload.token = raw;
      else {
        payload.code = raw;
        payload.verification_code = raw;
      }
      const data = await callPublicEdge('qr-verification', payload);
      return formatVerifyReceiptHtml(data);
    } catch (e) {
      return `<div style="background:#fde8e8;padding:16px;border-radius:12px;">${esc(e.message)}</div>`;
    }
  }

  function handleVerificationCodeUrl() {
    const code = URL_PARAMS.get('code');
    if (!code) return;
    if (!IS_FINANCE) {
      const input = document.getElementById('qrVerifyInput');
      if (input) input.value = code;
      activateParentTab('verify');
      verifyQr(code).then((html) => {
        const el = document.getElementById('qrVerifyResult');
        if (el) el.innerHTML = html;
      });
    } else {
      const input = document.getElementById('adminQrInput');
      if (input) input.value = code;
      verifyQr(code).then((html) => {
        const el = document.getElementById('adminQrResult');
        if (el) el.innerHTML = html;
      });
    }
  }

  function setupParentRealtime() {
    const client = getSupabase();
    if (!client || !activeStudent) return;
    realtimeChannels.forEach(ch => client.removeChannel(ch));
    realtimeChannels = [];

    const admFilter = studentAdmissionNo(activeStudent);
    ['payments', 'invoices', 'receipts'].forEach(table => {
      const ch = client.channel(`parent-${table}-${admFilter}`)
        .on('postgres_changes', { event: '*', schema: 'public', table, filter: `student_id=eq.${admFilter}` }, () => {
          renderParentStudent();
        }).subscribe();
      realtimeChannels.push(ch);
    });
  }

  // ── Finance admin ──────────────────────────────────────────
  async function initFinanceAdmin() {
    document.getElementById('financeShell').classList.add('visible');
    document.getElementById('parentShell').style.display = 'none';

    if (FROM_ADMIN) await LBA_DB.refreshAdminSession?.();
    const resolved = await LBA_DB.resolveFinanceAdminEmail?.();
    if (!resolved?.ok) {
      if (resolved?.isParentSession) {
        await LBA_DB.parentLogout?.();
      }
      showFinanceAdminLogin(resolved);
      document.getElementById('loadingOverlay').style.display = 'none';
      return;
    }

    document.getElementById('adminLoginScreen').style.display = 'none';
    const admErr = document.getElementById('admLoginErr');
    if (admErr) admErr.style.display = 'none';
    loadFinanceSession();
    const financeReady = isFinanceTokenValid();
    if (financeReady) {
      setFinanceUnlocked(true);
      resetFinanceIdle();
      await loadFinanceData();
      setupFinanceRealtime();
    } else {
      clearFinanceSession();
      setFinanceUnlocked(false);
      await showFinanceGate();
    }
    document.getElementById('loadingOverlay').style.display = 'none';
  }

  async function loadFinanceData() {
    await Promise.all([
      renderFinDashboard(),
      renderFeeStructures(),
      renderInvoices(),
      renderTransactions(),
      renderInstallments(),
      renderSmsLogs(),
      renderPayMethods(),
    ]);
  }

  function paintFinanceDashboard(data) {
    const fs = data.feeSummary || data.fee_summary || {};
    const trend = data.paymentTrend || [];
    document.getElementById('finStatsRow').innerHTML = `
      <div class="stat-card"><div class="sc-label">Collected</div><div class="sc-val">${fmtKes(fs.totalCollected)}</div></div>
      <div class="stat-card"><div class="sc-label">Expected</div><div class="sc-val">${fmtKes(fs.totalExpected)}</div></div>
      <div class="stat-card"><div class="sc-label">Outstanding</div><div class="sc-val" style="color:#e76f51;">${fmtKes(fs.totalBalance)}</div></div>
      <div class="stat-card"><div class="sc-label">Collection Rate</div><div class="sc-val">${fs.collectionRate || 0}%</div></div>`;
    renderChart(
      'chartCollections',
      'bar',
      trend.map((m) => m.month),
      trend.map((m) => m.collected),
      'Monthly Collections',
    );
    const bg = fs.byGrade || {};
    renderChart(
      'chartGrades',
      'doughnut',
      Object.keys(bg),
      Object.values(bg).map((g) => g.collected),
      'By Grade',
    );
  }

  async function loadFinanceAnalyticsFromDb() {
    const client = getSupabase();
    if (!client) throw new Error('Database not connected');

    const [payRes, invRes, sumRes] = await Promise.all([
      client.from('payments').select('amount, status, paid_at, created_at, student_id').eq('status', 'completed'),
      client.from('invoices').select('total_amount, balance, student_id, status'),
      client.from('student_finance_summary').select('*'),
    ]);

    let totalCollected = 0;
    let totalExpected = 0;
    const byGrade = {};
    const monthly = {};

    if (!sumRes.error && sumRes.data?.length) {
      for (const row of sumRes.data) {
        const paid = Number(row.total_collected) || 0;
        const expected = Number(row.total_expected) || 0;
        const balance = Number(row.balance) || 0;
        totalCollected += paid;
        totalExpected += expected;
        const g = row.grade || 'Unknown';
        if (!byGrade[g]) byGrade[g] = { collected: 0, balance: 0, count: 0 };
        byGrade[g].collected += paid;
        byGrade[g].balance += balance;
        byGrade[g].count += 1;
      }
    } else {
      for (const p of payRes.data || []) totalCollected += Number(p.amount) || 0;
      for (const i of invRes.data || []) {
        if (i.status === 'waived') continue;
        totalExpected += Number(i.total_amount) || 0;
      }
      if (!totalExpected) totalExpected = totalCollected;
    }

    for (const p of payRes.data || []) {
      const ts = p.paid_at || p.created_at;
      if (!ts) continue;
      const d = parseDbTimestamp(ts);
      if (!d) continue;
      const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
      monthly[key] = (monthly[key] ?? 0) + (Number(p.amount) || 0);
    }

    const now = new Date();
    const paymentTrend = [];
    for (let i = 5; i >= 0; i--) {
      const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
      const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
      const label = d.toLocaleString('en-KE', { month: 'short', year: '2-digit' });
      paymentTrend.push({ month: label, collected: monthly[key] ?? 0 });
    }

    return {
      feeSummary: {
        totalCollected,
        totalExpected,
        totalBalance: Math.max(0, totalExpected - totalCollected),
        collectionRate: totalExpected > 0 ? Math.round((totalCollected / totalExpected) * 100) : 0,
        byGrade,
        studentCount: sumRes.data?.length || new Set((payRes.data || []).map((p) => p.student_id)).size,
      },
      paymentTrend,
    };
  }

  async function renderFinDashboard() {
    try {
      const data = await callEdge('analytics-engine', { report: 'full' });
      paintFinanceDashboard(data);
    } catch (e) {
      try {
        const data = await loadFinanceAnalyticsFromDb();
        paintFinanceDashboard(data);
      } catch (e2) {
        document.getElementById('finStatsRow').innerHTML =
          `<div class="empty-state">${esc(e.message || e2.message)} — deploy analytics-engine or run finance-analytics-views.sql</div>`;
      }
    }
  }

  function renderChart(canvasId, type, labels, values, label) {
    const canvas = document.getElementById(canvasId);
    if (!canvas || typeof Chart === 'undefined') return;
    if (charts[canvasId]) charts[canvasId].destroy();
    charts[canvasId] = new Chart(canvas, {
      type,
      data: { labels, datasets: [{ label, data: values, backgroundColor: ['#2a9d8f', '#264653', '#f4a261', '#e76f51', '#7f8c8d', '#3498db'] }] },
      options: { responsive: true, maintainAspectRatio: false, plugins: { legend: { display: type === 'doughnut' } } },
    });
  }

  async function renderFeeStructures() {
    const body = document.getElementById('feeStructBody');
    const client = getSupabase();
    const { data, error } = await client.from('fee_structures').select('*').order('created_at', { ascending: false });
    if (error) { body.innerHTML = `<tr><td colspan="6">${tableMissing(error) ? 'Deploy fee_structures table' : esc(error.message)}</td></tr>`; return; }
    body.innerHTML = (data || []).map(f => `<tr>
      <td>${esc(f.name)}</td><td>${esc(f.grade)}</td><td>${esc(f.term)} ${f.year || ''}</td>
      <td>${fmtKes(f.total_amount)}</td><td>${f.is_active ? badge('paid') : badge('cancelled')}</td>
      <td class="action-btns"><button class="btn-sm btn-teal" data-edit-fs="${esc(f.id)}">Edit</button></td>
    </tr>`).join('') || '<tr><td colspan="6">No fee structures</td></tr>';
  }

  async function renderInvoices() {
    const body = document.getElementById('invoicesBody');
    const q = document.getElementById('invSearch')?.value?.toLowerCase() || '';
    const client = getSupabase();
    const { data, error } = await client.from('invoices').select('*').order('created_at', { ascending: false }).limit(200);
    if (error) { body.innerHTML = `<tr><td colspan="8">${esc(error.message)}</td></tr>`; return; }
    const filtered = (data || []).filter(i => !q || (i.student_id + (i.invoice_number || '')).toLowerCase().includes(q));
    body.innerHTML = filtered.map(i => `<tr>
      <td>${esc(i.invoice_number || i.id.slice(0, 8))}</td><td>${esc(i.student_id)}</td><td>${esc(i.term)} ${i.year || ''}</td>
      <td>${fmtKes(i.total_amount)}</td><td>${fmtKes(i.balance)}</td><td>${badge(i.status)}</td><td>${esc(i.due_date || '—')}</td>
      <td class="action-btns">
        <button class="btn-sm btn-teal stk-btn" data-inv="${esc(i.id)}" data-stu="${esc(i.student_id)}" data-bal="${i.balance}">STK</button>
      </td>
    </tr>`).join('') || '<tr><td colspan="8">No invoices</td></tr>';
    body.querySelectorAll('.stk-btn').forEach(btn => {
      btn.addEventListener('click', () => openStkModal(btn.dataset.inv, btn.dataset.stu, btn.dataset.bal));
    });
  }

  async function renderTransactions() {
    const body = document.getElementById('transactionsBody');
    const client = getSupabase();
    const { data, error } = await client.from('payments').select('*').order('created_at', { ascending: false }).limit(100);
    if (error) { body.innerHTML = `<tr><td colspan="7">${esc(error.message)}</td></tr>`; return; }
    body.innerHTML = (data || []).map(p => `<tr>
      <td>${esc(paymentDisplayTime(p))}</td>
      <td>${esc(p.student_id)}</td><td>${fmtKes(p.amount)}</td><td>${esc(formatPaymentMethod(p.payment_method))}</td>
      <td>${esc(p.transaction_reference || p.provider_reference || '—')}</td><td>${badge(p.status)}</td>
      <td>${p.status === 'completed' ? `<button class="btn-sm btn-teal" data-rcp="${esc(p.id)}">Receipt</button>` : '—'}</td>
    </tr>`).join('') || '<tr><td colspan="7">No transactions</td></tr>';
    body.querySelectorAll('[data-rcp]').forEach(btn => btn.addEventListener('click', () => downloadReceipt(btn.dataset.rcp)));
  }

  async function renderInstallments() {
    const body = document.getElementById('installmentsBody');
    const client = getSupabase();
    const { data, error } = await client.from('installments').select('*').order('due_date');
    if (error) { body.innerHTML = `<tr><td colspan="7">${esc(error.message)}</td></tr>`; return; }
    body.innerHTML = (data || []).map(i => `<tr>
      <td>${esc(i.student_id)}</td><td>${esc((i.invoice_id || '').slice(0, 8))}</td><td>${esc(i.label || i.installment_number)}</td>
      <td>${fmtKes(i.amount)}</td><td>${fmtKes(i.paid_amount || 0)}</td><td>${esc(i.due_date || '—')}</td><td>${badge(i.status)}</td>
    </tr>`).join('') || '<tr><td colspan="7">No installments</td></tr>';
  }

  async function renderSmsLogs() {
    const body = document.getElementById('smsLogsBody');
    if (!body) return;
    await LBA_DB.refreshAdminSession?.();
    const adminSess = await LBA_DB.getAdminSession?.();
    if (!adminSess?.access_token) {
      body.innerHTML = '<tr><td colspan="6">Sign in with your school admin email (step 1) to view SMS logs. Finance password alone is not enough.</td></tr>';
      return;
    }
    const client = getSupabase();
    if (!client) {
      body.innerHTML = '<tr><td colspan="6">Database not connected.</td></tr>';
      return;
    }
    const { data, error } = await client.from('sms_logs').select('*').order('created_at', { ascending: false }).limit(100);
    if (error) {
      body.innerHTML = `<tr><td colspan="6">${tableMissing(error) ? 'Deploy sms_logs table (finance schema) and run finance-rls-fixes.sql' : esc(error.message)}</td></tr>`;
      return;
    }
    body.innerHTML = (data || []).map(l => `<tr>
      <td>${esc(formatKenyaDateTime(l.created_at))}</td><td>${esc(l.phone_number)}</td><td>${esc(l.student_id || '—')}</td>
      <td>${esc(l.message_type)}</td><td>${badge(l.delivery_status)}</td><td style="max-width:240px;overflow:hidden;text-overflow:ellipsis;" title="${esc(l.message_body)}">${esc(l.message_body)}</td>
    </tr>`).join('') || '<tr><td colspan="6">No SMS logs yet. Logs appear after payment confirmations or reminder sends.</td></tr>';
  }

  async function renderPayMethods() {
    const grid = document.getElementById('payMethodsGrid');
    const methods = await LBA_DB.loadPayMethods();
    grid.innerHTML = (methods || []).map(m => `
      <div class="stat-card"><div style="font-size:1.5rem;">${esc(m.icon)}</div><div class="sc-label">${esc(m.title)}</div><div style="font-size:.85rem;margin-top:8px;color:#264653;font-weight:600;">${esc(m.highlight)}</div><div style="font-size:.78rem;color:#888;margin-top:4px;white-space:pre-line;">${esc(m.detail)}</div></div>
    `).join('') || '<div class="empty-state">No payment methods configured</div>';
  }

  async function renderReports() {
    try {
      let data;
      try {
        data = await callEdge('analytics-engine', { report: 'full' });
      } catch {
        data = await loadFinanceAnalyticsFromDb();
      }
      const fs = data.feeSummary || {};
      document.getElementById('reportStats').innerHTML = `
        <div class="stat-card"><div class="sc-label">Students</div><div class="sc-val">${fs.studentCount || 0}</div></div>
        <div class="stat-card"><div class="sc-label">Collected</div><div class="sc-val">${fmtKes(fs.totalCollected)}</div></div>
        <div class="stat-card"><div class="sc-label">Outstanding</div><div class="sc-val">${fmtKes(fs.totalBalance)}</div></div>`;
      renderChart('chartTrend', 'line', (data.paymentTrend || []).map(m => m.month), (data.paymentTrend || []).map(m => m.collected), 'Trend');
      const bg = fs.byGrade || {};
      const gradeRows = Object.entries(bg);
      document.getElementById('reportGradeBody').innerHTML = gradeRows.length
        ? gradeRows.map(([g, v]) =>
          `<tr><td>${esc(g)}</td><td>${v.count}</td><td>${fmtKes(v.collected)}</td><td>${fmtKes(v.balance)}</td></tr>`
        ).join('')
        : '<tr><td colspan="4">No grade breakdown yet</td></tr>';
    } catch (e) { toast(e.message, 'error'); }
  }

  function openStkModal(invoiceId, studentId, balance) {
    document.getElementById('stkInvoice').innerHTML = `<option value="${esc(invoiceId)}" data-stu="${esc(studentId)}">${esc(invoiceId.slice(0, 8))} — ${fmtKes(balance)}</option>`;
    document.getElementById('stkAmount').value = balance;
    const st = document.getElementById('stkStatus');
    if (st) {
      st.innerHTML =
        '<small style="color:#888;">Direct Daraja STK (finance only). Parent “Pay with Pesapal” redirects to Pesapal first — STK happens there after choosing M-Pesa. ' +
        'Sandbox: whitelist this phone in the <a href="https://developer.safaricom.co.ke" target="_blank" rel="noopener">Daraja portal</a> (Test Credentials).</small>';
    }
    openModal('modalStk');
  }

  async function sendStkPush() {
    if (!financeSession?.token) {
      toast('Unlock finance portal first (finance password)', 'warn');
      showFinanceGate();
      return;
    }
    const sel = document.getElementById('stkInvoice');
    const invoiceId = sel.value;
    const studentId = sel.options[0]?.dataset?.stu;
    const phoneRaw = document.getElementById('stkPhone').value.trim();
    const normalized = normalizeKenyaPhone(phoneRaw);
    const amount = Number(document.getElementById('stkAmount').value);
    const st = document.getElementById('stkStatus');
    const btn = document.getElementById('stkPushBtn');

    if (!phoneRaw) {
      st.textContent = 'Enter the parent M-Pesa phone number.';
      toast(st.textContent, 'error');
      return;
    }
    if (!isValidKenyaPhone(normalized)) {
      st.textContent = 'Invalid phone. Use 07XXXXXXXX, 01XXXXXXXX, or 2547XXXXXXXX.';
      toast(st.textContent, 'error');
      return;
    }
    if (!amount || amount < 1) {
      st.textContent = 'Enter a valid amount (KES 1 or more).';
      toast(st.textContent, 'error');
      return;
    }

    st.textContent = `Sending STK push to ${normalized}…`;
    if (btn) btn.disabled = true;
    try {
      const data = await callEdge('mpesa-stk-push', {
        phone: normalized,
        amount,
        invoiceId,
        studentId,
        accountRef: `INV-${invoiceId.slice(0, 8)}`,
      }, financeHeaders());
      const msg = data.message || 'STK push accepted by M-Pesa.';
      const sandboxNote = data.sandboxHint ? `<br><small style="color:#856404;">${esc(data.sandboxHint)}</small>` : '';
      const checkoutLine = PAY_DEBUG && data.checkoutRequestId
        ? `<br><small>CheckoutRequestID: <code>${esc(data.checkoutRequestId)}</code></small>`
        : '';
      st.innerHTML =
        `<span style="color:#2a9d8f;">${esc(msg)}</span>${checkoutLine}` +
        `<br><small>Approve the prompt on ${esc(data.phone || normalized)}.</small>${sandboxNote}`;
      showPayDiagnostics('stk', {
        phone: data.phone || normalized,
        paymentId: data.paymentId,
        checkoutRequestId: data.checkoutRequestId,
        responseCode: data.responseCode ?? '0',
        sandboxHint: data.sandboxHint,
        warn: !!data.sandboxHint,
      });
      if (!data.sandboxHint) toast(msg, 'success');
      else if (PAY_DEBUG) toast('STK sent (sandbox)', 'warn', 6000);
      pollStkStatus(data.paymentId);
    } catch (e) {
      const errText = e.message || 'STK push failed';
      const retryHint = e.retryBlocked && e.retryAfterSeconds
        ? ` Previous attempt still processing — wait ~${Math.max(1, Math.ceil(e.retryAfterSeconds / 60))} min or cancel the M-Pesa prompt, then retry.`
        : '';
      const wlHint = /whitelist|sandbox test/i.test(errText)
        ? ' Register this exact MSISDN (2547…) under Daraja → Test Credentials, or switch MPESA_BASE_URL to production for live SIMs.'
        : '';
      st.innerHTML =
        `<span style="color:#e76f51;">${esc(errText)}</span>` +
        (retryHint ? `<br><small>${esc(retryHint.trim())}</small>` : '') +
        (PAY_DEBUG ? `<br><small>See mpesa-stk-push logs and finance_logs.${esc(wlHint)}</small>` : (wlHint ? `<br><small>${esc(wlHint.trim())}</small>` : ''));
      toast(errText + retryHint, e.retryBlocked ? 'warn' : 'error', e.retryBlocked ? 9000 : 4000);
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  function pollStkStatus(paymentId) {
    let n = 0;
    const t = setInterval(async () => {
      n++;
      const client = getSupabase();
      const { data } = await client.from('payments').select('status').eq('id', paymentId).single();
      if (
        data?.status === 'completed' ||
        data?.status === 'failed' ||
        data?.status === 'cancelled' ||
        n > 30
      ) {
        clearInterval(t);
        renderTransactions();
        const done = data?.status === 'completed';
        if (done) tryGenerateReceipt(paymentId, { silent: true });
        toast(done ? 'Payment completed' : 'STK session ended', done ? 'success' : 'warn');
      }
    }, 3000);
  }

  async function saveInvoice() {
    const client = getSupabase();
    const studentId = document.getElementById('invStudent').value;
    const total = Number(document.getElementById('invTotal').value);
    const term = document.getElementById('invTerm').value;
    const year = Number(document.getElementById('invYear').value);
    const due = document.getElementById('invDue').value;
    const instParts = document.getElementById('invInstallments').value.split(',').map(s => Number(s.trim())).filter(n => n > 0);

    const feeStructureId = document.getElementById('invFeeStruct').value || null;

    const { data: inv, error } = await client.from('invoices').insert({
      student_id: studentId,
      fee_structure_id: feeStructureId,
      term,
      year,
      total_amount: total,
      amount_paid: 0,
      status: 'unpaid',
      due_date: due || null,
    }).select().single();

    if (error) { toast(error.message, 'error'); return; }

    if (instParts.length) {
      const rows = instParts.map((amt, idx) => ({
        invoice_id: inv.id,
        student_id: studentId,
        label: `Installment ${idx + 1}`,
        installment_number: idx + 1,
        amount: amt,
        paid_amount: 0,
        status: 'pending',
        due_date: due || null,
      }));
      await client.from('installments').insert(rows);
    }
    closeModal('modalInvoice');
    toast('Invoice created', 'success');
    renderInvoices();
    renderInstallments();
  }

  async function saveFeeStruct() {
    const client = getSupabase();
    const name = document.getElementById('fsName').value;
    const total = Number(document.getElementById('fsTotal').value);
    const { error } = await client.from('fee_structures').insert({
      name,
      grade: document.getElementById('fsGrade').value,
      term: document.getElementById('fsTerm').value,
      year: Number(document.getElementById('fsYear').value),
      line_items: [{ label: name || 'Fees', amount: total }],
      is_active: document.getElementById('fsActive').value === 'true',
    });
    if (error) { toast(error.message, 'error'); return; }
    closeModal('modalFeeStruct');
    toast('Fee structure saved', 'success');
    renderFeeStructures();
  }

  async function recordManualPay() {
    try {
      const data = await callEdge('verify-payment', {
        mode: 'manual',
        admissionNo: document.getElementById('manAdmNo').value.trim(),
        amount: Number(document.getElementById('manAmount').value),
        mpesaCode: document.getElementById('manMpesaCode').value.trim() || undefined,
        paidBy: document.getElementById('manPaidBy').value.trim(),
      });
      toast(data.message || 'Payment recorded', 'success');
      closeModal('modalManualPay');
      renderTransactions();
      if (data.paymentId) await tryGenerateReceipt(data.paymentId, { silent: true });
    } catch (e) { toast(e.message, 'error'); }
  }

  async function sendReminders() {
    const mode = document.getElementById('remMode').value;
    const body = { mode, admissionNo: document.getElementById('remAdmNo').value.trim(), customMessage: document.getElementById('remCustom').value.trim() };
    try {
      const data = await callEdge('reminder-service', body);
      document.getElementById('remResult').textContent = `Sent: ${data.sent || 0}, Failed: ${data.failed || 0}, Skipped: ${data.skipped || 0}`;
      toast('Reminder batch complete', 'success');
      renderSmsLogs();
    } catch (e) { toast(e.message, 'error'); }
  }

  async function rotateFinancePassword() {
    if (!isFinanceTokenValid()) {
      toast('Unlock the finance portal before changing the finance password.', 'error');
      showFinanceGate();
      return;
    }
    const currentPassword = document.getElementById('rotCurrent')?.value || '';
    const newPassword = document.getElementById('rotNew')?.value || '';
    const confirmNewPassword = document.getElementById('rotConfirm')?.value || '';
    if (!currentPassword || !newPassword || !confirmNewPassword) {
      toast('Enter current, new, and confirm passwords.', 'error');
      return;
    }
    const adminEmail = await getFinanceAdminEmailForApi();
    if (!adminEmail) {
      toast('Admin session expired. Sign in again from the finance portal login screen.', 'error');
      return;
    }
    try {
      const data = await financeAuth('rotate', {
        currentPassword,
        newPassword,
        confirmNewPassword,
        adminEmail,
      });
      if (data.ok) {
        toast('Finance password updated', 'success');
        document.getElementById('rotCurrent').value = '';
        document.getElementById('rotNew').value = '';
        document.getElementById('rotConfirm').value = '';
      } else {
        toast(data.error || 'Failed', 'error');
      }
    } catch (e) {
      toast(e.message || 'Could not update finance password.', 'error');
    }
  }

  async function populateInvoiceModal() {
    const students = await LBA_DB.loadStudents();
    const sel = document.getElementById('invStudent');
    sel.innerHTML = Object.entries(students || {}).map(([k, s]) => `<option value="${esc(k)}">${esc(s.name)} (${esc(k)})</option>`).join('');
    const client = getSupabase();
    const { data: fs } = await client.from('fee_structures').select('*').eq('is_active', true);
    const fsSel = document.getElementById('invFeeStruct');
    fsSel.innerHTML = '<option value="">— Manual —</option>' + (fs || []).map(f => `<option value="${esc(f.id)}" data-total="${f.total_amount}" data-term="${esc(f.term)}">${esc(f.name)} — ${fmtKes(f.total_amount)}</option>`).join('');
    fsSel.onchange = () => {
      const o = fsSel.options[fsSel.selectedIndex];
      if (o?.dataset?.total) {
        document.getElementById('invTotal').value = o.dataset.total;
        document.getElementById('invTerm').value = o.dataset.term || '';
      }
    };
  }

  function setupFinanceRealtime() {
    const client = getSupabase();
    if (!client) return;
    ['payments', 'invoices', 'sms_logs'].forEach(table => {
      const ch = client.channel(`fin-${table}`).on('postgres_changes', { event: '*', schema: 'public', table }, () => {
        if (!isFinanceTokenValid()) return;
        renderTransactions();
        renderInvoices();
        renderFinDashboard();
        if (table === 'sms_logs') renderSmsLogs();
      }).subscribe();
      realtimeChannels.push(ch);
    });
  }

  function bindFinanceNav() {
    const titles = { dashboard: 'Finance Dashboard', fees: 'Fee Structures', invoices: 'Invoices', transactions: 'Transactions', installments: 'Installments', reports: 'Reports', reminders: 'Reminders', paymethods: 'Payment Methods', smslogs: 'SMS Logs', qradmin: 'QR Verification', security: 'Security' };
    document.querySelectorAll('[data-fpage]').forEach(btn => {
      btn.addEventListener('click', () => {
        if (!isFinanceTokenValid()) { showFinanceGate(); return; }
        resetFinanceIdle();
        document.querySelectorAll('[data-fpage]').forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
        document.querySelectorAll('[id^="fpage-"]').forEach(p => p.classList.remove('active'));
        document.getElementById('fpage-' + btn.dataset.fpage)?.classList.add('active');
        document.getElementById('finPageTitle').textContent = titles[btn.dataset.fpage] || btn.dataset.fpage;
        if (btn.dataset.fpage === 'reports') renderReports();
        if (btn.dataset.fpage === 'smslogs') renderSmsLogs();
      });
    });
  }

  function bindEvents() {
    if (!IS_FINANCE) {
      document.getElementById('pLoginBtn')?.addEventListener('click', parentLogin);
      document.getElementById('pLegacyToggle')?.addEventListener('click', () => setParentLoginMode(!parentLegacyMode));
      document.getElementById('pLogoutBtn')?.addEventListener('click', async () => {
        await LBA_DB.parentLogout?.();
        clearParentSession();
        location.reload();
      });
      document.querySelectorAll('#parentTabs .inner-tab').forEach(tab => {
        tab.addEventListener('click', () => {
          document.querySelectorAll('#parentTabs .inner-tab').forEach(t => t.classList.remove('active'));
          tab.classList.add('active');
          document.querySelectorAll('.parent-panel').forEach(p => p.style.display = 'none');
          document.getElementById('ptab-' + tab.dataset.ptab).style.display = 'block';
        });
      });
      document.getElementById('payPesapalBtn')?.addEventListener('click', payWithPesapal);
      document.getElementById('payMpesaStkBtn')?.addEventListener('click', payWithParentMpesa);
      document.getElementById('pesapalStepsPayBtn')?.addEventListener('click', () => {
        closeModal('modalPesapalMpesaSteps');
        payWithPesapal();
      });
      document.getElementById('qrVerifyBtn')?.addEventListener('click', async () => {
        document.getElementById('qrVerifyResult').innerHTML = await verifyQr(document.getElementById('qrVerifyInput').value.trim());
      });
    }

    document.getElementById('adminQrBtn')?.addEventListener('click', async () => {
      document.getElementById('adminQrResult').innerHTML = await verifyQr(document.getElementById('adminQrInput').value.trim());
    });

    async function financeAdminLogin() {
      const err = document.getElementById('admLoginErr');
      const btn = document.getElementById('admLoginBtn');
      if (err) err.style.display = 'none';
      const email = document.getElementById('admEmail')?.value?.trim() || '';
      const password = document.getElementById('admPass')?.value || '';
      if (!email || !password) {
        if (err) {
          err.textContent = 'Enter your school admin email and Supabase password (not the finance password).';
          err.style.display = 'block';
        }
        return;
      }
      if (btn) { btn.disabled = true; btn.innerHTML = '<i class="fas fa-spinner fa-spin"></i> Signing in…'; }
      try {
        const res = await LBA_DB.adminLogin(email, password);
        if (res.ok && !res.needsMfa) {
          setFinAdminLoginPhase('password');
          await initFinanceAdmin();
        } else if (res.needsMfa) {
          setFinAdminLoginPhase('mfa');
          document.getElementById('admMfaCode').value = '';
          if (err) {
            err.textContent = 'Enter your 6-digit authenticator code to continue.';
            err.style.display = 'block';
          }
        } else if (err) {
          err.textContent = res.error || 'Admin login failed';
          err.style.display = 'block';
        }
      } finally {
        if (btn) {
          btn.disabled = false;
          btn.innerHTML = '<i class="fas fa-sign-in-alt"></i> &nbsp;Sign In';
        }
      }
    }

    async function financeAdminMfaVerify() {
      const err = document.getElementById('admLoginErr');
      const btn = document.getElementById('admMfaVerifyBtn');
      if (err) err.style.display = 'none';
      const code = document.getElementById('admMfaCode')?.value || '';
      if (btn) { btn.disabled = true; btn.innerHTML = '<i class="fas fa-spinner fa-spin"></i> Verifying…'; }
      try {
        const res = await LBA_DB.adminVerifyMfaCode(code);
        if (res.ok) {
          setFinAdminLoginPhase('password');
          await initFinanceAdmin();
        } else if (err) {
          err.textContent = res.error || 'Invalid authenticator code.';
          err.style.display = 'block';
        }
      } finally {
        if (btn) {
          btn.disabled = false;
          btn.innerHTML = '<i class="fas fa-check"></i> &nbsp;Verify &amp; continue';
        }
      }
    }

    async function submitFinanceVerify() {
      clearFinanceGateError();
      const adminEmail = await requireFinanceAdminEmail();
      if (!adminEmail) return;

      const password = document.getElementById('finVerifyPass')?.value || '';
      if (!password) {
        showFinanceGateError('Enter your finance password.');
        return;
      }

      const btn = document.getElementById('finVerifyBtn');
      if (btn) { btn.disabled = true; btn.textContent = 'Verifying…'; }
      try {
        const data = await financeAuth('verify', { password, adminEmail });
        if (data.ok && data.token) {
          saveFinanceSession({ token: data.token, lastActivity: Date.now(), adminEmail });
          document.getElementById('financeGate').classList.remove('open');
          clearFinanceGateError();
          toast('Finance portal unlocked', 'success');
          setFinanceUnlocked(true);
          await loadFinanceData();
          setupFinanceRealtime();
        } else {
          showFinanceGateError(data.error || 'Invalid finance password.');
        }
      } catch (e) {
        showFinanceGateError(e.message || 'Could not verify finance password.');
      } finally {
        if (btn) { btn.disabled = false; btn.textContent = 'Unlock Finance Portal'; }
      }
    }

    async function submitFinanceSetup() {
      clearFinanceGateError();
      const adminEmail = await requireFinanceAdminEmail();
      if (!adminEmail) return;

      const password = document.getElementById('finSetupPass')?.value || '';
      const confirmPassword = document.getElementById('finSetupConfirm')?.value || '';
      if (!password || !confirmPassword) {
        showFinanceGateError('Enter and confirm your new finance password.');
        return;
      }

      const btn = document.getElementById('finSetupBtn');
      if (btn) { btn.disabled = true; btn.textContent = 'Setting up…'; }
      try {
        const data = await financeAuth('setup', { password, confirmPassword, adminEmail });
        if (data.ok && data.token) {
          saveFinanceSession({ token: data.token, lastActivity: Date.now(), adminEmail });
          document.getElementById('financeGate').classList.remove('open');
          clearFinanceGateError();
          toast('Finance password configured', 'success');
          setFinanceUnlocked(true);
          await loadFinanceData();
          setupFinanceRealtime();
        } else {
          showFinanceGateError(data.error || 'Finance password setup failed.');
        }
      } catch (e) {
        showFinanceGateError(e.message || 'Could not set up finance password.');
      } finally {
        if (btn) { btn.disabled = false; btn.textContent = 'Set Up Finance Password'; }
      }
    }

    if (IS_FINANCE) {
      document.getElementById('admLoginBtn')?.addEventListener('click', financeAdminLogin);
      document.getElementById('admMfaVerifyBtn')?.addEventListener('click', financeAdminMfaVerify);
      document.getElementById('admMfaBackBtn')?.addEventListener('click', () => {
        setFinAdminLoginPhase('password');
        document.getElementById('admMfaCode').value = '';
        const err = document.getElementById('admLoginErr');
        if (err) err.style.display = 'none';
      });
      ['admEmail', 'admPass'].forEach(id => {
        document.getElementById(id)?.addEventListener('keydown', e => {
          if (e.key === 'Enter') { e.preventDefault(); financeAdminLogin(); }
        });
      });
      document.getElementById('admMfaCode')?.addEventListener('keydown', e => {
        if (e.key === 'Enter') { e.preventDefault(); financeAdminMfaVerify(); }
      });
    }

    document.getElementById('finVerifyBtn')?.addEventListener('click', submitFinanceVerify);
    document.getElementById('finSetupBtn')?.addEventListener('click', submitFinanceSetup);
    document.getElementById('finVerifyPass')?.addEventListener('keydown', e => {
      if (e.key === 'Enter') { e.preventDefault(); submitFinanceVerify(); }
    });
    ['finSetupPass', 'finSetupConfirm'].forEach(id => {
      document.getElementById(id)?.addEventListener('keydown', e => {
        if (e.key === 'Enter') { e.preventDefault(); submitFinanceSetup(); }
      });
    });

    document.getElementById('finLockBtn')?.addEventListener('click', () => { clearFinanceSession(); showFinanceGate(); });
    document.getElementById('finAdminLogout')?.addEventListener('click', async () => {
      clearFinanceSession();
      await LBA_DB.adminLogout();
      location.href = 'admin.html';
    });

    document.getElementById('btnAddInvoice')?.addEventListener('click', async () => { await populateInvoiceModal(); openModal('modalInvoice'); });
    document.getElementById('saveInvoiceBtn')?.addEventListener('click', saveInvoice);
    document.getElementById('btnAddFeeStruct')?.addEventListener('click', () => openModal('modalFeeStruct'));
    document.getElementById('saveFeeStructBtn')?.addEventListener('click', saveFeeStruct);
    document.getElementById('btnManualPay')?.addEventListener('click', () => openModal('modalManualPay'));
    document.getElementById('saveManualPayBtn')?.addEventListener('click', recordManualPay);
    document.getElementById('stkPushBtn')?.addEventListener('click', sendStkPush);
    document.getElementById('btnSendReminders')?.addEventListener('click', sendReminders);
    document.getElementById('btnRefreshReports')?.addEventListener('click', renderReports);
    document.getElementById('btnRotateFin')?.addEventListener('click', rotateFinancePassword);
    document.getElementById('invSearch')?.addEventListener('input', renderInvoices);

    document.querySelectorAll('[data-close]').forEach(btn => btn.addEventListener('click', () => closeModal(btn.dataset.close)));
    document.querySelectorAll('.modal-ov').forEach(m => m.addEventListener('click', e => { if (e.target === m) m.classList.remove('open'); }));

    ['click', 'keydown', 'scroll'].forEach(ev => document.addEventListener(ev, () => { if (isFinanceTokenValid()) resetFinanceIdle(); }, { passive: true }));
  }

  async function initParentPortal() {
    document.getElementById('parentShell').style.display = 'block';
    setParentLoginMode(true);
    handlePesapalCallback();
    loadParentSession();

    if (isLegacyParentSession(parentSession)) {
      try { await getSupabase().auth.signOut(); } catch (_) {}
    } else {
      const restored = await LBA_DB.restoreParentAuthSession?.();
      if (restored?.student) {
        const rows = await loadParentChildrenRows(restored.children || [restored.student.admissionNo]);
        if (rows.length) {
          parentChildren = rows;
          const adm = String(restored.student.admissionNo || restored.student.admission_no || '').toUpperCase();
          activeStudent = rows.find(c => studentAdmissionNo(c) === adm) || rows[0];
          saveParentSession({
            authMode: 'supabase',
            userId: restored.userId,
            email: restored.email,
            parentId: restored.userId,
            admissionNo: adm,
            children: restored.children || rows.map(c => studentAdmissionNo(c)),
          });
          showParentDash(URL_PARAMS.get('tab'));
          updatePortalBackLink();
          document.getElementById('loadingOverlay').style.display = 'none';
          return;
        }
      }
    }

    if (parentSession) {
      const client = getSupabase();
      if (parentSession.authMode === 'supabase' && parentSession.children?.length) {
        const rows = await loadParentChildrenRows(parentSession.children);
        parentChildren = rows;
        activeStudent = rows.find(c => c.admission_no === parentSession.admissionNo) || rows[0];
      } else if (parentSession.parentId) {
        const { data: siblings } = await client.from('students').select('*').eq('parent_id', parentSession.parentId);
        parentChildren = siblings || [];
        activeStudent = parentChildren.find(c => c.admission_no === parentSession.admissionNo) || parentChildren[0];
      }
      if (activeStudent) showParentDash(URL_PARAMS.get('tab'));
    }
    updatePortalBackLink();
    document.getElementById('loadingOverlay').style.display = 'none';
  }

  async function init() {
    if (window.__LBA_BLOCK_BOOT__) return;
    if (typeof LBA_DB === 'undefined') {
      document.getElementById('loadingOverlay').innerHTML =
        '<div class="lo-text" style="max-width:520px;text-align:center;line-height:1.5;padding:0 20px;">Supabase.js failed to load. Open <a href="http://localhost:8080/payment.html" style="color:#7fdbca">http://localhost:8080/payment.html</a> from the project root.</div>';
      return;
    }
    if (!LBA_DB.isConfigured()) {
      document.getElementById('loadingOverlay').innerHTML = '<div class="lo-text">Supabase not configured. Edit Supabase.js first.</div>';
      return;
    }
    getSupabase();
    settings = (await LBA_DB.loadSettings()) || {};
    document.title = (settings.name || 'School') + ' — Finance & Payments';
    bindEvents();
    bindFinanceNav();

    if (IS_FINANCE) await initFinanceAdmin();
    else await initParentPortal();
    handleVerificationCodeUrl();
  }

  /** Re-enable pay/STK buttons when user returns via browser Back from Pesapal (bfcache). */
  window.addEventListener('pageshow', resetPayButtonState);

  document.addEventListener('DOMContentLoaded', init);
})();
