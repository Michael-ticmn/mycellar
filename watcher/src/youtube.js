// YouTube video ids for a soundtrack (a plan's, a bottle's or an answer's), so
// the app can play a track itself instead of opening a search.
//
// The model only ever NAMES artists and titles (render.js: "NAMES ONLY, never
// links") because it has no network and any id it wrote would be invented.
// This module looks each name up with the YouTube Data API's search.list and
// keeps the top embeddable video, so every id stored comes from YouTube.
//
// Disabled silently when YOUTUBE_API_KEY isn't set: suggestions keep their
// names and the app falls back to its search links. Any failure (network,
// timeout, quota, no match) leaves that one suggestion without an id. It never
// throws, and never blocks or fails the request.
//
// Quota: search.list costs 100 units of the default 10,000 a day, so about 100
// lookups a day. Music comes only from a music-only request the host taps for
// ("Add music", "Music for this bottle"), never with every ask or re-ask. A
// plan's has 3 or 4 tracks for each of 2 or 3 phases (12 at most, so 1,200
// units); a bottle's or an answer's has 3 or 4.

const ts = () => new Date().toISOString();
const log = (...a) => console.log(ts(), '[youtube]', ...a);

const API = 'https://www.googleapis.com/youtube/v3/search';
const TIMEOUT_MS = 5000;
const MAX_SUGGESTIONS = 12;
const ID_RE = /^[A-Za-z0-9_-]{11}$/;

export const isYouTubeId = (s) => typeof s === 'string' && ID_RE.test(s);

// "Artist Title", whitespace collapsed, capped. Model text, so it only ever goes
// out URL-encoded as a search query.
export function searchQuery(s) {
  const part = (v) => (typeof v === 'string' ? v : '');
  return `${part(s?.artist)} ${part(s?.title)}`.replace(/\s+/g, ' ').trim().slice(0, 200);
}

// One search.list call. Returns { id } or { reason }. The key is in the URL, so
// the URL is never logged.
async function lookup(q, key, fetchImpl) {
  const url = `${API}?part=id&type=video&videoEmbeddable=true&maxResults=1&safeSearch=moderate`
    + `&fields=items(id(videoId))&q=${encodeURIComponent(q)}&key=${encodeURIComponent(key)}`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const res = await fetchImpl(url, { signal: ctrl.signal });
    if (!res.ok) {
      let reason = `HTTP ${res.status}`;
      try {
        const body = await res.json();
        const r = body?.error?.errors?.[0]?.reason;
        if (typeof r === 'string') reason += ` ${r}`;
      } catch { /* non-JSON error body */ }
      return { reason };
    }
    const body = await res.json();
    const id = body?.items?.[0]?.id?.videoId;
    return isYouTubeId(id) ? { id } : { reason: 'no embeddable match' };
  } catch (e) {
    return { reason: e?.name === 'AbortError' ? 'timeout' : 'network error' };
  } finally {
    clearTimeout(timer);
  }
}

// Adds youtube_id to each suggestion that has a match, in place. Lookups run in
// parallel. A quota or key failure on one is reported once in the log line.
export async function attachYouTubeIds(soundtrack, {
  key = process.env.YOUTUBE_API_KEY || '',
  fetchImpl = fetch,
} = {}) {
  const list = Array.isArray(soundtrack?.suggestions) ? soundtrack.suggestions : [];
  // Never trust an id the model wrote, even though it was told not to.
  for (const s of list) if (s && typeof s === 'object') delete s.youtube_id;
  if (!key) return { looked: 0, found: 0 };

  const targets = list
    .filter((s) => s && typeof s === 'object' && searchQuery(s))
    .slice(0, MAX_SUGGESTIONS);
  const results = await Promise.all(targets.map((s) => lookup(searchQuery(s), key, fetchImpl)));
  let found = 0;
  const reasons = new Set();
  results.forEach((r, i) => {
    if (r.id) { targets[i].youtube_id = r.id; found++; }
    else reasons.add(r.reason);
  });
  if (reasons.size) log(`no id for ${targets.length - found} of ${targets.length}: ${[...reasons].join(', ')}`);
  return { looked: targets.length, found };
}
