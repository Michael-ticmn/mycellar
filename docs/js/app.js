import { getSession, signIn, onAuthChange } from './auth.js';
import { listBottles, createBottle, deleteBottle, pourBottle, undoPour, getBottle, getBottlesByIds, updateBottle, saveEnrichment, findDuplicate } from './bottles.js';
import { VARIETAL_NAMES, suggestDrinkWindow } from './varietal-windows.js';
import { requestPairing, requestFlight, requestFlightExtras, requestDrinkNow, requestBottleMusic, requestMusic, DECANT_PHASE, isDecantMinutes } from './pairings.js';
import { onRequestCreated, watchClaim } from './pairing-bus.js';
import {
  listPlannedFlights, getPlannedFlight, createPlannedFlight,
  updatePlannedFlight, deletePlannedFlight, requestFlightPlanEnrichment,
  attachPlannedFlightToShare, detachPlannedFlightFromShare,
  requestGuestWalkthrough,
} from './planned-flights.js';
import {
  startCamera, stopCamera, captureFrame,
  uploadCapture, submitScanRequest, waitForScanResponse,
  subscribeForResponse, signedUrlForImage, requestEnrichment,
} from './scan.js';
import {
  resolveShare, listBottlesForShare,
  requestPairingForShare, requestFlightForShare,
  requestFlightExtrasForShare, requestDrinkNowForShare,
  getSharedPlannedFlight, sendGuestMessage, guestLabelUrl,
} from './guest.js';
import { getActiveShareLink, createShareLink, revokeShareLink, shareUrlFor, listGuestMessages, countGuestMessagesSince, listAllOwnerShareLinks, listAllOwnerGuestMessages, deleteGuestMessage } from './share.js';

const STYLES = [
  'light_red','medium_red','full_red',
  'light_white','full_white',
  'rose','sparkling','dessert','fortified',
];
const SWEETNESS_OPTS = ['bone_dry','dry','off_dry','sweet'];

// The values above are the database enum and must not change — the CHECK
// constraint on bottles.style, STYLE_GROUPS, and the sommelier prompts all
// depend on them. Only what the reader sees changes. Snake case in the Add
// form and on the bottle detail page ("Style: full_red") was the schema
// showing through the interface.
const STYLE_LABELS = {
  light_red: 'Light red', medium_red: 'Medium red', full_red: 'Full-bodied red',
  light_white: 'Light white', full_white: 'Full-bodied white',
  rose: 'Rosé', sparkling: 'Sparkling', dessert: 'Dessert', fortified: 'Fortified',
};
const SWEETNESS_LABELS = {
  bone_dry: 'Bone dry', dry: 'Dry', off_dry: 'Off-dry', sweet: 'Sweet',
};
// Fall back to a de-snaked version rather than blanking out, so a value added
// to the database before it's added here still reads sensibly.
const humanize = (v) => String(v || '').replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase());
const styleLabel = (v) => (v ? (STYLE_LABELS[v] || humanize(v)) : '—');
const sweetnessLabel = (v) => (v ? (SWEETNESS_LABELS[v] || humanize(v)) : '—');

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

// ── Routing (hash-based, supports `bottle/<id>`) ──────────────────
const ROUTES = ['cellar', 'add', 'edit', 'pairing', 'flight', 'planned', 'drink-now', 'manage', 'scan', 'bottle', 'guest', 'share'];
function parseHash() {
  const h = location.hash.replace(/^#\/?/, '');
  const [route, ...params] = h.split('/');
  return { route: ROUTES.includes(route) ? route : 'cellar', params };
}
// Cancel any in-flight view fetch when a new one starts so a slow load
// can't overwrite the view the user has since navigated to.
let _viewAbort = null;
async function loadView(name) {
  // Aliases: edit → add (same form, different submit), scan → manage
  // (kept so old PWA shortcuts / bookmarks don't 404).
  const file = name === 'edit' ? 'add' : name === 'scan' ? 'manage' : name;
  if (_viewAbort) _viewAbort.abort();
  _viewAbort = new AbortController();
  try {
    const res = await fetch(`views/${file}.html`, { signal: _viewAbort.signal });
    return res.ok ? res.text() : `<p>View not found: ${name}</p>`;
  } catch (e) {
    if (e?.name === 'AbortError') return null;
    throw e;
  }
}

async function render(providedSession) {
  const { route, params } = parseHash();
  // Any navigation leaves evening mode: restores the chrome, drops the wake
  // lock and the key/visibility listeners. mountEvening re-enters if needed.
  leaveEveningMode();

  // Guest share route: anonymous, token-gated, no auth required.
  if (route === 'guest') {
    $('#auth-view').hidden = true;
    $('#app-view').hidden = false;
    $('#user-email').textContent = '';
    document.body.classList.add('guest-mode');
    const html = await loadView('guest');
    if (html === null) return;
    $('#main').innerHTML = html;
    await mountGuest(params[0]);
    return;
  }
  document.body.classList.remove('guest-mode');

  const session = providedSession !== undefined ? providedSession : await getSession();
  if (!session) { renderAuth(); return; }
  $('#auth-view').hidden = true;
  $('#app-view').hidden = false;
  $('#user-email').textContent = session.user.email;

  $$('nav a').forEach((a) => {
    const current = a.dataset.route === route;
    a.classList.toggle('active', current);
    // The class only changes a background colour, which says nothing to a
    // screen reader. aria-current is the part that announces "you are here".
    if (current) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  });

  // Best-effort: refresh the Share nav badge so the unread-guest pip
  // stays accurate as the user moves around. Cheap (one head/count
  // query against guest_messages) and tolerant of failures.
  refreshShareNavBadge().catch(() => {});

  const html = await loadView(route);
  if (html === null) return; // superseded by a newer navigation
  $('#main').innerHTML = html;
  await mountView(route, params);
}

async function mountView(route, params = []) {
  switch (route) {
    case 'cellar':     return mountCellar();
    case 'add':        return mountAddBottle();
    case 'edit':       return mountAddBottle(params[0]);
    case 'drink-now':  return mountDrinkNow();
    case 'pairing':    return mountPairing();
    case 'flight':     return mountFlight();
    case 'planned':    return mountPlanned(params[0], params[1]);
    case 'manage':     return mountManage();
    case 'scan':       return mountManage(); // legacy alias
    case 'bottle':     return mountBottleDetail(params[0]);
    case 'share':      return mountShare();
  }
}

// ── Share (owner-side: generate / revoke a guest link) ────────────
async function mountShare() {
  const form = $('#share-create-form');
  const errEl = $('#share-create-error');
  if (!form) return;

  const renderActive = (link) => {
    const panel = $('#share-active');
    if (!panel) return;
    if (!link) { panel.hidden = true; return; }
    panel.hidden = false;
    const url = shareUrlFor(link.token);
    $('#share-url').value = url;

    // QRCode is loaded as a global script tag in index.html.
    const qrEl = $('#share-qr');
    if (qrEl && window.QRCode) {
      qrEl.innerHTML = '';
      // eslint-disable-next-line no-new
      new window.QRCode(qrEl, {
        text: url,
        width: 220,
        height: 220,
        correctLevel: window.QRCode.CorrectLevel.M,
      });
    }

    const expiresAt = new Date(link.expires_at);
    const hoursLeft = Math.max(0, Math.round((expiresAt - Date.now()) / 36e5));
    const aiLeft = Math.max(0, (link.ai_quota || 0) - (link.ai_used || 0));
    $('#share-meta').textContent = `${aiLeft} of ${link.ai_quota} AI requests left · expires in ~${hoursLeft}h`;

    $('#share-revoke').onclick = async () => {
      const ok = await askConfirm({
        title: 'Revoke this share link?',
        body: 'Anyone using it will lose access immediately.',
        confirmLabel: 'Revoke',
      });
      if (!ok) return;
      try {
        await revokeShareLink(link.id);
        invalidateActiveShareLink();
        renderActive(null);
      } catch (e) { showToast(friendlyError(e)); }
    };
    $('#share-copy').onclick = async () => {
      try { await navigator.clipboard.writeText(url); showToast('Link copied'); }
      catch { $('#share-url').select(); }
    };
  };

  // Deliberately uncached: this is the page that creates and revokes links, so
  // it should always show the real current state.
  let activeLink = null;
  try {
    invalidateActiveShareLink();
    activeLink = await cachedActiveShareLink();
    renderActive(activeLink);
  } catch (e) { errEl.textContent = e.message; }

  // Guest activity feed — load + render below the share-link card.
  // Updates the unread-since timestamp once visible so the nav badge
  // clears after the host eyeballs the page.
  await renderGuestActivity(activeLink);
  if (activeLink) markGuestActivitySeen(activeLink.id);
  refreshShareNavBadge();

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    errEl.textContent = '';
    const fd = new FormData(form);
    const ttlHours = parseInt(fd.get('ttl_hours'), 10);
    const aiQuota  = parseInt(fd.get('ai_quota'),  10);
    const btn = $('#share-create-btn');
    btn.disabled = true;
    try {
      const link = await createShareLink({ ttlHours, aiQuota });
      invalidateActiveShareLink();
      activeLink = link;
      renderActive(link);
      await renderGuestActivity(link);
    } catch (err) {
      errEl.textContent = err.message;
    } finally {
      btn.disabled = false;
    }
  });
}

// ── Guest activity (owner-side feed of guest_messages) ────────────

const LAST_SEEN_GUEST_ACTIVITY_KEY = 'cellar27.lastSeenGuestActivity';
function getLastSeenGuestActivity(linkId) {
  try { return localStorage.getItem(`${LAST_SEEN_GUEST_ACTIVITY_KEY}.${linkId}`) || null; }
  catch { return null; }
}
function markGuestActivitySeen(linkId) {
  try { localStorage.setItem(`${LAST_SEEN_GUEST_ACTIVITY_KEY}.${linkId}`, new Date().toISOString()); }
  catch { /* private mode */ }
}

// The evening's soundtrack. Read-only on both sides: the host replaces it with
// "New music" (planMusicHTML) rather than editing it. Names only from the
// model by design - it has no network, so it cannot verify a link and must
// never emit one (see migration 0020); YouTube ids come from the watcher's own
// lookup (watcher/src/youtube.js).
function soundtrackHTML(plan, { heading = 'Soundtrack', extraHTML = '' } = {}) {
  const st = plan && plan.soundtrack;
  if (!st || (!st.arc && !(Array.isArray(st.suggestions) && st.suggestions.length))) return '';
  // Grouped by phase, one label per group: a plan has 3 to 4 tracks a course.
  // A lone unlabeled group ('Tonight', from soundtrackPhases) shows no label.
  const groups = soundtrackPhases(plan);
  const labelled = groups.length > 1 || groups.some((g) => g.label !== 'Tonight');
  return `<section class="planned-soundtrack"><h2>${escapeHtml(heading)}</h2>
    ${st.arc ? `<p class="soundtrack-arc">${escapeHtml(st.arc)}</p>` : ''}
    ${groups.map((g) => `<div class="soundtrack-group">
      ${labelled ? `<span class="soundtrack-phase">${escapeHtml(g.label)}</span>` : ''}
      <ul class="soundtrack-list">${g.tracks.map((t) => `<li>
        <span class="soundtrack-track"><strong>${escapeHtml(t.artist || '')}</strong>${t.title ? ` \u00b7 ${escapeHtml(t.title)}` : ''}</span>
        ${t.why ? `<span class="muted">${escapeHtml(t.why)}</span>` : ''}
      </li>`).join('')}</ul>
    </div>`).join('')}
    ${extraHTML}
  </section>`;
}

// Music for wine already chosen comes from its own request ("Add music",
// pairings.js requestMusic), never with the answer or plan itself. These name
// the pours for that request: a bottle as producer, wine, varietal, vintage;
// an outside pour as its category and name.
function pourLabel(bottle) {
  return [bottle?.producer, bottle?.wine_name, bottle?.varietal, bottle?.vintage].filter(Boolean).join(' · ');
}
function pickLabel(pick, bottle) {
  if (pick?.external) return [pick.category, pick.name].filter(Boolean).join(': ');
  return bottle ? pourLabel(bottle) : '';
}
// A saved plan's music request: the pours guests will see, in serve order,
// so the music's phases follow the courses. Food says meal or snack, which is
// how the sommelier tells a dinner from a tasting; the occasion date sets the
// season when the music is added on another day.
function planMusicContext(plan, pickBottles) {
  const pours = pickBottles.filter(({ pick }) => isVisiblePick(pick))
    .map(({ pick, bottle }) => pickLabel(pick, bottle)).filter(Boolean);
  const food = (Array.isArray(plan.food) ? plan.food : [])
    .filter((f) => f?.name).map((f) => `${f.name}${f.kind ? ` (${f.kind})` : ''}`);
  const notes = [plan.food_hint && `Food asked for: ${plan.food_hint}`, plan.notes_hint].filter(Boolean).join('. ');
  return {
    about: 'plan', pours, food,
    title: plan.title || null,
    theme: plan.theme ? String(plan.theme).replace(/_/g, ' ') : null,
    notes: notes || null,
    date: plan.occasion_date || null,
  };
}
// One music-only request for a plan, saved to it.
async function addPlanMusic(planId, ctx) {
  const response = await requestMusic(ctx);
  const st = response.payload?.soundtrack;
  if (!st || !Array.isArray(st.suggestions) || !st.suggestions.length) {
    throw new Error('The sommelier came back without music. Try again.');
  }
  await updatePlannedFlight(planId, { soundtrack: st });
  return st;
}
// The plan page's music: the soundtrack with "New music" to replace it, or
// "Add music" when there is none. The button carries its request, built from
// the plan as rendered.
function planMusicHTML(plan, pickBottles) {
  const ctx = planMusicContext(plan, pickBottles);
  const has = Array.isArray(plan.soundtrack?.suggestions) && plan.soundtrack.suggestions.length > 0;
  // "Add music" is the filled, full-width button; "New music" on a plan that
  // has music already is a quiet secondary action.
  const btn = ctx.pours.length
    ? `<p class="plan-music-action"><button type="button" class="${has ? 'ghost' : 'add-music-btn'}" data-plan-music="${escapeAttr(JSON.stringify(ctx))}">${has ? 'New music' : '♪ Add music'}</button></p>`
    : '';
  if (has) return soundtrackHTML(plan, { extraHTML: btn });
  return `<section class="planned-soundtrack add-music-card"><h2>Music</h2>
    <p class="muted">Add music once the plan is settled: the sommelier picks 3 or 4 tracks for each course, and evening mode plays them as the courses change.</p>
    ${btn}
  </section>`;
}

// A pick is either a cellar bottle or an "outside pour" - a beer, cider or
// cocktail the flight leans on that this app doesn't stock. Outside pours stay
// suggestions until the host checks them in, so everything guest-facing filters
// through here.
//
// Forward note: a future myBar app is meant to own non-wine beverages properly.
// `category` and `serving` are the seam - cellar27 stores a best guess and
// renders whatever it is handed, so myBar can supersede those values later
// without reshaping the picks array.
function isVisiblePick(p) { return !p || !p.external || p.include === true; }
function visiblePicks(plan) {
  return (Array.isArray(plan?.picks) ? plan.picks : []).filter(isVisiblePick);
}

// Bottles referenced by guest suggestions, resolved for the current render.
// Module-scoped because the card HTML is built three string-builders deep and
// threading a Map through all of them buys nothing.
let _guestActivityBottles = new Map();

async function renderGuestActivity(activeLink) {
  const section = $('#share-guest-activity');
  const list    = $('#share-guest-activity-list');
  if (!section || !list) return;

  let messages, links;
  try {
    [messages, links] = await Promise.all([
      listAllOwnerGuestMessages(),
      listAllOwnerShareLinks(),
    ]);
  } catch (e) {
    section.hidden = false;
    list.innerHTML = `<p class="error">${escapeHtml(e.message)}</p>`;
    return;
  }

  section.hidden = false;
  if (!messages.length) {
    list.innerHTML = '<p class="muted">No guest activity yet. When guests use the share link to ask the sommelier or leave a note on Tonight, it shows up here. Past tastings stay visible after the link expires.</p>';
    return;
  }

  // Resolve every bottle a guest suggested to a real wine. The host HAS RLS
  // access to `bottles` (unlike the anon guest client, which is why the guest
  // side carries its own map) - this lookup was simply never done here, so
  // picks rendered as raw uuids.
  const pickIds = [...new Set(messages.flatMap((m) =>
    (m.payload?.recommendations || []).map((r) => r.bottle_id).filter(Boolean)))];
  _guestActivityBottles = new Map();
  if (pickIds.length) {
    try {
      const rows = await getBottlesByIds(pickIds);
      _guestActivityBottles = new Map((rows || []).map((b) => [b.id, b]));
    } catch { /* names are a nicety - fall back to ids rather than blanking the feed */ }
  }

  // Group messages by share_link_id. Active link first (open), prior
  // links collapsed. Render each group split into Suggestions
  // (ai_result) vs Event comments (pour_note) so the host can scan
  // them independently.
  const byLinkId = new Map();
  for (const m of messages) {
    if (!byLinkId.has(m.share_link_id)) byLinkId.set(m.share_link_id, []);
    byLinkId.get(m.share_link_id).push(m);
  }
  const linkById = new Map(links.map((l) => [l.id, l]));

  // Order: active first (if it has messages), then everything else by
  // most recent message timestamp.
  const groupIds = [...byLinkId.keys()];
  groupIds.sort((a, b) => {
    if (activeLink && a === activeLink.id) return -1;
    if (activeLink && b === activeLink.id) return 1;
    const ta = new Date(byLinkId.get(a)[0].created_at).getTime();
    const tb = new Date(byLinkId.get(b)[0].created_at).getTime();
    return tb - ta;
  });

  list.innerHTML = groupIds.map((linkId, i) => {
    const link = linkById.get(linkId);
    const groupMessages = byLinkId.get(linkId);
    const isActive = activeLink && linkId === activeLink.id;
    return guestActivityGroupHTML({ link, linkId, groupMessages, isActive, openByDefault: i === 0 });
  }).join('');

  // Wire "Use these picks..." across all groups. One control, both
  // destinations: start a plan, or append to one that already exists.
  const messagesById = new Map(messages.map((m) => [m.id, m]));
  $$('[data-use-picks-message-id]', list).forEach((btn) => {
    btn.addEventListener('click', async () => {
      const message = messagesById.get(btn.dataset.usePicksMessageId);
      if (!message) return;
      const errEl = btn.parentElement?.querySelector('.guest-activity-error');
      const showErr = (msg) => { if (!errEl) return; errEl.hidden = !msg; errEl.textContent = msg || ''; };
      showErr('');

      // A failed plan list shouldn't cost the user the action - fall back to
      // offering New plan only.
      let plans = [];
      try { plans = await listPlannedFlights(); } catch { /* new-plan only */ }

      const choice = await askChoice({
        title: 'Use these picks',
        body: 'Start a new plan, or add them to one you already have.',
        options: [
          { value: '__new__', label: 'New plan…', primary: true },
          ...plans.slice(0, 6).map((pl) => ({
            value: pl.id,
            label: `Add to ${pl.title || 'Untitled plan'}${pl.shared_via_link_id ? ' · shared' : ''}`,
          })),
          { value: null, label: 'Cancel', ghost: true },
        ],
      });
      if (!choice) return;

      btn.disabled = true;
      const original = btn.textContent;
      btn.textContent = 'Saving…';
      try {
        if (choice === '__new__') await promoteGuestFlightToPlanned(message);
        else await addGuestPicksToPlan(choice, message);
      } catch (err) {
        btn.disabled = false;
        btn.textContent = original;
        showErr(err.message);
      }
    });
  });

  // Per-pick Pour. Confirmed, because it decrements inventory and a misfire
  // in the middle of a party is tedious to unwind.
  $$('[data-pour-now-bottle-id]', list).forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.dataset.pourNowBottleId;
      const b  = _guestActivityBottles.get(id);
      const label = b ? [b.producer, b.wine_name].filter(Boolean).join(' · ') : 'this bottle';
      const ok = await askConfirm({
        title: `Pour ${label}?`,
        body: 'This decrements the bottle count in your cellar.',
        confirmLabel: 'Pour',
      });
      if (!ok) return;
      btn.disabled = true;
      try {
        await pourBottle(id);
        showToast(`Poured ${label}.`);
      } catch (err) {
        btn.disabled = false;
        showToast(friendlyError(err));
      }
    });
  });

  // Wire per-card delete buttons. On success, re-render the whole feed so
  // group counts (and any now-empty buckets/sessions) update correctly.
  $$('[data-delete-message-id]', list).forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.dataset.deleteMessageId;
      const message = messagesById.get(id);
      const label = message?.guest_name ? `${message.guest_name}'s ` : 'this ';
      const ok = await askConfirm({
        title: `Delete ${label}guest activity?`,
        body: "This can't be undone.",
      });
      if (!ok) return;
      const card = btn.closest('.guest-activity-card');
      btn.disabled = true;
      try {
        await deleteGuestMessage(id);
        await renderGuestActivity(activeLink);
      } catch (err) {
        btn.disabled = false;
        const errEl = card?.querySelector('.guest-activity-error');
        if (errEl) { errEl.hidden = false; errEl.textContent = err.message; }
        else showToast(friendlyError(err));
      }
    });
  });
}

// One tasting session: all messages tied to a single share link, split
// into Suggestions (AI results sent back) and Event comments (pour
// notes). The active link's group is rendered open; older groups
// collapsed under <details> so the page stays scannable.
function guestActivityGroupHTML({ link, linkId, groupMessages, isActive, openByDefault }) {
  const suggestions = groupMessages.filter((m) => m.kind === 'ai_result');
  const comments    = groupMessages.filter((m) => m.kind === 'pour_note');
  const headerLabel = guestActivityGroupLabel(link, isActive);
  const counts = [
    suggestions.length ? `${suggestions.length} suggestion${suggestions.length === 1 ? '' : 's'}` : null,
    comments.length    ? `${comments.length} event comment${comments.length === 1 ? '' : 's'}`     : null,
  ].filter(Boolean).join(' · ');

  const suggestionsBlock = suggestions.length
    ? `<section class="guest-activity-bucket" data-bucket="suggestions">
        <h3>Suggestions sent back</h3>
        ${suggestions.map((m) => guestActivityCardHTML(m)).join('')}
      </section>`
    : '';
  const commentsBlock = comments.length
    ? `<section class="guest-activity-bucket" data-bucket="comments">
        <h3>Event comments</h3>
        ${comments.map((m) => guestActivityCardHTML(m)).join('')}
      </section>`
    : '';

  // Use <details> for native collapse on older groups; the active
  // tasting always opens by default.
  const open = openByDefault ? ' open' : '';
  return `<details class="guest-activity-group${isActive ? ' is-active' : ''}"${open} data-link-id="${escapeAttr(linkId)}">
    <summary>
      <span class="guest-activity-group-label">${headerLabel}</span>
      ${counts ? `<span class="guest-activity-group-counts muted">${escapeHtml(counts)}</span>` : ''}
    </summary>
    <div class="guest-activity-group-body">
      ${suggestionsBlock}
      ${commentsBlock}
    </div>
  </details>`;
}

function guestActivityGroupLabel(link, isActive) {
  if (!link) return '<span class="muted">Tasting (link deleted)</span>';
  const created = new Date(link.created_at);
  const dateLabel = created.toLocaleDateString('en-US',
    { weekday: 'short', month: 'short', day: 'numeric' });
  if (isActive) return `Active tasting <span class="muted">· started ${escapeHtml(dateLabel)}</span>`;
  if (link.revoked_at) return `Tasting from ${escapeHtml(dateLabel)} <span class="muted">· revoked</span>`;
  if (new Date(link.expires_at) <= new Date()) return `Tasting from ${escapeHtml(dateLabel)} <span class="muted">· expired</span>`;
  return `Tasting from ${escapeHtml(dateLabel)}`;
}

function guestActivityCardHTML(m) {
  const when = new Date(m.created_at);
  const ts = when.toLocaleString('en-US',
    { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  const who = m.guest_name ? escapeHtml(m.guest_name) : '<span class="muted">(unnamed guest)</span>';
  // Host-only control to prune a single guest activity item. Sits at the far
  // right of every card header (margin-left:auto in CSS).
  const delBtn = `<button type="button" class="guest-activity-delete" data-delete-message-id="${escapeAttr(m.id)}" title="Delete this activity" aria-label="Delete this activity">✕</button>`;
  if (m.kind === 'pour_note') {
    const p   = m.payload || {};
    const link = p.planned_flight_id ? `#/planned/${p.planned_flight_id}` : '#';
    return `<article class="guest-activity-card" data-kind="pour_note">
      <header class="guest-activity-head">
        <span class="guest-activity-kind">Pour note</span>
        <span class="guest-activity-who">${who}</span>
        <span class="guest-activity-ts muted">${escapeHtml(ts)}</span>
        ${delBtn}
      </header>
      <p class="guest-activity-note">${escapeHtml(p.note || '')}</p>
      <p class="muted"><a href="${escapeAttr(link)}">Open the planned flight ↗</a></p>
    </article>`;
  }
  // ai_result
  const p = m.payload || {};
  const reqType = (p.request_type || 'ai_result').replace('_', ' ');
  const ctxBits = ctxSummary(p.context, p.request_type);
  const recs    = Array.isArray(p.recommendations) ? p.recommendations : [];
  const recList = recs.length
    ? `<ul class="guest-activity-recs">${recs.map((r) => {
        const b = _guestActivityBottles.get(r.bottle_id);
        // A pick can outlive its bottle: suggested by a guest, then drunk or
        // deleted. Say so rather than rendering a dead id.
        const name = b
          ? `${escapeHtml(b.producer || '')}${b.wine_name ? ` <span class="muted">· ${escapeHtml(b.wine_name)}</span>` : ''}${b.vintage ? ` ${escapeHtml(String(b.vintage))}` : ''}`
          : '<span class="muted">no longer in the cellar</span>';
        const acts = b
          ? `<span class="guest-activity-pick-actions">
              <a href="#/bottle/${escapeAttr(b.id)}">Open</a>
              <button type="button" data-pour-now-bottle-id="${escapeAttr(b.id)}">Pour</button>
            </span>`
          : '';
        return `<li>
          <span class="qty">${escapeHtml(r.confidence || 'medium')}</span>
          <span class="guest-activity-pick-name">${name}</span>
          ${r.reasoning ? `<span class="muted"> — ${escapeHtml(r.reasoning)}</span>` : ''}
          ${acts}
        </li>`;
      }).join('')}</ul>`
    : '';
  const narrative = p.narrative
    ? narrativeBlockHTML(p.narrative, { heading: 'Narrative', headingTag: 'h4' })
    : '';
  // Any suggestion carrying picks can feed a plan - pairing, flight and
  // drink-now alike. The old gate was request_type === 'flight' only, on the
  // reasoning that pairings lack picks-as-flight semantics; but a three-course
  // pairing IS the evening's plan, so the gate is now simply "has picks".
  // "Plan", not "flight": a flight is one way to generate one, not the thing.
  const planBtn = recs.length
    ? `<div class="guest-activity-actions">
        <button type="button" data-use-picks-message-id="${escapeAttr(m.id)}">Use these picks…</button>
        <p class="error guest-activity-error" hidden></p>
      </div>`
    : '';
  return `<article class="guest-activity-card" data-kind="ai_result">
    <header class="guest-activity-head">
      <span class="guest-activity-kind">${escapeHtml(reqType)}</span>
      <span class="guest-activity-who">${who}</span>
      <span class="guest-activity-ts muted">${escapeHtml(ts)}</span>
      ${delBtn}
    </header>
    ${ctxBits ? `<p class="muted">${ctxBits}</p>` : ''}
    ${narrative}
    ${recList}
    ${planBtn}
  </article>`;
}

// Owner chose "New plan" from a guest suggestion. Works for any request
// result. Same flow as the host's own Save button on the flight
// builder: persist immediately so the row exists even if the AI
// enrichment fails, navigate to the detail page, fire the flight_plan
// enrichment in the background. Title carries the guest's name so the
// host can tell at a glance which guest's flight it was.
// Append a guest's picks to a plan that already exists.
//
// Deliberately additive and narrow. The plan keeps its own narrative (that
// column is NOT NULL and singular, and welding two narratives into one field
// produces mush), plus its food, prep and user_notes - all of which a Replace
// would have destroyed. That is why there is no Replace: it is a destructive
// shortcut for something New-plan-then-reattach already does safely.
//
// Provenance rides on each appended pick instead, so the detail page can show
// where it came from.
//
// Known consequence, surfaced rather than hidden: guest_view.pour_walkthrough
// is keyed by bottle_id, so an appended bottle shows in the guests' Tonight tab
// with no pour guidance until the walkthrough is regenerated.
async function addGuestPicksToPlan(planId, message) {
  const plan = await getPlannedFlight(planId);
  if (!plan) throw new Error('That plan no longer exists.');

  const from     = message.guest_name || 'a guest';
  const existing = Array.isArray(plan.picks) ? plan.picks : [];
  const have     = new Set(existing.map((pk) => pk.bottle_id));
  const incoming = (message.payload?.recommendations || [])
    .filter((r) => r.bottle_id && !have.has(r.bottle_id))
    .map((r) => ({
      bottle_id:  r.bottle_id,
      confidence: r.confidence || null,
      reasoning:  r.reasoning  || null,
      added_from: from,
    }));
  if (!incoming.length) throw new Error('Those picks are already in that plan.');

  await updatePlannedFlight(planId, { picks: [...existing, ...incoming] });

  const n = incoming.length;
  const noun = `${n} pick${n === 1 ? '' : 's'}`;
  showToast(plan.shared_via_link_id
    ? `Added ${noun} from ${from}. Guests won't see pour notes for them until you refresh the walkthrough.`
    : `Added ${noun} from ${from}.`);
  location.hash = `#/planned/${planId}`;
}

async function promoteGuestFlightToPlanned(message) {
  const p = message.payload || {};
  const ctx = p.context || {};
  const picks = (p.recommendations || []).map((r) => ({
    bottle_id:  r.bottle_id,
    confidence: r.confidence || null,
    reasoning:  r.reasoning  || null,
  }));
  const guestLabel = message.guest_name || 'a guest';
  const titleBits = [`From ${guestLabel}`];
  if (ctx.theme) titleBits.push(ctx.theme.replace(/_/g, ' '));
  if (ctx.food)  titleBits.push(`with ${ctx.food}`);
  const saved = await createPlannedFlight({
    title:      titleBits.join(' · '),
    theme:      ctx.theme  ?? null,
    guests:     ctx.guests ?? null,
    narrative:  p.narrative || '',
    picks,
    // Carry the guest's original food/notes intent through. Without
    // this the AI enrichment runs blind and generates generic
    // suggestions even though the guest asked for something specific.
    food_hint:  ctx.food  ?? null,
    notes_hint: ctx.notes ?? null,
  });
  // Fire-and-forget enrichment so the detail page lights up after
  // ~2 minutes without blocking the navigation.
  requestFlightPlanEnrichment(saved).catch((err) => {
    console.error('flight_plan enrichment from guest message failed:', err);
  });
  location.hash = `#/planned/${saved.id}`;
}

// Compact one-line summary of the request context — what the guest
// actually asked for. Kept escaped/short so the card stays scannable.
function ctxSummary(ctx, requestType) {
  if (!ctx || typeof ctx !== 'object') return '';
  const bits = [];
  if (requestType === 'pairing') {
    if (ctx.dish)        bits.push(`Dish: ${escapeHtml(ctx.dish)}`);
    if (ctx.occasion)    bits.push(`Occasion: ${escapeHtml(ctx.occasion)}`);
    if (ctx.constraints) bits.push(`Constraints: ${escapeHtml(ctx.constraints)}`);
  } else if (requestType === 'flight') {
    if (ctx.theme)  bits.push(`Theme: ${escapeHtml(ctx.theme.replace(/_/g, ' '))}`);
    if (ctx.length) bits.push(`${ctx.length} bottles`);
    if (ctx.food)   bits.push(`Food: ${escapeHtml(ctx.food)}`);
    if (ctx.notes)  bits.push(`Notes: ${escapeHtml(ctx.notes)}`);
  } else if (requestType === 'drink_now') {
    if (ctx.notes) bits.push(`Notes: ${escapeHtml(ctx.notes)}`);
  }
  return bits.join(' · ');
}

// Refresh the unread-pip on the Share nav icon. Called on app boot,
// after route changes, and after any owner-side action that might
// affect the count.
// The active share link changes only when the owner creates or revokes one, but
// this ran on every route change — two queries per navigation. Cache it for a
// minute and let the mutating paths clear it, so moving around the app costs
// one count query instead of two round-trips.
let _activeLinkCache = null; // { at, link }
const ACTIVE_LINK_TTL_MS = 60_000;
async function cachedActiveShareLink() {
  if (_activeLinkCache && Date.now() - _activeLinkCache.at < ACTIVE_LINK_TTL_MS) {
    return _activeLinkCache.link;
  }
  const link = await getActiveShareLink();
  _activeLinkCache = { at: Date.now(), link };
  return link;
}
function invalidateActiveShareLink() { _activeLinkCache = null; }

async function refreshShareNavBadge() {
  const navEl = $('nav a[data-route="share"]');
  if (!navEl) return;
  navEl.querySelector('.share-nav-badge')?.remove();
  let link;
  try { link = await cachedActiveShareLink(); } catch { return; }
  if (!link) return;
  const since = getLastSeenGuestActivity(link.id);
  let count;
  try { count = await countGuestMessagesSince(link.id, since); } catch { return; }
  if (count <= 0) return;
  const pip = document.createElement('span');
  pip.className = 'share-nav-badge';
  pip.textContent = count > 9 ? '9+' : String(count);
  pip.setAttribute('aria-label', `${count} new guest message${count === 1 ? '' : 's'}`);
  navEl.appendChild(pip);
}

// ── Guest share view (anonymous, token-gated, read-only) ──────────
// Share tab on the guest view - a QR of this guest URL so someone looking at
// the shared device can open the same tasting on their own phone.
//
// The token is already on screen for whoever is holding the device, so the QR
// leaks nothing new; it only saves typing a 32-char token. Uses the same
// self-hosted window.QRCode global the owner share view uses, and CSP already
// permits the data: image it produces (img-src 'self' data: blob:).
//
// selectTab is generic over [data-tab]/[data-pane], so the tab itself needs no
// JS beyond unhiding it - which is why this stays a few lines.
// Absolute date first, relative only as a hint. A guest deciding whether to
// scan wants to know if this dies tonight or next week; "in 137h" makes them
// do arithmetic. Relative is dropped past 48h, where it stops being readable.
function formatShareExpiry(iso) {
  if (!iso) return '';
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return '';
  const hours = Math.round((at - Date.now()) / 36e5);
  if (hours <= 0) return 'This link has expired.';
  const when = at.toLocaleString('en-US', {
    weekday: 'long', month: 'long', day: 'numeric',
    hour: 'numeric', minute: '2-digit',
  });
  return `Link expires ${when}${hours < 48 ? ` (about ${hours}h from now)` : ''}.`;
}

function wireGuestShareQR(meta) {
  const tab  = $('#guest-tab-share');
  const host = $('#guest-share-qr');
  if (!tab || !host) return;
  tab.hidden = false;

  const exp = $('#guest-share-expiry');
  if (exp) exp.textContent = formatShareExpiry(meta && meta.expires_at);

  // Drawn once, eagerly. The pane is hidden until its tab is selected, but
  // QRCode renders to a fixed-size canvas and needs no layout, so there is
  // nothing to defer. The childElementCount guard keeps a re-mount from
  // stacking a second canvas + img inside the plate.
  if (window.QRCode && !host.childElementCount) {
    new window.QRCode(host, {
      text: location.href,
      width: 220,
      height: 220,
      correctLevel: window.QRCode.CorrectLevel.M,
    });
  }
}

async function mountGuest(token) {
  const banner = $('#guest-banner');
  const grid = $('#guest-grid');
  const toolbar = $('#guest-toolbar');
  const tabs = $('#guest-tabs');
  if (!banner || !grid) return;

  if (!token) {
    banner.innerHTML = '<p class="error">Missing share token.</p>';
    return;
  }

  let meta;
  try { meta = await resolveShare(token); }
  catch (e) {
    banner.innerHTML = `<p class="error">${escapeHtml(e.message)}</p>`;
    return;
  }
  if (!meta) {
    banner.innerHTML = '<p class="error">This share link is invalid, revoked, or has expired.</p>';
    return;
  }

  const renderBanner = (m) => {
    const left = Math.max(0, (m.ai_quota || 0) - (m.ai_used || 0));
    banner.innerHTML = `<p class="muted">Shared cellar · ${left} request${left === 1 ? '' : 's'} left</p>`;
  };
  renderBanner(meta);
  wireGuestShareQR(meta);

  let bottles;
  try { bottles = await listBottlesForShare(token); }
  catch (e) {
    grid.innerHTML = `<p class="error">${escapeHtml(e.message)}</p>`;
    return;
  }
  if (!bottles.length) {
    grid.innerHTML = '<p class="muted">This cellar is empty.</p>';
    return;
  }

  if (toolbar) toolbar.hidden = false;
  if (tabs) tabs.hidden = false;

  // In-memory bottle map for guest-side recommendation rendering. The
  // anon client cannot read `bottles` directly (RLS), so getBottle()
  // would fail — recommendations look up by id from this map instead.
  const bottleById = new Map(bottles.map((b) => [b.id, b]));

  // The grid lists what's on hand, same as the owner's cellar (mountCellar).
  // bottleById above deliberately keeps every bottle: a Tonight pour that hits
  // quantity 0 mid-tasting, or a pick in an earlier result, must still open.
  const onHand = bottles.filter((b) => (b.quantity ?? 0) > 0);

  // Tonight tab — only surfaces when the host has attached a planned
  // flight to this share link. If a plan is attached we make Tonight
  // the default tab so guests land directly on the evening's guide.
  let tonightPlan = null;
  try { tonightPlan = await getSharedPlannedFlight(token); }
  catch { /* RPC failed — silently skip the Tonight tab */ }
  if (tonightPlan) {
    const tonightTab = $('.guest-tab[data-tab="tonight"]', tabs);
    if (tonightTab) {
      tonightTab.hidden = false;
      // selectTab does the rest: active class, aria-selected, roving tabindex,
      // and hiding every other pane.
      selectTab(tonightTab);
    }
    renderTonightPane($('#guest-tonight-root'), tonightPlan, token);
  }

  // Modal close (backdrop or ✕), Escape, and a focus trap. The lightbox on the
  // owner side already closed on Escape; this one didn't, which left keyboard
  // and screen-reader users stuck behind a dialog with no advertised way out.
  const modal = $('#guest-bottle-modal');
  $$('#guest-bottle-modal [data-close]').forEach((el) => {
    el.addEventListener('click', () => closeGuestBottleModal());
  });
  document.addEventListener('keydown', (e) => {
    if (!modal || modal.hidden) return;
    if (e.key === 'Escape') { closeGuestBottleModal(); return; }
    if (e.key !== 'Tab') return;
    // Keep Tab inside the dialog while it's open.
    const focusable = $$(
      'a[href], button:not([disabled]), input, select, textarea, [tabindex]:not([tabindex="-1"])',
      modal,
    ).filter((el) => el.offsetParent !== null);
    if (!focusable.length) return;
    const first = focusable[0];
    const last  = focusable[focusable.length - 1];
    if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
  });

  // Tabs. selectTab owns all three bits of state the role="tab" contract
  // requires — the active class, aria-selected, and the roving tabindex — so
  // they can't drift apart.
  // Function declaration, not a const: the Tonight-tab setup above runs before
  // this point and calls it.
  function selectTab(btn, { focus = false } = {}) {
    const target = btn.dataset.tab;
    $$('.guest-tab', tabs).forEach((b) => {
      const on = b === btn;
      b.classList.toggle('active', on);
      b.setAttribute('aria-selected', on ? 'true' : 'false');
      b.tabIndex = on ? 0 : -1;
    });
    $$('.guest-pane').forEach((p) => { p.hidden = p.dataset.pane !== target; });
    if (focus) btn.focus();
  }
  const visibleTabs = () => $$('.guest-tab', tabs).filter((b) => !b.hidden);
  $$('.guest-tab', tabs).forEach((btn) => {
    btn.addEventListener('click', () => selectTab(btn));
  });
  // Arrow / Home / End movement, per the WAI-ARIA tabs pattern. Wrapping, and
  // skipping the Tonight tab while it's hidden.
  tabs.addEventListener('keydown', (e) => {
    const keys = ['ArrowRight', 'ArrowLeft', 'Home', 'End'];
    if (!keys.includes(e.key)) return;
    const list = visibleTabs();
    const i = list.indexOf(document.activeElement);
    if (i < 0) return;
    e.preventDefault();
    const next = e.key === 'Home'  ? 0
               : e.key === 'End'   ? list.length - 1
               : e.key === 'ArrowRight' ? (i + 1) % list.length
               : (i - 1 + list.length) % list.length;
    selectTab(list[next], { focus: true });
  });

  // After every successful AI request: re-fetch quota and update the banner.
  const refreshQuota = async () => {
    try {
      const m = await resolveShare(token);
      if (m) renderBanner(m);
    } catch { /* non-fatal */ }
  };

  // Pair
  $('#guest-pair-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(e.currentTarget);
    const out = $('#guest-pair-result');
    await withBusySubmit(e.currentTarget, out, 'Asking the sommelier… (up to a couple of minutes)', async () => {
      const ctx = {
        dish: fd.get('dish').trim(),
        guests: numOrNull(fd.get('guests')) ?? 2,
        occasion: fd.get('occasion'),
        constraints: fd.get('constraints')?.trim() || null,
      };
      const { response } = await requestPairingForShare(token, ctx);
      await renderGuestRecommendations(out, response, bottleById, {
        token, requestType: 'pairing', context: ctx,
      });
    });
    refreshQuota();
  });

  // Flight
  $('#guest-flight-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(e.currentTarget);
    const out = $('#guest-flight-result');
    await withBusySubmit(e.currentTarget, out, 'Building the flight…', async () => {
      const ctx = {
        theme: fd.get('theme'),
        guests: numOrNull(fd.get('guests')) ?? 4,
        length: numOrNull(fd.get('length')) ?? 3,
        food:  fd.get('food')?.trim()  || null,
        notes: fd.get('notes')?.trim() || null,
      };
      const { response } = await requestFlightForShare(token, ctx);
      await renderGuestRecommendations(out, response, bottleById, {
        token, requestType: 'flight', context: ctx,
      });
    });
    refreshQuota();
  });

  // Drink now / sommelier
  $('#guest-drinknow-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(e.currentTarget);
    const out = $('#guest-drinknow-result');
    await withBusySubmit(e.currentTarget, out, 'Asking the sommelier…', async () => {
      const ctx = { notes: fd.get('notes')?.trim() || null };
      const { response } = await requestDrinkNowForShare(token, ctx);
      await renderGuestRecommendations(out, response, bottleById, {
        token, requestType: 'drink_now', context: ctx,
      });
    });
    refreshQuota();
  });

  let activeFilter = 'all';
  let sortMode = 'producer';
  let searchTerm = '';

  const repaint = () => {
    if (!onHand.length) { grid.innerHTML = '<p class="muted">No bottles on hand right now.</p>'; return; }
    let view = onHand.slice();
    if (activeFilter !== 'all') {
      const allowed = new Set(STYLE_GROUPS[activeFilter] || []);
      view = view.filter((b) => allowed.has(b.style));
    }
    if (searchTerm) {
      const q = searchTerm.toLowerCase();
      view = view.filter((b) => [b.producer, b.wine_name, b.varietal, b.region, b.country]
        .some((s) => (s || '').toLowerCase().includes(q)));
    }
    const cmp = {
      producer:       (a, b) => (a.producer || '').localeCompare(b.producer || ''),
      vintage:        (a, b) => (b.vintage || 0) - (a.vintage || 0),
      vintage_oldest: (a, b) => (a.vintage || 9999) - (b.vintage || 9999),
      drink_end:      (a, b) => (a.drink_window_end || 9999) - (b.drink_window_end || 9999),
    }[sortMode] || (() => 0);
    view.sort(cmp);

    const count = $('#guest-count');
    if (count) {
      count.hidden = view.length === onHand.length && !searchTerm && activeFilter === 'all';
      count.textContent = `${view.length} of ${onHand.length} bottles`;
    }
    if (!view.length) { grid.innerHTML = '<p class="muted">No bottles match.</p>'; return; }
    grid.innerHTML = view.map(guestBottleRowHTML).join('');
    wireGuestBottleClicks(grid, bottleById, token);
  };

  $('#guest-search')?.addEventListener('input', (e) => { searchTerm = e.target.value.trim(); repaint(); });
  $('#guest-sort')?.addEventListener('change', (e) => { sortMode = e.target.value; repaint(); });
  $$('#guest-filters .chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      setActiveChip('#guest-filters', chip);
      activeFilter = chip.dataset.styleFilter;
      repaint();
    });
  });

  repaint();
}

async function renderGuestRecommendations(resultEl, response, bottleById, opts = {}) {
  const recs = Array.isArray(response.recommendations) ? response.recommendations : [];
  const cards = recs.map((r) => {
    const bottle = bottleById.get(r.bottle_id);
    if (!bottle) {
      return `<article class="bottle-card"><div class="bottle-meta">
        <h3 class="muted">Unknown bottle</h3>
        <p class="muted">id: ${escapeHtml(r.bottle_id)}</p>
        <p>${escapeHtml(r.reasoning || '')}</p>
      </div></article>`;
    }
    return `<article class="bottle-card" data-bottle-id="${escapeAttr(bottle.id)}" data-style="${escapeAttr(bottle.style || '')}" tabindex="0">
      <div class="bottle-photo placeholder">${escapeHtml((bottle.producer || '?')[0])}</div>
      <div class="bottle-meta">
        <h3>${escapeHtml(bottle.producer)}${bottle.wine_name ? ` <span class="muted">· ${escapeHtml(bottle.wine_name)}</span>` : ''}</h3>
        <p class="muted">${escapeHtml(bottle.varietal)}${bottle.vintage ? ` · ${bottle.vintage}` : ''}</p>
        <p><span class="qty">${escapeHtml(r.confidence || 'medium')}</span> · ${escapeHtml(r.reasoning || '')}</p>
      </div>
    </article>`;
  });
  const narrative = narrativeBlockHTML(response.narrative, { heading: 'Narrative' });
  const sendBlock = (opts.token && opts.requestType) ? sendToHostBlockHTML() : '';
  resultEl.innerHTML = `
    ${narrative}
    <section>
      <h2>Picks</h2>
      <div class="grid">${cards.join('') || '<p class="muted">(no recommendations)</p>'}</div>
    </section>
    ${sendBlock}`;
  wireGuestBottleClicks(resultEl, bottleById, opts.token);
  announceResult(resultEl, recs.length);
  if (opts.token && opts.requestType) {
    wireSendToHost(resultEl, opts.token, {
      kind: 'ai_result',
      payload: {
        request_type:    opts.requestType,
        context:         opts.context || {},
        recommendations: recs,
        narrative:       response.narrative || null,
      },
    });
  }
}

// Inline "Send to host" affordance + first-time name prompt. Renders
// inside any guest result panel (Pair / Flight / Sommelier). Once sent,
// the button collapses to "Sent ✓" so the same result can't be double-
// posted from the same render. Guest's display name persists in
// localStorage so subsequent sends auto-fill.
const GUEST_NAME_KEY = 'cellar27.guestName';
function getGuestName() {
  try { return localStorage.getItem(GUEST_NAME_KEY) || ''; }
  catch { return ''; }
}
function setGuestName(name) {
  try { localStorage.setItem(GUEST_NAME_KEY, name); } catch { /* private mode */ }
}

function sendToHostBlockHTML() {
  return `<section class="send-to-host">
    <button type="button" data-send-host>Send this to the host</button>
    <form class="send-to-host-form" data-send-host-form hidden>
      <label>Your name (so the host knows who sent this)
        <input type="text" name="guest_name" placeholder="e.g. Mike" />
      </label>
      <div class="row">
        <button type="submit">Send</button>
        <button type="button" class="ghost" data-send-host-cancel>Cancel</button>
      </div>
      <p class="error send-to-host-error" hidden></p>
    </form>
  </section>`;
}

function wireSendToHost(root, token, message) {
  const btn    = $('[data-send-host]', root);
  const form   = $('[data-send-host-form]', root);
  const cancel = $('[data-send-host-cancel]', root);
  if (!btn || !form) return;
  const errEl  = $('.send-to-host-error', form);
  const showErr = (msg) => { if (!errEl) return; errEl.hidden = !msg; errEl.textContent = msg || ''; };
  const nameInput = form.querySelector('input[name="guest_name"]');
  if (nameInput) nameInput.value = getGuestName();

  const send = async (guestName) => {
    btn.disabled = true;
    btn.textContent = 'Sending…';
    try {
      await sendGuestMessage(token, { ...message, guestName });
      if (guestName) setGuestName(guestName);
      btn.textContent = 'Sent ✓';
      btn.classList.add('sent');
      form.hidden = true;
    } catch (err) {
      btn.disabled = false;
      btn.textContent = 'Send this to the host';
      showErr(err.message);
    }
  };

  btn.addEventListener('click', () => {
    const saved = getGuestName();
    if (saved) {
      // Skip the prompt — name already known. One-tap send.
      send(saved);
    } else {
      form.hidden = false;
      btn.hidden  = true;
      nameInput?.focus();
    }
  });
  cancel?.addEventListener('click', () => {
    form.hidden = true;
    btn.hidden  = false;
  });
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const name = (nameInput?.value || '').trim();
    send(name || null);
  });
}

function wireGuestBottleClicks(root, bottleById, token) {
  $$('[data-bottle-id]', root).forEach((node) => {
    node.addEventListener('click', () => {
      const b = bottleById.get(node.dataset.bottleId);
      if (b) showGuestBottleDetail(b, token);
    });
  });
}

// Render the Tonight tab — read-only walkthrough for guests of a saved
// planned flight. Falls back to plan.narrative when guest_view hasn't
// been generated yet so the page still works pre-walkthrough.
function renderTonightPane(root, plan, token) {
  if (!root || !plan) return;
  const bottles  = Array.isArray(plan.bottles) ? plan.bottles : [];
  const bottleById = new Map(bottles.map((b) => [b.id, b]));
  const picks    = visiblePicks(plan);
  const food     = Array.isArray(plan.food)    ? plan.food    : [];
  const gv       = plan.guest_view || null;
  const intro    = (gv && gv.guest_intro) || plan.narrative || '';
  const walk     = (gv && Array.isArray(gv.pour_walkthrough)) ? gv.pour_walkthrough : [];
  const walkById = new Map(walk.filter((w) => w?.bottle_id).map((w) => [w.bottle_id, w]));

  const date = plan.occasion_date
    ? new Date(plan.occasion_date + 'T00:00:00').toLocaleDateString('en-US',
        { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' })
    : '';

  const headerHTML = `<header class="guest-tonight-head">
    <h1>${escapeHtml(plan.title || "Tonight's flight")}</h1>
    ${date ? `<p class="muted">${escapeHtml(date)}</p>` : ''}
  </header>`;

  const introHTML = intro
    ? narrativeBlockHTML(intro, { heading: 'Welcome', headingTag: 'h2' })
    : '';

  const foodHTML = food.length ? `<section class="guest-tonight-food">
    <h2>On the table</h2>
    <ul class="guest-food-list">
      ${food.map((f) => `<li>
        <span class="guest-food-kind">${escapeHtml(f.kind || 'meal')}</span>
        <strong>${escapeHtml(f.name || '')}</strong>
        ${f.description ? `<span class="muted"> — ${escapeHtml(f.description)}</span>` : ''}
      </li>`).join('')}
    </ul>
  </section>` : '';

  const whenLabel = (when) => {
    const w = (when || '').toLowerCase();
    if (w === 'before') return 'Before this pour';
    if (w === 'after')  return 'After this pour';
    return 'During this pour';
  };

  const poursHTML = picks.length ? `<section class="guest-tonight-pours">
    <h2>The pours</h2>
    ${picks.map((pick, i) => {
      const num = i + 1;
      // Outside pours carry their own copy - they get no AI walkthrough entry,
      // because those are keyed one-per-bottle off the picks table.
      if (pick.external) {
        const xsub = [pick.category, pick.detail].filter(Boolean).map(escapeHtml).join(' \u00b7 ');
        return `<article class="pour-block pour-block-external">
          <div class="pour-num">Pour ${num}</div>
          <h3>${escapeHtml(pick.name || 'Outside pour')}</h3>
          ${xsub ? `<p class="muted">${xsub}</p>` : ''}
          ${pick.note ? `<p class="pour-look">${escapeHtml(pick.note)}</p>` : ''}
          ${pick.serving ? `<p class="pour-serving muted">${escapeHtml(pick.serving)}</p>` : ''}
          ${token ? pourNoteWidgetHTML() : ''}
        </article>`;
      }
      const bottle = bottleById.get(pick.bottle_id);
      const w      = walkById.get(pick.bottle_id);
      const sub    = bottle ? [bottle.varietal, bottle.vintage, bottle.region, bottle.country].filter(Boolean).map(escapeHtml).join(' · ') : '';
      const title  = bottle ? `${escapeHtml(bottle.producer)}${bottle.wine_name ? ` <span class="muted">· ${escapeHtml(bottle.wine_name)}</span>` : ''}` : `<span class="muted">Unknown bottle</span>`;
      // Explicit affordance rather than a clickable heading — guests don't
      // guess that a wine name is tappable, so the detail view went unfound.
      // Carries data-bottle-id, so wireGuestBottleClicks picks it up unchanged.
      const detailsBtn = bottle
        ? `<button type="button" class="pour-details-btn" data-bottle-id="${escapeAttr(bottle.id)}" aria-label="Bottle details for ${escapeAttr(bottle.producer || 'this bottle')}">Bottle details</button>`
        : '';
      const lookFor = w?.what_to_look_for
        ? `<p class="pour-look">${escapeHtml(w.what_to_look_for)}</p>`
        : (pick.reasoning ? `<p class="pour-look muted">${escapeHtml(pick.reasoning)}</p>` : '');
      const cue = (w?.food_cue && w.food_cue.toLowerCase() !== 'none')
        ? `<p class="food-cue-chip"><span class="food-cue-when">${escapeHtml(whenLabel(w.food_when))}</span> · ${escapeHtml(w.food_cue)}</p>`
        : '';
      const transition = w?.transition
        ? `<p class="pour-transition">${escapeHtml(w.transition)}</p>`
        : '';
      const noteWidget = token ? pourNoteWidgetHTML() : '';
      return `<article class="pour-block" data-style="${escapeAttr(bottle?.style || '')}" data-pour-bottle-id="${escapeAttr(pick.bottle_id)}">
        <div class="pour-num">Pour ${num}</div>
        <h3>${title}</h3>
        ${sub ? `<p class="muted">${sub}</p>` : ''}
        ${detailsBtn}
        ${lookFor}
        ${cue}
        ${transition}
        ${noteWidget}
      </article>`;
    }).join('')}
  </section>` : '';

  root.innerHTML = `<div class="guest-plan-tonight">
    ${headerHTML}
    ${introHTML}
    ${foodHTML}
    ${soundtrackHTML(plan, { heading: 'What\'s playing' })}
    ${poursHTML}
  </div>`;

  if (token) wirePourNoteWidgets(root, token, plan.id);
  // Pour titles carry data-bottle-id, so the same handler the Cellar tab uses
  // opens the same modal. bottleById is built from plan.bottles above, which
  // the plan RPC returns including `details` — so guests get full parity here.
  wireGuestBottleClicks(root, bottleById, token);
}

// Per-pour "Send a note to the host" affordance. Multiple notes per
// pour allowed — each submission posts a separate guest_message and
// resets the form so the guest can keep adding (e.g. one note before
// a sip, another after).
function pourNoteWidgetHTML() {
  return `<div class="pour-note">
    <button type="button" class="ghost" data-pour-note-toggle>Send a note to the host</button>
    <form class="pour-note-form" data-pour-note-form hidden>
      <textarea name="note" rows="2" placeholder="What did you notice? What would you tell the host?" required></textarea>
      <label>Your name (so the host knows who sent this)
        <input type="text" name="guest_name" placeholder="e.g. Mike" />
      </label>
      <div class="row">
        <button type="submit">Send</button>
        <button type="button" class="ghost" data-pour-note-cancel>Cancel</button>
      </div>
      <p class="muted pour-note-status" hidden></p>
      <p class="error pour-note-error" hidden></p>
    </form>
  </div>`;
}

function wirePourNoteWidgets(root, token, plannedFlightId) {
  $$('.pour-block', root).forEach((block) => {
    const bottleId = block.dataset.pourBottleId;
    const toggle   = $('[data-pour-note-toggle]', block);
    const form     = $('[data-pour-note-form]', block);
    const cancel   = $('[data-pour-note-cancel]', block);
    if (!toggle || !form) return;
    const errEl    = $('.pour-note-error', form);
    const statusEl = $('.pour-note-status', form);
    const showErr = (msg) => { if (!errEl) return; errEl.hidden = !msg; errEl.textContent = msg || ''; };
    const showOk  = (msg) => { if (!statusEl) return; statusEl.hidden = !msg; statusEl.textContent = msg || ''; };

    // Prefill from the name the guest already gave on a previous send (either
    // path writes it). Before this the pour-note form had no name field at
    // all, so a guest who only ever sent pour notes stayed anonymous with no
    // way to identify themselves.
    const nameInput = form.querySelector('input[name="guest_name"]');
    if (nameInput) nameInput.value = getGuestName();

    toggle.addEventListener('click', () => {
      form.hidden = false;
      toggle.hidden = true;
      form.querySelector('textarea')?.focus();
    });
    cancel?.addEventListener('click', () => {
      form.hidden = true;
      toggle.hidden = false;
      showErr(''); showOk('');
    });
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const ta = form.querySelector('textarea');
      const note = (ta?.value || '').trim();
      if (!note) return;
      const submitBtn = form.querySelector('button[type="submit"]');
      if (submitBtn) submitBtn.disabled = true;
      showErr(''); showOk('');
      const guestName = (nameInput?.value || '').trim();
      try {
        await sendGuestMessage(token, {
          kind: 'pour_note',
          payload: { planned_flight_id: plannedFlightId, bottle_id: bottleId, note },
          guestName,
        });
        // Remember it so the next pour's form (and the AI-result send button)
        // is prefilled — same key both paths already read.
        if (guestName) setGuestName(guestName);
        if (ta) ta.value = '';
        showOk('Sent ✓');
      } catch (err) {
        showErr(err.message);
      } finally {
        if (submitBtn) submitBtn.disabled = false;
      }
    });
  });
}

// Remembers what had focus before the dialog opened so closing can restore it,
// rather than dumping focus back at the top of the document.
let _guestModalReturnFocus = null;
function closeGuestBottleModal() {
  const modal = $('#guest-bottle-modal');
  if (!modal || modal.hidden) return;
  modal.hidden = true;
  _guestModalReturnFocus?.focus?.();
  _guestModalReturnFocus = null;
}

function showGuestBottleDetail(b, token) {
  const modal = $('#guest-bottle-modal');
  if (!modal) return;
  _guestModalReturnFocus = document.activeElement;
  const sub = [b.varietal, b.vintage, b.region, b.country].filter(Boolean).map(escapeHtml).join(' · ');
  const window = (b.drink_window_start && b.drink_window_end)
    ? `${b.drink_window_start}–${b.drink_window_end}` : '—';
  // The share RPC now returns `b.details` (sommelier enrichment jsonb —
  // tasting notes, food pairings, producer/region/serving). Render it
  // through the same helper the owner detail page uses so guests see
  // the same depth of info.
  const detailsBlock = b.details
    ? `<section class="narrative-block guest-bottle-details">
        <div class="narrative-head"><h3>More info</h3>${speakBtnHTML()}</div>
        <div class="narrative">${renderDetailsHTML(b.details)}</div>
      </section>`
    : '';
  // The Tonight plan RPC (cellar27_share_get_planned_flight) doesn't project
  // `quantity` — only the cellar-list RPC does. Render the row conditionally
  // so opening this modal from a pour doesn't print "×undefined".
  const quantityRow = Number.isFinite(b.quantity)
    ? `<dt>Quantity</dt><dd>×${b.quantity}</dd>`
    : '';
  $('#guest-bottle-detail').innerHTML = `
    <div class="guest-bottle-photo" data-photo-slot hidden></div>
    <h2>${escapeHtml(b.producer)}${b.wine_name ? ` <span class="muted">· ${escapeHtml(b.wine_name)}</span>` : ''}</h2>
    <p class="muted">${sub}</p>
    <dl class="bottle-meta-grid">
      <dt>Style</dt><dd>${escapeHtml(styleLabel(b.style))}</dd>
      ${b.sweetness ? `<dt>Sweetness</dt><dd>${escapeHtml(sweetnessLabel(b.sweetness))}</dd>` : ''}
      ${b.body ? `<dt>Body</dt><dd>${b.body} / 5</dd>` : ''}
      ${quantityRow}
      <dt>Drink window</dt><dd>${window}</dd>
    </dl>
    ${detailsBlock}`;
  modal.hidden = false;
  // Move focus into the dialog so the trap has something to hold and a screen
  // reader lands on the content rather than staying behind it.
  $('.guest-modal-close', modal)?.focus();

  // Label photo, fetched on demand. The signed URL is minted by the
  // guest-label Edge Function and lives ~10 min, so it's requested per open
  // rather than cached. Bottles with no photo (and a not-yet-deployed
  // function) resolve to null and simply leave the slot hidden — the modal is
  // fully usable without it, so nothing here blocks rendering.
  const slot = $('#guest-bottle-detail [data-photo-slot]');
  if (slot && token && b.id) {
    // Show a placeholder while the signed URL is minted, so the modal doesn't
    // silently reflow when the photo drops in. Hidden again if there's no
    // photo, which is a normal outcome, not an error worth showing.
    slot.hidden = false;
    slot.innerHTML = '<p class="muted guest-photo-pending">Loading label photo…</p>';
    guestLabelUrl(token, b.id).then((url) => {
      // Guard against a slow response landing after the guest has closed the
      // modal or clicked through to a different bottle.
      if (modal.hidden || !slot.isConnected) return;
      if (!url) { slot.hidden = true; slot.innerHTML = ''; return; }
      slot.innerHTML = `<img src="${escapeAttr(url)}" alt="Label of ${escapeAttr(b.producer || 'this bottle')}" loading="lazy">`;
    });
  }
}

function guestBottleRowHTML(b) {
  const window = (b.drink_window_start && b.drink_window_end)
    ? `${b.drink_window_start}–${b.drink_window_end}`
    : '';
  const subParts = [
    escapeHtml(b.varietal),
    b.vintage ? String(b.vintage) : '',
    b.region ? escapeHtml(b.region) : '',
  ].filter(Boolean).join(' · ');
  return `
    <article class="bottle-row" data-bottle-id="${escapeAttr(b.id)}" data-style="${escapeAttr(b.style || '')}" tabindex="0">
      <div class="bottle-row-main">
        <h3 class="bottle-row-title">${escapeHtml(b.producer)}${b.wine_name ? ` <span class="muted">· ${escapeHtml(b.wine_name)}</span>` : ''}</h3>
        <p class="bottle-row-sub muted">${subParts}</p>
      </div>
      <div class="bottle-row-aside">
        <span class="qty">×${b.quantity}</span>
        ${window ? `<span class="window muted">${window}</span>` : ''}
      </div>
    </article>`;
}

// ── Cellar grid (with search / filter / sort) ─────────────────────
const STYLE_GROUPS = {
  red:       ['light_red', 'medium_red', 'full_red'],
  white:     ['light_white', 'full_white'],
  rose:      ['rose'],
  sparkling: ['sparkling'],
  sweet:     ['dessert', 'fortified'],
};

const CELLAR_VIEW_KEY = 'cellar27.cellarView';
const getCellarView = () => localStorage.getItem(CELLAR_VIEW_KEY) === 'card' ? 'card' : 'list';
const setCellarView = (v) => { try { localStorage.setItem(CELLAR_VIEW_KEY, v); } catch { /* private mode */ } };

async function mountCellar() {
  const grid = $('#cellar-grid');
  if (!grid) return;
  grid.innerHTML = '<p class="muted">Loading…</p>';
  let bottles;
  try { bottles = await listBottles(); }
  catch (e) { grid.innerHTML = `<p class="error">${escapeHtml(e.message)}</p>`; return; }
  // The cellar shows only what's on hand. Poured-out bottles (quantity 0) are
  // kept in the DB — history, guest snapshots, re-adding later — just hidden
  // from the grid, its counts, filters, and search.
  bottles = bottles.filter((b) => (b.quantity ?? 0) > 0);
  if (!bottles.length) {
    // #/manage, not the #/scan legacy alias — this is the first screen a new
    // cellar shows, and it was the only link left pointing at the old name.
    grid.innerHTML = '<p class="muted">Empty cellar. <a href="#/manage">Scan a bottle →</a> or <a href="#/add">add manually</a>.</p>';
    return;
  }

  // Filter / sort / search / view state
  let activeFilter = 'all';
  let sortMode = $('#cellar-sort')?.value || 'recent';
  let searchTerm = '';
  let viewMode = getCellarView();

  const repaint = () => {
    let view = bottles.slice();

    // Filter by style group
    if (activeFilter !== 'all') {
      const allowed = new Set(STYLE_GROUPS[activeFilter] || []);
      view = view.filter((b) => allowed.has(b.style));
    }

    // Search across producer, wine_name, varietal, region, country
    if (searchTerm) {
      const q = searchTerm.toLowerCase();
      view = view.filter((b) => [b.producer, b.wine_name, b.varietal, b.region, b.country]
        .some((s) => (s || '').toLowerCase().includes(q)));
    }

    // Sort
    const cmp = {
      recent:         (a, b) => (b.created_at || '').localeCompare(a.created_at || ''),
      producer:       (a, b) => (a.producer || '').localeCompare(b.producer || ''),
      vintage:        (a, b) => (b.vintage || 0) - (a.vintage || 0),
      vintage_oldest: (a, b) => (a.vintage || 9999) - (b.vintage || 9999),
      drink_end:      (a, b) => (a.drink_window_end || 9999) - (b.drink_window_end || 9999),
    }[sortMode] || (() => 0);
    view.sort(cmp);

    const count = $('#cellar-count');
    if (count) {
      count.hidden = view.length === bottles.length && !searchTerm && activeFilter === 'all';
      count.textContent = `${view.length} of ${bottles.length} bottles`;
    }

    if (!view.length) {
      grid.innerHTML = '<p class="muted">No bottles match.</p>';
      return;
    }
    const builder = viewMode === 'list' ? bottleListRowHTML : bottleCardHTML;
    grid.innerHTML = view.map(builder).join('');
    grid.classList.toggle('grid', viewMode === 'card');
    grid.classList.toggle('cellar-list', viewMode === 'list');
    $$('[data-bottle-id]', grid).forEach((node) => {
      node.addEventListener('click', (e) => {
        if (e.target.closest('button')) return;
        const id = node.dataset.bottleId;
        if (id) location.hash = `#/bottle/${id}`;
      });
    });
    $$('[data-pour]',   grid).forEach((btn) => btn.addEventListener('click', onPour));
    $$('[data-delete]', grid).forEach((btn) => btn.addEventListener('click', onDelete));
  };

  // Wire toolbar
  const search = $('#cellar-search');
  if (search) search.addEventListener('input', (e) => { searchTerm = e.target.value.trim(); repaint(); });
  const sort = $('#cellar-sort');
  if (sort) sort.addEventListener('change', (e) => { sortMode = e.target.value; repaint(); });
  $$('#cellar-filters .chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      setActiveChip('#cellar-filters', chip);
      activeFilter = chip.dataset.styleFilter;
      repaint();
    });
  });
  // View toggle: persist + repaint.
  const refreshToggleActive = () => {
    $$('#cellar-view-toggle .view-toggle-btn').forEach((b) =>
      b.classList.toggle('active', b.dataset.view === viewMode));
  };
  refreshToggleActive();
  $$('#cellar-view-toggle .view-toggle-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const next = btn.dataset.view;
      if (next === viewMode) return;
      viewMode = next;
      setCellarView(next);
      refreshToggleActive();
      repaint();
    });
  });

  repaint();
}

function bottleListRowHTML(b) {
  const window = (b.drink_window_start && b.drink_window_end)
    ? `${b.drink_window_start}–${b.drink_window_end}`
    : '';
  const subParts = [
    escapeHtml(b.varietal),
    b.vintage ? String(b.vintage) : '',
    b.region ? escapeHtml(b.region) : '',
  ].filter(Boolean).join(' · ');
  return `
    <article class="bottle-row" data-bottle-id="${escapeAttr(b.id)}" data-style="${escapeAttr(b.style || '')}" tabindex="0">
      <div class="bottle-row-main">
        <h3 class="bottle-row-title">${escapeHtml(b.producer)}${b.wine_name ? ` <span class="muted">· ${escapeHtml(b.wine_name)}</span>` : ''}</h3>
        <p class="bottle-row-sub muted">${subParts}</p>
      </div>
      <div class="bottle-row-aside">
        <span class="qty">×${b.quantity}</span>
        ${window ? `<span class="window muted">${window}</span>` : ''}
      </div>
      <button class="bottle-row-pour" data-pour="${escapeAttr(b.id)}" ${b.quantity <= 0 ? 'disabled' : ''}>Pour</button>
    </article>`;
}

function bottleCardHTML(b) {
  const window = (b.drink_window_start && b.drink_window_end)
    ? `${b.drink_window_start}–${b.drink_window_end}`
    : '—';
  return `
    <article class="bottle-card" data-bottle-id="${escapeAttr(b.id)}" data-style="${escapeAttr(b.style || '')}" tabindex="0">
      <div class="bottle-photo placeholder">${escapeHtml((b.producer || '?')[0])}</div>
      <div class="bottle-meta">
        <h3>${escapeHtml(b.producer)}${b.wine_name ? ` <span class="muted">· ${escapeHtml(b.wine_name)}</span>` : ''}</h3>
        <p class="muted">
          ${escapeHtml(b.varietal)}${b.vintage ? ` · ${b.vintage}` : ''}
          ${b.region ? ` · ${escapeHtml(b.region)}` : ''}
        </p>
        <p class="meta-row">
          <span class="qty">×${b.quantity}</span>
          <span class="window">drink ${window}</span>
        </p>
        <div class="actions">
          <button data-pour="${escapeAttr(b.id)}" ${b.quantity <= 0 ? 'disabled' : ''}>Pour</button>
          <button data-delete="${escapeAttr(b.id)}" class="ghost">Delete</button>
        </div>
      </div>
    </article>`;
}

async function onPour(e) {
  const id = e.currentTarget.dataset.pour;
  try {
    await pourBottle(id);
    showToast('Poured. Undo?', { actionLabel: 'Undo', onAction: () => undoPour(id).then(() => render()) });
    render();
  } catch (err) { showToast(friendlyError(err)); }
}
async function onDelete(e) {
  const id = e.currentTarget.dataset.delete;
  if (!await askConfirm({ title: 'Delete this bottle?' })) return;
  try { await deleteBottle(id); render(); }
  catch (err) { showToast(friendlyError(err)); }
}

// ── Add / Edit bottle (manual) ────────────────────────────────────
async function mountAddBottle(bottleId) {
  const form = $('#add-bottle-form');
  if (!form) return;

  const dl = $('#varietal-options');
  if (dl) dl.innerHTML = VARIETAL_NAMES.map((v) => `<option value="${v}">`).join('');
  const styleSel = form.style;
  if (styleSel) styleSel.innerHTML = STYLES.map((s) => `<option value="${s}">${escapeHtml(styleLabel(s))}</option>`).join('');

  // Edit mode: prefill from existing row + change page heading.
  let existing = null;
  if (bottleId) {
    try { existing = await getBottle(bottleId); }
    catch (err) {
      $('#main').innerHTML = `<p class="error">${escapeHtml(err.message)}</p>`;
      return;
    }
    const heading = $('#main h1');
    if (heading) heading.textContent = 'Edit bottle';
    const submitBtn = form.querySelector('button[type="submit"]');
    if (submitBtn) submitBtn.textContent = 'Save changes';
    for (const f of ['producer','wine_name','varietal','vintage','region','country','style','sweetness','body','quantity','storage_location','acquired_date','acquired_price','drink_window_start','drink_window_end','notes']) {
      const el = form.elements[f];
      if (el && existing[f] != null) el.value = existing[f];
    }
  }

  const updateWindowHint = () => {
    const v = form.varietal.value;
    const s = form.style.value;
    const yr = parseInt(form.vintage.value, 10);
    if (!yr) { $('#window-hint').textContent = ''; return; }
    const { start, end } = suggestDrinkWindow({ varietal: v, style: s, vintage: yr });
    $('#window-hint').textContent = (start && end)
      ? `Auto: ${start}–${end} (override below if you disagree)`
      : 'No window suggestion for this varietal/style';
    if (start && !form.drink_window_start.value) form.drink_window_start.placeholder = start;
    if (end && !form.drink_window_end.value) form.drink_window_end.placeholder = end;
  };
  ['varietal','style','vintage'].forEach((n) => form[n].addEventListener('input', updateWindowHint));

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(form);
    const input = collectBottleFields(fd);
    try {
      if (bottleId) {
        await updateBottle(bottleId, input);
        location.hash = `#/bottle/${bottleId}`;
      } else {
        const created = await createBottle(input);
        location.hash = `#/bottle/${created.id}`;
        // Background: ask the sommelier for enrichment so the detail page
        // fills in tasting notes etc without the user clicking anything.
        autoEnrich(created.id);
      }
    } catch (err) { showToast(friendlyError(err)); }
  });
}

// Tracks bottles currently being enriched so the detail view can show a
// "Fetching sommelier notes…" banner instead of the Get-details button.
const enrichingBottles = new Set();
// Records the most recent enrichment failure per bottle so the detail page
// can offer a Retry instead of the spinner-forever bug from before.
const enrichFailures = new Map(); // bottleId → error message
async function autoEnrich(bottleId) {
  if (enrichingBottles.has(bottleId)) return;
  enrichingBottles.add(bottleId);
  enrichFailures.delete(bottleId);
  if (location.hash === `#/bottle/${bottleId}`) render();
  try {
    const response = await requestEnrichment(bottleId);
    const details = response.extracted?.details || response.extracted || null;
    if (details) {
      await saveEnrichment(bottleId, details);
    } else {
      enrichFailures.set(bottleId, 'No details returned by sommelier.');
    }
  } catch (err) {
    console.warn('[cellar27] autoEnrich failed:', err);
    enrichFailures.set(bottleId, err?.message || 'Sommelier request failed.');
    if (location.hash === `#/bottle/${bottleId}`) {
      showToast(`Couldn't fetch sommelier notes — tap Retry on the bottle.`);
    }
  } finally {
    enrichingBottles.delete(bottleId);
    if (location.hash === `#/bottle/${bottleId}`) render();
  }
}

function collectBottleFields(fd) {
  return {
    producer: fd.get('producer').trim(),
    wine_name: fd.get('wine_name')?.trim() || null,
    varietal: fd.get('varietal').trim(),
    vintage: numOrNull(fd.get('vintage')),
    region: fd.get('region')?.trim() || null,
    country: fd.get('country')?.trim() || null,
    style: fd.get('style'),
    sweetness: fd.get('sweetness') || null,
    body: numOrNull(fd.get('body')),
    quantity: numOrNull(fd.get('quantity')) ?? 1,
    storage_location: fd.get('storage_location')?.trim() || null,
    acquired_date: fd.get('acquired_date') || null,
    acquired_price: numOrNull(fd.get('acquired_price')),
    drink_window_start: numOrNull(fd.get('drink_window_start')),
    drink_window_end: numOrNull(fd.get('drink_window_end')),
    notes: fd.get('notes')?.trim() || null,
  };
}

// ── Sommelier requests (pairing / flight / drink-now suggestions) ────
// Animated SVG loader: tilted bottle pouring into a wine glass that
// fills, holds, then drains. Inline SVG with SMIL animation so we
// don't need any extra JS lifecycle.
function pourLoaderHTML(msg = '') {
  // Respect prefers-reduced-motion. This has to happen here rather than in CSS:
  // the animation is SMIL (<animate> elements), and the `display` property
  // doesn't apply to SVG animation elements, so no stylesheet rule can stop it.
  // Emit a static half-full glass instead — it still reads as "working", it
  // just doesn't move. Checked per render, so a mid-session OS change is picked
  // up on the next request.
  const reduceMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches;
  if (reduceMotion) {
    const staticSvg = `
    <svg class="pour-loader-svg" viewBox="0 0 36 36" aria-hidden="true" focusable="false">
      <g transform="rotate(-50 14 14)" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round" stroke-linecap="round">
        <path d="M11 3 h6 v3 c1 0.4 1.4 1.5 1.4 3 v8 a1.4 1.4 0 0 1 -1.4 1.4 h-6 a1.4 1.4 0 0 1 -1.4 -1.4 v-8 c0 -1.5 0.4 -2.6 1.4 -3 z" />
      </g>
      <path d="M17.3 23 h8.4 l-1.3 3.5 a5.2 5.2 0 0 1 -5.8 0 z" fill="currentColor" opacity="0.85" />
      <path d="M16 21 h11 l-1.3 5.5 a5.2 5.2 0 0 1 -8.4 0 z M21.5 30.4 V34 M19 34 h6"
            fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round" stroke-linecap="round" />
    </svg>`;
    return `<div class="pour-loader" role="status" aria-live="polite">${staticSvg}${msg ? `<p class="muted pour-loader-msg">${escapeHtml(msg)}</p>` : ''}</div>`;
  }
  const svg = `
    <svg class="pour-loader-svg" viewBox="0 0 36 36" aria-hidden="true" focusable="false">
      <defs>
        <clipPath id="pour-bowl-clip"><path d="M16 21 h11 l-1.3 5.5 a5.2 5.2 0 0 1 -8.4 0 z" /></clipPath>
      </defs>
      <g transform="rotate(-50 14 14)" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round" stroke-linecap="round">
        <path d="M11 3 h6 v3 c1 0.4 1.4 1.5 1.4 3 v8 a1.4 1.4 0 0 1 -1.4 1.4 h-6 a1.4 1.4 0 0 1 -1.4 -1.4 v-8 c0 -1.5 0.4 -2.6 1.4 -3 z" />
      </g>
      <circle cx="18" cy="17" r="0.9" fill="currentColor" opacity="0">
        <animate attributeName="cy" values="16;22" dur="0.9s" repeatCount="indefinite" />
        <animate attributeName="opacity" values="0;1;0" dur="0.9s" repeatCount="indefinite" />
      </circle>
      <circle cx="19" cy="17" r="0.7" fill="currentColor" opacity="0">
        <animate attributeName="cy" values="16;23" dur="0.9s" begin="0.3s" repeatCount="indefinite" />
        <animate attributeName="opacity" values="0;1;0" dur="0.9s" begin="0.3s" repeatCount="indefinite" />
      </circle>
      <rect clip-path="url(#pour-bowl-clip)" fill="currentColor" opacity="0.85" x="15" width="13" y="27" height="0">
        <animate attributeName="y" values="27;21.5;21.5;27" dur="2.4s" keyTimes="0;0.6;0.8;1" repeatCount="indefinite" />
        <animate attributeName="height" values="0;5.5;5.5;0" dur="2.4s" keyTimes="0;0.6;0.8;1" repeatCount="indefinite" />
      </rect>
      <path d="M16 21 h11 l-1.3 5.5 a5.2 5.2 0 0 1 -8.4 0 z M21.5 30.4 V34 M19 34 h6"
            fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round" stroke-linecap="round" />
    </svg>`;
  return `<div class="pour-loader" role="status" aria-live="polite">${svg}${msg ? `<p class="muted pour-loader-msg">${escapeHtml(msg)}</p>` : ''}</div>`;
}

function setBusy(resultEl, msg) {
  resultEl.innerHTML = pourLoaderHTML(msg);
}

// Wraps an async submit handler so the form's submit button is disabled
// for the duration of the request — prevents button-mashing during the
// 30–90s Claude wait that would otherwise fire parallel requests, blow
// past the in-flight cap, and burn the daily Claude budget. Also owns
// the standard error-rendering pattern so the call sites stay tight.
async function withBusySubmit(form, resultEl, msg, fn) {
  const submitBtn = form.querySelector('button[type="submit"], button:not([type])');
  if (submitBtn) submitBtn.disabled = true;
  setBusy(resultEl, msg);

  // These waits run up to five minutes against a laptop that has to be awake.
  // A loader that never changes is indistinguishable from a hung app, so count
  // up — and say which of the two situations this actually is.
  //
  // The old copy guessed: past 60s it said "still working. This needs the
  // cellar laptop awake", whether or not anything had picked the request up.
  // watchClaim reads the row's status, so we can stop guessing: unclaimed after
  // the grace period means the bridge isn't running, and that's worth saying
  // immediately rather than after a minute of false reassurance.
  const started = Date.now();
  let unclaimed = false;
  let stopClaimWatch = null;

  onRequestCreated((row) => {
    stopClaimWatch?.();
    stopClaimWatch = watchClaim('pairing_requests', row.id, {
      onUnclaimed: () => { unclaimed = true; },
      onClaimed:   () => { unclaimed = false; },   // came back mid-wait
    });
  });

  const timer = setInterval(() => {
    const el = resultEl.querySelector('.pour-loader-msg');
    if (!el) return;
    const secs = Math.round((Date.now() - started) / 1000);
    const elapsed = secs < 60 ? `${secs}s` : `${Math.floor(secs / 60)}m ${secs % 60}s`;
    if (unclaimed) {
      el.textContent = `Waiting for the cellar laptop · ${elapsed} — nothing has picked this up yet, so it's probably asleep or offline. This will run as soon as it's back.`;
      return;
    }
    el.textContent = secs > 60
      ? `${msg} · ${elapsed} — still working.`
      : `${msg} · ${elapsed}`;
  }, 1000);

  try {
    await fn();
  } catch (err) {
    resultEl.innerHTML = `<p class="error">${escapeHtml(friendlyError(err))}</p>`;
  } finally {
    clearInterval(timer);
    onRequestCreated(null);
    stopClaimWatch?.();
    if (submitBtn) submitBtn.disabled = false;
  }
}

// Owner-side counterpart to prettyShareError in guest.js. Postgres and Supabase
// speak in constraint names; the person reading has to act on it. Anything
// unrecognized passes through unchanged rather than being flattened into a
// useless "something went wrong".
function friendlyError(err) {
  const m = err?.message || String(err);
  if (/row-level security/i.test(m)) {
    // Was "… See docs/SECURITY.md." — which points a person holding a phone at
    // a Markdown file in a GitHub repo. The first sentence is the actionable
    // part; the second now says what to do rather than where to read.
    return "This account isn't allowed to make AI requests, or it has hit the hourly limit. Wait an hour and try again, or check the cellar's allowlist.";
  }
  if (/Too many pending requests/i.test(m)) return 'Too many requests already in flight — wait for one to finish.';
  if (/Too many pending scans/i.test(m))    return 'Too many scans already in flight — review or dismiss one first.';
  if (/Daily AI capacity/i.test(m))         return m;  // already written for a human
  if (/pairing_requests_context_size/i.test(m)) return 'That request is too long — shorten the notes and try again.';
  if (/Timed out waiting/i.test(m)) {
    return `${m} The cellar laptop may be asleep; the answer will appear here if it lands later.`;
  }
  if (/Failed to fetch|NetworkError/i.test(m)) return 'Network problem — check your connection and try again.';
  return m;
}

// In-memory cache of the most recent rendered AI result panel per view,
// keyed by a short string. Lets us restore the recommendations + narrative
// when the user clicks into a bottle and then navigates back — otherwise
// the result panel would be empty and they'd lose the context they were
// reading. Cleared only by a fresh submit (which overwrites) or page
// reload (in-memory only — intentional; we don't want stale results
// surviving days of inactivity).
const _aiResultCache = new Map();

// Open a bottle from an answer's picks. A Pair or Drink now answer marks its
// picks with the ask (the dish and occasion, or what was asked for), and that
// note rides in the bottle page's own history entry, so "Music for this
// bottle" there fits the moment the bottle was picked for. It survives the
// page re-rendering and Back/Forward; opening the bottle any other way
// carries no note. Setting location.hash adds the entry at once (hashchange
// fires later), so replaceState lands on the bottle page's entry.
function openBottleFromAnswer(node) {
  const id = node.dataset.bottleId;
  if (!id) return;
  const musicNote = node.closest('[data-music-note]')?.dataset.musicNote || null;
  location.hash = `#/bottle/${id}`;
  if (musicNote) history.replaceState({ musicNote }, '');
}

function cacheResult(key, resultEl) {
  if (resultEl?.innerHTML?.trim()) _aiResultCache.set(key, resultEl.innerHTML);
}
function restoreResult(key, resultEl) {
  const html = _aiResultCache.get(key);
  if (!html || !resultEl) return false;
  resultEl.innerHTML = html;
  // A restored list has no player behind it yet, so no Playing/Played flags.
  $$('.track-flag', resultEl).forEach((n) => n.remove());
  // Re-wire bottle-card click handlers — they're lost when innerHTML is
  // replaced (raw innerHTML doesn't carry attached listeners).
  $$('[data-bottle-id]', resultEl).forEach((node) => {
    node.addEventListener('click', () => openBottleFromAnswer(node));
  });
  // The Save-flight form needs the original response object, which we don't
  // keep across navigations, so the button can't work here. Replace it with a
  // line saying so — removing it outright meant the user came back from a
  // bottle and found the Save option had silently vanished, with no way to
  // tell whether they'd already saved.
  $$('.save-flight', resultEl).forEach((n) => {
    const note = document.createElement('p');
    note.className = 'muted save-flight-stale';
    note.textContent = 'Re-run the flight to save it — this is a restored view of your last result.';
    n.replaceWith(note);
  });
  return true;
}
async function renderRecommendations(resultEl, response, opts = {}) {
  const recs = Array.isArray(response.recommendations) ? response.recommendations : [];
  // One query for every pick, not one per pick. Ids the model invented (or that
  // point at a since-deleted bottle) are simply absent from the map, which is
  // the same "Unknown bottle" case the per-pick fetch produced on error.
  const byId = await getBottlesByIds(recs.map((r) => r.bottle_id));
  const cards = recs.map((r) => {
    const bottle = byId.get(r.bottle_id) || null;
    if (!bottle) {
      return `<article class="bottle-card"><div class="bottle-meta">
        <h3 class="muted">Unknown bottle</h3>
        <p class="muted">id: ${escapeHtml(r.bottle_id)}</p>
        <p>${escapeHtml(r.reasoning || '')}</p>
      </div></article>`;
    }
    return `<article class="bottle-card" data-bottle-id="${escapeAttr(bottle.id)}" data-style="${escapeAttr(bottle.style || '')}" tabindex="0">
      <div class="bottle-photo placeholder">${escapeHtml((bottle.producer || '?')[0])}</div>
      <div class="bottle-meta">
        <h3>${escapeHtml(bottle.producer)}${bottle.wine_name ? ` <span class="muted">· ${escapeHtml(bottle.wine_name)}</span>` : ''}</h3>
        <p class="muted">${escapeHtml(bottle.varietal)}${bottle.vintage ? ` · ${bottle.vintage}` : ''}</p>
        <p><span class="qty">${escapeHtml(r.confidence || 'medium')}</span> · ${escapeHtml(r.reasoning || '')}</p>
      </div>
    </article>`;
  });
  const narrative = narrativeBlockHTML(response.narrative, { heading: 'Narrative' });
  const saveSection = opts.savable ? saveFlightFormHTML() : '';
  // Pair and Drink now hand their ask to the bottle page's music (see
  // openBottleFromAnswer); a Flight asks for its music on the answer.
  const musicNote = !opts.lineup && opts.musicNote
    ? ` data-music-note="${escapeAttr(opts.musicNote)}"` : '';
  resultEl.innerHTML = `
    ${narrative}
    <section${musicNote}>
      <h2>Picks</h2>
      <div class="grid">${cards.join('') || '<p class="muted">(no recommendations)</p>'}</div>
    </section>
    ${answerMusicHTML(response, recs, byId, opts)}
    ${saveSection}`;
  $$('[data-bottle-id]', resultEl).forEach((node) => {
    node.addEventListener('click', () => openBottleFromAnswer(node));
  });
  if (opts.savable) wireSaveFlight(resultEl, response, opts.context || {});
  announceResult(resultEl, recs.length);
}

// Inline form rendered below a flight builder result so the user can
// promote it to a planned flight. Hidden until the user clicks "Save".
function saveFlightFormHTML() {
  return `<section class="save-flight">
    <button type="button" class="save-flight-toggle" data-save-flight-toggle>Save this flight</button>
    <form class="save-flight-form" data-save-flight-form hidden>
      <label>Title (optional)
        <input name="title" placeholder="e.g. Saturday with Mike" />
      </label>
      <label>Occasion date (optional)
        <input name="occasion_date" type="date" />
      </label>
      <div class="row">
        <button type="submit">Save flight &amp; plan</button>
        <button type="button" class="ghost" data-save-flight-cancel>Cancel</button>
      </div>
      <p class="muted save-flight-hint">After saving we'll ask the sommelier to suggest food and prep. You can edit anything, and add music from the plan once it's settled.</p>
    </form>
  </section>`;
}

function wireSaveFlight(resultEl, response, context) {
  const toggle = $('[data-save-flight-toggle]', resultEl);
  const form   = $('[data-save-flight-form]', resultEl);
  const cancel = $('[data-save-flight-cancel]', resultEl);
  if (!toggle || !form) return;
  toggle.addEventListener('click', () => {
    form.hidden = false;
    toggle.hidden = true;
    form.querySelector('input[name="title"]')?.focus();
  });
  cancel?.addEventListener('click', () => {
    form.hidden = true;
    toggle.hidden = false;
  });
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(form);
    const submitBtn = form.querySelector('button[type="submit"]');
    if (submitBtn) submitBtn.disabled = true;
    try {
      const picks = (response.recommendations || []).map((r) => ({
        bottle_id:  r.bottle_id,
        confidence: r.confidence || null,
        reasoning:  r.reasoning  || null,
      }));
      const saved = await createPlannedFlight({
        title:             fd.get('title')?.toString().trim() || null,
        occasion_date:     fd.get('occasion_date')?.toString() || null,
        source_request_id: response.request_id || null,
        theme:             context.theme  ?? null,
        guests:            context.guests ?? null,
        narrative:         response.narrative || '',
        picks,
        // Preserve the original food/notes from the flight builder so
        // the AI enrichment honors them and the detail page can show
        // the host what they originally asked for.
        food_hint:         context.food  ?? null,
        notes_hint:        context.notes ?? null,
      });
      // Fire-and-forget the AI enrichment — the detail page subscribes
      // to the response itself, so we don't have to await it here.
      requestFlightPlanEnrichment(saved).catch((err) => {
        console.error('flight_plan enrichment failed:', err);
      });
      location.hash = `#/planned/${saved.id}`;
    } catch (err) {
      const errEl = form.querySelector('.error') || (() => {
        const p = document.createElement('p');
        p.className = 'error';
        form.appendChild(p);
        return p;
      })();
      errEl.textContent = err?.message || String(err);
    } finally {
      if (submitBtn) submitBtn.disabled = false;
    }
  });
}

// Wrap a narrative blob with a Read-aloud button. Heading is optional;
// when set, the button sits inline with the heading. The button is
// wired by a global click delegate that calls window.speechSynthesis
// on the sibling .narrative's textContent.
function narrativeBlockHTML(text, opts = {}) {
  if (!text) return '';
  const heading = opts.heading || '';
  const headingTag = opts.headingTag || 'h2';
  const wrapStyle = opts.wrapStyle || '';
  const headHTML = heading
    ? `<div class="narrative-head"><${headingTag}>${escapeHtml(heading)}</${headingTag}>${speakBtnHTML()}</div>`
    : `<div class="narrative-head narrative-head-bare">${speakBtnHTML()}</div>`;
  return `<section class="narrative-block"${wrapStyle ? ` style="${wrapStyle}"` : ''}>${headHTML}<div class="narrative">${markdownLite(text)}</div></section>`;
}
function speakBtnHTML() {
  return `<span class="speak-control">
    <button type="button" class="narrative-speak" data-speak-target aria-label="Read aloud" title="Read aloud">
      <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" focusable="false">
        <path fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round" stroke-linecap="round"
              d="M5 9 h3 l5 -4 v14 l-5 -4 h-3 z M16 9 a3 3 0 0 1 0 6 M18 7 a6 6 0 0 1 0 10" />
      </svg>
    </button>
    <button type="button" class="narrative-voice-toggle" data-voice-toggle aria-label="Voice settings" title="Voice settings">
      <svg viewBox="0 0 24 24" width="12" height="12" aria-hidden="true" focusable="false">
        <path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" d="M6 9 l6 6 l6 -6" />
      </svg>
    </button>
  </span>`;
}

// Voice + rate persistence + cache.
const VOICE_KEY = 'cellar27.voiceURI';
const RATE_KEY  = 'cellar27.voiceRate';
let _voices = [];
function loadVoices() { _voices = window.speechSynthesis?.getVoices() || []; }
loadVoices();
window.speechSynthesis?.addEventListener?.('voiceschanged', () => {
  loadVoices();
  // If the picker is open, refresh its list so newly-loaded voices appear.
  if (!$('#voice-picker')?.hidden) renderVoiceList();
});
function getSavedRate() {
  const r = parseFloat(localStorage.getItem(RATE_KEY));
  return (r >= 0.5 && r <= 2) ? r : 0.95;
}

let _speakingBtn = null;
function toggleSpeak(text, btn) {
  const synth = window.speechSynthesis;
  if (!synth) { showToast("Read-aloud isn't supported on this browser."); return; }
  const wasThis = _speakingBtn === btn;
  if (synth.speaking || synth.pending) {
    synth.cancel();
    if (_speakingBtn) { _speakingBtn.classList.remove('speaking'); _speakingBtn = null; }
    if (wasThis) return; // just stop
  }
  const utter = new SpeechSynthesisUtterance(text);
  utter.rate = getSavedRate();
  const wantedURI = localStorage.getItem(VOICE_KEY);
  if (wantedURI) {
    const v = _voices.find((x) => x.voiceURI === wantedURI);
    if (v) utter.voice = v;
  }
  const clear = () => {
    btn.classList.remove('speaking');
    if (_speakingBtn === btn) _speakingBtn = null;
  };
  utter.onend = clear;
  utter.onerror = clear;
  _speakingBtn = btn;
  btn.classList.add('speaking');
  synth.speak(utter);
}

// Say one short line (the decant timer's "ready to pour") in the read-aloud
// voice and rate. Resolves once said, or on any failure; never rejects. A
// phone only lets a page speak after a tap on it, which starting the timer is.
function speakCue(text) {
  const synth = window.speechSynthesis;
  if (!synth || !text) return Promise.resolve();
  return new Promise((resolve) => {
    const utter = new SpeechSynthesisUtterance(text);
    utter.rate = getSavedRate();
    const wantedURI = localStorage.getItem(VOICE_KEY);
    const v = wantedURI && _voices.find((x) => x.voiceURI === wantedURI);
    if (v) utter.voice = v;
    utter.onend = () => resolve();
    utter.onerror = () => resolve();
    synth.speak(utter);
  });
}
// Delegate: any tap on a Read-aloud button finds the nearest .narrative
// element in the same .narrative-block and reads its plain text.
document.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-speak-target]');
  if (!btn) return;
  const block = btn.closest('.narrative-block, .bottle-details-section, section, article');
  const narrEl = block?.querySelector('.narrative');
  const text = narrEl?.textContent?.trim();
  if (text) toggleSpeak(text, btn);
});
// Stop on navigation so a half-read narrative doesn't keep talking;
// also close the voice picker.
window.addEventListener('hashchange', () => {
  if (window.speechSynthesis?.speaking) window.speechSynthesis.cancel();
  if (_speakingBtn) { _speakingBtn.classList.remove('speaking'); _speakingBtn = null; }
  closeVoicePicker();
});

// ── Voice picker ──────────────────────────────────────────────────
function renderVoiceList() {
  const list = $('#voice-list');
  if (!list) return;
  const enOnly = $('#voice-en-only')?.checked ?? true;
  const saved = localStorage.getItem(VOICE_KEY);
  const filtered = (enOnly ? _voices.filter((v) => /^en/i.test(v.lang)) : _voices.slice());
  // Sort: enhanced/local-service first, then by name.
  filtered.sort((a, b) => (Number(b.localService) - Number(a.localService)) || a.name.localeCompare(b.name));
  if (!filtered.length) {
    list.innerHTML = `<li class="muted" style="padding:.4rem .5rem;">No voices available.</li>`;
    return;
  }
  const savedAvailable = saved && _voices.some((v) => v.voiceURI === saved);
  const note = saved && !savedAvailable
    ? `<li class="muted" style="padding:.4rem .5rem; font-size:.8rem;">(Saved voice not available on this device — using default.)</li>`
    : '';
  list.innerHTML = note + filtered.map((v) => {
    const checked = (saved && v.voiceURI === saved) ? 'checked' : '';
    return `<li><label class="voice-row">
      <input type="radio" name="voice" value="${escapeAttr(v.voiceURI)}" ${checked} />
      <span class="voice-name">${escapeHtml(v.name)}</span>
      <span class="muted voice-lang">${escapeHtml(v.lang)}${v.default ? ' · default' : ''}</span>
    </label></li>`;
  }).join('');
}
function openVoicePicker(anchorBtn) {
  const picker = $('#voice-picker');
  if (!picker) return;
  // Position relative to the anchor; clamp to viewport.
  const r = anchorBtn.getBoundingClientRect();
  picker.hidden = false;
  // Force-render so we can measure dimensions.
  const pickerW = Math.min(320, window.innerWidth - 16);
  picker.style.width = pickerW + 'px';
  let left = r.right + window.scrollX - pickerW;
  left = Math.max(8 + window.scrollX, Math.min(left, window.scrollX + window.innerWidth - pickerW - 8));
  picker.style.left = left + 'px';
  picker.style.top = (r.bottom + window.scrollY + 6) + 'px';
  // Hydrate fields from saved state.
  const enOnly = $('#voice-en-only');
  if (enOnly) enOnly.checked = true;
  const rateInput = $('#voice-rate');
  const rateDisplay = $('#voice-rate-display');
  if (rateInput && rateDisplay) {
    const r0 = getSavedRate();
    rateInput.value = String(r0);
    rateDisplay.textContent = `${r0.toFixed(2)}×`;
  }
  renderVoiceList();
}
function closeVoicePicker() {
  const picker = $('#voice-picker');
  if (picker && !picker.hidden) picker.hidden = true;
}
function mountVoicePicker() {
  const picker = $('#voice-picker');
  if (!picker || picker.dataset.wired) return;
  picker.dataset.wired = '1';
  $('#voice-picker-close')?.addEventListener('click', closeVoicePicker);
  $('#voice-en-only')?.addEventListener('change', renderVoiceList);
  $('#voice-list')?.addEventListener('change', (e) => {
    const radio = e.target.closest('input[type="radio"][name="voice"]');
    if (radio?.value) localStorage.setItem(VOICE_KEY, radio.value);
  });
  $('#voice-rate')?.addEventListener('input', (e) => {
    const v = parseFloat(e.target.value);
    if (!Number.isFinite(v)) return;
    localStorage.setItem(RATE_KEY, String(v));
    const display = $('#voice-rate-display');
    if (display) display.textContent = `${v.toFixed(2)}×`;
  });
  $('#voice-test')?.addEventListener('click', () => {
    const fakeBtn = $('#voice-test'); // its .speaking class is harmless here
    toggleSpeak('This is the cellar27 sommelier voice.', fakeBtn);
  });
  // Click-outside dismiss.
  document.addEventListener('click', (e) => {
    if (picker.hidden) return;
    if (e.target.closest('#voice-picker')) return;
    if (e.target.closest('[data-voice-toggle]')) return;
    closeVoicePicker();
  });
  // Caret-button delegate.
  document.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-voice-toggle]');
    if (!btn) return;
    if (!picker.hidden) { closeVoicePicker(); return; }
    openVoicePicker(btn);
  });
}

function markdownLite(md) {
  const escaped = escapeHtml(md);
  const inline = escaped
    .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|\W)\*(.+?)\*(?=\W|$)/g, '$1<em>$2</em>');
  return inline.split(/\n{2,}/).map((p) => `<p>${p.replace(/\n/g, '<br>')}</p>`).join('');
}

function mountPairing() {
  const form = $('#pairing-form');
  const result = $('#pairing-result');
  if (!form) return;
  restoreResult('pairing', result);
  wireAskMusic(result);
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(form);
    await withBusySubmit(form, result, 'Asking your sommelier… (up to a couple of minutes)', async () => {
      const dish = fd.get('dish').trim();
      const occasion = fd.get('occasion');
      const { response } = await requestPairing({
        dish,
        guests: numOrNull(fd.get('guests')) ?? 2,
        occasion,
        constraints: fd.get('constraints')?.trim() || null,
      });
      await renderRecommendations(result, response, {
        cacheKey: 'pairing',
        musicNote: `Pairing with ${dish}${occasion ? ` (${occasion})` : ''}`,
      });
      cacheResult('pairing', result);
    });
  });
}

function mountFlight() {
  const form = $('#flight-form');
  const result = $('#flight-result');
  if (form) {
    restoreResult('flight', result);
    wireAskMusic(result);
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const fd = new FormData(form);
      await withBusySubmit(form, result, 'Building the flight… (this may take a couple of minutes)', async () => {
        const theme  = fd.get('theme');
        const guests = numOrNull(fd.get('guests')) ?? 4;
        const length = numOrNull(fd.get('length')) ?? 3;
        const food   = fd.get('food')?.trim()  || null;
        const notes  = fd.get('notes')?.trim() || null;
        const { request, response } = await requestFlight({ theme, guests, length, food, notes });
        // Stamp the request id onto the response so the Save handler can
        // record source_request_id without having to refetch.
        response.request_id = request.id;
        await renderRecommendations(result, response, {
          savable: true,
          context: { theme, guests, length, food, notes },
          cacheKey: 'flight',
          lineup: true,   // a flight pours every pick: one music request for all of them
          musicNote: [theme && `A ${String(theme).replace(/_/g, ' ')} flight`, food && `Food: ${food}`, notes]
            .filter(Boolean).join('. ') || null,
        });
        cacheResult('flight', result);
      });
    });
  }
  const extrasForm = $('#flight-extras-form');
  const extrasResult = $('#flight-extras-result');
  if (extrasForm) {
    restoreResult('flight-extras', extrasResult);
    extrasForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      const fd = new FormData(extrasForm);
      await withBusySubmit(extrasForm, extrasResult, 'Asking your sommelier what to add…', async () => {
        const { response } = await requestFlightExtras({
          themeHint: fd.get('theme_hint')?.trim() || null,
        });
        // No structured cellar picks — render narrative only.
        extrasResult.innerHTML = response.narrative
          ? narrativeBlockHTML(response.narrative, { heading: 'Suggestions', headingTag: 'h3' })
          : '<p class="muted">(no suggestions)</p>';
        cacheResult('flight-extras', extrasResult);
      });
    });
  }
}

// ── Planned flights ───────────────────────────────────────────────

async function mountPlanned(id, sub) {
  const root = $('#planned-root');
  if (!root) return;
  if (id && sub === 'evening') await mountEvening(root, id);
  else if (id) await mountPlannedDetail(root, id);
  else    await mountPlannedList(root);
}

async function mountPlannedList(root) {
  root.innerHTML = `<h1>Planned flights</h1>
    <p class="muted">Flights you've saved from the Flight builder, with food and prep notes for the night.</p>
    <div id="planned-list" class="planned-list">Loading…</div>`;
  let plans;
  try { plans = await listPlannedFlights(); }
  catch (e) {
    $('#planned-list', root).innerHTML = `<p class="error">${escapeHtml(e.message)}</p>`;
    return;
  }
  if (!plans.length) {
    $('#planned-list', root).innerHTML = `<p class="muted">No planned flights yet. Build one in the
      <a href="#/flight">Flight builder</a> and click <em>Save this flight</em> to plan the evening.</p>`;
    return;
  }
  const today = new Date().toISOString().slice(0, 10);
  const upcoming = [], undated = [], past = [];
  for (const p of plans) {
    if (!p.occasion_date) undated.push(p);
    else if (p.occasion_date >= today) upcoming.push(p);
    else past.push(p);
  }
  const section = (title, list) => list.length
    ? `<section><h2>${title}</h2><div class="planned-cards">${list.map(plannedCardHTML).join('')}</div></section>`
    : '';
  $('#planned-list', root).innerHTML = [
    section('Upcoming', upcoming),
    section('Undated',  undated),
    section('Past',     past),
  ].filter(Boolean).join('') || '<p class="muted">(nothing here yet)</p>';
  $$('[data-planned-id]', root).forEach((node) => {
    node.addEventListener('click', () => {
      location.hash = `#/planned/${node.dataset.plannedId}`;
    });
  });
}

function plannedCardHTML(p) {
  const date = p.occasion_date
    ? new Date(p.occasion_date + 'T00:00:00').toLocaleDateString('en-US',
        { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' })
    : '';
  const picksCount = Array.isArray(p.picks) ? p.picks.length : 0;
  const themeLabel = p.theme ? p.theme.replace(/_/g, ' ') : '';
  const enrichmentState = (p.food == null && p.prep == null)
    ? '<span class="planned-card-pending">plan pending</span>'
    : '';
  return `<article class="planned-card" data-planned-id="${escapeAttr(p.id)}" tabindex="0">
    <h3>${escapeHtml(p.title || 'Untitled flight')}</h3>
    <p class="muted">${escapeHtml(date)}${date && themeLabel ? ' · ' : ''}${escapeHtml(themeLabel)}</p>
    <p class="muted">${picksCount} bottle${picksCount === 1 ? '' : 's'} ${enrichmentState}</p>
  </article>`;
}

async function mountPlannedDetail(root, id) {
  root.innerHTML = '<p class="muted">Loading…</p>';
  let plan;
  try { plan = await getPlannedFlight(id); }
  catch (e) { root.innerHTML = `<p class="error">${escapeHtml(e.message)}</p>`; return; }
  if (!plan) { root.innerHTML = '<p class="muted">Planned flight not found.</p>'; return; }

  await renderPlannedDetail(root, plan);

  // If enrichment hasn't landed yet, poll for it. The save flow fires the
  // request in the background; we just watch the row for food/prep
  // appearing. Bounded so a watcher outage doesn't poll forever.
  if (plan.food == null && plan.prep == null) pollForEnrichment(root, plan.id);
}

async function pollForEnrichment(root, id) {
  const deadline = Date.now() + 5 * 60_000;
  // Back off rather than hammering a fixed 4s for the full five minutes: the
  // enrichment usually lands in the first 30–90s, so a flat interval spent ~75
  // queries to catch something the first handful almost always got. Start
  // tight, ease to 20s. Same shape as the guest-side poll in guest.js.
  let delay = 4000;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, delay));
    delay = Math.min(Math.round(delay * 1.5), 20_000);
    // Stop if the user navigated away.
    if (!document.body.contains(root) || location.hash !== `#/planned/${id}`) return;
    let fresh;
    try { fresh = await getPlannedFlight(id); }
    catch { continue; }
    if (!fresh) return;
    if (fresh.food != null || fresh.prep != null) {
      await renderPlannedDetail(root, fresh);
      return;
    }
  }
}

async function renderPlannedDetail(root, plan) {
  // Pre-fetch each pick's bottle so we can show producer/varietal next to
  // its prep row. Tolerant of deleted bottles (unknown id renders muted).
  const picks = Array.isArray(plan.picks) ? plan.picks : [];
  const pickById = await getBottlesByIds(picks.filter((p) => !p.external).map((p) => p.bottle_id));
  const bottles = picks.map((p) => ({ pick: p, bottle: p.external ? null : (pickById.get(p.bottle_id) || null) }));

  const headerHTML = `
    <header class="planned-header">
      <label>Title <input type="text" data-field="title" value="${escapeAttr(plan.title || '')}" placeholder="Untitled flight" /></label>
      <label>Occasion date <input type="date" data-field="occasion_date" value="${escapeAttr(plan.occasion_date || '')}" /></label>
      <p class="muted planned-meta">
        ${plan.theme ? `Theme: ${escapeHtml(plan.theme.replace(/_/g, ' '))}` : ''}
        ${plan.guests ? ` · ${plan.guests} guests` : ''}
      </p>
    </header>`;

  const eveningHTML = visiblePicks(plan).length
    ? `<p class="planned-evening-entry"><a class="btn" href="#/planned/${escapeAttr(plan.id)}/evening">Start the evening</a>
        <span class="muted">One course per screen, for the night itself.</span></p>`
    : '';

  const narrativeHTML = plan.narrative
    ? narrativeBlockHTML(plan.narrative, { heading: 'Narrative' })
    : '';

  const picksHTML = `<section><h2>Picks</h2>
    <div class="grid">${bottles.map(({ pick, bottle }) => pick.external ? `
      <article class="bottle-card outside-pour-card">
        <div class="bottle-meta">
          <h3>${escapeHtml(pick.name || 'Outside pour')}</h3>
          <p class="muted">${escapeHtml(pick.category || 'other')}${pick.detail ? ` \u00b7 ${escapeHtml(pick.detail)}` : ''}</p>
          ${pick.note ? `<p>${escapeHtml(pick.note)}</p>` : ''}
          ${pick.serving ? `<p class="muted">${escapeHtml(pick.serving)}</p>` : ''}
          <label class="outside-pour-toggle">
            <input type="checkbox" data-outside-pour="${escapeAttr(pick.name || '')}"${pick.include ? ' checked' : ''} />
            Show this to guests
          </label>
        </div>
      </article>` : bottle ? `
      <article class="bottle-card" data-bottle-id="${escapeAttr(bottle.id)}" data-style="${escapeAttr(bottle.style || '')}" tabindex="0">
        <div class="bottle-photo placeholder">${escapeHtml((bottle.producer || '?')[0])}</div>
        <div class="bottle-meta">
          <h3>${escapeHtml(bottle.producer)}${bottle.wine_name ? ` <span class="muted">· ${escapeHtml(bottle.wine_name)}</span>` : ''}</h3>
          <p class="muted">${escapeHtml(bottle.varietal)}${bottle.vintage ? ` · ${bottle.vintage}` : ''}</p>
          ${pick.reasoning ? `<p>${escapeHtml(pick.reasoning)}</p>` : ''}
        </div>
      </article>` : `<article class="bottle-card"><div class="bottle-meta">
        <h3 class="muted">Unknown bottle</h3>
        <p class="muted">id: ${escapeHtml(pick.bottle_id)}</p>
      </div></article>`).join('')}</div>
  </section>`;

  const enrichmentPending = (plan.food == null && plan.prep == null);

  // Original food/notes intent — captured at save time, preserved
  // through the AI enrichment so the host always knows what was asked.
  const intentHTML = (plan.food_hint || plan.notes_hint) ? `
    <section class="planned-intent">
      <h3>Original ask</h3>
      ${plan.food_hint  ? `<p><span class="muted">Food:</span> ${escapeHtml(plan.food_hint)}</p>`  : ''}
      ${plan.notes_hint ? `<p><span class="muted">Notes:</span> ${escapeHtml(plan.notes_hint)}</p>` : ''}
    </section>` : '';

  const foodHTML = `<section class="planned-food"><h2>Food</h2>
    ${enrichmentPending
      ? '<p class="muted">Sommelier is preparing food suggestions…</p>'
      : `<p class="muted food-hint">Options to choose from — keep what you'll serve, edit or delete the rest.</p>${renderFoodEditor(plan.food || [])}`}
  </section>`;

  const prepHTML = `<section class="planned-prep"><h2>Preparation</h2>
    ${enrichmentPending
      ? '<p class="muted">Sommelier is preparing serving notes…</p>'
      : renderPrepEditor(plan.prep || {}, bottles)}
  </section>`;

  const notesHTML = `<section class="planned-notes"><h2>Your notes</h2>
    <textarea data-field="user_notes" rows="3" placeholder="Anything else for the night…">${escapeHtml(plan.user_notes || '')}</textarea>
  </section>`;

  const guestSectionHTML = `<section class="planned-guest" data-guest-section>
    <h2>Guest view</h2>
    <div data-guest-body><p class="muted">Loading guest-link status…</p></div>
  </section>`;

  const actionsHTML = `<section class="planned-actions">
    <button type="button" class="ghost" data-action="reask"${enrichmentPending ? ' disabled' : ''}>Re-ask the sommelier</button>
    <button type="button" class="ghost" data-action="delete">Delete this plan</button>
    <p class="error planned-error" hidden></p>
  </section>`;

  root.innerHTML = headerHTML + eveningHTML + intentHTML + narrativeHTML + picksHTML + foodHTML + planMusicHTML(plan, bottles) + prepHTML + notesHTML + guestSectionHTML + actionsHTML;

  wirePlannedDetail(root, plan);
  renderPlannedGuestSection(root, plan);
}

// ── Evening mode (host, on the night) ─────────────────────────────
// The planned flight as the host runs it: one course per screen, big type,
// for an iPad propped on the counter. Guests already get Tonight on the share
// link; this is the host-side twin, so it reuses the same walkthrough copy and
// adds what only the host needs - glass, decant, and what to open next.
//
// Music follows the courses: the soundtrack's phases are spread across the
// pours in serve order, and the host can pin a phase by tapping it. Each track
// plays in the app when the watcher found it a YouTube id, and always has
// search links built here from its names, never links from the model
// (migration 0020): a search cannot be dead, and needs no paid service.
//
// No new data: everything comes off the plan row and its bottles. The only
// state is the current course and pinned phase, kept per plan in localStorage
// so leaving for YouTube and coming back lands on the same screen.

let _eveningCleanup = null;

function leaveEveningMode() {
  document.body.classList.remove('evening-mode');
  if (_eveningCleanup) {
    try { _eveningCleanup(); } catch { /* best effort */ }
    _eveningCleanup = null;
  }
}

const eveningStateKey = (id) => `cellar27.evening.${id}`;
function loadEveningState(id) {
  try { return JSON.parse(localStorage.getItem(eveningStateKey(id))) || {}; }
  catch { return {}; }
}
function saveEveningState(id, state) {
  try { localStorage.setItem(eveningStateKey(id), JSON.stringify(state)); }
  catch { /* private mode */ }
}

// Suggestions grouped by phase, in the order the model gave them. A missing
// phase label still gets a group, so an unlabeled soundtrack shows as one.
function soundtrackPhases(plan) {
  const list = Array.isArray(plan?.soundtrack?.suggestions) ? plan.soundtrack.suggestions : [];
  const phases = [];
  for (const t of list) {
    if (!t || !(t.artist || t.title)) continue;
    const label = String(t.phase || '').trim() || 'Tonight';
    let ph = phases.find((p) => p.label.toLowerCase() === label.toLowerCase());
    if (!ph) { ph = { label, tracks: [] }; phases.push(ph); }
    ph.tracks.push(t);
  }
  return phases;
}

// Course -> phase. The welcome screen opens the night, pours spread evenly,
// and the last pour always lands on the last phase: dessert music belongs with
// the dessert wine even when there are fewer pours than phases.
function autoPhaseIndex(slideIdx, slideCount, phaseCount) {
  const pourCount = slideCount - 1;
  if (phaseCount <= 1 || pourCount <= 0 || slideIdx === 0) return 0;
  const i = slideIdx - 1;
  if (pourCount > 1 && i >= pourCount - 1) return phaseCount - 1;
  return Math.min(phaseCount - 1, Math.floor((i * phaseCount) / pourCount));
}

// Video ids come from the watcher's YouTube lookup (watcher/src/youtube.js),
// never from the model. Checked again here before one goes into a URL.
const YT_EMBED_ORIGIN = 'https://www.youtube-nocookie.com';
const isYouTubeId = (s) => typeof s === 'string' && /^[A-Za-z0-9_-]{11}$/.test(s);

function trackLabel(t) {
  return [t?.artist, t?.title].filter(Boolean).join(' · ');
}
function nowPlayingHTML(t) {
  return `<strong>${escapeHtml(t?.artist || '')}</strong>${t?.title ? ` · ${escapeHtml(t.title)}` : ''}`;
}

// The player card. Built once per player: later tracks load into the same
// iframe, and only the "Now playing" line, the up-next note and the Next button
// change.
function eveningPlayerHTML(t, hasNext) {
  // controls=1 on purpose: YouTube's own play button is the fallback if a phone
  // blocks autoplay and wants a tap inside the player, or if the postMessage
  // commands behind our buttons ever stop working.
  const src = `${YT_EMBED_ORIGIN}/embed/${t.youtube_id}?enablejsapi=1&autoplay=1&controls=1`
    + `&playsinline=1&rel=0&origin=${encodeURIComponent(location.origin)}`;
  return `<div class="evening-player-frame">
      <iframe src="${escapeAttr(src)}" title="${escapeAttr(trackLabel(t) || 'Music')}"
        allow="autoplay; encrypted-media" referrerpolicy="strict-origin-when-cross-origin"></iframe>
    </div>
    <p class="evening-now"><span class="muted">Now playing</span>
      <span data-yt-now>${nowPlayingHTML(t)}</span></p>
    <p class="muted evening-player-note" data-yt-upnext hidden></p>
    <p class="muted evening-player-note" data-yt-note hidden></p>
    <div class="evening-player-controls">
      <button type="button" data-yt-toggle>Pause</button>
      <button type="button" class="ghost" data-yt-next${hasNext ? '' : ' disabled'}>Next track</button>
      <button type="button" class="ghost" data-yt-close>Close</button>
    </div>`;
}

// One in-app player, used by evening mode and by the pairing / flight /
// drink-now results. A plain youtube-nocookie iframe driven by postMessage,
// not YouTube's IFrame API script: that script can't be version-pinned, and
// this page holds the Supabase session in localStorage, so no third-party
// script runs here (CSP: frame-src only). Same messages the API sends.
// YouTube's terms shape the rest: the player stays visible (200 px tall at
// least), playback starts only from a tap, and it pauses when the page is
// hidden (no background play). destroy() stops it and drops its listeners.
//
// After the first track, tracks load into the same player (loadVideoById)
// instead of a new iframe. The volume carries over, so each track starts
// silent and fades in, and a phone that let the first track play keeps
// playing. A load the player doesn't confirm (its videoData names the new id)
// within LOAD_WATCHDOG_MS falls back to a new iframe, the original way.
// Fades are setVolume steps. iOS ignores them (media volume there is the
// hardware buttons only), so on an iPhone the changes are plain cuts.
//
//   miniBtn - evening mode's top-bar Play/Pause music button.
//   loop    - when the list runs out, start it again. Evening mode: a course's
//             tracks repeat until the course changes. Needs two tracks or more.
//   onTracks  - called with trackState() whenever it may have changed, so a
//             track list can flag its rows (markTracks).
//   beforeNext - called as the player moves on from a song (it ended, or
//             Next). Return a promise to hold the next track until it settles
//             (at most HANDOFF_MAX_MS), or nothing to go on at once: the decant
//             timer says "ready to pour" there.
//   setLoop(on) - loop the current list or not, from now on.
//   isPlaying() - a track is loaded and playing (not paused, not between songs).
//   follow(tracks, label) - evening mode, on every course change: the new
//             course's music takes over when the current song ends, and Next
//             track goes straight to it. Nothing starts if nothing is playing.
//   trackState() - { playing, played }: the id of the track loaded now (null
//             once closed) and the ids of every track that has started playing
//             in this player. A track YouTube refuses never starts, so it is
//             never counted as played.
const FULL_VOLUME = 100;
const FADE_IN_MS = 2500;
const FADE_OUT_MS = 2000;
const CLOSE_FADE_MS = 800;
const LOAD_WATCHDOG_MS = 6000;
const HANDOFF_MAX_MS = 8000;

function createMusicPlayer(playerEl, { miniBtn = null, loop = false, onTracks = null, beforeNext = null } = {}) {
  const player = {
    queue: [], pos: 0, frame: null, playing: false, heard: false, hello: null,
    loop,              // setLoop() changes it: the decant loops its list until the timer ends
    deferred: false,   // a handoff finished while the page was hidden: the next Play loads the track
    played: new Set(), // ids of tracks that started playing here (trackState)
    pending: null,     // { tracks, label }: the next course's list, taken when this song ends
    gen: 0,            // bumped on every track change and stop; late timers check it
    state: null,       // last player state reported for this track
    vol: null,         // last volume we set; null until we set one
    fade: null, fadeDone: null,
    fadeInDue: false,  // this track starts silent and fades in once it plays
    expectId: null, watchdog: null,
    refusedId: null,   // the track already counted as refused
    errors: 0,         // tracks refused in a row; stops a loop that refuses every one
    closing: false,
  };
  const ytSend = (msg) => {
    const w = player.frame?.contentWindow;
    if (w) w.postMessage(JSON.stringify({ ...msg, id: 1, channel: 'widget' }), YT_EMBED_ORIGIN);
  };
  const ytCommand = (func, args = []) => ytSend({ event: 'command', func, args });
  const setVolume = (v) => {
    player.vol = Math.max(0, Math.min(FULL_VOLUME, Math.round(v)));
    ytCommand('setVolume', [player.vol]);
  };
  const stopFade = () => {
    if (player.fade) { clearInterval(player.fade); player.fade = null; }
    if (player.fadeDone) { const done = player.fadeDone; player.fadeDone = null; done(false); }
  };
  // Ramp to `to` over `ms`. Resolves true when it gets there, false when a
  // pause, a stop or another fade cut it short.
  const fadeTo = (to, ms) => new Promise((resolve) => {
    stopFade();
    const from = player.vol ?? FULL_VOLUME;
    const steps = Math.max(1, Math.round(ms / 100));
    let n = 0;
    player.fadeDone = resolve;
    player.fade = setInterval(() => {
      n++;
      setVolume(from + (to - from) * (n / steps));
      if (n >= steps) {
        clearInterval(player.fade); player.fade = null; player.fadeDone = null;
        resolve(true);
      }
    }, 100);
  });
  const clearWatchdog = () => { if (player.watchdog) { clearTimeout(player.watchdog); player.watchdog = null; } };
  const stopHello = () => { if (player.hello) { clearInterval(player.hello); player.hello = null; } };

  const current = () => player.queue[player.pos];
  const hasNext = () => !!player.pending || player.pos < player.queue.length - 1
    || (player.loop && player.queue.length > 1);
  const trackState = () => {
    const id = player.frame ? (current()?.youtube_id || null) : null;
    // A refused track that ended the list stays loaded but never plays.
    return { playing: id && id !== player.refusedId ? id : null, played: new Set(player.played) };
  };
  const syncPlayer = () => {
    onTracks?.(trackState());
    if (miniBtn) {
      miniBtn.hidden = !player.frame;
      miniBtn.textContent = player.playing ? 'Pause music' : 'Play music';
    }
    const toggle = $('[data-yt-toggle]', playerEl);
    if (toggle) toggle.textContent = player.playing ? 'Pause' : 'Play';
    const next = $('[data-yt-next]', playerEl);
    if (next) next.disabled = !hasNext();
    const up = $('[data-yt-upnext]', playerEl);
    if (up) {
      up.hidden = !player.pending;
      up.textContent = player.pending
        ? `After this song: ${player.pending.label || "the next course's music"}`
        : '';
    }
  };

  // Bookkeeping for a new track, whichever way it loads.
  const beginTrack = () => {
    const t = current();
    player.gen++;
    player.deferred = false;
    stopFade();
    clearWatchdog();
    player.playing = true;   // autoplay was asked for; the player's events correct this
    player.state = null;
    player.fadeInDue = true;
    player.expectId = t.youtube_id;
    player.refusedId = null;
    const now = $('[data-yt-now]', playerEl);
    if (now) now.innerHTML = nowPlayingHTML(t);
    player.frame?.setAttribute('title', trackLabel(t) || 'Music');
    const note = $('[data-yt-note]', playerEl);
    if (note) { note.hidden = true; note.textContent = ''; }
    syncPlayer();
  };
  // A new iframe: the first track, or the fallback when a load isn't confirmed.
  const buildFrame = () => {
    stopHello();
    playerEl.innerHTML = eveningPlayerHTML(current(), false);
    playerEl.hidden = false;
    player.frame = $('iframe', playerEl);
    player.heard = false;
    player.vol = null;
    beginTrack();
    // The player only reports state after a "listening" handshake, and may not
    // be ready on its load event, so repeat it until it answers (5 s at most).
    // If it never answers, set full volume blind: an earlier fade-out may have
    // left the player's saved volume at 0, and there would be no fade-in.
    let tries = 0;
    player.hello = setInterval(() => {
      if (player.heard) { stopHello(); return; }
      if (++tries > 20) { stopHello(); setVolume(FULL_VOLUME); return; }
      ytSend({ event: 'listening' });
    }, 250);
  };
  const loadTrack = () => {
    if (!player.frame || !player.heard) { buildFrame(); return; }
    beginTrack();
    setVolume(0);
    ytCommand('loadVideoById', [current().youtube_id]);
    const gen = player.gen;
    player.watchdog = setTimeout(() => {
      player.watchdog = null;
      if (gen !== player.gen || !player.frame || player.closing) return;
      if (document.visibilityState === 'hidden') return;   // never start one in the background
      buildFrame();
    }, LOAD_WATCHDOG_MS);
  };

  // Move to the track after this one: the next course's list if one is
  // waiting, else the next in the list, else (looping) the first. False when
  // there is none.
  const step = () => {
    if (player.pending) {
      player.queue = player.pending.tracks;
      player.pos = 0;
      player.pending = null;
      return true;
    }
    if (player.pos < player.queue.length - 1) { player.pos++; return true; }
    if (player.loop && player.queue.length > 1) { player.pos = 0; return true; }
    return false;
  };
  // After the current song (it ended, or Next): step on and load. beforeNext
  // may hold the next track (at most HANDOFF_MAX_MS) so something can be said
  // between the songs, even after the last one. Without a hold it loads at
  // once, as before. A page hidden by then defers the load to the next Play,
  // so nothing starts in the background. False when there is no next track.
  const advance = async () => {
    const hold = beforeNext?.();
    if (hold) {
      const gen = player.gen;
      player.playing = false;
      syncPlayer();
      await Promise.race([
        Promise.resolve(hold).catch(() => {}),
        new Promise((r) => setTimeout(r, HANDOFF_MAX_MS)),
      ]);
      if (gen !== player.gen || !player.frame || player.closing) return true;
    }
    if (!step()) return false;
    if (hold && document.visibilityState === 'hidden') { player.deferred = true; syncPlayer(); return true; }
    loadTrack();
    return true;
  };

  const playFrom = (tracks, i) => {
    const queue = tracks.filter((t) => isYouTubeId(t?.youtube_id));
    if (!queue.length) return;
    player.closing = false;
    player.pending = null;
    player.errors = 0;
    player.queue = queue;
    player.pos = Math.min(Math.max(i, 0), queue.length - 1);
    loadTrack();
  };
  const follow = (tracks, label) => {
    if (!player.frame || player.closing) return;
    const queue = (tracks || []).filter((t) => isYouTubeId(t?.youtube_id));
    const key = (q) => q.map((t) => t.youtube_id).join(',');
    // Back on the course whose music is playing, or a course with nothing to
    // play: nothing waits, and the current list carries on.
    player.pending = queue.length && key(queue) !== key(player.queue)
      ? { tracks: queue, label: String(label || '') }
      : null;
    syncPlayer();
  };
  const togglePlay = () => {
    if (!player.frame) return;
    if (player.deferred) { loadTrack(); return; }   // the song a hidden handoff held back
    if (player.playing) {
      stopFade();
      ytCommand('pauseVideo');
      player.playing = false;
    } else {
      ytCommand('playVideo');
      player.playing = true;
      // Paused partway through a fade: bring the volume back up.
      if (!player.fadeInDue && player.vol != null && player.vol < FULL_VOLUME) fadeTo(FULL_VOLUME, 1000);
    }
    syncPlayer();
  };
  const nextTrack = async () => {
    if (!player.frame || player.closing || !hasNext()) return;
    if (player.playing && player.heard) {
      const gen = player.gen;
      const done = await fadeTo(0, FADE_OUT_MS);
      if (!done || gen !== player.gen || !player.frame || player.closing) return;
    }
    await advance();
  };
  const teardown = () => {
    stopHello();
    stopFade();
    clearWatchdog();
    player.gen++;
    const frame = player.frame;
    if (frame) {
      // Pause, and leave the player's saved volume at full for next time (a
      // fade-out may have left it at 0). Removing the iframe is what stops the
      // audio for good; it waits a moment so those two messages land first,
      // unless a new player has replaced it by then.
      ytCommand('pauseVideo');
      ytCommand('setVolume', [FULL_VOLUME]);
      setTimeout(() => { if (frame.isConnected && !player.frame) playerEl.innerHTML = ''; }, 300);
    } else {
      playerEl.innerHTML = '';
    }
    playerEl.hidden = true;
    player.frame = null; player.queue = []; player.pending = null;
    player.playing = false; player.heard = false; player.vol = null; player.state = null;
    player.closing = false;
    syncPlayer();
  };
  const close = async () => {
    if (!player.frame || player.closing) return;
    if (player.playing && player.heard) {
      player.closing = true;
      const gen = player.gen;
      await fadeTo(0, CLOSE_FADE_MS);
      if (gen !== player.gen || !player.closing) return;   // Play was tapped meanwhile
    }
    teardown();
  };

  const onMessage = (e) => {
    if (e.origin !== YT_EMBED_ORIGIN || !player.frame || e.source !== player.frame.contentWindow) return;
    if (player.closing) return;
    let d;
    try { d = typeof e.data === 'string' ? JSON.parse(e.data) : e.data; } catch { return; }
    if (!d || typeof d !== 'object') return;
    if (!player.heard) {
      player.heard = true;
      if (player.fadeInDue) setVolume(0);   // a new player starts silent and fades in
    }
    const vd = d.event === 'infoDelivery' ? d.info?.videoData : null;
    if (vd?.video_id === player.expectId) clearWatchdog();
    // 100: gone; 101 / 150: the owner (often the label) doesn't allow embeds.
    // The watcher's search asks for embeddable videos, but some still refuse.
    // A new iframe says so with onError. A track loaded into a running player
    // sends no onError: its videoData carries an errorCode instead, and the
    // player sits at "unstarted". Either way, skip to the next track, or say so
    // and leave the search links. Counted, so a looping list that YouTube
    // refuses throughout stops instead of cycling; once per track, as both
    // signals can arrive for the same refusal.
    const refused = d.event === 'onError' || (vd?.errorCode && vd.video_id === player.expectId);
    if (refused) {
      if (player.refusedId === player.expectId) return;
      player.refusedId = player.expectId;
      player.errors++;
      const limit = player.queue.length + (player.pending ? player.pending.tracks.length : 0);
      if (player.errors < limit && step()) { loadTrack(); return; }
      clearWatchdog();
      const note = $('[data-yt-note]', playerEl);
      if (note) { note.hidden = false; note.textContent = "YouTube won't play this track here. Use Find on YouTube below."; }
      player.playing = false;
      syncPlayer();
      return;
    }
    const s = d.event === 'onStateChange' ? d.info
            : d.event === 'infoDelivery' ? d.info?.playerState
            : undefined;
    if (s === undefined || s === player.state) return;
    player.state = s;
    if (s === 1) {
      player.playing = true;
      player.errors = 0;
      const id = current()?.youtube_id;
      if (id) player.played.add(id);
      if (player.fadeInDue) { player.fadeInDue = false; fadeTo(FULL_VOLUME, FADE_IN_MS); }
      syncPlayer();
    }
    // 2 paused; -1 unstarted / 5 cued: autoplay was blocked (iOS often does),
    // so the button must offer Play, not Pause. A load passes through 2 and -1
    // on its way to playing, which the next state corrects.
    else if (s === 2 || s === -1 || s === 5) { player.playing = false; syncPlayer(); }
    else if (s === 0) {
      advance().then((moved) => { if (!moved) { player.playing = false; syncPlayer(); } });
    }
  };
  // Always pause on hide, even mid-change: a track loading right then would
  // otherwise start in the background.
  const onHidden = () => {
    if (document.visibilityState !== 'hidden' || !player.frame) return;
    stopFade();
    clearWatchdog();
    ytCommand('pauseVideo');
    player.playing = false;
    syncPlayer();
  };
  const onClick = (e) => {
    if (e.target.closest('[data-yt-toggle]')) togglePlay();
    else if (e.target.closest('[data-yt-next]')) nextTrack();
    else if (e.target.closest('[data-yt-close]')) close();
  };
  window.addEventListener('message', onMessage);
  document.addEventListener('visibilitychange', onHidden);
  playerEl.addEventListener('click', onClick);
  miniBtn?.addEventListener('click', togglePlay);
  return {
    el: playerEl,
    playFrom,
    follow,
    close,
    trackState,
    setLoop(on) { player.loop = !!on; syncPlayer(); },
    isPlaying: () => !!player.frame && player.playing && !player.deferred,
    destroy() {
      teardown();
      window.removeEventListener('message', onMessage);
      document.removeEventListener('visibilitychange', onHidden);
      playerEl.removeEventListener('click', onClick);
      miniBtn?.removeEventListener('click', togglePlay);
    },
  };
}

// A Music section with Play buttons: under an answer once "Add music" has
// brought its tracks, and on the bottle page. Play buttons carry their track,
// so the section still works after restoreResult() puts the cached HTML back.
function askMusicHTML(st, { heading = 'Music' } = {}) {
  const list = (Array.isArray(st?.suggestions) ? st.suggestions : []).filter((t) => t && (t.artist || t.title));
  if (!list.length) return '';
  return `<section class="ask-music" data-music-section>
    <h2>${escapeHtml(heading)}</h2>
    ${st.arc ? `<p class="muted">${escapeHtml(st.arc)}</p>` : ''}
    <div class="evening-player" data-player hidden></div>
    <ul class="evening-tracks">${list.map((t) => {
      const links = musicSearchLinks(t);
      return `<li>
        ${t.phase ? `<span class="soundtrack-phase">${escapeHtml(t.phase)}</span>` : ''}
        <span class="evening-track"><strong>${escapeHtml(t.artist || '')}</strong>${t.title ? ` · ${escapeHtml(t.title)}` : ''}</span>
        ${t.why ? `<span class="muted evening-why">${escapeHtml(t.why)}</span>` : ''}
        <span class="evening-find">
          ${isYouTubeId(t.youtube_id) ? `<button type="button" class="evening-play" data-yt-play="${escapeAttr(t.youtube_id)}"
            data-yt-artist="${escapeAttr(t.artist || '')}" data-yt-title="${escapeAttr(t.title || '')}"
            data-yt-phase="${escapeAttr(t.phase || '')}">▶ Play</button>` : ''}
          <a href="${escapeAttr(links.youtube)}" target="_blank" rel="noopener">Find on YouTube</a>
          <a href="${escapeAttr(links.spotify)}" target="_blank" rel="noopener">Find on Spotify</a>
        </span>
      </li>`;
    }).join('')}</ul>
  </section>`;
}

// Flag each row of a track list against the player's trackState(): "Playing"
// on the track loaded now, "Played" on tracks that have started before. Rows
// are matched by their Play button's video id; a row without one (no video
// found) never gets a flag.
function markTracks(container, { playing = null, played = new Set() } = {}) {
  if (!container) return;
  $$('[data-yt-play]', container).forEach((btn) => {
    const row = btn.closest('li');
    const name = row && $('.evening-track', row);
    if (!name) return;
    const id = btn.dataset.ytPlay;
    const kind = id === playing ? 'playing' : played.has(id) ? 'played' : null;
    let flag = $('.track-flag', name);
    if (!kind) { flag?.remove(); return; }
    if (!flag) {
      flag = document.createElement('span');
      name.appendChild(flag);
    }
    flag.className = `track-flag ${kind}`;
    flag.textContent = kind === 'playing' ? '♪ Playing' : '✓ Played';
  });
}

// The playable tracks of a Music section, in order, from its Play buttons.
function sectionTracks(section) {
  return $$('[data-yt-play]', section).map((b) => ({
    youtube_id: b.dataset.ytPlay, artist: b.dataset.ytArtist || '', title: b.dataset.ytTitle || '',
    phase: b.dataset.ytPhase || '',
  }));
}

// Delegated on the result container, so it survives the innerHTML swaps of a
// new answer or a restored one. One player per page; leaving the page stops it.
//   onPlay(music, tracks, i) - the bottle page's decant timer: return true
//     when it has started the music itself (its own queue and loop).
//   beforeNext - passed to createMusicPlayer.
// Returns { player() }, the player now (null until the first Play).
function wireResultMusic(resultEl, { onPlay = null, beforeNext = null } = {}) {
  let music = null;
  const stop = () => {
    music?.destroy();
    music = null;
    window.removeEventListener('hashchange', stop);
  };
  resultEl.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-yt-play]');
    if (!btn) return;
    const section = btn.closest('[data-music-section]');
    const slot = section && $('[data-player]', section);
    if (!slot) return;
    if (music && music.el !== slot) stop();   // a new answer replaced the section
    if (!music) {
      music = createMusicPlayer(slot, { onTracks: (s) => markTracks(section, s), beforeNext });
      window.addEventListener('hashchange', stop);
    }
    const tracks = sectionTracks(section);
    const i = $$('[data-yt-play]', section).indexOf(btn);
    if (onPlay?.(music, tracks, i)) return;
    music.setLoop(false);
    music.playFrom(tracks, i);
  });
  return { player: () => music };
}

// Music under an ask's answer. The answer itself carries no music
// (pairings.js). A Flight pours every pick, so it gets a Music card with one
// "Add music" for the lineup (opts.lineup). Pair and Drink now suggest
// ALTERNATIVES, and the host opens one: its music comes from "Music for this
// bottle" on the bottle page, next to Pour, so the answer only says where to
// go. Asking here too meant paying twice for the same bottle's music. The
// card's button carries its whole request, so a restored view (restoreResult
// keeps only HTML) still works. An answer from before "Add music" may hold a
// soundtrack; that one shows as it always did.
function answerMusicHTML(response, recs, byId, opts = {}) {
  if (response.payload?.soundtrack) return askMusicHTML(response.payload.soundtrack);
  const bottles = recs.map((r) => byId.get(r.bottle_id)).filter(Boolean);
  if (!bottles.length) return '';
  if (!opts.lineup) {
    return `<p class="muted answer-open-hint">${bottles.length === 1
      ? 'Opening it? Tap the bottle to pour it and add music for it.'
      : 'Opening one? Tap that bottle to pour it and add music for it.'}</p>`;
  }
  const ctx = { about: 'ask', pours: bottles.map(pourLabel).filter(Boolean), notes: opts.musicNote || null };
  return `<section class="ask-music add-music-card" data-add-music-section${opts.cacheKey ? ` data-cache-key="${escapeAttr(opts.cacheKey)}"` : ''}>
    <h2>Music</h2>
    <p class="muted">The sommelier picks 3 or 4 tracks for this flight and the moment. Takes about a minute.</p>
    <div class="add-music-choices"><button type="button" class="add-music-btn"
      data-add-music="${escapeAttr(JSON.stringify(ctx))}" data-label="♪ Add music">♪ Add music</button></div>
  </section>`;
}

// A tap on the card's button: one music-only request, then the usual Music
// section (its Play buttons use the player wireResultMusic set up) UNDER the
// card, replacing music from an earlier tap. The answer is cached again with
// its music, so coming back keeps it.
function wireAddMusic(resultEl) {
  resultEl.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-add-music]');
    if (!btn || btn.disabled) return;
    const section = btn.closest('[data-add-music-section]');
    let ctx;
    try { ctx = JSON.parse(btn.dataset.addMusic); } catch { return; }
    btn.disabled = true;
    btn.textContent = 'Picking music…';
    const note = document.createElement('p');
    note.className = 'muted';
    note.textContent = 'Asking your sommelier for music… (about a minute)';
    section.appendChild(note);
    const ready = () => {
      note.remove();
      btn.disabled = false;
      btn.textContent = btn.dataset.label || '♪ Add music';
    };
    try {
      const response = await requestMusic(ctx);
      if (!section.isConnected) return;   // a new answer replaced this one meanwhile
      const html = askMusicHTML(response.payload?.soundtrack);
      if (!html) { ready(); showToast('The sommelier came back without music. Try again.'); return; }
      btn.dataset.label = '♪ New music';   // asking again means new music
      ready();
      const prev = section.nextElementSibling;
      if (prev && prev.matches('[data-added-music]')) prev.remove();   // removing it stops its player
      section.insertAdjacentHTML('afterend', `<div data-added-music>${html}</div>`);
      const key = section.dataset.cacheKey;
      if (key) cacheResult(key, resultEl);
    } catch (err) {
      if (section.isConnected) { ready(); showToast(friendlyError(err)); }
    }
  });
}

// Music under an ask's answer: "Add music", then the player for its tracks.
function wireAskMusic(resultEl) {
  if (!resultEl) return;
  wireResultMusic(resultEl);
  wireAddMusic(resultEl);
}

function musicSearchLinks(t) {
  const q = encodeURIComponent([t.artist, t.title].filter(Boolean).join(' '));
  return {
    youtube: `https://www.youtube.com/results?search_query=${q}`,
    spotify: `https://open.spotify.com/search/${q}`,
  };
}

async function mountEvening(root, id) {
  root.innerHTML = '<p class="muted">Loading…</p>';
  let plan;
  try { plan = await getPlannedFlight(id); }
  catch (e) { root.innerHTML = `<p class="error">${escapeHtml(e.message)}</p>`; return; }
  if (!plan) { root.innerHTML = '<p class="muted">Planned flight not found.</p>'; return; }

  const picks = visiblePicks(plan);
  if (!picks.length) {
    root.innerHTML = `<p class="muted">This plan has no pours yet.</p>
      <p><a href="#/planned/${escapeAttr(id)}">Back to the plan</a></p>`;
    return;
  }

  const bottleById = await getBottlesByIds(picks.filter((p) => !p.external).map((p) => p.bottle_id));
  const gv = plan.guest_view || null;
  const walk = (gv && Array.isArray(gv.pour_walkthrough)) ? gv.pour_walkthrough : [];
  const walkById = new Map(walk.filter((w) => w?.bottle_id).map((w) => [w.bottle_id, w]));
  const slides = [{ kind: 'welcome' }, ...picks.map((pick, i) => ({
    kind: 'pour',
    num: i + 1,
    pick,
    bottle: pick.external ? null : (bottleById.get(pick.bottle_id) || null),
    walk: pick.external ? null : (walkById.get(pick.bottle_id) || null),
  }))];
  const phases = soundtrackPhases(plan);

  // Two awaits above: if the host navigated away meanwhile, don't take over
  // the screen for a route they already left.
  if (location.hash !== `#/planned/${id}/evening`) return;

  const saved = loadEveningState(id);
  const state = {
    idx: Number.isInteger(saved.idx) ? Math.min(Math.max(saved.idx, 0), slides.length - 1) : 0,
    pin: Number.isInteger(saved.pin) && saved.pin < phases.length ? saved.pin : null,
  };

  document.body.classList.add('evening-mode');
  root.innerHTML = `<div class="evening">
    <header class="evening-bar">
      <a class="evening-exit" href="#/planned/${escapeAttr(id)}" aria-label="Exit evening mode">✕ Exit</a>
      <span class="evening-title">${escapeHtml(plan.title || "Tonight's flight")}</span>
      <button type="button" class="ghost evening-mini" data-yt-mini hidden>Pause music</button>
      <span class="evening-wake muted" data-wake></span>
    </header>
    <div class="evening-body">
      <section class="evening-course" data-course aria-live="polite"></section>
      <aside class="evening-music" aria-label="Music">
        <div class="evening-player" data-player hidden></div>
        <div data-music></div>
      </aside>
    </div>
    <footer class="evening-nav">
      <button type="button" class="ghost" data-ev="prev">‹ Back</button>
      <div class="evening-dots" data-dots></div>
      <button type="button" data-ev="next">Next ›</button>
    </footer>
  </div>`;

  const courseEl = $('[data-course]', root);
  const musicEl  = $('[data-music]', root);
  const dotsEl   = $('[data-dots]', root);
  const prevBtn  = $('[data-ev="prev"]', root);
  const nextBtn  = $('[data-ev="next"]', root);

  let shownPhase = 0;
  const paint = () => {
    const slide = slides[state.idx];
    courseEl.innerHTML = slide.kind === 'welcome'
      ? eveningWelcomeHTML(plan, slides)
      : eveningPourHTML(plan, slide, slides[state.idx + 1] || null, picks.length);
    const phaseIdx = state.pin ?? autoPhaseIndex(state.idx, slides.length, phases.length);
    shownPhase = phaseIdx;
    musicEl.innerHTML = eveningMusicHTML(plan, phases, phaseIdx, state.pin != null, state.idx === 0);
    // If music is playing, this course's tracks take over when the song ends.
    music.follow(phases[phaseIdx]?.tracks, phases[phaseIdx]?.label);
    markTracks(musicEl, music.trackState());
    dotsEl.innerHTML = slides.map((s, i) => `<button type="button" class="evening-dot${i === state.idx ? ' active' : ''}"
      data-ev-go="${i}" aria-label="${i === 0 ? 'Welcome' : `Pour ${i}`}"${i === state.idx ? ' aria-current="step"' : ''}></button>`).join('');
    prevBtn.disabled = state.idx === 0;
    nextBtn.disabled = state.idx === slides.length - 1;
    courseEl.scrollTop = 0;
    courseEl.parentElement.scrollTop = 0; // stacked layout scrolls the body, not the course
    saveEveningState(id, state);
  };
  const go = (idx) => {
    if (idx < 0 || idx >= slides.length || idx === state.idx) return;
    state.idx = idx;
    paint();
  };

  prevBtn.addEventListener('click', () => go(state.idx - 1));
  nextBtn.addEventListener('click', () => go(state.idx + 1));
  dotsEl.addEventListener('click', (e) => {
    const b = e.target.closest('[data-ev-go]');
    if (b) go(Number(b.dataset.evGo));
  });
  // In-app playback (createMusicPlayer). The music follows the courses: on a
  // course change the song playing finishes, then the new course's tracks
  // play, and a course's list repeats until the course changes. Close, or
  // leaving evening mode, stops it.
  // Its flags (markTracks) follow the player across courses: paint() redraws
  // the list for each course and flags it again from trackState().
  const music = createMusicPlayer($('[data-player]', root), {
    miniBtn: $('[data-yt-mini]', root), loop: true,
    onTracks: (s) => markTracks(musicEl, s),
  });

  // A plan with no music yet: add it here, then reopen evening mode on the
  // same course (its index is saved per plan) with the music in place.
  const addMusicHere = async (btn) => {
    btn.disabled = true;
    btn.textContent = 'Picking music… (about a minute)';
    try {
      await addPlanMusic(id, planMusicContext(plan, picks.map((p) => ({
        pick: p, bottle: p.external ? null : (bottleById.get(p.bottle_id) || null),
      }))));
      if (location.hash === `#/planned/${id}/evening`) {
        leaveEveningMode();
        mountEvening(root, id);
      }
    } catch (err) {
      btn.disabled = false;
      btn.textContent = '♪ Add music';
      showToast(friendlyError(err));
    }
  };

  musicEl.addEventListener('click', (e) => {
    const add = e.target.closest('[data-evening-add-music]');
    if (add) { if (!add.disabled) addMusicHere(add); return; }
    const play = e.target.closest('[data-yt-play]');
    if (play) {
      const tracks = (phases[shownPhase]?.tracks || []).filter((t) => isYouTubeId(t.youtube_id));
      const i = tracks.findIndex((t) => t.youtube_id === play.dataset.ytPlay);
      if (i >= 0) music.playFrom(tracks, i);
      return;
    }
    const chip = e.target.closest('[data-phase]');
    if (chip) { state.pin = Number(chip.dataset.phase); paint(); return; }
    if (e.target.closest('[data-phase-auto]')) { state.pin = null; paint(); }
  });

  // Swipe between courses. Horizontal only, and far enough that a scroll of
  // the pour copy never reads as a swipe.
  const body = $('.evening-body', root);
  let touchX = null, touchY = null;
  body.addEventListener('touchstart', (e) => {
    const t = e.changedTouches[0]; touchX = t.clientX; touchY = t.clientY;
  }, { passive: true });
  body.addEventListener('touchend', (e) => {
    if (touchX == null) return;
    const t = e.changedTouches[0];
    const dx = t.clientX - touchX, dy = t.clientY - touchY;
    touchX = touchY = null;
    if (Math.abs(dx) < 60 || Math.abs(dx) < Math.abs(dy) * 1.5) return;
    go(state.idx + (dx < 0 ? 1 : -1));
  }, { passive: true });

  const onKey = (e) => {
    if (e.target.closest?.('input, textarea, select')) return;
    if (e.key === 'ArrowRight') go(state.idx + 1);
    else if (e.key === 'ArrowLeft') go(state.idx - 1);
    else if (e.key === 'Escape') location.hash = `#/planned/${id}`;
  };
  document.addEventListener('keydown', onKey);

  // Keep the screen on. The browser drops the lock whenever the page is
  // hidden (switching to YouTube, locking the iPad), so it is re-requested on
  // every return. Where the API is missing, say so rather than pretend.
  const wakeEl = $('[data-wake]', root);
  let lock = null;
  let active = true;
  const acquire = async () => {
    if (!('wakeLock' in navigator)) { wakeEl.textContent = 'Screen may sleep'; return; }
    try {
      lock = await navigator.wakeLock.request('screen');
      if (!active) { lock.release().catch(() => {}); return; }
      wakeEl.textContent = 'Screen stays on';
      lock.addEventListener('release', () => { if (active) wakeEl.textContent = ''; });
    } catch {
      wakeEl.textContent = 'Screen may sleep';
    }
  };
  const onVisible = () => { if (document.visibilityState === 'visible') acquire(); };
  document.addEventListener('visibilitychange', onVisible);
  acquire();

  _eveningCleanup = () => {
    active = false;
    document.removeEventListener('keydown', onKey);
    document.removeEventListener('visibilitychange', onVisible);
    music.destroy();
    if (lock) lock.release().catch(() => {});
  };

  paint();
}

// Name for a pick, as plain text (escaped by the caller).
function eveningPickName(pick, bottle) {
  if (pick.external) return pick.name || 'Outside pour';
  if (!bottle) return 'Unknown bottle';
  return `${bottle.producer}${bottle.wine_name ? ` · ${bottle.wine_name}` : ''}`;
}

function eveningPrepFor(plan, bottleId) {
  const prep = plan.prep || {};
  const find = (k) => (Array.isArray(prep[k]) ? prep[k] : []).find((x) => x && x.bottle_id === bottleId) || null;
  return {
    chill:  find('chill')?.minutes ?? null,
    openBy: find('open_by')?.minutes ?? null,
    decant: find('decanters'),
    glass:  find('glassware')?.type || '',
  };
}

function eveningWelcomeHTML(plan, slides) {
  const date = plan.occasion_date
    ? new Date(plan.occasion_date + 'T00:00:00').toLocaleDateString('en-US',
        { weekday: 'long', month: 'long', day: 'numeric' })
    : '';
  const intro = plan.guest_view?.guest_intro || plan.narrative || '';
  const food = (Array.isArray(plan.food) ? plan.food : []).filter((f) => f && f.name);

  // Everything that has to happen before a pour, in serve order: the one
  // list the host wants before guests arrive.
  const prepItems = slides.filter((s) => s.kind === 'pour' && !s.pick.external).map((s) => {
    const p = eveningPrepFor(plan, s.pick.bottle_id);
    const bits = [];
    if (p.chill)  bits.push(`chill ${p.chill} min`);
    if (p.openBy) bits.push(`open ${p.openBy} min ahead`);
    if (p.decant) bits.push('decant');
    return bits.length ? `<li><strong>Pour ${s.num}</strong> ${escapeHtml(eveningPickName(s.pick, s.bottle))}: ${escapeHtml(bits.join(', '))}</li>` : '';
  }).filter(Boolean);

  return `<div class="evening-kicker">Welcome${date ? ` · ${escapeHtml(date)}` : ''}</div>
    <h1 class="evening-h">${escapeHtml(plan.title || "Tonight's flight")}</h1>
    ${intro ? `<p class="evening-lead">${escapeHtml(intro)}</p>` : ''}
    ${prepItems.length ? `<section class="evening-block"><h2>Before the first pour</h2><ul class="evening-list">${prepItems.join('')}</ul></section>` : ''}
    ${food.length ? `<section class="evening-block"><h2>On the table</h2><ul class="evening-list">${food.map((f) =>
      `<li><strong>${escapeHtml(f.name)}</strong>${f.kind ? ` <span class="muted">${escapeHtml(f.kind)}</span>` : ''}</li>`).join('')}</ul></section>` : ''}
    <p class="muted evening-hint">Swipe or tap Next for the first pour.</p>`;
}

function eveningPourHTML(plan, slide, nextSlide, pourCount) {
  const { pick, bottle, walk, num } = slide;
  const name = eveningPickName(pick, bottle);
  const sub = pick.external
    ? [pick.category, pick.detail].filter(Boolean).join(' · ')
    : bottle ? [bottle.varietal, bottle.vintage, bottle.region].filter(Boolean).join(' · ') : '';

  const serve = [];
  if (pick.external) {
    if (pick.serving) serve.push(escapeHtml(pick.serving));
  } else {
    const p = eveningPrepFor(plan, pick.bottle_id);
    if (p.glass) serve.push(`Glass: ${escapeHtml(p.glass)}`);
    if (p.decant) serve.push(`Decant${p.decant.why ? ` (${escapeHtml(p.decant.why)})` : ''}`);
  }

  const look = walk?.what_to_look_for || (pick.external ? pick.note : pick.reasoning) || '';
  const when = String(walk?.food_when || '').toLowerCase();
  const whenLabel = when === 'before' ? 'Before this pour' : when === 'after' ? 'After this pour' : 'With this pour';
  const cue = walk?.food_cue && walk.food_cue.toLowerCase() !== 'none'
    ? `<p class="evening-cue"><span class="evening-cue-when">${escapeHtml(whenLabel)}</span> ${escapeHtml(walk.food_cue)}</p>`
    : '';

  // What the NEXT pour needs doing now. Minutes are the plan's lead times, so
  // this is a reminder, not a timer.
  let nextUp = '';
  if (nextSlide && nextSlide.kind === 'pour') {
    const nextName = escapeHtml(eveningPickName(nextSlide.pick, nextSlide.bottle));
    const bits = [];
    if (!nextSlide.pick.external) {
      const p = eveningPrepFor(plan, nextSlide.pick.bottle_id);
      if (p.openBy) bits.push(`open it about ${p.openBy} min ahead`);
      if (p.decant) bits.push('decant it');
    }
    nextUp = `<p class="evening-next"><span class="muted">Next up:</span> ${nextName}${bits.length ? `, ${escapeHtml(bits.join(' and '))}` : ''}</p>`;
  }

  return `<article class="evening-pour" data-style="${escapeAttr(bottle?.style || '')}"${pick.external ? ' data-external' : ''}>
    <div class="evening-kicker">Pour ${num} of ${pourCount}</div>
    <h1 class="evening-h">${escapeHtml(name)}</h1>
    ${sub ? `<p class="evening-sub muted">${escapeHtml(sub)}</p>` : ''}
    ${serve.length ? `<p class="evening-serve">${serve.join(' · ')}</p>` : ''}
    ${look ? `<p class="evening-lead">${escapeHtml(look)}</p>` : ''}
    ${cue}
    ${walk?.transition ? `<p class="evening-transition muted">${escapeHtml(walk.transition)}</p>` : ''}
    ${nextUp}
  </article>`;
}

function eveningMusicHTML(plan, phases, phaseIdx, pinned, isWelcome) {
  if (!phases.length) {
    return `<h2>Music</h2><p class="muted">No music on this plan yet. The sommelier can pick 3 or 4 tracks for each course; it takes about a minute.</p>
      <p><button type="button" class="add-music-btn" data-evening-add-music>♪ Add music</button></p>`;
  }
  const arc = plan.soundtrack?.arc;
  const phase = phases[phaseIdx] || phases[0];
  const chips = phases.length > 1 ? `<div class="evening-phases" role="group" aria-label="Music phase">
      ${phases.map((p, i) => `<button type="button" class="evening-phase${i === phaseIdx ? ' active' : ''}" data-phase="${i}"
        aria-pressed="${i === phaseIdx}">${escapeHtml(p.label)}</button>`).join('')}
      ${pinned ? '<button type="button" class="evening-phase-auto" data-phase-auto>Follow the courses</button>' : ''}
    </div>` : '';
  return `<h2>Music</h2>
    ${chips}
    ${isWelcome && arc ? `<p class="evening-arc muted">${escapeHtml(arc)}</p>` : ''}
    <ul class="evening-tracks">${phase.tracks.map((t) => {
      const links = musicSearchLinks(t);
      return `<li>
        <span class="evening-track"><strong>${escapeHtml(t.artist || '')}</strong>${t.title ? ` · ${escapeHtml(t.title)}` : ''}</span>
        ${t.why ? `<span class="muted evening-why">${escapeHtml(t.why)}</span>` : ''}
        <span class="evening-find">
          ${isYouTubeId(t.youtube_id) ? `<button type="button" class="evening-play" data-yt-play="${escapeAttr(t.youtube_id)}">▶ Play</button>` : ''}
          <a href="${escapeAttr(links.youtube)}" target="_blank" rel="noopener">Find on YouTube</a>
          <a href="${escapeAttr(links.spotify)}" target="_blank" rel="noopener">Find on Spotify</a>
        </span>
      </li>`;
    }).join('')}</ul>`;
}

// Owner-side guest-link controls inside the planned flight detail page.
// Three states: no active share link (nudge to /share), link exists but
// nothing attached (offer to attach), already attached (offer to detach,
// generate/re-generate the walkthrough, or copy the URL).
async function renderPlannedGuestSection(root, plan) {
  const body = $('[data-guest-body]', root);
  if (!body) return;

  let link;
  try { link = await cachedActiveShareLink(); }
  catch (e) {
    body.innerHTML = `<p class="error">${escapeHtml(e.message)}</p>`;
    return;
  }

  if (!link) {
    body.innerHTML = `<p class="muted">Create a guest link in the
      <a href="#/share">Share view</a> first, then come back here to show
      this plan to your guests.</p>`;
    return;
  }

  const expiresAt = new Date(link.expires_at);
  const expiresLabel = expiresAt.toLocaleString('en-US',
    { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });

  const attached = plan.shared_via_link_id === link.id;
  const wrongLink = !attached && plan.shared_via_link_id != null;
  const shareUrl = shareUrlFor(link.token);
  const hasWalkthrough = plan.guest_view && (plan.guest_view.guest_intro || plan.guest_view.pour_walkthrough);

  if (wrongLink) {
    // The plan is attached to a different (revoked/expired) link. Treat
    // as detached; offer a clean re-attach to the current active link.
    body.innerHTML = `<p class="muted">This plan was attached to a previous share link that's no longer active.</p>
      <button type="button" data-guest-action="attach">Show on current guest link</button>
      <p class="error planned-guest-error" hidden></p>`;
  } else if (!attached) {
    body.innerHTML = `<p class="muted">Show this plan to anyone with your active guest link (<code>${escapeHtml(shareUrl)}</code> · expires ${escapeHtml(expiresLabel)}).</p>
      <button type="button" data-guest-action="attach">Show this plan to guests</button>
      <p class="error planned-guest-error" hidden></p>`;
  } else {
    const walkthroughBtn = hasWalkthrough
      ? `<button type="button" class="ghost" data-guest-action="walkthrough">Re-generate walkthrough</button>`
      : `<button type="button" data-guest-action="walkthrough">Generate guest walkthrough</button>`;
    const status = hasWalkthrough
      ? `<p class="muted">Visible to guests until ${escapeHtml(expiresLabel)} — walkthrough ready.</p>`
      : `<p class="muted">Visible to guests until ${escapeHtml(expiresLabel)} — guests will see the original narrative until you generate the walkthrough.</p>`;
    body.innerHTML = `${status}
      <p class="planned-guest-url"><a href="${escapeAttr(shareUrl)}" target="_blank" rel="noopener">Open guest view ↗</a></p>
      <div class="planned-guest-actions">
        ${walkthroughBtn}
        <button type="button" class="ghost" data-guest-action="detach">Hide from guests</button>
      </div>
      <p class="error planned-guest-error" hidden></p>`;
  }

  wirePlannedGuestSection(root, plan, link);
}

function wirePlannedGuestSection(root, plan, link) {
  const body = $('[data-guest-body]', root);
  if (!body) return;
  const errEl = $('.planned-guest-error', body);
  const showErr = (msg) => {
    if (!errEl) return;
    errEl.hidden = !msg;
    errEl.textContent = msg || '';
  };
  const refresh = async () => {
    const fresh = await getPlannedFlight(plan.id);
    if (fresh) await renderPlannedGuestSection(root, fresh);
  };

  $('[data-guest-action="attach"]', body)?.addEventListener('click', async (e) => {
    e.currentTarget.disabled = true;
    try { await attachPlannedFlightToShare(plan.id, link.id); await refresh(); }
    catch (err) {
      e.currentTarget.disabled = false;
      const msg = /unique/i.test(err.message)
        ? 'Another planned flight is already attached to your active share link — detach it first.'
        : err.message;
      showErr(msg);
    }
  });

  $('[data-guest-action="detach"]', body)?.addEventListener('click', async (e) => {
    e.currentTarget.disabled = true;
    try { await detachPlannedFlightFromShare(plan.id); await refresh(); }
    catch (err) { e.currentTarget.disabled = false; showErr(err.message); }
  });

  $('[data-guest-action="walkthrough"]', body)?.addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    const original = btn.textContent;
    btn.disabled = true;
    btn.textContent = 'Sommelier is writing the walkthrough…';
    showErr('');
    try {
      const fresh = await getPlannedFlight(plan.id);
      await requestGuestWalkthrough(fresh);
      await refresh();
    } catch (err) {
      btn.disabled = false;
      btn.textContent = original;
      showErr(err.message);
    }
  });
}

function renderFoodEditor(food) {
  const items = Array.isArray(food) ? food : [];
  const rows = items.map((item, i) => `
    <li class="food-row" data-food-idx="${i}">
      <div class="food-row-head">
        <select data-food-field="kind">
          <option value="meal"  ${item.kind === 'meal'  ? 'selected' : ''}>Meal</option>
          <option value="snack" ${item.kind === 'snack' ? 'selected' : ''}>Snack</option>
        </select>
        <input type="text" data-food-field="name" value="${escapeAttr(item.name || '')}" placeholder="Dish or snack" />
        <button type="button" class="ghost" data-food-remove aria-label="Remove">×</button>
      </div>
      <textarea data-food-field="description" rows="3" placeholder="Notes (optional)">${escapeHtml(item.description || '')}</textarea>
    </li>`).join('');
  return `<ul class="food-list">${rows || '<li class="muted">No food yet. Add one below.</li>'}</ul>
    <div class="row food-add-row">
      <button type="button" data-food-add="meal">+ Meal</button>
      <button type="button" data-food-add="snack">+ Snack</button>
    </div>`;
}

function renderPrepEditor(prep, bottles) {
  const chillBy   = (id) => (prep.chill    || []).find((x) => x.bottle_id === id) || {};
  const openByOf  = (id) => (prep.open_by  || []).find((x) => x.bottle_id === id) || {};
  const decantOf  = (id) => (prep.decanters || []).find((x) => x.bottle_id === id);
  const glassOf   = (id) => (prep.glassware || []).find((x) => x.bottle_id === id) || {};
  const rows = bottles.map(({ pick, bottle }) => {
    const id = pick.bottle_id;
    const name = bottle ? `${bottle.producer}${bottle.wine_name ? ' · ' + bottle.wine_name : ''}` : 'Unknown bottle';
    const decant = decantOf(id);
    const decantBadge = decant
      ? `<div class="prep-decant-badge">Decant${decant.why ? ` — ${escapeHtml(decant.why)}` : ''}</div>`
      : '';
    return `<tr data-prep-bottle="${escapeAttr(id)}">
      <th scope="row">
        <div class="prep-bottle-name">${escapeHtml(name)}</div>
        ${decantBadge}
      </th>
      <td data-prep-label="Chill in fridge (minutes before pour)"><input type="number" min="0" max="600" step="5" data-prep-field="chill"   value="${escapeAttr(chillBy(id).minutes ?? '')}"  placeholder="min" /></td>
      <td data-prep-label="Breathe — pull cork (minutes before pour)"><input type="number" min="0" max="600" step="5" data-prep-field="open_by" value="${escapeAttr(openByOf(id).minutes ?? '')}" placeholder="min" /></td>
      <td data-prep-label="Glass"><input type="text" data-prep-field="glassware" value="${escapeAttr(glassOf(id).type || '')}" placeholder="e.g. Burgundy" /></td>
    </tr>`;
  }).join('');
  return `<p class="muted prep-hint">Sommelier suggestions — adjust the minutes if you'd rather pour differently. <em>Chill</em> = how long in the fridge before serving. <em>Breathe</em> = how long ahead to pull the cork so the wine can aerate (a heavier intervention than this is in the Decant note under the bottle).</p>
  <table class="prep-table">
    <thead><tr><th></th><th>Chill (min)</th><th>Breathe (min)</th><th>Glass</th></tr></thead>
    <tbody>${rows || '<tr><td colspan="4" class="muted">No bottles to prep.</td></tr>'}</tbody>
  </table>
  <h3 class="prep-notes-heading">Other notes</h3>
  <div class="prep-notes-body" contenteditable="true" data-prep-field="notes" data-placeholder="Anything else — order of pours, palate cleansers, when to serve the snack, …">${escapeHtml(prep.notes || '')}</div>`;
}

function wirePlannedDetail(root, plan) {
  const id = plan.id;
  const errEl = $('.planned-error', root);
  const showErr = (msg) => {
    if (!errEl) return;
    errEl.hidden = !msg;
    errEl.textContent = msg || '';
  };
  // Every field on this page saves on blur/change with no submit button, so
  // without an acknowledgement a successful save and a silent failure look
  // identical. Announce it politely so it's picked up by a screen reader too.
  let savedTimer = null;
  const showSaved = () => {
    let el = $('.planned-saved', root);
    if (!el) {
      el = document.createElement('span');
      el.className = 'muted planned-saved';
      el.setAttribute('role', 'status');
      el.setAttribute('aria-live', 'polite');
      errEl?.parentElement?.insertBefore(el, errEl);
    }
    el.textContent = 'Saved ✓';
    clearTimeout(savedTimer);
    savedTimer = setTimeout(() => { el.textContent = ''; }, 2000);
  };

  // Bottle-card click → bottle detail
  $$('[data-bottle-id]', root).forEach((node) => {
    node.addEventListener('click', () => {
      location.hash = `#/bottle/${node.dataset.bottleId}`;
    });
  });

  // Header field commits on blur (or change for date input)
  for (const field of ['title', 'occasion_date', 'user_notes']) {
    const el = $(`[data-field="${field}"]`, root);
    if (!el) continue;
    el.addEventListener('change', async () => {
      const v = el.value.trim();
      try { await updatePlannedFlight(id, { [field]: v || null }); showErr(''); showSaved(); }
      catch (e) { showErr(e.message); }
    });
  }

  // Outside-pour include toggles. Rewrites the whole picks array rather than
  // patching one element: jsonb has no element-level PATCH, and picks is small.
  // Matched by name because that is what the checkbox carries and what
  // requestFlightPlanEnrichment dedupes on.
  $$('[data-outside-pour]', root).forEach((box) => {
    box.addEventListener('change', async () => {
      const name = box.dataset.outsidePour;
      try {
        const fresh = await getPlannedFlight(id);
        const picks = (Array.isArray(fresh?.picks) ? fresh.picks : []).map((p) =>
          (p.external && String(p.name || '') === name)
            ? { ...p, include: box.checked }
            : p);
        await updatePlannedFlight(id, { picks });
        showErr(''); showSaved();
      } catch (e) {
        box.checked = !box.checked;   // put the UI back where the data is
        showErr(e.message);
      }
    });
  });

  // Food add/edit/remove — recompute the full food array on every change
  // and PATCH it. Cheap, correct, and avoids per-row state.
  const collectFood = () => {
    return $$('.food-row', root).map((li) => ({
      kind:        li.querySelector('[data-food-field="kind"]')?.value || 'meal',
      name:        li.querySelector('[data-food-field="name"]')?.value || '',
      description: li.querySelector('[data-food-field="description"]')?.value || '',
    }));
  };
  const persistFood = async () => {
    try { await updatePlannedFlight(id, { food: collectFood() }); showErr(''); showSaved(); }
    catch (e) { showErr(e.message); }
  };

  $$('[data-food-add]', root).forEach((btn) => {
    btn.addEventListener('click', async () => {
      const food = collectFood();
      food.push({ kind: btn.dataset.foodAdd, name: '', description: '' });
      try { await updatePlannedFlight(id, { food }); showErr(''); }
      catch (e) { showErr(e.message); return; }
      const fresh = await getPlannedFlight(id);
      if (fresh) await renderPlannedDetail(root, fresh);
    });
  });
  $$('.food-row', root).forEach((li) => {
    li.querySelector('[data-food-remove]')?.addEventListener('click', async () => {
      li.remove();
      await persistFood();
    });
    li.querySelectorAll('[data-food-field]').forEach((el) => {
      el.addEventListener('change', persistFood);
    });
  });

  // Prep — same recompute-and-patch pattern. Decanters are not editable
  // in the UI (they're sommelier advice, not a user toggle), so we just
  // pass through whatever was in the loaded plan.
  const originalDecanters = Array.isArray(plan.prep?.decanters) ? plan.prep.decanters : [];
  const collectPrep = () => {
    const chill = [], open_by = [], glassware = [];
    $$('[data-prep-bottle]', root).forEach((tr) => {
      const bottleId = tr.dataset.prepBottle;
      const chillVal   = numOrNull(tr.querySelector('[data-prep-field="chill"]')?.value);
      const openByVal  = numOrNull(tr.querySelector('[data-prep-field="open_by"]')?.value);
      const glassVal   = tr.querySelector('[data-prep-field="glassware"]')?.value.trim();
      if (chillVal != null)  chill.push({ bottle_id: bottleId, minutes: chillVal });
      if (openByVal != null) open_by.push({ bottle_id: bottleId, minutes: openByVal });
      if (glassVal)          glassware.push({ bottle_id: bottleId, type: glassVal });
    });
    const notesEl = $('[data-prep-field="notes"]', root);
    const notesRaw = notesEl?.value ?? notesEl?.textContent ?? '';
    const notes = notesRaw.trim() || null;
    return { chill, open_by, decanters: originalDecanters, glassware, notes };
  };
  const persistPrep = async () => {
    try { await updatePlannedFlight(id, { prep: collectPrep() }); showErr(''); showSaved(); }
    catch (e) { showErr(e.message); }
  };
  $$('[data-prep-field]', root).forEach((el) => {
    // contenteditable elements don't fire 'change' — listen on 'blur' instead.
    const evt = el.isContentEditable ? 'blur' : 'change';
    el.addEventListener(evt, persistPrep);
  });

  // Re-ask
  $('[data-action="reask"]', root)?.addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    btn.textContent = 'Asking…';
    try {
      const fresh = await getPlannedFlight(id);
      await requestFlightPlanEnrichment(fresh);
      const updated = await getPlannedFlight(id);
      if (updated) await renderPlannedDetail(root, updated);
    } catch (err) {
      showErr(err.message);
      btn.disabled = false;
      btn.textContent = 'Re-ask the sommelier';
    }
  });

  // Add music / New music: one music-only request built from the plan as it
  // stands, saved to the plan. It is saved even if the host has moved on in
  // the meantime; the page re-renders only if it is still showing this plan.
  $('[data-plan-music]', root)?.addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    let ctx;
    try { ctx = JSON.parse(btn.dataset.planMusic); } catch { return; }
    const label = btn.textContent;
    btn.disabled = true;
    btn.textContent = 'Picking music… (about a minute)';
    try {
      await addPlanMusic(id, ctx);
      if (location.hash === `#/planned/${id}`) {
        const updated = await getPlannedFlight(id);
        if (updated) await renderPlannedDetail(root, updated);
      }
    } catch (err) {
      showErr(friendlyError(err));
      btn.disabled = false;
      btn.textContent = label;
    }
  });

  // Delete
  $('[data-action="delete"]', root)?.addEventListener('click', async () => {
    if (!await askConfirm({ title: 'Delete this planned flight?' })) return;
    try {
      await deletePlannedFlight(id);
      location.hash = '#/planned';
    } catch (e) { showErr(e.message); }
  });
}

// ── Drink-now ─────────────────────────────────────────────────────
async function mountDrinkNow() {
  const dnForm = $('#drink-now-form');
  const dnResult = $('#drink-now-result');
  if (dnForm) {
    restoreResult('drink-now', dnResult);
    wireAskMusic(dnResult);
    dnForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      const fd = new FormData(dnForm);
      await withBusySubmit(dnForm, dnResult, 'Asking your sommelier…', async () => {
        const notes = fd.get('notes')?.trim() || null;
        const { response } = await requestDrinkNow({ notes });
        await renderRecommendations(dnResult, response, {
          cacheKey: 'drink-now',
          musicNote: notes ? `What they asked for: ${notes}` : null,
        });
        cacheResult('drink-now', dnResult);
      });
    });
  }
  const root = $('#drink-now-list');
  if (!root) return;
  const yr = new Date().getFullYear();
  let bottles;
  try { bottles = await listBottles(); }
  catch (e) { root.innerHTML = `<p class="error">${escapeHtml(e.message)}</p>`; return; }
  const buckets = { past: [], peak: [], entering: [] };
  for (const b of bottles) {
    if (b.drink_window_start == null || b.drink_window_end == null) continue;
    if ((b.quantity ?? 0) <= 0) continue; // don't flag bottles you no longer have on hand
    if (yr > b.drink_window_end) buckets.past.push(b);
    else if (yr >= b.drink_window_start) buckets.peak.push(b);
    else if (yr === b.drink_window_start - 1) buckets.entering.push(b);
  }
  const section = (title, list) => list.length
    ? `<section><h2>${title}</h2><div class="grid">${list.map(bottleCardHTML).join('')}</div></section>` : '';
  root.innerHTML = [
    section('Past peak — drink soon', buckets.past),
    section('In peak window', buckets.peak),
    section('Entering peak this year', buckets.entering),
  ].join('') || '<p class="muted">Nothing to flag right now.</p>';
}

// ── Scan queue (background, in-memory) ────────────────────────────
//
// Multi-bottle add: submit a scan, immediately go back to the intent
// stage, scan the next one. Each in-flight scan is one entry in
// scanQueue. The realtime subscription survives navigation because
// the queue lives at module scope, not inside mountManage's closure.
//
// status flow:  pending → ready → reviewing → (removed on Save)
//                                 ↘ ready (if user navigates back without saving)
//                       ↘ error
const MAX_IN_FLIGHT = 5; // matches enforce_pending_scan_cap trigger
const scanQueue = [];
const queueListeners = new Set();
let _scanCounter = 0;

function scanQueueSnapshot() { return scanQueue.slice(); }
function notifyQueue() { for (const fn of queueListeners) { try { fn(); } catch (e) { console.error(e); } } }

function enqueueAddScan({ imagePaths, request }) {
  const entry = {
    requestId: request.id,
    imagePaths,
    label: `Bottle ${++_scanCounter}`,
    status: 'pending',
    response: null,
    error: null,
    unsubscribe: null,
  };
  entry.unsubscribe = subscribeForResponse(request.id, {
    onResponse: (row) => { entry.status = 'ready'; entry.response = row; entry.unsubscribe = null; notifyQueue(); },
    onError:    (err) => { entry.status = 'error'; entry.error = err.message; entry.unsubscribe = null; notifyQueue(); },
  });
  scanQueue.push(entry);
  notifyQueue();
  return entry;
}

function removeScanEntry(requestId) {
  const i = scanQueue.findIndex((e) => e.requestId === requestId);
  if (i < 0) return;
  const [entry] = scanQueue.splice(i, 1);
  try { entry.unsubscribe?.(); } catch { /* idempotent */ }
  notifyQueue();
}

// ── Manage view (orchestrator state machine) ──────────────────────
function mountManage() {
  const root = $('#scan-view');
  if (!root) return;

  let intent = null;          // 'add' | 'pour'
  let scanId = null;           // groups uploads of the same scan
  let stream = null;
  let currentLabel = 'front';  // 'front' | 'back'
  let captures = [];           // [{ label, blob }]
  let lastBlob = null;         // pending review
  let reviewingEntry = null;   // queue entry whose review form is showing

  const setStage = (stage) => {
    root.dataset.stage = stage;
    $$('.scan-stage-pane', root).forEach((p) => { p.hidden = p.dataset.pane !== stage; });
    // Build the waiting loader through pourLoaderHTML rather than shipping a
    // second hand-written copy in manage.html. That duplicate was the one
    // reduced-motion support never reached — the media query is checked inside
    // pourLoaderHTML, because SMIL can't be stopped from a stylesheet. Rendered
    // on entry so a mid-session OS change is picked up on the next scan.
    if (stage === 'waiting') {
      const host = $('#scan-waiting-loader', root);
      if (host) host.innerHTML = pourLoaderHTML('Identifying… (typically 20–40s with your sommelier)');
    }
    renderTray();
  };
  const setWaitingMsg = (text) => {
    const el = $('#scan-waiting-loader .pour-loader-msg', root);
    if (el) el.textContent = text;
  };
  const cleanup = () => { if (stream) { stopCamera(stream); stream = null; } };
  const showError = (msg) => { setStage('error'); $('#scan-error', root).textContent = msg; };

  const startCaptureFor = async (label) => {
    currentLabel = label;
    setStage('capture');
    const promptEl = root.querySelector('[data-pane="capture"] .scan-prompt');
    promptEl.textContent = label === 'front'
      ? (intent === 'pour' ? 'Snap the front label to identify the bottle' : 'Snap the front label')
      : 'Snap the back label (optional — alcohol, blend %, winemaker notes)';
    try { stream = await startCamera($('#scan-video', root)); }
    catch (e) { showError(e.message); }
  };

  // Tray lives in the intent pane; only visible when there's something
  // pending or ready, and only on the intent stage so it doesn't compete
  // with the camera/review UIs.
  function renderTray() {
    const tray = $('#scan-queue-tray', root);
    const startBtn = root.querySelector('[data-action="start-add"]');
    if (!tray) return;
    const items = scanQueueSnapshot();
    const showTray = items.length && root.dataset.stage === 'intent';
    tray.hidden = !showTray;
    if (startBtn) {
      const atCap = items.length >= MAX_IN_FLIGHT;
      startBtn.disabled = atCap;
      startBtn.title = atCap ? `${MAX_IN_FLIGHT} scans in flight — review one before scanning more.` : '';
    }
    if (!showTray) return;
    tray.innerHTML = items.map((e) => {
      if (e.status === 'pending') {
        return `<li class="scan-queue-item is-pending">
          <span class="scan-queue-spinner" aria-hidden="true"></span>
          <span class="scan-queue-text">${escapeHtml(e.label)}: identifying…</span>
        </li>`;
      }
      if (e.status === 'ready') {
        return `<li class="scan-queue-item is-ready">
          <button class="scan-queue-btn" data-action="review-queued" data-request-id="${escapeAttr(e.requestId)}">
            ${escapeHtml(e.label)}: ready — tap to review
          </button>
        </li>`;
      }
      if (e.status === 'error') {
        return `<li class="scan-queue-item is-error">
          <span class="scan-queue-text">${escapeHtml(e.label)}: ${escapeHtml(e.error || 'failed')}</span>
          <button class="ghost scan-queue-dismiss" data-action="dismiss-queued" data-request-id="${escapeAttr(e.requestId)}">Dismiss</button>
        </li>`;
      }
      return ''; // 'reviewing' is hidden from the tray; it's the foreground form
    }).join('');
  }

  queueListeners.add(renderTray);
  // Initial paint: if we're returning to #/scan after a save (or any
  // navigation), the queue may already hold ready/pending entries whose
  // status won't change again on its own. Without this, those entries
  // stay invisible until the next state transition.
  renderTray();
  // Drop this mount's listener when the user navigates away. Also restore
  // any entry stuck in 'reviewing' (user navigated away without saving)
  // back to 'ready' so it stays visible in the tray on return.
  const onHashChange = () => {
    const r = parseHash().route;
    if (r !== 'manage' && r !== 'scan') {
      if (reviewingEntry && reviewingEntry.status === 'reviewing') {
        reviewingEntry.status = 'ready';
        notifyQueue();
      }
      reviewingEntry = null;
      queueListeners.delete(renderTray);
      window.removeEventListener('hashchange', onHashChange);
    }
  };
  window.addEventListener('hashchange', onHashChange);

  root.addEventListener('click', async (e) => {
    const action = e.target.closest('[data-action]')?.dataset.action;
    if (!action) return;

    if (action === 'start-add' || action === 'start-pour') {
      if (action === 'start-add' && scanQueue.length >= MAX_IN_FLIGHT) {
        showToast(`${MAX_IN_FLIGHT} scans in flight — review one first.`);
        return;
      }
      // If user was mid-review and started a new scan instead of saving,
      // bounce that entry back to 'ready' so the tray keeps it visible.
      if (reviewingEntry && reviewingEntry.status === 'reviewing') {
        reviewingEntry.status = 'ready';
        notifyQueue();
      }
      reviewingEntry = null;
      intent = action === 'start-add' ? 'add' : 'pour';
      scanId = crypto.randomUUID();
      captures = []; lastBlob = null;
      await startCaptureFor('front');
      return;
    }
    if (action === 'capture') {
      try {
        lastBlob = await captureFrame($('#scan-video', root));
        const preview = $('#scan-preview', root);
        const url = URL.createObjectURL(lastBlob);
        preview.onload = () => URL.revokeObjectURL(url);
        preview.src = url;

        const actionsRow = $('#scan-review-actions', root);
        if (intent === 'add' && currentLabel === 'front') {
          actionsRow.innerHTML = `
            <button data-action="use-then-back">Use this, also do back</button>
            <button data-action="use-and-submit" class="ghost">Use this, send now</button>
            <button data-action="retake" class="ghost">Retake</button>`;
        } else {
          actionsRow.innerHTML = `
            <button data-action="use-and-submit">Use this, send</button>
            <button data-action="retake" class="ghost">Retake</button>`;
        }
        cleanup();
        setStage('review');
      } catch (err) { showError(err.message); }
      return;
    }
    if (action === 'cancel') { cleanup(); setStage('intent'); return; }
    if (action === 'retake') { lastBlob = null; await startCaptureFor(currentLabel); return; }
    if (action === 'use-then-back') {
      captures.push({ label: 'front', blob: lastBlob });
      lastBlob = null;
      await startCaptureFor('back');
      return;
    }
    if (action === 'use-and-submit') {
      if (lastBlob) captures.push({ label: currentLabel, blob: lastBlob });
      lastBlob = null;
      await uploadAndSubmit();
      return;
    }
    if (action === 'restart') {
      intent = null; captures = []; lastBlob = null;
      setStage('intent');
      return;
    }
    if (action === 'review-queued') {
      const requestId = e.target.closest('[data-action]').dataset.requestId;
      const entry = scanQueue.find((x) => x.requestId === requestId);
      if (!entry || entry.status !== 'ready') return;
      reviewingEntry = entry;
      entry.status = 'reviewing';
      notifyQueue();
      await renderQueuedReview(entry);
      return;
    }
    if (action === 'dismiss-queued') {
      const requestId = e.target.closest('[data-action]').dataset.requestId;
      removeScanEntry(requestId);
      return;
    }
    if (action === 'confirm-pour') {
      const bottleId = e.target.closest('[data-action]').dataset.bottleId;
      try {
        await pourBottle(bottleId);
        showToast('Poured. Undo?', { actionLabel: 'Undo', onAction: () => undoPour(bottleId).catch(() => {}) });
        location.hash = '#/cellar';
      } catch (err) { showToast(friendlyError(err)); }
    }
  });

  async function uploadAndSubmit() {
    setStage('uploading');
    try {
      const imagePaths = [];
      for (const cap of captures) {
        const path = await uploadCapture(cap.blob, { scanId, label: cap.label });
        imagePaths.push(path);
      }
      if (intent === 'pour') {
        // Pour stays single-shot: user wants the answer right now.
        // On hand only: a match to a poured-out bottle is a dead end, since
        // its Pour button is disabled.
        const bottles = (await listBottles()).filter((b) => (b.quantity ?? 0) > 0);
        const cellarSnapshot = bottles.map((b) => ({
          id: b.id, producer: b.producer, wine_name: b.wine_name,
          varietal: b.varietal, vintage: b.vintage, quantity: b.quantity,
        }));
        const req = await submitScanRequest({ intent, imagePaths, cellarSnapshot });
        setStage('waiting');
        // Same claim watch the sommelier requests use: if nothing picks the row
        // up, say so instead of animating a glass for five minutes. Scan is the
        // default way to add a bottle, so this is where a sleeping laptop is
        // most likely to be met with a spinner.
        const stopClaimWatch = watchClaim('scan_requests', req.id, {
          onUnclaimed: () => setWaitingMsg(
            "Nothing has picked this up yet — the cellar laptop is probably asleep or offline. This will run as soon as it's back."),
          onClaimed: () => setWaitingMsg('Identifying… (typically 20–40s with your sommelier)'),
        });
        try {
          const response = await waitForScanResponse(req.id);
          await renderPourResult(response);
        } finally {
          stopClaimWatch();
        }
      } else {
        // Add intent: enqueue and immediately bounce back to intent so
        // the user can scan another bottle while this one cooks.
        const req = await submitScanRequest({ intent, imagePaths });
        const entry = enqueueAddScan({ imagePaths, request: req });
        showToast(`${entry.label} sent — scan another or wait for review.`);
        // Reset transient capture state so the next "Add new bottle" tap is clean.
        intent = null; captures = []; lastBlob = null;
        setStage('intent');
      }
    } catch (err) { showError(err.message); }
  }

  async function renderQueuedReview(entry) {
    setStage('result');
    const result = $('#scan-result', root);
    const ext = entry.response?.extracted || {};
    const details = ext.details || null;
    result.innerHTML = renderAddReviewHTML(ext, details, entry.imagePaths, entry.response?.narrative);
    // Wrap the form's submit so we can splice the entry out on success
    // (whether the user merged into an existing bottle or created new).
    wireAddReviewForm(result, entry.imagePaths, details, () => {
      removeScanEntry(entry.requestId);
      reviewingEntry = null;
    });
  }

  async function renderPourResult(response) {
    setStage('result');
    const result = $('#scan-result', root);
    result.innerHTML = await renderPourResultHTML(response);
  }
}

function renderAddReviewHTML(ext, details, imagePaths, narrative) {
  return `
    <h2>Review extracted details</h2>
    <p class="muted">Confidence: <strong>${escapeHtml(ext.confidence || 'unknown')}</strong>. Edit any field before saving.</p>
    <form id="scan-add-form">
      <label>Producer<input name="producer" required value="${escapeAttr(ext.producer || '')}" /></label>
      <label>Wine name<input name="wine_name" value="${escapeAttr(ext.wine_name || '')}" /></label>
      <label>Varietal
        <input name="varietal" required value="${escapeAttr(ext.varietal || '')}" list="varietal-options-scan" />
        <datalist id="varietal-options-scan">${VARIETAL_NAMES.map((v) => `<option value="${v}">`).join('')}</datalist>
      </label>
      <label>Vintage<input name="vintage" type="number" min="1900" max="2100" value="${escapeAttr(ext.vintage ?? '')}" /></label>
      <div class="row">
        <label style="flex:1">Region<input name="region" value="${escapeAttr(ext.region || '')}" /></label>
        <label style="flex:1">Country<input name="country" value="${escapeAttr(ext.country || '')}" /></label>
      </div>
      <div class="row">
        <label style="flex:1">Style
          <!-- Explicit value="" is load-bearing now that the label differs from
               the stored enum. Without it the option text becomes the submitted
               value and "Full-bodied red" would fail the CHECK constraint. -->
          <select name="style" required>${STYLES.map((s) => `<option value="${escapeAttr(s)}" ${ext.style === s ? 'selected' : ''}>${escapeHtml(styleLabel(s))}</option>`).join('')}</select>
        </label>
        <label style="flex:1">Sweetness
          <select name="sweetness">
            <option value="">—</option>
            ${SWEETNESS_OPTS.map((s) => `<option value="${escapeAttr(s)}" ${ext.sweetness === s ? 'selected' : ''}>${escapeHtml(sweetnessLabel(s))}</option>`).join('')}
          </select>
        </label>
        <label style="flex:1">Body 1-5<input name="body" type="number" min="1" max="5" value="${escapeAttr(ext.body ?? '')}" /></label>
      </div>
      <div class="row">
        <label style="flex:1">Quantity<input name="quantity" type="number" min="0" value="1" /></label>
        <label style="flex:1">Storage location<input name="storage_location" /></label>
      </div>
      <label>Notes<textarea name="notes" rows="2"></textarea></label>
      <div class="row">
        <button type="submit">Save bottle</button>
        <a href="#/cellar" class="btn ghost" style="display:inline-block; padding:0.5rem 1rem; border:1px solid var(--surface-2); border-radius:var(--radius);">Cancel</a>
      </div>
    </form>
    ${details ? `<section style="margin-top:2rem"><h3>Enrichment</h3><div class="narrative">${renderDetailsHTML(details)}</div></section>` : ''}
    ${narrativeBlockHTML(narrative, { heading: 'Narrative', headingTag: 'h3', wrapStyle: 'margin-top:1.5rem' })}
  `;
}

function wireAddReviewForm(rootEl, imagePaths, details, onSaved = null) {
  const form = $('#scan-add-form', rootEl);
  if (!form) return;
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(form);
    const input = collectBottleFields(fd);
    input.label_image_path = imagePaths.find((p) => /-front\.jpg$/i.test(p)) || imagePaths[0] || null;
    input.back_image_path = imagePaths.find((p) => /-back\.jpg$/i.test(p)) || null;
    input.details = details || null;

    try {
      // Different vintage is treated as a different bottle (per spec).
      const dupe = await findDuplicate({
        producer: input.producer, wine_name: input.wine_name,
        vintage: input.vintage, varietal: input.varietal,
      });

      if (dupe) {
        const desc = `${dupe.producer}${dupe.wine_name ? ' · ' + dupe.wine_name : ''}${dupe.vintage ? ' ' + dupe.vintage : ''}`;
        // Was a native confirm() where OK meant "merge" and Cancel meant "save
        // separately" — but Cancel universally means "do nothing", so the one
        // button people press to back out silently created a duplicate row.
        // Three labelled choices, including an actual way out.
        const choice = await askChoice({
          title: 'You already have this wine',
          body: `${desc} — ${dupe.quantity} in your cellar.`,
          options: [
            { value: 'merge',    label: `Add to existing (${dupe.quantity + 1} total)`, primary: true },
            { value: 'separate', label: 'Save as a separate bottle' },
            { value: 'cancel',   label: 'Cancel', ghost: true },
          ],
        });
        if (choice === 'cancel' || choice == null) return;
        if (choice === 'merge') {
          // Increment, and opportunistically fill in missing photos / details.
          const patch = { quantity: dupe.quantity + 1 };
          if (!dupe.label_image_path && input.label_image_path) patch.label_image_path = input.label_image_path;
          if (!dupe.back_image_path  && input.back_image_path)  patch.back_image_path  = input.back_image_path;
          if (!dupe.details          && input.details)          patch.details          = input.details;
          await updateBottle(dupe.id, patch);
          showToast(`Added 1 — ${desc} now ×${dupe.quantity + 1}`);
          onSaved?.();
          location.hash = `#/bottle/${dupe.id}`;
          return;
        }
      }

      const created = await createBottle(input);
      onSaved?.();
      location.hash = `#/bottle/${created.id}`;
    } catch (err) { showToast(friendlyError(err)); }
  });
}

async function renderPourResultHTML(response) {
  if (response.matched_bottle_id) {
    let b = null;
    try { b = await getBottle(response.matched_bottle_id); } catch { /* missing */ }
    if (b) {
      return `
        <h2>Found a match</h2>
        <article class="bottle-card" data-style="${escapeAttr(b.style || '')}">
          <div class="bottle-photo placeholder">${escapeHtml((b.producer || '?')[0])}</div>
          <div class="bottle-meta">
            <h3>${escapeHtml(b.producer)}${b.wine_name ? ` <span class="muted">· ${escapeHtml(b.wine_name)}</span>` : ''}</h3>
            <p class="muted">${escapeHtml(b.varietal)}${b.vintage ? ` · ${b.vintage}` : ''} · ×${b.quantity}</p>
            <div class="actions">
              <button data-action="confirm-pour" data-bottle-id="${escapeAttr(b.id)}" ${b.quantity <= 0 ? 'disabled' : ''}>Pour this</button>
              <a href="#/cellar" class="btn ghost" style="display:inline-block; padding:0.4rem 0.8rem; border:1px solid var(--surface-2); border-radius:var(--radius);">Cancel</a>
            </div>
          </div>
        </article>
        ${narrativeBlockHTML(response.narrative, { wrapStyle: 'margin-top:1rem' })}
      `;
    }
  }
  if (Array.isArray(response.match_candidates) && response.match_candidates.length) {
    const candidateById = await getBottlesByIds(response.match_candidates.map((c) => c.bottle_id));
    const cards = response.match_candidates.map((c) => {
      const b = candidateById.get(c.bottle_id) || null;
      const head = b
        ? `<h3>${escapeHtml(b.producer)}${b.wine_name ? ` · ${escapeHtml(b.wine_name)}` : ''}${b.vintage ? ` · ${b.vintage}` : ''}</h3>`
        : `<h3 class="muted">Unknown bottle (${escapeHtml(c.bottle_id)})</h3>`;
      return `<article class="bottle-card">
        <div class="bottle-meta">
          ${head}
          <p class="muted">Confidence: ${escapeHtml(c.confidence || '?')}. ${escapeHtml(c.reasoning || '')}</p>
          <button data-action="confirm-pour" data-bottle-id="${escapeAttr(c.bottle_id)}">Pour this</button>
        </div>
      </article>`;
    });
    return `<h2>Possible matches</h2><div class="grid">${cards.join('')}</div>`;
  }
  return `<h2>No match in your cellar</h2>
    ${narrativeBlockHTML(response.narrative)}
    <p><a href="#/manage">Scan again</a> or <a href="#/cellar">back to cellar</a>.</p>`;
}

// ── Bottle detail view ────────────────────────────────────────────
async function mountBottleDetail(id) {
  const root = $('#bottle-detail-content');
  if (!root) return;
  if (!id) { root.innerHTML = '<p class="error">No bottle id in URL.</p>'; return; }

  let bottle;
  try { bottle = await getBottle(id); }
  catch (e) { root.innerHTML = `<p class="error">${escapeHtml(e.message)}</p>`; return; }

  const [frontUrl, backUrl] = await Promise.all([
    bottle.label_image_path ? signedUrlForImage(bottle.label_image_path).catch(() => null) : null,
    bottle.back_image_path  ? signedUrlForImage(bottle.back_image_path).catch(() => null)  : null,
  ]);

  root.innerHTML = renderBottleDetailHTML(bottle, frontUrl, backUrl);
  wireBottleDetail(root, bottle);
}

function renderBottleDetailHTML(b, frontUrl, backUrl) {
  const w = (b.drink_window_start && b.drink_window_end) ? `${b.drink_window_start}–${b.drink_window_end}` : '—';
  const photos = (frontUrl || backUrl) ? `
    <div class="bottle-detail-photos">
      ${frontUrl ? `<img src="${escapeAttr(frontUrl)}" alt="Front label" data-zoom="${escapeAttr(frontUrl)}" />` : ''}
      ${backUrl  ? `<img src="${escapeAttr(backUrl)}"  alt="Back label"  data-zoom="${escapeAttr(backUrl)}"  />` : ''}
    </div>` : '';

  const isEnriching = enrichingBottles.has(b.id);
  const enrichErr = enrichFailures.get(b.id);
  const detailsBtn = isEnriching
    ? `<span class="muted" style="align-self:center; padding: 0.5rem 0;">Fetching sommelier notes…</span>`
    : enrichErr
      ? `<button data-action="retry-enrich" class="ghost" title="${escapeAttr(enrichErr)}">Retry sommelier notes</button>`
      : (b.details
          ? `<button data-action="refresh-details" class="ghost">Refresh details</button>`
          : `<button data-action="fetch-details" class="ghost">Get details</button>`);

  return `
    <article class="bottle-detail-card" data-style="${escapeAttr(b.style || '')}">
      ${photos}
      <header>
        <h1>${escapeHtml(b.producer)}${b.wine_name ? ` <span class="muted">· ${escapeHtml(b.wine_name)}</span>` : ''}</h1>
        <p class="muted">
          ${escapeHtml(b.varietal)}${b.vintage ? ` · ${b.vintage}` : ''}
          ${b.region ? ` · ${escapeHtml(b.region)}` : ''}${b.country ? ` · ${escapeHtml(b.country)}` : ''}
        </p>
      </header>
      <dl class="bottle-stats">
        <dt>Quantity</dt><dd><span class="qty" data-qty>×${b.quantity}</span></dd>
        <dt>Style</dt><dd>${escapeHtml(styleLabel(b.style))}</dd>
        ${b.sweetness ? `<dt>Sweetness</dt><dd>${escapeHtml(sweetnessLabel(b.sweetness))}</dd>` : ''}
        ${b.body ? `<dt>Body</dt><dd>${b.body}/5</dd>` : ''}
        <dt>Drink window</dt><dd>${w}${b.drink_window_overridden ? ' <span class="muted">(custom)</span>' : ''}</dd>
        ${b.storage_location ? `<dt>Storage</dt><dd>${escapeHtml(b.storage_location)}</dd>` : ''}
        ${b.acquired_date ? `<dt>Acquired</dt><dd>${escapeHtml(b.acquired_date)}</dd>` : ''}
        ${b.notes ? `<dt>Notes</dt><dd>${escapeHtml(b.notes)}</dd>` : ''}
      </dl>
      <div class="row">
        <button data-action="pour" ${b.quantity <= 0 ? 'disabled' : ''}>Pour</button>
        <button type="button" data-action="decant" class="ghost">Decant</button>
        <button data-action="edit" class="ghost">Edit</button>
        <button data-action="delete" class="ghost">Delete</button>
        ${detailsBtn}
      </div>
      <div class="decant" data-decant hidden></div>
      <p class="bottle-music-action"><button type="button" data-action="music" class="add-music-btn">♪ Music for this bottle</button></p>
      <div class="bottle-music" data-bottle-music></div>
      ${b.details ? `<section class="bottle-details-section narrative-block">
        <div class="narrative-head"><h2>More info</h2>${speakBtnHTML()}</div>
        <div class="narrative">${renderDetailsHTML(b.details)}</div>
      </section>` : ''}
    </article>
  `;
}

// ── Decant timer (bottle page) ────────────────────────────────────
// "Decant" opens it: minutes from the sommelier's serving note (or 30), and by
// default music for the wait (requestMusic's decant_minutes): instrumental
// tracks with phase DECANT_PHASE, then the bottle's own. While it runs, a Play
// on a decant track loops those tracks. When the time is up the card turns to
// "Decanted · ready to pour" with a short vibration, the loop stops, the song
// playing finishes, the read-aloud voice says the wine is ready to pour, and
// the bottle's tracks follow (the player's follow + beforeNext, as evening mode
// follows the courses). With nothing playing, the voice says it at once.
// The end time is kept per bottle in localStorage, so leaving the page or
// reloading keeps the timer. It says "ready" once: the first time the bottle
// page is open and visible past the end. The screen is kept on while it runs,
// since the music stops whenever the page is hidden (YouTube's terms).
const DECANT_STORE = 'cellar27.decant.';
const DECANT_STALE_MS = 6 * 3600_000;
const DECANT_DEFAULT_MIN = 30;
function readDecant(id) {
  try {
    const d = JSON.parse(localStorage.getItem(DECANT_STORE + id) || 'null');
    if (!d || typeof d.end !== 'number' || !isDecantMinutes(d.minutes)) return null;
    if (Date.now() - d.end > DECANT_STALE_MS) { localStorage.removeItem(DECANT_STORE + id); return null; }
    return d;
  } catch { return null; }
}
function writeDecant(id, d) { try { localStorage.setItem(DECANT_STORE + id, JSON.stringify(d)); } catch { /* storage full or off */ } }
function clearDecant(id) { try { localStorage.removeItem(DECANT_STORE + id); } catch { /* ignore */ } }
function clockText(ms) {
  const s = Math.max(0, Math.ceil(ms / 1000));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  const two = (n) => String(n).padStart(2, '0');
  return h ? `${h}:${two(m)}:${two(sec)}` : `${m}:${two(sec)}`;
}
const timeOfDay = (t) => new Date(t).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });

// Keep the screen on while something runs. The browser drops the lock
// whenever the page is hidden, so it is asked for again on every return.
// onState(text) says whether it holds. Returns the release function.
function holdScreenOn(onState) {
  let lock = null;
  let active = true;
  const acquire = async () => {
    if (!active) return;
    if (!('wakeLock' in navigator)) { onState('Screen may sleep'); return; }
    try {
      lock = await navigator.wakeLock.request('screen');
      if (!active) { lock.release().catch(() => {}); return; }
      onState('Screen stays on');
    } catch {
      onState('Screen may sleep');
    }
  };
  const onVisible = () => { if (document.visibilityState === 'visible') acquire(); };
  document.addEventListener('visibilitychange', onVisible);
  acquire();
  return () => {
    active = false;
    document.removeEventListener('visibilitychange', onVisible);
    lock?.release().catch(() => {});
    lock = null;
  };
}

let _decantCleanup = null;
// Returns { open, minutesLeft, onPlay, beforeNext } for wireBottleDetail.
function wireDecant(root, bottle, { musicEl, getMusic, askMusic }) {
  _decantCleanup?.();   // the page re-rendered: one timer per page
  const box = $('[data-decant]', root);
  const openBtn = $('[data-action="decant"]', root);
  const id = bottle.id;
  const suggested = Number(bottle.details?.serving?.decant_minutes);
  const suggestedOk = isDecantMinutes(suggested) ? suggested : null;
  const name = bottle.wine_name || bottle.producer || 'The wine';
  const cue = `${name} is ready to pour.`;
  let tick = null;
  let releaseScreen = null;
  let wake = '';
  let decantQueue = null;   // 'decant': its decant tracks loop; 'all': no decant tracks, the whole list loops
  let cuePending = false;   // said between songs (beforeNext) rather than over one

  const stopRunning = () => {
    if (tick) { clearInterval(tick); tick = null; }
    if (releaseScreen) { releaseScreen(); releaseScreen = null; }
  };
  const paint = (mode) => {
    if (!box) return;
    const st = readDecant(id);
    if (openBtn) openBtn.hidden = mode !== 'none';
    box.hidden = mode === 'none';
    if (mode === 'setup') {
      const min = st?.minutes || suggestedOk || DECANT_DEFAULT_MIN;
      box.innerHTML = `<div class="decant-card">
        <h2>Decant</h2>
        <label class="decant-minutes">Minutes
          <input type="number" data-decant-min min="5" max="240" step="5" inputmode="numeric" value="${min}"></label>
        ${suggestedOk ? `<p class="muted">The sommelier suggests ${suggestedOk} minutes.</p>` : ''}
        <label class="decant-music"><input type="checkbox" data-decant-music checked>
          <span>Music while it breathes: instrumental, then this bottle's music. The sommelier takes about a minute.</span></label>
        <div class="row">
          <button type="button" data-decant-start>Start decant</button>
          <button type="button" class="ghost" data-decant-cancel>Cancel</button>
        </div>
      </div>`;
    } else if (mode === 'running' && st) {
      box.innerHTML = `<div class="decant-card running">
        <p class="decant-label">Decanting</p>
        <p class="decant-clock" data-decant-clock role="timer">${clockText(st.end - Date.now())}</p>
        <p class="muted">Ready at ${escapeHtml(timeOfDay(st.end))}<span data-decant-wake>${wake ? ` · ${escapeHtml(wake)}` : ''}</span></p>
        <div class="row">
          <button type="button" class="ghost" data-decant-now>Ready now</button>
          <button type="button" class="ghost" data-decant-stop>Stop</button>
        </div>
      </div>`;
    } else if (mode === 'done' && st) {
      box.innerHTML = `<div class="decant-card done" role="status">
        <p class="decant-done">Decanted · ready to pour</p>
        <p class="muted">Ready since ${escapeHtml(timeOfDay(st.end))}</p>
        <div class="row"><button type="button" class="ghost" data-decant-clear>Done</button></div>
      </div>`;
    } else {
      box.innerHTML = '';
      box.hidden = true;
      if (openBtn) openBtn.hidden = false;
    }
  };

  // Time's up: the loop stops, the bottle's tracks wait for the song playing
  // to end, and the voice says so there (or now, with nothing playing).
  const announce = () => {
    navigator.vibrate?.(150);
    const music = getMusic();
    if (music && decantQueue) {
      music.setLoop(false);
      const rest = musicEl ? sectionTracks(musicEl).filter((t) => t.phase !== DECANT_PHASE) : [];
      if (decantQueue === 'decant' && rest.length) music.follow(rest, `music for ${name}`);
    }
    decantQueue = null;
    if (music?.isPlaying()) cuePending = true;
    else speakCue(cue);
  };
  const finish = () => {
    stopRunning();
    const st = readDecant(id);
    if (!st) { paint('none'); return; }
    paint('done');
    if (!st.announced && document.visibilityState === 'visible') {
      writeDecant(id, { ...st, announced: true });
      announce();
    }
  };
  const update = () => {
    const st = readDecant(id);
    if (!st) { stopRunning(); paint('none'); return; }
    const left = st.end - Date.now();
    if (left <= 0) { finish(); return; }
    const clock = $('[data-decant-clock]', box);
    if (clock) clock.textContent = clockText(left);
    else paint('running');
  };
  const startRunning = () => {
    paint('running');
    if (!tick) tick = setInterval(update, 1000);
    if (!releaseScreen) {
      releaseScreen = holdScreenOn((text) => {
        wake = text;
        const el = $('[data-decant-wake]', box);
        if (el) el.textContent = text ? ` · ${text}` : '';
      });
    }
  };
  const endDecantMusic = () => {
    const music = getMusic();
    if (music && decantQueue) music.setLoop(false);
    decantQueue = null;
    cuePending = false;
  };
  const start = () => {
    const minutes = Math.round(Number($('[data-decant-min]', box)?.value));
    if (!isDecantMinutes(minutes)) { showToast('Pick between 5 and 240 minutes.'); return; }
    const withMusic = !!$('[data-decant-music]', box)?.checked;
    writeDecant(id, { minutes, end: Date.now() + minutes * 60_000, announced: false });
    startRunning();
    if (withMusic) askMusic(minutes);
  };

  box?.addEventListener('click', (e) => {
    if (e.target.closest('[data-decant-start]')) start();
    else if (e.target.closest('[data-decant-cancel]')) paint('none');
    else if (e.target.closest('[data-decant-now]')) {
      const st = readDecant(id);
      if (st) writeDecant(id, { ...st, end: Date.now() });
      finish();
    } else if (e.target.closest('[data-decant-stop]')) {
      clearDecant(id);
      stopRunning();
      endDecantMusic();
      paint('none');
    } else if (e.target.closest('[data-decant-clear]')) {
      clearDecant(id);
      paint('none');
    }
  });

  // Back on the page (or on this bottle again): catch up, and say "ready" if
  // the time ran out while it was hidden.
  const onVisible = () => { if (document.visibilityState === 'visible') update(); };
  document.addEventListener('visibilitychange', onVisible);
  const cleanup = () => {
    stopRunning();
    document.removeEventListener('visibilitychange', onVisible);
    window.removeEventListener('hashchange', cleanup);
    if (_decantCleanup === cleanup) _decantCleanup = null;
  };
  window.addEventListener('hashchange', cleanup);
  _decantCleanup = cleanup;

  const st = readDecant(id);
  if (!st) paint('none');
  else if (Date.now() < st.end) startRunning();
  else finish();

  return {
    open() {
      paint('setup');
      box?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    },
    // Minutes left, if a decant is running with 5 or more to go.
    minutesLeft() {
      const d = readDecant(id);
      const m = d ? Math.round((d.end - Date.now()) / 60_000) : null;
      return isDecantMinutes(m) ? m : null;
    },
    // A Play while the decant runs: a decant track loops the decant tracks; a
    // list without any (asked before the timer) loops whole. A bottle track
    // plays as usual. After the end, everything plays as usual.
    onPlay(music, tracks, i) {
      const d = readDecant(id);
      if (!d || Date.now() >= d.end) { decantQueue = null; return false; }
      const decantTracks = tracks.filter((t) => t.phase === DECANT_PHASE);
      if (decantTracks.length) {
        if (tracks[i]?.phase !== DECANT_PHASE) { decantQueue = null; return false; }
        decantQueue = 'decant';
        music.setLoop(true);
        music.playFrom(decantTracks, decantTracks.indexOf(tracks[i]));
        return true;
      }
      decantQueue = 'all';
      music.setLoop(true);
      music.playFrom(tracks, i);
      return true;
    },
    beforeNext() {
      if (!cuePending) return null;
      cuePending = false;
      return speakCue(cue);
    },
  };
}

function wireBottleDetail(root, bottle) {
  // Tap a label photo → fullscreen lightbox.
  $$('img[data-zoom]', root).forEach((img) => {
    img.addEventListener('click', () => openLightbox(img.dataset.zoom));
  });

  // "Music for this bottle": its answer survives the page re-rendering after
  // an edit or coming back (cached per bottle), and its Play buttons use the
  // shared player. Cached right after rendering, so a restored panel never
  // autoplays. Opened from a Pair or Drink now answer, the request carries
  // that ask (history.state, see openBottleFromAnswer).
  const musicEl = $('[data-bottle-music]', root);
  const musicKey = `bottle-music:${bottle.id}`;
  // Ask for this bottle's music; with decantMinutes, music for the decant
  // first (the decant timer). Shared by the button and the timer.
  const musicBtn = $('[data-action="music"]', root);
  const askBottleMusic = async ({ decantMinutes = null } = {}) => {
    if (!musicEl) return;
    if (musicBtn) { musicBtn.disabled = true; musicBtn.textContent = 'Picking music…'; }
    musicEl.innerHTML = `<p class="muted">Asking your sommelier for music${decantMinutes ? ' for the decant' : ''}… (about a minute)</p>`;
    try {
      const response = await requestBottleMusic(bottle, { notes: history.state?.musicNote || null, decantMinutes });
      const html = askMusicHTML(response.payload?.soundtrack);
      if (!musicEl.isConnected) return;
      musicEl.innerHTML = html || '<p class="muted">The sommelier had no music for this one. Try again.</p>';
      if (html) {
        cacheResult(musicKey, musicEl);
        if (decantMinutes) showToast('Music for the decant is ready. Tap Play.');
      }
    } catch (err) {
      if (musicEl.isConnected) musicEl.innerHTML = '';
      showToast(friendlyError(err));
    }
    if (musicBtn) { musicBtn.disabled = false; musicBtn.textContent = '♪ Music for this bottle'; }
  };
  let musicHandle = null;
  const decant = wireDecant(root, bottle, {
    musicEl,
    getMusic: () => musicHandle?.player() || null,
    askMusic: (minutes) => askBottleMusic({ decantMinutes: minutes }),
  });
  if (musicEl) {
    restoreResult(musicKey, musicEl);
    musicHandle = wireResultMusic(musicEl, { onPlay: decant.onPlay, beforeNext: decant.beforeNext });
  }

  // Pour and Undo change only the count, so they update it in place: a full
  // re-render would remove a playing Music player and stop the music.
  const showQuantity = (row) => {
    if (typeof row?.quantity !== 'number') { render(); return; }
    bottle.quantity = row.quantity;
    const qty = $('[data-qty]', root);
    if (qty) qty.textContent = `×${row.quantity}`;
    const pourBtn = $('[data-action="pour"]', root);
    if (pourBtn) pourBtn.disabled = row.quantity <= 0;
  };

  root.addEventListener('click', async (e) => {
    const action = e.target.closest('[data-action]')?.dataset.action;
    if (!action) return;
    if (action === 'music') {
      // During a decant, the music starts with the decant's (for what is left of it).
      await askBottleMusic({ decantMinutes: decant.minutesLeft() });
      return;
    }
    if (action === 'decant') {
      decant.open();
      return;
    }
    if (action === 'pour') {
      try {
        showQuantity(await pourBottle(bottle.id));
        showToast('Poured. Undo?', {
          actionLabel: 'Undo',
          onAction: () => undoPour(bottle.id).then(showQuantity).catch((err) => showToast(friendlyError(err))),
        });
      } catch (err) { showToast(friendlyError(err)); }
      return;
    }
    if (action === 'edit') {
      location.hash = `#/edit/${bottle.id}`;
      return;
    }
    if (action === 'delete') {
      if (!await askConfirm({ title: 'Delete this bottle?' })) return;
      try { await deleteBottle(bottle.id); location.hash = '#/cellar'; }
      catch (err) { showToast(friendlyError(err)); }
      return;
    }
    if (action === 'retry-enrich') {
      autoEnrich(bottle.id);
      return;
    }
    if (action === 'fetch-details' || action === 'refresh-details') {
      const btn = e.target.closest('button');
      const wasLabel = btn.textContent;
      btn.disabled = true; btn.textContent = 'Asking your sommelier…';
      try {
        const response = await requestEnrichment(bottle.id);
        const details = response.extracted?.details || response.extracted || null;
        if (details) {
          await saveEnrichment(bottle.id, details);
          render();
        } else {
          showToast('The sommelier returned no details — try again.');
          btn.disabled = false; btn.textContent = wasLabel;
        }
      } catch (err) { showToast(friendlyError(err)); btn.disabled = false; btn.textContent = wasLabel; }
    }
  });
}

function renderDetailsHTML(d) {
  if (!d || typeof d !== 'object') return '<p class="muted">(no details)</p>';
  const out = [];
  if (d.tasting_notes && typeof d.tasting_notes === 'object') {
    const tn = d.tasting_notes;
    out.push(`<h3>Tasting notes</h3><dl>
      ${tn.aroma  ? `<dt>Aroma</dt><dd>${escapeHtml(tn.aroma)}</dd>`   : ''}
      ${tn.palate ? `<dt>Palate</dt><dd>${escapeHtml(tn.palate)}</dd>` : ''}
      ${tn.finish ? `<dt>Finish</dt><dd>${escapeHtml(tn.finish)}</dd>` : ''}
    </dl>`);
  }
  if (Array.isArray(d.food_pairings) && d.food_pairings.length) {
    out.push(`<h3>Food pairings</h3><ul>${d.food_pairings.map((p) => `<li>${escapeHtml(p)}</li>`).join('')}</ul>`);
  }
  if (d.producer_background) out.push(`<h3>Producer</h3><p>${escapeHtml(d.producer_background)}</p>`);
  if (d.region_context)      out.push(`<h3>Region</h3><p>${escapeHtml(d.region_context)}</p>`);
  if (d.drinking_window_rationale) out.push(`<h3>When to drink</h3><p>${escapeHtml(d.drinking_window_rationale)}</p>`);
  if (d.serving && typeof d.serving === 'object') {
    const bits = [];
    // Always display Fahrenheit. Enrichments before v0.13.9 stored
    // `temp_celsius` (all 34 bottles at the time of the change), so convert
    // those on read rather than rewriting stored rows — a bottle enriched
    // under either schema renders the same way, and no backfill is required.
    const tempF = d.serving.temp_fahrenheit != null
      ? d.serving.temp_fahrenheit
      : (d.serving.temp_celsius != null ? Math.round(d.serving.temp_celsius * 9 / 5 + 32) : null);
    if (tempF != null) bits.push(`Temp: ${tempF}°F`);
    if (d.serving.decant_minutes != null) bits.push(`Decant: ${d.serving.decant_minutes} min`);
    if (d.serving.glass) bits.push(`Glass: ${d.serving.glass}`);
    if (bits.length) out.push(`<h3>Serving</h3><p>${bits.map((s) => escapeHtml(s)).join(' · ')}</p>`);
  }
  return out.join('') || '<p class="muted">(no details)</p>';
}

// ── Auth view ─────────────────────────────────────────────────────
function renderAuth() {
  $('#auth-view').hidden = false;
  $('#app-view').hidden = true;
}
function wireAuth() {
  $('#signin-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    try {
      await signIn(fd.get('email'), fd.get('password'));
      await render();
    } catch (err) {
      $('#auth-error').textContent = err.message;
    }
  });
}

// ── Choice dialog ─────────────────────────────────────────────────
//
// A confirm() replacement for decisions that aren't yes/no. Native confirm
// only offers OK and Cancel, so any third option has to be smuggled into one
// of them — which is how "Cancel = save as a separate bottle" happened.
//
// Resolves with the chosen option's value, or null if dismissed (Escape or
// backdrop). Callers must treat null as "do nothing".
function askChoice({ title, body, options }) {
  return new Promise((resolve) => {
    const prevFocus = document.activeElement;
    const overlay = document.createElement('div');
    overlay.className = 'choice-overlay';
    overlay.innerHTML = `
      <div class="choice-card" role="dialog" aria-modal="true" aria-labelledby="choice-title">
        <h2 id="choice-title">${escapeHtml(title)}</h2>
        ${body ? `<p class="muted">${escapeHtml(body)}</p>` : ''}
        <div class="choice-actions">
          ${options.map((o, i) => `<button type="button" data-choice-idx="${i}"${o.ghost ? ' class="ghost"' : ''}>${escapeHtml(o.label)}</button>`).join('')}
        </div>
      </div>`;

    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      document.removeEventListener('keydown', onKey, true);
      overlay.remove();
      prevFocus?.focus?.();
      resolve(value);
    };

    function onKey(e) {
      if (e.key === 'Escape') { e.preventDefault(); finish(null); return; }
      if (e.key !== 'Tab') return;
      const btns = $$('button', overlay);
      if (!btns.length) return;
      const first = btns[0], last = btns[btns.length - 1];
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    }

    overlay.addEventListener('click', (e) => {
      if (e.target === overlay) { finish(null); return; }   // backdrop
      const btn = e.target.closest('[data-choice-idx]');
      if (btn) finish(options[Number(btn.dataset.choiceIdx)]?.value ?? null);
    });
    document.addEventListener('keydown', onKey, true);
    document.body.appendChild(overlay);
    // Focus the primary option if one is marked, else the first.
    const primaryIdx = Math.max(0, options.findIndex((o) => o.primary));
    $$('button', overlay)[primaryIdx]?.focus();
  });
}

// Style filter chips, shared by the cellar and guest toolbars. They are toggle
// buttons rather than tabs (both markups used to claim role="tablist" without
// any of the behaviour), so the selected one carries aria-pressed. Keeping the
// class and the attribute in one place is what stops them drifting apart again.
function setActiveChip(containerSel, chosen) {
  $$(`${containerSel} .chip`).forEach((c) => {
    const on = c === chosen;
    c.classList.toggle('active', on);
    c.setAttribute('aria-pressed', on ? 'true' : 'false');
  });
}

// ── Screen-reader announcements ───────────────────────────────────
//
// The pour loader is role="status" aria-live="polite", so a screen-reader user
// hears that work started. Nothing said it had finished: the result containers
// are plain divs whose contents get swapped by innerHTML, and the page is
// otherwise silent for the 10-60 seconds the bridge takes. This is the one
// screen in the app where an unannounced update is the entire point of the
// screen.
//
// A one-line summary through a dedicated region, rather than marking the result
// container itself live — a live region wrapped around three wine cards and a
// narrative would read the whole result aloud on every repaint, which is worse
// than saying nothing.
let _liveRegion = null;
function announce(msg) {
  if (!_liveRegion) {
    _liveRegion = document.createElement('div');
    _liveRegion.className = 'sr-only';
    _liveRegion.setAttribute('role', 'status');
    _liveRegion.setAttribute('aria-live', 'polite');
    document.body.appendChild(_liveRegion);
  }
  // An identical string written twice in a row isn't re-announced, and "3 picks"
  // is a plausible thing to get twice. Clear, then set on the next tick.
  _liveRegion.textContent = '';
  setTimeout(() => { _liveRegion.textContent = msg; }, 50);
}

// Announce the result and move focus to it, so the keyboard case lands on the
// new content instead of wherever the submit button used to be.
function announceResult(resultEl, count) {
  announce(count
    ? `Sommelier results ready — ${count} ${count === 1 ? 'pick' : 'picks'}.`
    : 'Sommelier finished, but returned no picks.');
  if (!resultEl) return;
  resultEl.setAttribute('tabindex', '-1');
  resultEl.focus({ preventScroll: true });
}

// Yes/no on top of askChoice, for the destructive actions that genuinely are
// yes/no. Native confirm() answers those correctly, but it's a second dialog
// system for one job: unstyled, outside the focus trap, and prefixed with the
// origin string when the app runs standalone from the home screen.
//
// Cancel is marked primary so it takes initial focus — `primary` only drives
// focus here, `ghost` drives appearance, so the destructive button still reads
// as the main action while Enter-on-open backs out. Resolves false on dismiss,
// which is what every caller wants from a delete confirmation.
async function askConfirm({ title, body, confirmLabel = 'Delete' }) {
  const choice = await askChoice({
    title,
    body,
    options: [
      { value: 'yes', label: confirmLabel },
      { value: null, label: 'Cancel', ghost: true, primary: true },
    ],
  });
  return choice === 'yes';
}

// ── Lightbox (tap photo → fullscreen) ─────────────────────────────
function openLightbox(src) {
  const overlay = document.createElement('div');
  overlay.className = 'lightbox';
  overlay.innerHTML = `<img src="${escapeAttr(src)}" alt="" />`;
  const close = () => overlay.remove();
  overlay.addEventListener('click', close);
  document.addEventListener('keydown', function onKey(e) {
    if (e.key === 'Escape') { close(); document.removeEventListener('keydown', onKey); }
  });
  document.body.appendChild(overlay);
}

// ── Toast ─────────────────────────────────────────────────────────
let toastTimer = null;
function showToast(msg, { actionLabel, onAction } = {}) {
  const t = $('#toast');
  t.innerHTML = `<span>${escapeHtml(msg)}</span>${actionLabel ? `<button id="toast-action">${escapeHtml(actionLabel)}</button>` : ''}`;
  t.hidden = false;
  if (actionLabel) $('#toast-action').addEventListener('click', () => { onAction?.(); t.hidden = true; });
  clearTimeout(toastTimer);
  // A toast carrying an action is a decision, not a notification — five
  // seconds isn't long enough to notice an accidental pour and undo it.
  toastTimer = setTimeout(() => { t.hidden = true; }, actionLabel ? 12000 : 5000);
}

// ── Helpers ───────────────────────────────────────────────────────
function numOrNull(v) {
  if (v === '' || v == null) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}
// XSS rule for this file: any string interpolated into an innerHTML
// template that originates from the DB, an Error message, an upstream
// API, or user input MUST go through escapeHtml (text content) or
// escapeAttr (attribute value). Internal constants and verified-safe
// values (UUIDs, integers, fixed enum strings) can be interpolated
// directly. Markdown-shaped narrative fields go through markdownLite,
// which escapes first and then applies a small allowlist of inline tags.
function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
}
function escapeAttr(s) { return escapeHtml(s); }

// ── Bootstrap ─────────────────────────────────────────────────────
{
  // Expose version in the topbar so we can eyeball whether the SW has
  // swapped to a new build yet.
  const versionEl = document.getElementById('app-version');
  if (versionEl && self.CELLAR_VERSION) versionEl.textContent = `v${self.CELLAR_VERSION}`;
}
mountVoicePicker();
window.addEventListener('hashchange', () => render());
onAuthChange((session) => setTimeout(() => render(session), 0));
wireAuth();

// Optional local-dev config override. config.local.js is gitignored and
// 404s in production — we load it via a script tag injected from JS so
// the index.html stays free of inline event handlers (CSP-friendly).
function loadOptionalLocalConfig() {
  return new Promise((resolve) => {
    const s = document.createElement('script');
    s.src = 'config.local.js';
    s.onload = () => resolve();
    s.onerror = () => resolve(); // 404 is the expected case in prod
    document.head.appendChild(s);
  });
}
await loadOptionalLocalConfig();
render();

if ('serviceWorker' in navigator) {
  window.addEventListener('load', async () => {
    try {
      // updateViaCache:'none' makes the browser bypass HTTP cache for sw.js
      // AND its importScripts (i.e. version.js) on every update check.
      // Without it (default 'imports'), version.js is read from HTTP cache
      // and the SW update check sees no change — users had to clear
      // browsing data to pick up new builds.
      const reg = await navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' });

      // Reload as soon as the new SW takes control (after the user taps
      // "Reload" in the banner, which posts skipWaiting). hadController
      // guards against firing on the very first SW install when there
      // was no prior controller.
      let hadController = !!navigator.serviceWorker.controller;
      navigator.serviceWorker.addEventListener('controllerchange', () => {
        if (!hadController) { hadController = true; return; }
        window.location.reload();
      });

      // If a SW was already waiting when this page loaded (e.g. page was
      // closed before user tapped Reload last time), show the banner now.
      if (reg.waiting && navigator.serviceWorker.controller) {
        showUpdateBanner(reg.waiting);
      }
      reg.addEventListener('updatefound', () => {
        const sw = reg.installing;
        if (!sw) return;
        sw.addEventListener('statechange', () => {
          // 'installed' + an existing controller = a new build is ready
          // and waiting. (Without an existing controller, this is the
          // very first install; nothing to update.)
          if (sw.state === 'installed' && navigator.serviceWorker.controller) {
            showUpdateBanner(sw);
          }
        });
      });

      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') reg.update().catch(() => {});
      });
      setInterval(() => reg.update().catch(() => {}), 30 * 60 * 1000);
    } catch (e) {
      console.warn('[cellar27] SW register failed:', e);
    }
  });
}

function showUpdateBanner(waitingWorker) {
  if (document.getElementById('update-banner')) return; // already visible
  const bar = document.createElement('div');
  bar.id = 'update-banner';
  bar.innerHTML = `
    <span>New version ready</span>
    <button type="button" id="update-banner-reload">Reload</button>
    <button type="button" id="update-banner-dismiss" class="ghost" aria-label="Dismiss">✕</button>
  `;
  document.body.appendChild(bar);
  bar.querySelector('#update-banner-reload').addEventListener('click', () => {
    bar.querySelector('#update-banner-reload').textContent = 'Updating…';
    waitingWorker.postMessage('skipWaiting');
    // controllerchange handler above triggers the reload once SW activates
  });
  bar.querySelector('#update-banner-dismiss').addEventListener('click', () => bar.remove());
}
