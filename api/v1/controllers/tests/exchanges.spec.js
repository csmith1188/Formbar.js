const request = require("supertest");
const { createTestDb } = require("@test-helpers/db");
const { createTestApp, seedAuthenticatedUser, clearClassStateStore } = require("./helpers/test-app");

let mockDatabase;

jest.mock("@modules/database", () => {
    const dbProxy = new Proxy(
        {},
        {
            get(_, method) {
                return (...args) => mockDatabase.db[method](...args);
            },
        }
    );
    return {
        get database() {
            return dbProxy;
        },
        dbGet: (...args) => mockDatabase.dbGet(...args),
        dbRun: (...args) => mockDatabase.dbRun(...args),
        dbGetAll: (...args) => mockDatabase.dbGetAll(...args),
    };
});

jest.mock("@modules/config", () => {
    const crypto = require("crypto");
    const { privateKey, publicKey } = crypto.generateKeyPairSync("rsa", {
        modulusLength: 2048,
        publicKeyEncoding: { type: "spki", format: "pem" },
        privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
    return {
        settings: { emailEnabled: false, oidcProviders: [] },
        publicKey,
        privateKey,
        frontendUrl: "http://localhost:3000",
    };
});

const listController = require("@controllers/user/exchanges");
const getController = require("@controllers/exchange/get");

let app;

beforeAll(async () => {
    mockDatabase = await createTestDb();
    app = createTestApp(listController, getController);
});

afterEach(async () => {
    await mockDatabase.reset();
    clearClassStateStore();
});

afterAll(async () => {
    await mockDatabase.close();
});

/**
 * Register a student. Permissions are set explicitly because the first registered user would otherwise become a manager.
 * @param {number} index Used to build a unique email and display name.
 * @returns {Promise<{tokens: {accessToken: string}, user: {id: number}}>}
 */
function seedStudent(index) {
    return seedAuthenticatedUser(mockDatabase, { email: `student${index}@example.com`, displayName: `Student${index}`, permissions: 2 });
}

/**
 * Register a manager, who may view other users' exchanges.
 * @returns {Promise<{tokens: {accessToken: string}, user: {id: number}}>}
 */
function seedManager() {
    return seedAuthenticatedUser(mockDatabase, { email: "admin@example.com", displayName: "Admin1", permissions: 5 });
}

/**
 * Insert an exchange row directly, without going through the creation flow.
 * @param {Object} opts
 * @param {number} opts.fromUser
 * @param {number} opts.toUser
 * @param {Object} [opts.offer]
 * @param {Object} [opts.request]
 * @param {string} [opts.status]
 * @param {"user"|"pool"} [opts.fromType]
 * @param {"user"|"pool"} [opts.toType]
 * @param {number|null} [opts.fromId] Pool id when the sending side is a pool.
 * @param {number|null} [opts.toId] Pool id when the receiving side is a pool.
 * @returns {Promise<number>} The id of the new exchange.
 */
async function seedExchange(opts) {
    opts = { offer: {}, request: {}, status: "pending", fromType: "user", toType: "user", fromId: null, toId: null, ...opts };

    const now = new Date().toISOString();
    return mockDatabase.dbRun(
        `INSERT INTO exchanges
            (from_user_id, from_id, from_type, offer, to_user_id, to_id, to_type,
             request, reason, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'test', ?, ?, ?)`,
        [
            opts.fromUser,
            opts.fromId,
            opts.fromType,
            JSON.stringify(opts.offer),
            opts.toUser,
            opts.toId,
            opts.toType,
            JSON.stringify(opts.request),
            opts.status,
            now,
            now,
        ]
    );
}

/**
 * Create a pool whose share item is held by the given users.
 * @param {number} poolId
 * @param {number} shareItemId
 * @param {Object<number, number>} holders Share quantity by user id.
 * @returns {Promise<void>}
 */
async function seedPool(poolId, shareItemId, holders) {
    await mockDatabase.dbRun("INSERT INTO item_registry (id, name, description, stack_size) VALUES (?, ?, 'desc', 100)", [
        shareItemId,
        `Pool ${poolId} Share`,
    ]);
    await mockDatabase.dbRun("INSERT INTO digipog_pools (id, name, description, amount, share_item) VALUES (?, ?, 'desc', 0, ?)", [
        poolId,
        `Pool ${poolId}`,
        shareItemId,
    ]);
    for (const [userId, quantity] of Object.entries(holders)) {
        await mockDatabase.dbRun("INSERT INTO inventory (user_id, item_id, quantity) VALUES (?, ?, ?)", [Number(userId), shareItemId, quantity]);
    }
}

/**
 * Send an authenticated GET request to the test app.
 * @param {string} path
 * @param {{accessToken: string}} tokens
 * @returns {import("supertest").Test}
 */
function getAs(path, tokens) {
    return request(app).get(path).set("Authorization", `Bearer ${tokens.accessToken}`);
}

/**
 * Pull the exchange ids out of a list response.
 * @param {import("supertest").Response} res
 * @returns {number[]}
 */
function idsOf(res) {
    return res.body.data.exchanges.map((exchange) => exchange.id);
}

describe("GET /api/v1/user/:id/exchanges", () => {
    it("returns 401 when unauthenticated", async () => {
        const { user } = await seedStudent(1);

        const res = await request(app).get(`/api/v1/user/${user.id}/exchanges`);

        expect(res.status).toBe(401);
        expect(res.body.success).toBe(false);
    });

    it("returns the user's own exchanges in the API shape with pagination metadata", async () => {
        const { tokens, user } = await seedStudent(1);
        const { user: other } = await seedStudent(2);
        const { user: third } = await seedStudent(3);
        const exchangeId = await seedExchange({ fromUser: user.id, toUser: other.id, offer: { 1: 2 }, request: { 0: 5 } });
        await seedExchange({ fromUser: other.id, toUser: third.id, offer: { 1: 1 } });

        const res = await getAs(`/api/v1/user/${user.id}/exchanges`, tokens);

        expect(res.status).toBe(200);
        expect(res.body.success).toBe(true);
        expect(res.body.data.exchanges).toHaveLength(1);
        expect(res.body.data.exchanges[0]).toMatchObject({
            id: exchangeId,
            from: { id: user.id, type: "user", offer: { 1: 2 } },
            to: { id: other.id, type: "user", request: { 0: 5 } },
            status: "pending",
        });
        expect(res.body.pagination).toEqual({ total: 1, limit: 20, offset: 0, hasMore: false });
    });

    it("returns an empty page for a user without exchanges", async () => {
        const { tokens, user } = await seedStudent(1);

        const res = await getAs(`/api/v1/user/${user.id}/exchanges`, tokens);

        expect(res.status).toBe(200);
        expect(res.body.data.exchanges).toEqual([]);
        expect(res.body.pagination).toEqual({ total: 0, limit: 20, offset: 0, hasMore: false });
    });

    it("puts a recently settled exchange on the first page, ahead of newer untouched ones", async () => {
        const { tokens, user } = await seedStudent(1);
        const { user: other } = await seedStudent(2);
        const settledLater = await seedExchange({ fromUser: user.id, toUser: other.id, offer: { 0: 1 } });
        await seedExchange({ fromUser: user.id, toUser: other.id, offer: { 0: 2 } });
        await mockDatabase.dbRun("UPDATE exchanges SET status = 'completed', updated_at = ? WHERE id = ?", [
            new Date(Date.now() + 60_000).toISOString(),
            settledLater,
        ]);

        const firstPage = await getAs(`/api/v1/user/${user.id}/exchanges?limit=1`, tokens);

        expect(idsOf(firstPage)).toEqual([settledLater]);
    });

    it("pages through exchanges newest first with limit and offset", async () => {
        const { tokens, user } = await seedStudent(1);
        const { user: other } = await seedStudent(2);
        const ids = [];
        for (let amount = 1; amount <= 5; amount++) {
            ids.push(await seedExchange({ fromUser: user.id, toUser: other.id, offer: { 0: amount } }));
        }

        const firstPage = await getAs(`/api/v1/user/${user.id}/exchanges?limit=2`, tokens);
        const secondPage = await getAs(`/api/v1/user/${user.id}/exchanges?limit=2&offset=2`, tokens);
        const lastPage = await getAs(`/api/v1/user/${user.id}/exchanges?limit=2&offset=4`, tokens);
        const pastTheEnd = await getAs(`/api/v1/user/${user.id}/exchanges?limit=2&offset=10`, tokens);

        expect([...idsOf(firstPage), ...idsOf(secondPage), ...idsOf(lastPage)]).toEqual([...ids].reverse());
        expect(firstPage.body.pagination).toEqual({ total: 5, limit: 2, offset: 0, hasMore: true });
        expect(secondPage.body.pagination).toEqual({ total: 5, limit: 2, offset: 2, hasMore: true });
        expect(lastPage.body.pagination).toEqual({ total: 5, limit: 2, offset: 4, hasMore: false });
        expect(pastTheEnd.status).toBe(200);
        expect(idsOf(pastTheEnd)).toEqual([]);
        expect(pastTheEnd.body.pagination).toEqual({ total: 5, limit: 2, offset: 10, hasMore: false });
    });

    it.each([["limit=0"], ["limit=101"], ["limit=abc"], ["limit=1.5"], ["offset=-1"], ["offset=abc"]])(
        "returns 400 for invalid pagination (%s)",
        async (query) => {
            const { tokens, user } = await seedStudent(1);

            const res = await getAs(`/api/v1/user/${user.id}/exchanges?${query}`, tokens);

            expect(res.status).toBe(400);
            expect(res.body.success).toBe(false);
        }
    );

    it("applies comma separated filters before paginating", async () => {
        const { tokens, user } = await seedStudent(1);
        const { user: other } = await seedStudent(2);
        const outboundTrade = await seedExchange({ fromUser: user.id, toUser: other.id, offer: { 1: 1 }, request: { 0: 5 } });
        const inboundCompleted = await seedExchange({ fromUser: other.id, toUser: user.id, offer: { 0: 5 }, status: "completed" });
        const inboundTrade = await seedExchange({ fromUser: other.id, toUser: user.id, offer: { 1: 1 }, request: { 0: 5 } });
        const outboundCanceled = await seedExchange({ fromUser: user.id, toUser: other.id, offer: { 0: 5 }, status: "canceled" });
        const path = `/api/v1/user/${user.id}/exchanges`;

        const defaults = await getAs(path, tokens);
        const inbound = await getAs(`${path}?filter=inbound`, tokens);
        const inboundAndCompleted = await getAs(`${path}?filter=inbound,completed`, tokens);
        const withWhitespace = await getAs(`${path}?filter=${encodeURIComponent("inbound, completed")}`, tokens);
        const outboundAndInactive = await getAs(`${path}?filter=outbound,inactive`, tokens);
        const trades = await getAs(`${path}?filter=trade`, tokens);
        const pagedInbound = await getAs(`${path}?filter=inbound&limit=1&offset=1`, tokens);
        const unknown = await getAs(`${path}?filter=toString,__proto__`, tokens);

        expect(idsOf(defaults)).toEqual([outboundCanceled, inboundTrade, inboundCompleted, outboundTrade]);
        expect(idsOf(inbound)).toEqual([inboundTrade, inboundCompleted]);
        expect(idsOf(inboundAndCompleted)).toEqual([inboundCompleted]);
        expect(idsOf(withWhitespace)).toEqual([inboundCompleted]);
        expect(idsOf(outboundAndInactive)).toEqual([outboundCanceled]);
        expect(idsOf(trades)).toEqual([inboundTrade, outboundTrade]);
        expect(idsOf(pagedInbound)).toEqual([inboundCompleted]);
        expect(pagedInbound.body.pagination).toEqual({ total: 2, limit: 1, offset: 1, hasMore: false });
        expect(unknown.status).toBe(200);
        expect(idsOf(unknown)).toEqual([]);
        expect(unknown.body.pagination.total).toBe(0);
    });

    it("includes the exchanges of pools the user is the top holder of, and only for the top holder", async () => {
        const { tokens: holderTokens, user: holder } = await seedStudent(1);
        const { tokens: minorTokens, user: minorHolder } = await seedStudent(2);
        const { user: sender } = await seedStudent(3);
        const { user: operator } = await seedStudent(4);
        await seedPool(9, 90, { [holder.id]: 60, [minorHolder.id]: 40 });
        const toPool = await seedExchange({ fromUser: sender.id, toUser: operator.id, toType: "pool", toId: 9, offer: { 0: 5 } });
        const fromPool = await seedExchange({ fromUser: operator.id, fromType: "pool", fromId: 9, toUser: sender.id, offer: { 0: 5 } });
        const unrelated = await seedExchange({ fromUser: minorHolder.id, toUser: sender.id, offer: { 0: 1 } });

        const holderAll = await getAs(`/api/v1/user/${holder.id}/exchanges`, holderTokens);
        const holderInbound = await getAs(`/api/v1/user/${holder.id}/exchanges?filter=inbound`, holderTokens);
        const holderOutbound = await getAs(`/api/v1/user/${holder.id}/exchanges?filter=outbound`, holderTokens);
        const minorAll = await getAs(`/api/v1/user/${minorHolder.id}/exchanges`, minorTokens);

        expect(idsOf(holderAll)).toEqual([fromPool, toPool]);
        expect(idsOf(holderInbound)).toEqual([toPool]);
        expect(idsOf(holderOutbound)).toEqual([fromPool]);
        expect(holderAll.body.data.exchanges[1].to).toMatchObject({ id: 9, type: "pool" });
        expect(idsOf(minorAll)).toEqual([unrelated]);
    });

    it("does not mistake a user id for the id of a pool the user holds", async () => {
        const { tokens, user: holder } = await seedStudent(1);
        const { user: sender } = await seedStudent(2);
        const { user: receiver } = await seedStudent(3);
        await seedPool(sender.id, 90, { [holder.id]: 60 });
        await seedExchange({ fromUser: sender.id, toUser: receiver.id, offer: { 0: 5 } });

        const res = await getAs(`/api/v1/user/${holder.id}/exchanges`, tokens);

        expect(idsOf(res)).toEqual([]);
        expect(res.body.pagination.total).toBe(0);
    });

    it("returns 403 when a regular user requests another user's exchanges", async () => {
        const { tokens } = await seedStudent(1);
        const { user: other } = await seedStudent(2);
        await seedExchange({ fromUser: other.id, toUser: other.id, offer: { 0: 5 } });

        const res = await getAs(`/api/v1/user/${other.id}/exchanges`, tokens);

        expect(res.status).toBe(403);
        expect(res.body.success).toBe(false);
        expect(res.body).not.toHaveProperty("data");
    });

    it("lets a manager list another user's exchanges", async () => {
        const { tokens } = await seedManager();
        const { user: student } = await seedStudent(1);
        const { user: other } = await seedStudent(2);
        const exchangeId = await seedExchange({ fromUser: student.id, toUser: other.id, offer: { 0: 5 } });

        const res = await getAs(`/api/v1/user/${student.id}/exchanges`, tokens);

        expect(res.status).toBe(200);
        expect(idsOf(res)).toEqual([exchangeId]);
    });

    it("returns 404 when a manager requests a user that does not exist", async () => {
        const { tokens } = await seedManager();

        const res = await getAs("/api/v1/user/99999/exchanges", tokens);

        expect(res.status).toBe(404);
        expect(res.body.success).toBe(false);
    });
});

describe("GET /api/v1/exchanges/:id", () => {
    it("returns 401 when unauthenticated", async () => {
        const res = await request(app).get("/api/v1/exchanges/1");

        expect(res.status).toBe(401);
        expect(res.body.success).toBe(false);
    });

    it("returns the exchange to both participants", async () => {
        const { tokens: senderTokens, user: sender } = await seedStudent(1);
        const { tokens: receiverTokens, user: receiver } = await seedStudent(2);
        const exchangeId = await seedExchange({ fromUser: sender.id, toUser: receiver.id, offer: { 1: 2 }, request: { 0: 5 } });

        const asSender = await getAs(`/api/v1/exchanges/${exchangeId}`, senderTokens);
        const asReceiver = await getAs(`/api/v1/exchanges/${exchangeId}`, receiverTokens);

        expect(asSender.status).toBe(200);
        expect(asSender.body.success).toBe(true);
        expect(asSender.body.data).toMatchObject({
            id: exchangeId,
            from: { id: sender.id, type: "user", offer: { 1: 2 } },
            to: { id: receiver.id, type: "user", request: { 0: 5 } },
            status: "pending",
        });
        expect(asReceiver.status).toBe(200);
        expect(asReceiver.body.data).toEqual(asSender.body.data);
    });

    it("returns 404 for a missing exchange and for a user who is not a participant", async () => {
        const { tokens: outsiderTokens } = await seedStudent(1);
        const { user: sender } = await seedStudent(2);
        const { user: receiver } = await seedStudent(3);
        const exchangeId = await seedExchange({ fromUser: sender.id, toUser: receiver.id, offer: { 1: 2 } });

        const notParticipant = await getAs(`/api/v1/exchanges/${exchangeId}`, outsiderTokens);
        const missing = await getAs("/api/v1/exchanges/99999", outsiderTokens);

        expect(notParticipant.status).toBe(404);
        expect(notParticipant.body.success).toBe(false);
        expect(notParticipant.body).not.toHaveProperty("data");
        expect(missing.status).toBe(404);
        expect(missing.body.success).toBe(false);
    });

    it.each([["abc"], ["0"], ["-1"], ["1.5"]])("returns 400 for an invalid exchange id (%s)", async (id) => {
        const { tokens } = await seedStudent(1);

        const res = await getAs(`/api/v1/exchanges/${id}`, tokens);

        expect(res.status).toBe(400);
        expect(res.body.success).toBe(false);
    });

    it("shows a pool exchange to the pool's top holder but not to other shareholders", async () => {
        const { tokens: holderTokens, user: holder } = await seedStudent(1);
        const { tokens: minorTokens, user: minorHolder } = await seedStudent(2);
        const { tokens: senderTokens, user: sender } = await seedStudent(3);
        const { user: operator } = await seedStudent(4);
        await seedPool(9, 90, { [holder.id]: 60, [minorHolder.id]: 40 });
        const exchangeId = await seedExchange({ fromUser: sender.id, toUser: operator.id, toType: "pool", toId: 9, offer: { 0: 5 } });

        const asHolder = await getAs(`/api/v1/exchanges/${exchangeId}`, holderTokens);
        const asMinorHolder = await getAs(`/api/v1/exchanges/${exchangeId}`, minorTokens);
        const asSender = await getAs(`/api/v1/exchanges/${exchangeId}`, senderTokens);

        expect(asHolder.status).toBe(200);
        expect(asHolder.body.data).toMatchObject({ id: exchangeId, to: { id: 9, type: "pool", request: {} } });
        expect(asMinorHolder.status).toBe(404);
        expect(asSender.status).toBe(200);
    });

    it("does not mistake a user id for the id of a pool the user holds", async () => {
        const { tokens, user: holder } = await seedStudent(1);
        const { user: sender } = await seedStudent(2);
        const { user: receiver } = await seedStudent(3);
        await seedPool(sender.id, 90, { [holder.id]: 60 });
        const exchangeId = await seedExchange({ fromUser: sender.id, toUser: receiver.id, offer: { 0: 5 } });

        const res = await getAs(`/api/v1/exchanges/${exchangeId}`, tokens);

        expect(res.status).toBe(404);
    });
});
