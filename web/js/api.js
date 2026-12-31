// Transport + auth. Keeps the old `serverCall(name, ...args)` contract so the dialer logic is unchanged.
//   DB-only work  -> Postgres RPC straight from the browser (RLS-locked; identity comes from the Supabase JWT)
//   needs secrets -> the `api` edge function (MightyCall, Deepgram, Groq, Google Sheets)
(() => {
  const cfg = window.ELVIN_CONFIG || {};
  if (!cfg.supabaseUrl || !cfg.supabaseAnonKey) {
    document.addEventListener('DOMContentLoaded', () => {
      document.getElementById('loginScreen').hidden = false;
      document.getElementById('loginError').textContent = 'This deployment is not configured: SUPABASE_URL / SUPABASE_ANON_KEY are missing.';
    });
    return;
  }

  // sessionStorage: signing out when the tab closes matches the previous behaviour.
  const client = window.supabase.createClient(cfg.supabaseUrl, cfg.supabaseAnonKey, {
    auth: { storage: window.sessionStorage, persistSession: true, autoRefreshToken: true, detectSessionInUrl: false },
  });

  // client function name -> [rpc name, [positional arg -> rpc parameter]]. A null parameter drops that argument.
  const RPC = {
    smartDialerGetState: ['dialer_get_state', ['p_after', 'p_mode']],
    smartDialerGetLead: ['dialer_get_lead', ['p_seq', 'p_mode']],
    smartDialerSaveNotes: ['dialer_save_notes', ['p_seq', 'p_note']],
    smartDialerSaveLeadContactDetails: ['dialer_save_contact', ['p_seq', 'p_email', 'p_person', 'p_colors']],
    smartDialerSetDisposition: ['dialer_set_disposition', ['p_seq', 'p_disposition', 'p_email', 'p_person', 'p_colors', 'p_note', 'p_mode', null]],
    smartDialerAdvanceQueue: ['dialer_advance', ['p_seq', 'p_email', 'p_person', 'p_colors', 'p_note', 'p_save_contact', 'p_save_note', 'p_mode', null]],
    smartDialerSaveDescriptionAndOutcome: ['dialer_save_description', ['p_seq', 'p_outcome', 'p_description', 'p_transcript', 'p_email', 'p_person', 'p_colors', 'p_mode', null]],
    smartDialerSaveManualNotesAndOutcome: ['dialer_save_manual_notes_and_outcome', ['p_seq', 'p_outcome', 'p_note', 'p_email', 'p_person', 'p_colors']],
    smartDialerUndoLastAction: ['dialer_undo', []],
    adminOverview: ['dialer_admin_overview', []],
    adminSetAssignments: ['dialer_admin_set_assignments', ['p_user', 'p_numbers', 'p_all_numbers']],
  };
  const EDGE = {
    smartDialerGetCallerIds: 'getCallerIds', smartDialerSetCallerId: 'setCallerId', smartDialerStartCall: 'startCall',
    smartDialerEndCall: 'endCall', smartDialerCreateDeepgramToken: 'createDeepgramToken',
    smartDialerGenerateCallDescription: 'generateCallDescription',
    smartDialerImportMyLeads: 'importMyLeads', smartDialerAppendPastedLeads: 'appendPastedLeads',
    smartDialerPushMyChanges: 'pushMyChanges',
    adminNumbers: 'adminNumbers', adminSync: 'adminSync', adminDiagnostics: 'adminDiagnostics',
    adminResetAgentPassword: 'adminResetAgentPassword',
  };
  const RETRY_SAFE = new Set(['dialer_get_state', 'dialer_get_lead', 'dialer_admin_overview']); // reads only

  const NETWORK_MSG = 'Network problem. Check your connection and try again.';
  const isNetwork = (e) => e instanceof TypeError || /failed to fetch|networkerror|load failed/i.test(String(e && e.message));
  const isAuthExpired = (msg) => /jwt|token.*expired|not authenticated/i.test(String(msg || ''));
  let signingOut = false;
  let onSessionLost = () => {};

  async function accessToken() {
    const { data } = await client.auth.getSession();
    if (!data.session) throw new Error('Please sign in to the Smart Dialer first.');
    return data.session.access_token;
  }

  async function rpc(name, params, attempt = 0) {
    let res;
    try { res = await client.rpc(name, params); }
    catch (e) {
      if (isNetwork(e)) { if (RETRY_SAFE.has(name) && attempt === 0) return rpc(name, params, 1); throw new Error(NETWORK_MSG); }
      throw e;
    }
    if (res.error) {
      if (isAuthExpired(res.error.message) && attempt === 0) {
        const refreshed = await client.auth.refreshSession();
        if (!refreshed.error) return rpc(name, params, 1);
        throw new Error('Your session expired. Please sign in again.');
      }
      throw new Error(res.error.message || 'Request failed.');
    }
    return res.data;
  }

  async function edge(action, args) {
    let res;
    try {
      res = await fetch(`${cfg.supabaseUrl}/functions/v1/api`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${await accessToken()}`, apikey: cfg.supabaseAnonKey },
        body: JSON.stringify({ action, args }),
      });
    } catch (e) { throw isNetwork(e) ? new Error(NETWORK_MSG) : e; }
    const out = await res.json().catch(() => null);
    if (!res.ok || !out || out.ok === false) throw new Error((out && out.error) || `Request failed (HTTP ${res.status}).`);
    return out.data;
  }

  function call(fn, ...args) {
    if (RPC[fn]) {
      const [name, names] = RPC[fn];
      const params = {};
      names.forEach((p, i) => { if (p && args[i] !== undefined) params[p] = args[i]; });
      return rpc(name, params);
    }
    if (EDGE[fn]) return edge(EDGE[fn], args);
    return Promise.reject(new Error('Unknown request: ' + fn));
  }

  async function loginProfiles() {
    const { data, error } = await client.rpc('dialer_login_profiles');
    if (error) throw new Error(error.message);
    return data || [];
  }

  async function whoami() { return rpc('dialer_whoami', {}); }

  async function login(username, password) {
    const { error } = await client.auth.signInWithPassword({ email: `${String(username).trim().toLowerCase()}@${cfg.emailDomain}`, password });
    if (error) {
      throw new Error(/invalid login credentials/i.test(error.message) ? 'User profile or password is incorrect. Please try again.' : error.message);
    }
    try { return await whoami(); }
    catch (e) { await client.auth.signOut(); throw e; }
  }

  async function restore() {
    const { data } = await client.auth.getSession();
    if (!data.session) return null;
    try { return await whoami(); } catch { await client.auth.signOut(); return null; }
  }

  async function logout() {
    signingOut = true;
    try { await client.auth.signOut(); } finally { signingOut = false; }
  }

  // A refresh-token failure elsewhere (e.g. password changed, user disabled) signs the tab out: surface it.
  client.auth.onAuthStateChange((event) => { if (event === 'SIGNED_OUT' && !signingOut) onSessionLost(); });

  window.ElvinApi = { call, login, logout, restore, loginProfiles, set onSessionLost(fn) { onSessionLost = fn; } };
})();
