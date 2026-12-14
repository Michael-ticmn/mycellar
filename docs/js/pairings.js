import { createRequest, waitForResponse } from './pairing-bus.js';

// No music on these asks: it is added afterwards, on the answer kept, with
// "Add music" (requestMusic below). Re-asking would otherwise pay for music
// every time, in tokens and in YouTube lookups.
export async function requestPairing({ dish, guests, occasion, constraints }) {
  const req = await createRequest({
    requestType: 'pairing',
    context: { dish, guests, occasion, constraints },
  });
  return { request: req, response: await waitForResponse(req.id) };
}

export async function requestFlight({ theme, guests, length, food, notes }) {
  const req = await createRequest({
    requestType: 'flight',
    context: {
      theme,
      guests,
      length,
      food:  food  || null,
      notes: notes || null,
    },
  });
  return { request: req, response: await waitForResponse(req.id) };
}

// Ask the sommelier for 1–2 wines NOT in the cellar that would expand
// flight-building potential. Recommendations array stays empty (those
// picks aren't owned); the actual suggestions live in the narrative.
export async function requestFlightExtras({ themeHint }) {
  const req = await createRequest({
    requestType: 'flight',
    context: { kind: 'extras', theme_hint: themeHint || null },
  });
  return { request: req, response: await waitForResponse(req.id) };
}

// Music only, for wine the owner has already chosen: "Add music" on an ask's
// answer or a saved plan, and "Music for this bottle". Sent as drink_now with
// kind 'music' (watcher render.js, isMusicOnly), so it needs no new request
// type and counts against the same limits.
//   about: 'bottle' (one bottle), 'ask' (an answer's picks) or 'plan' (a saved
//          plan's pours in serve order; its music comes in phases that follow
//          the courses).
// Capped here so the context stays under pairing_requests' 4096-byte limit
// (0002_lockdown). Resolves to the response row; the soundtrack is at
// payload.soundtrack.
//   date:  a plan's occasion_date (YYYY-MM-DD). The watcher takes the season
//          from it, and ignores today's time and weather when it isn't today.
// `decant_minutes` (bottle music only): the bottle is decanting for that
// long, so the answer opens with instrumental tracks for the wait, each with
// phase DECANT_PHASE (watcher/src/render.js uses the same label).
export const DECANT_PHASE = 'While it breathes';
export const isDecantMinutes = (m) => Number.isInteger(m) && m >= 5 && m <= 240;

export async function requestMusic({ about, bottle = null, pours = [], food = [], title = null, theme = null, notes = null, date = null, decant_minutes = null }) {
  const cap = (s, n) => (s == null ? null : (String(s).trim().slice(0, n) || null));
  const req = await createRequest({
    requestType: 'drink_now',
    includeCellar: false,
    context: {
      kind: 'music',
      include_music: true,
      about,
      bottle,
      pours: (pours || []).map((p) => cap(p, 140)).filter(Boolean).slice(0, 10),
      food:  (food  || []).map((f) => cap(f, 80)).filter(Boolean).slice(0, 8),
      title: cap(title, 120),
      theme: cap(theme, 80),
      notes: cap(notes, 300),
      date:  /^\d{4}-\d{2}-\d{2}$/.test(String(date || '')) ? date : null,
      decant_minutes: about === 'bottle' && isDecantMinutes(decant_minutes) ? decant_minutes : null,
    },
  });
  return waitForResponse(req.id);
}

// "Music for this bottle" (bottle page).
// `notes`: the ask the bottle was picked for (Pair or Drink now), when the
// bottle page was opened from that answer. `decantMinutes`: started from the
// decant timer (see requestMusic).
export async function requestBottleMusic(bottle, { notes = null, decantMinutes = null } = {}) {
  const pick = (k) => bottle?.[k] ?? null;
  return requestMusic({
    about: 'bottle',
    bottle: {
      producer: pick('producer'), wine_name: pick('wine_name'), varietal: pick('varietal'),
      vintage: pick('vintage'), region: pick('region'), country: pick('country'),
      style: pick('style'), sweetness: pick('sweetness'), body: pick('body'),
    },
    notes,
    decant_minutes: decantMinutes,
  });
}

export async function requestDrinkNow({ notes }) {
  const req = await createRequest({
    requestType: 'drink_now',
    context: { notes: notes || null },
  });
  return { request: req, response: await waitForResponse(req.id) };
}
