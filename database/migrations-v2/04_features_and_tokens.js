const { sha256 } = require("../../modules/crypto");
const { all, columns, exec, get, rebuild, run, runStep, tableExists } = require("./00_helpers");

// Matches SHARES_PER_POOL in services/digipog-service.js.
const SHARES_PER_POOL = 100;

const POOL_TABLE_SQL = `CREATE TABLE digipog_pools__migration (id INTEGER NOT NULL UNIQUE, name TEXT NOT NULL, description TEXT NOT NULL DEFAULT 'None', amount INTEGER NOT NULL DEFAULT 0, share_item INTEGER DEFAULT NULL, pin TEXT, PRIMARY KEY (id AUTOINCREMENT))`;

/**
 * Reads pool founders from either digipog_pool_users layout:
 * (pool_id, user_id, owner) rows, or the original (id = user, owner = "poolId,poolId") lists.
 *
 * @param {import("sqlite3").Database} database
 * @returns {Promise<Map<number, number>>} pool id -> founder user id
 */
async function readPoolFounders(database) {
    const founders = new Map();
    if (!(await tableExists(database, "digipog_pool_users"))) return founders;

    const poolUserColumns = await columns(database, "digipog_pool_users");
    if (poolUserColumns.includes("pool_id")) {
        const rows = await all(database, "SELECT pool_id, user_id FROM digipog_pool_users WHERE owner = 1 ORDER BY user_id");
        for (const row of rows) if (!founders.has(row.pool_id)) founders.set(row.pool_id, row.user_id);
        return founders;
    }

    const rows = await all(database, "SELECT id, owner FROM digipog_pool_users ORDER BY id");
    for (const row of rows) {
        for (const rawPoolId of String(row.owner || "").split(",")) {
            const poolId = Number.parseInt(rawPoolId.trim(), 10);
            if (!Number.isNaN(poolId) && !founders.has(poolId)) founders.set(poolId, row.id);
        }
    }
    return founders;
}

/**
 * Gives every pool without a share item a share item, and grants its founder all of the shares.
 *
 * @param {import("sqlite3").Database} database
 * @returns {Promise<void>}
 */
async function assignPoolShares(database) {
    const founders = await readPoolFounders(database);
    const pools = await all(database, "SELECT id, name FROM digipog_pools WHERE share_item IS NULL");
    for (const pool of pools) {
        await run(database, "INSERT INTO item_registry (name, description, stack_size, image_url) VALUES (?, ?, ?, NULL)", [
            `${pool.name} Share`,
            `Share of ${pool.name}`,
            SHARES_PER_POOL,
        ]);
        const { id: shareItemId } = await get(database, "SELECT last_insert_rowid() AS id");
        await run(database, "UPDATE digipog_pools SET share_item = ? WHERE id = ?", [shareItemId, pool.id]);

        const founder = founders.get(pool.id);
        if (founder != null) {
            await run(database, "INSERT INTO inventory (user_id, item_id, quantity) VALUES (?, ?, ?)", [founder, shareItemId, SHARES_PER_POOL]);
        } else {
            console.warn(`Pool ${pool.id} has no recorded founder; its shares were not assigned to anyone.`);
        }
    }
    await run(database, "DROP TABLE IF EXISTS digipog_pool_users");
}

/**
 * Reads existing refresh tokens as [user_id, token_hash, exp, token_type] rows, hashing plaintext v2 tokens.
 * Rows without a user or token cannot be used to sign in and are skipped.
 *
 * @param {import("sqlite3").Database} database
 * @returns {Promise<unknown[][]>}
 */
async function readRefreshTokens(database) {
    const tokenColumns = await columns(database, "refresh_tokens");
    const hasHash = tokenColumns.includes("token_hash");
    const hasPlaintext = tokenColumns.includes("refresh_token");
    if (!hasHash && !hasPlaintext) return [];

    const rows = await all(
        database,
        `SELECT user_id, exp,
                ${tokenColumns.includes("token_type") ? "token_type" : "NULL AS token_type"},
                ${hasHash ? "token_hash" : "NULL AS token_hash"},
                ${hasPlaintext ? "refresh_token" : "NULL AS refresh_token"}
         FROM refresh_tokens`
    );
    return rows
        .map((row) => [
            row.user_id,
            row.token_hash || (row.refresh_token ? sha256(String(row.refresh_token)) : null),
            row.exp,
            row.token_type || "auth",
        ])
        .filter(([userId, tokenHash, exp]) => userId != null && tokenHash && exp != null);
}

/**
 * Adds v3 feature tables and converts pool/token storage.
 *
 * @param {import("sqlite3").Database} database
 * @returns {Promise<void>}
 */
async function runMigration(database) {
    await runStep(database, "04_features_and_tokens", async () => {
        await exec(
            database,
            `CREATE TABLE IF NOT EXISTS api_keys (id INTEGER PRIMARY KEY AUTOINCREMENT, entity_type TEXT NOT NULL, entity_id INTEGER NOT NULL, api_key_hash TEXT NOT NULL UNIQUE, created_at DATETIME DEFAULT CURRENT_TIMESTAMP);
             CREATE UNIQUE INDEX IF NOT EXISTS idx_api_keys_entity ON api_keys (entity_type, entity_id);
             CREATE TABLE IF NOT EXISTS links (id INTEGER NOT NULL UNIQUE, name TEXT NOT NULL, url TEXT NOT NULL, classId INTEGER NOT NULL, PRIMARY KEY (id AUTOINCREMENT));
             CREATE TABLE IF NOT EXISTS app_redirect_uris (id INTEGER PRIMARY KEY AUTOINCREMENT, app_id INTEGER NOT NULL, redirect_uri TEXT NOT NULL, UNIQUE (app_id, redirect_uri));
             CREATE TABLE IF NOT EXISTS apps (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, description TEXT, owner_user_id INTEGER NOT NULL, share_item_id INTEGER NOT NULL, pool_id INTEGER NOT NULL, client_secret_hash TEXT);
             CREATE TABLE IF NOT EXISTS inventory (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, item_id INTEGER NOT NULL, quantity INTEGER NOT NULL DEFAULT 1 CHECK (quantity > 0));
             CREATE TABLE IF NOT EXISTS item_registry (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, description TEXT, stack_size INTEGER NOT NULL DEFAULT 1 CHECK (stack_size >= 0), image_url TEXT);
             CREATE TABLE IF NOT EXISTS notifications (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, type TEXT NOT NULL, data TEXT, is_read INTEGER NOT NULL DEFAULT 0 CHECK (is_read IN (0, 1)), created_at TEXT NOT NULL DEFAULT (datetime('now')));
             CREATE TABLE IF NOT EXISTS oauth_grants (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, app_id INTEGER NOT NULL, scopes TEXT NOT NULL DEFAULT '[]', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, revoked_at INTEGER, UNIQUE (user_id, app_id));
             CREATE TABLE IF NOT EXISTS user_tokens (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, purpose TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, used_at INTEGER, pool_id INTEGER);
             CREATE TABLE IF NOT EXISTS used_authorization_codes (code_hash TEXT NOT NULL UNIQUE, used_at INTEGER NOT NULL, expires_at INTEGER NOT NULL);
             CREATE TABLE IF NOT EXISTS exchanges (id INTEGER NOT NULL UNIQUE, from_user_id INTEGER, from_id INTEGER, from_type TEXT, offer TEXT, to_user_id INTEGER, to_id INTEGER, to_type TEXT, request TEXT, reason TEXT, status TEXT, failure_reason TEXT, created_at TEXT, updated_at TEXT, PRIMARY KEY (id AUTOINCREMENT))`
        );

        if (await tableExists(database, "digipog_pools")) {
            const poolColumns = await columns(database, "digipog_pools");
            // The old migration chain added pin without a type, so rebuild for that as well.
            const pinColumn = (await all(database, 'PRAGMA table_info("digipog_pools")')).find((column) => column.name === "pin");
            if (!poolColumns.includes("share_item") || String(pinColumn?.type).toUpperCase() !== "TEXT") {
                await rebuild(
                    database,
                    "digipog_pools",
                    POOL_TABLE_SQL,
                    `INSERT INTO digipog_pools__migration (id, name, description, amount, share_item, pin) SELECT id, name, description, amount, ${poolColumns.includes("share_item") ? "share_item" : "NULL"}, ${poolColumns.includes("pin") ? "pin" : "NULL"} FROM digipog_pools__migration_source`
                );
            }
        } else {
            await run(database, POOL_TABLE_SQL.replace("digipog_pools__migration", "digipog_pools"));
        }
        await assignPoolShares(database);

        // Refresh tokens are stored as SHA-256 hashes (see auth-service), so plaintext tokens are hashed rather than dropped.
        const tokens = (await tableExists(database, "refresh_tokens")) ? await readRefreshTokens(database) : [];
        // Drop the old table and its indexes first so the index names are free for the new table.
        await exec(
            database,
            `DROP TABLE IF EXISTS refresh_tokens;
             DROP INDEX IF EXISTS idx_refresh_token_hash_unique;
             DROP INDEX IF EXISTS idx_refresh_tokens_type;
             DROP INDEX IF EXISTS idx_refresh_tokens_user_type;
             CREATE TABLE refresh_tokens (user_id INTEGER NOT NULL, token_hash TEXT NOT NULL UNIQUE, exp INTEGER NOT NULL, token_type TEXT NOT NULL DEFAULT 'auth');
             CREATE INDEX idx_refresh_tokens_type ON refresh_tokens (token_type);
             CREATE INDEX idx_refresh_tokens_user_type ON refresh_tokens (user_id, token_type)`
        );
        for (const token of tokens) {
            await run(database, "INSERT OR IGNORE INTO refresh_tokens (user_id, token_hash, exp, token_type) VALUES (?, ?, ?, ?)", token);
        }
    });
}

module.exports = { run: runMigration };
