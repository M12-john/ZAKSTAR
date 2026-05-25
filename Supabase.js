// Little Bloom Academy — Supabase Client

const SUPABASE_URL      = 'https://nacwwkqmnghqbbshnvsw.supabase.co';
const SUPABASE_ANON_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Im5hY3d3a3FtbmdocWJic2hudnN3Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3Nzg1NjkwOTgsImV4cCI6MjA5NDE0NTA5OH0.ttq4yOKm1KXo8vVpMQZujOHL2DE6uLeoHV1qbvRei2s';

const SUPABASE_CONFIGURED =
  SUPABASE_ANON_KEY !== 'YOUR_ANON_KEY_HERE' &&
  SUPABASE_ANON_KEY.length > 20;

let _supabase = null;
if (SUPABASE_CONFIGURED) {
  try {
    _supabase = window.supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
      auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: false },
    });
    console.log('%c[LBA] ✓ Supabase connected', 'color:#2a9d8f;font-weight:700;');
  } catch(e) {
    console.error('[LBA] Supabase init failed:', e.message);
  }
} else {
  console.warn('%c[LBA] ⚠ Supabase not configured', 'color:#e76f51;font-weight:700;');
}

// ════════════════════════════════════════════════════════════════
//  SAFE DB WRAPPER — no artificial timeout, full error logging
// ════════════════════════════════════════════════════════════════
async function dbQuery(fn, fallback, label) {
  if (!_supabase) {
    console.warn(`[LBA] skipped (${label}) — Supabase not ready`);
    return fallback;
  }
  try {
    return await fn();
  } catch(e) {
    console.error(`[LBA] error (${label}):`, e.message);
    return fallback;
  }
}

// ════════════════════════════════════════════════════════════════
//  AUTH
// ════════════════════════════════════════════════════════════════
async function adminRequiresMfaStep() {
  if (!_supabase) return false;
  try {
    const { data: aal, error } = await _supabase.auth.mfa.getAuthenticatorAssuranceLevel();
    if (error) {
      console.warn('[LBA] MFA assurance check:', error.message);
      return false;
    }
    return aal?.currentLevel === 'aal1' && aal?.nextLevel === 'aal2';
  } catch (e) {
    console.warn('[LBA] MFA assurance check failed:', e.message);
    return false;
  }
}

/** After password sign-in or restored session: true if TOTP verification still required */
async function adminSessionNeedsMfa() {
  return adminRequiresMfaStep();
}

async function getVerifiedTotpFactor() {
  if (!_supabase) return null;
  try {
    const { data, error } = await _supabase.auth.mfa.listFactors();
    if (error || !data) return null;
    const totp = (data.totp || []).find((f) => f.status === 'verified');
    return totp || null;
  } catch (e) {
    return null;
  }
}

/**
 * Complete sign-in after password when MFA is enrolled (aal1 → aal2).
 */
async function adminVerifyMfaCode(code) {
  if (!_supabase) return { ok: false, error: 'Supabase not configured.' };
  const factor = await getVerifiedTotpFactor();
  if (!factor) return { ok: false, error: 'No verified authenticator. Sign in again or enroll MFA in the Dashboard.' };
  const trimmed = String(code || '').replace(/\s/g, '');
  if (!/^\d{6}$/.test(trimmed)) return { ok: false, error: 'Enter the 6-digit code from your app.' };
  try {
    const { data: ch, error: chErr } = await _supabase.auth.mfa.challenge({ factorId: factor.id });
    if (chErr || !ch?.id) return { ok: false, error: chErr?.message || 'Could not start MFA challenge.' };
    const { error: vErr } = await _supabase.auth.mfa.verify({
      factorId: factor.id,
      challengeId: ch.id,
      code: trimmed,
    });
    if (vErr) return { ok: false, error: vErr.message };
    console.log('%c[LBA] ✓ MFA verified', 'color:#2a9d8f;font-weight:700;');
    return { ok: true, error: null };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

/**
 * Start TOTP enrollment (shows QR + secret). Complete with adminCompleteTotpEnrollment.
 */
async function adminStartTotpEnrollment(friendlyName) {
  if (!_supabase) return { ok: false, error: 'Supabase not configured.' };
  try {
    const { data, error } = await _supabase.auth.mfa.enroll({
      factorType: 'totp',
      friendlyName: friendlyName || 'Authenticator app',
    });
    if (error) return { ok: false, error: error.message };
    return {
      ok: true,
      factorId: data.id,
      qrCode: data.totp?.qr_code || '',
      secret: data.totp?.secret || '',
      uri: data.totp?.uri || '',
    };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

/**
 * Confirm enrollment with a code from the authenticator app.
 */
async function adminCompleteTotpEnrollment(factorId, code) {
  if (!_supabase) return { ok: false, error: 'Supabase not configured.' };
  const trimmed = String(code || '').replace(/\s/g, '');
  if (!/^\d{6}$/.test(trimmed)) return { ok: false, error: 'Enter the 6-digit code.' };
  try {
    const { error } = await _supabase.auth.mfa.challengeAndVerify({
      factorId,
      code: trimmed,
    });
    if (error) return { ok: false, error: error.message };
    console.log('%c[LBA] ✓ MFA enrollment complete', 'color:#2a9d8f;font-weight:700;');
    return { ok: true, error: null };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

async function adminHasTotpEnrolled() {
  const f = await getVerifiedTotpFactor();
  return !!f;
}

/** Admin sign-in via Supabase Auth (email + password). No parent_students check. */
async function adminLogin(email, password) {
  if (!_supabase) return { ok: false, error: 'Supabase not configured. Check supabase.js.', needsMfa: false };
  const e = String(email || '').trim();
  const p = String(password || '');
  if (!e || !p) return { ok: false, error: 'Email and password are required.', needsMfa: false };

  try {
    const { data, error } = await _supabase.auth.signInWithPassword({ email: e, password: p });
    if (error || !data?.user) {
      return { ok: false, error: error?.message || 'Invalid email or password.', needsMfa: false };
    }
    const needsMfa = await adminRequiresMfaStep();
    console.log(
      '%c[LBA] ✓ Admin password accepted',
      'color:#2a9d8f;font-weight:700;',
      data.user.email,
      needsMfa ? '(MFA required)' : ''
    );
    return { ok: true, error: null, needsMfa, user: data.user };
  } catch (err) {
    return { ok: false, error: err.message || 'Login failed.', needsMfa: false };
  }
}

async function adminLogout() {
  if (_supabase) { try { await _supabase.auth.signOut(); } catch(e) {} }
  return true;
}

async function getAdminSession() {
  if (!_supabase) return null;
  try {
    const { data } = await _supabase.auth.getSession();
    return data?.session?.user ? data.session : null;
  } catch(e) { return null; }
}

/** Refresh Supabase session (e.g. after opening finance portal from admin.html). */
async function refreshAdminSession() {
  if (!_supabase) return null;
  try {
    const { data: current } = await _supabase.auth.getSession();
    if (!current?.session) return null;
    const { data, error } = await _supabase.auth.refreshSession();
    if (error) {
      console.warn('[LBA] refreshAdminSession:', error.message);
      return current.session;
    }
    return data?.session?.user ? data.session : current.session;
  } catch (e) {
    console.warn('[LBA] refreshAdminSession failed:', e.message);
    return getAdminSession();
  }
}

/** Email for the signed-in admin (finance edge functions, logging). */
async function getAdminAuthEmail() {
  const session = await getAdminSession();
  return session?.user?.email || '';
}

/** Shared Supabase client (avoid duplicate auth clients on payment.html). */
function getSupabaseClient() {
  return _supabase;
}

/**
 * Finance portal step-1: must be an admin Supabase session (not a parent portal account).
 * Parents are linked in parent_students; school admins are not.
 */
async function resolveFinanceAdminEmail() {
  if (!_supabase) {
    return {
      ok: false, email: '', error: 'Supabase not configured.',
      needsAdminLogin: true, needsMfa: false, isParentSession: false,
    };
  }
  await refreshAdminSession();
  const session = await getAdminSession();
  if (!session?.user) {
    return {
      ok: false,
      email: '',
      error: 'Sign in with your school admin email and password (not the finance password).',
      needsAdminLogin: true,
      needsMfa: false,
      isParentSession: false,
    };
  }
  const links = await loadParentStudentLinks(session.user.id);
  if (links.length > 0) {
    return {
      ok: false,
      email: '',
      error: 'You are signed in as a parent. Sign out and use school admin credentials for the finance portal.',
      needsAdminLogin: true,
      needsMfa: false,
      isParentSession: true,
    };
  }
  if (await adminSessionNeedsMfa()) {
    return {
      ok: false,
      email: session.user.email || '',
      error: 'Two-factor authentication is required. Enter your 6-digit authenticator code below.',
      needsAdminLogin: false,
      needsMfa: true,
      isParentSession: false,
    };
  }
  const email = session.user.email
    || session.user.user_metadata?.email
    || '';
  return {
    ok: true,
    email,
    error: null,
    needsAdminLogin: false,
    needsMfa: false,
    isParentSession: false,
  };
}

async function updateCredentials(updates) {
  if (!_supabase) return { error: 'Supabase not configured.' };
  try {
    const { data, error } = await _supabase.auth.updateUser(updates);
    if (error) return { error };
    return { data, error: null };
  } catch(e) { return { error: e.message }; }
}

// ════════════════════════════════════════════════════════════════
//  PARENT PORTAL LOGIN
//  Primary: Supabase Auth email/password + parent_students links
//  Legacy:  admission_no + parent_id on students table (anon RLS)
// ════════════════════════════════════════════════════════════════
async function portalLogin(admissionNo, parentID) {
  if (!_supabase) return null;
  try {
    const { data, error } = await _supabase
      .from('students').select('*')
      .eq('admission_no', admissionNo.trim().toUpperCase())
      .eq('parent_id',    parentID.trim().toUpperCase())
      .single();
    if (error || !data) return null;
    return normalizeStudent(data);
  } catch(e) { console.error('[LBA] portalLogin:', e.message); return null; }
}

async function loadParentStudentLinks(userId) {
  if (!_supabase || !userId) return [];
  try {
    const { data, error } = await _supabase
      .from('parent_students')
      .select('student_id, relationship')
      .eq('parent_user_id', userId);
    if (error) {
      if (error.code === '42P01' || /does not exist|relation/i.test(error.message || '')) return [];
      throw error;
    }
    return data || [];
  } catch (e) {
    console.error('[LBA] loadParentStudentLinks:', e.message);
    return [];
  }
}

async function loadStudentRowByAdmission(admissionNo) {
  if (!_supabase) return null;
  try {
    const { data, error } = await _supabase
      .from('students').select('*')
      .eq('admission_no', admissionNo.trim().toUpperCase())
      .single();
    if (error || !data) return null;
    return data;
  } catch (e) {
    console.error('[LBA] loadStudentRowByAdmission:', e.message);
    return null;
  }
}

/** Sign in parent via Supabase Auth; requires parent_students rows for the user. */
async function parentLogin(email, password) {
  if (!_supabase) return { ok: false, error: 'Supabase not configured.' };
  const e = String(email || '').trim();
  const p = String(password || '');
  if (!e || !p) return { ok: false, error: 'Email and password are required.' };

  try {
    const { data, error } = await _supabase.auth.signInWithPassword({ email: e, password: p });
    if (error || !data?.user) {
      return { ok: false, error: error?.message || 'Invalid email or password.' };
    }

    const links = await loadParentStudentLinks(data.user.id);
    if (!links.length) {
      try { await _supabase.auth.signOut(); } catch (_) {}
      return {
        ok: false,
        error: 'No students are linked to this account. Ask the school to link your email in parent_students.',
      };
    }

    const children = links.map((l) => String(l.student_id).trim().toUpperCase());
    const admissionNo = children[0];
    const row = await loadStudentRowByAdmission(admissionNo);
    if (!row) {
      try { await _supabase.auth.signOut(); } catch (_) {}
      return { ok: false, error: 'Linked student record not found. Contact the school office.' };
    }

    saveParentPortalSession({
      authMode: 'supabase',
      userId: data.user.id,
      email: data.user.email || e,
      admissionNo,
      parentId: data.user.id,
      children,
    });

    return {
      ok: true,
      student: normalizeStudent(row),
      user: data.user,
      children,
      authMode: 'supabase',
    };
  } catch (err) {
    return { ok: false, error: err.message || 'Login failed.' };
  }
}

/** Restore parent portal after page reload when Supabase session is still valid. */
async function restoreParentAuthSession() {
  if (!_supabase) return null;
  try {
    const { data } = await _supabase.auth.getSession();
    const user = data?.session?.user;
    if (!user) return null;

    const links = await loadParentStudentLinks(user.id);
    if (!links.length) return null;

    const children = links.map((l) => String(l.student_id).trim().toUpperCase());
    const stored = loadParentPortalSession();
    const admissionNo =
      stored?.admissionNo && children.includes(stored.admissionNo)
        ? stored.admissionNo
        : children[0];

    const row = await loadStudentRowByAdmission(admissionNo);
    if (!row) return null;

    saveParentPortalSession({
      authMode: 'supabase',
      userId: user.id,
      email: user.email || stored?.email || '',
      admissionNo,
      parentId: user.id,
      children,
    });

    return {
      student: normalizeStudent(row),
      userId: user.id,
      email: user.email,
      children,
      authMode: 'supabase',
    };
  } catch (e) {
    console.warn('[LBA] restoreParentAuthSession:', e.message);
    return null;
  }
}

async function parentLogout() {
  if (_supabase) {
    try { await _supabase.auth.signOut(); } catch (_) {}
  }
  clearParentPortalSession();
  return true;
}

const PARENT_PORTAL_SESSION_KEY = 'lba_parent_session';
const PARENT_PAYMENT_RETURN_KEY = 'lba_payment_return';

async function loadStudentsByParentId(parentID) {
  if (!_supabase) return [];
  try {
    const { data, error } = await _supabase
      .from('students').select('admission_no')
      .eq('parent_id', parentID.trim().toUpperCase());
    if (error) throw error;
    return (data || []).map(r => r.admission_no);
  } catch(e) {
    console.error('[LBA] loadStudentsByParentId:', e.message);
    return [];
  }
}

function saveParentPortalSession({ parentId, admissionNo, children, authMode, userId, email }) {
  const mode = authMode || 'legacy';
  const pid = (parentId || '').toString().trim();
  sessionStorage.setItem(PARENT_PORTAL_SESSION_KEY, JSON.stringify({
    authMode: mode,
    userId: userId || '',
    email: email || '',
    parentId: mode === 'legacy' ? pid.toUpperCase() : pid,
    admissionNo: (admissionNo || '').trim().toUpperCase(),
    children: Array.isArray(children) ? children.map(c => String(c).trim().toUpperCase()) : [],
  }));
}

function loadParentPortalSession() {
  try {
    const raw = sessionStorage.getItem(PARENT_PORTAL_SESSION_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch { return null; }
}

function clearParentPortalSession() {
  sessionStorage.removeItem(PARENT_PORTAL_SESSION_KEY);
  sessionStorage.removeItem(PARENT_PAYMENT_RETURN_KEY);
}

function setParentPaymentReturnUrl(url) {
  if (url) sessionStorage.setItem(PARENT_PAYMENT_RETURN_KEY, url);
  else sessionStorage.removeItem(PARENT_PAYMENT_RETURN_KEY);
}

function getParentPaymentReturnUrl() {
  return sessionStorage.getItem(PARENT_PAYMENT_RETURN_KEY) || '';
}

async function bridgeParentPortalSession(admissionNo, parentID) {
  const adm = admissionNo.trim().toUpperCase();
  const stored = loadParentPortalSession();
  if (stored?.authMode === 'supabase' && stored.userId) {
    const children = stored.children?.length ? stored.children : [adm];
    saveParentPortalSession({
      authMode: 'supabase',
      userId: stored.userId,
      email: stored.email,
      parentId: stored.userId,
      admissionNo: adm,
      children: children.includes(adm) ? children : [adm, ...children],
    });
    return { parentId: stored.userId, admissionNo: adm, children, authMode: 'supabase' };
  }
  const pid = parentID.trim().toUpperCase();
  let children = await loadStudentsByParentId(pid);
  if (!children.length) children = [adm];
  saveParentPortalSession({ authMode: 'legacy', parentId: pid, admissionNo: adm, children });
  return { parentId: pid, admissionNo: adm, children, authMode: 'legacy' };
}

// ════════════════════════════════════════════════════════════════
//  STUDENTS
// ════════════════════════════════════════════════════════════════
async function loadStudents() {
  return dbQuery(async () => {
    const { data, error } = await _supabase
      .from('students').select('*').order('created_at', { ascending: true });
    if (error) throw error;
    console.log(`[LBA] students: ${(data||[]).length} rows`);
    const result = {};
    (data || []).forEach(row => { result[row.admission_no] = normalizeStudent(row); });
    return result;
  }, null, 'students');
}

async function saveStudent(admNo, s) {
  if (!_supabase) throw new Error('Supabase not configured');
  const { error } = await _supabase.from('students')
    .upsert(denormalizeStudent(admNo, s), { onConflict: 'admission_no' });
  if (error) throw error;
}

async function deleteStudent(admNo) {
  if (!_supabase) throw new Error('Supabase not configured');
  const { error } = await _supabase.from('students').delete().eq('admission_no', admNo);
  if (error) throw error;
}

function normalizeStudent(row) {
  return {
    admissionNo:         row.admission_no          || '',
    photo:              row.photo                 || '',
    parentID:            row.parent_id             || '',
    name:                row.name                  || '',
    grade:               row.grade                 || '',
    teacher:             row.teacher               || '',
    rank:                row.rank                  || '',
    program:             row.program               || '',
    programDesc:         row.program_desc          || '',
    transport:           row.transport             || '',
    subjects:            Array.isArray(row.subjects)  ? row.subjects  : [],
    results:             Array.isArray(row.results)   ? row.results   : [],
    overallLevel:        row.overall_level         || '',
    classTeacherRemarks: row.class_teacher_remarks || '',
    feeBalance:          row.fee_balance           || 'KES 0',
    feePaid:             row.fee_paid              || 'KES 0',
    feeRows:             Array.isArray(row.fee_rows)  ? row.fee_rows  : [],
    payments:            Array.isArray(row.payments)  ? row.payments  : [],
    _feeTotal:           typeof row.fee_total === 'number' ? row.fee_total : (row.fee_total || 0),
    _feePaidAmount:      typeof row.fee_paid_amount === 'number' ? row.fee_paid_amount : (row.fee_paid_amount || 0),
  };
}

function denormalizeStudent(admNo, s) {
  return {
    admission_no:          admNo,
    parent_id:             s.parentID             || '',
    name:                  s.name                 || '',
    grade:                 s.grade                || '',
    teacher:               s.teacher              || '',
    rank:                  s.rank                 || '',
    program:               s.program              || '',
    program_desc:          s.programDesc          || '',
    transport:             s.transport            || '',
    subjects:              Array.isArray(s.subjects)  ? s.subjects  : [],
    results:               Array.isArray(s.results)   ? s.results   : [],
    overall_level:         s.overallLevel         || '',
    class_teacher_remarks: s.classTeacherRemarks  || '',
    fee_balance:           s.feeBalance           || 'KES 0',
    fee_paid:              s.feePaid              || 'KES 0',
    fee_rows:              Array.isArray(s.feeRows)   ? s.feeRows   : [],
    payments:              Array.isArray(s.payments)  ? s.payments  : [],
    photo:                 s.photo                || '',
    fee_total:             typeof s._feeTotal === 'number' ? s._feeTotal : (parseFloat(s._feeTotal) || 0),
    fee_paid_amount:       typeof s._feePaidAmount === 'number' ? s._feePaidAmount : (parseFloat(s._feePaidAmount) || 0),
  };
}

// ════════════════════════════════════════════════════════════════
//  TEAM
// ════════════════════════════════════════════════════════════════
async function loadTeam() {
  return dbQuery(async () => {
    const { data, error } = await _supabase
      .from('team').select('*').order('sort_order', { ascending: true });
    if (error) throw error;
    console.log(`[LBA] team: ${(data||[]).length} rows`);
    return (data || []).map(r => ({
      id: r.id, cat: r.category, name: r.name, role: r.role,
      badge: r.badge || '', badgeColor: r.badge_color || '#e76f51',
      photo: r.photo || '', bio: r.bio || '', order: r.sort_order || 99,
    }));
  }, [], 'team');
}

async function saveTeamMember(m) {
  if (!_supabase) throw new Error('Supabase not configured');
  const { error } = await _supabase.from('team').upsert({
    id: m.id, category: m.cat, name: m.name, role: m.role,
    badge: m.badge || '', badge_color: m.badgeColor || '#e76f51',
    photo: m.photo || '', bio: m.bio || '', sort_order: m.order || 99,
  }, { onConflict: 'id' });
  if (error) throw error;
}

async function deleteTeamMember(id) {
  if (!_supabase) throw new Error('Supabase not configured');
  const { error } = await _supabase.from('team').delete().eq('id', id);
  if (error) throw error;
}

// ════════════════════════════════════════════════════════════════
//  INTAKE
// ════════════════════════════════════════════════════════════════
async function loadIntake() {
  return dbQuery(async () => {
    const { data, error } = await _supabase
      .from('intake').select('*').order('sort_order', { ascending: true });
    if (error) throw error;
    return (data || []).map(r => ({
      id: r.id, term: r.term, flag: r.flag || '🇰🇪',
      dates: r.dates || '', note: r.note || '',
      deadline: r.deadline || '', year: r.year || '',
      isActive: r.is_active === true || r.is_active === 'true' || r.is_active === 1 || r.is_active === 't',
      startDate: r.start_date || '',
      durationDays: (typeof r.duration_days === 'number' && Number.isFinite(r.duration_days)) ? r.duration_days : (r.duration_days || ''),
      sort_order: r.sort_order || 99,
    }));
  }, [], 'intake');
}

async function saveIntakeTerm(term) {
  if (!_supabase) throw new Error('Supabase not configured');
  let durationDays = null;
  if (term.durationDays !== '' && term.durationDays != null) {
    const n = parseInt(term.durationDays, 10);
    if (Number.isFinite(n)) durationDays = n;
  }
  const { error } = await _supabase.from('intake').upsert({
    id: term.id, term: term.term, flag: term.flag || '🇰🇪',
    dates: term.dates || '', note: term.note || '',
    deadline: term.deadline || '', year: term.year || '',
    is_active: term.isActive === true || term.isActive === 'true',
    sort_order: term.sort_order || 99,
    start_date: term.startDate || '',
    duration_days: durationDays,
  }, { onConflict: 'id' });
  if (error) throw error;
}

// ════════════════════════════════════════════════════════════════
//  CONFIG  (fees / about / settings — JSON blobs in config table)
// ════════════════════════════════════════════════════════════════
function normalizeConfigJson(val) {
  if (val == null) return null;
  if (typeof val === 'object') return val;
  if (typeof val === 'string') {
    try {
      return JSON.parse(val);
    } catch (e) {
      console.warn('[LBA] config: value is not valid JSON object');
      return null;
    }
  }
  return null;
}

async function loadConfig(key) {
  return dbQuery(async () => {
    const { data, error } = await _supabase
      .from('config').select('value').eq('key', key).single();
    if (error) {
      if (error.code === 'PGRST116') return null; // no row = not an error
      throw error;
    }
    console.log(`[LBA] config: key=${key} loaded`);
    return normalizeConfigJson(data?.value);
  }, null, `config:${key}`);
}

/** School settings must be a plain object — arrays/primitives are treated as invalid (avoids wiping admin UI). */
function coerceSettingsObject(v) {
  if (v == null || typeof v !== 'object' || Array.isArray(v)) return null;
  return v;
}

/** Config blobs stored as JSON arrays (fees, about) — wrong types are invalid (avoids wiping admin UI / runtime .map errors). */
function coerceConfigArray(v) {
  return Array.isArray(v) ? v : null;
}

async function saveConfig(key, value) {
  if (!_supabase) throw new Error('Supabase not configured');
  const { error } = await _supabase
    .from('config').upsert({ key, value }, { onConflict: 'key' });
  if (error) throw error;
  console.log(`[LBA] config: key=${key} saved`);
}

async function loadFees() {
  const v = await loadConfig('fees');
  return coerceConfigArray(v);
}
async function saveFees(v)       { return saveConfig('fees', v);  }
async function loadAboutCards() {
  const v = await loadConfig('about');
  return coerceConfigArray(v);
}
async function saveAboutCards(v) { return saveConfig('about', v); }
async function loadSettings() {
  const v = await loadConfig('settings');
  return coerceSettingsObject(v);
}
async function saveSettings(v)   { return saveConfig('settings', v); }

// ════════════════════════════════════════════════════════════════
//  EXTRAS
// ════════════════════════════════════════════════════════════════
async function loadExtras() {
  return dbQuery(async () => {
    const { data, error } = await _supabase
      .from('extras').select('*').order('created_at', { ascending: true });
    if (error) throw error;
    console.log(`[LBA] extras: ${(data||[]).length} rows`);
    return (data || []).map(r => ({
      id: r.id, icon: r.icon || '', name: r.name || '', cost: r.cost || '', note: r.note || '',
    }));
  }, [], 'extras');
}

async function saveExtra(extra) {
  if (!_supabase) throw new Error('Supabase not configured');
  const { error } = await _supabase.from('extras').upsert({
    id: extra.id, icon: extra.icon || '', name: extra.name || '',
    cost: extra.cost || '', note: extra.note || '',
  }, { onConflict: 'id' });
  if (error) throw error;
}

async function deleteExtra(id) {
  if (!_supabase) throw new Error('Supabase not configured');
  const { error } = await _supabase.from('extras').delete().eq('id', id);
  if (error) throw error;
}

// ════════════════════════════════════════════════════════════════
//  PAYMENT METHODS
// ════════════════════════════════════════════════════════════════
async function loadPayMethods() {
  return dbQuery(async () => {
    const { data, error } = await _supabase
      .from('pay_methods').select('*').order('created_at', { ascending: true });
    if (error) throw error;
    console.log(`[LBA] pay_methods: ${(data||[]).length} rows`);
    return (data || []).map(r => ({
      id: r.id, icon: r.icon || '', title: r.title || '',
      highlight: r.highlight || '', detail: r.detail || '',
    }));
  }, [], 'pay_methods');
}

async function savePayMethod(pm) {
  if (!_supabase) throw new Error('Supabase not configured');
  const { error } = await _supabase.from('pay_methods').upsert({
    id: pm.id, icon: pm.icon || '', title: pm.title || '',
    highlight: pm.highlight || '', detail: pm.detail || '',
  }, { onConflict: 'id' });
  if (error) throw error;
}

async function deletePayMethod(id) {
  if (!_supabase) throw new Error('Supabase not configured');
  const { error } = await _supabase.from('pay_methods').delete().eq('id', id);
  if (error) throw error;
}

// ════════════════════════════════════════════════════════════════
//  GALLERY
// ════════════════════════════════════════════════════════════════
async function loadGallery() {
  return dbQuery(async () => {
    const { data, error } = await _supabase
      .from('gallery').select('*').order('created_at', { ascending: true });
    if (error) throw error;
    console.log(`[LBA] gallery: ${(data||[]).length} rows`);
    return (data || []).map(r => ({
      id: r.id, title: r.title || '', icon: r.icon || '', url: r.url || '',
    }));
  }, [], 'gallery');
}

async function saveGalleryCard(card) {
  if (!_supabase) throw new Error('Supabase not configured');
  const { error } = await _supabase.from('gallery').upsert({
    id: card.id, title: card.title || '', icon: card.icon || '', url: card.url || '',
  }, { onConflict: 'id' });
  if (error) throw error;
}

async function deleteGalleryCard(id) {
  if (!_supabase) throw new Error('Supabase not configured');
  const { error } = await _supabase.from('gallery').delete().eq('id', id);
  if (error) throw error;
}

// ════════════════════════════════════════════════════════════════
//  HERO SLIDES
// ════════════════════════════════════════════════════════════════
async function loadSlides() {
  return dbQuery(async () => {
    const { data, error } = await _supabase
      .from('slides').select('*').order('sort_order', { ascending: true });
    if (error) throw error;
    console.log(`[LBA] slides: ${(data||[]).length} rows`);
    return (data || []).map(r => ({
      id: r.id, url: r.url || '', caption: r.caption || '',
      overlay: r.overlay || '', order: r.sort_order || 99,
    }));
  }, [], 'slides');
}

async function saveSlide(slide) {
  if (!_supabase) throw new Error('Supabase not configured');
  const { error } = await _supabase.from('slides').upsert({
    id: slide.id, url: slide.url || '', caption: slide.caption || '',
    overlay: slide.overlay || '', sort_order: slide.order || 99,
  }, { onConflict: 'id' });
  if (error) throw error;
}

async function deleteSlide(id) {
  if (!_supabase) throw new Error('Supabase not configured');
  const { error } = await _supabase.from('slides').delete().eq('id', id);
  if (error) throw error;
}

// ════════════════════════════════════════════════════════════════
//  PROGRAMS
// ════════════════════════════════════════════════════════════════
async function loadPrograms() {
  return dbQuery(async () => {
    const { data, error } = await _supabase
      .from('programs').select('*').order('created_at', { ascending: true });
    if (error) throw error;
    console.log(`[LBA] programs: ${(data||[]).length} rows`);
    return (data || []).map(r => ({
      id: r.id, icon: r.icon || '', name: r.name || '',
      age: r.age || '', cat: r.category || 'early-years',
      desc: r.description || '', img: r.img || '',
    }));
  }, [], 'programs');
}

async function saveProgram(prog) {
  if (!_supabase) throw new Error('Supabase not configured');
  const { error } = await _supabase.from('programs').upsert({
    id: prog.id, icon: prog.icon || '', name: prog.name || '',
    age: prog.age || '', category: prog.cat || 'early-years',
    description: prog.desc || '', img: prog.img || '',
  }, { onConflict: 'id' });
  if (error) throw error;
}

async function deleteProgram(id) {
  if (!_supabase) throw new Error('Supabase not configured');
  const { error } = await _supabase.from('programs').delete().eq('id', id);
  if (error) throw error;
}

// ════════════════════════════════════════════════════════════════
//  APPLICATIONS
// ════════════════════════════════════════════════════════════════
async function loadApplications() {
  return dbQuery(async () => {
    const { data, error } = await _supabase
      .from('applications').select('*').order('created_at', { ascending: false });
    if (error) throw error;
    return (data || []).map(r => ({
      id: r.id, childName: r.child_name || '', grade: r.grade || '',
      parentName: r.parent_name || '', phone: r.phone || '',
      email: r.email || '', intake: r.preferred_intake || '',
      message: r.message || '', createdAt: r.created_at,
    }));
  }, [], 'applications');
}

async function submitApplication(appObj) {
  if (!_supabase) throw new Error('Supabase not configured');
  const { error } = await _supabase.from('applications').insert({
    child_name:       appObj.childName  || '',
    grade:            appObj.grade      || '',
    parent_name:      appObj.parentName || '',
    phone:            appObj.phone      || '',
    email:            appObj.email      || '',
    preferred_intake: appObj.intake     || '',
    message:          appObj.message    || '',
  });
  if (error) throw error;
}

async function deleteApplication(id) {
  if (!_supabase) throw new Error('Supabase not configured');
  const { error } = await _supabase.from('applications').delete().eq('id', id);
  if (error) throw error;
}

// ════════════════════════════════════════════════════════════════
//  REVIEWS
// ════════════════════════════════════════════════════════════════
async function loadReviews() {
  return dbQuery(async () => {
    const { data, error } = await _supabase
      .from('reviews').select('*').order('created_at', { ascending: true });
    if (error) throw error;
    console.log(`[LBA] reviews: ${(data||[]).length} rows`);
    return (data || []).map(r => ({
      id: r.id, name: r.name || '', role: r.role || '',
      initials: r.initials || '', avatarColor: r.avatar_color || '',
      rating: r.rating || '5', featured: r.featured || false,
      quote: r.quote || '', badge: r.badge || '✓ Verified Parent',
    }));
  }, [], 'reviews');
}

async function saveReview(review) {
  if (!_supabase) throw new Error('Supabase not configured');
  const { error } = await _supabase.from('reviews').upsert({
    id:           review.id,
    name:         review.name        || '',
    role:         review.role        || '',
    initials:     review.initials    || '',
    avatar_color: review.avatarColor || '',
    rating:       review.rating      || '5',
    featured:     review.featured    || false,
    quote:        review.quote       || '',
    badge:        review.badge       || '✓ Verified Parent',
  }, { onConflict: 'id' });
  if (error) throw error;
  console.log(`[LBA] review saved: ${review.name}`);
}

async function deleteReview(id) {
  if (!_supabase) throw new Error('Supabase not configured');
  const { error } = await _supabase.from('reviews').delete().eq('id', id);
  if (error) throw error;
}

// ════════════════════════════════════════════════════════════════
//  EVENTS
// ════════════════════════════════════════════════════════════════
async function loadEvents() {
  return dbQuery(async () => {
    const { data, error } = await _supabase
      .from('events').select('*').order('event_date', { ascending: true });
    if (error) throw error;
    console.log(`[LBA] events: ${(data||[]).length} rows`);
    return (data || []).map(r => {
      const parsed = r.event_date ? new Date(r.event_date + 'T00:00:00') : null;
      return {
        id:    r.id,
        title: r.title      || '',
        date:  r.event_date || '',
        day:   r.day   != null ? r.day   : (parsed ? parsed.getDate()     : 0),
        month: r.month != null ? r.month : (parsed ? parsed.getMonth()    : 0),
        year:  r.year  != null ? r.year  : (parsed ? parsed.getFullYear() : new Date().getFullYear()),
        tag:   r.tag        || 'academic',
        time:  r.time       || '',
        venue: r.venue      || '',
      };
    });
  }, [], 'events');
}

async function saveEvent(ev) {
  if (!_supabase) throw new Error('Supabase not configured');
  const { error } = await _supabase.from('events').upsert({
    id:         ev.id,
    title:      ev.title || '',
    event_date: ev.date  || '',
    day:        ev.day   || 0,
    month:      ev.month || 0,
    year:       ev.year  || new Date().getFullYear(),
    tag:        ev.tag   || 'academic',
    time:       ev.time  || '',
    venue:      ev.venue || '',
  }, { onConflict: 'id' });
  if (error) throw error;
  console.log(`[LBA] event saved: ${ev.title}`);
}

async function deleteEvent(id) {
  if (!_supabase) throw new Error('Supabase not configured');
  const { error } = await _supabase.from('events').delete().eq('id', id);
  if (error) throw error;
}

// ════════════════════════════════════════════════════════════════
//  REAL-TIME
// ════════════════════════════════════════════════════════════════
function subscribeApplications(callback) {
  if (!_supabase) return () => {};
  const ch = _supabase.channel('app-changes')
    .on('postgres_changes', { event: '*', schema: 'public', table: 'applications' }, callback)
    .subscribe();
  return () => _supabase.removeChannel(ch);
}

function subscribeStudents(callback) {
  if (!_supabase) return () => {};
  const ch = _supabase.channel('student-changes')
    .on('postgres_changes', { event: '*', schema: 'public', table: 'students' }, callback)
    .subscribe();
  return () => _supabase.removeChannel(ch);
}

// ════════════════════════════════════════════════════════════════
//  DEBUG — open browser console and run: LBA_DB.debug()
//  It will tell you exactly which tables are returning data
//  and which are failing, so you know what to fix.
// ════════════════════════════════════════════════════════════════
async function debug() {
  console.group('%c[LBA] DB Debug Report', 'color:#4361ee;font-weight:800;font-size:14px;');
  console.log('URL:', SUPABASE_URL);
  console.log('Configured:', SUPABASE_CONFIGURED);
  console.log('Client ready:', !!_supabase);

  const session = await getAdminSession();
  console.log('Session:', session ? `✓ ${session.user?.email}` : '✗ Not logged in (anon)');

  const tables = [
    ['students',     loadStudents],
    ['team',         loadTeam],
    ['intake',       loadIntake],
    ['fees (config)',loadFees],
    ['about(config)',loadAboutCards],
    ['settings',     loadSettings],
    ['extras',       loadExtras],
    ['pay_methods',  loadPayMethods],
    ['gallery',      loadGallery],
    ['slides',       loadSlides],
    ['programs',     loadPrograms],
    ['applications', loadApplications],
    ['reviews',      loadReviews],
    ['events',       loadEvents],
  ];

  for (const [name, fn] of tables) {
    try {
      const r = await fn();
      const n = Array.isArray(r) ? r.length
              : r && typeof r === 'object' ? Object.keys(r).length
              : r != null ? 1 : 0;
      console.log(`  %c✓ ${name}`, 'color:#2a9d8f;font-weight:700;', `→ ${n} item(s)`);
    } catch(e) {
      console.error(`  ✗ ${name}`, '→', e.message);
    }
  }
  console.groupEnd();
  console.log('%cTip: if a table shows 0 items, check RLS in Supabase → Table Editor → Policies', 'color:#e07b00;font-weight:600;');
}


// ════════════════════════════════════════════════════════════════
//  ANNOUNCEMENTS
// ════════════════════════════════════════════════════════════════
async function loadAnnouncements() {
  return dbQuery(async () => {
    const { data, error } = await _supabase
      .from('announcements').select('*').order('created_at', { ascending: false });
    if (error) throw error;
    return (data || []).map(r => ({
      id: r.id, title: r.title || '', body: r.body || '',
      type: r.type || 'info', pinned: r.pinned || false,
      createdAt: r.created_at,
    }));
  }, [], 'announcements');
}
async function saveAnnouncement(a) {
  if (!_supabase) throw new Error('Not configured');
  const { error } = await _supabase.from('announcements').upsert({
    id: a.id, title: a.title||'', body: a.body||'',
    type: a.type||'info', pinned: a.pinned||false,
  }, { onConflict: 'id' });
  if (error) throw error;
}
async function deleteAnnouncement(id) {
  if (!_supabase) throw new Error('Not configured');
  const { error } = await _supabase.from('announcements').delete().eq('id', id);
  if (error) throw error;
}

// ════════════════════════════════════════════════════════════════
//  BLOG / NEWS
// ════════════════════════════════════════════════════════════════
async function loadBlogPosts() {
  return dbQuery(async () => {
    const { data, error } = await _supabase
      .from('blog_posts').select('*').order('created_at', { ascending: false });
    if (error) throw error;
    return (data || []).map(r => ({
      id: r.id, title: r.title||'', slug: r.slug||'',
      body: r.body||'', excerpt: r.excerpt||'',
      coverUrl: r.cover_url||'', category: r.category||'news',
      published: r.published||false, createdAt: r.created_at,
    }));
  }, [], 'blog_posts');
}
async function saveBlogPost(p) {
  if (!_supabase) throw new Error('Not configured');
  const { error } = await _supabase.from('blog_posts').upsert({
    id: p.id, title: p.title||'', slug: p.slug||(p.title||'').toLowerCase().replace(/\s+/g,'-'),
    body: p.body||'', excerpt: p.excerpt||'',
    cover_url: p.coverUrl||'', category: p.category||'news',
    published: p.published||false,
  }, { onConflict: 'id' });
  if (error) throw error;
}
async function deleteBlogPost(id) {
  if (!_supabase) throw new Error('Not configured');
  const { error } = await _supabase.from('blog_posts').delete().eq('id', id);
  if (error) throw error;
}

// ════════════════════════════════════════════════════════════════
//  CONTACT MESSAGES
// ════════════════════════════════════════════════════════════════
async function submitContactMessage(msg) {
  if (!_supabase) throw new Error('Not configured');
  const payload = {
    name:      msg?.name    || '',
    email:     msg?.email   || '',
    message:   msg?.message || '',
    source:    msg?.source  || 'website',
    created_at: msg?.createdAt || new Date().toISOString(),
  };
  const { error } = await _supabase.from('contact_messages').insert(payload);
  if (error) throw error;
}

// ════════════════════════════════════════════════════════════════
//  ACTIVITY LOG
// ════════════════════════════════════════════════════════════════
async function logActivity(action, detail) {
  if (!_supabase) return;
  try {
    const session = await getAdminSession();
    await _supabase.from('activity_log').insert({
      action, detail: detail||'', admin_email: session?.user?.email||'unknown',
    });
  } catch(e) { /* non-critical */ }
}
async function loadActivityLog() {
  return dbQuery(async () => {
    const { data, error } = await _supabase
      .from('activity_log').select('*').order('created_at', { ascending: false }).limit(100);
    if (error) throw error;
    return (data||[]).map(r=>({
      id: r.id, action: r.action||'', detail: r.detail||'',
      adminEmail: r.admin_email||'', createdAt: r.created_at,
    }));
  }, [], 'activity_log');
}

// ════════════════════════════════════════════════════════════════
//  PROSPECTUS / FILE SETTINGS
// ════════════════════════════════════════════════════════════════
// Prospectus URL stored inside settings JSON blob (no extra table)
// ════════════════════════════════════════════════════════════════
//  EXPORT
// ════════════════════════════════════════════════════════════════
window.LBA_DB = {
  isConfigured: () => SUPABASE_CONFIGURED,
  // Auth
  adminLogin, adminLogout, getAdminSession, refreshAdminSession, getAdminAuthEmail, getSupabaseClient,
  resolveFinanceAdminEmail, updateCredentials,
  adminSessionNeedsMfa, adminVerifyMfaCode, adminHasTotpEnrolled,
  adminStartTotpEnrollment, adminCompleteTotpEnrollment, getVerifiedTotpFactor,
  // Portal
  portalLogin,
  parentLogin,
  parentLogout,
  restoreParentAuthSession,
  loadParentStudentLinks,
  loadStudentRowByAdmission,
  loadStudentsByParentId,
  saveParentPortalSession,
  loadParentPortalSession,
  clearParentPortalSession,
  setParentPaymentReturnUrl,
  getParentPaymentReturnUrl,
  bridgeParentPortalSession,
  // Students
  loadStudents, saveStudent, deleteStudent,
  // Team
  loadTeam, saveTeamMember, deleteTeamMember,
  // Intake
  loadIntake, saveIntakeTerm,
  // Config blobs
  loadFees, saveFees,
  loadAboutCards, saveAboutCards,
  loadSettings, saveSettings,
  // Extras
  loadExtras, saveExtra, deleteExtra,
  // Pay Methods
  loadPayMethods, savePayMethod, deletePayMethod,
  // Gallery
  loadGallery, saveGalleryCard, deleteGalleryCard,
  // Slides
  loadSlides, saveSlide, deleteSlide,
  // Programs
  loadPrograms, saveProgram, deleteProgram,
  // Applications
  loadApplications, submitApplication, deleteApplication,
  // Reviews
  loadReviews, saveReview, deleteReview,
  // Events
  loadEvents, saveEvent, deleteEvent,
  // Real-time
  subscribeApplications, subscribeStudents,
  // Announcements
  loadAnnouncements, saveAnnouncement, deleteAnnouncement,
  // Blog
  loadBlogPosts, saveBlogPost, deleteBlogPost,
  // Contact
  submitContactMessage,
  // Activity log
  logActivity, loadActivityLog,
  // Debug
  debug,
};