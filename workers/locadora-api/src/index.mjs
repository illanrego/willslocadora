import { watchIdentity, createWatchLinkService, WATCH_TTL, WATCH_FAILURE_TTL } from './watch-links.mjs';

const TMDB_ROOT = 'https://api.themoviedb.org/3';
const TMDB_IMAGE_HOST = 'image.tmdb.org';
const CATALOGUE_POLICY_KEY = 'catalogue-policy-v1';
const MAX_TITLES = 40;
// Person search returns a short, fixed list — it feeds a pick-one dialog, not a browsable shelf.
const SEARCH_PEOPLE_MAX = 8;
// A merged (type=all) stand is movie-first: the movie block takes up to MERGED_MOVIE_CAP titles from
// two discover pages, then up to MERGED_SERIES_CAP series follow it. Series are strictly an overflow
// block after the movies, never interleaved with them.
const MERGED_MOVIE_CAP = 30;
const MERGED_SERIES_CAP = 10;
// Part of every edge cache key: bump it when a response shape or ordering changes, so a deploy
// stops serving the previous behaviour from cache instead of waiting out the TTL (a day for most
// endpoints).
const CACHE_SCHEMA = 4;
const LOCALES = new Set(['pt-BR', 'en-US']);
// Departments surfaced as credit-stand roles. Kept in sync with the frozen contract.
const CREDIT_DEPARTMENTS = new Set(['Acting', 'Directing', 'Writing', 'Camera', 'Editing', 'Visual Effects', 'Sound', 'Art', 'Production', 'Music', 'Costume & Make-Up', 'Lighting']);
const WRITER_JOBS = Object.freeze(['Writer', 'Screenplay', 'Story', 'Teleplay']);
const SELF_CHARACTERS = new Set(['Self', 'Himself', 'Herself']);
// Shelf/credit-stand ordering. `relevance` is the historical default and must stay byte-for-byte.
const SORT_VALUES = new Set(['relevance', 'year', 'rating']);
// A rating sort on discover needs a vote-count floor, otherwise a 10.0 from a handful of votes
// wins every aisle. 200 matches the "well-voted" threshold and still leaves room in a 40-title shelf.
const RATING_VOTE_FLOOR = 200;

const PROVIDERS = Object.freeze([
  ['netflix', 8, 'Netflix', 'Netflix', '/images/providers/netflix.svg'],
  ['prime-video', 119, 'Amazon Prime Video', 'Prime Video', '/images/providers/prime-video.svg'],
  ['max', 1899, 'HBO Max', 'Max', '/images/providers/hbo-max.svg'],
  ['disney-plus', 337, 'Disney Plus', 'Disney+', '/images/providers/disney-plus.svg'],
  ['globoplay', 307, 'Globoplay', 'Globoplay', '/images/providers/globoplay.svg'],
  ['paramount-plus', 531, 'Paramount Plus', 'Paramount+', '/images/providers/paramount-plus.svg'],
  ['apple-tv-plus', 350, 'Apple TV Plus', 'Apple TV+', '/images/providers/apple-tv-plus.svg'],
  ['mubi', 11, 'MUBI', 'MUBI', '/images/providers/mubi.svg'],
  ['crunchyroll', 283, 'Crunchyroll', 'Crunchyroll', '/images/providers/crunchyroll.svg'],
].map(([id, tmdbProviderId, canonicalName, displayName, logoPath]) => Object.freeze({ id, tmdbProviderId, canonicalName, displayName, logoPath })));
const PROVIDERS_BY_ID = new Map(PROVIDERS.map((provider) => [provider.id, provider]));

const MOVIE_GENRES = Object.freeze({
  Action: 28, Adventure: 12, Animation: 16, Comedy: 35, Crime: 80, Documentary: 99, Drama: 18,
  Family: 10751, Fantasy: 14, Horror: 27, Mystery: 9648, Romance: 10749, 'Sci-Fi': 878, Thriller: 53,
});
const TV_GENRES = Object.freeze({
  Action: 10759, Adventure: 10759, Animation: 16, Comedy: 35, Crime: 80, Documentary: 99, Drama: 18,
  Family: 10751, Fantasy: 10765, Horror: 9648, Mystery: 9648, Romance: 10766, 'Sci-Fi': 10765, Thriller: 9648,
});
const TV_GENRE_NAMES = Object.freeze({ 16: 'Animation', 18: 'Drama', 35: 'Comedy', 80: 'Crime', 99: 'Documentary', 9648: 'Mystery', 10751: 'Family', 10759: 'Action', 10765: 'Sci-Fi', 10766: 'Romance' });

function json(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'x-content-type-options': 'nosniff', ...headers } });
}

function cacheKey(url, parameters = []) {
  const key = new URL(url.pathname, url.origin);
  for (const name of parameters) {
    for (const value of url.searchParams.getAll(name).sort()) key.searchParams.append(name, value);
  }
  if (url.searchParams.has('_policy')) key.searchParams.set('_policy', url.searchParams.get('_policy'));
  key.searchParams.set('_schema', String(CACHE_SCHEMA));
  return new Request(key, { method: 'GET' });
}

function browserAndEdgeCache(browserSeconds, edgeSeconds, staleSeconds = edgeSeconds) {
  return `public, max-age=${browserSeconds}, s-maxage=${edgeSeconds}, stale-if-error=${staleSeconds}`;
}

function applyPublicHeaders(response, policy, cacheStatus) {
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(policy.headers)) headers.set(name, value);
  if (cacheStatus) headers.set('x-locadora-cache', cacheStatus);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

async function edgeCached(url, parameters, policy, ctx, load) {
  const edge = globalThis.caches?.default;
  const key = cacheKey(url, parameters);
  const cached = await edge?.match(key);
  if (cached) return applyPublicHeaders(cached, policy, 'HIT');
  const fresh = await load();
  if (fresh.ok && edge && ctx?.waitUntil) ctx.waitUntil(edge.put(key, fresh.clone()));
  return applyPublicHeaders(fresh, policy, edge ? 'MISS' : null);
}

async function readCataloguePolicy(env) {
  if (!env.CATALOGUE_POLICY || typeof env.CATALOGUE_POLICY.get !== 'function') return { version: 0, blocked: new Set() };
  let value;
  try { value = await env.CATALOGUE_POLICY.get(CATALOGUE_POLICY_KEY, 'json'); }
  catch (error) { console.error('catalogue policy read failed', error?.message || 'unknown KV error'); throw new Error('Catalogue policy unavailable'); }
  if (!value) { console.error('catalogue policy snapshot missing from KV'); throw new Error('Catalogue policy unavailable'); }
  if (!Number.isInteger(Number(value.version)) || Number(value.version) < 0 || !Array.isArray(value.activeKeys)) { console.error('catalogue policy snapshot has an invalid shape'); throw new Error('Catalogue policy unavailable'); }
  const activeKeys = value.activeKeys.filter((key) => /^(movie|series):[1-9][0-9]*$/.test(key));
  return { version: Number(value.version), blocked: new Set(activeKeys) };
}

function isBlocked(cataloguePolicy, type, tmdbId) {
  return cataloguePolicy.blocked.has(`${type}:${tmdbId}`);
}

function allowedOrigins(env) {
  return new Set(String(env.ALLOWED_ORIGINS || '').split(',').map((origin) => origin.trim()).filter(Boolean));
}

function cors(request, env) {
  const origin = request.headers.get('origin');
  if (!origin) return { ok: true, headers: {} };
  if (!allowedOrigins(env).has(origin)) return { ok: false, headers: {} };
  return { ok: true, headers: { 'access-control-allow-origin': origin, vary: 'origin' } };
}

function validShelf(url) {
  const year = Number(url.searchParams.get('year'));
  const genre = url.searchParams.get('genre') || '';
  const genres = genre.split(',').map((value) => value.trim()).filter(Boolean);
  const requestedType = url.searchParams.get('type');
  const type = requestedType === 'series' ? 'series' : requestedType === 'all' ? 'all' : 'movie';
  const stand = Number(url.searchParams.get('stand') || 0);
  const requested = url.searchParams.get('providers') ?? url.searchParams.get('provider') ?? '';
  const providers = [...new Set(requested.split(',').map((id) => id.trim()).filter((id) => PROVIDERS_BY_ID.has(id)))].sort();
  const ignoreStoreYear = url.searchParams.get('ignoreStoreYear') === 'true';
  const sort = url.searchParams.get('sort') || 'relevance';
  if (!SORT_VALUES.has(sort) || !Number.isInteger(year) || year < 1920 || year > 2026 || !genres.length || genres.length > 3 || genres.some((value) => value.length > 20) || !Number.isInteger(stand) || stand < 0 || stand > 20 || (requested && !providers.length) || (ignoreStoreYear && !providers.length)) return null;
  return { year, genre, genres, type, stand, providers, ignoreStoreYear, sort };
}

// Maps the public `sort` value to a TMDB discover `sort_by`. `year` follows the type-specific
// release-date key; `rating` is paired with RATING_VOTE_FLOOR at the call site.
function shelfSortBy(sort, tmdbType) {
  if (sort === 'year') return tmdbType === 'tv' ? 'first_air_date.desc' : 'primary_release_date.desc';
  if (sort === 'rating') return 'vote_average.desc';
  return 'popularity.desc';
}

function imageUrl(path, size) {
  return typeof path === 'string' && path.startsWith('/') ? `https://${TMDB_IMAGE_HOST}/t/p/${size}${path}` : '';
}

function yearFromDate(value) {
  const year = Number(String(value || '').slice(0, 4));
  return Number.isInteger(year) ? year : null;
}

function runtimeMinutes(type, title) {
  if (type !== 'movie') return null;
  const runtime = Number(title?.runtime);
  return Number.isSafeInteger(runtime) && runtime > 0 ? runtime : null;
}

async function mapWithConcurrency(items, mapper, limit = 4) {
  const values = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      values[index] = await mapper(items[index]);
    }
  }));
  return values;
}

function genreName(tmdbType, genreId) {
  return tmdbType === 'tv' ? TV_GENRE_NAMES[genreId] : Object.keys(MOVIE_GENRES).find((name) => MOVIE_GENRES[name] === genreId);
}

function normalizedCreditType(mediaType) {
  return mediaType === 'tv' ? 'series' : 'movie';
}

function isSelfCharacter(character) {
  const value = String(character || '').trim();
  return SELF_CHARACTERS.has(value) || value.startsWith('Self ') || value.startsWith('Self-');
}

function brFlatrate(details) {
  const source = details?.['watch/providers'] ?? details;
  const br = source?.results?.BR || {};
  return { link: typeof br.link === 'string' ? br.link : '', flatrate: Array.isArray(br.flatrate) ? br.flatrate : [] };
}

// Roles are derived from combined_credits: cast entries carry no TMDB department/job,
// so they are normalized to Acting/Acting; crew entries keep their real department/job.
function buildRoles(cast, crew) {
  const counts = new Map();
  const add = (department, job) => {
    if (!CREDIT_DEPARTMENTS.has(department)) return;
    const key = `${department}\u0000${job}`;
    const entry = counts.get(key) || { department, job, count: 0 };
    entry.count += 1;
    counts.set(key, entry);
  };
  for (const item of Array.isArray(cast) ? cast : []) add('Acting', 'Acting');
  for (const item of Array.isArray(crew) ? crew : []) add(item.department, item.job || '');
  return [...counts.values()].sort((a, b) => b.count - a.count
    || (a.department < b.department ? -1 : a.department > b.department ? 1 : 0)
    || (a.job < b.job ? -1 : a.job > b.job ? 1 : 0));
}

// `known_for_department` is free-form on TMDB. Map it into the credit-stand allowlist so a client
// can call /v1/credit-stand directly with the department a person-search hit returns; anything the
// allowlist does not know (empty, "Camera and Electrical", ...) falls back to Acting.
function creditDepartment(department) {
  const value = String(department || '');
  return CREDIT_DEPARTMENTS.has(value) ? value : 'Acting';
}

function buildPersonProfile(data, id) {
  return {
    id: String(id),
    name: data?.name || 'Untitled',
    profile: imageUrl(data?.profile_path, 'w185'),
    knownFor: data?.known_for_department || '',
    roles: buildRoles(data?.combined_credits?.cast, data?.combined_credits?.crew),
  };
}

// Additive credits block for /v1/title: keeps the legacy name arrays untouched.
function buildTitleCredits(credits = {}) {
  const crew = Array.isArray(credits.crew) ? credits.crew : [];
  const cast = Array.isArray(credits.cast) ? credits.cast : [];
  const uniqueById = (items) => [...new Map(items.map((person) => [String(person.id), { id: String(person.id), name: person.name || '' }])).values()];
  const directors = uniqueById(crew.filter((person) => person.job === 'Director'));
  const writers = uniqueById(crew.filter((person) => WRITER_JOBS.includes(person.job)));
  const castTop = cast.slice(0, 10).map((person) => ({ id: String(person.id), name: person.name || '', character: person.character || '' }));
  const people = [];
  const seen = new Set();
  for (const person of crew) {
    if (!CREDIT_DEPARTMENTS.has(person.department)) continue;
    const key = `${person.id}:${person.job || ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    people.push({ id: String(person.id), name: person.name || '', department: person.department, job: person.job || '' });
    if (people.length >= 24) break;
  }
  return { director: directors, writer: writers, cast: castTop, crew: people };
}

function creditEntries(data, { department, job, type }) {
  const cast = Array.isArray(data?.cast) ? data.cast : [];
  const crew = Array.isArray(data?.crew) ? data.crew : [];
  const entries = [];
  if (department === 'Acting') {
    for (const item of cast) if (!isSelfCharacter(item.character)) entries.push({ item, department: 'Acting', job: 'Acting' });
  } else {
    for (const item of crew) {
      if (item.department !== department) continue;
      if (job && item.job !== job) continue;
      entries.push({ item, department: item.department, job: item.job || '' });
    }
  }
  // Undated credits are announced or rumoured projects (TMDB leaves the date empty): they are not
  // rentable tapes, so they never enter the filmography, its total or the candidate window.
  return entries.filter((entry) => Boolean(yearFromDate(entry.item.release_date || entry.item.first_air_date))
    && (type === 'all' || normalizedCreditType(entry.item.media_type) === type));
}

function dedupeCredits(entries) {
  const byKey = new Map();
  for (const entry of entries) {
    const key = `${normalizedCreditType(entry.item.media_type)}:${entry.item.id}`;
    const current = byKey.get(key);
    if (!current || (Number(entry.item.vote_count) || 0) > (Number(current.item.vote_count) || 0)) byKey.set(key, entry);
  }
  return [...byKey.values()];
}

function creditDate(item) {
  return String(item.release_date || item.first_air_date || '');
}

// Reorders the filmography for a credit stand. `relevance` keeps today's exact comparator
// (vote_count desc, popularity desc, release date desc, id asc); `year` and `rating` add their own
// primary key but always end on id asc so the total order — and therefore paging — stays monotone.
function sortCredits(entries, sort = 'relevance') {
  return [...entries].sort((a, b) => {
    if (sort === 'year') {
      const dateA = creditDate(a.item);
      const dateB = creditDate(b.item);
      if (dateA !== dateB) return dateA < dateB ? 1 : -1;
      const votes = (Number(b.item.vote_count) || 0) - (Number(a.item.vote_count) || 0);
      if (votes) return votes;
      const popularity = (Number(b.item.popularity) || 0) - (Number(a.item.popularity) || 0);
      if (popularity) return popularity;
      return (Number(a.item.id) || 0) - (Number(b.item.id) || 0);
    }
    if (sort === 'rating') {
      const rating = (Number(b.item.vote_average) || 0) - (Number(a.item.vote_average) || 0);
      if (rating) return rating;
      const votes = (Number(b.item.vote_count) || 0) - (Number(a.item.vote_count) || 0);
      if (votes) return votes;
      const popularity = (Number(b.item.popularity) || 0) - (Number(a.item.popularity) || 0);
      if (popularity) return popularity;
      return (Number(a.item.id) || 0) - (Number(b.item.id) || 0);
    }
    const votes = (Number(b.item.vote_count) || 0) - (Number(a.item.vote_count) || 0);
    if (votes) return votes;
    const popularity = (Number(b.item.popularity) || 0) - (Number(a.item.popularity) || 0);
    if (popularity) return popularity;
    const dateA = creditDate(a.item);
    const dateB = creditDate(b.item);
    if (dateA !== dateB) return dateA < dateB ? 1 : -1;
    return (Number(a.item.id) || 0) - (Number(b.item.id) || 0);
  });
}

// combined_credits is cached at the edge per person/locale for 7 days and shared by
// /v1/person and /v1/credit-stand.
async function personCredits(id, locale, env, fetchImpl, ctx) {
  const edge = globalThis.caches?.default;
  const key = new Request(`https://locadora.internal/v1/person-credits?id=${encodeURIComponent(id)}&locale=${encodeURIComponent(locale)}`);
  const cached = await edge?.match(key);
  if (cached) { try { return await cached.json(); } catch { /* fall through to upstream */ } }
  const tmdb = createTmdb(env, fetchImpl);
  const data = await tmdb.request(`/person/${id}?append_to_response=combined_credits`, locale);
  if (edge && ctx?.waitUntil) ctx.waitUntil(edge.put(key, new Response(JSON.stringify(data), { headers: { 'content-type': 'application/json', 'cache-control': 'public, max-age=604800' } })));
  return data;
}

// Single cached BR-flatrate helper shared by titleMeta() (extraction) and creditStand() (lookup).
async function brAvailability(tmdbType, tmdbId, env, fetchImpl, ctx, cataloguePolicy) {
  const edge = globalThis.caches?.default;
  const key = new Request(`https://locadora.internal/v1/br-availability?type=${tmdbType}&id=${tmdbId}&_policy=${Number(cataloguePolicy?.version) || 0}`);
  const cached = await edge?.match(key);
  if (cached) { try { return await cached.json(); } catch { /* fall through to upstream */ } }
  const tmdb = createTmdb(env, fetchImpl);
  const result = brFlatrate(await tmdb.request(`/${tmdbType}/${tmdbId}/watch/providers`));
  if (edge && ctx?.waitUntil) ctx.waitUntil(edge.put(key, new Response(JSON.stringify(result), { headers: { 'content-type': 'application/json', 'cache-control': 'public, max-age=604800' } })));
  return result;
}

async function person({ id, locale }, env, fetchImpl, ctx) {
  const data = await personCredits(id, locale, env, fetchImpl, ctx);
  return buildPersonProfile(data, id);
}

async function creditStand(filters, env, fetchImpl, cataloguePolicy, ctx) {
  const { person: personId, department, job, type, year, ignoreStoreYear, providers, stand, locale, sort } = filters;
  const data = await personCredits(personId, locale, env, fetchImpl, ctx);
  const profile = buildPersonProfile(data, personId);
  const deduped = dedupeCredits(creditEntries(data?.combined_credits || {}, { department, job, type }));
  const total = deduped.length;
  // Reorder the whole filmography BEFORE the candidate window is sliced so every stand page reads
  // from the same monotone order and paging never repeats or skips a title.
  let ordered = sortCredits(deduped, sort);
  // Movies are the priority of a credit stand too: group the two media types (movies first) instead
  // of leaving them interleaved, each group keeping the requested sort internally. A single-type
  // stand holds one media type, so this leaves type=movie / type=series byte-identical.
  ordered = [...ordered.filter((entry) => normalizedCreditType(entry.item.media_type) === 'movie'),
    ...ordered.filter((entry) => normalizedCreditType(entry.item.media_type) === 'series')];
  if (!ignoreStoreYear) {
    const span = providers.length ? 19 : 4;
    ordered = ordered.filter((entry) => {
      const titleYear = yearFromDate(entry.item.release_date || entry.item.first_air_date);
      return Number.isInteger(titleYear) && titleYear >= year - span && titleYear <= year;
    });
  }
  const tmdb = createTmdb(env, fetchImpl);
  const hydrate = async (entry) => {
    const item = entry.item;
    const titleType = normalizedCreditType(item.media_type);
    const tmdbType = titleType === 'series' ? 'tv' : 'movie';
    if (isBlocked(cataloguePolicy, titleType, item.id)) return null;
    // Availability first: a rejected candidate costs one lookup instead of two, which keeps a
    // provider-filtered stand inside the Workers subrequest budget.
    let availability = { link: '', providers: [], subscriptionProviders: [] };
    if (providers.length) {
      const br = await brAvailability(tmdbType, item.id, env, fetchImpl, ctx, cataloguePolicy);
      const flatrateIds = new Set((br.flatrate || []).map((provider) => provider.provider_id));
      const matching = providers.filter((id) => flatrateIds.has(PROVIDERS_BY_ID.get(id).tmdbProviderId));
      if (!matching.length) return null;
      const names = matching.map((id) => PROVIDERS_BY_ID.get(id).canonicalName);
      availability = { link: br.link || '', providers: names, subscriptionProviders: names };
    }
    let imdbId = '';
    try { imdbId = (await tmdb.request(`/${tmdbType}/${item.id}/external_ids`, locale)).imdb_id || ''; } catch { imdbId = ''; }
    if (!/^tt\d+$/.test(imdbId)) return null;
    return {
      id: `tmdb:${item.id}`, imdbId, type: titleType, name: item.title || item.name || 'Untitled',
      year: yearFromDate(item.release_date || item.first_air_date), poster: imageUrl(item.poster_path, 'w500'),
      background: imageUrl(item.backdrop_path, 'w1280'), description: item.overview || '',
      imdbRating: item.vote_average ? String(item.vote_average) : '',
      genres: (item.genre_ids || []).map((genreId) => genreName(tmdbType, genreId)).filter(Boolean),
      director: [], writer: [], cast: [], source: 'tmdb-person', availabilityBR: availability,
    };
  };
  // Cloudflare Workers allow 50 subrequests per request on the free plan and the discover shelf
  // already spends 42, so a stand examines a bounded window of credits: 40 when a candidate costs
  // one lookup (IMDb id), 20 when a provider filter adds a second (BR availability) — 41 in total.
  const candidateBudget = providers.length ? 20 : MAX_TITLES;
  const candidateStart = stand * candidateBudget;
  const candidates = ordered.slice(candidateStart, candidateStart + candidateBudget);
  const accepted = (await mapWithConcurrency(candidates, hydrate, 4)).filter(Boolean);
  const titles = accepted.slice(0, MAX_TITLES);
  const hasNextStand = ordered.length > candidateStart + candidateBudget || accepted.length > MAX_TITLES;
  return {
    person: { id: String(personId), name: profile.name, department, job, total, profile: profile.profile },
    titles, hasNextStand, year, ignoreStoreYear, providers, stand, sort,
  };
}

function validPerson(url) {
  const id = url.searchParams.get('id') || '';
  const locale = url.searchParams.get('locale') || 'pt-BR';
  if (!/^[1-9][0-9]*$/.test(id) || !LOCALES.has(locale)) return null;
  return { id, locale };
}

function validPersonSearch(url) {
  const query = (url.searchParams.get('q') || '').trim();
  const locale = url.searchParams.get('locale') || 'pt-BR';
  if (query.length < 2 || query.length > 80 || !LOCALES.has(locale)) return null;
  return { query, locale };
}

function validCreditStand(url) {
  const personId = url.searchParams.get('person') || '';
  const department = url.searchParams.get('department') || '';
  const job = (url.searchParams.get('job') || '').trim();
  const requestedType = url.searchParams.get('type') || 'movie';
  const type = ['movie', 'series', 'all'].includes(requestedType) ? requestedType : null;
  const year = Number(url.searchParams.get('year'));
  const stand = Number(url.searchParams.get('stand') || 0);
  const requested = url.searchParams.get('providers') ?? url.searchParams.get('provider') ?? '';
  const providers = [...new Set(requested.split(',').map((id) => id.trim()).filter((id) => PROVIDERS_BY_ID.has(id)))].sort();
  const ignoreStoreYear = url.searchParams.get('ignoreStoreYear') === 'true';
  const locale = url.searchParams.get('locale') || 'pt-BR';
  const sort = url.searchParams.get('sort') || 'relevance';
  if (!/^[1-9][0-9]*$/.test(personId) || !CREDIT_DEPARTMENTS.has(department) || job.length > 60 || !type
    || !Number.isInteger(year) || year < 1920 || year > 2026 || !Number.isInteger(stand) || stand < 0 || stand > 20
    || !SORT_VALUES.has(sort) || (requested && !providers.length) || !LOCALES.has(locale)) return null;
  return { person: personId, department, job, type, year, stand, providers, ignoreStoreYear, locale, sort };
}

function createTmdb(env, fetchImpl) {
  if (!env.TMDB_API_KEY) throw new Error('TMDB is not configured');
  async function request(path, locale = 'pt-BR') {
    const url = new URL(`${TMDB_ROOT}${path}`);
    url.searchParams.set('api_key', env.TMDB_API_KEY);
    url.searchParams.set('language', LOCALES.has(locale) ? locale : 'pt-BR');
    const response = await fetchImpl(url.href, { signal: AbortSignal.timeout(5000) });
    if (!response.ok) throw new Error(`TMDB request failed (${response.status})`);
    return response.json();
  }
  return { request };
}

// `type=all`: movies are the priority of a stand. The movie block takes TWO discover pages (the same
// `stand * 2 + 1` / `+ 2` stride the single-type shelf uses) up to MERGED_MOVIE_CAP titles; the
// series block (one tv page, `stand + 1`) then follows, capped at MERGED_SERIES_CAP so a full stand
// is up to 40 titles. Each block keeps its own discover order — already the requested sort — so no
// cross-type re-sort is needed. Three discover pages plus at most 40 `external_ids` lookups = 43
// subrequests, under the Workers free-plan cap of 50; no per-title availability lookup is spent here.
async function shelfAll(filters, env, fetchImpl, cataloguePolicy) {
  const tmdb = createTmdb(env, fetchImpl);
  const providerIds = filters.providers.map((id) => PROVIDERS_BY_ID.get(id).tmdbProviderId).sort((a, b) => a - b);
  const firstMoviePage = filters.stand * 2 + 1;
  const tvPage = filters.stand + 1;
  const loadPage = async (tmdbType, page) => {
    const genreMap = tmdbType === 'tv' ? TV_GENRES : MOVIE_GENRES;
    const genreIds = [...new Set(filters.genres.map((genre) => genreMap[genre]).filter(Boolean))];
    const dateKey = tmdbType === 'tv' ? 'first_air_date' : 'primary_release_date';
    const query = new URLSearchParams({ sort_by: shelfSortBy(filters.sort, tmdbType), page: String(page), include_adult: 'false', [`${dateKey}.gte`]: `${filters.ignoreStoreYear ? 1920 : filters.year - (providerIds.length ? 19 : 4)}-01-01`, [`${dateKey}.lte`]: `${filters.ignoreStoreYear ? 2026 : filters.year}-12-31` });
    if (filters.sort === 'rating') query.set('vote_count.gte', String(RATING_VOTE_FLOOR));
    if (genreIds.length) query.set('with_genres', genreIds.join('|'));
    if (providerIds.length) {
      query.set('watch_region', 'BR');
      query.set('with_watch_monetization_types', 'flatrate');
      query.set('with_watch_providers', providerIds.join('|'));
    }
    const data = await tmdb.request(`/discover/${tmdbType}?${query}`);
    const results = (Array.isArray(data.results) ? data.results : []).map((title) => ({ tmdbType, title }));
    const totalPages = Number(data.total_pages);
    const currentPage = Number(data.page) || page;
    const hasMore = Number.isInteger(totalPages) && totalPages > 0 ? currentPage < totalPages : results.length >= 20;
    return { results, hasMore };
  };
  const [movieFirst, movieSecond, tv] = await Promise.all([
    loadPage('movie', firstMoviePage),
    loadPage('movie', firstMoviePage + 1),
    loadPage('tv', tvPage),
  ]);
  const dedupe = (results) => {
    const seen = new Set();
    const unique = [];
    for (const candidate of results) {
      const publicType = candidate.tmdbType === 'tv' ? 'series' : 'movie';
      const key = `${publicType}:${candidate.title.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      unique.push(candidate);
    }
    return unique;
  };
  const movies = dedupe([...movieFirst.results, ...movieSecond.results]).slice(0, MERGED_MOVIE_CAP);
  // Movies take their up-to-30 slots first; the series block then follows, up to MERGED_SERIES_CAP
  // more (a full stand is up to 40 titles), always after every movie.
  const selected = [...movies, ...dedupe(tv.results).slice(0, MERGED_SERIES_CAP)];
  const imdbIds = await mapWithConcurrency(selected, async (candidate) => {
    try { return (await tmdb.request(`/${candidate.tmdbType}/${candidate.title.id}/external_ids`)).imdb_id || ''; } catch { return ''; }
  });
  const selectedNames = filters.providers.map((id) => PROVIDERS_BY_ID.get(id).canonicalName);
  const titles = selected.flatMap((candidate, index) => {
    const publicType = candidate.tmdbType === 'tv' ? 'series' : 'movie';
    const title = candidate.title;
    if (!/^tt\d+$/.test(imdbIds[index] || '') || isBlocked(cataloguePolicy, publicType, title.id)) return [];
    return [{
      id: `tmdb:${title.id}`, imdbId: imdbIds[index], type: publicType, name: title.title || title.name || 'Untitled', year: yearFromDate(title.release_date || title.first_air_date),
      genres: (title.genre_ids || []).map((genreId) => genreName(candidate.tmdbType, genreId)).filter(Boolean), poster: imageUrl(title.poster_path, 'w500'), background: imageUrl(title.backdrop_path, 'w1280'),
      description: title.overview || '', imdbRating: title.vote_average ? String(title.vote_average) : '', director: [], writer: [], cast: [], source: 'tmdb-discover',
      availabilityBR: { link: '', providers: selectedNames, subscriptionProviders: selectedNames },
    }];
  });
  return { titles, hasNextStand: movieFirst.hasMore || movieSecond.hasMore || tv.hasMore };
}

async function shelf(filters, env, fetchImpl, cataloguePolicy) {
  if (filters.type === 'all') return shelfAll(filters, env, fetchImpl, cataloguePolicy);
  const tmdb = createTmdb(env, fetchImpl);
  const tmdbType = filters.type === 'series' ? 'tv' : 'movie';
  const genreMap = tmdbType === 'tv' ? TV_GENRES : MOVIE_GENRES;
  const genreIds = [...new Set(filters.genres.map((genre) => genreMap[genre]).filter(Boolean))];
  const dateKey = tmdbType === 'tv' ? 'first_air_date' : 'primary_release_date';
  const providerIds = filters.providers.map((id) => PROVIDERS_BY_ID.get(id).tmdbProviderId).sort((a, b) => a - b);
  const firstPage = filters.stand * 2 + 1;
  const loadPage = (page) => {
    const query = new URLSearchParams({ sort_by: shelfSortBy(filters.sort, tmdbType), page: String(page), include_adult: 'false', [`${dateKey}.gte`]: `${filters.ignoreStoreYear ? 1920 : filters.year - (providerIds.length ? 19 : 4)}-01-01`, [`${dateKey}.lte`]: `${filters.ignoreStoreYear ? 2026 : filters.year}-12-31` });
    if (filters.sort === 'rating') query.set('vote_count.gte', String(RATING_VOTE_FLOOR));
    if (genreIds.length) query.set('with_genres', genreIds.join('|'));
    if (providerIds.length) {
      query.set('watch_region', 'BR');
      query.set('with_watch_monetization_types', 'flatrate');
      query.set('with_watch_providers', providerIds.join('|'));
    }
    return tmdb.request(`/discover/${tmdbType}?${query}`);
  };
  const pages = await Promise.all([loadPage(firstPage), loadPage(firstPage + 1)]);
  const discovered = pages.flatMap((page) => Array.isArray(page.results) ? page.results : []).slice(0, MAX_TITLES);
  const imdbIds = await mapWithConcurrency(discovered, async (title) => {
    try { return (await tmdb.request(`/${tmdbType}/${title.id}/external_ids`)).imdb_id || ''; } catch { return ''; }
  });
  const selectedNames = filters.providers.map((id) => PROVIDERS_BY_ID.get(id).canonicalName);
  const genreName = (id) => tmdbType === 'tv' ? TV_GENRE_NAMES[id] : Object.keys(MOVIE_GENRES).find((name) => MOVIE_GENRES[name] === id);
  const titles = discovered.flatMap((title, index) => /^tt\d+$/.test(imdbIds[index] || '') && !isBlocked(cataloguePolicy, filters.type, title.id) ? [{
    id: `tmdb:${title.id}`, imdbId: imdbIds[index], type: filters.type, name: title.title || title.name || 'Untitled', year: yearFromDate(title.release_date || title.first_air_date),
    genres: (title.genre_ids || []).map(genreName).filter(Boolean), poster: imageUrl(title.poster_path, 'w500'), background: imageUrl(title.backdrop_path, 'w1280'),
    description: title.overview || '', imdbRating: title.vote_average ? String(title.vote_average) : '', director: [], writer: [], cast: [], source: 'tmdb-discover',
    availabilityBR: { link: '', providers: selectedNames, subscriptionProviders: selectedNames },
  }] : []);
  return { titles, hasNextStand: discovered.length === MAX_TITLES };
}

async function searchCatalogue({ query, locale }, env, fetchImpl, cataloguePolicy) {
  const value = String(query || '').trim();
  if (value.length < 2 || value.length > 80 || !LOCALES.has(locale)) throw new Error('Invalid catalogue search');
  const tmdb = createTmdb(env, fetchImpl);
  const results = await Promise.all(['movie', 'tv'].map((tmdbType) => tmdb.request(`/${`search/${tmdbType}`}?${new URLSearchParams({ query: value, include_adult: 'false' })}`, locale)));
  const titles = results.flatMap((result, index) => (result.results || []).map((title) => ({
    id: `tmdb:${title.id}`,
    type: index === 0 ? 'movie' : 'series',
    name: title.title || title.name || 'Untitled',
    year: yearFromDate(title.release_date || title.first_air_date),
    poster: imageUrl(title.poster_path, 'w500'),
    background: imageUrl(title.backdrop_path, 'w1280'),
    description: title.overview || '',
    imdbRating: title.vote_average ? String(title.vote_average) : '',
    genres: [],
    source: 'tmdb-search',
  }))).filter((title) => /^tmdb:\d+$/.test(title.id));
  const unique = [...new Map(titles.filter((title) => !isBlocked(cataloguePolicy, title.type, title.id.slice(5))).map((title) => [`${title.type}:${title.id}`, title])).values()];
  return { query: value, titles: unique.slice(0, 12) };
}

// People mode for the home title search: the same free-text input looks up TMDB people and lists
// them (portrait, name, department) so one can open a person window. TMDB's own order is kept.
async function searchPeople({ query, locale }, env, fetchImpl) {
  const tmdb = createTmdb(env, fetchImpl);
  const data = await tmdb.request(`/search/person?${new URLSearchParams({ query, include_adult: 'false' })}`, locale);
  const people = (Array.isArray(data.results) ? data.results : [])
    .filter((person) => /^[1-9][0-9]*$/.test(String(person?.id || '')))
    .slice(0, SEARCH_PEOPLE_MAX)
    .map((person) => ({
      id: String(person.id),
      name: person.name || 'Untitled',
      profile: imageUrl(person.profile_path, 'w185'),
      knownFor: person.known_for_department || '',
      department: creditDepartment(person.known_for_department),
    }));
  return { query, people };
}

async function titleMeta({ type, id, locale }, env, fetchImpl, cataloguePolicy) {
  if (!['movie', 'series'].includes(type) || !/^[a-zA-Z0-9:_-]+$/.test(id) || !LOCALES.has(locale)) throw new Error('Invalid title metadata request');
  const tmdb = createTmdb(env, fetchImpl);
  const tmdbType = type === 'series' ? 'tv' : 'movie';
  let tmdbId = '';
  if (/^tt\d+$/.test(id)) {
    const found = await tmdb.request(`/find/${id}?external_source=imdb_id`, locale);
    tmdbId = String((type === 'series' ? found.tv_results : found.movie_results)?.[0]?.id || '');
  } else if (/^tmdb:\d+$/.test(id)) tmdbId = id.slice(5);
  if (!tmdbId) return { id, type };
  if (isBlocked(cataloguePolicy, type, tmdbId)) throw new Error('Catalogue title unavailable');

  const append = `${type === 'series' ? 'credits,watch/providers,content_ratings' : 'credits,watch/providers,release_dates'},images,external_ids`;
  const title = await tmdb.request(`/${tmdbType}/${tmdbId}?append_to_response=${append}`, locale);
  const crew = title.credits?.crew || [];
  const names = (items) => [...new Set(items.map((person) => person.name).filter(Boolean))];
  const writers = names(crew.filter((person) => ['Writer', 'Screenplay', 'Story', 'Teleplay'].includes(person.job)));
  const directors = names(crew.filter((person) => person.job === 'Director'));
  const br = brFlatrate(title);
  const providers = br.flatrate;
  const movieRating = title.release_dates?.results?.find((result) => result.iso_3166_1 === 'BR')?.release_dates?.find((release) => release.certification)?.certification || '';
  const seriesRating = title.content_ratings?.results?.find((result) => result.iso_3166_1 === 'BR')?.rating || '';
  const logo = (title.images?.logos || []).find((image) => image.iso_639_1 === locale.slice(0, 2)) || (title.images?.logos || []).find((image) => image.iso_639_1 === 'en') || (title.images?.logos || [])[0];
  return {
    id,
    ...(/^tt\d+$/.test(title.external_ids?.imdb_id || '') ? { imdbId: title.external_ids.imdb_id } : {}),
    type, name: title.title || title.name || 'Untitled', year: yearFromDate(title.release_date || title.first_air_date),
    description: title.overview || '', poster: imageUrl(title.poster_path, 'w500'), background: imageUrl(title.backdrop_path, 'w1280'),
    imdbRating: title.vote_average ? String(title.vote_average) : '',
    ...(runtimeMinutes(type, title) ? { runtime: runtimeMinutes(type, title) } : {}),
    logo: imageUrl(logo?.file_path, 'w500'), genres: (title.genres || []).map((genre) => genre.name).filter(Boolean),
    director: directors, writer: writers, cast: names((title.credits?.cast || []).slice(0, 10)), certificationBR: movieRating || seriesRating,
    credits: buildTitleCredits(title.credits),
    availabilityBR: { link: br.link || '', providers: providers.map((provider) => provider.provider_name).filter(Boolean), subscriptionProviders: providers.map((provider) => provider.provider_name).filter(Boolean), providerLogos: providers.map((provider) => ({ name: provider.provider_name, logo: imageUrl(provider.logo_path, 'w92') })).filter((provider) => provider.name && provider.logo) },
  };
}

async function featured(year, env, fetchImpl, cataloguePolicy) {
  if (!Number.isInteger(year) || year < 1920 || year > 2026) throw new Error('Invalid featured year');
  const tmdb = createTmdb(env, fetchImpl);
  const query = new URLSearchParams({ sort_by: 'popularity.desc', include_adult: 'false', 'primary_release_date.gte': `${year}-01-01`, 'primary_release_date.lte': `${year}-12-31`, 'vote_count.gte': '20' });
  const data = await tmdb.request(`/discover/movie?${query}`);
  return (data.results || []).filter((title) => !isBlocked(cataloguePolicy, 'movie', title.id)).slice(0, 3).map((title) => ({
    id: `tmdb:${title.id}`, type: 'movie', name: title.title || 'Untitled', year: yearFromDate(title.release_date),
    poster: imageUrl(title.poster_path, 'w500'), background: imageUrl(title.backdrop_path, 'w1280'), description: title.overview || '', genres: [],
  }));
}

async function image(source, fetchImpl) {
  let url;
  try { url = new URL(source); } catch { throw new Error('Invalid image URL'); }
  if (url.protocol !== 'https:' || url.hostname !== TMDB_IMAGE_HOST || !url.pathname.startsWith('/t/p/')) throw new Error('Image URL is not allowed');
  const response = await fetchImpl(url.href, { headers: { accept: 'image/*' }, signal: AbortSignal.timeout(5000) });
  const contentType = response.headers.get('content-type') || '';
  const length = Number(response.headers.get('content-length') || 0);
  if (!response.ok || !contentType.toLowerCase().startsWith('image/') || length > 8_000_000) throw new Error('Image is unavailable');
  const body = await response.arrayBuffer();
  if (body.byteLength > 8_000_000) throw new Error('Image is too large');
  return { contentType: contentType.split(';')[0], body };
}

export function createLocadoraWorker({ fetchImpl = fetch } = {}) {
  const watchLinks = createWatchLinkService(fetchImpl);
  return {
    async fetch(request, env, ctx) {
      const policy = cors(request, env);
      if (!policy.ok) return json({ error: 'Origin is not allowed' }, 403);
      if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: { ...policy.headers, 'access-control-allow-methods': 'GET, OPTIONS', 'access-control-allow-headers': 'content-type', 'access-control-max-age': '86400' } });
      if (request.method !== 'GET') return json({ error: 'Method not allowed' }, 405, policy.headers);
      const url = new URL(request.url);
      if (url.pathname !== '/v1/health' && env.CATALOG_RATE_LIMITER) {
        const client = request.headers.get('cf-connecting-ip') || 'unknown-client';
        const allowed = await env.CATALOG_RATE_LIMITER.limit({ key: `${client}:${url.pathname}` });
        if (!allowed.success) return json({ error: 'Too many catalogue requests; try again shortly' }, 429, { ...policy.headers, 'cache-control': 'no-store', 'retry-after': '60' });
      }
      if (url.pathname === '/v1/health') return json({ ok: true, service: 'locadora-api' }, 200, policy.headers);
      try {
        const cataloguePolicy = await readCataloguePolicy(env);
        url.searchParams.set('_policy', String(cataloguePolicy.version));
        if (url.pathname === '/v1/catalogue-policy') return json({ version: cataloguePolicy.version }, 200, { ...policy.headers, 'cache-control': 'no-store' });
        if (url.pathname === '/v1/watch-links') {
          const identity = watchIdentity(url.searchParams.get('type'), url.searchParams.get('id'));
          const key = new Request(`${url.origin}/v1/watch-links?${new URLSearchParams({ type: identity.type, id: identity.id })}`);
          const edge = globalThis.caches?.default;
          const cached = await edge?.match(key);
          if (cached) {
            const headers = new Headers(cached.headers);
            for (const [name, value] of Object.entries(policy.headers)) headers.set(name, value);
            return new Response(cached.body, { headers });
          }
          const result = await watchLinks(identity);
          const response = json(result, 200, { 'cache-control': `public, max-age=${result.status === 'ok' ? WATCH_TTL : WATCH_FAILURE_TTL}` });
          if (edge && ctx?.waitUntil) ctx.waitUntil(edge.put(key, response.clone()));
          for (const [name, value] of Object.entries(policy.headers)) response.headers.set(name, value);
          return response;
        }
        if (url.pathname === '/v1/providers') return json({ providers: PROVIDERS }, 200, { ...policy.headers, 'cache-control': browserAndEdgeCache(2592000, 2592000) });
        if (url.pathname === '/v1/featured') {
          return await edgeCached(url, ['year'], policy, ctx, async () => {
            const year = Number(url.searchParams.get('year'));
            const titles = await featured(year, env, fetchImpl, cataloguePolicy);
            return json({ titles, year }, 200, { 'cache-control': browserAndEdgeCache(86400, 604800) });
          });
        }
        if (url.pathname === '/v1/image') {
          return await edgeCached(url, ['url'], policy, ctx, async () => {
            const result = await image(url.searchParams.get('url') || '', fetchImpl);
            return new Response(result.body, { status: 200, headers: { 'content-type': result.contentType, 'cache-control': browserAndEdgeCache(604800, 2592000), 'x-content-type-options': 'nosniff' } });
          });
        }
        if (url.pathname === '/v1/search') {
          return await edgeCached(url, ['q', 'locale'], policy, ctx, async () => {
            const result = await searchCatalogue({ query: url.searchParams.get('q') || '', locale: url.searchParams.get('locale') || 'pt-BR' }, env, fetchImpl, cataloguePolicy);
            return json(result, 200, { 'cache-control': browserAndEdgeCache(900, 3600, 86400) });
          });
        }
        if (url.pathname === '/v1/person-search') {
          const filters = validPersonSearch(url);
          if (!filters) return json({ error: 'Invalid person search' }, 400, policy.headers);
          return await edgeCached(url, ['q', 'locale'], policy, ctx, async () => {
            const result = await searchPeople(filters, env, fetchImpl);
            return json(result, 200, { 'cache-control': browserAndEdgeCache(900, 3600, 86400) });
          });
        }
        if (url.pathname === '/v1/title') {
          return await edgeCached(url, ['type', 'id', 'locale'], policy, ctx, async () => {
            const meta = await titleMeta({ type: url.searchParams.get('type'), id: url.searchParams.get('id') || '', locale: url.searchParams.get('locale') || 'pt-BR' }, env, fetchImpl, cataloguePolicy);
            return json({ meta }, 200, { 'cache-control': browserAndEdgeCache(86400, 604800) });
          });
        }
        if (url.pathname === '/v1/person') {
          const filters = validPerson(url);
          if (!filters) return json({ error: 'Invalid person request' }, 400, policy.headers);
          return await edgeCached(url, ['id', 'locale', '_policy'], policy, ctx, async () => {
            const profile = await person(filters, env, fetchImpl, ctx);
            return json({ person: profile }, 200, { 'cache-control': browserAndEdgeCache(86400, 604800, 604800) });
          });
        }
        if (url.pathname === '/v1/credit-stand') {
          const filters = validCreditStand(url);
          if (!filters) return json({ error: 'Invalid credit stand filters' }, 400, policy.headers);
          return await edgeCached(url, ['person', 'department', 'job', 'type', 'year', 'ignoreStoreYear', 'providers', 'stand', 'locale', 'sort'], policy, ctx, async () => {
            const body = await creditStand(filters, env, fetchImpl, cataloguePolicy, ctx);
            return json(body, 200, { 'cache-control': browserAndEdgeCache(3600, 86400, 604800) });
          });
        }
        if (url.pathname === '/v1/shelf') {
          const filters = validShelf(url);
          if (!filters) return json({ error: 'Invalid shelf filters' }, 400, policy.headers);
          return await edgeCached(url, ['genre', 'year', 'type', 'stand', 'providers', 'ignoreStoreYear', 'sort'], policy, ctx, async () => {
            const shelfPage = await shelf(filters, env, fetchImpl, cataloguePolicy);
            return json({ titles: shelfPage.titles, hasNextStand: shelfPage.hasNextStand, year: filters.year, genre: filters.genre, type: filters.type, stand: filters.stand, providers: filters.providers, ignoreStoreYear: filters.ignoreStoreYear, sort: filters.sort }, 200, { 'cache-control': browserAndEdgeCache(3600, 86400, 604800) });
          });
        }
        return json({ error: 'Not found' }, 404, policy.headers);
      } catch (error) {
        const message = error instanceof Error ? error.message : '';
        const status = /^(Invalid|Image URL is not allowed)/.test(message) ? 400 : message === 'Catalogue title unavailable' ? 404 : 502;
        const publicError = /TMDB is not configured/.test(message) ? 'Catalogue service is not configured'
          : message === 'Catalogue title unavailable' ? 'Catalogue title unavailable'
          : status === 400 ? message : 'Catalogue service is temporarily unavailable';
        return json({ error: publicError }, status, policy.headers);
      }
    },
  };
}

export default createLocadoraWorker();
