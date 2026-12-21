import test from 'node:test';
import assert from 'node:assert/strict';
import { createLocadoraDataWorker, databaseError, hashOpaqueValue, isReservedWillUsername, mapActiveRentalRow, normalizeCatalogueBlock, sendResendEmail } from '../workers/locadora-data/src/index.mjs';

function jsonRequest(path, { method = 'GET', token = 'valid-token', body } = {}) {
  return new Request(`https://data.example${path}`, {
    method,
    headers: {
      origin: 'https://www.sitedoillan.com.br',
      authorization: `Bearer ${token}`,
      ...(body ? { 'content-type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
}

function createRepository() {
  return {
    async getState(userId) {
      assert.equal(userId, 'user_123');
      return {
        profile: { userId, username: 'will' },
        watchlist: [],
        collections: { watch_later: [], favorite: [] },
        activeRental: { id: 'rental-1', items: [] },
        history: [],
      };
    },
  };
}

function tvRequest(path, { method = 'GET', token = '', body } = {}) {
  return new Request(`https://data.example${path}`, {
    method,
    headers: {
      origin: 'null',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(body ? { 'content-type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
}

test('active rental state excludes tapes that have already been returned', () => {
  const active = mapActiveRentalRow({
    id: 'rental-1',
    opened_at: '2026-08-01T10:00:00Z',
    rental_items: [
      { id: 'item-active', tmdb_id: 603, title_type: 'movie', title_snapshot: 'The Matrix', release_year_snapshot: 1999, rented_at: '2026-08-01T10:00:00Z', returned_at: null },
      { id: 'item-returned', tmdb_id: 680, title_type: 'movie', title_snapshot: 'Pulp Fiction', release_year_snapshot: 1994, rented_at: '2026-08-01T10:00:00Z', returned_at: '2026-08-01T12:00:00Z' },
    ],
  });

  assert.deepEqual(active.items.map((item) => item.id), ['item-active']);
});

test('TV pairing authorizes a browser account and returns a device token without TV password login', async () => {
  let pairingHash = '';
  const repository = {
    async createTvPairing(codeHash) { pairingHash = codeHash; return { id: 'pair-1', expiresAt: '2026-09-22T12:10:00Z' }; },
    async authorizeTvPairing(codeHash, userId) { assert.equal(codeHash, pairingHash); assert.equal(userId, 'user-will'); return { pairingId: 'pair-1', username: 'will' }; },
    async claimTvPairing(codeHash) { assert.equal(codeHash, pairingHash); return { status: 'paired', token: 'tv_issued_token_123456789012345', username: 'will' }; },
    async resolveTvDeviceToken(token) { return token === 'tv_issued_token_123456789012345' ? { id: 'device-1', userId: 'user-will' } : null; },
    async getState(userId) { assert.equal(userId, 'user-will'); return { profile: { username: 'will' }, activeRental: null, history: [] }; },
  };
  const worker = createLocadoraDataWorker({ authenticate: async () => 'user-will', createRepository: () => repository });
  const start = await worker.fetch(tvRequest('/v1/tv/pairing/start', { method: 'POST', body: {} }), { ALLOWED_ORIGINS: 'https://www.sitedoillan.com.br' });
  assert.equal(start.status, 200);
  const { code } = await start.json();
  assert.match(code, /^\d{6}$/);
  const authorize = await worker.fetch(tvRequest('/v1/tv/pairing/authorize', { method: 'POST', body: { code } }), { ALLOWED_ORIGINS: 'https://www.sitedoillan.com.br' });
  assert.deepEqual(await authorize.json(), { authorized: true, username: 'will' });
  const status = await worker.fetch(tvRequest(`/v1/tv/pairing/status?code=${code}`), { ALLOWED_ORIGINS: 'https://www.sitedoillan.com.br' });
  assert.deepEqual(await status.json(), { status: 'paired', token: 'tv_issued_token_123456789012345', username: 'will' });
  const state = await worker.fetch(tvRequest('/v1/tv/state', { token: 'tv_issued_token_123456789012345' }), { ALLOWED_ORIGINS: 'https://www.sitedoillan.com.br' });
  assert.equal((await state.json()).profile.username, 'will');
  assert.equal(await hashOpaqueValue('pairing-test').then((value) => value.length), 64);
});

test('active rental state marks a blocked tape unavailable without losing its rental identity', () => {
  const active = mapActiveRentalRow({
    id: 'rental-1',
    opened_at: '2026-08-01T10:00:00Z',
    rental_items: [
      { id: 'item-active', canonical_key: 'movie:603', tmdb_id: 603, title_type: 'movie', title_snapshot: 'The Matrix', release_year_snapshot: 1999, rented_at: '2026-08-01T10:00:00Z', returned_at: null },
    ],
  }, new Set(['movie:603']));

  assert.deepEqual(active.items[0], {
    id: 'item-active', canonicalKey: 'movie:603', tmdbId: 603, type: 'movie', name: 'The Matrix', year: 1999,
    unavailable: true, rentedAt: '2026-08-01T10:00:00Z', returnedAt: null, watchedStatus: undefined,
  });
});

test('Will-like ASCII username variants are recognized before profile changes', () => {
  assert.equal(isReservedWillUsername('will'), true);
  assert.equal(isReservedWillUsername('w1ll'), true);
  assert.equal(isReservedWillUsername('wi11'), true);
  assert.equal(isReservedWillUsername('w_i-l_l'), true);
  assert.equal(isReservedWillUsername('willy'), false);
});

test('admin user directory and session revocation are protected by the admin authenticator', async () => {
  const calls = [];
  const worker = createLocadoraDataWorker({
    adminAuthenticate: async () => ({ id: 'admin-1', email: 'emaildoillan@protonmail.com' }),
    createRepository: () => ({
      async listAdminUsers() { return [{ id: 'user-1', email: 'person@example.com', username: 'person', rentalCount: 1, activeRentalCount: 0, reviewCount: 1, watchedCount: 1 }]; },
      async revokeUserSessions(userId) { calls.push(userId); return { revoked: 2 }; },
    }),
  });
  const users = await worker.fetch(jsonRequest('/v1/admin/users'), { ALLOWED_ORIGINS: 'https://www.sitedoillan.com.br' });
  assert.equal(users.status, 200);
  assert.equal((await users.json()).users[0].username, 'person');
  const revoke = await worker.fetch(jsonRequest('/v1/admin/users/user-1/revoke-sessions', { method: 'POST', body: {} }), { ALLOWED_ORIGINS: 'https://www.sitedoillan.com.br' });
  assert.deepEqual(await revoke.json(), { revoked: 2 });
  assert.deepEqual(calls, ['user-1']);
});

test('admin user detail is owner-only and returns the small private account view', async () => {
  const calls = [];
  const worker = createLocadoraDataWorker({
    adminAuthenticate: async () => ({ id: 'admin-1', email: 'emaildoillan@protonmail.com' }),
    createRepository: () => ({
      async getAdminUserDetail(userId) {
        calls.push(userId);
        return { user: { id: userId, email: 'person@example.com' }, collections: { watch_later: [], favorite: [] }, activeRental: [], history: [] };
      },
    }),
  });
  const response = await worker.fetch(jsonRequest('/v1/admin/users/user-1'), { ALLOWED_ORIGINS: 'https://www.sitedoillan.com.br' });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).user.email, 'person@example.com');
  assert.deepEqual(calls, ['user-1']);
});

test('admin routes reject a non-admin session before touching the repository', async () => {
  const worker = createLocadoraDataWorker({ adminAuthenticate: async () => null, createRepository: () => assert.fail('must not create repository') });
  const response = await worker.fetch(jsonRequest('/v1/admin/users'), { ALLOWED_ORIGINS: 'https://www.sitedoillan.com.br' });
  assert.equal(response.status, 403);
  assert.deepEqual(await response.json(), { error: 'Admin access required' });
});

test('catalogue block input is canonical and rejects malformed owner actions', () => {
  assert.deepEqual(normalizeCatalogueBlock({ type: 'movie', tmdbId: '603', reason: 'Foreign adult title' }), {
    type: 'movie', tmdbId: 603, canonicalKey: 'movie:603', reason: 'Foreign adult title',
  });
  assert.equal(normalizeCatalogueBlock({ type: 'tv', tmdbId: 603, reason: 'bad type' }), null);
  assert.equal(normalizeCatalogueBlock({ type: 'movie', tmdbId: 0, reason: 'bad id' }), null);
  assert.equal(normalizeCatalogueBlock({ type: 'movie', tmdbId: 603, reason: '   ' }), null);
});

test('owner catalogue routes list, block, publish, and restore policy state', async () => {
  const calls = [];
  const blocks = [{ id: 'block-1', type: 'movie', tmdbId: 603, canonicalKey: 'movie:603', reason: 'Unsuitable title', active: true }];
  const worker = createLocadoraDataWorker({
    adminAuthenticate: async () => ({ id: 'admin-1', email: 'emaildoillan@protonmail.com' }),
    createRepository: () => ({
      async listCatalogueBlocks(input) { calls.push(['list', input]); return { blocks, total: 1, limit: input.limit, offset: input.offset }; },
      async createCatalogueBlock(userId, block) { calls.push(['create', userId, block]); return blocks[0]; },
      async restoreCatalogueBlock(userId, type, tmdbId) { calls.push(['restore', userId, type, tmdbId]); return { ...blocks[0], active: false, removedBy: userId }; },
      async listActiveCatalogueKeys() { calls.push(['keys']); return ['movie:603']; },
    }),
  });
  const list = await worker.fetch(jsonRequest('/v1/admin/catalogue/blocks?active=active&limit=10&q=603'), { ALLOWED_ORIGINS: 'https://www.sitedoillan.com.br' });
  assert.equal(list.status, 200);
  assert.equal((await list.json()).blocks[0].canonicalKey, 'movie:603');
  const create = await worker.fetch(jsonRequest('/v1/admin/catalogue/blocks', { method: 'POST', body: { type: 'movie', tmdbId: 603, reason: 'Unsuitable title' } }), { ALLOWED_ORIGINS: 'https://www.sitedoillan.com.br' });
  assert.equal(create.status, 201);
  assert.equal((await create.json()).policyVersion, 0);
  const restore = await worker.fetch(jsonRequest('/v1/admin/catalogue/blocks/movie/603/restore', { method: 'POST', body: {} }), { ALLOWED_ORIGINS: 'https://www.sitedoillan.com.br' });
  assert.equal(restore.status, 200);
  assert.equal((await restore.json()).block.active, false);
  assert.deepEqual(calls.map(([name]) => name), ['list', 'create', 'keys', 'restore', 'keys']);
});

test('owner review moderation and aggregate metrics routes validate and delegate safely', async () => {
  const calls = [];
  const worker = createLocadoraDataWorker({
    adminAuthenticate: async () => ({ id: 'admin-1', email: 'emaildoillan@protonmail.com' }),
    createRepository: () => ({
      async listAdminReviews(input) { calls.push(['listReviews', input]); return { reviews: [{ id: '11111111-1111-4111-8111-111111111111', visibility: 'hidden' }], total: 1, ...input }; },
      async moderateReview(userId, reviewId, action, reason) { calls.push(['moderate', userId, reviewId, action, reason]); return { id: reviewId, visibility: action === 'hide' ? 'hidden' : 'public' }; },
      async getAdminMetrics(input) { calls.push(['metrics', input]); return { ...input, rentals: 2, returns: 1, reviews: 1, newUsers: 1, catalogueBlocks: 1, activeUsers: 1 }; },
    }),
  });
  const reviews = await worker.fetch(jsonRequest('/v1/admin/reviews?visibility=hidden&limit=10'), { ALLOWED_ORIGINS: 'https://www.sitedoillan.com.br' });
  assert.equal(reviews.status, 200);
  assert.equal((await reviews.json()).reviews[0].visibility, 'hidden');
  const invalidHide = await worker.fetch(jsonRequest('/v1/admin/reviews/11111111-1111-4111-8111-111111111111/hide', { method: 'POST', body: {} }), { ALLOWED_ORIGINS: 'https://www.sitedoillan.com.br' });
  assert.equal(invalidHide.status, 400);
  const restore = await worker.fetch(jsonRequest('/v1/admin/reviews/11111111-1111-4111-8111-111111111111/restore', { method: 'POST', body: {} }), { ALLOWED_ORIGINS: 'https://www.sitedoillan.com.br' });
  assert.equal(restore.status, 200);
  assert.equal((await restore.json()).review.visibility, 'public');
  const metrics = await worker.fetch(jsonRequest('/v1/admin/metrics?from=2026-09-01T00:00:00Z&to=2026-09-11T00:00:00Z'), { ALLOWED_ORIGINS: 'https://www.sitedoillan.com.br' });
  assert.equal(metrics.status, 200);
  assert.equal((await metrics.json()).metrics.rentals, 2);
  assert.deepEqual(calls.map(([name]) => name), ['listReviews', 'moderate', 'metrics']);
});

test('Resend email adapter sends only through the Worker-side API with a sending key', async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (input, init) => {
    calls.push({ input, init });
    return new Response(JSON.stringify({ id: 'email-1' }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  try {
    await sendResendEmail({ RESEND_API_KEY: 're_test_key', RESEND_FROM_EMAIL: 'Locadora <contato@mail.sitedoillan.com.br>' }, {
      to: 'person@example.com', subject: 'Teste', text: 'Texto', html: '<p>Texto</p>',
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.equal(calls.length, 1);
  assert.equal(calls[0].input, 'https://api.resend.com/emails');
  assert.equal(calls[0].init.headers.authorization, 'Bearer re_test_key');
  assert.equal(calls[0].init.headers['user-agent'], 'locadora-data-worker');
  assert.deepEqual(JSON.parse(calls[0].init.body), { from: 'Locadora <contato@mail.sitedoillan.com.br>', to: ['person@example.com'], subject: 'Teste', text: 'Texto', html: '<p>Texto</p>' });
});

test('data Worker returns only the authenticated member state', async () => {
  const worker = createLocadoraDataWorker({
    authenticate: async (request) => request.headers.get('authorization') === 'Bearer valid-token' ? 'user_123' : null,
    createRepository: () => createRepository(),
  });

  const response = await worker.fetch(jsonRequest('/v1/state'), { ALLOWED_ORIGINS: 'https://www.sitedoillan.com.br' });

  assert.equal(response.status, 200);
  assert.equal(response.headers.get('access-control-allow-origin'), 'https://www.sitedoillan.com.br');
  assert.deepEqual(await response.json(), {
    profile: { userId: 'user_123', username: 'will' },
    watchlist: [],
    collections: { watch_later: [], favorite: [] },
    activeRental: { id: 'rental-1', items: [] },
    history: [],
  });
});

test('public milestone totals do not require authentication and expose only rental tape count', async () => {
  let authenticated = false;
  const worker = createLocadoraDataWorker({
    authenticate: async () => { authenticated = true; return null; },
    createRepository: () => ({ async getPublicMilestones() { return { rentedTapes: 37 }; } }),
  });

  const response = await worker.fetch(jsonRequest('/v1/public/milestones', { token: '' }), { ALLOWED_ORIGINS: 'https://www.sitedoillan.com.br' });

  assert.equal(response.status, 200);
  assert.equal(response.headers.get('access-control-allow-origin'), 'https://www.sitedoillan.com.br');
  assert.deepEqual(await response.json(), { rentedTapes: 37 });
  assert.equal(authenticated, false);
});

test('data Worker mounts Better Auth routes with exact CORS headers', async () => {
  let closed = 0;
  const worker = createLocadoraDataWorker({
    authFactory: () => ({
      auth: { handler: async () => new Response(JSON.stringify({ user: { id: 'user_1' } }), { status: 200, headers: { 'content-type': 'application/json', 'set-auth-token': 'token_1' } }) },
      close: async () => { closed += 1; },
    }),
  });
  const response = await worker.fetch(new Request('https://data.example/api/auth/get-session', { headers: { origin: 'https://www.sitedoillan.com.br' } }), { ALLOWED_ORIGINS: 'https://www.sitedoillan.com.br' });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('access-control-allow-origin'), 'https://www.sitedoillan.com.br');
  assert.match(response.headers.get('access-control-expose-headers'), /set-auth-token/);
  assert.equal(closed, 1);
});

test('data Worker converts internal auth failures into safe JSON with CORS', async () => {
  let closed = 0;
  const worker = createLocadoraDataWorker({
    authFactory: () => ({
      auth: { handler: async () => new Response(null, { status: 500 }) },
      close: async () => { closed += 1; },
    }),
  });
  const response = await worker.fetch(new Request('https://data.example/api/auth/sign-in/username', { method: 'POST', headers: { origin: 'https://www.sitedoillan.com.br' } }), { ALLOWED_ORIGINS: 'https://www.sitedoillan.com.br' });
  assert.equal(response.status, 503);
  assert.equal(response.headers.get('access-control-allow-origin'), 'https://www.sitedoillan.com.br');
  assert.deepEqual(await response.json(), { message: 'Authentication service temporarily unavailable', code: 'AUTH_SERVICE_UNAVAILABLE' });
  assert.equal(closed, 1);
});

test('Better Auth preflight permits credentialed browser requests', async () => {
  const worker = createLocadoraDataWorker();
  const response = await worker.fetch(new Request('https://data.example/api/auth/sign-in/username', {
    method: 'OPTIONS',
    headers: {
      origin: 'https://www.sitedoillan.com.br',
      'access-control-request-method': 'POST',
      'access-control-request-headers': 'content-type, authorization',
    },
  }), { ALLOWED_ORIGINS: 'https://www.sitedoillan.com.br' });
  assert.equal(response.status, 204);
  assert.equal(response.headers.get('access-control-allow-credentials'), 'true');
});

test('data Worker rate limits auth attempts before opening a database connection', async () => {
  const worker = createLocadoraDataWorker({ authFactory: () => assert.fail('must not create auth runtime') });
  const response = await worker.fetch(new Request('https://data.example/api/auth/sign-in/username', {
    method: 'POST',
    headers: { origin: 'https://www.sitedoillan.com.br', 'cf-connecting-ip': '203.0.113.1' },
  }), { ALLOWED_ORIGINS: 'https://www.sitedoillan.com.br', AUTH_RATE_LIMITER: { async limit() { return { success: false }; } } });
  assert.equal(response.status, 429);
  assert.equal(response.headers.get('access-control-allow-credentials'), 'true');
  assert.equal(response.headers.get('retry-after'), '60');
  assert.deepEqual(await response.json(), { message: 'Too many authentication attempts; try again shortly', code: 'RATE_LIMITED' });
});

test('data Worker serves public reviews for a canonical title without a bearer token', async () => {
  let authenticationAttempts = 0;
  const calls = [];
  const worker = createLocadoraDataWorker({
    authenticate: async () => { authenticationAttempts += 1; return null; },
    createRepository: () => ({
      async listPublicTitleReviews(canonicalKey) {
        calls.push(canonicalKey);
        return { summary: { averageRating: 4.5, ratingCount: 2 }, reviews: [{ id: 'review-1', username: 'will', rating: 4.5, body: 'Muito bom.', createdAt: '2026-08-02T12:00:00Z' }] };
      },
    }),
  });

  const response = await worker.fetch(jsonRequest('/v1/titles/movie/603/reviews', { token: '' }), { ALLOWED_ORIGINS: 'https://www.sitedoillan.com.br' });

  assert.equal(response.status, 200);
  assert.equal(authenticationAttempts, 0);
  assert.deepEqual(calls, ['movie:603']);
  assert.deepEqual(await response.json(), { summary: { averageRating: 4.5, ratingCount: 2 }, reviews: [{ id: 'review-1', username: 'will', rating: 4.5, body: 'Muito bom.', createdAt: '2026-08-02T12:00:00Z' }] });
});

test('data Worker accepts half-star reviews only from the authenticated member', async () => {
  const calls = [];
  const worker = createLocadoraDataWorker({
    authenticate: async () => 'user_123',
    createRepository: () => ({
      async saveReview(userId, canonicalKey, review) {
        calls.push({ userId, canonicalKey, review });
        return { id: 'review-1', username: 'will', ...review, createdAt: '2026-08-02T12:00:00Z', updatedAt: '2026-08-02T12:00:00Z' };
      },
    }),
  });

  const response = await worker.fetch(jsonRequest('/v1/titles/movie/603/review', { method: 'POST', body: { rating: 4.5, body: 'Muito bom.' } }), { ALLOWED_ORIGINS: 'https://www.sitedoillan.com.br' });

  assert.equal(response.status, 201);
  assert.deepEqual(calls, [{ userId: 'user_123', canonicalKey: 'movie:603', review: { rating: 4.5, body: 'Muito bom.' } }]);
  assert.deepEqual(await response.json(), { review: { id: 'review-1', username: 'will', rating: 4.5, body: 'Muito bom.', createdAt: '2026-08-02T12:00:00Z', updatedAt: '2026-08-02T12:00:00Z' } });
});

test('data Worker checks review eligibility against authenticated watched history', async () => {
  const calls = [];
  const worker = createLocadoraDataWorker({
    authenticate: async () => 'user_123',
    createRepository: () => ({
      async canReviewTitle(userId, canonicalKey) { calls.push({ userId, canonicalKey }); return true; },
    }),
  });
  const response = await worker.fetch(jsonRequest('/v1/titles/series/1396/review-eligibility'), { ALLOWED_ORIGINS: 'https://www.sitedoillan.com.br' });
  assert.equal(response.status, 200);
  assert.deepEqual(calls, [{ userId: 'user_123', canonicalKey: 'series:1396' }]);
  assert.deepEqual(await response.json(), { eligible: true });
});

test('data Worker rejects non-half-star or blank review submissions before archive writes', async () => {
  const worker = createLocadoraDataWorker({
    authenticate: async () => 'user_123',
    createRepository: () => ({ saveReview: async () => assert.fail('must not write') }),
  });

  const response = await worker.fetch(jsonRequest('/v1/titles/movie/603/review', { method: 'POST', body: { rating: 4.2, body: '   ' } }), { ALLOWED_ORIGINS: 'https://www.sitedoillan.com.br' });

  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: 'A review needs a half-star rating and a short text' });
});

test('data Worker rejects requests without a valid bearer session', async () => {
  const worker = createLocadoraDataWorker({
    authenticate: async () => null,
    createRepository: () => createRepository(),
  });

  const response = await worker.fetch(jsonRequest('/v1/state', { token: 'invalid-token' }), { ALLOWED_ORIGINS: 'https://www.sitedoillan.com.br' });

  assert.equal(response.status, 401);
  assert.deepEqual(await response.json(), { error: 'Authentication required' });
});

test('data Worker creates a public username for the authenticated member', async () => {
  const calls = [];
  const worker = createLocadoraDataWorker({
    authenticate: async () => 'user_123',
    createRepository: () => ({
      async upsertProfile(userId, username) {
        calls.push({ userId, username });
        return { userId, username, createdAt: '2026-07-30T12:00:00Z' };
      },
    }),
  });

  const response = await worker.fetch(jsonRequest('/v1/profile', { method: 'PUT', body: { username: 'Will_Rego' } }), { ALLOWED_ORIGINS: 'https://www.sitedoillan.com.br' });

  assert.equal(response.status, 200);
  assert.deepEqual(calls, [{ userId: 'user_123', username: 'will_rego' }]);
  assert.deepEqual(await response.json(), { profile: { userId: 'user_123', username: 'will_rego', createdAt: '2026-07-30T12:00:00Z' } });
});

test('data Worker rejects an invalid public username before touching the archive', async () => {
  const worker = createLocadoraDataWorker({
    authenticate: async () => 'user_123',
    createRepository: () => ({ upsertProfile: async () => assert.fail('must not write') }),
  });

  const response = await worker.fetch(jsonRequest('/v1/profile', { method: 'PUT', body: { username: 'no spaces!' } }), { ALLOWED_ORIGINS: 'https://www.sitedoillan.com.br' });

  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: 'Username must be 3–24 lowercase letters, numbers, underscores, or hyphens' });
});

test('data Worker saves an authenticated member title to the watchlist with a canonical TMDB key', async () => {
  const calls = [];
  const worker = createLocadoraDataWorker({
    authenticate: async () => 'user_123',
    createRepository: () => ({
      async saveWatchlist(userId, title) {
        calls.push({ userId, title });
        return { id: 'watch-1', ...title, addedAt: '2026-07-30T12:00:00Z', completedAt: null };
      },
    }),
  });

  const response = await worker.fetch(jsonRequest('/v1/watchlist', {
    method: 'POST',
    body: { title: { tmdbId: 603, type: 'movie', name: 'The Matrix', year: 1999 }, source: 'locadora' },
  }), { ALLOWED_ORIGINS: 'https://www.sitedoillan.com.br' });

  assert.equal(response.status, 201);
  assert.deepEqual(calls, [{ userId: 'user_123', title: {
    canonicalKey: 'movie:603', tmdbId: 603, type: 'movie', name: 'The Matrix', year: 1999, source: 'locadora', sourceNote: null,
  } }]);
  assert.deepEqual(await response.json(), { watchlistItem: {
    id: 'watch-1', canonicalKey: 'movie:603', tmdbId: 603, type: 'movie', name: 'The Matrix', year: 1999, source: 'locadora', sourceNote: null, addedAt: '2026-07-30T12:00:00Z', completedAt: null,
  } });
});

test('data Worker rejects blocked saved titles before touching the repository write', async () => {
  const worker = createLocadoraDataWorker({
    authenticate: async () => 'user_123',
    createRepository: () => ({
      async isTitleBlocked(canonicalKey) { assert.equal(canonicalKey, 'movie:603'); return true; },
      async saveCollectionMembership() { assert.fail('must not write a blocked collection membership'); },
    }),
  });
  const response = await worker.fetch(jsonRequest('/v1/collections/favorite', {
    method: 'POST', body: { title: { tmdbId: 603, type: 'movie', name: 'The Matrix', year: 1999 }, source: 'locadora' },
  }), { ALLOWED_ORIGINS: 'https://www.sitedoillan.com.br' });

  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), { error: 'That title is no longer available in the catalogue', code: 'CATALOGUE_TITLE_BLOCKED' });
});

test('data Worker refuses malformed or unsupported watchlist titles', async () => {
  const worker = createLocadoraDataWorker({
    authenticate: async () => 'user_123',
    createRepository: () => ({ saveWatchlist: async () => assert.fail('must not write') }),
  });

  const response = await worker.fetch(jsonRequest('/v1/watchlist', {
    method: 'POST',
    body: { title: { tmdbId: 'not-a-number', type: 'documentary', name: '' }, source: 'other' },
  }), { ALLOWED_ORIGINS: 'https://www.sitedoillan.com.br' });

  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: 'Invalid watchlist title' });
});

test('data Worker rents canonical titles through one server-side operation', async () => {
  const calls = [];
  const worker = createLocadoraDataWorker({
    authenticate: async () => 'user_123',
    createRepository: () => ({
      async rentTitles(userId, titles) {
        calls.push({ userId, titles });
        return { id: 'rental-1', openedAt: '2026-07-30T12:00:00Z', items: titles };
      },
    }),
  });
  const response = await worker.fetch(jsonRequest('/v1/rentals', {
    method: 'POST',
    body: { titles: [
      { tmdbId: 603, type: 'movie', name: 'The Matrix', year: 1999 },
      { tmdbId: 1396, type: 'series', name: 'Breaking Bad', year: 2008 },
    ] },
  }), { ALLOWED_ORIGINS: 'https://www.sitedoillan.com.br' });

  assert.equal(response.status, 201);
  assert.deepEqual(calls, [{ userId: 'user_123', titles: [
    { canonicalKey: 'movie:603', tmdbId: 603, type: 'movie', name: 'The Matrix', year: 1999 },
    { canonicalKey: 'series:1396', tmdbId: 1396, type: 'series', name: 'Breaking Bad', year: 2008 },
  ] }]);
  assert.deepEqual(await response.json(), { rental: { id: 'rental-1', openedAt: '2026-07-30T12:00:00Z', items: [
    { canonicalKey: 'movie:603', tmdbId: 603, type: 'movie', name: 'The Matrix', year: 1999 },
    { canonicalKey: 'series:1396', tmdbId: 1396, type: 'series', name: 'Breaking Bad', year: 2008 },
  ] } });
});

test('data Worker rejects a rental batch containing a blocked title before creating a package', async () => {
  const worker = createLocadoraDataWorker({
    authenticate: async () => 'user_123',
    createRepository: () => ({
      async isTitleBlocked(canonicalKey) { return canonicalKey === 'movie:603'; },
      async rentTitles() { assert.fail('must not rent a blocked title'); },
    }),
  });
  const response = await worker.fetch(jsonRequest('/v1/rentals', {
    method: 'POST', body: { titles: [{ tmdbId: 603, type: 'movie', name: 'The Matrix', year: 1999 }] },
  }), { ALLOWED_ORIGINS: 'https://www.sitedoillan.com.br' });

  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), { error: 'That title is no longer available in the catalogue', code: 'CATALOGUE_TITLE_BLOCKED' });
});

test('data Worker refuses rental batches larger than the ten-title maximum', async () => {
  const worker = createLocadoraDataWorker({
    authenticate: async () => 'user_123',
    createRepository: () => ({ rentTitles: async () => assert.fail('must not write') }),
  });
  const title = { tmdbId: 603, type: 'movie', name: 'The Matrix', year: 1999 };
  const response = await worker.fetch(jsonRequest('/v1/rentals', { method: 'POST', body: { titles: Array.from({ length: 11 }, (_, i) => ({ ...title, tmdbId: 603 + i })) } }), { ALLOWED_ORIGINS: 'https://www.sitedoillan.com.br' });

  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: 'Choose one to ten distinct titles' });
});

test('data Worker returns a member title and records the watched outcome', async () => {
  const calls = [];
  const itemId = '11111111-1111-4111-8111-111111111111';
  const worker = createLocadoraDataWorker({
    authenticate: async () => 'user_123',
    createRepository: () => ({
      async returnRentalItem(userId, receivedItemId, watchedStatus) {
        calls.push({ userId, itemId: receivedItemId, watchedStatus });
        return { id: receivedItemId, returnedAt: '2026-07-30T13:00:00Z', watchedStatus };
      },
    }),
  });
  const response = await worker.fetch(jsonRequest(`/v1/rental-items/${itemId}/return`, { method: 'POST', body: { watchedStatus: 'watched' } }), { ALLOWED_ORIGINS: 'https://www.sitedoillan.com.br' });

  assert.equal(response.status, 200);
  assert.deepEqual(calls, [{ userId: 'user_123', itemId, watchedStatus: 'watched' }]);
  assert.deepEqual(await response.json(), { rentalItem: { id: itemId, returnedAt: '2026-07-30T13:00:00Z', watchedStatus: 'watched' } });
});

test('database error mapping treats an inactive rental item as not found', () => {
  assert.throws(
    () => databaseError({ message: 'active_rental_item_not_found' }),
    (error) => error.status === 404 && error.message === 'That active rental item was not found',
  );
});

test('data Worker accepts only the three settled return outcomes', async () => {
  const worker = createLocadoraDataWorker({
    authenticate: async () => 'user_123',
    createRepository: () => ({ returnRentalItem: async () => assert.fail('must not write') }),
  });
  const response = await worker.fetch(jsonRequest('/v1/rental-items/not-a-uuid/return', { method: 'POST', body: { watchedStatus: 'maybe' } }), { ALLOWED_ORIGINS: 'https://www.sitedoillan.com.br' });

  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: 'Invalid rental return' });
});

test('data Worker exposes only the signed-in member history in pages', async () => {
  const calls = [];
  const worker = createLocadoraDataWorker({
    authenticate: async () => 'user_123',
    createRepository: () => ({
      async listHistory(userId, offset) {
        calls.push({ userId, offset });
        return { history: [{ id: 'item-1', name: 'The Matrix' }], hasMore: true };
      },
    }),
  });
  const response = await worker.fetch(jsonRequest('/v1/history?offset=20'), { ALLOWED_ORIGINS: 'https://www.sitedoillan.com.br' });

  assert.equal(response.status, 200);
  assert.deepEqual(calls, [{ userId: 'user_123', offset: 20 }]);
  assert.deepEqual(await response.json(), { history: [{ id: 'item-1', name: 'The Matrix' }], hasMore: true });
});

test('data Worker checks public username availability for the authenticated member', async () => {
  const worker = createLocadoraDataWorker({
    authenticate: async () => 'user_123',
    createRepository: () => ({ isUsernameAvailable: async (userId, username) => userId === 'user_123' && username === 'will_rego' }),
  });
  const response = await worker.fetch(jsonRequest('/v1/usernames/will_rego'), { ALLOWED_ORIGINS: 'https://www.sitedoillan.com.br' });

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { username: 'will_rego', available: true });
});

test('data Worker saves an independent favorite membership through the collection route', async () => {
  const calls = [];
  const worker = createLocadoraDataWorker({
    authenticate: async () => 'user_123',
    createRepository: () => ({
      async saveCollectionMembership(userId, collection, title) { calls.push({ userId, collection, title }); return { id: 'favorite-1', collection, ...title }; },
    }),
  });
  const response = await worker.fetch(jsonRequest('/v1/collections/favorite', { method: 'POST', body: { title: { tmdbId: 603, type: 'movie', name: 'The Matrix', year: 1999 }, source: 'locadora' } }), { ALLOWED_ORIGINS: 'https://www.sitedoillan.com.br' });
  assert.equal(response.status, 201);
  assert.deepEqual(calls, [{ userId: 'user_123', collection: 'favorite', title: { canonicalKey: 'movie:603', tmdbId: 603, type: 'movie', name: 'The Matrix', year: 1999, source: 'locadora', sourceNote: null } }]);
  assert.deepEqual(await response.json(), { membership: { id: 'favorite-1', collection: 'favorite', canonicalKey: 'movie:603', tmdbId: 603, type: 'movie', name: 'The Matrix', year: 1999, source: 'locadora', sourceNote: null } });
});

test('data Worker removes only the requested private collection membership', async () => {
  const calls = [];
  const worker = createLocadoraDataWorker({ authenticate: async () => 'user_123', createRepository: () => ({ async removeCollectionMembership(...args) { calls.push(args); return { removed: true }; } }) });
  const response = await worker.fetch(jsonRequest('/v1/collections/favorite/movie/603', { method: 'DELETE' }), { ALLOWED_ORIGINS: 'https://www.sitedoillan.com.br' });
  assert.equal(response.status, 200);
  assert.deepEqual(calls, [['user_123', 'favorite', 'movie:603']]);
  assert.deepEqual(await response.json(), { removed: true });
});


test('rental limit updates require authentication and a bounded integer', async () => {
  const calls = [];
  const worker = createLocadoraDataWorker({ authenticate: async (request) => request.headers.get('authorization') === 'Bearer valid-token' ? 'user_123' : null,
    createRepository: () => ({ async setRentalLimit(userId, rentalLimit) { calls.push([userId, rentalLimit]); return { rentalLimit }; } }) });
  const env = { ALLOWED_ORIGINS: 'https://www.sitedoillan.com.br' };
  for (const rentalLimit of [0, 11, 1.5, '10', null]) {
    const response = await worker.fetch(jsonRequest('/v1/rental-limit', { method: 'PUT', body: { rentalLimit } }), env);
    assert.equal(response.status, 400);
  }
  assert.equal((await worker.fetch(jsonRequest('/v1/rental-limit', { method: 'PUT', token: 'invalid', body: { rentalLimit: 10 } }), env)).status, 401);
  assert.equal(calls.length, 0);
  for (const rentalLimit of [1, 3, 10]) {
    const response = await worker.fetch(jsonRequest('/v1/rental-limit', { method: 'PUT', body: { rentalLimit } }), env);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { rentalLimit });
  }
  assert.deepEqual(calls, [['user_123', 1], ['user_123', 3], ['user_123', 10]]);
});

test('rental API accepts ten distinct titles for database account-limit enforcement', async () => {
  const worker = createLocadoraDataWorker({ authenticate: async () => 'user_123', createRepository: () => ({
    async rentTitles(userId, titles) { assert.equal(userId, 'user_123'); assert.equal(titles.length, 10); return { id: 'rental', items: titles }; },
  }) });
  const response = await worker.fetch(jsonRequest('/v1/rentals', { method: 'POST', body: {
    titles: Array.from({ length: 10 }, (_, i) => ({ tmdbId: i + 1, type: 'movie', name: `Tape ${i}` })),
  } }), { ALLOWED_ORIGINS: 'https://www.sitedoillan.com.br' });
  assert.equal(response.status, 201);
});

test('scheduled handler rebuilds the catalogue policy snapshot and never gives it an expiry', async () => {
  const puts = [];
  const env = {
    CATALOGUE_POLICY: {
      async get() { return null; },
      async put(key, value, options) { puts.push({ key, value: JSON.parse(value), options }); },
    },
  };
  const worker = createLocadoraDataWorker({
    createRepository: () => ({ async listActiveCatalogueKeys() { return ['movie:603', 'series:1399']; } }),
  });
  const policy = await worker.scheduled({ cron: '* * * * *' }, env);
  assert.equal(policy.version, 1);
  assert.deepEqual(policy.activeKeys, ['movie:603', 'series:1399']);
  const snapshot = puts.find((entry) => entry.key === 'catalogue-policy-v1');
  assert.ok(snapshot, 'the policy snapshot is written');
  assert.deepEqual(snapshot.value.activeKeys, ['movie:603', 'series:1399']);
  assert.equal(snapshot.options, undefined, 'no expirationTtl: an expiring snapshot fails the public Worker closed');
  const status = puts.find((entry) => entry.key === 'catalogue-policy-refresh-v1');
  assert.equal(status.value.ok, true);
  assert.equal(status.value.activeKeys, 2);
});

test('scheduled handler records a failed refresh in KV and rethrows', async () => {
  const puts = [];
  const env = {
    CATALOGUE_POLICY: {
      async get() { return null; },
      async put(key, value) { puts.push({ key, value: JSON.parse(value) }); },
    },
  };
  const worker = createLocadoraDataWorker({
    createRepository: () => ({ async listActiveCatalogueKeys() { throw new Error('database offline'); } }),
  });
  await assert.rejects(() => worker.scheduled({ cron: '41 6 * * *' }, env), /database offline/);
  const status = puts.find((entry) => entry.key === 'catalogue-policy-refresh-v1');
  assert.equal(status.value.ok, false);
  assert.equal(status.value.error, 'database offline');
  assert.equal(puts.some((entry) => entry.key === 'catalogue-policy-v1'), false);
});
