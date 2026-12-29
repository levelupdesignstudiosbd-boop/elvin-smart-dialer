// Supervisor tab: assign MightyCall business numbers (caller IDs) to people, run Sheets backup/import, check system health.
// Everything here is enforced server-side too (dialer_admin_* RPCs and the edge function check the caller's role).
(() => {
  if (!window.ElvinApp || !window.ElvinApi) return;
  const { toast, esc } = window.ElvinApp;
  const call = (fn, ...args) => window.ElvinApi.call(fn, ...args);
  const $ = (id) => document.getElementById(id);
  const ico = (name) => `<svg class="icon"><use href="icons.svg#i-${name}"/></svg>`;

  const S = { me: null, users: [], inventory: [], inventoryError: '', lastSync: {}, drafts: new Map(), loading: false, passwordUserId: null };

  const fmt = (n) => { const m = /^\+1(\d{3})(\d{3})(\d{4})$/.exec(n); return m ? `+1 ${m[1]} ${m[2]} ${m[3]}` : n; };
  const ago = (iso) => {
    if (!iso) return 'never';
    const s = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
    if (s < 60) return 'just now';
    if (s < 3600) return `${Math.floor(s / 60)} min ago`;
    if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
    return `${Math.floor(s / 86400)} d ago`;
  };
  const initials = (name) => String(name || '?').trim().split(/\s+/).slice(0, 2).map((w) => w[0]).join('').toUpperCase();

  const draftOf = (u) => {
    if (!S.drafts.has(u.id)) S.drafts.set(u.id, { assigned: new Set(u.assigned), all: u.allNumbers });
    return S.drafts.get(u.id);
  };
  const isDirty = (u) => {
    const d = draftOf(u);
    return d.all !== u.allNumbers || d.assigned.size !== u.assigned.length || u.assigned.some((n) => !d.assigned.has(n));
  };
  const locked = (u) => u.role === 'admin' && S.me.role !== 'admin'; // supervisors cannot edit admins

  // ---------------------------------------------------------------- agent cards
  function chipsFor(u) {
    const d = draftOf(u);
    const known = new Map(S.inventory.map((n) => [n.number, n]));
    const all = [...S.inventory.map((n) => n.number), ...[...d.assigned, ...u.assigned].filter((n) => !known.has(n))];
    const numbers = [...new Set(all)];
    if (!numbers.length) return '<div class="small">No business numbers found yet. Check the MightyCall connection in System check.</div>';
    return numbers.map((number) => {
      const inv = known.get(number);
      const on = d.assigned.has(number);
      const others = S.users.filter((o) => o.id !== u.id && (o.allNumbers || o.assigned.includes(number))).map((o) => o.name.split(' ')[0]);
      const sub = !inv ? 'Not in MightyCall account' : [inv.label, inv.isPrimary ? 'Primary' : '', !inv.canCall ? 'Outbound disabled' : ''].filter(Boolean).join(' · ');
      return `<button type="button" class="chip${inv ? '' : ' missing'}" data-phone="${esc(number)}" aria-pressed="${on}" ${locked(u) ? 'disabled' : ''}>
        <span class="tick">${ico('check')}</span>
        <span><b>${esc(fmt(number))}</b><small>${esc(sub || ' ')}${others.length ? ` · also: ${esc(others.slice(0, 3).join(', '))}` : ''}</small></span></button>`;
    }).join('');
  }

  function cardHtml(u) {
    const d = draftOf(u);
    const dirty = isDirty(u);
    const count = d.all ? 'All numbers' : `${d.assigned.size} number${d.assigned.size === 1 ? '' : 's'} assigned`;
    const now = u.selectedCallerId ? `Dialing from ${fmt(u.selectedCallerId)}` : 'No number selected yet';
    const canResetPassword = S.me?.role === 'admin' && u.role === 'agent';
    return `<div class="bezel-core agent-core" data-user="${esc(u.id)}">
      <div class="agent-head">
        <span class="avatar">${esc(initials(u.name))}</span>
        <div class="agent-id"><strong>${esc(u.name)}${u.enabled ? '' : ' · disabled'}</strong><span>${esc(u.roleLabel)} · List: ${esc(u.sheetName)} · ${esc(now)}</span></div>
        <label class="switch"><input type="checkbox" data-all ${d.all ? 'checked' : ''} ${locked(u) ? 'disabled' : ''}><i></i>All numbers</label>
      </div>
      <div class="chips${d.all ? ' locked' : ''}">${chipsFor(u)}</div>
      <div class="agent-foot">
        <span class="small">${esc(locked(u) ? 'Only an admin can change this account.' : count)}${dirty ? ' · <span class="dirty">unsaved changes</span>' : ''}</span>
        <span class="btns">
          ${canResetPassword ? '<button type="button" class="btn sm" data-reset-password>Reset password</button>' : ''}
          <button type="button" class="btn sm" data-revert ${dirty ? '' : 'disabled'}>Revert</button>
          <button type="button" class="btn sm btn-ink" data-save ${dirty && !locked(u) ? '' : 'disabled'}><span class="lbl">Save</span><span class="cap">${ico('check')}</span></button>
        </span>
      </div>
    </div>`;
  }

  function renderAgents(animate) {
    const host = $('supAgents');
    host.innerHTML = S.users.filter((u) => u.enabled).map((u, i) =>
      `<div class="bezel${animate ? ' reveal' : ''}" data-i="${Math.min(i, 4)}" data-card="${esc(u.id)}">${cardHtml(u)}</div>`).join('')
      || '<div class="small">No users found.</div>';
    if (animate) requestAnimationFrame(() => requestAnimationFrame(() => host.querySelectorAll('.reveal').forEach((el) => el.classList.add('in'))));
  }
  function rerenderCard(id) {
    const user = S.users.find((u) => u.id === id);
    const shell = document.querySelector(`[data-card="${CSS.escape(id)}"]`);
    if (user && shell) shell.innerHTML = cardHtml(user);
  }

  // ---------------------------------------------------------------- side cards
  function renderInventory() {
    const host = $('supNumbers');
    if (S.inventoryError) { host.innerHTML = `<span class="pill warn">${esc(S.inventoryError)}</span>`; return; }
    host.innerHTML = S.inventory.map((n) => {
      const who = S.users.filter((u) => u.enabled && (u.allNumbers || u.assigned.includes(n.number))).length;
      return `<div class="num-row"><div><b>${esc(fmt(n.number))}</b><small>${esc([n.label, n.isPrimary ? 'Primary' : ''].filter(Boolean).join(' · ') || 'Business number')}</small></div>
        <span class="pill ${n.canCall ? 'ok' : 'warn'}">${n.canCall ? `${who} ${who === 1 ? 'person' : 'people'}` : 'Outbound off'}</span></div>`;
    }).join('') || '<div class="small">No business numbers returned by MightyCall.</div>';
  }

  function summarise(kind, run) {
    if (!run || !run.at) return `Last ${kind}: never`;
    const s = run.summary || {};
    let detail = '';
    if (!run.ok) detail = run.error || 'failed';
    else if (kind === 'import') {
      const tabs = Object.entries(s);
      const added = tabs.reduce((n, [, v]) => n + (v.imported || 0), 0);
      const bad = tabs.filter(([, v]) => v.error).map(([t, v]) => `${t}: ${v.error}`);
      detail = `${added} new lead${added === 1 ? '' : 's'}${bad.length ? ' · ' + bad.join('; ') : ''}`;
    } else {
      const bad = Object.entries(s.errors || {}).map(([t, e]) => `${t}: ${e}`);
      detail = `${s.updated || 0} updated · ${s.appended || 0} added · ${s.callEvents || 0} call events${bad.length ? ' · ' + bad.join('; ') : ''}`;
    }
    return `Last ${kind}: ${ago(run.at)} · ${run.ok ? '' : 'FAILED · '}${detail}`;
  }
  function renderSync() {
    $('supSyncStatus').innerHTML = [summarise('import', S.lastSync.import), summarise('backup', S.lastSync.push)].map((l) => `<div>${esc(l)}</div>`).join('');
  }

  // ---------------------------------------------------------------- load + actions
  async function load() {
    if (S.loading) return;
    S.loading = true;
    $('supRefreshBtn').disabled = true;
    try {
      const [overview, numbers] = await Promise.allSettled([call('adminOverview'), call('adminNumbers')]);
      if (overview.status === 'rejected') throw overview.reason;
      S.me = overview.value.me; S.users = overview.value.users; S.lastSync = overview.value.lastSync || {};
      S.drafts = new Map(); // a fresh load discards stale drafts
      if (numbers.status === 'fulfilled') { S.inventory = numbers.value.numbers || []; S.inventoryError = ''; }
      else { S.inventory = []; S.inventoryError = numbers.reason.message || 'Could not load MightyCall numbers.'; }
      renderAgents(true); renderInventory(); renderSync();
    } catch (err) {
      toast(err.message || 'Could not load the supervisor data.');
    } finally {
      S.loading = false; $('supRefreshBtn').disabled = false;
    }
  }

  async function save(id) {
    const u = S.users.find((x) => x.id === id);
    const d = draftOf(u);
    const btn = document.querySelector(`[data-card="${CSS.escape(id)}"] [data-save]`);
    if (btn) { btn.disabled = true; btn.classList.add('is-loading'); }
    try {
      const res = await call('adminSetAssignments', id, [...d.assigned], d.all);
      u.assigned = res.assigned; u.allNumbers = res.allNumbers;
      if (!res.allNumbers && u.selectedCallerId && !res.assigned.includes(u.selectedCallerId)) u.selectedCallerId = '';
      S.drafts.delete(id);
      toast(`Saved. ${u.name.split(' ')[0]} can now dial from ${res.allNumbers ? 'all numbers' : res.assigned.length + ' number' + (res.assigned.length === 1 ? '' : 's')}.`);
      S.users.forEach((x) => rerenderCard(x.id)); // "also assigned to" hints change on every card
      renderInventory();
    } catch (err) {
      toast(err.message || 'Could not save the assignment.');
      rerenderCard(id);
    }
  }

  function openPasswordDialog(id) {
    const user = S.users.find((x) => x.id === id);
    if (S.me?.role !== 'admin' || !user || user.role !== 'agent') return;
    S.passwordUserId = id;
    $('supPasswordDialogTitle').textContent = `Reset password · ${user.name}`;
    $('supPasswordNew').value = '';
    $('supPasswordConfirm').value = '';
    $('supPasswordError').textContent = 'Use at least 12 characters.';
    $('supPasswordDialog').showModal();
    $('supPasswordNew').focus();
  }

  async function submitPasswordReset() {
    const button = $('supPasswordSaveBtn');
    const user = S.users.find((x) => x.id === S.passwordUserId);
    const password = $('supPasswordNew').value;
    const confirmation = $('supPasswordConfirm').value;
    const error = $('supPasswordError');
    if (S.me?.role !== 'admin' || !user || user.role !== 'agent') {
      error.textContent = 'Admin permission is required to reset an agent password.';
      return;
    }
    if (password.length < 12 || password.length > 72) {
      error.textContent = 'Password must be between 12 and 72 characters.';
      return;
    }
    if (password !== confirmation) {
      error.textContent = 'The passwords do not match.';
      return;
    }
    button.disabled = true;
    try {
      const result = await call('adminResetAgentPassword', user.id, password);
      $('supPasswordDialog').close();
      toast(`Password reset for ${result.fullName || user.name}. Share it with the agent privately.`);
    } catch (err) {
      error.textContent = err.message || 'Could not reset the password.';
    } finally {
      button.disabled = false;
    }
  }

  async function runSync(kind, button) {
    button.disabled = true; button.classList.add('is-loading');
    try {
      const out = await call('adminSync', kind);
      const overview = await call('adminOverview');
      S.lastSync = overview.lastSync || {};
      renderSync();
      toast(kind === 'import' ? 'Import finished.' : 'Backup finished.');
      if (kind === 'import' && Object.values(out.summary || {}).some((v) => v.imported)) toast('New leads imported. Agents can press Refresh to see them.');
    } catch (err) {
      toast(err.message || 'Sync failed.');
      try { S.lastSync = (await call('adminOverview')).lastSync || {}; renderSync(); } catch (_) { /* keep the old status */ }
    } finally { button.disabled = false; button.classList.remove('is-loading'); }
  }

  async function runHealth() {
    const button = $('supHealthBtn');
    button.disabled = true; button.classList.add('is-loading');
    $('supHealth').innerHTML = '<div class="small">Checking…</div>';
    try {
      const r = await call('adminDiagnostics');
      const rows = [['Database', r.database], ['MightyCall', r.mightycall], ['Deepgram', r.deepgram], ['Groq', r.groq], ['Google Sheets', r.sheets]];
      $('supHealth').innerHTML = rows.map(([name, v]) =>
        `<div class="health-row"><span>${name}</span><span class="pill ${v.ok ? 'ok' : 'warn'}" title="${esc(v.detail || '')}">${esc(v.ok ? (v.detail || 'OK') : (v.detail || 'Problem'))}</span></div>`).join('');
    } catch (err) {
      $('supHealth').innerHTML = `<span class="pill warn">${esc(err.message || 'Check failed')}</span>`;
    } finally { button.disabled = false; button.classList.remove('is-loading'); }
  }

  // ---------------------------------------------------------------- events
  $('supAgents').addEventListener('click', (event) => {
    const card = event.target.closest('[data-user]');
    if (!card) return;
    const id = card.dataset.user;
    const u = S.users.find((x) => x.id === id);
    if (!u || locked(u)) return;
    const d = draftOf(u);
    const chip = event.target.closest('[data-phone]');
    if (chip) {
      const n = chip.dataset.phone;
      if (d.assigned.has(n)) d.assigned.delete(n); else d.assigned.add(n);
      rerenderCard(id);
      const again = [...card.ownerDocument.querySelectorAll(`[data-card="${CSS.escape(id)}"] [data-phone]`)].find((b) => b.dataset.phone === n);
      if (again) again.focus(); // keep keyboard position after the card re-renders
    } else if (event.target.closest('[data-reset-password]')) openPasswordDialog(id);
    else if (event.target.closest('[data-revert]')) { S.drafts.delete(id); rerenderCard(id); }
    else if (event.target.closest('[data-save]')) save(id);
  });
  $('supAgents').addEventListener('change', (event) => {
    if (!event.target.matches('[data-all]')) return;
    const id = event.target.closest('[data-user]').dataset.user;
    draftOf(S.users.find((x) => x.id === id)).all = event.target.checked;
    rerenderCard(id);
    const sw = document.querySelector(`[data-card="${CSS.escape(id)}"] [data-all]`);
    if (sw) sw.focus();
  });
  $('supRefreshBtn').addEventListener('click', load);
  $('supImportBtn').addEventListener('click', (e) => runSync('import', e.currentTarget));
  $('supPushBtn').addEventListener('click', (e) => runSync('push', e.currentTarget));
  $('supHealthBtn').addEventListener('click', runHealth);
  $('supPasswordCancelBtn').addEventListener('click', () => $('supPasswordDialog').close());
  $('supPasswordSaveBtn').addEventListener('click', submitPasswordReset);
  $('supPasswordDialog').addEventListener('close', () => {
    S.passwordUserId = null;
    $('supPasswordNew').value = '';
    $('supPasswordConfirm').value = '';
    $('supPasswordError').textContent = '';
    $('supPasswordSaveBtn').disabled = false;
  });
  document.addEventListener('elvin:supervisor-open', load);
})();
