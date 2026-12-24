/**
 * Will's Locadora — lean Samsung TV (Tizen 5.5) client.
 *
 * One 5 × 2 poster shelf (10 titles per page), one simple title sheet and the
 * Stremio handoff. No WebGL, no 3D tape inspection, no shared web app modules:
 * everything is plain DOM written for the TV's Chromium 69 so a page paints
 * quickly on the TV's hardware.
 *
 * Data comes from the public read-only `locadora-api` Worker. All requests are
 * GETs; rentals/accounts stay out of this client.
 */
import { createSamsungRuntime } from './samsung-runtime.mjs';

const runtime = createSamsungRuntime(window);
const API_BASE = 'https://locadora-api.willstartpage.workers.dev/v1';
const PAGE_SIZE = 10;
const MIN_YEAR = 1920;
const MAX_YEAR = new Date().getFullYear();
const SHELF_STORAGE_KEY = 'locadora.tv2.shelf';
const REQUEST_TIMEOUT_MS = 9000;

const GENRES = [
  { label: 'Ação e aventura', api: 'Action,Adventure' },
  { label: 'Comédia', api: 'Comedy' },
  { label: 'Terror', api: 'Horror' },
  { label: 'Ficção e fantasia', api: 'Sci-Fi,Fantasy' },
  { label: 'Drama', api: 'Drama' },
  { label: 'Crime e suspense', api: 'Crime,Thriller,Mystery' },
  { label: 'Romance', api: 'Romance' },
  { label: 'Família e animação', api: 'Family,Animation' },
  { label: 'Documentário', api: 'Documentary' },
];

const GENRE_NAME_PT = {
  Action: 'Ação', Adventure: 'Aventura', Animation: 'Animação', Comedy: 'Comédia', Crime: 'Crime',
  Documentary: 'Documentário', Drama: 'Drama', Family: 'Família', Fantasy: 'Fantasia', History: 'História',
  Horror: 'Terror', Music: 'Música', Mystery: 'Mistério', Romance: 'Romance', 'Science Fiction': 'Ficção científica',
  'Sci-Fi': 'Ficção científica', Thriller: 'Suspense', War: 'Guerra', Western: 'Faroeste',
};

const ARROW_KEYS = { 37: 'left', 38: 'up', 39: 'right', 40: 'down' };
const BACK_KEY = 10009;

const $ = (selector) => document.querySelector(selector);

const state = {
  genreIndex: 0,
  year: MAX_YEAR,
  stand: 0,
  page: 0,
  titles: [],
  hasNextStand: false,
  loadingShelf: false,
  requestToken: 0,
};

let activeTitle = null;
let detailToken = 0;
let detailReturnFocus = null;
let resumeSearchAfterTitle = false;
let pickerDraft = { genreIndex: 0, year: MAX_YEAR };
let searchQuery = '';
let searchResults = [];

function readSavedShelf() {
  try {
    const saved = JSON.parse(window.localStorage.getItem(SHELF_STORAGE_KEY) || 'null');
    if (!saved || typeof saved !== 'object') return;
    if (Number.isInteger(saved.genreIndex) && saved.genreIndex >= 0 && saved.genreIndex < GENRES.length) state.genreIndex = saved.genreIndex;
    if (Number.isInteger(saved.year) && saved.year >= MIN_YEAR && saved.year <= MAX_YEAR) state.year = saved.year;
  } catch (error) { /* Fresh defaults when the TV storage is unavailable. */ }
}

function saveShelfChoice() {
  try {
    window.localStorage.setItem(SHELF_STORAGE_KEY, JSON.stringify({ genreIndex: state.genreIndex, year: state.year }));
  } catch (error) { /* Persistence is best effort. */ }
}

async function requestJson(path) {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const response = await window.fetch(`${API_BASE}${path}`, { signal: controller.signal, headers: { accept: 'application/json' } });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error((body && body.error) || `HTTP ${response.status}`);
    return body;
  } finally {
    window.clearTimeout(timer);
  }
}

/** TMDB artwork travels through the public Worker's image pass, so the TV
 *  package only needs one allowed network origin. */
function posterUrl(source, size) {
  if (typeof source !== 'string' || !source) return '';
  const sized = source.replace('/t/p/w500/', `/t/p/${size}/`).replace('/t/p/w1280/', `/t/p/${size}/`);
  return `${API_BASE}/image?${new URLSearchParams({ url: sized }).toString()}`;
}

function genreNames(genres) {
  if (!Array.isArray(genres)) return [];
  return genres.slice(0, 3).map((name) => GENRE_NAME_PT[name] || String(name));
}

function totalPages() {
  return Math.max(1, Math.ceil(state.titles.length / PAGE_SIZE));
}

function pageTitles() {
  return state.titles.slice(state.page * PAGE_SIZE, (state.page + 1) * PAGE_SIZE);
}

function shelfHeading() {
  const genre = GENRES[state.genreIndex];
  $('#shelf-title').textContent = genre.label;
}

function setStageMessage(text, action) {
  const message = $('#stage-message');
  message.replaceChildren(document.createTextNode(text));
  if (action) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'primary';
    button.textContent = action.label;
    button.addEventListener('click', action.onClick);
    message.append(button);
  }
  message.hidden = false;
}

function hideStageMessage() {
  $('#stage-message').hidden = true;
}

function showBootError(text, retry) {
  $('#boot').hidden = false;
  $('#boot-status').textContent = text;
  let button = $('#boot-retry');
  if (!retry) { if (button) button.remove(); return; }
  if (!button) {
    button = document.createElement('button');
    button.id = 'boot-retry';
    button.type = 'button';
    button.className = 'primary';
    button.textContent = 'Tentar novamente';
    button.addEventListener('click', retry);
    $('#boot').append(button);
  }
  button.onclick = null;
  button.addEventListener('click', retry);
  button.focus();
}

async function loadShelf({ stand = 0, page = 0, focus = 'first' } = {}) {
  const token = ++state.requestToken;
  state.loadingShelf = true;
  shelfHeading();
  $('#shelf-caption').textContent = 'Abrindo as caixas…';
  try {
    const genre = GENRES[state.genreIndex];
    const body = await requestJson(`/shelf?genre=${encodeURIComponent(genre.api)}&year=${state.year}&type=movie&stand=${stand}&providers=&ignoreStoreYear=false&sort=relevance&locale=pt-BR`);
    if (token !== state.requestToken) return;
    state.titles = Array.isArray(body.titles) ? body.titles : [];
    state.hasNextStand = Boolean(body.hasNextStand);
    state.stand = stand;
    state.page = page;
    state.loadingShelf = false;
    $('#boot').hidden = true;
    $('#app').hidden = false;
    renderGrid({ focus });
  } catch (error) {
    if (token !== state.requestToken) return;
    state.loadingShelf = false;
    if ($('#app').hidden) {
      showBootError('Não foi possível abrir a estante.', () => {
        const button = $('#boot-retry');
        if (button) button.remove();
        void loadShelf({ stand: state.stand, page: state.page });
      });
      return;
    }
    $('#shelf-caption').textContent = '';
    $('#grid').replaceChildren();
    setStageMessage('Não foi possível abrir a estante.', { label: 'Tentar novamente', onClick: () => { void loadShelf({ stand: state.stand, page: state.page }); } });
    const retry = $('#stage-message button');
    if (retry) retry.focus();
  }
}

function createCard(title) {
  const card = document.createElement('button');
  card.type = 'button';
  card.className = 'card';
  card.setAttribute('aria-label', `${title.name}${title.year ? `, ${title.year}` : ''}`);
  if (title.poster) {
    const image = document.createElement('img');
    image.alt = '';
    image.decoding = 'async';
    image.addEventListener('error', () => { card.classList.add('is-empty'); image.remove(); });
    image.src = posterUrl(title.poster, 'w342');
    card.append(image);
  } else {
    card.classList.add('is-empty');
  }
  const label = document.createElement('span');
  label.className = 'card-title';
  label.textContent = title.name;
  card.append(label);
  card.addEventListener('click', () => openTitle(title));
  card.addEventListener('focus', updateFocusedInfo);
  return card;
}

function renderGrid({ focus = 'first' } = {}) {
  const grid = $('#grid');
  hideStageMessage();
  grid.replaceChildren();
  const slice = pageTitles();
  $('#page-indicator').textContent = `${state.page + 1}/${totalPages()}`;
  $('#prev-page').disabled = state.page === 0 && state.stand === 0;
  $('#next-page').disabled = state.page >= totalPages() - 1 && !state.hasNextStand;
  const genre = GENRES[state.genreIndex];
  $('#shelf-caption').textContent = `${state.year - 19}–${state.year} · ${state.titles.length} fitas · ${genre.label}`;
  if (!slice.length) {
    $('#focused-title').textContent = '';
    $('#focused-meta').textContent = '';
    setStageMessage('Esta estante voltou vazia.', { label: 'Trocar estante', onClick: openPicker });
    return;
  }
  for (const title of slice) grid.append(createCard(title));
  const cards = grid.querySelectorAll('.card');
  const target = focus === 'last' ? cards[cards.length - 1] : cards[0];
  if (target) target.focus();
  updateFocusedInfo();
}

function updateFocusedInfo() {
  const active = document.activeElement;
  const cards = Array.from($('#grid').querySelectorAll('.card'));
  const index = cards.indexOf(active);
  const title = index >= 0 ? pageTitles()[index] : null;
  if (!title) return;
  $('#focused-title').textContent = title.name;
  const meta = [];
  if (title.year) meta.push(String(title.year));
  const genres = genreNames(title.genres);
  if (genres.length) meta.push(genres.join(', '));
  if (title.imdbRating) meta.push(`★ ${Number(title.imdbRating).toFixed(1)}`);
  $('#focused-meta').textContent = meta.join(' · ');
}

function changePage(delta, focus) {
  if (state.loadingShelf) return;
  const next = state.page + delta;
  if (next >= 0 && next < totalPages()) {
    state.page = next;
    renderGrid({ focus });
    return;
  }
  if (delta > 0 && state.hasNextStand) {
    void loadShelf({ stand: state.stand + 1, page: 0, focus: 'first' });
    return;
  }
  if (delta < 0 && state.stand > 0) {
    void loadShelf({ stand: state.stand - 1, page: 0, focus: 'first' });
  }
}

/* ---- Focus movement (one geometric walker for shelf, header and dialogs) -- */

function focusablesIn(scope) {
  return Array.from(scope.querySelectorAll('button, input'))
    .filter((element) => !element.disabled && !element.hidden && element.offsetParent !== null);
}

function moveFocus(direction) {
  const dialog = document.querySelector('dialog[open]');
  const scope = dialog || document;
  const list = focusablesIn(scope);
  if (!list.length) return false;
  const current = document.activeElement;
  if (!list.includes(current)) {
    list[0].focus();
    return true;
  }
  const origin = current.getBoundingClientRect();
  const ox = origin.left + origin.width / 2;
  const oy = origin.top + origin.height / 2;
  const horizontal = direction === 'left' || direction === 'right';
  let best = null;
  let bestScore = Infinity;
  for (const element of list) {
    if (element === current) continue;
    const rect = element.getBoundingClientRect();
    const dx = rect.left + rect.width / 2 - ox;
    const dy = rect.top + rect.height / 2 - oy;
    if (direction === 'left' && dx > -4) continue;
    if (direction === 'right' && dx < 4) continue;
    if (direction === 'up' && dy > -4) continue;
    if (direction === 'down' && dy < 4) continue;
    const score = (horizontal ? Math.abs(dx) : Math.abs(dy)) + (horizontal ? Math.abs(dy) : Math.abs(dx)) * 3;
    if (score < bestScore) {
      bestScore = score;
      best = element;
    }
  }
  if (!best) return false;
  best.focus();
  return true;
}

/* ---- Dialogs ------------------------------------------------------------- */

function openDialog(dialog, initialFocus) {
  if (!dialog.open) dialog.showModal();
  if (initialFocus && typeof initialFocus.focus === 'function') initialFocus.focus();
}

function closeDialog(dialog) {
  if (dialog.open) dialog.close();
}

function returnFocus(element) {
  if (element && element.isConnected && !element.disabled) element.focus();
  else returnFocusToShelf();
}

function returnFocusToShelf() {
  const cards = $('#grid').querySelectorAll('.card');
  if (cards.length) cards[0].focus();
  else $('#open-picker').focus();
}

/* ---- Title sheet --------------------------------------------------------- */

function stremioUriFor(title) {
  const imdbId = String(title.imdbId || '').trim();
  if (!/^tt\d{5,12}$/.test(imdbId)) throw new Error('missing-imdb');
  return title.type === 'series'
    ? `stremio:///detail/series/${imdbId}`
    : `stremio:///detail/movie/${imdbId}/${imdbId}`;
}

function providerNames(title) {
  const source = title.availabilityBR && Array.isArray(title.availabilityBR.subscriptionProviders)
    ? title.availabilityBR.subscriptionProviders
    : [];
  return source.filter((name) => typeof name === 'string' && name.trim()).slice(0, 4);
}

function renderDetail(title) {
  const poster = $('#detail-poster');
  poster.onerror = () => { poster.hidden = true; };
  if (title.poster) {
    poster.src = posterUrl(title.poster, 'w500');
    poster.hidden = false;
  } else {
    poster.removeAttribute('src');
    poster.hidden = true;
  }
  $('#detail-name').textContent = title.name || '—';
  const meta = [];
  if (title.year) meta.push(String(title.year));
  const genres = genreNames(title.genres);
  if (genres.length) meta.push(genres.join(', '));
  if (title.runtime) meta.push(`${title.runtime} min`);
  if (title.certificationBR) meta.push(title.certificationBR);
  if (title.imdbRating) meta.push(`★ ${Number(title.imdbRating).toFixed(1)}`);
  $('#detail-meta').textContent = meta.join(' · ');
  $('#detail-description').textContent = title.description || 'Sem sinopse disponível.';
  const providers = providerNames(title);
  $('#detail-providers').textContent = providers.length ? `Streamings no Brasil: ${providers.join(' · ')}` : '';
  $('#detail-providers').hidden = !providers.length;
  $('#watch-stremio').disabled = false;
}

async function hydrateTitle(title, token) {
  // Shelf rows already carry the IMDb id, description and genres for almost
  // every title; only search hits or thin records need the extra Worker call.
  if (title.imdbId && title.description) return;
  $('#detail-status').textContent = 'Carregando a ficha…';
  try {
    const body = await requestJson(`/title?type=${encodeURIComponent(title.type)}&id=${encodeURIComponent(title.id)}&locale=pt-BR`);
    if (token !== detailToken || !activeTitle) return;
    const meta = body.meta || body;
    activeTitle = Object.assign({}, title, meta, {
      id: title.id, type: title.type, name: title.name || meta.name, year: title.year || meta.year,
      poster: title.poster || meta.poster, imdbId: meta.imdbId || title.imdbId,
    });
    renderDetail(activeTitle);
    $('#detail-status').textContent = '';
  } catch (error) {
    if (token === detailToken) $('#detail-status').textContent = 'Ficha completa indisponível — usando os dados da estante.';
  }
}

function openTitle(title) {
  activeTitle = title;
  detailToken += 1;
  detailReturnFocus = document.activeElement;
  $('#detail-status').textContent = '';
  renderDetail(title);
  const dialog = $('#title-dialog');
  openDialog(dialog, $('#watch-stremio'));
  void hydrateTitle(title, detailToken);
}

function closeTitleDialog() {
  closeDialog($('#title-dialog'));
  detailToken += 1;
  activeTitle = null;
  const previous = detailReturnFocus;
  detailReturnFocus = null;
  if (resumeSearchAfterTitle) {
    resumeSearchAfterTitle = false;
    openSearch();
    return;
  }
  if (previous && previous.isConnected && !previous.disabled) previous.focus();
  else returnFocusToShelf();
}

async function watchInStremio() {
  if (!activeTitle) return;
  let uri = '';
  try {
    uri = stremioUriFor(activeTitle);
  } catch (error) {
    $('#detail-status').textContent = 'Esta fita não tem IMDb ID; não dá para abrir no Stremio.';
    return;
  }
  const button = $('#watch-stremio');
  const status = $('#detail-status');
  button.disabled = true;
  status.textContent = 'Abrindo no Stremio…';
  try {
    const result = await runtime.openProvider({ providerId: 'stremio', stremioUri: uri });
    if (result.status === 'exact') status.textContent = 'Stremio aberto nesta fita.';
    else if (result.status === 'app_home') status.textContent = 'Stremio aberto — escolha a fita por lá.';
    else status.textContent = 'Stremio não encontrado nesta TV.';
  } catch (error) {
    status.textContent = 'Não foi possível abrir o Stremio.';
  } finally {
    button.disabled = false;
  }
}

/* ---- Shelf picker -------------------------------------------------------- */

function syncPicker() {
  document.querySelectorAll('#genre-options button').forEach((button) => {
    button.setAttribute('aria-pressed', String(Number(button.dataset.genreIndex) === pickerDraft.genreIndex));
  });
  $('#year-value').textContent = String(pickerDraft.year);
  $('#year-back10').disabled = pickerDraft.year - 10 < MIN_YEAR;
  $('#year-prev').disabled = pickerDraft.year - 1 < MIN_YEAR;
  $('#year-next').disabled = pickerDraft.year + 1 > MAX_YEAR;
  $('#year-forward10').disabled = pickerDraft.year + 10 > MAX_YEAR;
}

function buildGenreButtons() {
  const host = $('#genre-options');
  GENRES.forEach((genre, index) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = genre.label;
    button.dataset.genreIndex = String(index);
    button.addEventListener('click', () => {
      pickerDraft.genreIndex = index;
      syncPicker();
    });
    host.append(button);
  });
}

function stepYear(delta) {
  const next = pickerDraft.year + delta;
  if (next < MIN_YEAR || next > MAX_YEAR) return;
  pickerDraft.year = next;
  syncPicker();
}

function openPicker() {
  pickerDraft = { genreIndex: state.genreIndex, year: state.year };
  syncPicker();
  const dialog = $('#picker-dialog');
  const selected = document.querySelector(`#genre-options button[data-genre-index="${pickerDraft.genreIndex}"]`);
  openDialog(dialog, selected || $('#apply-shelf'));
}

function closePicker() {
  closeDialog($('#picker-dialog'));
  returnFocus($('#open-picker'));
}

function applyShelf() {
  state.genreIndex = pickerDraft.genreIndex;
  state.year = pickerDraft.year;
  saveShelfChoice();
  closeDialog($('#picker-dialog'));
  void loadShelf({ stand: 0, page: 0, focus: 'first' });
}

/* ---- Search -------------------------------------------------------------- */

function buildSearchCard(title) {
  const card = document.createElement('button');
  card.type = 'button';
  card.className = 'card';
  card.setAttribute('aria-label', `${title.name}${title.year ? `, ${title.year}` : ''}`);
  if (title.poster) {
    const image = document.createElement('img');
    image.alt = '';
    image.decoding = 'async';
    image.addEventListener('error', () => { card.classList.add('is-empty'); image.remove(); });
    image.src = posterUrl(title.poster, 'w342');
    card.append(image);
  } else {
    card.classList.add('is-empty');
  }
  const label = document.createElement('span');
  label.className = 'card-title';
  label.textContent = title.name;
  card.append(label);
  card.addEventListener('click', () => {
    resumeSearchAfterTitle = true;
    closeDialog($('#search-dialog'));
    openTitle(title);
  });
  return card;
}

function renderSearchResults(titles) {
  const host = $('#search-results');
  host.replaceChildren(...titles.map(buildSearchCard));
  if (titles.length) {
    const first = host.querySelector('.card');
    if (first) first.focus();
  }
}

async function submitSearch(event) {
  event.preventDefault();
  const query = $('#search-input').value.trim();
  if (query.length < 2) {
    $('#search-status').textContent = 'Digite ao menos duas letras.';
    return;
  }
  searchQuery = query;
  $('#search-status').textContent = 'Buscando…';
  $('#search-results').replaceChildren();
  try {
    const body = await requestJson(`/search?q=${encodeURIComponent(query)}&locale=pt-BR`);
    if (searchQuery !== query) return;
    searchResults = Array.isArray(body.titles) ? body.titles : [];
    $('#search-status').textContent = searchResults.length ? `${searchResults.length} títulos encontrados` : 'Nada encontrado com esse nome.';
    renderSearchResults(searchResults);
  } catch (error) {
    if (searchQuery !== query) return;
    $('#search-status').textContent = 'Não foi possível buscar agora. Tente de novo.';
  }
}

function openSearch() {
  if (searchResults.length) {
    $('#search-status').textContent = `${searchResults.length} títulos encontrados`;
    renderSearchResults(searchResults);
  } else {
    $('#search-status').textContent = 'Procure pelo nome do filme.';
    $('#search-results').replaceChildren();
  }
  const dialog = $('#search-dialog');
  openDialog(dialog, $('#search-input'));
}

function closeSearch() {
  closeDialog($('#search-dialog'));
  returnFocus($('#open-search'));
}

/* ---- Keys ------------------------------------------------------------------ */

function closeTopDialog() {
  const dialog = document.querySelector('dialog[open]');
  if (!dialog) return false;
  if (dialog.id === 'title-dialog') closeTitleDialog();
  else if (dialog.id === 'picker-dialog') closePicker();
  else if (dialog.id === 'search-dialog') closeSearch();
  else closeDialog(dialog);
  return true;
}

function onKeyDown(event) {
  if (event.keyCode === BACK_KEY || event.keyCode === 27) {
    if (closeTopDialog()) event.preventDefault();
    else if (event.keyCode === BACK_KEY) { runtime.exit(); event.preventDefault(); }
    return;
  }
  const direction = ARROW_KEYS[event.keyCode];
  if (!direction) return;
  const active = document.activeElement;
  const inField = active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA');
  if (inField && (direction === 'left' || direction === 'right')) return;
  const moved = moveFocus(direction);
  const openDialogElement = document.querySelector('dialog[open]');
  if (!moved && !openDialogElement && active && active.classList && active.classList.contains('card')) {
    if (direction === 'right') changePage(1, 'first');
    else if (direction === 'left') changePage(-1, 'last');
  }
  event.preventDefault();
}

/* ---- Wiring ---------------------------------------------------------------- */

function wireEvents() {
  $('#open-picker').addEventListener('click', openPicker);
  $('#open-search').addEventListener('click', openSearch);
  $('#prev-page').addEventListener('click', () => changePage(-1, 'last'));
  $('#next-page').addEventListener('click', () => changePage(1, 'first'));
  $('#watch-stremio').addEventListener('click', () => { void watchInStremio(); });
  $('#close-title').addEventListener('click', closeTitleDialog);
  $('#year-back10').addEventListener('click', () => stepYear(-10));
  $('#year-prev').addEventListener('click', () => stepYear(-1));
  $('#year-next').addEventListener('click', () => stepYear(1));
  $('#year-forward10').addEventListener('click', () => stepYear(10));
  $('#apply-shelf').addEventListener('click', applyShelf);
  $('#search-form').addEventListener('submit', (event) => { void submitSearch(event); });
  document.querySelectorAll('[data-close]').forEach((button) => {
    button.addEventListener('click', () => {
      if (button.dataset.close === 'picker-dialog') closePicker();
      else if (button.dataset.close === 'search-dialog') closeSearch();
    });
  });
  ['title-dialog', 'picker-dialog', 'search-dialog'].forEach((id) => {
    const dialog = document.getElementById(id);
    dialog.addEventListener('cancel', (event) => event.preventDefault());
  });
  document.addEventListener('keydown', onKeyDown);
}

function init() {
  readSavedShelf();
  buildGenreButtons();
  wireEvents();
  void loadShelf({ stand: 0, page: 0 });
}

init();
