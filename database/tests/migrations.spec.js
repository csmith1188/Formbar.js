const fs = require("fs");
const path = require("path");
const sqlite3 = require("sqlite3");
const { compareBcrypt, sha256 } = require("@modules/crypto");
const { runMigrations } = require("../migrate");
const { all, exec, get } = require("../migrations-v2/00_helpers");

const INIT_SQL = fs.readFileSync(path.join(__dirname, "../init.sql"), "utf8");
const V2_SCHEMA_SQL = fs.readFileSync(path.join(__dirname, "fixtures/v2-schema.sql"), "utf8");
const DEV_CHAIN_SQL = fs.readFileSync(path.join(__dirname, "fixtures/dev-chain-schema.sql"), "utf8");

/**
 * Opens an in-memory database and runs the given SQL in it.
 *
 * @param {string} sql
 * @returns {Promise<sqlite3.Database>}
 */
async function openDatabase(sql) {
    const database = new sqlite3.Database(":memory:");
    await exec(database, sql);
    return database;
}

/**
 * Runs the migration chain twice, so every test also checks that re-running is a no-op.
 *
 * @param {sqlite3.Database} database
 * @returns {Promise<void>}
 */
async function migrateTwice(database) {
    await runMigrations(database, { log: () => {} });
    await runMigrations(database, { log: () => {} });
}

/**
 * Describes every table's columns and every index name, for comparing schemas.
 *
 * @param {sqlite3.Database} database
 * @returns {Promise<Record<string, string[]>>}
 */
async function describeSchema(database) {
    const schema = {};
    const tables = await all(database, "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name");
    for (const { name } of tables) {
        const tableColumns = await all(database, `PRAGMA table_info("${name}")`);
        schema[name] = tableColumns
            .map((column) => `${column.name} ${String(column.type).toUpperCase()} notnull=${column.notnull} pk=${column.pk}`)
            .sort();
    }
    const indexes = await all(database, "SELECT name FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_%' ORDER BY name");
    schema.__indexes = indexes.map((index) => index.name);
    return schema;
}

describe("v2 to v3 migration chain", () => {
    let freshSchema;

    beforeAll(async () => {
        jest.spyOn(console, "log").mockImplementation(() => {});
        jest.spyOn(console, "warn").mockImplementation(() => {});

        const fresh = await openDatabase(INIT_SQL);
        await migrateTwice(fresh);
        freshSchema = await describeSchema(fresh);
    });

    afterAll(() => {
        jest.restoreAllMocks();
    });

    it("seeds each default role once on a fresh database", async () => {
        const fresh = await openDatabase(INIT_SQL);
        await migrateTwice(fresh);
        const roles = await all(fresh, "SELECT name, COUNT(*) AS count FROM roles GROUP BY name");
        expect(roles.map((role) => role.name).sort()).toEqual(["Banned", "Guest", "Manager", "Mod", "Student", "Teacher"]);
        expect(roles.every((role) => role.count === 1)).toBe(true);
    });

    it("reports progress before each step and once all are done", async () => {
        const fresh = await openDatabase(INIT_SQL);
        const onProgress = jest.fn();
        await runMigrations(fresh, { log: () => {}, onProgress });
        const total = onProgress.mock.calls.length - 1;
        expect(onProgress.mock.calls.map(([completed]) => completed)).toEqual([...Array(total + 1).keys()]);
        expect(onProgress).toHaveBeenLastCalledWith(total, total);
    });

    describe("a v2 database", () => {
        let database;

        beforeAll(async () => {
            database = await openDatabase(V2_SCHEMA_SQL);
            await exec(
                database,
                `ALTER TABLE users ADD COLUMN permissions INTEGER;
                 ALTER TABLE users ADD COLUMN pin INTEGER;
                 ALTER TABLE classusers ADD COLUMN permissions INTEGER;
                 CREATE TABLE class_permissions (classId INTEGER NOT NULL UNIQUE, controlPoll INTEGER);
                 CREATE TABLE ip_whitelist (ip TEXT);
                 CREATE TABLE ip_blacklist (ip TEXT);
                 INSERT INTO ip_whitelist (ip) VALUES ('10.0.0.1');
                 INSERT INTO ip_blacklist (ip) VALUES ('10.0.0.2');
                 INSERT INTO users (id, username, email, password, API, secret, digipogs, displayName, verified, permissions, pin) VALUES
                     (1, 'a', 'Alice@Example.com', 'pw', 'key-alice', 's1', 10, 'Al', 1, 4, 1234),
                     (2, 'b', 'alice@example.com', 'pw', 'key-alice-2', 's2', 5, 'Al2', 1, 2, NULL),
                     (3, 'c', 'bob@example.com', 'pw', 'key-bob', 's3', 0, 'Al', 0, 2, NULL),
                     (4, 'd', 'carol@example.com', 'pw', 'key-carol', 's4', 0, NULL, 0, 0, NULL);
                 INSERT INTO classroom (id, name, owner, key, tags, settings) VALUES (1, 'Class', 1, 1111, 'tag', '{}');
                 INSERT INTO classusers (classId, studentId, digiPogs, permissions) VALUES (1, 2, 3, 2), (1, 3, 0, 3);
                 INSERT INTO poll_history (id, class, data, date) VALUES
                     (1, 1, '{"prompt":"Q","responses":{"A":{"answer":"A"},"B":{"answer":"B"}},"allowMultipleResponses":true}', '2024-03-05');
                 INSERT INTO poll_answers (pollId, userId, buttonResponse, textResponse) VALUES
                     (1, 3, 'A', NULL), (1, 3, 'B', 'hi'), (1, 2, '["B"]', NULL), (1, 4, NULL, 'text only');
                 INSERT INTO transactions ("from", "to", digipogs, app, reason, date) VALUES (1, 3, 5, 'None', 'gift', '2024-03-05 10:00:00');
                 INSERT INTO refresh_tokens (user_id, refresh_token, exp) VALUES (1, 'plain-token', 9999999999);
                 INSERT INTO apps (owner, name, key, full) VALUES (1, 'legacy', 1, 0);
                 CREATE TABLE digipog_pools (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, description TEXT NOT NULL DEFAULT 'None', amount INTEGER NOT NULL DEFAULT 0);
                 CREATE TABLE digipog_pool_users (id INTEGER NOT NULL UNIQUE, owner TEXT NOT NULL DEFAULT '', member TEXT NOT NULL DEFAULT '');
                 INSERT INTO digipog_pools (id, name, amount) VALUES (7, 'Pool', 50);
                 INSERT INTO digipog_pool_users (id, owner, member) VALUES (3, '7', '');
                 CREATE INDEX idx_refresh_tokens_type ON refresh_tokens (token_type);`
            );
            await migrateTwice(database);
        });

        it("ends with the same schema as a fresh database", async () => {
            expect(await describeSchema(database)).toEqual(freshSchema);
        });

        it("merges accounts that differ only by email case and dedupes display names", async () => {
            const users = await all(database, "SELECT id, email, digipogs, displayName FROM users ORDER BY id");
            expect(users).toEqual([
                { id: 1, email: "alice@example.com", digipogs: 15, displayName: "Al" },
                { id: 3, email: "bob@example.com", digipogs: 0, displayName: "Al_3" },
                { id: 4, email: "carol@example.com", digipogs: 0, displayName: null },
            ]);
            expect(await all(database, "SELECT classId, studentId FROM classusers ORDER BY studentId")).toEqual([
                { classId: 1, studentId: 1 },
                { classId: 1, studentId: 3 },
            ]);
        });

        it("moves API keys into api_keys and hashes PINs", async () => {
            expect(await get(database, "SELECT COUNT(*) AS count FROM users WHERE API IS NOT NULL")).toEqual({ count: 0 });
            const key = await get(database, "SELECT entity_type, entity_id FROM api_keys WHERE api_key_hash = ?", [sha256("key-alice")]);
            expect(key).toEqual({ entity_type: "user", entity_id: 1 });
            const { pin } = await get(database, "SELECT pin FROM users WHERE id = 1");
            expect(await compareBcrypt("1234", pin)).toBe(true);
        });

        it("turns legacy permissions into roles without duplicating them", async () => {
            const roles = await all(
                database,
                "SELECT ur.userId, r.name, ur.classId FROM user_roles ur JOIN roles r ON r.id = ur.roleId ORDER BY ur.userId, ur.classId"
            );
            expect(roles).toEqual([
                { userId: 1, name: "Teacher", classId: null },
                { userId: 1, name: "Student", classId: 1 },
                { userId: 3, name: "Student", classId: null },
                { userId: 3, name: "Mod", classId: 1 },
                { userId: 4, name: "Banned", classId: null },
            ]);
            expect(await get(database, "SELECT COUNT(*) AS count FROM class_roles WHERE classId = 1")).toEqual({ count: 6 });
        });

        it("gives poll options ids and merges each student's answers", async () => {
            const { responses } = await get(database, "SELECT responses FROM poll_history WHERE id = 1");
            expect(JSON.parse(responses).map((response) => response.id)).toEqual([0, 1]);
            const answers = await all(database, "SELECT userId, responseIds, buttonResponse, textResponse FROM poll_answers ORDER BY userId");
            expect(answers).toEqual([
                { userId: 1, responseIds: "[1]", buttonResponse: '["B"]', textResponse: null },
                { userId: 3, responseIds: "[0,1]", buttonResponse: '["A","B"]', textResponse: "hi" },
                { userId: 4, responseIds: "[]", buttonResponse: null, textResponse: "text only" },
            ]);
        });

        it("assigns pool shares to the founder and moves transactions into exchanges", async () => {
            const pool = await get(database, "SELECT share_item FROM digipog_pools WHERE id = 7");
            expect(await get(database, "SELECT user_id, quantity FROM inventory WHERE item_id = ?", [pool.share_item])).toEqual({
                user_id: 3,
                quantity: 100,
            });
            expect(await all(database, "SELECT from_user_id, to_user_id, offer, status FROM exchanges")).toEqual([
                { from_user_id: 1, to_user_id: 3, offer: '{"0":5}', status: "completed" },
            ]);
        });

        it("keeps refresh tokens (hashed), IP lists, and drops legacy apps", async () => {
            expect(await get(database, "SELECT user_id FROM refresh_tokens WHERE token_hash = ?", [sha256("plain-token")])).toEqual({ user_id: 1 });
            expect(await all(database, "SELECT ip, is_whitelist FROM ip_access_list ORDER BY ip")).toEqual([
                { ip: "10.0.0.1", is_whitelist: 1 },
                { ip: "10.0.0.2", is_whitelist: 0 },
            ]);
            expect(await get(database, "SELECT COUNT(*) AS count FROM apps")).toEqual({ count: 0 });
        });
    });

    describe("a database built by DEV's old migration chain", () => {
        let database;

        beforeAll(async () => {
            database = await openDatabase(DEV_CHAIN_SQL);
            const { id: studentRoleId } = await get(database, "SELECT id FROM roles WHERE name = 'Student' AND isDefault = 1");
            await exec(
                database,
                `INSERT INTO users (id, email, password, API, secret, digipogs, displayName, verified, pog_meter) VALUES (1, 'a@example.com', 'pw', NULL, 's1', 10, 'A', 1, 42);
                 INSERT INTO api_keys (entity_type, entity_id, api_key_hash) VALUES ('user', 1, '${sha256("dev-key")}');
                 INSERT INTO classroom (id, name, owner, key, settings) VALUES (1, 'Class', 1, 1, '{}');
                 INSERT INTO roles (id, name, isDefault, scopes, color) VALUES (100, 'Helper', 0, '[]', '#123456');
                 INSERT INTO class_roles (roleId, classId, orderIndex) VALUES (${studentRoleId}, 1, 3), (100, 1, 9);
                 INSERT INTO poll_history (id, class, prompt, responses, allowMultipleResponses, blind, allowTextResponses, createdAt, auto_end_timer, auto_end_threshold, blind_until_ended)
                     VALUES (1, 1, 'Q', '[{"answer":"A","id":0,"isCorrect":true}]', 0, 0, 0, 1700000000000, 30, 50, 1);
                 INSERT INTO poll_answers (pollId, classId, userId, responseIds, buttonResponse, textResponse, createdAt)
                     VALUES (1, 1, 1, '[0]', '["A"]', NULL, 1700000000123);
                 INSERT INTO refresh_tokens (user_id, token_hash, exp, token_type) VALUES (1, '${sha256("dev-refresh")}', 9999999999, 'auth');`
            );
            await migrateTwice(database);
        });

        it("ends with the same schema as a fresh database", async () => {
            expect(await describeSchema(database)).toEqual(freshSchema);
        });

        it("keeps already-converted poll history and answers", async () => {
            expect(
                await get(database, "SELECT createdAt, auto_end_timer, auto_end_threshold, blind_until_ended FROM poll_history WHERE id = 1")
            ).toEqual({ createdAt: 1700000000000, auto_end_timer: 30, auto_end_threshold: 50, blind_until_ended: 1 });
            expect(await get(database, "SELECT responseIds, createdAt FROM poll_answers WHERE pollId = 1")).toEqual({
                responseIds: "[0]",
                createdAt: 1700000000123,
            });
        });

        it("keeps users, API keys, refresh tokens, and the class's own roles", async () => {
            expect(await get(database, "SELECT pog_meter FROM users WHERE id = 1")).toEqual({ pog_meter: 42 });
            expect(await get(database, "SELECT entity_id FROM api_keys WHERE api_key_hash = ?", [sha256("dev-key")])).toEqual({ entity_id: 1 });
            expect(await get(database, "SELECT user_id FROM refresh_tokens WHERE token_hash = ?", [sha256("dev-refresh")])).toEqual({ user_id: 1 });
            const classRoles = await all(
                database,
                "SELECT r.name, cr.orderIndex FROM class_roles cr JOIN roles r ON r.id = cr.roleId WHERE classId = 1 ORDER BY r.name"
            );
            expect(classRoles).toEqual([
                { name: "Helper", orderIndex: 9 },
                { name: "Student", orderIndex: 3 },
            ]);
            expect(await get(database, "SELECT COUNT(*) AS count FROM roles WHERE isDefault = 1")).toEqual({ count: 6 });
        });
    });
});
