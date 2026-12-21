(() => {
  'use strict';

  const { clampStoreYear, createImdbUrl, createLetterboxdUrl, createStremioUri, hydrateTitleMetadata, normalizeRentalState, prepareCounterSelection, removeCounterSelection, serializeRentalTitle, submitRentalReturns, updateRentalBasket, validateRentalResponse } = window.LocadoraCore;
  const MAX_CESTA_TITLES = 15;
  function rentalLimit() {
    const value = state.member.profile?.rentalLimit;
    return Number.isInteger(value) && value >= 1 && value <= 10 ? value : 3;
  }
  const COVER_PLACEHOLDER_URL = '/images/wills-locadora-cover-placeholder.svg';
  const { createTranslator, getCopy, normalizeLocale } = window.LocadoraI18n;
  const { getGenreTheme } = window.LocadoraGenreThemes;
  const { DEFAULT_LIGHTING, kelvinToRgb, normalizeLighting } = window.LocadoraImmersivePreferences;
  const { createBoundedCache, createBoundedStandCache } = window.LocadoraStandCache;
  const genres = [
    { labelKey: 'genreAction', theme: 'Action & Adventure', genres: ['Action', 'Adventure'] },
    { labelKey: 'genreComedy', theme: 'Comedy', genres: ['Comedy'] },
    { labelKey: 'genreHorror', theme: 'Horror', genres: ['Horror'] },
    { labelKey: 'genreSciFi', theme: 'Sci-Fi & Fantasy', genres: ['Sci-Fi', 'Fantasy'] },
    { labelKey: 'genreDrama', theme: 'Drama', genres: ['Drama'] },
    { labelKey: 'genreCrime', theme: 'Crime & Thriller', genres: ['Crime', 'Thriller', 'Mystery'] },
    { labelKey: 'genreRomance', theme: 'Romance', genres: ['Romance'] },
    { labelKey: 'genreFamily', theme: 'Family & Animation', genres: ['Family', 'Animation'] },
    { labelKey: 'genreDocumentary', theme: 'Documentary', genres: ['Documentary'] },
  ];

  // Credit stands: allowlisted TMDB departments mapped to localized labels (i18n.js).
  const DEPARTMENT_LABEL_KEYS = Object.freeze({
    Acting: 'departmentActing',
    Directing: 'departmentDirecting',
    Writing: 'departmentWriting',
    Camera: 'departmentCamera',
    Editing: 'departmentEditing',
    'Visual Effects': 'departmentVisualEffects',
    Sound: 'departmentSound',
    Art: 'departmentArt',
    Production: 'departmentProduction',
    Music: 'departmentMusic',
    'Costume & Make-Up': 'departmentCostume',
    Lighting: 'departmentLighting',
  });
  // The three roles already on a title; crew departments are the second pass.
  const CREDIT_PRIMARY_DEPARTMENTS = Object.freeze(['Directing', 'Writing', 'Acting']);

  // One global shelf ordering shared by genre aisles and person stands (2D and 3D).
  const SORT_OPTIONS = Object.freeze(['relevance', 'year', 'rating']);
  const SORT_LABEL_KEYS = Object.freeze({ relevance: 'sortRelevance', year: 'sortYear', rating: 'sortRating' });

  function normalizeSort(value) {
    return SORT_OPTIONS.includes(value) ? value : 'relevance';
  }

  // A stored or computed aisle index must name a real aisle; -1 (or garbage) would crash
  // loadShelf/immersiveVisuals on genres[index].xxx and leave the shelf stuck on its last render.
  function normalizeGenreIndex(value) {
    const index = Number(value);
    return Number.isInteger(index) && index >= 0 && index < genres.length ? index : 0;
  }

  // Genre aisles offer relevance, year and rating. A person stand has no sort control: the
  // filmography always arrives in relevance order, and its plaque hides the sort field.
  function sortOptionsForContext() {
    return state.credit ? [] : SORT_OPTIONS;
  }

  function effectiveSort() {
    return sortOptionsForContext().includes(state.sort) ? state.sort : 'relevance';
  }

  function loadLocalSavedTitles() {
    try {
      const saved = JSON.parse(localStorage.getItem('locadora.savedTitles') || '[]');
      if (!Array.isArray(saved)) return [];
      return saved.filter((item) => ['watch_later', 'favorite'].includes(item?.collection) && ['movie', 'series'].includes(item?.type) && Number.isSafeInteger(Number(item?.tmdbId)) && Number(item.tmdbId) > 0 && String(item?.name || '').trim())
        .map((item) => ({ id: `tmdb:${Number(item.tmdbId)}`, tmdbId: Number(item.tmdbId), type: item.type, name: String(item.name).trim(), year: item.year || null, collection: item.collection, addedAt: item.addedAt || null, localOnly: true }));
    } catch { return []; }
  }

  function saveLocalSavedTitles() {
    localStorage.setItem('locadora.savedTitles', JSON.stringify(state.member.localSavedTitles));
  }

  function toggleLocalSavedCollection(title, collection) {
    const active = savedTitleCollections(title).has(collection);
    const key = canonicalTitleKey(title);
    const remote = serializeRentalTitle(title);
    if (!remote) return;
    state.member.localSavedTitles = active
      ? state.member.localSavedTitles.filter((item) => canonicalTitleKey(item) !== key || item.collection !== collection)
      : [...state.member.localSavedTitles, { ...remote, id: `tmdb:${remote.tmdbId}`, collection, addedAt: new Date().toISOString(), localOnly: true }];
    saveLocalSavedTitles();
    renderWatchlist();
    syncTitleSavedActions();
  }

  const initialRental = loadRentalState();
  const state = {
    locale: normalizeLocale(localStorage.getItem('locadora.locale') || 'pt-BR'),
    year: clampStoreYear(localStorage.getItem('locadora.year') || 1999),
    genreIndex: normalizeGenreIndex(localStorage.getItem('locadora.genre')),
    type: 'movie',
    providers: (() => { try { const saved = JSON.parse(localStorage.getItem('locadora.providers') || '[]'); return Array.isArray(saved) ? saved.filter((id) => ['netflix', 'prime-video', 'max', 'disney-plus', 'globoplay', 'paramount-plus', 'apple-tv-plus', 'mubi', 'crunchyroll'].includes(id)).sort() : []; } catch { const legacy = localStorage.getItem('locadora.provider'); return ['netflix', 'prime-video'].includes(legacy) ? [legacy] : []; } })(),
    providerPreferenceSet: localStorage.getItem('locadora.providers') !== null || localStorage.getItem('locadora.provider') !== null,
    ignoreStoreYear: window.LocadoraSessionSupport.allYearsPreference(localStorage.getItem('locadora.ignoreStoreYear')),
    sort: normalizeSort(localStorage.getItem('locadora.sort')),
    // Series are opt-in per visitor (default off, like the provider and all-years preferences).
    series: localStorage.getItem('locadora.series') === 'true',
    lighting: loadLighting(),
    providerRegistry: [],
    titles: [],
    counter: initialRental.counter,
    // Anonymous browsing can stage titles at the counter, but rentals/history are server-owned after sign-in.
    rental: { rented: null, returned: [] },
    member: { configured: false, signedIn: false, profile: null, watchlist: [], savedTitles: [], localSavedTitles: loadLocalSavedTitles(), history: [], historyHasMore: false },
    admin: false,
    request: null,
    stand: 0,
    metadata: createBoundedCache(120),
    renderedTitleKeys: new Set(),
    mode: 'immersive',
    hasNextStand: false,
    standCache: createBoundedStandCache(3),
    // A credit stand reuses the shelf pipeline with a person as the source (see loadShelf()).
    credit: null,
  };

  const $ = (selector) => document.querySelector(selector);
  const shelf = $('#shelf');
  const emptyState = $('#empty-state');
  const titleDialog = $('#title-dialog');

  const catalogSearchDialog = $('#catalog-search-dialog');
  const sourcesDialog = $('#sources-dialog');
  let activeVhsViewer = null;
  let activeViewerTitle = null;
  let cataloguePolicyVersion = null;
  let cataloguePolicySync = null;
  let streamingGateTitle = null;
  let viewerToken = 0;
  let immersiveShelf = null;
  let immersiveToken = 0;
  let balcony = null;
  let returnToCatalogSearch = false;
  let inspectionOrigin = null;
  let usernameAvailabilityTimer = 0;
  let usernameAvailabilityToken = 0;
  let usernameAvailabilityState = 'idle';
  let usernameEditing = false;
  let pendingRental = false;
  let rentalRequestInFlight = false;
  let balconySelection = null;
  let pendingReturns = new Map();
  let returnRequestInFlight = false;
  let blockActionInFlightKey = '';
  let memberSessionVersion = 0;
  let memberRefreshVersion = 0;
  let t = createTranslator(window.LocadoraI18n.COPY, state.locale);
  const sessionSupport = window.LocadoraSessionSupport.install({ translate: (key) => t(key), api, selectedProviders: () => state.providers });
  const storeAudio = window.LocadoraAudio?.createStoreAudio(state.year);

  function disposeVhsViewer() {
    viewerToken += 1;
    activeVhsViewer?.dispose();
    activeVhsViewer = null;
    activeViewerTitle = null;
    $('#title-detail').replaceChildren();
  }

  function genreLabel(genre) { return t(genre.labelKey); }

  function applyLocale(refreshTitle = true) {
    t = createTranslator(window.LocadoraI18n.COPY, state.locale);
    document.documentElement.lang = state.locale === 'pt-BR' ? 'pt-BR' : 'en';
    document.querySelectorAll('[data-i18n]').forEach((element) => { element.textContent = t(element.dataset.i18n); });
    document.querySelectorAll('[data-i18n-aria-label]').forEach((element) => { element.setAttribute('aria-label', t(element.dataset.i18nAriaLabel)); });
    const nextLocale = state.locale === 'pt-BR' ? 'en-US' : 'pt-BR';
    document.querySelectorAll('[data-locale-toggle]').forEach((localeToggle) => {
      localeToggle.querySelector('.language-toggle-label').textContent = nextLocale === 'pt-BR' ? 'PT' : 'EN';
      localeToggle.setAttribute('aria-label', t(nextLocale === 'pt-BR' ? 'portuguese' : 'english'));
    });
    $('#genre-select').value = String(state.genreIndex);
    for (const select of [$('#genre-select'), $('#immersive-genre-select')]) {
      select.querySelectorAll('option').forEach((option, index) => { option.textContent = genreLabel(genres[index]); });
    }
    $('#shelf-title').textContent = shelfRoomLabel();
    sessionSupport.refreshLocale();
    state.metadata.clear();
    if (refreshTitle && $('#person-dialog')?.open && personState) renderPerson();
    if (refreshTitle && titleDialog.open) {
      const key = $('#title-detail').dataset.titleKey;
      const title = [...state.titles, ...state.counter].find((item) => `${item.type}:${item.id}` === key);
      if (title) openTitle(title, true);
    }
  }

  function loadRentalState() {
    const saved = localStorage.getItem('locadora.rental');
    if (saved) return normalizeRentalState(saved);
    try { return normalizeRentalState({ counter: JSON.parse(localStorage.getItem('locadora.counter') || '[]') }); }
    catch { return normalizeRentalState({}); }
  }

  function rentalState() {
    return { counter: state.counter, rented: state.rental.rented, returned: state.rental.returned };
  }

  function counterDecisionTitles() {
    return balconySelection || state.counter;
  }

  function activeRentalCount() {
    return state.rental.rented?.titles.length || 0;
  }

  function availableRentalSlots() {
    return Math.max(0, rentalLimit() - activeRentalCount());
  }

  function beginCounterDecision() {
    balconySelection = prepareCounterSelection(state.counter);
    return balconySelection;
  }

  function removeFromCounterDecision(title) {
    balconySelection = removeCounterSelection(counterDecisionTitles(), title);
    renderBalconyPanel();
    refreshBalcony();
  }

  function balconyRentalState() {
    return { ...rentalState(), counter: counterDecisionTitles() };
  }

  function applyRental(next) {
    state.counter = next.counter;
    state.rental = { rented: next.rented, returned: next.returned };
  }

  function saveCounter() {
    localStorage.setItem('locadora.counter', JSON.stringify(state.counter));
    localStorage.setItem('locadora.rental', JSON.stringify(rentalState()));
    $('#counter-count').textContent = state.counter.length;
    $('#immersive-basket-count').textContent = state.counter.length;
    const control = $('#counter-open');
    control.setAttribute('aria-label', `${t('basket')} · ${state.counter.length} / ${MAX_CESTA_TITLES}`);
    const spines = control.querySelector('.basket-spines');
    if (spines) spines.replaceChildren(...state.counter.slice(0, 3).map(() => document.createElement('i')));
    const immersiveControl = $('#immersive-basket-open');
    immersiveControl.setAttribute('aria-label', `${t('basket')} · ${state.counter.length} / ${MAX_CESTA_TITLES}`);
  }

  function localRentalTitle(item) {
    return {
      id: `tmdb:${item.tmdbId ?? item.tmdb_id}`, type: item.type || item.title_type, name: item.name || item.title_snapshot, year: item.year ?? item.release_year_snapshot,
      rentalItemId: item.id, rentedAt: item.rentedAt || item.rented_at, returnedAt: item.returnedAt || item.returned_at,
      watchedStatus: item.watchedStatus || item.watched_status, poster: item.poster || '', ...(item.unavailable ? { unavailable: true } : {}),
    };
  }

  function applyMemberData(data) {
    const savedTitles = Array.isArray(data.savedTitles)
      ? data.savedTitles
      : Object.values(data.collections || {}).flat();
    const watchlist = data.watchlist || data.collections?.watch_later || [];
    state.member = { ...state.member, profile: data.profile, watchlist, savedTitles, history: data.history || [], historyHasMore: Boolean(data.historyHasMore) };
    const activeTitles = (data.activeRental?.items || []).map(localRentalTitle);
    state.rental.rented = data.activeRental && activeTitles.length ? { id: data.activeRental.id, titles: activeTitles } : null;
    state.rental.returned = (data.history || []).map(localRentalTitle);
    saveCounter();
    renderAccount();
  }

  async function refreshMemberData() {
    if (!state.member.signedIn) return;
    const sessionVersion = memberSessionVersion;
    const refreshVersion = ++memberRefreshVersion;
    const data = await window.LocadoraAccount.request('/v1/state');
    if (!state.member.signedIn || sessionVersion !== memberSessionVersion || refreshVersion !== memberRefreshVersion) return;
    applyMemberData(data);
    renderWatchlist();
    renderBalconyPanel();
    renderReturnPanel();
    refreshBalcony();
  }

  function requireMember() {
    if (!state.member.configured) throw new Error('Personal accounts are not configured yet');
    if (!state.member.signedIn) throw new Error('Sign in to use your personal Locadora');
    if (!state.member.profile) throw new Error('Choose a public username first');
  }

  function renderAccount() {
    const { configured, signedIn, profile } = state.member;
    const accountButton = $('#account-open');
    accountButton.setAttribute('aria-label', profile?.username ? `Carteirinha · ${profile.username}` : 'Carteirinha');
    accountButton.title = profile?.username ? `Carteirinha · ${profile.username}` : 'Carteirinha';
    $('#account-sign-in').hidden = !configured || signedIn;
    $('#account-sign-out').hidden = !signedIn;
    $('#account-tv-pair').hidden = !signedIn;
    if (!profile) usernameEditing = signedIn;
    const editing = signedIn && (!profile || usernameEditing);
    $('#username-form').hidden = !editing;
    $('#account-edit-username').hidden = !signedIn || !profile;
    $('#account-edit-username').setAttribute('aria-expanded', String(editing));
    $('#username-input').value = profile?.username || '';
    $('#account-status').textContent = !configured
      ? 'Personal accounts will open here once the Locadora account service is configured.'
      : !signedIn ? 'Entre para guardar sua lista e alugar fitas.'
        : profile ? `Você está na Locadora como ${profile.username}.`
          : 'Escolha um nome público para usar sua lista e alugar fitas.';
    renderAccountOverview();
  }

  function accountDate(value) {
    if (!value) return '—';
    return new Intl.DateTimeFormat(state.locale, { day: '2-digit', month: 'short', year: 'numeric' }).format(new Date(value));
  }

  function memberTitleForViewer(title) {
    const rentalTitle = String(title?.id || '').startsWith('tmdb:') ? title : localRentalTitle(title);
    return { ...rentalTitle };
  }

  function refreshAccountTitleCard(title, meta, { image, name, detail }) {
    name.textContent = title.name;
    detail.textContent = `${title.year || '—'} · ${meta}`;
    image.src = title.poster ? posterTextureUrl(title.poster) : COVER_PLACEHOLDER_URL;
  }

  function makeTitleClickable(element, label, open) {
    element.tabIndex = 0;
    element.setAttribute('role', 'button');
    element.setAttribute('aria-label', label);
    element.addEventListener('click', open);
    element.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); open(); }
    });
  }

  function accountTitleItem(title, meta, origin = { source: 'account_active', dialogId: 'account-dialog' }) {
    const memberTitle = memberTitleForViewer(title);
    const item = document.createElement('article'); item.className = 'counter-item account-title-item';
    const text = document.createElement('div');
    const name = document.createElement('strong');
    const detail = document.createElement('span');
    text.append(name, detail);
    const image = document.createElement('img'); image.alt = '';
    image.addEventListener('error', () => { image.src = COVER_PLACEHOLDER_URL; }, { once: true });
    refreshAccountTitleCard(memberTitle, meta, { image, name, detail });
    if (memberTitle.unavailable) {
      detail.textContent = `${memberTitle.year || '—'} · título indisponível no acervo`;
      item.append(image, text);
      return item;
    }
    const inspect = document.createElement('button');
    inspect.className = 'account-title-inspect'; inspect.id = `${origin.source}-inspect-${title.tmdbId || title.id}`; inspect.type = 'button'; inspect.textContent = 'Inspecionar';
    const inspectTitle = async () => {
      inspectionOrigin = {
        source: origin.source,
        dialogId: origin.dialogId || '',
        focusId: inspect.id,
        scrollTop: origin.dialogId ? $(`#${origin.dialogId}`)?.scrollTop || 0 : 0,
        mode: state.mode,
      };
      const sourceDialog = origin.dialogId ? $(`#${origin.dialogId}`) : null;
      sourceDialog?.close();
      try { await loadTitleMetadata(memberTitle); }
      catch { /* The branded fallback remains usable when metadata is unavailable. */ }
      finally {
        inspect.disabled = false;
        openTitle(memberTitle, false);
      }
    };
    inspect.addEventListener('click', inspectTitle);
    makeTitleClickable(image, `Inspecionar ${memberTitle.name}`, inspectTitle);
    makeTitleClickable(name, `Inspecionar ${memberTitle.name}`, inspectTitle);
    item.append(image, text, inspect);
    if (origin.source === 'account_active') {
      const services = sessionSupport.button(t('viewStreamings'), () => sessionSupport.openStreamings(memberTitle), 'account-streaming-action');
      item.append(services);
    }
    const cardLocale = state.locale;
    const cardSessionVersion = memberSessionVersion;
    loadTitleMetadata(memberTitle).then(() => {
      if (!item.isConnected || cardLocale !== state.locale || cardSessionVersion !== memberSessionVersion) return;
      refreshAccountTitleCard(memberTitle, meta, { image, name, detail });
    }).catch(() => {});
    return item;
  }

  function renderAccountOverview() {
    const overview = $('#account-overview');
    const { profile, history = [], historyHasMore, signedIn } = state.member;
    overview.hidden = !signedIn || !profile;
    if (overview.hidden) return;
    $('#account-rental-limit').value = String(rentalLimit());
    $('#account-basic-data').textContent = profile.username;
    $('#account-member-since').textContent = accountDate(profile.createdAt);
    const rental = state.rental.rented;
    $('#account-active-count').textContent = `${rental?.titles.length || 0}/${rentalLimit()}`;
    $('#account-history-count').textContent = String(history.length);
    $('#account-watchlist-count').textContent = String(new Set((state.member.savedTitles.length ? state.member.savedTitles : state.member.watchlist).map(canonicalTitleKey)).size);
    renderAccountSavedCollections();
    const active = $('#account-active-rentals'); active.replaceChildren();
    if (!rental?.titles.length) active.textContent = 'Nenhuma fita alugada agora.';
    else active.append(...rental.titles.map((title) => accountTitleItem(title, `alugada em ${accountDate(title.rentedAt)}`, { source: 'account_active', dialogId: 'account-dialog' })));
    $('#account-return-counter').hidden = !rental?.titles.length;
    const historyList = $('#account-history'); historyList.replaceChildren();
    if (!history.length) historyList.textContent = 'Ainda não há devoluções no seu histórico.';
    else historyList.append(...history.map((title) => accountTitleItem(title, `${title.watchedStatus === 'watched' ? 'assistida' : title.watchedStatus === 'not_watched' ? 'não assistida' : 'sem confirmação'} · devolvida em ${accountDate(title.returnedAt)}`, { source: 'history', dialogId: 'account-dialog' })));
    $('#account-history-more').hidden = !historyHasMore;
  }

  async function loadMoreAccountHistory() {
    const button = $('#account-history-more');
    button.disabled = true;
    try {
      const data = await window.LocadoraAccount.request(`/v1/history?offset=${state.member.history.length}`);
      const existing = new Set(state.member.history.map((title) => title.id));
      state.member.history.push(...(data.history || []).filter((title) => !existing.has(title.id)));
      state.member.historyHasMore = Boolean(data.hasMore);
      renderAccountOverview();
    } catch (error) { $('#account-status').textContent = error.message; }
    finally { button.disabled = false; }
  }

  function usernameCandidate(value) {
    const username = String(value || '').trim().toLowerCase();
    return /^[a-z0-9_-]{3,24}$/.test(username) ? username : '';
  }

  function syncUsernameSubmit() {
    const button = $('#username-save');
    button.disabled = usernameAvailabilityState === 'checking' || usernameAvailabilityState === 'unavailable' || usernameAvailabilityState === 'invalid';
  }

  async function checkUsernameAvailability(value) {
    const status = $('#username-availability');
    const username = usernameCandidate(value);
    const token = ++usernameAvailabilityToken;
    if (!username) {
      usernameAvailabilityState = value ? 'invalid' : 'idle';
      status.textContent = value ? 'Use 3–24 lowercase letters, numbers, _ or -.' : '';
      syncUsernameSubmit();
      return;
    }
    if (username === state.member.profile?.username) {
      usernameAvailabilityState = 'available';
      status.textContent = 'Esse é o seu nome público atual.';
      syncUsernameSubmit();
      return;
    }
    usernameAvailabilityState = 'checking';
    status.textContent = 'Checando disponibilidade…';
    syncUsernameSubmit();
    try {
      const result = await window.LocadoraAccount.request(`/v1/usernames/${encodeURIComponent(username)}`);
      if (token !== usernameAvailabilityToken) return;
      usernameAvailabilityState = result.available ? 'available' : 'unavailable';
      status.textContent = result.available ? 'Nome disponível.' : 'Esse nome já está em uso.';
      syncUsernameSubmit();
    } catch (error) {
      if (token === usernameAvailabilityToken) {
        usernameAvailabilityState = 'invalid';
        status.textContent = error.message;
        syncUsernameSubmit();
      }
    }
  }

  let activeSavedCollection = 'watch_later';

  function canonicalTitleKey(title) {
    const id = String(title?.tmdbId ?? title?.tmdb_id ?? title?.id ?? '').replace(/^tmdb:/, '');
    return title?.type && id && /^\d+$/.test(id) ? `${title.type}:${id}` : '';
  }

  function savedTitlesForViewer() {
    if (state.member.signedIn && state.member.profile) return state.member.savedTitles.length ? state.member.savedTitles : state.member.watchlist;
    return state.member.localSavedTitles;
  }

  function savedTitleCollections(title) {
    const key = canonicalTitleKey(title);
    const collections = new Set();
    const saved = savedTitlesForViewer();
    saved.forEach((item) => {
      if (canonicalTitleKey(item) !== key) return;
      if (Array.isArray(item.collections)) item.collections.forEach((collection) => collections.add(collection));
      else if (['watch_later', 'favorite'].includes(item.collection)) collections.add(item.collection);
    });
    return collections;
  }

  function savedCollectionEntries(collection) {
    const entries = [];
    const seen = new Set();
    const saved = savedTitlesForViewer();
    saved.forEach((item) => {
      const memberships = Array.isArray(item.collections) ? item.collections : [item.collection || 'watch_later'];
      if (!memberships.includes(collection)) return;
      const key = canonicalTitleKey(item);
      if (!key || seen.has(key)) return;
      seen.add(key);
      entries.push(item);
    });
    return entries;
  }

  async function openSavedTitleFromOrigin(title, origin = {}) {
    const memberTitle = memberTitleForViewer(title);
    const dialog = origin.dialogId ? $(`#${origin.dialogId}`) : null;
    inspectionOrigin = {
      source: origin.source || 'saved',
      dialogId: origin.dialogId || '',
      focusId: origin.focusId || '',
      scrollTop: dialog ? dialog.scrollTop : 0,
      mode: origin.mode || state.mode,
    };
    if (dialog?.open) dialog.close();
    try { await loadTitleMetadata(memberTitle); }
    catch { /* A saved title still opens with its branded fallback when metadata is unavailable. */ }
    return openTitle(memberTitle, false);
  }

  function refreshSavedTitleCard(title, { image, name, meta }) {
    image.src = title.poster ? posterTextureUrl(title.poster) : COVER_PLACEHOLDER_URL;
    name.textContent = title.name;
    meta.textContent = `${title.year || '—'} · ${title.type}`;
  }

  function hydrateSavedTitleCard(title, item, { image, name, meta }) {
    const cardLocale = state.locale;
    const cardSessionVersion = memberSessionVersion;
    loadTitleMetadata(title).then(() => {
      if (!item.isConnected || cardLocale !== state.locale || cardSessionVersion !== memberSessionVersion) return;
      refreshSavedTitleCard(title, { image, name, meta });
    }).catch(() => {});
  }

  function createSavedCollectionRemoveAction(title, collection) {
    const memberTitle = memberTitleForViewer(title);
    const label = collection === 'favorite' ? 'Favoritos' : 'Assistir depois';
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'saved-remove-action';
    remove.textContent = `Tirar de ${label}`;
    remove.setAttribute('aria-label', `Tirar ${memberTitle.name} de ${label}`);
    remove.addEventListener('click', () => saveTitleCollection(memberTitle, collection));
    return remove;
  }

  function createSavedCollectionBasketAction(title) {
    const memberTitle = memberTitleForViewer(title);
    const add = document.createElement('button');
    add.type = 'button';
    add.className = 'saved-basket-action';
    add.textContent = 'Botar na cesta';
    add.setAttribute('aria-label', `Botar ${memberTitle.name} na cesta`);
    add.addEventListener('click', () => toggleCounter(memberTitle));
    return add;
  }

  function createSavedCollectionCard(savedTitle, collection, dialogId) {
    const title = memberTitleForViewer(savedTitle);
    const item = document.createElement('article'); item.className = 'counter-item saved-title-item';
    const image = document.createElement('img'); image.alt = ''; image.className = 'saved-title-cover'; image.addEventListener('error', () => { image.src = COVER_PLACEHOLDER_URL; }, { once: true });
    image.addEventListener('click', () => openSavedTitleFromOrigin(title, { source: collection, dialogId, mode: state.mode }));
    const text = document.createElement('div');
    const name = document.createElement('strong'); name.className = 'saved-title-name'; name.tabIndex = 0; name.textContent = title.name;
    const openInspector = () => openSavedTitleFromOrigin(title, { source: collection, dialogId, mode: state.mode });
    name.addEventListener('click', openInspector);
    name.addEventListener('keydown', (event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); openInspector(); } });
    const meta = document.createElement('time'); meta.dateTime = title.addedAt || '';
    text.append(name, meta);
    refreshSavedTitleCard(title, { image, name, meta });
    const actions = document.createElement('div'); actions.className = 'saved-title-actions';
    actions.append(createSavedCollectionBasketAction(title), createSavedCollectionRemoveAction(title, collection));
    item.append(image, text, actions);
    hydrateSavedTitleCard(title, item, { image, name, meta });
    return item;
  }

  function renderAccountSavedCollections() {
    for (const [collection, listId, label] of [['watch_later', 'account-watch-later-list', 'Assistir depois'], ['favorite', 'account-favorites-list', 'Favoritos']]) {
      const list = $(`#${listId}`);
      list.replaceChildren();
      const entries = savedCollectionEntries(collection);
      if (!entries.length) { list.textContent = `${label} está vazia.`; continue; }
      entries.slice(0, 3).forEach((savedTitle) => {
        list.append(createSavedCollectionCard(savedTitle, collection, 'account-dialog'));
      });
    }
  }

  function renderSavedTabs() {
    document.querySelectorAll('.saved-collection-tabs [data-collection]').forEach((tab) => {
      const selected = tab.dataset.collection === activeSavedCollection;
      tab.setAttribute('aria-selected', String(selected));
      tab.classList.toggle('is-active', selected);
    });
  }

  function syncTitleSavedActions() {
    if (!activeViewerTitle) return;
    const collections = savedTitleCollections(activeViewerTitle);
    activeVhsViewer?.setSavedCollections(collections);
    document.querySelectorAll('[data-saved-collection]').forEach((button) => {
      const collection = button.dataset.savedCollection;
      const active = collections.has(collection);
      button.setAttribute('aria-pressed', String(active));
      button.classList.toggle('is-active', active);
      button.textContent = collection === 'favorite' ? '★' : '＋';
      button.setAttribute('aria-label', `${active ? 'Remover' : 'Adicionar'} ${collection === 'favorite' ? 'dos Favoritos' : 'de Assistir depois'}`);
    });
  }

  function createSavedActions(title) {
    const actions = document.createElement('div');
    actions.className = 'saved-row-actions';
    const collections = savedTitleCollections(title);
    for (const [collection, symbol, label] of [['watch_later', '＋', 'Assistir depois'], ['favorite', '★', 'Favoritos']]) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'saved-icon-action';
      button.textContent = symbol;
      button.setAttribute('aria-pressed', String(collections.has(collection)));
      button.setAttribute('aria-label', `${collections.has(collection) ? 'Remover' : 'Adicionar'} ${label}: ${title.name}`);
      button.addEventListener('click', () => saveTitleCollection(title, collection));
      actions.append(button);
    }
    return actions;
  }

  function renderWatchlist() {
    const list = $('#watchlist-list');
    list.replaceChildren();
    renderSavedTabs();
    const label = activeSavedCollection === 'favorite' ? 'Favoritos' : 'Assistir depois';
    const entries = savedCollectionEntries(activeSavedCollection);
    const localOnly = !state.member.signedIn || !state.member.profile;
    $('#watchlist-status').textContent = localOnly
      ? `${entries.length} título(s) em ${label}. Esta lista fica salva neste navegador; entre para sincronizar.`
      : `${entries.length} título(s) em ${label}.`;
    if (!entries.length) { list.textContent = `${label} está vazia.`; return; }
    entries.forEach((savedTitle) => {
      list.append(createSavedCollectionCard(savedTitle, activeSavedCollection, 'watchlist-dialog'));
    });
  }

  function openAccount(message = '') {
    if (state.member.profile) usernameEditing = false;
    renderAccount();
    if (message) $('#account-status').textContent = message;
    if (!$('#account-dialog').open) $('#account-dialog').showModal();
  }

  async function pairTvFromWeb() {
    const code = window.prompt('Digite o código de 6 números que aparece na TV:')?.replace(/\D/g, '') || '';
    if (!/^\d{6}$/.test(code)) {
      $('#account-tv-pair-status').textContent = 'Digite o código de 6 números exibido na TV.';
      return;
    }
    const button = $('#account-tv-pair');
    button.disabled = true;
    $('#account-tv-pair-status').textContent = 'Autorizando esta TV…';
    try {
      const result = await window.LocadoraAccount.request('/v1/tv/pairing/authorize', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code }),
      });
      $('#account-tv-pair-status').textContent = `TV conectada como ${result.username || state.member.profile?.username || 'este usuário'}.`;
    } catch (error) {
      $('#account-tv-pair-status').textContent = error.message || 'Não foi possível conectar a TV.';
    } finally { button.disabled = false; }
  }

  function openWatchlist(collection = activeSavedCollection) { activeSavedCollection = collection; renderWatchlist(); if (!$('#watchlist-dialog').open) $('#watchlist-dialog').showModal(); }

  async function saveTitleCollection(title, collection, { confirm = false } = {}) {
    if (!['watch_later', 'favorite'].includes(collection)) return;
    const active = savedTitleCollections(title).has(collection);
    try {
      const remote = serializeRentalTitle(title);
      if (!remote) throw new Error('This title does not have a canonical TMDB record yet');
      if (!state.member.signedIn || !state.member.profile) {
        toggleLocalSavedCollection(title, collection);
        if (!active && confirm) showSavedCollectionAdded(title, collection);
        return;
      }
      requireMember();
      const path = active
        ? `/v1/collections/${collection}/${remote.type}/${remote.tmdbId}`
        : `/v1/collections/${collection}`;
      const result = await window.LocadoraAccount.request(path, active
        ? { method: 'DELETE' }
        : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title: remote, collection, source: 'locadora' }) });
      const key = canonicalTitleKey(title);
      if (active) {
        state.member.savedTitles = state.member.savedTitles.filter((item) => canonicalTitleKey(item) !== key || (Array.isArray(item.collections) ? !item.collections.includes(collection) : item.collection !== collection));
      } else if (result.membership) {
        state.member.savedTitles = [...state.member.savedTitles, result.membership];
      }
      renderAccount();
      renderWatchlist();
      syncTitleSavedActions();
      if (!active && result.membership && confirm) showSavedCollectionAdded(title, collection);
      try { await refreshMemberData(); }
      catch { $('#watchlist-status').textContent = 'Atualizado. A lista será sincronizada quando a conexão voltar.'; }
      renderWatchlist();
      syncTitleSavedActions();
    } catch (error) {
      if (error.code === 'CATALOGUE_TITLE_BLOCKED' || error.message === 'That title is no longer available in the catalogue') {
        title.unavailable = true;
        state.member.savedTitles = state.member.savedTitles.filter((item) => canonicalTitleKey(item) !== canonicalTitleKey(title));
        renderAccount();
        renderWatchlist();
        syncTitleSavedActions();
        $('#watchlist-status').textContent = 'Essa fita foi retirada da prateleira e não pode ser salva.';
        return;
      }
      if (!serializeRentalTitle(title)) { $('#watchlist-status').textContent = error.message; return; }
      toggleLocalSavedCollection(title, collection);
      $('#watchlist-status').textContent = `Salvo neste navegador. O servidor não respondeu (${error.message}).`;
      if (!active && confirm) showSavedCollectionAdded(title, collection);
    }
  }

  function saveWatchlist(title) { return saveTitleCollection(title, 'watch_later'); }


  async function initMemberAccount() {
    try {
      const accountState = await window.LocadoraAccount.init();
      state.member = { ...state.member, ...accountState };
      renderAccount();
      await refreshAdminAccess();
      if (accountState.signedIn) {
        await refreshMemberData();
        await resumePendingRental();
      }
      window.LocadoraAccount.onChange(async (next) => {
        memberSessionVersion += 1;
        pendingReturns.clear();
        const signedOut = state.member.signedIn && !next.signedIn;
        state.member = { ...state.member, ...next, ...(signedOut ? { profile: null, watchlist: [], savedTitles: [], history: [], historyHasMore: false } : {}) };
        if (signedOut) {
          state.rental = { rented: null, returned: [] };
          pendingRental = false;
          balconySelection = null;
          saveCounter();
          renderBalconyPanel();
          renderReturnPanel();
          refreshBalcony();
        }
        renderAccount();
        await refreshAdminAccess();
        if (next.signedIn) {
          await refreshMemberData();
          await resumePendingRental();
        }
      });
    } catch (error) {
      $('#account-status').textContent = error.message;
      renderAccount();
    }
  }

  async function refreshAdminAccess() {
    state.admin = false;
    if (state.member.signedIn !== true) {
      if (state.mode === 'normal' && state.titles.length) renderShelf(state.titles, state.stand, false);
      return;
    }
    try {
      await window.LocadoraAccount.request('/v1/admin/users');
      state.admin = true;
    } catch {
      state.admin = false;
    }
    if (state.mode === 'normal' && state.titles.length) renderShelf(state.titles, state.stand, false);
  }

  function loadLighting() {
    try { return normalizeLighting(JSON.parse(localStorage.getItem('locadora.immersiveLighting') || '{}')); }
    catch { return { ...DEFAULT_LIGHTING }; }
  }

  function immersiveVisuals() {
    const genre = genres[state.genreIndex];
    const providers = state.providers.map((id) => state.providerRegistry.find((provider) => provider.id === id)).filter(Boolean);
    return { theme: getGenreTheme(genre.theme), lighting: { ...state.lighting, color: kelvinToRgb(state.lighting.warmth) }, providers, ignoreStoreYear: state.ignoreStoreYear, sort: effectiveSort(), sortChoices: sortOptionsForContext().map((value) => [value, t(SORT_LABEL_KEYS[value])]) };
  }

  async function loadProviderRegistry() {
    try {
      const { providers } = await api('/api/providers');
      state.providerRegistry = providers;
      immersiveShelf?.setVisuals(immersiveVisuals());
    } catch { /* Provider controls retain their local fallback state. */ }
  }

  function syncLightingControls() {
    document.querySelectorAll('[data-lighting-control="brightness"]').forEach((input) => { input.value = state.lighting.brightness; });
    document.querySelectorAll('[data-lighting-control="warmth"]').forEach((input) => { input.value = state.lighting.warmth; });
    document.querySelectorAll('[data-lighting-output="brightness"]').forEach((output) => { output.textContent = `${state.lighting.brightness}%`; });
    document.querySelectorAll('[data-lighting-output="warmth"]').forEach((output) => { output.textContent = `${state.lighting.warmth}K`; });
  }

  function setLighting(nextLighting) {
    state.lighting = normalizeLighting(nextLighting);
    localStorage.setItem('locadora.immersiveLighting', JSON.stringify(state.lighting));
    syncLightingControls();
    immersiveShelf?.setVisuals(immersiveVisuals());
  }

  const pendingPublicRequests = new Map();

  async function api(path, options = {}) {
    const url = window.locadoraApiUrl(path);
    const method = String(options.method || 'GET').toUpperCase();
    const deduplicate = method === 'GET' && !options.signal;
    if (deduplicate && pendingPublicRequests.has(url)) return pendingPublicRequests.get(url);
    const request = (async () => {
      const response = await fetch(url, options);
      const body = await response.json().catch(() => ({}));
      if (!response.ok) {
        const error = new Error(body.error || `Request failed (${response.status})`);
        error.status = response.status;
        error.code = body.code || '';
        throw error;
      }
      return body;
    })();
    if (!deduplicate) return request;
    pendingPublicRequests.set(url, request);
    try { return await request; }
    finally { pendingPublicRequests.delete(url); }
  }

  async function pruneBlockedLocalTitles() {
    const candidates = state.counter.filter((title) => !title.unavailable);
    if (!candidates.length) return;
    const blocked = new Set();
    await Promise.all(candidates.map(async (title) => {
      try {
        await api(`/api/meta?${new URLSearchParams({ type: title.type, id: title.id, locale: state.locale })}`);
      } catch (error) {
        if (error.status === 404 && error.message === 'Catalogue title unavailable') blocked.add(canonicalTitleKey(title));
      }
    }));
    if (!blocked.size) return;
    state.counter = state.counter.filter((title) => !blocked.has(canonicalTitleKey(title)));
    if (balconySelection) balconySelection = prepareCounterSelection(balconySelection.filter((title) => !blocked.has(canonicalTitleKey(title))));
    saveCounter();
    syncTitleBasketAction();
    if ($('#basket-dialog').open) renderBasket();
    if ($('#balcony-dialog').open) renderBalconyPanel();
    $('#basket-status').textContent = 'Uma fita retirada da prateleira foi removida da sua Cesta.';
    $('#balcony-panel-status').textContent = 'Uma fita retirada da prateleira foi removida da decisão.';
  }

  async function syncCataloguePolicy() {
    if (cataloguePolicySync) return cataloguePolicySync;
    cataloguePolicySync = (async () => {
      try {
        const body = await api('/api/catalogue-policy');
        const version = Number(body?.version);
        if (!Number.isInteger(version) || version < 0) return;
        const firstRead = cataloguePolicyVersion === null;
        const changed = !firstRead && cataloguePolicyVersion !== version;
        cataloguePolicyVersion = version;
        if (firstRead || changed) await pruneBlockedLocalTitles();
      } catch { /* Older/local public Workers may not expose policy versions yet. */ }
      finally { cataloguePolicySync = null; }
    })();
    return cataloguePolicySync;
  }

  function openCatalogSearch(preserve = false) {
    if (!preserve) {
      $('#catalog-search-results').replaceChildren();
      $('#catalog-search-status').textContent = state.locale === 'pt-BR' ? 'Digite ao menos duas letras.' : 'Type at least two letters.';
    }
    if (!catalogSearchDialog.open) catalogSearchDialog.showModal();
    $('#catalog-search-input').focus();
  }

  function showBasketDonationNotice() {
    sessionSupport.openDonation();
  }

  // A person result row: portrait, name, department, and one action that opens the existing person
  // window (openPerson), which then offers the filmography and "Ver como estante".
  function renderPersonSearchResult(person, results) {
    const item = document.createElement('article'); item.className = 'counter-item';
    const open = () => { if (catalogSearchDialog.open) catalogSearchDialog.close(); openPerson({ id: String(person.id), name: person.name, department: person.department, profile: person.profile }); };
    const image = document.createElement('img'); image.alt = ''; image.src = person.profile ? window.locadoraPosterUrl(person.profile) : COVER_PLACEHOLDER_URL; image.addEventListener('error', () => { image.src = COVER_PLACEHOLDER_URL; }, { once: true });
    const text = document.createElement('div'); const name = document.createElement('strong'); name.textContent = person.name; const meta = document.createElement('span'); meta.textContent = departmentLabel(person.department); text.append(name, meta);
    const actions = document.createElement('div'); actions.className = 'return-choices';
    const view = document.createElement('button'); view.type = 'button'; view.id = `search-person-${person.id}`; view.textContent = state.locale === 'pt-BR' ? 'Ver ficha' : 'View profile';
    view.addEventListener('click', open);
    makeTitleClickable(image, `${state.locale === 'pt-BR' ? 'Abrir ficha de' : 'Open profile for'} ${person.name}`, open);
    makeTitleClickable(name, `${state.locale === 'pt-BR' ? 'Abrir ficha de' : 'Open profile for'} ${person.name}`, open);
    actions.append(view);
    item.append(image, text, actions); results.append(item);
  }

  async function searchCatalog() {
    const input = $('#catalog-search-input');
    const query = input.value.trim();
    const status = $('#catalog-search-status');
    const results = $('#catalog-search-results');
    results.replaceChildren();
    if (query.length < 2) { status.textContent = state.locale === 'pt-BR' ? 'Digite ao menos duas letras.' : 'Type at least two letters.'; return; }
    // The people switch turns the same input into a person lookup; with it off the title search is
    // unchanged. Loading / count / empty / error statuses mirror the title branch.
    const peopleMode = Boolean($('#catalog-search-people')?.checked);
    status.textContent = state.locale === 'pt-BR' ? 'Consultando o catálogo…' : 'Searching the catalogue…';
    try {
      if (peopleMode) {
        const { people = [] } = await api(`/api/person-search?${new URLSearchParams({ q: query, locale: state.locale })}`);
        status.textContent = people.length ? `${people.length} ${t('peopleFound')}` : t('noPeopleFound');
        people.forEach((person) => renderPersonSearchResult(person, results));
        return;
      }
      const { titles = [] } = await api(`/api/search?${new URLSearchParams({ q: query, locale: state.locale })}`);
      status.textContent = titles.length ? (state.locale === 'pt-BR' ? `${titles.length} fita(s) encontrada(s).` : `${titles.length} tape(s) found.`) : (state.locale === 'pt-BR' ? 'Nenhuma fita encontrada.' : 'No tapes found.');
      titles.forEach((title) => {
        const item = document.createElement('article'); item.className = 'counter-item';
        const image = document.createElement('img'); image.alt = ''; image.src = title.poster ? posterTextureUrl(title.poster) : COVER_PLACEHOLDER_URL; image.addEventListener('error', () => { image.src = COVER_PLACEHOLDER_URL; }, { once: true });
        const text = document.createElement('div'); const name = document.createElement('strong'); name.textContent = title.name; const meta = document.createElement('span'); meta.textContent = `${title.type === 'series' ? t('series') : t('movies')} · ${title.year || '—'}`; text.append(name, meta);
        const actions = document.createElement('div'); actions.className = 'return-choices';
        const inspect = document.createElement('button'); inspect.type = 'button'; inspect.id = `search-inspect-${title.type}-${title.id}`; inspect.textContent = state.locale === 'pt-BR' ? 'Ver fita' : 'View tape';
        const inspectSearchTitle = () => { returnToCatalogSearch = true; openTitleFromOrigin(title, { source: 'search', dialogId: 'catalog-search-dialog', focusId: inspect.id }, true, posterTextureUrl(title.poster || posterFallback(title))); };
        inspect.addEventListener('click', inspectSearchTitle);
        makeTitleClickable(image, `${state.locale === 'pt-BR' ? 'Inspecionar' : 'Inspect'} ${title.name}`, inspectSearchTitle);
        makeTitleClickable(name, `${state.locale === 'pt-BR' ? 'Inspecionar' : 'Inspect'} ${title.name}`, inspectSearchTitle);
        const add = document.createElement('button'); add.type = 'button'; add.className = 'primary-inline-action'; add.dataset.titleKey = `${title.type}:${title.id}`; add.textContent = isAtCounter(title) ? 'Tirar da cesta' : 'Botar na cesta'; add.disabled = !isAtCounter(title) && state.counter.length >= MAX_CESTA_TITLES; add.addEventListener('click', () => {
          const result = toggleCounter(title);
          const selectedKeys = new Set(state.counter.map((item) => `${item.type}:${item.id}`));
          results.querySelectorAll('.primary-inline-action').forEach((button) => {
            const selected = selectedKeys.has(button.dataset.titleKey);
            button.textContent = selected ? 'Tirar da cesta' : 'Botar na cesta';
            button.disabled = !selected && state.counter.length >= MAX_CESTA_TITLES;
          });
          status.textContent = basketMessage(result.reason);
        });
        actions.append(inspect, add, createSavedActions(title)); item.append(image, text, actions); results.append(item);
      });
    } catch { status.textContent = state.locale === 'pt-BR' ? 'O catálogo está indisponível agora.' : 'The catalogue is unavailable right now.'; }
  }

  function setYear(value, reload = true) {
    state.year = clampStoreYear(value);
    localStorage.setItem('locadora.year', state.year);
    $('#store-year-select').value = String(state.year);
    $('#immersive-year-select').value = String(state.year);
    storeAudio?.setYear(state.year).catch((error) => {
      syncAudioControls('music', false);
      setSettingsStatus(error.message);
    });
    if (reload) loadShelf();
  }

  function selectGenre(index, reload = true) {
    state.genreIndex = normalizeGenreIndex(index);
    localStorage.setItem('locadora.genre', state.genreIndex);
    $('#genre-select').value = String(state.genreIndex);
    $('#immersive-genre-select').value = String(state.genreIndex);
    if (reload) loadShelf();
  }

  function syncSortControls() {
    const select = $('#sort-select');
    if (!select) return;
    const options = sortOptionsForContext();
    const current = effectiveSort();
    select.replaceChildren(...options.map((value) => {
      const option = document.createElement('option');
      option.value = value;
      option.textContent = t(SORT_LABEL_KEYS[value]);
      return option;
    }));
    select.value = current;
    // A person stand has no sort: hide the whole field (the [hidden] rule wins over the grid).
    const field = select.closest('.browse-sort-select');
    if (field) field.hidden = options.length === 0;
  }

  function setSort(value, reload = true) {
    state.sort = normalizeSort(value);
    localStorage.setItem('locadora.sort', state.sort);
    syncSortControls();
    if (reload) loadShelf();
  }

  function syncSeriesControls() {
    for (const selector of ['#normal-series-toggle', '#immersive-series-toggle']) {
      const input = $(selector);
      if (input) input.checked = state.series;
    }
  }

  function setSeries(value, reload = true) {
    state.series = Boolean(value);
    localStorage.setItem('locadora.series', String(state.series));
    syncSeriesControls();
    if (reload) loadShelf();
  }

  function selectedProviderIds(container) {
    return [...container.querySelectorAll('[data-provider-id]:checked')].map((input) => input.dataset.providerId).sort();
  }

  function syncProviderControls() {
    document.querySelectorAll('[data-provider-id]').forEach((input) => { input.checked = state.providers.includes(input.dataset.providerId); });
    document.querySelectorAll('[data-provider-none]').forEach((input) => { input.checked = state.providerPreferenceSet && state.providers.length === 0; });
    const enabled = state.providers.length > 0;
    const credit = Boolean(state.credit);
    state.ignoreStoreYear = (enabled || credit) && state.ignoreStoreYear;
    for (const selector of ['#ignore-store-year', '#immersive-ignore-store-year']) {
      $(selector).checked = state.ignoreStoreYear;
      $(selector).disabled = !(enabled || credit);
    }
  }

  function setProviders(values, reload = true) {
    state.providers = [...new Set(values)].filter((id) => ['netflix', 'prime-video', 'max', 'disney-plus', 'globoplay', 'paramount-plus', 'apple-tv-plus', 'mubi', 'crunchyroll'].includes(id)).sort();
    state.providerPreferenceSet = true;
    localStorage.setItem('locadora.providers', JSON.stringify(state.providers));
    state.ignoreStoreYear = window.LocadoraSessionSupport.allYearsPreference(localStorage.getItem('locadora.ignoreStoreYear'));
    syncProviderControls();
    if (reload) loadShelf();
  }

  function handleProviderChange(event) {
    if (event.target.matches('[data-provider-none]')) {
      if (event.target.checked) setProviders([]);
      else syncProviderControls();
      return;
    }
    setProviders(selectedProviderIds(event.currentTarget));
  }

  function setIgnoreStoreYear(value, reload = true) {
    state.ignoreStoreYear = (state.providers.length > 0 || Boolean(state.credit)) && Boolean(value);
    localStorage.setItem('locadora.ignoreStoreYear', String(state.ignoreStoreYear));
    syncProviderControls();
    if (reload) loadShelf();
  }

  function applyImmersiveFilters() {
    const pickedYear = $('#immersive-year-select').value;
    const year = pickedYear === '' ? state.year : pickedYear;
    const genreIndex = Number($('#immersive-genre-select').value);
    const providers = selectedProviderIds($('#immersive-provider-checkboxes'));
    const ignoreStoreYear = $('#immersive-ignore-store-year').checked;
    const yearChanged = clampStoreYear(year) !== state.year;
    const genreChanged = genreIndex !== state.genreIndex;
    const providerChanged = providers.join(',') !== state.providers.join(',');
    const ignoreChanged = ignoreStoreYear !== state.ignoreStoreYear;
    if (!yearChanged && !genreChanged && !providerChanged && !ignoreChanged) return;
    // Year and genre belong to the aisle; provider and all-years filters stay inside the stand.
    if (yearChanged || genreChanged) leaveCreditStand();
    if (yearChanged) setYear(year, false);
    if (genreChanged) selectGenre(genreIndex, false);
    if (providerChanged) setProviders(providers, false);
    if (ignoreChanged) setIgnoreStoreYear(ignoreStoreYear, false);
    loadShelf();
  }

  // The browse menu (genre/year) is the store aisle, so applying it leaves a credit stand.
  function leaveCreditStand() {
    if (!state.credit) return false;
    state.credit = null;
    // A stand turns all-years on by design, but a genre shelf cannot ask for all-years without
    // streamings selected (the catalogue API rejects that pair), so drop it back to the store year.
    if (!state.providers.length) {
      state.ignoreStoreYear = false;
      localStorage.setItem('locadora.ignoreStoreYear', 'false');
    }
    return true;
  }

  function applyNormalMenuFilters() {
    const pickedYear = $('#store-year-select').value;
    const year = pickedYear === '' ? state.year : pickedYear;
    const genreIndex = Number($('#genre-select').value);
    // On a credit stand the sort field is hidden (no options): do not treat its empty value as a
    // sort change and do not clobber the aisle's saved sort preference.
    const sort = sortOptionsForContext().length ? normalizeSort($('#sort-select').value) : state.sort;
    const yearChanged = clampStoreYear(year) !== state.year;
    const genreChanged = genreIndex !== state.genreIndex;
    const sortChanged = sort !== state.sort;
    if (!yearChanged && !genreChanged && !sortChanged) return;
    leaveCreditStand();
    if (yearChanged) setYear(year, false);
    if (genreChanged) selectGenre(genreIndex, false);
    if (sortChanged) setSort(sort, false);
    loadShelf();
  }

  function renderSkeletons() {
    const grid = document.createElement('div');
    grid.className = 'shelf';
    grid.append(...Array.from({ length: 12 }, () => {
      const item = document.createElement('article');
      item.className = 'vhs-item';
      const box = document.createElement('span');
      box.className = 'vhs-case skeleton';
      item.append(box);
      return item;
    }));
    replaceShelfContents(grid);
  }

  function replaceShelfContents(...children) {
    shelf.querySelectorAll('.case-logo').forEach((image) => image.cancelLogoLoad?.());
    shelf.replaceChildren(...children);
  }

  function loadTitleMetadata(title) {
    const key = `${state.locale}:${title.type}:${title.id}`;
    const canonicalId = String(title.id || '');
    const canonicalType = title.type;
    return hydrateTitleMetadata(state.metadata, key, title, () => (
      api(`/api/meta?${new URLSearchParams({ type: title.type, id: title.id, locale: state.locale })}`).then(({ meta }) => meta)
    )).then((hydrated) => {
      // Metadata may carry an IMDb id; never let it replace the canonical TMDB identity used for rents/saves.
      if (String(canonicalId).startsWith('tmdb:')) hydrated.id = canonicalId;
      hydrated.type = hydrated.type || canonicalType;
      return hydrated;
    });
  }

  function renderShelf(titles, stand, append) {
    if (!append) replaceShelfContents();
    const section = document.createElement('section');
    section.className = 'shelf-stand';
    section.setAttribute('aria-label', `Stand ${stand + 1}`);
    const standNumber = document.createElement('span');
    standNumber.className = 'stand-number';
    standNumber.textContent = `Stand ${String(stand + 1).padStart(2, '0')}`;
    const grid = document.createElement('div');
    grid.className = 'shelf';
    const template = $('#case-template');
    titles.forEach((title) => {
      const node = template.content.cloneNode(true);
      const article = node.querySelector('.vhs-item');
      const button = node.querySelector('button');
      const image = node.querySelector('.case-cover');
      image.src = title.poster || posterFallback(title);
      image.alt = `${title.name} cover`;
      image.addEventListener('error', () => { image.src = posterFallback(title); }, { once: true });
      const logo = node.querySelector('.case-logo');
      if (title.logo) {
        const logoUrl = posterTextureUrl(title.logo);
        loadTapeLogo(logo, button, [logoUrl, title.logo]);
      }
      node.querySelector('.case-year').textContent = title.year || '—';
      node.querySelector('.case-label strong').textContent = title.name;
      node.querySelector('.case-label small').textContent = `${title.year || 'Year unknown'} · ${title.type === 'series' ? t('series') : t('movies')}`;
      const seriesBadge = node.querySelector('.case-series-badge');
      seriesBadge.hidden = title.type !== 'series';
      if (!seriesBadge.hidden) seriesBadge.setAttribute('aria-label', t('seriesBadge'));
      button.setAttribute('aria-label', `Inspect ${title.name}, ${title.year || 'year unknown'}`);
      const blockAction = node.querySelector('.vhs-block-action');
      blockAction.hidden = !state.admin;
      blockAction.textContent = '×';
      blockAction.title = t('removeFromShelf');
      blockAction.setAttribute('aria-label', `${t('removeFromShelf')} ${title.name}`);
      blockAction.addEventListener('click', (event) => { event.stopPropagation(); blockCatalogueTitle(title, blockAction); });
      button.addEventListener('click', () => openTitleFromOrigin(title, { source: 'shelf', mode: state.mode }, true, posterTextureUrl(image.currentSrc || image.src)));
      article.dataset.titleId = title.id;
      grid.append(node);
    });
    section.append(standNumber, grid);
    shelf.append(section);
  }

  async function blockCatalogueTitle(title, action) {
    const key = `${title.type}:${title.id}`;
    if (!state.admin || action?.disabled || blockActionInFlightKey === key) return;
    blockActionInFlightKey = key;
    if (action) action.disabled = true;
    const reason = window.prompt(`Motivo para retirar ${title.name} da prateleira:`)?.trim() || '';
    if (!reason) {
      blockActionInFlightKey = '';
      if (action) action.disabled = false;
      return;
    }
    try {
      await window.LocadoraAccount.request('/v1/admin/catalogue/blocks', {
        method: 'POST',
        body: JSON.stringify({ type: title.type, tmdbId: Number(title.tmdbId || String(title.id).replace(/^tmdb:/, '')), reason }),
      });
      state.titles = state.titles.filter((item) => `${item.type}:${item.id}` !== key);
      state.standCache.set(state.stand, { titles: state.titles, hasNextStand: state.hasNextStand });
      if (state.mode === 'normal') renderShelf(state.titles, state.stand, false);
      if (state.mode === 'immersive') refreshImmersive();
      $('#shelf-status').textContent = 'Título retirado desta estante.';
      if (titleDialog.open && `${activeViewerTitle?.type}:${activeViewerTitle?.id}` === key) titleDialog.close();
    } catch (error) {
      $('#shelf-status').textContent = error.message || 'Não foi possível bloquear este título.';
      if (action) action.disabled = false;
    } finally {
      blockActionInFlightKey = '';
      syncTitleOwnerAction();
    }
  }

  function posterFallback(title) {
    const label = encodeURIComponent(title.name.slice(0, 28));
    return `data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='300' height='450'%3E%3Crect width='100%25' height='100%25' fill='%23291e18'/%3E%3Crect x='20' y='20' width='260' height='410' fill='none' stroke='%23f2c744' stroke-width='5'/%3E%3Ctext x='150' y='205' text-anchor='middle' fill='%23f5e8c8' font-family='sans-serif' font-weight='bold' font-size='22'%3E${label}%3C/text%3E%3Ctext x='150' y='245' text-anchor='middle' fill='%23d7432f' font-family='monospace' font-size='16'%3ELOCADORA%3C/text%3E%3C/svg%3E`;
  }

  function posterTextureUrl(source) {
    if (!source || source.startsWith('data:') || source.startsWith(location.origin)) return source;
    return window.locadoraPosterUrl(source);
  }

  const LOGO_LOAD_ATTEMPTS = 6;
  const LOGO_RETRY_DELAYS = [1200, 4000, 12000, 30000, 60000];
  const LOGO_LOAD_TIMEOUT_MS = 12000;

  function loadTapeLogo(image, tape, sources) {
    const urls = [...new Set(sources.filter(Boolean))];
    if (!urls.length) return;
    image.cancelLogoLoad?.();
    let attempt = 0;
    let retryTimer = 0;
    let loadTimer = 0;
    let cancelled = false;
    const clearTimers = () => {
      if (retryTimer) window.clearTimeout(retryTimer);
      if (loadTimer) window.clearTimeout(loadTimer);
      retryTimer = 0;
      loadTimer = 0;
    };
    const clearListeners = () => {
      image.removeEventListener('load', handleLoad);
      image.removeEventListener('error', handleError);
    };
    const handleLoad = () => {
      if (cancelled) return;
      clearTimers();
      tape.classList.add('has-logo');
      image.classList.toggle('is-landscape', (image.naturalWidth || 0) > (image.naturalHeight || 0));
      clearListeners();
    };
    const retryLoad = () => {
      if (cancelled || retryTimer) return;
      if (loadTimer) window.clearTimeout(loadTimer);
      loadTimer = 0;
      tape.classList.remove('has-logo');
      attempt += 1;
      if (attempt >= LOGO_LOAD_ATTEMPTS) return clearListeners();
      retryTimer = window.setTimeout(tryLoad, LOGO_RETRY_DELAYS[Math.min(attempt - 1, LOGO_RETRY_DELAYS.length - 1)]);
    };
    const handleError = () => retryLoad();
    const tryLoad = () => {
      retryTimer = 0;
      if (cancelled) return;
      image.loading = 'eager';
      image.src = urls[attempt % urls.length];
      loadTimer = window.setTimeout(() => {
        if (image.complete && image.naturalWidth) handleLoad();
        else retryLoad();
      }, LOGO_LOAD_TIMEOUT_MS);
    };
    image.cancelLogoLoad = () => {
      cancelled = true;
      clearTimers();
      clearListeners();
    };
    image.addEventListener('load', handleLoad);
    image.addEventListener('error', handleError);
    tryLoad();
  }

  // Lazy background logo enrichment: fetch metadata for each shelf title so its logo
  // (styled wordmark) can replace the plain spine/tile label. Cached per session.
  const LOGO_METADATA_ATTEMPTS = 4;
  const LOGO_METADATA_RETRY_DELAYS = [1500, 5000, 15000];
  let logoHydrationToken = 0;
  async function hydrateTapeLogos() {
    const titles = (state.titles || []).slice(0, 40);
    if (!titles.length) return;
    const token = ++logoHydrationToken;
    const CONCURRENCY = 4;
    let pending = titles;
    for (let attempt = 0; attempt < LOGO_METADATA_ATTEMPTS && pending.length && token === logoHydrationToken; attempt += 1) {
      if (attempt) {
        await new Promise((resolve) => window.setTimeout(resolve, LOGO_METADATA_RETRY_DELAYS[attempt - 1]));
        if (token !== logoHydrationToken) return;
      }
      let cursor = 0;
      const retry = [];
      const worker = async () => {
        while (cursor < pending.length && token === logoHydrationToken) {
          const title = pending[cursor++];
          try {
            if (!title.logo) await loadTitleMetadata(title);
            if (token !== logoHydrationToken) return;
            if (!title.logo) continue;
            const logoUrl = posterTextureUrl(title.logo);
            immersiveShelf?.setLogo?.(title.id, logoUrl, title.logo);
            const tile = shelf?.querySelector(`.vhs-item[data-title-id="${CSS.escape(title.id)}"]`);
            const vhs = tile?.querySelector('.vhs-case');
            const logoImg = tile?.querySelector('.case-logo');
            if (vhs && logoImg) loadTapeLogo(logoImg, vhs, [logoUrl, title.logo]);
          } catch {
            if (token === logoHydrationToken) retry.push(title);
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(CONCURRENCY, pending.length) }, worker));
      pending = retry;
    }
  }

  function vhsAssets(title, posterUrl = posterTextureUrl(title.poster || posterFallback(title))) {
    return {
      posterUrl,
      backdropUrl: posterTextureUrl(title.background),
      logoUrl: posterTextureUrl(title.logo),
    };
  }

  function immersiveTitles() {
    return state.titles.map((title) => ({
      ...title,
      posterUrl: title.poster || posterFallback(title),
      posterFallbackUrl: posterTextureUrl(title.poster || posterFallback(title)),
      logoUrl: posterTextureUrl(title.logo),
      logoFallbackUrl: title.logo || '',
    }));
  }

  function refreshImmersive(direction = 0) {
    if (!immersiveShelf) return;
    const roomLabel = shelfRoomLabel();
    if (direction) immersiveShelf.transition(immersiveTitles(), roomLabel, state.year, state.type, state.stand, direction, immersiveVisuals());
    else immersiveShelf.update(immersiveTitles(), roomLabel, state.year, state.type, state.stand, immersiveVisuals());
    $('#immersive-status').textContent = state.titles.length ? `Stand ${state.stand + 1} · ${Math.min(state.titles.length, 40)} ${t('tapesFound')}` : t('emptyTitle');
  }

  function syncImmersiveStandControls() {
    $('#immersive-previous-stand').hidden = state.stand === 0;
    $('#immersive-next-stand').hidden = !state.hasNextStand;
  }

  function goToCachedStand(stand, direction) {
    const cached = state.standCache.get(stand);
    if (!cached) return false;
    state.stand = stand;
    state.titles = cached.titles;
    state.hasNextStand = cached.hasNextStand;
    refreshImmersive(direction);
    syncImmersiveStandControls();
    hydrateTapeLogos();
    return true;
  }

  function goToPreviousStand() {
    const previousStand = state.stand - 1;
    if (previousStand < 0) return;
    if (!goToCachedStand(previousStand, -1)) loadShelf(previousStand, false, -1, true);
  }

  function goToNextStand() {
    if (!goToCachedStand(state.stand + 1, 1)) loadShelf(state.stand + 1, true, 1);
  }

  async function mountImmersive() {
    const token = ++immersiveToken;
    const stage = $('#immersive-stage');
    stage.textContent = '';
    $('#immersive-status').textContent = 'Building the display…';
    try {
      const { createImmersiveShelf } = await import('./immersive-shelf.mjs');
      if (state.mode !== 'immersive' || token !== immersiveToken) return;
      immersiveShelf = createImmersiveShelf({
        container: stage,
        titles: immersiveTitles(),
        genre: shelfRoomLabel(),
        year: state.year,
        type: state.type,
        stand: state.stand,
        ...immersiveVisuals(),
        plaqueOptions: { genres: genres.map(genreLabel), go: t('go'), allYears: t('allYears'), allProviders: state.locale === 'pt-BR' ? 'TODOS' : 'ALL', ignoreStoreYear: state.ignoreStoreYear, allowAllYears: state.providers.length > 0, genreLabel: t('genre'), yearLabel: t('year'), sort: effectiveSort(), sortChoices: sortOptionsForContext().map((value) => [value, t(SORT_LABEL_KEYS[value])]), sortLabel: t('sort') },
        onConfigure: (draft) => {
          const genreIndex = genres.findIndex((genre) => genreLabel(genre) === draft.genre);
          // On a credit stand the plaque's genre field shows the stand label ("Estante: Fulano"),
          // which matches no aisle genre. That means "genre untouched", not an invalid aisle: a -1
          // here used to be written as state.genreIndex and break every later shelf load.
          const genreChanged = genreIndex !== -1 && genreIndex !== state.genreIndex;
          const yearChanged = clampStoreYear(draft.year) !== state.year;
          const sortOptions = sortOptionsForContext();
          const sortChanged = sortOptions.length > 0 && normalizeSort(draft.sort) !== state.sort;
          // The plaque is the 3D aisle menu: applying it leaves a credit stand the same way the 2D
          // pickers do, otherwise the shelf stays pinned to the person.
          if (genreChanged || yearChanged || sortChanged) leaveCreditStand();
          setYear(draft.year, false);
          if (genreIndex !== -1) selectGenre(genreIndex, false);
          if (sortOptions.length > 0) setSort(draft.sort, false);
          setIgnoreStoreYear(draft.ignoreStoreYear, false);
          loadShelf();
        },
        onSelect: (title, posterUrl) => openTitleFromOrigin(title, { source: 'shelf', mode: 'immersive' }, true, posterUrl),
        onSwipe: (direction) => { if (direction < 0) goToPreviousStand(); else goToNextStand(); },
      });
      stage.querySelector('.immersive-canvas')?.focus();
      $('#immersive-browse-panel').classList.add('plaque-keyboard-controls');
      $('#immersive-status').textContent = state.titles.length ? `Stand ${state.stand + 1} · ${Math.min(state.titles.length, 40)} ${t('tapesFound')}` : t('emptyTitle');
      syncImmersiveStandControls();
      hydrateTapeLogos();
    } catch (error) {
      if (token !== immersiveToken) return;
      $('#immersive-browse-panel').classList.remove('plaque-keyboard-controls');
      setMode('normal');
      $('#shelf-status').textContent = 'O modo 3D não está disponível. Você voltou para a estante 2D.';
    }
  }

  function setImmersiveHudCollapsed(collapsed) {
    const hud = $('#immersive-hud');
    hud.classList.toggle('is-collapsed', Boolean(collapsed));
    $('#immersive-hud-toggle').setAttribute('aria-expanded', String(!collapsed));
    $('#immersive-hud-toggle').setAttribute('aria-label', collapsed ? 'Abrir menu da estante' : 'Fechar menu da estante');
    if (collapsed) {
      setImmersiveFilters(false);
      setImmersiveSettings(false);
    }
  }

  function setImmersiveFilters(open) {
    const expanded = state.mode === 'immersive' && Boolean(open);
    $('#immersive-filters').hidden = !expanded;
    $('#immersive-filters-toggle').setAttribute('aria-expanded', String(expanded));
    if (expanded) setImmersiveSettings(false);
  }

  function setImmersiveSettings(open) {
    const expanded = state.mode === 'immersive' && Boolean(open);
    $('#immersive-settings').hidden = !expanded;
    $('#immersive-settings-toggle').setAttribute('aria-expanded', String(expanded));
    if (expanded) {
      $('#immersive-filters').hidden = true;
      $('#immersive-filters-toggle').setAttribute('aria-expanded', 'false');
    }
  }

  function setNormalFilters(open) {
    const expanded = Boolean(open);
    $('#normal-provider-filters').hidden = !expanded;
    $('#normal-filters-toggle').setAttribute('aria-expanded', String(expanded));
    if (expanded) setNormalSettings(false);
  }

  function setNormalSettings(open) {
    const expanded = state.mode === 'normal' && Boolean(open);
    $('#normal-settings').hidden = !expanded;
    $('#normal-settings-toggle').setAttribute('aria-expanded', String(expanded));
    if (expanded) {
      $('#normal-provider-filters').hidden = true;
      $('#normal-filters-toggle').setAttribute('aria-expanded', 'false');
    }
  }

  function setMobileMenu(open) {
    const expanded = Boolean(open);
    $('#store-header').classList.toggle('is-mobile-menu-open', expanded);
    $('#mobile-menu-toggle').setAttribute('aria-expanded', String(expanded));
    $('#mobile-menu-toggle').setAttribute('aria-label', expanded ? 'Fechar menu' : 'Abrir menu');
    if (!expanded) setNormalSettings(false);
  }

  function setSettingsStatus(message) {
    $('#immersive-status').textContent = message;
    $('#normal-settings-status').textContent = message;
  }

  function syncAudioControls(channel, active = storeAudio?.isActive(channel)) {
    document.querySelectorAll(`[data-audio-toggle="${channel}"]`).forEach((button) => {
      button.setAttribute('aria-pressed', String(Boolean(active)));
      button.textContent = t(channel === 'ambience' ? 'storeAmbience' : 'storeMusic');
    });
  }

  async function toggleStoreAudio(channel) {
    try {
      if (!storeAudio) throw new Error('This browser cannot play store audio.');
      const active = await storeAudio.toggle(channel);
      syncAudioControls(channel, active);
    } catch (error) {
      syncAudioControls(channel, false);
      setSettingsStatus(error.message);
    }
  }

  async function selectMusicTrack(event) {
    const trackId = event.currentTarget.value;
    document.querySelectorAll('[data-music-track]').forEach((select) => { select.value = trackId; });
    try {
      const active = await storeAudio?.setMusicTrack(trackId);
      if (!active) return;
      syncAudioControls('music', true);
    } catch (error) {
      syncAudioControls('music', false);
      setSettingsStatus(error.message);
    }
  }

  function setStoreAudioVolume(channel, percent) {
    storeAudio?.setVolume(channel, percent / 100);
    document.querySelectorAll(`[data-audio-volume="${channel}"]`).forEach((input) => { input.value = percent; });
    document.querySelectorAll(`[data-audio-volume-output="${channel}"]`).forEach((output) => { output.textContent = `${percent}%`; });
  }

  function setMode(mode) {
    state.mode = ['immersive', 'balcony'].includes(mode) ? mode : 'normal';
    const immersive = state.mode === 'immersive';
    const isBalcony = state.mode === 'balcony';
    if (isBalcony && balconySelection === null) beginCounterDecision();
    $('#normal-mode').hidden = immersive || isBalcony;
    $('#immersive-room').hidden = !immersive;
    $('#balcony-room').hidden = !isBalcony;
    document.body.classList.toggle('is-immersive', immersive || isBalcony);
    document.body.dataset.storeMode = mode;
    setImmersiveSettings(false);
    setNormalSettings(false);
    $('#immersive-toggle').textContent = immersive ? t('return') : t('immersiveMode');
    $('#immersive-toggle').setAttribute('aria-pressed', String(immersive));
    if (immersive) {
      balcony?.dispose();
      balcony = null;
      $('#balcony-stage').replaceChildren();
      const mobileShelf = window.matchMedia('(max-width: 600px)').matches;
      setImmersiveHudCollapsed(mobileShelf);
      setImmersiveFilters(!mobileShelf);
      mountImmersive();
    }
    else if (isBalcony) {
      immersiveToken += 1;
      immersiveShelf?.dispose();
      immersiveShelf = null;
      $('#immersive-stage').replaceChildren();
      mountBalcony();
    }
    else {
      immersiveToken += 1;
      immersiveShelf?.dispose();
      immersiveShelf = null;
      $('#immersive-stage').replaceChildren();
      balcony?.dispose();
      balcony = null;
      $('#balcony-stage').replaceChildren();
      $('#immersive-toggle').focus();
      if (state.titles.length) renderShelf(state.titles, state.stand, false);
      hydrateTapeLogos();
    }
  }

  function setLoadMoreShelfLoading(loading) {
    const button = $('#load-more-shelf');
    button.disabled = loading;
    button.classList.toggle('is-loading', loading);
    button.setAttribute('aria-busy', String(loading));
    button.textContent = t(loading ? 'openingStand' : 'loadStand');
  }

  async function loadShelf(stand = 0, append = false, transitionDirection = 0, preserveStandHistory = false) {
    if (state.request) state.request.abort();
    const controller = new AbortController();
    state.request = controller;
    const genre = genres[state.genreIndex];
    const aisle = String(state.genreIndex + 1).padStart(2, '0');
    const providerNames = { netflix: 'Netflix', 'prime-video': 'Prime Video', max: 'Max', 'disney-plus': 'Disney+', globoplay: 'Globoplay', 'paramount-plus': 'Paramount+', 'apple-tv-plus': 'Apple TV+', mubi: 'MUBI', crunchyroll: 'Crunchyroll' };
    const providerLabel = state.providers.map((id) => providerNames[id]).filter(Boolean).join(' + ');
    const yearLabel = state.ignoreStoreYear ? t('allYears') : `${state.year - 19}–${state.year}`;
    // The available sort choices follow the context: year is a person-stand order only.
    syncSortControls();
    const sortCaption = state.credit ? '' : `${t('sort')}: ${t(SORT_LABEL_KEYS[effectiveSort()])}`;
    const credit = state.credit;
    // A person stand is always movies + series; the aisle is mixed only when the visitor opted in.
    const mixedCaption = credit || state.series ? ` · ${t('shelfMixed')}` : '';
    if (credit) {
      $('#shelf-title').textContent = `${t('creditStand')}: ${credit.name}`;
      $('#shelf-caption').textContent = `${creditRoleLabel(credit)} · ${yearLabel}${mixedCaption}`;
    } else {
      $('#shelf-title').textContent = genreLabel(genre);
      $('#shelf-caption').textContent = `${t('aisle')} ${aisle} · ${providerLabel ? `${yearLabel} · ${providerLabel} · BR` : `${t('allCatalogues')} · ${yearLabel}`} · ${sortCaption}${mixedCaption}`;
    }
    $('#back-to-aisle').hidden = !credit;
    $('#immersive-back-to-aisle').hidden = !credit;
    $('#credit-stand-all-providers').hidden = true;
    $('#immersive-provider-summary').textContent = `${providerLabel || t('allCatalogues')} · ${state.ignoreStoreYear ? t('allYears') : `${t('storeYearCaption')} ${state.year}`}`;
    $('#shelf-status').textContent = append ? t('openingStand') : t('openingBoxes');
    $('#immersive-status').textContent = append ? t('openingStand') : t('openingBoxes');
    setLoadMoreShelfLoading(append);
    $('#immersive-previous-stand').disabled = true;
    $('#immersive-next-stand').disabled = true;
    immersiveShelf?.setLoading(shelfRoomLabel(), state.year, state.type, stand);
    shelf.hidden = false;
    shelf.setAttribute('aria-busy', 'true');
    emptyState.hidden = true;
    if (!append && !preserveStandHistory) {
      state.stand = 0;
      state.hasNextStand = false;
      state.standCache.clear();
      $('#load-more-shelf').hidden = true;
      renderSkeletons();
    }

    try {
      const useCreditStand = Boolean(state.credit);
      const params = useCreditStand
        ? new URLSearchParams({ person: state.credit.id, department: state.credit.department, job: state.credit.job || '', type: 'all', year: state.year, ignoreStoreYear: String(state.ignoreStoreYear), providers: state.credit.allProviders ? '' : state.providers.join(','), stand, sort: effectiveSort(), locale: state.locale })
        : new URLSearchParams({ genre: genre.genres.join(','), year: state.year, type: state.series ? 'all' : 'movie', stand, providers: state.providers.join(','), ignoreStoreYear: String(state.providers.length > 0 && state.ignoreStoreYear), sort: effectiveSort() });
      const endpoint = useCreditStand ? '/api/credit-stand' : '/api/shelf';
      const body = await api(`${endpoint}?${params}`, { signal: controller.signal });
      if (state.request !== controller) return;
      if (!append && !preserveStandHistory) state.renderedTitleKeys = new Set();
      const hasAnotherSourcePage = Boolean(body.hasNextStand);
      const nextTitles = preserveStandHistory ? body.titles : body.titles.filter((title) => {
        const key = `${title.type}:${title.id}`;
        if (state.renderedTitleKeys.has(key)) return false;
        state.renderedTitleKeys.add(key);
        return true;
      });
      if (!nextTitles.length) {
        if (!append && !preserveStandHistory) {
          showEmpty();
          refreshImmersive();
        }
        else $('#load-more-shelf').hidden = !hasAnotherSourcePage;
        return;
      }
      state.titles = nextTitles;
      state.stand = stand;
      state.hasNextStand = hasAnotherSourcePage;
      state.standCache.set(stand, { titles: state.titles, hasNextStand: hasAnotherSourcePage });
      if (state.mode === 'normal') renderShelf(state.titles, stand, append);
      refreshImmersive(transitionDirection);
      $('#shelf-status').textContent = append ? `${state.titles.length} ${t('moreTapes')}` : `${state.titles.length} ${t('tapesFound')}`;
      $('#load-more-shelf').hidden = !hasAnotherSourcePage;
      syncImmersiveStandControls();
      hydrateTapeLogos();
    } catch (error) {
      if (error.name === 'AbortError') return;
      if (!append && !preserveStandHistory) state.titles = [];
      $('#shelf-status').textContent = error.message;
      $('#immersive-status').textContent = error.message;
      if (!append && !preserveStandHistory) showEmpty();
    } finally {
      if (state.request === controller) {
        state.request = null;
        setLoadMoreShelfLoading(false);
      }
      shelf.setAttribute('aria-busy', 'false');
      $('#immersive-previous-stand').disabled = false;
      $('#immersive-next-stand').disabled = false;
    }
  }

  function showEmpty() {
    shelf.hidden = true;
    $('#load-more-shelf').hidden = true;
    emptyState.hidden = false;
    const emptyTitle = emptyState.querySelector('h3');
    const emptyBody = emptyState.querySelector('p');
    if (emptyTitle) emptyTitle.textContent = state.credit ? t('creditStandEmpty') : t('emptyTitle');
    if (emptyBody) emptyBody.textContent = t('emptyBody');
    $('#credit-stand-all-providers').hidden = !(state.credit && !state.credit.allProviders);
  }

  function isAtCounter(title) {
    return state.counter.some((item) => item.id === title.id && item.type === title.type);
  }

  function syncTitleBasketAction() {
    const basket = $('#title-detail .title-basket-action');
    if (!basket) return;
    basket.disabled = !isAtCounter(activeViewerTitle) && state.counter.length >= MAX_CESTA_TITLES;
    basket.textContent = isAtCounter(activeViewerTitle) ? 'Tirar da cesta' : state.counter.length >= MAX_CESTA_TITLES ? `Cesta cheia · ${MAX_CESTA_TITLES}/${MAX_CESTA_TITLES}` : 'Botar na cesta';
  }

  function basketMessage(reason) {
    if (reason === 'full') return `A cesta comporta no máximo ${MAX_CESTA_TITLES} fitas. Remova uma para escolher outra.`;
    if (reason === 'active_rental') return 'Você já tem um pacote ativo. Devolva as fitas antes de montar outro.';
    if (reason === 'added') return `Fita adicionada à cesta · ${state.counter.length} de ${MAX_CESTA_TITLES}.`;
    if (reason === 'removed') return `Fita retirada da cesta · ${state.counter.length} de ${MAX_CESTA_TITLES}.`;
    return 'Essa fita não pode ser adicionada agora.';
  }

  function animateBasketAdded() {
    ['#counter-open', '#immersive-basket-open'].forEach((selector) => {
      const basket = $(selector);
      if (!basket) return;
      basket.classList.remove('is-basket-added');
      void basket.offsetWidth;
      basket.classList.add('is-basket-added');
    });
  }

  let basketNoticeTimer;
  function showBasketAdded(title) {
    const notice = $('#basket-added-message');
    const dialogs = [...document.querySelectorAll('dialog[open]')];
    (dialogs.at(-1) || document.body).append(notice);
    notice.textContent = `“${title.name}” · ${t('basketAdded')}`;
    clearTimeout(basketNoticeTimer);
    basketNoticeTimer = setTimeout(() => { notice.textContent = ''; }, 3000);
  }

  function showSavedCollectionAdded(title, collection) {
    if (!collection || !title) return;
    const label = collection === 'favorite' ? 'Favoritos' : 'Assistir depois';
    $('#saved-added-message').textContent = `“${title.name}” foi adicionada a ${label}.`;
    const dialog = $('#saved-added-dialog');
    if (!dialog.open) dialog.showModal();
  }

  function toggleCounter(title) {
    if (title?.unavailable) {
      $('#basket-status').textContent = 'Essa fita foi retirada da prateleira e não pode voltar para a Cesta.';
      $('#balcony-panel-status').textContent = 'Essa fita foi retirada da prateleira e não pode voltar para a decisão.';
      return { titles: state.counter, changed: false, reason: 'unavailable' };
    }
    const result = updateRentalBasket(state.counter, title, state.rental.rented);
    state.counter = result.titles;
    if (balconySelection && result.changed) {
      balconySelection = result.reason === 'added'
        ? prepareCounterSelection([...balconySelection, title])
        : removeCounterSelection(balconySelection, title);
    }
    saveCounter();
    syncTitleBasketAction();
    const status = $('#balcony-panel-status');
    if (status) status.textContent = basketMessage(result.reason);
    const basketStatus = $('#basket-status');
    if (basketStatus) basketStatus.textContent = basketMessage(result.reason);
    if (result.reason === 'added') {
      animateBasketAdded();
      showBasketAdded(title);
    }
    if ($('#basket-dialog').open) renderBasket();
    if ($('#balcony-dialog').open) renderBalconyPanel();
    if ($('#returns-dialog').open) renderReturnPanel();
    if (state.mode === 'balcony') refreshBalcony();
    return result;
  }

  function requestRentalIdentity() {
    pendingRental = true;
    if ($('#balcony-dialog').open) $('#balcony-dialog').close();
    const message = !state.member.configured
      ? 'As contas de membro ainda não estão configuradas.'
      : !state.member.signedIn
        ? 'Entre para confirmar as fitas que já estão na sua cesta.'
        : 'Escolha seu nome público para confirmar este pacote.';
    openAccount(message);
  }

  async function rentCounter() {
    const decision = counterDecisionTitles();
    if (rentalRequestInFlight || !decision.length) { openRentalDesk(); return; }
    const available = availableRentalSlots();
    if (decision.length > available) {
      $('#balcony-panel-status').textContent = available
        ? `Você ainda pode alugar ${available} ${available === 1 ? 'fita' : 'fitas'}. Tire as outras da decisão antes de confirmar.`
        : 'Você atingiu seu limite de aluguéis. Devolva fitas ou ajuste o limite na Carteirinha.';
      openRentalDesk();
      return;
    }
    if (!state.member.configured || !state.member.signedIn || !state.member.profile) { requestRentalIdentity(); return; }
    const sessionVersion = memberSessionVersion;
    const button = $('#rent-counter');
    rentalRequestInFlight = true;
    button.disabled = true;
    button.textContent = 'Registrando pacote…';
    try {
      const titles = counterDecisionTitles().map(serializeRentalTitle);
      if (titles.some((title) => !title)) throw new Error('Todas as fitas precisam de um registro válido do catálogo. Tire e adicione novamente qualquer fita antiga.');
      const response = await window.LocadoraAccount.request('/v1/rentals', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ titles }) });
      if (!state.member.signedIn || sessionVersion !== memberSessionVersion) return;
      const rental = validateRentalResponse(response, titles);
      pendingRental = false;
      state.counter = [];
      balconySelection = null;
      state.rental.rented = rental?.rental ? { id: rental.rental.id, titles: (rental.rental.items || []).map(localRentalTitle) } : state.rental.rented;
      saveCounter();
      renderBalconyPanel();
      refreshBalcony();
      showRentalConfirmation(rental);
      try { await refreshMemberData(); }
      catch {
        $('#rental-confirmation-status').textContent += ' O pacote foi registrado; Minha conta será sincronizada quando a conexão voltar.';
      }
    } catch (error) {
      pendingRental = false;
      if (error.code === 'CATALOGUE_TITLE_BLOCKED' || error.message === 'That title is no longer available in the catalogue') {
        void syncCataloguePolicy();
      }
      $('#balcony-panel-status').textContent = error.message;
      openRentalDesk();
    } finally {
      rentalRequestInFlight = false;
      renderBalconyPanel();
    }
  }

  async function resumePendingRental() {
    if (!pendingRental || !state.member.signedIn || !counterDecisionTitles().length || rentalRequestInFlight) return;
    if (!state.member.profile) {
      openAccount('Falta só escolher seu nome público para confirmar este pacote.');
      return;
    }
    if ($('#account-dialog').open) $('#account-dialog').close();
    await rentCounter();
  }

  async function returnSelectedRentals() {
    if (!pendingReturns.size || returnRequestInFlight) return;
    const button = $('#return-selected-rentals');
    returnRequestInFlight = true;
    button.disabled = true;
    button.textContent = 'Devolvendo pacote…';
    try {
      requireMember();
      const sessionVersion = memberSessionVersion;
      const submitted = [...pendingReturns.entries()].map(([itemId, entry]) => ({ itemId, watchedStatus: entry.watchedStatus, title: entry.title }));
      const entries = submitted.map(({ itemId, watchedStatus }) => ({ itemId, watchedStatus }));
      const result = await submitRentalReturns(entries, (itemId, watchedStatus) => {
        if (!state.member.signedIn || sessionVersion !== memberSessionVersion) throw new Error('rental_session_changed');
        return window.LocadoraAccount.request(`/v1/rental-items/${itemId}/return`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ watchedStatus }),
        });
      });
      if (!state.member.signedIn || sessionVersion !== memberSessionVersion) return;
      for (const itemId of result.succeeded) pendingReturns.delete(itemId);
      const succeeded = new Set(result.succeeded);
      const rented = state.rental.rented;
      if (rented && succeeded.size) {
        rented.titles = rented.titles.filter((title) => !succeeded.has(title.rentalItemId));
        if (!rented.titles.length) state.rental.rented = null;
        saveCounter();
        renderAccountOverview();
        renderBalconyPanel();
        renderReturnPanel();
        refreshBalcony();
      }
      let syncFailed = false;
      try { await refreshMemberData(); }
      catch { syncFailed = true; }
      const returnedTitles = submitted
        .filter((entry) => succeeded.has(entry.itemId))
        .map((entry) => ({ ...entry.title, watchedStatus: entry.watchedStatus }));
      if (returnedTitles.length) showReturnConfirmation(returnedTitles, result.failed.length, syncFailed);
      $('#return-panel-status').textContent = (result.failed.length
        ? `${result.succeeded.length} fitas devolvidas; ${result.failed.length} não puderam ser devolvidas. As pendentes continuam marcadas para tentar de novo.`
        : 'Devolução registrada. As fitas voltaram para o acervo.')
        + (syncFailed ? ' Minha conta será sincronizada quando a conexão voltar.' : '');
    } catch (error) {
      $('#return-panel-status').textContent = error.message;
    } finally {
      returnRequestInFlight = false;
      button.disabled = false;
      renderReturnButton();
    }
  }

  function reviewReturnSuggestion(title) {
    window.requestAnimationFrame(() => openTitleReviews(memberTitleForViewer(title)));
  }

  function showReturnConfirmation(titles, failed = 0, syncFailed = false) {
    const dialog = $('#return-confirmation-dialog');
    const list = $('#return-confirmation-list');
    const status = $('#return-confirmation-status');
    list.replaceChildren();
    const niceCount = titles.length === 1 ? 'fita voltou' : 'fitas voltaram';
    status.textContent = `Boa sessão! ${titles.length} ${niceCount} para o acervo.${failed ? ` ${failed} não puderam ser devolvidas.` : ''}${syncFailed ? ' A conta será sincronizada quando a conexão voltar.' : ''}`;
    titles.forEach((title) => {
      const item = document.createElement('article'); item.className = 'counter-item return-confirmation-item';
      const image = document.createElement('img'); image.alt = ''; image.src = title.poster ? posterTextureUrl(title.poster) : COVER_PLACEHOLDER_URL; image.addEventListener('error', () => { image.src = COVER_PLACEHOLDER_URL; }, { once: true });
      const text = document.createElement('div');
      const name = document.createElement('strong'); name.textContent = title.name;
      const meta = document.createElement('span'); meta.textContent = `${title.year || '—'} · ${title.watchedStatus === 'watched' ? 'assistida' : title.watchedStatus === 'not_watched' ? 'não assistida' : 'sem confirmação'}`;
      text.append(name, meta);
      item.append(image, text);
      if (title.watchedStatus === 'watched') {
        const review = document.createElement('button'); review.type = 'button'; review.className = 'return-review-action'; review.textContent = '★ Avaliar'; review.setAttribute('aria-label', `Avaliar ${title.name}`);
        review.addEventListener('click', () => { dialog.close(); reviewReturnSuggestion(title); });
        item.append(review);
      }
      list.append(item);
    });
    if (!dialog.open) dialog.showModal();
  }

  function togglePendingReturn(title, checked) {
    if (!title.rentalItemId) return;
    const itemId = title.rentalItemId;
    if (checked) pendingReturns.set(itemId, { title, watchedStatus: pendingReturns.get(itemId)?.watchedStatus || 'unknown' });
    else pendingReturns.delete(itemId);
    renderReturnButton();
  }

  function updatePendingReturnStatus(title, watchedStatus) {
    if (!title.rentalItemId || !pendingReturns.has(title.rentalItemId)) return;
    pendingReturns.set(title.rentalItemId, { title, watchedStatus });
  }

  function renderReturnButton() {
    const button = $('#return-selected-rentals');
    if (!button) return;
    button.hidden = !state.rental.rented?.titles.length;
    button.disabled = !pendingReturns.size || returnRequestInFlight;
    button.textContent = returnRequestInFlight ? 'Devolvendo pacote…' : pendingReturns.size ? `Devolver ${pendingReturns.size} ${pendingReturns.size === 1 ? 'fita selecionada' : 'fitas selecionadas'}` : 'Devolver fitas selecionadas';
  }

  function openReturnDesk() {
    if ($('#account-dialog').open) $('#account-dialog').close();
    if (state.mode === 'immersive') {
      setMode('balcony');
      window.requestAnimationFrame(openReturnWindow);
      return;
    }
    openReturnWindow();
  }

  function openStreamingGate(title) {
    streamingGateTitle = title;
    $('#streaming-gate-title').textContent = title.name;
    if (!$('#streaming-gate-dialog').open) $('#streaming-gate-dialog').showModal();
  }

  function closeStreamingGate() {
    streamingGateTitle = null;
    if ($('#streaming-gate-dialog').open) $('#streaming-gate-dialog').close();
  }

  function quickRentFromGate() {
    const title = streamingGateTitle;
    if (!title) return;
    closeStreamingGate();
    // Quick rent acts on just this tape. A signed-in member rents it directly; a
    // guest adds it to the basket and steps to the counter to finish the package.
    if (state.member.configured && state.member.signedIn && state.member.profile) {
      balconySelection = prepareCounterSelection([title]);
      rentCounter();
      return;
    }
    toggleCounter(title);
    openRentalDesk();
  }

  function watchStreamingsFromGate() {
    const title = streamingGateTitle;
    if (!title) return;
    closeStreamingGate();
    sessionSupport.openStreamings(title);
  }

  function showRentalConfirmation(rental) {
    const dialog = $('#rental-confirmation-dialog');
    const list = $('#rental-confirmation-list');
    const titles = state.rental.rented?.titles || (rental?.rental?.items || []).map(localRentalTitle);
    $('#rental-confirmation-status').textContent = t('sessionCopy');
    list.replaceChildren(...titles.map((title) => {
      const item = accountTitleItem(title, t('sessionBag'), { source: 'rental_confirmation', dialogId: 'rental-confirmation-dialog' });
      const links = document.createElement('div'); links.className = 'session-title-links'; item.append(links);
      sessionSupport.renderLinks(links, title);
      return item;
    }));
    if ($('#balcony-dialog').open) $('#balcony-dialog').close();
    if ($('#returns-dialog').open) $('#returns-dialog').close();
    if (!dialog.open) dialog.showModal();
  }

  async function mountBalconyFallback(stage) {
    const { createTapeFallback } = await import('./tape-fallback.mjs');
    const rental = balconyRentalState();
    const titles = rental.counter;
    balcony = createTapeFallback({
      container: stage,
      titles,
      heading: 'Balcão · tape fronts',
      onSelect: (title, posterUrl) => openTitleFromOrigin(title, { source: 'balcony', mode: 'balcony' }, true, posterUrl),
      onAction: openRentalDesk,
      onSearch: openCatalogSearch,
      onReturn: openReturnDesk,
      actionLabel: state.locale === 'pt-BR' ? 'Escolher / alugar fitas' : 'Choose / rent tapes',
      returnLabel: state.locale === 'pt-BR' ? 'Abrir devoluções' : 'Open returns',
    });
  }

  async function publicMilestoneLines() {
    const fallback = [t('collectiveRentedTapesUnavailable'), t('collectiveAwardOne'), t('collectiveAwardThree')];
    try {
      const data = await window.LocadoraAccount.publicRequest('/v1/public/milestones');
      const rentedTapes = Number(data?.rentedTapes);
      if (!Number.isSafeInteger(rentedTapes) || rentedTapes < 0) return fallback;
      return [`${t('collectiveRentedTapes')} · ${rentedTapes.toLocaleString(state.locale)}`, t('collectiveAwardOne'), t('collectiveAwardThree')];
    } catch {
      return fallback;
    }
  }

  async function mountBalcony() {
    const stage = $('#balcony-stage');
    balcony?.dispose();
    stage.textContent = '';
    try {
      const { createBalcony } = await import('./balcony.mjs');
      if (state.mode !== 'balcony') return;
      const collectiveAwardLines = await publicMilestoneLines();
      if (state.mode !== 'balcony') return;
      balcony = createBalcony({
        container: stage,
        rental: balconyRentalState(),
        year: state.year,
        copy: { collectiveAwards: t('collectiveAwards'), collectiveAwardLines },
        onCounterSelect: openRentalDesk,
        onSearch: openCatalogSearch,
        onTitleSelect: (title) => { if (title) openTitle(title, true, posterTextureUrl(title.poster || posterFallback(title))); },
        onBagSelect: openReturnDesk,
        onTip: sessionSupport.openDonation,
        onCollectiveAwards: () => { openRentalDesk(); $('#balcony-panel-status').textContent = t('collectiveAwardsNotice'); },
      });
    } catch (error) {
      try { await mountBalconyFallback(stage); }
      catch { stage.textContent = `The Balcony could not be loaded: ${error.message}`; }
    }
  }

  function refreshBalcony() { if (state.mode === 'balcony') mountBalcony(); }

  function openRentalDesk() {
    if ($('#returns-dialog').open) $('#returns-dialog').close();
    if (balconySelection === null) beginCounterDecision();
    renderBalconyPanel();
    if (!$('#balcony-dialog').open) $('#balcony-dialog').showModal();
  }

  function openReturnWindow(message = '') {
    if ($('#balcony-dialog').open) $('#balcony-dialog').close();
    renderReturnPanel();
    if (message) $('#return-panel-status').textContent = message;
    if (!$('#returns-dialog').open) $('#returns-dialog').showModal();
  }

  function renderBalconyPanel() {
    const counterList = $('#balcony-counter-list');
    counterList.replaceChildren();
    const rented = state.rental.rented;
    $('#balcony-context').textContent = state.mode === 'balcony' ? 'BALCÃO · SALA 3D' : 'BALCÃO · ATENDIMENTO 2D';
    $('#balcony-rental-controls').hidden = false;
    const decisionTitles = counterDecisionTitles();
    const capacity = decisionTitles.length;
    const available = availableRentalSlots();
    const rentButton = $('#rent-counter');
    rentButton.disabled = !capacity || capacity > available || rentalRequestInFlight;
    rentButton.textContent = rentalRequestInFlight ? 'Registrando pacote…' : !available ? 'Devolva uma fita para alugar outra' : capacity > available ? `Escolha até ${available} ${available === 1 ? 'fita' : 'fitas'} agora` : `Alugar pacote · ${capacity} ${capacity === 1 ? 'fita' : 'fitas'}`;
    $('#rental-capacity').textContent = `${capacity} na decisão · ${available} ${available === 1 ? 'vaga' : 'vagas'} de aluguel`;
    const flowSteps = [...document.querySelectorAll('.rental-flow li')];
    flowSteps.forEach((step, index) => step.classList.toggle('is-current', capacity ? index === 1 : rented ? index === 2 : index === 0));
    $('#balcony-panel-status').textContent = capacity
      ? !available
        ? 'Você atingiu seu limite de aluguéis. Devolva fitas ou ajuste o limite na Carteirinha.'
        : capacity > available
          ? `${capacity} fitas continuam na sua decisão. Para alugar agora, deixe no máximo ${available}.`
          : `${capacity} ${capacity === 1 ? 'fita chegou' : 'fitas chegaram'} ao balcão. Você ainda ficará com no máximo ${rentalLimit()} fitas ativas.`
      : rented
        ? `${rented.titles.length} de ${rentalLimit()} fitas estão no seu pacote ativo. Você pode montar outra decisão enquanto houver vagas.`
        : 'Escolha fitas nas estantes ou pesquise títulos. Depois revise a Cesta antes de alugar.';
    if (!capacity) counterList.textContent = 'Nenhuma fita nesta decisão. Pesquisar títulos.';
    decisionTitles.forEach((title) => {
      const item = document.createElement('article'); item.className = 'counter-item basket-item';
      const image = document.createElement('img'); image.alt = ''; image.src = title.poster ? posterTextureUrl(title.poster) : COVER_PLACEHOLDER_URL; image.addEventListener('error', () => { image.src = COVER_PLACEHOLDER_URL; }, { once: true });
      const text = document.createElement('div'); const name = document.createElement('strong'); name.textContent = title.name; const meta = document.createElement('span'); meta.textContent = `${title.year || '—'} · ${title.type === 'series' ? 'Série' : 'Filme'}`; text.append(name, meta);
      const actions = document.createElement('div'); actions.className = 'return-choices';
      if (title.unavailable) {
        meta.textContent = `${title.year || '—'} · título indisponível no acervo`;
        const remove = document.createElement('button'); remove.type = 'button'; remove.textContent = 'Não levar'; remove.addEventListener('click', () => removeFromCounterDecision(title));
        actions.append(remove); item.append(image, text, actions); counterList.append(item);
        return;
      }
      const inspect = document.createElement('button'); inspect.id = `balcony-inspect-${title.type}-${title.id}`; inspect.type = 'button'; inspect.textContent = 'Ver fita';
      const inspectBalconyTitle = () => openTitleFromOrigin(title, { source: 'balcony', dialogId: 'balcony-dialog', focusId: inspect.id });
      inspect.addEventListener('click', inspectBalconyTitle);
      makeTitleClickable(image, `Inspecionar ${title.name}`, inspectBalconyTitle);
      makeTitleClickable(name, `Inspecionar ${title.name}`, inspectBalconyTitle);
      const remove = document.createElement('button'); remove.type = 'button'; remove.textContent = 'Não levar'; remove.addEventListener('click', () => removeFromCounterDecision(title));
      actions.append(inspect, remove, createSavedActions(title)); item.append(image, text, actions); counterList.append(item);
    });
  }

  function renderReturnPanel() {
    const rentedList = $('#balcony-rented-list');
    rentedList.replaceChildren();
    const rented = state.rental.rented;
    $('#balcony-return-controls').hidden = !rented;
    $('#return-panel-status').textContent = rented
      ? 'Selecione uma ou mais fitas e indique se foram assistidas antes de confirmar.'
      : 'Não há fitas ativas para devolver.';
    if (!rented) {
      pendingReturns.clear();
      rentedList.textContent = 'Nenhum pacote alugado agora.';
      renderReturnButton();
      return;
    }
    const activeIds = new Set(rented.titles.map((title) => title.rentalItemId).filter(Boolean));
    for (const itemId of pendingReturns.keys()) if (!activeIds.has(itemId)) pendingReturns.delete(itemId);
    rented.titles.forEach((title) => {
      const item = document.createElement('article'); item.className = 'counter-item balcony-return-item';
      const selected = Boolean(title.rentalItemId && pendingReturns.has(title.rentalItemId));
      const checkId = `return-${title.rentalItemId || title.id}`.replace(/[^a-zA-Z0-9_-]/g, '-');
      const text = document.createElement('div');
      const label = document.createElement('label'); label.setAttribute('for', checkId);
      const checkbox = document.createElement('input'); checkbox.id = checkId; checkbox.type = 'checkbox'; checkbox.checked = selected; checkbox.disabled = !title.rentalItemId || returnRequestInFlight;
      const name = document.createElement('strong'); name.textContent = title.name;
      const meta = document.createElement('span'); meta.textContent = `${title.year || '—'} · na sacola`;
      label.append(checkbox, name); text.append(label, meta);
      const choices = document.createElement('div'); choices.className = 'return-choices';
      const statusSelect = document.createElement('select'); statusSelect.disabled = !selected || returnRequestInFlight;
      statusSelect.setAttribute('aria-label', `Estado de exibição de ${title.name}`);
      [['watched', 'Assistida'], ['not_watched', 'Não assistida'], ['unknown', 'Não sei']].forEach(([value, labelText]) => { const option = document.createElement('option'); option.value = value; option.textContent = labelText; statusSelect.append(option); });
      statusSelect.value = pendingReturns.get(title.rentalItemId)?.watchedStatus || 'unknown';
      checkbox.addEventListener('change', () => {
        statusSelect.disabled = !checkbox.checked;
        togglePendingReturn(title, checkbox.checked);
      });
      statusSelect.addEventListener('change', (event) => updatePendingReturnStatus(title, event.currentTarget.value));
      choices.append(statusSelect);
      item.append(text, choices); rentedList.append(item);
    });
    renderReturnButton();
  }

  function reviewRouteForTitle(title) {
    const tmdbId = Number(title?.tmdbId ?? String(title?.id || '').replace(/^tmdb:/, ''));
    if (!['movie', 'series'].includes(title?.type) || !Number.isSafeInteger(tmdbId) || tmdbId < 1) return null;
    return { type: title.type, tmdbId };
  }

  function hasWatchedTitle(title) {
    const route = reviewRouteForTitle(title);
    if (!route) return false;
    return state.member.history.some((entry) => entry.watchedStatus === 'watched' && String(entry.type || entry.title_type) === route.type && Number(entry.tmdbId ?? entry.tmdb_id) === route.tmdbId);
  }

  async function canReviewTitle(title) {
    if (!state.member.signedIn) return false;
    if (hasWatchedTitle(title)) return true;
    const route = reviewRouteForTitle(title);
    if (!route) return false;
    const result = await window.LocadoraAccount.request(`/v1/titles/${route.type}/${route.tmdbId}/review-eligibility`);
    return Boolean(result.eligible);
  }

  function reviewExcerpt(body, maximum = 160) {
    const compact = String(body || '').replace(/\s+/g, ' ').trim();
    return compact.length > maximum ? `${compact.slice(0, maximum).trimEnd()}…` : compact;
  }

  async function refreshTitleReviewTeaser(title, teaser) {
    const route = reviewRouteForTitle(title);
    teaser.hidden = true;
    teaser.replaceChildren();
    if (!route) return;
    try {
      const data = await window.LocadoraAccount.publicRequest(`/v1/titles/${route.type}/${route.tmdbId}/reviews`);
      if (activeViewerTitle !== title || !teaser.isConnected) return;
      const review = data.reviews?.[0];
      if (!review) return;
      const byline = document.createElement('strong'); byline.textContent = `@${review.username} · ${formatReviewRating(review.rating)}`;
      const excerpt = document.createElement('span'); excerpt.textContent = reviewExcerpt(review.body);
      teaser.setAttribute('aria-label', `Ler avaliação de ${review.username}: ${reviewExcerpt(review.body)}`);
      teaser.append(byline, excerpt);
      teaser.hidden = false;
    } catch { /* The floating controls remain usable if the public review read is unavailable. */ }
  }

  function formatReviewRating(rating) {
    return `${Number(rating).toFixed(1).replace(/\.0$/, '')} ★`;
  }

  function reviewRatingPicker() {
    const picker = document.createElement('fieldset');
    picker.className = 'review-rating-picker';
    const legend = document.createElement('legend'); legend.textContent = 'Sua nota (meia estrela vale)'; picker.append(legend);
    for (let step = 1; step <= 10; step += 1) {
      const rating = step / 2;
      const id = `review-rating-${String(rating).replace('.', '-')}`;
      const input = document.createElement('input'); input.id = id; input.name = 'rating'; input.type = 'radio'; input.value = String(rating); input.required = true;
      const label = document.createElement('label'); label.htmlFor = id; label.textContent = formatReviewRating(rating); label.setAttribute('aria-label', `${rating} estrelas`);
      picker.append(input, label);
    }
    return picker;
  }

  function appendReviewForm(container, title, eligible) {
    const route = reviewRouteForTitle(title);
    if (!route || !state.member.signedIn || !eligible) return;
    const form = document.createElement('form'); form.className = 'review-form';
    const heading = document.createElement('h3'); heading.textContent = 'Avalie esta fita';
    const note = document.createElement('p'); note.className = 'panel-copy'; note.textContent = 'Você marcou esta fita como assistida. Sua nota e comentário serão públicos com seu nome de usuário.';
    const textLabel = document.createElement('label'); textLabel.htmlFor = 'review-body'; textLabel.textContent = 'Sua resenha';
    const textarea = document.createElement('textarea'); textarea.id = 'review-body'; textarea.name = 'body'; textarea.required = true; textarea.minLength = 1; textarea.maxLength = 1000; textarea.placeholder = 'O que você achou desta fita?';
    const status = document.createElement('p'); status.className = 'panel-copy'; status.setAttribute('role', 'status');
    const submit = document.createElement('button'); submit.type = 'submit'; submit.className = 'account-action'; submit.textContent = 'Publicar avaliação';
    form.append(heading, note, reviewRatingPicker(), textLabel, textarea, status, submit);
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      const rating = Number(new FormData(form).get('rating'));
      const body = textarea.value.trim();
      if (!rating || !body) return;
      submit.disabled = true; status.textContent = 'Publicando avaliação…';
      try {
        await window.LocadoraAccount.request(`/v1/titles/${route.type}/${route.tmdbId}/review`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ rating, body }) });
        status.textContent = 'Avaliação publicada.';
        await renderTitleReviews(title);
      } catch (error) {
        status.textContent = error.message || 'Não foi possível publicar sua avaliação.';
        submit.disabled = false;
      }
    });
    container.append(form);
  }

  async function renderTitleReviews(title) {
    const content = $('#title-reviews-content');
    const route = reviewRouteForTitle(title);
    content.replaceChildren();
    if (!route) { content.textContent = 'Esta fita ainda não tem identificação suficiente para avaliações.'; return; }
    const loading = document.createElement('p'); loading.className = 'panel-copy'; loading.textContent = 'Abrindo o livro de avaliações…'; content.append(loading);
    try {
      const data = await window.LocadoraAccount.publicRequest(`/v1/titles/${route.type}/${route.tmdbId}/reviews`);
      const eligible = state.member.signedIn ? await canReviewTitle(title).catch(() => false) : false;
      content.replaceChildren();
      const summary = document.createElement('section'); summary.className = 'review-summary';
      const score = document.createElement('strong'); score.textContent = data.summary.ratingCount ? formatReviewRating(data.summary.averageRating) : 'Sem nota ainda';
      const count = document.createElement('span'); count.textContent = data.summary.ratingCount ? `${data.summary.ratingCount} ${data.summary.ratingCount === 1 ? 'avaliação pública' : 'avaliações públicas'}` : 'Seja a primeira pessoa a avaliar esta fita.';
      summary.append(score, count); content.append(summary);
      if (eligible) appendReviewForm(content, title, eligible);
      else {
        const eligibility = document.createElement('p'); eligibility.className = 'panel-copy'; eligibility.textContent = state.member.signedIn ? 'Marque uma devolução desta fita como assistida para publicar uma avaliação.' : 'Entre e marque uma devolução desta fita como assistida para publicar uma avaliação.';
        content.append(eligibility);
      }
      const list = document.createElement('div'); list.className = 'review-list';
      if (!data.reviews.length) {
        const empty = document.createElement('p'); empty.className = 'review-empty'; empty.textContent = 'Ainda não há resenhas públicas para esta fita.'; list.append(empty);
      } else data.reviews.forEach((review) => {
        const card = document.createElement('article'); card.className = 'review-card';
        const header = document.createElement('header');
        const byline = document.createElement('strong'); byline.textContent = `@${review.username}`;
        const rating = document.createElement('span'); rating.textContent = formatReviewRating(review.rating);
        const body = document.createElement('p'); body.textContent = review.body;
        header.append(byline, rating); card.append(header, body); list.append(card);
      });
      content.append(list);
    } catch (error) {
      content.textContent = error.message || 'Não foi possível carregar as avaliações desta fita.';
    }
  }

  async function openTitleReviews(title) {
    const dialog = $('#title-reviews-dialog');
    if (!dialog.open) dialog.showModal();
    await renderTitleReviews(title);
  }

  function syncTitleOwnerAction() {
    const action = $('#title-owner-action');
    if (action) {
      const key = activeViewerTitle ? `${activeViewerTitle.type}:${activeViewerTitle.id}` : '';
      action.hidden = !state.admin;
      action.disabled = blockActionInFlightKey === key;
      action.textContent = t('removeFromShelf');
      if (activeViewerTitle) action.setAttribute('aria-label', `${t('removeFromShelf')} ${activeViewerTitle.name}`);
    }
    activeVhsViewer?.setBlockActionVisible(state.admin);
  }

  // ---------------------------------------------------------------------------
  // Credit stands: clickable credits -> person window -> shelf stand.
  // Metadata only; no player, no stream resolution.
  // ---------------------------------------------------------------------------

  let personRequestToken = 0;
  let personTitleToken = 0;
  let personState = null;

  function departmentLabel(department) {
    const key = DEPARTMENT_LABEL_KEYS[department];
    return key ? t(key) : String(department || '');
  }

  // Stands are department-level: a person's "Writing" work spreads across several TMDB jobs
  // (Writer, Screenplay, Story, Original Story, Teleplay, ...) and splitting them stranded titles
  // behind separate near-empty chips, so every credit entry resolves to the department alone.
  function normalizeCreditJob() {
    return '';
  }

  // Role chips group by department and sum the job counts, so "Roteiro" is one button holding the
  // person's whole writing output instead of six partial ones.
  function personRoleGroups(roles) {
    const byDepartment = new Map();
    for (const role of Array.isArray(roles) ? roles : []) {
      const department = String(role?.department || '');
      if (!department) continue;
      const entry = byDepartment.get(department) || { department, job: '', count: 0 };
      entry.count += Number(role.count) || 0;
      byDepartment.set(department, entry);
    }
    return [...byDepartment.values()].sort((a, b) => b.count - a.count
      || (a.department < b.department ? -1 : a.department > b.department ? 1 : 0));
  }

  function creditRoleLabel(credit) {
    const label = departmentLabel(credit?.department);
    const job = String(credit?.job || '').trim();
    if (!job || CREDIT_PRIMARY_DEPARTMENTS.includes(credit?.department)) return label;
    return `${label} · ${job}`;
  }

  function creditEntries(value, fallbackDepartment, fallbackJob) {
    return (Array.isArray(value) ? value : [])
      .filter((entry) => entry && entry.id && entry.name)
      .map((entry) => ({
        id: String(entry.id),
        name: String(entry.name),
        department: String(entry.department || fallbackDepartment || ''),
        job: String(entry.job != null && entry.job !== '' ? entry.job : (fallbackJob || '')),
      }));
  }

  // With ids: the three roles already shown on a title, as clickable index entries.
  function titleCreditGroups(title) {
    const credits = title?.credits;
    if (!credits || typeof credits !== 'object') return [];
    const groups = [];
    const director = creditEntries(credits.director, 'Directing', 'Director');
    const writer = creditEntries(credits.writer, 'Writing', 'Writer');
    const cast = creditEntries(credits.cast, 'Acting', '').slice(0, 10);
    if (director.length) groups.push({ labelKey: 'directedBy', entries: director });
    if (writer.length) groups.push({ labelKey: 'writtenBy', entries: writer });
    if (cast.length) groups.push({ labelKey: 'starring', entries: cast });
    return groups;
  }

  // Graceful degrade: cached/older payloads carry only plain-text name arrays.
  function titleCreditFallbackGroups(title) {
    const plain = (value) => (Array.isArray(value) ? value : typeof value === 'string' ? value.split(',') : [])
      .map((name) => String(name).trim()).filter(Boolean);
    const groups = [];
    const director = plain(title?.director);
    const writer = plain(title?.writer);
    const cast = plain(title?.cast).slice(0, 10);
    if (director.length) groups.push({ labelKey: 'directedBy', names: director });
    if (writer.length) groups.push({ labelKey: 'writtenBy', names: writer });
    if (cast.length) groups.push({ labelKey: 'starring', names: cast });
    return groups;
  }

  // Deep listing behind [mais]: the three title roles plus the crew departments the Worker
  // allowlists in meta.credits.crew. Directing/Writing/Acting already have their own rows.
  function titleCreditDeepGroups(title) {
    const credits = title?.credits;
    if (!credits || typeof credits !== 'object') return [];
    const groups = [];
    const director = creditEntries(credits.director, 'Directing', 'Director');
    const writer = creditEntries(credits.writer, 'Writing', 'Writer');
    const cast = creditEntries(credits.cast, 'Acting', '').slice(0, 20);
    if (director.length) groups.push({ labelKey: 'directedBy', entries: director });
    if (writer.length) groups.push({ labelKey: 'writtenBy', entries: writer });
    if (cast.length) groups.push({ labelKey: 'starring', entries: cast });
    const byDepartment = new Map();
    for (const entry of creditEntries(credits.crew, '', '')) {
      if (!entry.department || CREDIT_PRIMARY_DEPARTMENTS.includes(entry.department)) continue;
      if (!byDepartment.has(entry.department)) byDepartment.set(entry.department, []);
      byDepartment.get(entry.department).push(entry);
    }
    for (const [department, entries] of byDepartment) {
      groups.push({ labelKey: DEPARTMENT_LABEL_KEYS[department] ? DEPARTMENT_LABEL_KEYS[department] : null, label: departmentLabel(department), entries });
    }
    return groups;
  }

  function renderTitleCredits(title, { deep = false } = {}) {
    const section = document.createElement('section');
    section.className = 'title-credits';
    if (deep) section.classList.add('title-credits-deep');
    const groups = deep ? titleCreditDeepGroups(title) : titleCreditGroups(title);
    if (deep && groups.length) {
      const header = document.createElement('header');
      header.className = 'title-credits-header';
      const heading = document.createElement('h3');
      heading.className = 'title-credits-title';
      heading.textContent = t('creditsPanelTitle');
      const close = document.createElement('button');
      close.type = 'button';
      close.className = 'credits-panel-close';
      close.textContent = '×';
      close.setAttribute('aria-label', t('close'));
      close.addEventListener('click', () => toggleTitleCreditsPanel(false));
      header.append(heading, close);
      section.append(header);
    }
    for (const group of groups) {
      const row = document.createElement('div');
      row.className = 'title-credits-row';
      const label = document.createElement('span');
      label.className = 'title-credits-label';
      label.textContent = group.labelKey ? t(group.labelKey) : group.label;
      row.append(label);
      for (const entry of group.entries) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'credit-link';
        button.dataset.personId = entry.id;
        button.dataset.department = entry.department;
        button.dataset.job = entry.job;
        button.textContent = entry.name;
        button.addEventListener('click', () => openPerson(entry));
        row.append(button);
      }
      section.append(row);
    }
    if (!groups.length) {
      for (const group of titleCreditFallbackGroups(title)) {
        const row = document.createElement('div');
        row.className = 'title-credits-row';
        const label = document.createElement('span');
        label.className = 'title-credits-label';
        label.textContent = t(group.labelKey);
        row.append(label);
        for (const name of group.names) {
          const span = document.createElement('span');
          span.className = 'credit-name';
          span.textContent = name;
          row.append(span);
        }
        section.append(row);
      }
    }
    // On-demand only: the panel is appended hidden and shown by the [mais] affordance.
    section.hidden = true;
    return section;
  }

  function syncTitleCredits(detail, title) {
    // The 3D inspector paints its credits onto the tape texture and the flat viewer draws its own
    // chips on the back cover, so this DOM section is only the deep listing opened by [mais];
    // it is homed under the stage (see #title-detail > .title-credits) or inside the flat back
    // cover, appended hidden, and never auto-shown.
    const host = detail.querySelector('.flat-vhs-back') || detail;
    detail.querySelector('.title-credits')?.remove();
    const section = renderTitleCredits(title, { deep: true });
    section.hidden = true;
    host.append(section);
  }

  // [mais]/[more] affordance -> show the deep listing; the close button hides it again.
  function toggleTitleCreditsPanel(force) {
    const panel = $('#title-detail .title-credits');
    if (!panel) return false;
    const nextHidden = typeof force === 'boolean' ? !force : !panel.hidden;
    // Nothing to show when the payload carried no credits block.
    if (!nextHidden && !panel.childElementCount) return false;
    panel.hidden = nextHidden;
    return !nextHidden;
  }

  function renderPersonSummary() {
    if (!personState) return;
    const photo = $('#person-photo');
    const profileUrl = personState.profile ? window.locadoraPosterUrl(personState.profile) : '';
    photo.hidden = !profileUrl;
    if (profileUrl) photo.src = profileUrl; else photo.removeAttribute('src');
    photo.alt = personState.name || '';
    $('#person-name').textContent = personState.name || '';
    $('#person-known-for').textContent = personState.knownFor || '';
  }

  function renderPersonRoles() {
    const roles = $('#person-roles');
    roles.replaceChildren();
    if (!personState) { roles.hidden = true; return; }
    for (const role of personState.roles) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'person-role';
      button.dataset.department = role.department;
      button.dataset.job = role.job || '';
      const active = role.department === personState.role.department
        && String(role.job || '') === String(personState.role.job || '');
      button.classList.toggle('is-active', active);
      button.setAttribute('aria-pressed', String(active));
      button.textContent = `${creditRoleLabel(role)} (${Number(role.count) || 0})`;
      button.addEventListener('click', () => selectPersonRole(role));
      roles.append(button);
    }
    roles.hidden = !personState.roles.length;
    $('#person-view-stand').disabled = !personState.id || !personState.role.department;
  }

  function renderPersonTitles() {
    const list = $('#person-titles');
    list.replaceChildren();
    if (!personState || personState.loading) return;
    const titles = personState.titles || [];
    if (!titles.length) {
      const empty = document.createElement('p');
      empty.className = 'panel-copy person-empty';
      empty.textContent = t('personNoTitles');
      list.append(empty);
      return;
    }
    titles.forEach((title) => {
      const item = document.createElement('article');
      item.className = 'counter-item';
      const image = document.createElement('img');
      image.alt = '';
      image.src = title.poster ? posterTextureUrl(title.poster) : COVER_PLACEHOLDER_URL;
      image.addEventListener('error', () => { image.src = COVER_PLACEHOLDER_URL; }, { once: true });
      const text = document.createElement('div');
      const name = document.createElement('strong');
      name.textContent = title.name;
      const meta = document.createElement('span');
      meta.textContent = `${title.year || '—'} · ${title.type === 'series' ? t('series') : t('movies')}`;
      text.append(name, meta);
      const inspect = document.createElement('button');
      inspect.type = 'button';
      inspect.id = `person-inspect-${title.type}-${title.id}`;
      inspect.textContent = state.locale === 'pt-BR' ? 'Ver fita' : 'View tape';
      const openPersonTitle = () => openTitleFromOrigin(title, { source: 'person', dialogId: 'person-dialog', focusId: inspect.id }, true, posterTextureUrl(title.poster || posterFallback(title)));
      inspect.addEventListener('click', openPersonTitle);
      makeTitleClickable(image, `${state.locale === 'pt-BR' ? 'Inspecionar' : 'Inspect'} ${title.name}`, openPersonTitle);
      makeTitleClickable(name, `${state.locale === 'pt-BR' ? 'Inspecionar' : 'Inspect'} ${title.name}`, openPersonTitle);
      item.append(image, text, inspect);
      list.append(item);
    });
  }

  function renderPerson() {
    renderPersonSummary();
    renderPersonRoles();
    renderPersonTitles();
  }

  async function loadPersonTitles(personToken) {
    if (!personState) return;
    const request = ++personTitleToken;
    const department = personState.role.department || '';
    const job = normalizeCreditJob(department, personState.role.job);
    try {
      const params = new URLSearchParams({
        person: personState.id,
        department,
        job,
        type: 'all',
        year: state.year,
        ignoreStoreYear: 'true',
        stand: 0,
        locale: state.locale,
      });
      const body = await api(`/api/credit-stand?${params}`);
      if (request !== personTitleToken || personToken !== personRequestToken || !personState) return;
      personState.titles = Array.isArray(body.titles) ? body.titles : [];
      personState.loading = false;
      $('#person-status').textContent = `${personState.titles.length} ${t('tapesFound')}`;
      renderPersonTitles();
    } catch (error) {
      if (request !== personTitleToken || personToken !== personRequestToken || !personState) return;
      personState.titles = [];
      personState.loading = false;
      renderPersonTitles();
      $('#person-status').textContent = error.message || t('personNoTitles');
    }
  }

  function selectPersonRole(role) {
    if (!personState) return;
    personState.role = { department: role.department, job: normalizeCreditJob(role.department, role.job) };
    personState.loading = true;
    renderPersonRoles();
    renderPersonTitles();
    $('#person-status').textContent = t('openingStand');
    loadPersonTitles(personRequestToken);
  }

  async function openPerson(seed) {
    const id = String(seed?.id || '').trim();
    if (!id) return;
    const dialog = $('#person-dialog');
    const token = ++personRequestToken;
    const department = String(seed?.department || '');
    personState = {
      id,
      name: String(seed?.name || ''),
      profile: String(seed?.profile || ''),
      knownFor: '',
      roles: [],
      role: { department, job: normalizeCreditJob(department, seed?.job) },
      titles: [],
      loading: true,
    };
    renderPerson();
    $('#person-view-stand').disabled = !personState.role.department;
    if (!dialog.open) dialog.showModal();
    $('#person-status').textContent = t('personLoading');
    try {
      const { person } = await api(`/api/person?${new URLSearchParams({ id, locale: state.locale })}`);
      if (token !== personRequestToken || !personState) return;
      if (person && person.id) {
        personState.name = person.name || personState.name;
        personState.profile = person.profile || personState.profile;
        personState.knownFor = person.knownFor || '';
        personState.roles = personRoleGroups(person.roles);
        const match = personState.roles.find((role) => role.department === personState.role.department)
          || (personState.role.department ? null : personState.roles[0]);
        if (match) personState.role = { department: match.department, job: normalizeCreditJob(match.department, match.job) };
      }
      renderPerson();
      await loadPersonTitles(token);
    } catch (error) {
      if (token !== personRequestToken || !personState) return;
      personState.loading = false;
      renderPersonTitles();
      $('#person-status').textContent = error.message || t('personNoTitles');
    }
  }

  function applyCreditStand() {
    if (!personState?.id || !personState.role.department) return;
    state.credit = {
      id: String(personState.id),
      name: personState.name || '',
      department: personState.role.department,
      job: normalizeCreditJob(personState.role.department, personState.role.job),
      profile: personState.profile || '',
      allProviders: false,
    };
    // Credit stands ignore the store year by default; the all-years control is the toggle to respect
    // it. Persist that only for a visitor who actually has streamings selected, otherwise a later
    // genre shelf would request all-years without providers and the catalogue API rejects that pair.
    state.ignoreStoreYear = true;
    if (state.providers.length) localStorage.setItem('locadora.ignoreStoreYear', 'true');
    syncProviderControls();
    // Leave the inspector cleanly so the stand is visible; do not let a close handler reopen it.
    inspectionOrigin = null;
    returnToCatalogSearch = false;
    if ($('#person-dialog').open) $('#person-dialog').close();
    if (titleDialog.open) titleDialog.close();
    loadShelf();
  }

  function backToAisle() {
    if (!leaveCreditStand()) return;
    loadShelf();
  }

  function showAllCreditStreamings() {
    if (!state.credit) return;
    state.credit.allProviders = true;
    loadShelf();
  }

  function shelfRoomLabel() {
    return state.credit ? `${t('creditStand')}: ${state.credit.name}` : genreLabel(genres[state.genreIndex]);
  }

  function openTitleFromOrigin(title, origin = {}, hydrate = true, posterUrl) {
    const dialog = origin.dialogId ? $(`#${origin.dialogId}`) : null;
    inspectionOrigin = {
      source: origin.source || 'shelf',
      dialogId: origin.dialogId || '',
      focusId: origin.focusId || '',
      scrollTop: dialog ? dialog.scrollTop : 0,
      mode: origin.mode || state.mode,
    };
    if (dialog?.open) dialog.close();
    return openTitle(title, hydrate, posterUrl);
  }

  function restoreInspectionOrigin() {
    const origin = inspectionOrigin;
    inspectionOrigin = null;
    returnToCatalogSearch = false;
    if (!origin) return;
    const dialog = origin.dialogId ? $(`#${origin.dialogId}`) : null;
    if (!dialog) return;
    if (!dialog.open) dialog.showModal();
    window.requestAnimationFrame(() => {
      dialog.scrollTop = origin.scrollTop || 0;
      const focusTarget = origin.focusId ? document.getElementById(origin.focusId) : null;
      focusTarget?.focus({ preventScroll: true });
    });
  }

  async function openTitle(title, hydrate = true, posterUrl = posterTextureUrl(title.poster || posterFallback(title))) {
    const detail = $('#title-detail');
    const token = ++viewerToken;
    activeViewerTitle = title;
    if (state.mode === 'immersive') immersiveShelf?.setActive?.(false);
    detail.dataset.titleKey = `${title.type}:${title.id}`;
    if (activeVhsViewer) {
      if (!titleDialog.open) titleDialog.showModal();
      activeVhsViewer.update(title, isAtCounter(title), vhsAssets(title, posterUrl));
      syncTitleBasketAction();
      syncTitleSavedActions();
      syncTitleOwnerAction();
      syncTitleCredits(detail, title);
      const existingTeaser = detail.querySelector('.title-review-teaser');
      if (existingTeaser) refreshTitleReviewTeaser(title, existingTeaser);
      if (hydrate) loadTitleMetadata(title).then(() => {
        if (token === viewerToken && titleDialog.open && detail.dataset.titleKey === `${title.type}:${title.id}`) {
          activeVhsViewer?.update(title, isAtCounter(title), vhsAssets(title, posterUrl), { preserveView: true });
          syncTitleCredits(detail, title);
        }
      }).catch(() => {});
      return;
    }
    detail.className = 'title-detail';
    detail.replaceChildren();
    const stage = document.createElement('div');
    stage.className = 'vhs-stage';
    const controls = document.createElement('div');
    controls.className = 'vhs-focus-controls';
    for (const [method, label] of [['zoomOut', '−'], ['focusFront', 'Front'], ['focusWhole', 'Whole case'], ['focusBack', 'Back'], ['zoomIn', '+']]) {
      const button = document.createElement('button');
      button.type = 'button';
      button.dataset.viewerMethod = method;
      button.textContent = label;
      button.setAttribute('aria-label', label === '−' ? 'Zoom out' : label === '+' ? 'Zoom in' : label);
      button.addEventListener('click', () => activeVhsViewer?.[method]());
      controls.append(button);
    }
    stage.append(controls);
    const memberActions = document.createElement('div');
    memberActions.className = 'title-member-actions';
    const basket = document.createElement('button');
    basket.type = 'button'; basket.className = 'title-basket-action'; basket.textContent = 'Botar na cesta';
    basket.addEventListener('click', () => {
      const current = activeViewerTitle;
      if (!current) return;
      toggleCounter(current);
      activeVhsViewer?.update(current, isAtCounter(current), vhsAssets(current, posterTextureUrl(current.poster || posterFallback(current))), { preserveView: true });
    });
    const savedActions = document.createElement('div');
    savedActions.className = 'title-saved-actions';
    for (const [collection, symbol, label] of [['watch_later', '＋', 'Assistir depois'], ['favorite', '★', 'Favoritos']]) {
      const button = document.createElement('button');
      button.type = 'button';
      button.dataset.savedCollection = collection;
      button.className = 'saved-icon-action';
      button.textContent = symbol;
      button.setAttribute('aria-label', `Adicionar a ${label}`);
      button.setAttribute('aria-pressed', 'false');
      button.addEventListener('click', () => { if (activeViewerTitle) saveTitleCollection(activeViewerTitle, collection, { confirm: true }); });
      savedActions.append(button);
    }
    const utilityActions = document.createElement('div');
    utilityActions.className = 'title-utility-actions';
    const titleReview = document.createElement('button');
    titleReview.type = 'button'; titleReview.className = 'title-review-action title-icon-action'; titleReview.setAttribute('aria-label', 'Ver avaliações desta fita');
    titleReview.textContent = 'Avaliações';
    titleReview.addEventListener('click', () => { if (activeViewerTitle) openTitleReviews(activeViewerTitle); });
    const teaser = document.createElement('button');
    teaser.type = 'button'; teaser.className = 'title-review-teaser'; teaser.hidden = true;
    teaser.addEventListener('click', () => { if (activeViewerTitle) openTitleReviews(activeViewerTitle); });
    const ownerAction = document.createElement('button');
    ownerAction.id = 'title-owner-action';
    ownerAction.type = 'button'; ownerAction.className = 'title-owner-action'; ownerAction.textContent = t('removeFromShelf');
    ownerAction.hidden = !state.admin;
    ownerAction.addEventListener('click', () => { if (activeViewerTitle) blockCatalogueTitle(activeViewerTitle, ownerAction); });
    memberActions.append(basket);
    utilityActions.append(savedActions, titleReview, teaser, ownerAction);
    stage.append(memberActions, utilityActions);
    refreshTitleReviewTeaser(title, teaser);
    detail.append(stage);
    syncTitleBasketAction();
    syncTitleSavedActions();
    syncTitleCredits(detail, title);
    if (!titleDialog.open) titleDialog.showModal();

    try {
      const { createVhsViewer } = await import('./vhs-3d.mjs');
      if (token !== viewerToken || !titleDialog.open) return;
      activeVhsViewer = createVhsViewer({
        container: stage,
        title,
        ...vhsAssets(title, posterUrl),
        copy: getCopy(state.locale),
        atCounter: isAtCounter(title),
        savedCollections: savedTitleCollections(title),
        showSavedActions: window.matchMedia('(max-width: 600px)').matches,
        showBlockAction: state.admin,
        onCounter: () => {
          const current = activeViewerTitle;
          if (!current) return;
          toggleCounter(current);
          activeVhsViewer?.update(current, isAtCounter(current), vhsAssets(current, posterTextureUrl(current.poster || posterFallback(current))), { preserveView: true });
        },
        onAvailability: () => {
          if (activeViewerTitle) openStreamingGate(activeViewerTitle);
        },
        onWatch: () => { if (activeViewerTitle) window.location.href = createStremioUri(activeViewerTitle); },
        onLetterboxd: () => { if (activeViewerTitle) window.open(createLetterboxdUrl(activeViewerTitle), '_blank', 'noopener,noreferrer'); },
        onImdb: () => { if (activeViewerTitle) window.open(createImdbUrl(activeViewerTitle), '_blank', 'noopener,noreferrer'); },
        onWatchLater: () => { if (activeViewerTitle) saveTitleCollection(activeViewerTitle, 'watch_later', { confirm: true }); },
        onFavorite: () => { if (activeViewerTitle) saveTitleCollection(activeViewerTitle, 'favorite', { confirm: true }); },
        onBlock: () => { if (activeViewerTitle) blockCatalogueTitle(activeViewerTitle, ownerAction); },
        onCreditPerson: (entry) => openPerson(entry),
        onMoreCredits: () => toggleTitleCreditsPanel(),
        onClose: () => titleDialog.close(),
      });
      syncTitleOwnerAction();
    } catch (error) {
      if (token !== viewerToken) return;
      try {
        const { createFlatVhsViewer } = await import('./vhs-flat.mjs');
        if (token !== viewerToken || !titleDialog.open) return;
        stage.classList.add('vhs-stage-flat');
        controls.querySelectorAll('[data-viewer-method="zoomOut"], [data-viewer-method="zoomIn"], [data-viewer-method="focusWhole"]').forEach((button) => { button.hidden = true; });
        activeVhsViewer = createFlatVhsViewer({
          container: stage,
          title,
          ...vhsAssets(title, posterUrl),
          copy: getCopy(state.locale),
          atCounter: isAtCounter(title),
          savedCollections: savedTitleCollections(title),
          showSavedActions: window.matchMedia('(max-width: 600px)').matches,
          showBlockAction: state.admin,
          onCounter: () => {
            const current = activeViewerTitle;
            if (!current) return;
            toggleCounter(current);
            activeVhsViewer?.update(current, isAtCounter(current), vhsAssets(current, posterTextureUrl(current.poster || posterFallback(current))), { preserveView: true });
          },
          onAvailability: () => { if (activeViewerTitle) openStreamingGate(activeViewerTitle); },
          onWatch: () => { if (activeViewerTitle) window.location.href = createStremioUri(activeViewerTitle); },
          onLetterboxd: () => { if (activeViewerTitle) window.open(createLetterboxdUrl(activeViewerTitle), '_blank', 'noopener,noreferrer'); },
          onImdb: () => { if (activeViewerTitle) window.open(createImdbUrl(activeViewerTitle), '_blank', 'noopener,noreferrer'); },
          onWatchLater: () => { if (activeViewerTitle) saveTitleCollection(activeViewerTitle, 'watch_later', { confirm: true }); },
          onFavorite: () => { if (activeViewerTitle) saveTitleCollection(activeViewerTitle, 'favorite', { confirm: true }); },
          onBlock: () => { if (activeViewerTitle) blockCatalogueTitle(activeViewerTitle, ownerAction); },
          onCreditPerson: (entry) => openPerson(entry),
          onMoreCredits: () => toggleTitleCreditsPanel(),
        });
        syncTitleOwnerAction();
        // The flat back cover exists now, so move the credit chips inside it.
        syncTitleCredits(detail, title);
      } catch (fallbackError) {
        stage.classList.add('vhs-stage-error');
        const notice = document.createElement('p'); notice.textContent = `The tape could not be loaded: ${fallbackError.message || error.message}`;
        stage.replaceChildren(notice, memberActions, utilityActions);
        return;
      }
    }

    if (hydrate) {
      loadTitleMetadata(title).then(() => {
        if (titleDialog.open && detail.dataset.titleKey === `${title.type}:${title.id}`) {
          activeVhsViewer?.update(title, isAtCounter(title), vhsAssets(title, posterUrl), { preserveView: true });
          syncTitleCredits(detail, title);
        }
      }).catch(() => {});
    }
  }

  function renderBasket() {
    const list = $('#basket-list');
    list.replaceChildren();
    const available = availableRentalSlots();
    $('#basket-status').textContent = !available
      ? 'Você atingiu seu limite de aluguéis. Devolva fitas ou ajuste o limite na Carteirinha.'
      : state.counter.length
        ? `${state.counter.length} de ${MAX_CESTA_TITLES} fitas escolhidas. Você ainda pode alugar ${available} ${available === 1 ? 'fita' : 'fitas'} agora.`
        : `Sua cesta está vazia. Escolha até ${MAX_CESTA_TITLES} fitas nas estantes.`;
    $('#take-basket-counter').disabled = !state.counter.length || !available;
    if (!state.counter.length) return;
    state.counter.forEach((title) => {
      const item = document.createElement('article');
      item.className = 'counter-item';
      const image = document.createElement('img');
      image.src = title.poster ? posterTextureUrl(title.poster) : COVER_PLACEHOLDER_URL;
      image.addEventListener('error', () => { image.src = COVER_PLACEHOLDER_URL; }, { once: true });
      image.alt = '';
      const text = document.createElement('div');
      const name = document.createElement('strong');
      name.textContent = title.name;
      const meta = document.createElement('span');
      meta.textContent = `${title.year || 'Ano desconhecido'} · ${title.type === 'series' ? 'série' : 'filme'}`;
      text.append(name, meta);
      const actions = document.createElement('div');
      actions.className = 'counter-item-actions';
      if (title.unavailable) {
        meta.textContent = `${title.year || 'Ano desconhecido'} · título indisponível no acervo`;
        const remove = document.createElement('button');
        remove.type = 'button';
        remove.textContent = 'Tirar';
        remove.setAttribute('aria-label', `Tirar ${title.name} da cesta`);
        remove.addEventListener('click', () => toggleCounter(title));
        actions.append(remove);
        item.append(image, text, actions);
        list.append(item);
        return;
      }
      const inspect = document.createElement('button');
      inspect.id = `basket-inspect-${title.type}-${title.id}`;
      inspect.type = 'button';
      inspect.textContent = 'Ver fita';
      const inspectBasketTitle = () => openTitleFromOrigin(title, { source: 'cesta', dialogId: 'basket-dialog', focusId: inspect.id });
      inspect.addEventListener('click', inspectBasketTitle);
      makeTitleClickable(image, `Inspecionar ${title.name}`, inspectBasketTitle);
      makeTitleClickable(name, `Inspecionar ${title.name}`, inspectBasketTitle);
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.textContent = 'Tirar';
      remove.setAttribute('aria-label', `Tirar ${title.name} da cesta`);
      remove.addEventListener('click', () => toggleCounter(title));
      actions.append(inspect, remove, createSavedActions(title));
      item.append(image, text, actions);
      list.append(item);
    });
  }

  function openBasket() {
    balconySelection = null;
    renderBasket();
    if (!$('#basket-dialog').open) $('#basket-dialog').showModal();
    void syncCataloguePolicy().then(() => { if ($('#basket-dialog').open) renderBasket(); });
  }

  function takeBasketToCounter() {
    if (!state.counter.length || !availableRentalSlots()) return;
    beginCounterDecision();
    const fromImmersive = state.mode === 'immersive';
    $('#basket-dialog').close();
    if (fromImmersive) setMode('balcony');
    else openRentalDesk();
  }

  async function renderSources() {
    const list = $('#source-list');
    list.textContent = 'Checking sources…';
    try {
      const { sources } = await api('/api/sources');
      list.replaceChildren(...sources.map((source) => {
        const item = document.createElement('article');
        item.className = 'source-item';
        const text = document.createElement('div');
        const name = document.createElement('strong');
        name.textContent = source.name;
        const detail = document.createElement('span');
        detail.textContent = `${source.catalogs.length} usable catalogues · ${source.id}`;
        text.append(name, detail);
        const status = document.createElement('span');
        status.textContent = 'Connected';
        item.append(text, status);
        return item;
      }));
    } catch (error) { list.textContent = error.message; }
  }

  function wireEvents() {
    const genreSelect = $('#genre-select');
    const immersiveGenreSelect = $('#immersive-genre-select');
    genres.forEach((genre, index) => {
      for (const select of [genreSelect, immersiveGenreSelect]) {
        const option = document.createElement('option');
        option.value = index;
        option.textContent = genreLabel(genre);
        select.append(option);
      }
    });
    genreSelect.value = String(state.genreIndex);
    immersiveGenreSelect.value = String(state.genreIndex);
    for (const yearSelect of [$('#store-year-select'), $('#immersive-year-select')]) {
      for (let year = 2026; year >= 1920; year -= 1) {
        const option = document.createElement('option');
        option.value = String(year);
        option.textContent = String(year);
        yearSelect.append(option);
      }
      yearSelect.value = String(state.year);
    }
    document.querySelectorAll('[data-locale-toggle]').forEach((button) => {
      button.addEventListener('click', () => {
        state.locale = state.locale === 'pt-BR' ? 'en-US' : 'pt-BR';
        localStorage.setItem('locadora.locale', state.locale);
        applyLocale();
        loadShelf();
      });
    });
    applyLocale(false);
    $('#mobile-menu-toggle').addEventListener('click', () => {
      setMobileMenu(!$('#store-header').classList.contains('is-mobile-menu-open'));
    });
    syncProviderControls();
    syncSortControls();
    syncSeriesControls();
    syncLightingControls();
    syncAudioControls('ambience');
    syncAudioControls('music');
    // The 2D menu is transactional: pick genre and year, then "Ir" loads one shelf.
    $('#year-form').addEventListener('submit', (event) => {
      event.preventDefault();
      applyNormalMenuFilters();
    });
    $('#normal-filters-toggle').addEventListener('click', () => setNormalFilters($('#normal-provider-filters').hidden));
    $('#normal-settings-toggle').addEventListener('click', () => setNormalSettings($('#normal-settings').hidden));
    setNormalFilters(!state.providerPreferenceSet);
    $('#immersive-go').addEventListener('click', applyImmersiveFilters);
    $('#provider-checkboxes').addEventListener('change', handleProviderChange);
    $('#immersive-provider-checkboxes').addEventListener('change', handleProviderChange);
    $('#account-provider-checkboxes').addEventListener('change', handleProviderChange);
    $('#ignore-store-year').addEventListener('change', (event) => setIgnoreStoreYear(event.currentTarget.checked));
    $('#immersive-ignore-store-year').addEventListener('change', (event) => {
      setIgnoreStoreYear(event.currentTarget.checked);
    });
    $('#normal-series-toggle').addEventListener('change', (event) => setSeries(event.currentTarget.checked));
    $('#immersive-series-toggle').addEventListener('change', (event) => setSeries(event.currentTarget.checked));
    $('#immersive-toggle').addEventListener('click', () => setMode(state.mode === 'immersive' ? 'normal' : 'immersive'));
    $('#immersive-2d-open').addEventListener('click', () => setMode('normal'));
    $('#immersive-balcony-open').addEventListener('click', () => setMode('balcony'));
    $('#balcony-return-shelf').addEventListener('click', () => setMode('immersive'));
    $('#balcony-panel-open').addEventListener('click', openRentalDesk);
    $('#catalog-search-form').addEventListener('submit', (event) => { event.preventDefault(); searchCatalog(); });
    $('#balcony-zoom-in').addEventListener('click', () => balcony?.zoomIn());
    $('#balcony-zoom-out').addEventListener('click', () => balcony?.zoomOut());
    $('#rent-counter').addEventListener('click', rentCounter);
    $('#streaming-gate-rent').addEventListener('click', quickRentFromGate);
    $('#streaming-gate-watch').addEventListener('click', watchStreamingsFromGate);
    $('#streaming-gate-dialog').addEventListener('close', () => { streamingGateTitle = null; });
    $('#return-selected-rentals').addEventListener('click', returnSelectedRentals);
    $('#rental-confirmation-dialog').addEventListener('close', () => setMode('normal'));
    $('#rental-confirmation-dialog').addEventListener('cancel', (event) => event.preventDefault());
    $('#saved-added-dialog').addEventListener('cancel', (event) => event.preventDefault());
    $('#tip-jar').addEventListener('click', sessionSupport.openDonation);
    $('#return-tip-jar').addEventListener('click', sessionSupport.openDonation);
    $('#basket-donation').addEventListener('click', showBasketDonationNotice);
    $('#immersive-hud-toggle').addEventListener('click', () => setImmersiveHudCollapsed(!$('#immersive-hud').classList.contains('is-collapsed')));
    $('#immersive-filters-toggle').addEventListener('click', () => {
      setImmersiveFilters($('#immersive-filters').hidden);
    });
    $('#immersive-settings-toggle').addEventListener('click', () => {
      setImmersiveSettings($('#immersive-settings').hidden);
    });
    $('#immersive-zoom-in').addEventListener('click', () => immersiveShelf?.zoomIn());
    $('#immersive-zoom-out').addEventListener('click', () => immersiveShelf?.zoomOut());
    document.querySelectorAll('[data-audio-toggle]').forEach((button) => {
      button.addEventListener('click', () => toggleStoreAudio(button.dataset.audioToggle));
    });
    document.querySelectorAll('[data-music-track]').forEach((select) => select.addEventListener('change', selectMusicTrack));
    document.querySelectorAll('[data-audio-volume]').forEach((input) => {
      input.addEventListener('input', (event) => setStoreAudioVolume(input.dataset.audioVolume, Number(event.currentTarget.value)));
    });
    document.querySelectorAll('[data-lighting-control]').forEach((input) => {
      input.addEventListener('input', (event) => setLighting({ ...state.lighting, [input.dataset.lightingControl]: event.currentTarget.value }));
    });
    document.querySelectorAll('[data-lighting-reset]').forEach((button) => button.addEventListener('click', () => setLighting(DEFAULT_LIGHTING)));
    $('#immersive-previous-stand').addEventListener('click', goToPreviousStand);
    $('#immersive-next-stand').addEventListener('click', goToNextStand);

    titleDialog.addEventListener('close', () => {
      viewerToken += 1;
      if (state.mode === 'immersive') immersiveShelf?.setActive?.(true);
      if (inspectionOrigin) {
        restoreInspectionOrigin();
        return;
      }
      if (!returnToCatalogSearch) return;
      returnToCatalogSearch = false;
      window.requestAnimationFrame(() => openCatalogSearch(true));
    });
    $('#counter-open').addEventListener('click', openBasket);
    $('#catalog-search-open').addEventListener('click', () => openCatalogSearch());
    $('#immersive-catalog-search-open').addEventListener('click', () => openCatalogSearch());
    $('#catalog-search-open-counter').addEventListener('click', () => openCatalogSearch());
    $('#immersive-basket-open').addEventListener('click', openBasket);
    $('#take-basket-counter').addEventListener('click', takeBasketToCounter);
    $('#account-return-counter').addEventListener('click', openReturnDesk);
    $('#watchlist-open').addEventListener('click', openWatchlist);
    $('#saved-watch-later-tab').addEventListener('click', () => { activeSavedCollection = 'watch_later'; renderWatchlist(); });
    $('#saved-favorites-tab').addEventListener('click', () => { activeSavedCollection = 'favorite'; renderWatchlist(); });
    document.querySelectorAll('[data-account-collection]').forEach((button) => button.addEventListener('click', () => {
      activeSavedCollection = button.dataset.accountCollection;
      $('#account-dialog').close();
      openWatchlist();
    }));
    $('#balcony-watchlist-open').addEventListener('click', openWatchlist);
    $('#immersive-account-open').addEventListener('click', () => openAccount());
    $('#balcony-account-open').addEventListener('click', () => openAccount());
    $('#account-open').addEventListener('click', () => openAccount());
    $('#account-edit-username').addEventListener('click', () => {
      usernameEditing = true;
      usernameAvailabilityState = 'available';
      renderAccount();
      $('#username-input').focus();
    });
    $('#username-cancel').addEventListener('click', () => {
      window.clearTimeout(usernameAvailabilityTimer);
      usernameEditing = false;
      usernameAvailabilityState = 'idle';
      $('#username-availability').textContent = '';
      renderAccount();
    });
    $('#account-sign-in').addEventListener('click', async () => {
      $('#account-dialog').close();
      try { await window.LocadoraAccount.signIn(); }
      catch (error) { openAccount(error.message); }
    });
    $('#account-sign-out').addEventListener('click', async () => {
      try { await window.LocadoraAccount.signOut(); $('#account-dialog').close(); }
      catch (error) { $('#account-status').textContent = error.message; }
    });
    $('#account-tv-pair').addEventListener('click', pairTvFromWeb);
    $('#username-input').addEventListener('input', (event) => {
      window.clearTimeout(usernameAvailabilityTimer);
      usernameAvailabilityState = 'checking';
      syncUsernameSubmit();
      const username = event.currentTarget.value;
      usernameAvailabilityTimer = window.setTimeout(() => checkUsernameAvailability(username), 250);
    });
    $('#username-form').addEventListener('submit', async (event) => {
      event.preventDefault();
      window.clearTimeout(usernameAvailabilityTimer);
      const input = $('#username-input');
      await checkUsernameAvailability(input.value);
      if (usernameAvailabilityState !== 'available') return;
      const save = $('#username-save');
      save.disabled = true;
      try {
        const { profile } = await window.LocadoraAccount.request('/v1/profile', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: input.value }) });
        state.member.profile = profile;
        usernameEditing = false;
        usernameAvailabilityState = 'idle';
        $('#username-availability').textContent = 'Nome de usuário salvo. Use o novo nome no próximo login.';
        renderAccount();
        await refreshMemberData();
        await resumePendingRental();
      } catch (error) {
        usernameAvailabilityState = 'invalid';
        $('#account-status').textContent = error.message;
        syncUsernameSubmit();
      }
    });
    $('#rental-limit-form').addEventListener('submit', async (event) => {
      event.preventDefault();
      const version = memberSessionVersion;
      const save = $('#rental-limit-save');
      save.disabled = true;
      $('#rental-limit-status').textContent = '';
      try {
        const result = await window.LocadoraAccount.request('/v1/rental-limit', {
          method: 'PUT', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ rentalLimit: Number($('#account-rental-limit').value) }),
        });
        if (version !== memberSessionVersion || !state.member.profile) return;
        state.member.profile.rentalLimit = result.rentalLimit;
        renderAccountOverview();
        renderBasket();
        renderBalconyPanel();
        $('#rental-limit-status').textContent = state.locale === 'pt-BR' ? 'Limite salvo para o site e o aplicativo.' : 'Limit saved for the website and app.';
      } catch (error) {
        if (version === memberSessionVersion) $('#rental-limit-status').textContent = error.message;
      } finally { save.disabled = false; }
    });
    $('#account-history-more').addEventListener('click', loadMoreAccountHistory);
    if (window.locadoraIsPublic) {
      $('#sources-open').hidden = true;
    } else {
      $('#sources-open').addEventListener('click', () => { renderSources(); sourcesDialog.showModal(); });
      $('#source-form').addEventListener('submit', async (event) => {
        event.preventDefault();
        const form = event.currentTarget;
        const message = $('#source-message');
        const button = form.querySelector('button');
        message.textContent = 'Checking manifest…';
        button.disabled = true;
        try {
          const data = Object.fromEntries(new FormData(form));
          const { source } = await api('/api/sources', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data) });
          form.reset();
          message.textContent = `${source.name} connected.`;
          await renderSources();
          loadShelf();
        } catch (error) { message.textContent = error.message; }
        finally { button.disabled = false; }
      });
    }
    $('#retry-shelf').addEventListener('click', loadShelf);
    $('#load-more-shelf').addEventListener('click', goToNextStand);
    $('#person-view-stand').addEventListener('click', applyCreditStand);
    $('#back-to-aisle').addEventListener('click', backToAisle);
    $('#immersive-back-to-aisle').addEventListener('click', backToAisle);
    $('#credit-stand-all-providers').addEventListener('click', showAllCreditStreamings);
    const dialogBackdropPresses = new WeakSet();
    for (const dialog of document.querySelectorAll('dialog')) {
      dialog.addEventListener('pointerdown', (event) => {
        if (event.target === dialog) dialogBackdropPresses.add(dialog);
        else dialogBackdropPresses.delete(dialog);
      });
      dialog.addEventListener('pointercancel', () => dialogBackdropPresses.delete(dialog));
      dialog.addEventListener('click', (event) => {
        const beganOnBackdrop = dialogBackdropPresses.delete(dialog);
        if (event.target === dialog && beganOnBackdrop && dialog.id !== 'rental-confirmation-dialog') dialog.close();
      });
    }
  }

  wireEvents();
  initMemberAccount();
  window.addEventListener('pagehide', disposeVhsViewer, { once: true });
  loadProviderRegistry();
  saveCounter();
  void syncCataloguePolicy();
  setMode('immersive');
  setYear(state.year);
})();
