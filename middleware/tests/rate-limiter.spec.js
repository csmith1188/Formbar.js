jest.mock("@modules/config.js", () => ({
    settings: { rateLimitMultiplier: 1 },
    rateLimit: { basePoints: 60, durationSeconds: 60 },
}));

jest.mock("@services/api-key-service", () => ({
    resolveAPIKey: jest.fn(),
}));

jest.mock("@services/auth-service", () => ({
    verifyToken: jest.fn(),
}));

const RateLimitError = require("@errors/rate-limit-error");
const AppError = require("@errors/app-error");
const { resolveAPIKey } = require("@services/api-key-service");
const { verifyToken } = require("@services/auth-service");
const { createRateLimiter, getRequestRateLimitKey, getSocketRateLimitKey, normalizeIpAddress } = require("@middleware/rate-limiter");

afterEach(() => {
    jest.clearAllMocks();
});

function buildRequest(overrides = {}) {
    return {
        user: null,
        session: {},
        headers: {},
        query: {},
        ip: "127.0.0.1",
        ...overrides,
    };
}

function buildResponse() {
    const headers = new Map();

    return {
        getHeader: (name) => headers.get(name),
        setHeader: (name, value) => headers.set(name, value),
    };
}

function buildSocket(overrides = {}) {
    const socket = {
        id: "socket-a",
        request: {
            session: {},
            headers: {},
            socket: { remoteAddress: "127.0.0.1" },
        },
        handshake: { address: "127.0.0.1" },
        emit: jest.fn(),
        use: jest.fn((handler) => {
            socket.rateLimitHandler = handler;
        }),
        ...overrides,
    };

    return socket;
}

describe("normalizeIpAddress()", () => {
    it("returns unknown for empty values", () => {
        expect(normalizeIpAddress()).toBe("unknown");
    });

    it("strips IPv4-mapped IPv6 prefixes", () => {
        expect(normalizeIpAddress("::ffff:127.0.0.1")).toBe("127.0.0.1");
    });
});

describe("getRequestRateLimitKey()", () => {
    it("prefers the session user id", async () => {
        const key = await getRequestRateLimitKey(buildRequest({ session: { userId: 123 } }), buildResponse());

        expect(key).toBe("account:123");
    });

    it("creates and reuses an anonymous client header", async () => {
        const firstResponse = buildResponse();
        const firstKey = await getRequestRateLimitKey(buildRequest(), firstResponse);
        const clientId = firstResponse.getHeader("X-Anonymous-Client-Id");
        const secondKey = await getRequestRateLimitKey(
            buildRequest({ headers: { "x-anonymous-client-id": clientId } }),
            buildResponse()
        );

        expect(firstKey).toBe(`anonymous:${clientId}`);
        expect(secondKey).toBe(firstKey);
    });

    it("prefers the session user id", async () => {
        const key = await getRequestRateLimitKey(buildRequest({ user: { id: 123 } }));

        expect(key).toBe("account:123");
    });

    it("falls back to the bearer token when there is no session user", async () => {
        verifyToken.mockReturnValue({ id: 456 });

        const key = await getRequestRateLimitKey(buildRequest({ headers: { authorization: "Bearer token-value" } }));

        expect(verifyToken).toHaveBeenCalledWith("token-value");
        expect(key).toBe("account:456");
    });

    it("falls back to the API key when there is no session or bearer token", async () => {
        resolveAPIKey.mockResolvedValue({ id: 789 });

        const key = await getRequestRateLimitKey(buildRequest({ headers: { api: "api-key-value" } }));

        expect(resolveAPIKey).toHaveBeenCalledWith("api-key-value");
        expect(key).toBe("account:789");
    });

    it("falls back to an anonymous client id instead of the request IP", async () => {
        const response = buildResponse();

        const key = await getRequestRateLimitKey(buildRequest({ ip: "::ffff:192.0.2.20" }), response);

        expect(key).toMatch(/^anonymous:[a-f0-9]{32}$/);
        expect(key).toBe(`anonymous:${response.getHeader("X-Anonymous-Client-Id")}`);
        expect(await getRequestRateLimitKey(buildRequest({ ip: "192.0.2.20" }))).toMatch(/^anonymous:[a-f0-9]{32}$/);
    });

    it("gives different anonymous clients on the same IP different keys", async () => {
        const firstKey = await getRequestRateLimitKey(buildRequest({ ip: "192.0.2.20" }), buildResponse());
        const secondKey = await getRequestRateLimitKey(buildRequest({ ip: "192.0.2.20" }), buildResponse());

        expect(firstKey).not.toBe(secondKey);
    });
});

describe("getSocketRateLimitKey()", () => {
    it("prefers the socket session user id", () => {
        const key = getSocketRateLimitKey(
            buildSocket({
                request: {
                    session: { userId: 321 },
                    headers: {},
                    socket: { remoteAddress: "127.0.0.1" },
                },
            })
        );

        expect(key).toBe("account:321");
    });

    it("falls back to the bearer token when there is no socket session user", () => {
        verifyToken.mockReturnValue({ id: 654 });

        const key = getSocketRateLimitKey(
            buildSocket({
                request: {
                    session: {},
                    headers: { authorization: "Bearer socket-token" },
                    socket: { remoteAddress: "127.0.0.1" },
                },
            })
        );

        expect(verifyToken).toHaveBeenCalledWith("socket-token");
        expect(key).toBe("account:654");
    });

    it("falls back to the connection instead of the socket IP", () => {
        const request = { session: {}, headers: {}, socket: { remoteAddress: "::ffff:10.0.0.5" } };

        const firstKey = getSocketRateLimitKey(buildSocket({ id: "socket-a", request, handshake: { address: "10.0.0.5" } }));
        const secondKey = getSocketRateLimitKey(buildSocket({ id: "socket-b", request, handshake: { address: "10.0.0.5" } }));

        expect(firstKey).toBe("socket:socket-a");
        expect(secondKey).toBe("socket:socket-b");
    });
});

describe("createRateLimiter()", () => {
    it("returns the anonymous header and requires it on the first request", async () => {
        const rateLimiter = createRateLimiter({ basePoints: 1, durationSeconds: 60, rateLimitMultiplier: 1 });
        const response = buildResponse();
        const next = jest.fn();

        await rateLimiter.httpMiddleware(buildRequest({ ip: "192.0.2.20" }), response, next);

        const error = next.mock.calls[0][0];
        expect(error).toBeInstanceOf(AppError);
        expect(error.statusCode).toBe(428);
        expect(error.event).toBe("rate-limit.anonymous_header_required");
        expect(response.getHeader("X-Anonymous-Client-Id")).toMatch(/^[a-f0-9]{32}$/);
    });

    it("keeps HTTP and socket budgets separate", async () => {
        const rateLimiter = createRateLimiter({ basePoints: 1, durationSeconds: 60, rateLimitMultiplier: 1 });
        const req = buildRequest({ user: { id: 42 } });
        const socket = buildSocket({
            request: {
                session: { userId: 42 },
                headers: {},
                socket: { remoteAddress: "127.0.0.1" },
            },
        });

        const httpNext = jest.fn();
        const socketNext = jest.fn();

        rateLimiter.socketMiddleware(socket, socketNext);
        expect(socketNext).toHaveBeenCalledTimes(1);

        await rateLimiter.httpMiddleware(req, {}, httpNext);
        expect(httpNext).toHaveBeenCalledTimes(1);

        const socketEventNext = jest.fn();
        await socket.rateLimitHandler(["message"], socketEventNext);

        expect(socketEventNext).toHaveBeenCalledTimes(1);
        expect(socket.emit).not.toHaveBeenCalled();
    });

    it("passes a RateLimitError to next when the HTTP budget is exhausted", async () => {
        const rateLimiter = createRateLimiter({ basePoints: 1, durationSeconds: 60, rateLimitMultiplier: 1 });
        const req = buildRequest({ user: { id: 99 }, ip: "192.0.2.10" });
        const next = jest.fn();

        await rateLimiter.httpMiddleware(req, {}, next);
        await rateLimiter.httpMiddleware(req, {}, next);

        const err = next.mock.calls[next.mock.calls.length - 1][0];

        expect(err).toBeInstanceOf(RateLimitError);
        expect(err.statusCode).toBe(429);
        expect(err.message).toBe("Too many requests, please try again later.");
    });

    it("does not let one anonymous HTTP client use up the budget of another client on the same IP", async () => {
        const rateLimiter = createRateLimiter({ basePoints: 1, durationSeconds: 60, rateLimitMultiplier: 1 });
        const noisyClient = buildRequest({ ip: "192.0.2.30", headers: { "x-anonymous-client-id": "a".repeat(32) } });
        const quietClient = buildRequest({ ip: "192.0.2.30", headers: { "x-anonymous-client-id": "b".repeat(32) } });
        const noisyNext = jest.fn();
        const quietNext = jest.fn();

        await rateLimiter.httpMiddleware(noisyClient, buildResponse(), noisyNext);
        await rateLimiter.httpMiddleware(noisyClient, buildResponse(), noisyNext);
        await rateLimiter.httpMiddleware(quietClient, buildResponse(), quietNext);

        expect(noisyNext.mock.calls[0]).toEqual([]);
        expect(noisyNext.mock.calls[1][0]).toBeInstanceOf(RateLimitError);
        expect(quietNext.mock.calls[0]).toEqual([]);
    });

    it("does not let one unauthenticated socket use up the budget of other sockets on the same IP", async () => {
        const rateLimiter = createRateLimiter({ basePoints: 1, durationSeconds: 60, rateLimitMultiplier: 1 });
        const noisySocket = buildSocket({ id: "noisy-socket" });
        const quietSocket = buildSocket({ id: "quiet-socket" });

        rateLimiter.socketMiddleware(noisySocket, jest.fn());
        rateLimiter.socketMiddleware(quietSocket, jest.fn());

        await noisySocket.rateLimitHandler(["click"], jest.fn());
        await noisySocket.rateLimitHandler(["click"], jest.fn());

        const quietNext = jest.fn();
        await quietSocket.rateLimitHandler(["click"], quietNext);

        expect(noisySocket.emit).toHaveBeenCalledWith("message", expect.objectContaining({ event: "click" }));
        expect(quietNext).toHaveBeenCalledTimes(1);
        expect(quietSocket.emit).not.toHaveBeenCalled();
    });

    it("does not let one signed-in socket use up the budget of another account on the same IP", async () => {
        const rateLimiter = createRateLimiter({ basePoints: 1, durationSeconds: 60, rateLimitMultiplier: 1 });
        const request = (userId) => ({ session: { userId }, headers: {}, socket: { remoteAddress: "10.0.0.5" } });
        const noisySocket = buildSocket({ id: "noisy-socket", request: request(1) });
        const quietSocket = buildSocket({ id: "quiet-socket", request: request(2) });

        rateLimiter.socketMiddleware(noisySocket, jest.fn());
        rateLimiter.socketMiddleware(quietSocket, jest.fn());

        await noisySocket.rateLimitHandler(["click"], jest.fn());
        await noisySocket.rateLimitHandler(["click"], jest.fn());

        const quietNext = jest.fn();
        await quietSocket.rateLimitHandler(["click"], quietNext);

        expect(noisySocket.emit).toHaveBeenCalledTimes(1);
        expect(quietNext).toHaveBeenCalledTimes(1);
        expect(quietSocket.emit).not.toHaveBeenCalled();
    });

    it("emits a message event when the socket budget is exhausted", async () => {
        const rateLimiter = createRateLimiter({ basePoints: 1, durationSeconds: 60, rateLimitMultiplier: 1 });
        const socket = buildSocket({
            request: {
                session: { userId: 77 },
                headers: {},
                socket: { remoteAddress: "127.0.0.1" },
            },
        });

        rateLimiter.socketMiddleware(socket, jest.fn());

        await socket.rateLimitHandler(["rate-limit"], jest.fn());
        await socket.rateLimitHandler(["rate-limit"], jest.fn());

        expect(socket.emit).toHaveBeenCalledWith(
            "message",
            expect.objectContaining({
                message: "Too many requests, please try again later.",
                event: "rate-limit",
            })
        );
    });
});
