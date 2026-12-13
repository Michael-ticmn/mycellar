import { createRequest, waitForResponse } from './pairing-bus.js';

// includeMusic: the form's "Include music" box. The watcher adds a soundtrack
// (and YouTube lookups) only when it is true.
export async function requestPairing({ dish, guests, occasion, constraints, includeMusic = false }) {
  const req = await createRequest({
    requestType: 'pairing',
    context: { dish, guests, occasion, constraints, include_music: !!includeMusic },
  });
  return { request: req, response: await waitForResponse(req.id) };
}

export async function requestFlight({ theme, guests, length, food, notes, includeMusic = false }) {
  const req = await createRequest({
    requestType: 'flight',
    context: {
      theme,
      guests,
      length,
      food:  food  || null,
      notes: notes || null,
      include_music: !!includeMusic,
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

// "Music for this bottle" (bottle page): music only, for a bottle the owner has
// already chosen. Sent as drink_now with kind 'music' (watcher render.js,
// isMusicOnly), so it needs no new request type. Resolves to the response row;
// the soundtrack is at payload.soundtrack.
export async function requestBottleMusic(bottle) {
  const pick = (k) => bottle?.[k] ?? null;
  const req = await createRequest({
    requestType: 'drink_now',
    includeCellar: false,
    context: {
      kind: 'music',
      include_music: true,
      bottle: {
        producer: pick('producer'), wine_name: pick('wine_name'), varietal: pick('varietal'),
        vintage: pick('vintage'), region: pick('region'), country: pick('country'),
        style: pick('style'), sweetness: pick('sweetness'), body: pick('body'),
      },
    },
  });
  return waitForResponse(req.id);
}

export async function requestDrinkNow({ notes, includeMusic = false }) {
  const req = await createRequest({
    requestType: 'drink_now',
    context: { notes: notes || null, include_music: !!includeMusic },
  });
  return { request: req, response: await waitForResponse(req.id) };
}
