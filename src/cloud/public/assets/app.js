// AutoDM dashboard. Plain JS, no build step. Talks to the JSON API under {BASE}/api.
(() => {
  const BASE = document.body.dataset.base || '';
  const root = document.getElementById('root');

  const TRIGGERS = [
    { id: 'comment', label: 'Comment on a post', short: 'Comment' },
    { id: 'dm', label: 'Direct message', short: 'DM' },
    { id: 'story_reply', label: 'Story reply', short: 'Story reply' },
    { id: 'story_mention', label: 'Story mention', short: 'Mention' },
  ];
  const COOLDOWNS = [
    [0, 'No cooldown'], [10, '10 minutes'], [60, '1 hour'], [360, '6 hours'], [1440, '24 hours'], [10080, '7 days'],
  ];
  const NOTICES = {
    connected: ['good', 'Instagram connected. Write a rule, test it, then switch it on.'],
    connected_unsubscribed: ['warn', 'Instagram connected, but Meta did not confirm the webhook subscription. Reconnect once from Settings; if it keeps happening, check that "Allow access to messages" is on in the Instagram app.'],
    cancelled: ['warn', 'Instagram connection was cancelled. Nothing was changed.'],
    expired: ['warn', 'That connection link expired. Click Connect Instagram again.'],
    connect_failed: ['bad', 'Instagram did not finish the connection. Make sure the account is Business or Creator, then try again.'],
    limit: ['warn', 'You have reached the account limit. Disconnect one in Settings to add another.'],
    no_account: ['bad', 'Meta did not share an Instagram account. Connect again and pick your Instagram account. If Meta shows a Facebook profile with no Instagram account to pick, tap your picture at the top, choose Add another account and log in with Instagram.'],
  };
  const TEMPLATES = {
    comment: () => ({ name: 'Comment to DM', enabled: true, trigger: 'comment', match: 'contains', keywords: ['link'], posts: [], dm: ['Hey {username|there}! Here is the link you asked for.'], link: { title: 'Open link', url: '' }, publicReply: ['Sent! Check your DMs'], cooldownMinutes: 60 }),
    dm: () => ({ name: 'Keyword DM', enabled: true, trigger: 'dm', match: 'contains', keywords: ['price'], posts: [], dm: ['Thanks for asking! Everything is on this page.'], link: { title: 'See prices', url: '' }, publicReply: [], cooldownMinutes: 60 }),
    story_reply: () => ({ name: 'Story reply thanks', enabled: true, trigger: 'story_reply', match: 'any', keywords: [], posts: [], dm: ['Thanks for replying to my story! I read every reply.'], link: null, publicReply: [], cooldownMinutes: 720 }),
    story_mention: () => ({ name: 'Mention thanks', enabled: true, trigger: 'story_mention', match: 'any', keywords: [], posts: [], dm: ['Thank you so much for the mention!'], link: null, publicReply: [], cooldownMinutes: 1440 }),
  };

  const state = { me: null, accountId: null, tab: 'rules', draft: null, dirty: false, saving: false, error: '', notice: null, media: {}, mediaLoading: false, activity: null, test: { trigger: 'comment', text: '', result: undefined } };

  // Helpers
  function h(tag, attrs = {}, ...kids) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v === false || v === null || v === undefined) continue;
      if (k === 'class') el.className = v;
      else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else if (k === 'value') el.value = v;
      else if (k === 'checked') el.checked = v;
      else el.setAttribute(k, v === true ? '' : v);
    }
    for (const kid of kids.flat()) if (kid !== null && kid !== undefined && kid !== false) el.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
    return el;
  }
  const clone = (v) => JSON.parse(JSON.stringify(v));
  const account = () => state.me?.accounts.find((a) => a.id === state.accountId);
  const ago = (t) => {
    if (!t) return '';
    const s = Math.round((Date.now() - t) / 1000);
    if (s < 60) return 'just now';
    if (s < 3600) return `${Math.round(s / 60)} min ago`;
    if (s < 86400) return `${Math.round(s / 3600)} h ago`;
    return new Date(t).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
  };

  async function api(method, path, body) {
    const res = await fetch(`${BASE}/api/${path}`, {
      method,
      headers: { 'Content-Type': 'application/json', 'X-AutoDM': '1' },
      body: body ? JSON.stringify(body) : undefined,
      credentials: 'same-origin',
    });
    if (res.status === 401) {
      location.href = `${BASE}/app`;
      throw new Error('Signed out');
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'Something went wrong. Try again in a minute.');
    return data;
  }

  function markDirty() {
    state.dirty = true;
    state.error = '';
    renderSavebar();
  }

  // Data
  async function load() {
    state.me = await api('GET', 'me');
    const params = new URLSearchParams(location.search);
    const n = params.get('notice');
    if (n && NOTICES[n]) state.notice = NOTICES[n];
    const want = params.get('account');
    if (n || want) history.replaceState(null, '', `${BASE}/app`);
    const ids = state.me.accounts.map((a) => a.id);
    state.accountId = ids.includes(want) ? want : ids.includes(state.accountId) ? state.accountId : ids[0] || null;
    resetDraft();
    const who = document.getElementById('who');
    if (who) who.textContent = state.me.user.email || state.me.user.name || '';
    render();
  }

  function resetDraft() {
    const a = account();
    state.draft = a ? clone(a.rules || []) : null;
    state.dirty = false;
    state.error = '';
    state.activity = null;
    state.test.result = undefined;
  }

  function switchAccount(id) {
    if (state.dirty && !confirm('You have unsaved changes. Discard them?')) return;
    state.accountId = id;
    state.tab = 'rules';
    resetDraft();
    render();
  }

  // Rendering
  function render() {
    root.replaceChildren();
    if (state.notice) root.append(noticeEl(state.notice[0], state.notice[1], () => { state.notice = null; render(); }));
    if (!state.me.accounts.length) return root.append(connectView());
    root.append(accountTabs(), accountHeader(), statsRow(), tabsEl(), h('div', { id: 'panel' }));
    renderPanel();
  }

  function noticeEl(kind, text, onClose) {
    return h('div', { class: `notice ${kind}`, role: 'status' }, h('span', {}, text), onClose && h('button', { 'aria-label': 'Dismiss', onclick: onClose }, '×'));
  }

  function connectView() {
    return h('div', {},
      h('div', { class: 'page-head' }, h('div', {}, h('p', { class: 'eyebrow muted', style: 'margin:0 0 8px' }, 'AutoDM'), h('h1', {}, 'Connect your Instagram'))),
      h('div', { class: 'card connect-card' },
        h('div', {},
          h('h2', {}, 'Two settings first'),
          h('p', { class: 'muted', style: 'margin:0 0 20px' }, 'Both are in the Instagram app and take a minute. Without them Instagram will not let AutoDM reply.'),
          h('ol', { class: 'checklist' },
            h('li', {}, h('span', { class: 'n' }, '1'), h('div', {}, h('b', {}, 'Business or Creator account'), h('div', { class: 'muted' }, 'Settings → Account type and tools → Switch to professional account. Free, and you keep your followers.'))),
            h('li', {}, h('span', { class: 'n' }, '2'), h('div', {}, h('b', {}, 'Allow access to messages'), h('div', { class: 'muted' }, 'Settings → Messages and story replies → Message controls → Connected tools → Allow access to messages.'))),
          ),
        ),
        h('div', {},
          h('h2', {}, 'Then connect'),
          h('p', { style: 'margin:0 0 22px' }, state.me.unifiedLogin
            ? 'Log in with your Instagram account on Meta\'s screen and approve access to comments and messages. You do not need a Facebook account. AutoDM never sees your password, and you can disconnect any time.'
            : 'You log in on instagram.com and approve access to comments and messages. AutoDM never sees your password, and you can disconnect any time.'),
          h('a', { class: 'btn dark big', href: `${BASE}/connect` }, 'Connect Instagram'),
          state.me.unifiedLogin ? h('p', { class: 'connect-tip' }, h('b', {}, 'Facebook opened instead? '), 'Meta continues as whoever is signed in to Facebook in this browser. Tap your picture at the top of Meta\'s screen, choose Add another account, then log in with Instagram.') : null,
          h('p', { class: 'muted', style: 'font-size:13.5px;margin-top:18px' }, `Up to ${state.me.limits.accounts} Instagram accounts per Apavin login.`),
        ),
      ),
    );
  }

  function accountTabs() {
    const wrap = h('div', { class: 'acct-tabs', role: 'tablist', 'aria-label': 'Instagram accounts' });
    for (const a of state.me.accounts) {
      wrap.append(h('button', { class: 'acct-tab', role: 'tab', 'aria-selected': String(a.id === state.accountId), onclick: () => switchAccount(a.id) },
        a.picture ? h('img', { src: a.picture, alt: '', referrerpolicy: 'no-referrer' }) : h('span', { class: 'acct-pic' }), `@${a.username}`));
    }
    if (state.me.accounts.length < state.me.limits.accounts) wrap.append(h('a', { class: 'btn sm', href: `${BASE}/connect` }, '+ Add account'));
    return wrap;
  }

  function statusChip(a) {
    if (a.status === 'reconnect') return h('span', { class: 'chip bad' }, 'Reconnect needed');
    if (a.paused) return h('span', { class: 'chip off' }, 'Paused');
    if (!a.activeRules) return h('span', { class: 'chip warn' }, 'No rules on');
    return h('span', { class: 'chip on' }, '● Live');
  }

  function accountHeader() {
    const a = account();
    const pause = h('input', { type: 'checkbox', checked: !a.paused, onchange: async (e) => {
      try {
        const { account: upd } = await api('POST', `accounts/${a.id}/pause`, { paused: !e.target.checked });
        Object.assign(a, upd);
        render();
      } catch (err) {
        e.target.checked = !e.target.checked;
        alert(err.message);
      }
    } });
    const frag = h('div', {},
      h('div', { class: 'acct-head' },
        h('div', { class: 'acct-id' },
          a.picture ? h('img', { class: 'acct-pic', src: a.picture, alt: '', referrerpolicy: 'no-referrer' }) : h('span', { class: 'acct-pic' }),
          h('div', {}, h('h2', {}, `@${a.username}`), h('div', { style: 'margin-top:6px' }, statusChip(a))),
        ),
        h('label', { class: 'toggle' }, pause, h('span', { class: 'sw' }), a.paused ? 'Replies paused' : 'Replies on'),
      ),
    );
    if (a.status === 'reconnect') frag.append(noticeEl('bad', 'Instagram stopped accepting this connection (password change, removed access or a long break). Nothing is being sent.'), h('p', {}, h('a', { class: 'btn dark', href: `${BASE}/connect` }, 'Reconnect Instagram')));
    if (a.missingPermissions?.length) frag.append(noticeEl('warn', `Instagram did not grant: ${a.missingPermissions.join(', ')}. Reconnect and keep every box ticked, or some replies will fail.`));
    return frag;
  }

  function statsRow() {
    const a = account();
    return h('div', { class: 'stats' },
      h('div', { class: 'stat' }, h('b', {}, (a.stats?.sent || 0).toLocaleString()), h('span', {}, 'DMs sent')),
      h('div', { class: 'stat' }, h('b', {}, (a.stats?.failed || 0).toLocaleString()), h('span', {}, 'Failed sends')),
      h('div', { class: 'stat' }, h('b', {}, String(a.activeRules)), h('span', {}, `Rules on, of ${state.me.limits.rules} allowed`)),
    );
  }

  function tabsEl() {
    const t = (id, label) => h('button', { class: 'tab', role: 'tab', 'aria-selected': String(state.tab === id), onclick: () => { state.tab = id; render(); } }, label);
    return h('div', { class: 'tabs', role: 'tablist' }, t('rules', 'Rules'), t('activity', 'Activity'), t('settings', 'Settings'));
  }

  function renderPanel() {
    const panel = document.getElementById('panel');
    panel.replaceChildren();
    if (state.tab === 'rules') panel.append(rulesView());
    if (state.tab === 'activity') panel.append(activityView());
    if (state.tab === 'settings') panel.append(settingsView());
    renderSavebar();
  }

  // Rules tab
  function rulesView() {
    const list = h('div', { id: 'rules' });
    if (!state.draft.length) list.append(h('div', { class: 'empty' }, h('h3', { style: 'font-size:24px;margin-bottom:8px' }, 'Start with your first rule'), h('p', { class: 'muted', style: 'margin:0' }, 'Most people start with Comment to DM: a keyword on a reel and the link they promised.')));
    state.draft.forEach((r, i) => list.append(ruleCard(r, i)));
    const adders = h('div', { style: 'display:flex;flex-wrap:wrap;gap:10px;margin-top:6px' },
      h('span', { style: 'font-weight:700;align-self:center' }, 'Add a rule:'),
      ...TRIGGERS.map((t) => h('button', { class: 'btn sm', onclick: () => addRule(t.id), disabled: state.draft.length >= state.me.limits.rules }, `+ ${t.label}`)),
    );
    return h('div', { class: 'layout' }, h('div', {}, list, adders, h('div', { id: 'savebar-slot' })), sidePanel());
  }

  function addRule(kind) {
    const r = TEMPLATES[kind]();
    const names = new Set(state.draft.map((x) => x.name));
    let n = 2;
    const base = r.name;
    while (names.has(r.name)) r.name = `${base} ${n++}`;
    state.draft.push(r);
    markDirty();
    renderPanel();
    document.querySelectorAll('.rule')[state.draft.length - 1]?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }

  function ruleCard(r, i) {
    const rerender = () => { markDirty(); renderPanel(); };
    const move = (d) => { const j = i + d; if (j < 0 || j >= state.draft.length) return; [state.draft[i], state.draft[j]] = [state.draft[j], state.draft[i]]; rerender(); };

    const head = h('div', { class: 'rule-head' },
      h('label', { class: 'toggle', title: r.enabled ? 'Rule on' : 'Rule off' }, h('input', { type: 'checkbox', checked: r.enabled !== false, 'aria-label': 'Rule on', onchange: (e) => { r.enabled = e.target.checked; rerender(); } }), h('span', { class: 'sw' })),
      h('input', { class: 'name', value: r.name, maxlength: '60', 'aria-label': 'Rule name', oninput: (e) => { r.name = e.target.value; markDirty(); } }),
      h('button', { class: 'iconbtn', title: 'Move up', 'aria-label': 'Move up', onclick: () => move(-1), disabled: i === 0 }, '↑'),
      h('button', { class: 'iconbtn', title: 'Move down', 'aria-label': 'Move down', onclick: () => move(1), disabled: i === state.draft.length - 1 }, '↓'),
      h('button', { class: 'iconbtn', title: 'Duplicate', 'aria-label': 'Duplicate', onclick: () => { const c = clone(r); c.name = `${r.name} copy`; state.draft.splice(i + 1, 0, c); rerender(); } }, '⧉'),
      h('button', { class: 'iconbtn', title: 'Delete', 'aria-label': 'Delete rule', onclick: () => { if (confirm(`Delete "${r.name}"?`)) { state.draft.splice(i, 1); rerender(); } } }, '✕'),
    );

    const seg = (options, current, onPick) => h('div', { class: 'seg' }, ...options.map(([v, l]) => h('button', { type: 'button', 'aria-pressed': String(current === v), onclick: () => onPick(v) }, l)));
    const isComment = r.trigger === 'comment';
    const noun = isComment ? 'comment' : r.trigger === 'dm' ? 'message' : 'reply';

    const body = h('div', { class: 'rule-body' },
      field('When someone sends', seg(TRIGGERS.map((t) => [t.id, t.label]), r.trigger, (v) => {
        r.trigger = v;
        if (v !== 'comment') { r.publicReply = []; r.posts = []; }
        if (v === 'story_mention') r.match = 'any';
        rerender();
      })),
      r.trigger !== 'story_mention' && field('Reply when', seg([['contains', `the ${noun} contains a keyword`], ['exact', `the ${noun} is only the keyword`], ['any', `every ${noun}`]], r.match || 'contains', (v) => { r.match = v; rerender(); })),
      r.match !== 'any' && r.trigger !== 'story_mention' && field('Keywords', keywordInput(r), 'Press Enter after each one. Not case sensitive. "link" also matches "LINK please!" but not "linked".'),
      isComment && postsField(r, rerender),
      field('DM to send', variantsEditor(r, 'dm', 'Hey {username|there}! Here is the link you asked for.', 1000), 'Add more than one version and AutoDM picks one at random, so replies feel less robotic.'),
      linkField(r),
      isComment && field('Public reply under the comment (optional)', variantsEditor(r, 'publicReply', 'Sent! Check your DMs', 300, true), 'Shows others the keyword works, which brings more comments.'),
      field('Cooldown per person', h('select', { class: 'input', style: 'max-width:240px', onchange: (e) => { r.cooldownMinutes = Number(e.target.value); markDirty(); } },
        ...COOLDOWNS.map(([v, l]) => h('option', { value: String(v), selected: Number(r.cooldownMinutes ?? 60) === v }, l))), 'Someone who comments the keyword five times gets one DM in this window.'),
    );

    return h('div', { class: `rule${r.enabled === false ? ' disabled' : ''}` }, head, body, h('div', { class: 'rule-foot' }, h('span', { class: 'muted', style: 'font-size:13px' }, `Rule ${i + 1} of ${state.draft.length}. Rules are checked top to bottom; the first match replies.`)));
  }

  function field(label, control, hint) {
    return h('div', { class: 'field' }, h('label', { class: 'lab' }, label), control, hint && h('div', { class: 'hint' }, hint));
  }

  function keywordInput(r) {
    r.keywords = r.keywords || [];
    const box = h('div', { class: 'kw' });
    const draw = () => {
      box.replaceChildren(
        ...r.keywords.map((k, i) => h('span', { class: 'k' }, k, h('button', { 'aria-label': `Remove ${k}`, onclick: () => { r.keywords.splice(i, 1); markDirty(); draw(); } }, '×'))),
        input,
      );
    };
    const commit = () => {
      const parts = input.value.split(',').map((s) => s.trim()).filter(Boolean);
      for (const p of parts) if (!r.keywords.some((k) => k.toLowerCase() === p.toLowerCase())) r.keywords.push(p.slice(0, 50));
      if (parts.length) { input.value = ''; markDirty(); draw(); input.focus(); }
    };
    const input = h('input', { placeholder: r.keywords.length ? 'Add another' : 'link, guide, price', 'aria-label': 'Add keyword',
      onkeydown: (e) => {
        if (e.key === 'Enter' || e.key === ',') { e.preventDefault(); commit(); }
        else if (e.key === 'Backspace' && !input.value && r.keywords.length) { r.keywords.pop(); markDirty(); draw(); input.focus(); }
      },
      onblur: commit });
    draw();
    return box;
  }

  function variantsEditor(r, key, placeholder, max, optional = false) {
    r[key] = Array.isArray(r[key]) ? r[key] : r[key] ? [r[key]] : [];
    if (!optional && !r[key].length) r[key].push('');
    const wrap = h('div', { class: 'variants' });
    const draw = () => {
      wrap.replaceChildren(
        ...r[key].map((text, i) => {
          const ta = h('textarea', { class: 'input', maxlength: String(max), placeholder, value: text, rows: key === 'dm' ? '3' : '2', 'aria-label': key === 'dm' ? `DM version ${i + 1}` : `Public reply ${i + 1}`, oninput: (e) => { r[key][i] = e.target.value; markDirty(); } });
          const ph = h('div', { class: 'ph' },
            h('button', { type: 'button', onclick: () => insert(ta, i, '{username|there}') }, '+ their username'),
            key === 'dm' && h('button', { type: 'button', onclick: () => insert(ta, i, '{name|there}') }, '+ their name (DMs only)'));
          return h('div', {}, h('div', { class: 'variant' }, ta, (optional || r[key].length > 1) && h('button', { class: 'iconbtn', 'aria-label': 'Remove this version', onclick: () => { r[key].splice(i, 1); markDirty(); draw(); } }, '✕')), ph);
        }),
        r[key].length < 5 && h('button', { class: 'btn sm', type: 'button', style: 'justify-self:start', onclick: () => { r[key].push(''); markDirty(); draw(); wrap.querySelectorAll('textarea')[r[key].length - 1]?.focus(); } }, r[key].length ? '+ Add another version' : '+ Add a public reply'),
      );
    };
    const insert = (ta, i, token) => {
      const s = ta.selectionStart ?? ta.value.length;
      ta.value = ta.value.slice(0, s) + token + ta.value.slice(ta.selectionEnd ?? s);
      r[key][i] = ta.value;
      markDirty();
      ta.focus();
    };
    draw();
    return wrap;
  }

  function linkField(r) {
    const on = Boolean(r.link);
    const wrap = h('div', { class: 'field' },
      h('label', { class: 'toggle' }, h('input', { type: 'checkbox', checked: on, onchange: (e) => { r.link = e.target.checked ? { title: 'Open link', url: '' } : null; markDirty(); renderPanel(); } }), h('span', { class: 'sw' }), 'Add a link button to the DM'));
    if (on) {
      wrap.append(h('div', { class: 'row2', style: 'margin-top:10px' },
        h('div', {}, h('label', { class: 'lab' }, 'Button text'), h('input', { class: 'input', maxlength: '20', value: r.link.title, placeholder: 'Get the guide', oninput: (e) => { r.link.title = e.target.value; markDirty(); } })),
        h('div', {}, h('label', { class: 'lab' }, 'Link'), h('input', { class: 'input', type: 'url', value: r.link.url, placeholder: 'https://yoursite.com/guide', oninput: (e) => { r.link.url = e.target.value.trim(); markDirty(); } })),
      ), h('div', { class: 'hint' }, 'Button text is 20 characters at most. If Instagram refuses the button, the link is sent as plain text instead.'));
    }
    return wrap;
  }

  function postsField(r, rerender) {
    r.posts = r.posts || [];
    const all = !r.posts.length && !r._pickPosts;
    const wrap = h('div', { class: 'field' }, h('label', { class: 'lab' }, 'On which posts'),
      h('div', { class: 'seg' },
        h('button', { type: 'button', 'aria-pressed': String(all), onclick: () => { r.posts = []; delete r._pickPosts; rerender(); } }, 'All posts and reels'),
        h('button', { type: 'button', 'aria-pressed': String(!all), onclick: () => { r._pickPosts = true; renderPanel(); loadMedia(); } }, 'Only the ones I pick'),
      ));
    if (!all) {
      const media = state.media[state.accountId];
      const grid = h('div', { class: 'posts', style: 'margin-top:10px' });
      if (!media) grid.append(h('p', { class: 'muted' }, state.mediaLoading ? 'Loading your posts…' : 'Could not load posts.'), !state.mediaLoading && h('button', { class: 'btn sm', onclick: () => loadMedia(true) }, 'Try again'));
      else if (!media.length) grid.append(h('p', { class: 'muted' }, 'No posts found on this account yet.'));
      else for (const m of media) {
        grid.append(h('button', { type: 'button', class: 'post', title: m.caption || m.type, 'aria-pressed': String(r.posts.includes(m.id)), onclick: () => {
          r.posts = r.posts.includes(m.id) ? r.posts.filter((x) => x !== m.id) : [...r.posts, m.id];
          markDirty();
          renderPanel();
        } }, m.thumb ? h('img', { src: m.thumb, alt: m.caption || m.type, loading: 'lazy', referrerpolicy: 'no-referrer' }) : h('span', { style: 'position:static;margin:6px' }, m.caption?.slice(0, 30) || m.type), h('span', {}, m.type)));
      }
      wrap.append(grid, h('div', { class: 'hint' }, r.posts.length ? `${r.posts.length} selected. The rule only runs on these.` : 'Pick at least one, or switch back to all posts.'));
    }
    return wrap;
  }

  async function loadMedia(force) {
    if (state.mediaLoading || (state.media[state.accountId] && !force)) return;
    state.mediaLoading = true;
    renderPanel();
    try {
      const { media } = await api('GET', `accounts/${state.accountId}/media`);
      state.media[state.accountId] = media;
    } catch {
      delete state.media[state.accountId];
    }
    state.mediaLoading = false;
    if (state.tab === 'rules') renderPanel();
  }

  function sidePanel() {
    const t = state.test;
    const input = h('input', { class: 'input', value: t.text, placeholder: 'LINK please!', 'aria-label': 'Test text', oninput: (e) => (t.text = e.target.value), onkeydown: (e) => { if (e.key === 'Enter') run(); } });
    const out = h('div', { class: 'preview' });
    if (t.result === null) out.append(h('p', { class: 'err', style: 'margin:12px 0 0' }, 'No rule would reply to that.'));
    else if (t.result) {
      out.append(h('p', { style: 'margin:12px 0 0;font-size:13.5px' }, h('b', {}, t.result.rule), t.result.enabled ? ' would reply:' : ' matches, but it is switched off:'),
        h('div', { class: 'thread' },
          h('div', { class: 'msg them' }, t.text || '(story reply)'),
          h('div', { class: 'msg us' }, t.result.dm, t.result.link && h('span', { class: 'btnlink' }, t.result.link.title))),
        t.result.publicReply && h('p', { class: 'muted', style: 'font-size:13.5px;margin:10px 0 0' }, `Public reply: "${t.result.publicReply}"`));
    }
    async function run() {
      try {
        const res = await api('POST', `accounts/${state.accountId}/test`, { trigger: t.trigger, text: t.text, rules: state.draft });
        t.result = res.match;
      } catch (err) {
        t.result = undefined;
        state.error = err.message;
        renderSavebar();
      }
      renderPanel();
    }
    return h('aside', { class: 'side' },
      h('div', { class: 'card' },
        h('h3', {}, 'Try a message'),
        h('p', { class: 'muted', style: 'font-size:14px;margin:6px 0 12px' }, 'Uses the rules on screen, saved or not. Nothing is sent.'),
        h('select', { class: 'input', style: 'margin-bottom:8px', 'aria-label': 'Type', onchange: (e) => (t.trigger = e.target.value) }, ...TRIGGERS.map((x) => h('option', { value: x.id, selected: x.id === t.trigger }, x.label))),
        input,
        h('button', { class: 'btn dark sm', style: 'margin-top:10px', onclick: run }, 'Test it'),
        out),
      h('div', { class: 'card', style: 'background:var(--cream)' },
        h('h3', {}, 'Make it work on a reel'),
        h('ol', { style: 'margin:10px 0 0;padding-left:18px;font-size:14px;display:grid;gap:6px' },
          h('li', {}, 'Say the keyword in the reel and the caption: "Comment LINK".'),
          h('li', {}, 'Keep the keyword short and unusual enough to type on purpose.'),
          h('li', {}, 'Turn on the public reply so others see it works.'),
          h('li', {}, 'Check Activity after posting.'))),
    );
  }

  function renderSavebar() {
    const slot = document.getElementById('savebar-slot');
    if (!slot) return;
    slot.replaceChildren();
    if (!state.dirty && !state.error) return;
    slot.append(h('div', { class: 'savebar', role: 'region', 'aria-label': 'Unsaved changes' },
      h('span', { style: state.error ? 'color:#ffb1ba;font-weight:600' : 'font-weight:600' }, state.error || 'Unsaved changes'),
      h('div', { style: 'display:flex;gap:8px' },
        state.dirty && h('button', { class: 'btn sm ghost', style: 'color:#fff', onclick: () => { resetDraft(); renderPanel(); } }, 'Discard'),
        state.dirty && h('button', { class: 'btn red sm', disabled: state.saving, onclick: save }, state.saving ? 'Saving…' : 'Save rules'))));
  }

  async function save() {
    state.saving = true;
    renderSavebar();
    try {
      const rules = state.draft;
      const { account: upd } = await api('PUT', `accounts/${state.accountId}/rules`, { rules });
      Object.assign(account(), upd);
      state.saving = false;
      resetDraft();
      state.notice = ['good', 'Rules saved. They apply to the next comment or message.'];
      render();
      window.scrollTo({ top: 0, behavior: 'smooth' });
    } catch (err) {
      state.saving = false;
      state.error = err.message;
      renderSavebar();
    }
  }

  // Activity tab
  function activityView() {
    const wrap = h('div', {}, h('div', { style: 'display:flex;justify-content:space-between;align-items:center;margin-bottom:14px' },
      h('p', { class: 'muted', style: 'margin:0' }, 'The last 100 replies and failures for this account.'),
      h('button', { class: 'btn sm', onclick: () => { state.activity = null; renderPanel(); } }, 'Refresh')));
    if (!state.activity) {
      wrap.append(h('div', { class: 'spin' }));
      api('GET', `accounts/${state.accountId}/activity`).then((d) => { state.activity = d.events; if (state.tab === 'activity') renderPanel(); }).catch((err) => { state.activity = []; state.error = err.message; });
      return wrap;
    }
    if (!state.activity.length) {
      wrap.append(h('div', { class: 'empty' }, h('h3', { style: 'font-size:22px;margin-bottom:6px' }, 'Nothing yet'), h('p', { class: 'muted', style: 'margin:0' }, 'Switch a rule on and comment its keyword on one of your posts from another account to see it here.')));
      return wrap;
    }
    const label = { sent: ['on', 'Sent'], failed: ['bad', 'Failed'], cooldown: ['off', 'Cooldown'], public_reply_failed: ['warn', 'Public reply failed'] };
    const trig = Object.fromEntries(TRIGGERS.map((t) => [t.id, t.short]));
    wrap.append(h('div', { class: 'feed' }, ...state.activity.map((e) => h('div', { class: 'item' },
      h('div', {}, h('span', { class: `chip ${label[e.type]?.[0] || ''}` }, label[e.type]?.[1] || e.type), h('div', { class: 'when', style: 'margin-top:6px' }, ago(e.at))),
      h('div', {}, h('b', {}, e.who || 'Someone'), ` · ${trig[e.trigger] || e.trigger} · rule "${e.rule}"`, e.text && h('div', { class: 'muted' }, `"${e.text}"`), e.error && h('div', { class: 'err' }, friendlyError(e.error))),
      h('span', {})))));
    return wrap;
  }

  function friendlyError(msg) {
    if (/24 hour|outside of allowed window|window/i.test(msg)) return 'Too late: Instagram only allows a reply within 24 hours (DMs) or 7 days (comments).';
    if (/permission|not authorized|access/i.test(msg)) return 'Instagram refused: check "Allow access to messages" is on, then reconnect.';
    if (/token|session|OAuth/i.test(msg)) return 'The Instagram connection expired. Reconnect in Settings.';
    return `Instagram said: ${msg}`;
  }

  // Settings tab
  function settingsView() {
    const a = account();
    return h('div', { class: 'settings-list' },
      h('div', { class: 'card' }, h('div', {}, h('h3', {}, 'Reconnect Instagram'), h('p', { class: 'muted' }, 'Use this after changing your Instagram password, or if replies stopped. Your rules stay.')), h('a', { class: 'btn', href: `${BASE}/connect` }, 'Reconnect')),
      h('div', { class: 'card' }, h('div', {}, h('h3', {}, 'Your data'), h('p', { class: 'muted' }, `Connected ${a.connectedAt ? new Date(a.connectedAt).toLocaleDateString() : ''}. AutoDM keeps the encrypted Instagram token, your rules and the last 100 activity entries. It does not keep message history.`)), h('a', { class: 'btn', href: state.me.githubUrl || 'https://github.com/vinayak0920/autodm' }, 'Read the code')),
      h('div', { class: 'card danger' }, h('div', {}, h('h3', {}, 'Disconnect @' + a.username), h('p', { class: 'muted' }, 'Stops all replies and deletes the token, rules and activity for this account. This cannot be undone.')),
        h('button', { class: 'btn red', onclick: async () => {
          if (!confirm(`Disconnect @${a.username} and delete its rules? This cannot be undone.`)) return;
          try {
            await api('DELETE', `accounts/${a.id}`);
            state.notice = ['good', `@${a.username} disconnected and its data deleted.`];
            state.accountId = null;
            await load();
          } catch (err) { alert(err.message); }
        } }, 'Disconnect')),
    );
  }

  window.addEventListener('beforeunload', (e) => { if (state.dirty) { e.preventDefault(); e.returnValue = ''; } });

  load().catch((err) => {
    root.replaceChildren(h('div', { class: 'center' }, h('div', { class: 'card login-card' }, h('h2', { style: 'margin-bottom:10px' }, 'AutoDM did not load'), h('p', {}, err.message), h('button', { class: 'btn dark', onclick: () => location.reload() }, 'Try again'))));
  });
})();
