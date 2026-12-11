const { all, columns, exec, get, run, runStep, tableExists } = require("./00_helpers");

const EXCHANGES_TABLE_SQL = `CREATE TABLE IF NOT EXISTS exchanges (
    id INTEGER NOT NULL UNIQUE,
    from_user_id INTEGER,
    from_id INTEGER,
    from_type TEXT,
    offer TEXT,
    to_user_id INTEGER,
    to_id INTEGER,
    to_type TEXT,
    request TEXT,
    reason TEXT,
    status TEXT,
    failure_reason TEXT,
    created_at TEXT,
    updated_at TEXT,
    PRIMARY KEY (id AUTOINCREMENT)
)`;

const EXCHANGE_INDEXES_SQL = `CREATE INDEX IF NOT EXISTS idx_exchanges_from_user_status ON exchanges (from_user_id, status);
CREATE INDEX IF NOT EXISTS idx_exchanges_to_user_status ON exchanges (to_user_id, status);
CREATE INDEX IF NOT EXISTS idx_exchanges_from_account ON exchanges (from_type, from_id);
CREATE INDEX IF NOT EXISTS idx_exchanges_to_account ON exchanges (to_type, to_id);
CREATE INDEX IF NOT EXISTS idx_exchanges_status ON exchanges (status)`;

/**
 * Converts a legacy timestamp (unix ms, numeric string, ISO 8601, or SQLite datetime) to ISO 8601.
 *
 * @param {unknown} value
 * @returns {string|null}
 */
function toIsoString(value) {
    if (value == null || value === "") return null;
    const numeric = Number(value);
    let time;
    if (Number.isFinite(numeric)) {
        // Values below 1e11 are unix seconds rather than milliseconds.
        time = numeric < 1e11 ? numeric * 1000 : numeric;
    } else {
        const text = String(value);
        time = Date.parse(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(text) ? `${text.replace(" ", "T")}Z` : text);
    }
    if (Number.isNaN(time)) {
        console.warn(`Unable to parse legacy timestamp "${value}"; preserving the original value.`);
        return String(value);
    }
    return new Date(time).toISOString();
}

/**
 * Builds an exchange payload ({ itemId: quantity }, item 0 = digipogs) from legacy trade fields.
 *
 * @param {unknown} digipogs
 * @param {unknown} itemsJson
 * @returns {Record<string, number>}
 */
function toPayload(digipogs, itemsJson) {
    const payload = {};
    if (digipogs != null && Number(digipogs) > 0) payload[0] = Number(digipogs);
    if (itemsJson == null || itemsJson === "") return payload;

    let items;
    try {
        items = JSON.parse(String(itemsJson));
    } catch {
        console.warn(`Unable to parse legacy trade items "${itemsJson}"; dropping them.`);
        return payload;
    }

    const entries = Array.isArray(items)
        ? items.map((item) => [item?.itemId ?? item?.item_id ?? item?.id, item?.quantity ?? 1])
        : Object.entries(items || {});
    for (const [itemId, quantity] of entries) {
        if (itemId == null || Number(itemId) === 0) continue;
        payload[itemId] = (payload[itemId] || 0) + Number(quantity);
    }
    return payload;
}

/**
 * Moves legacy digipog transactions and item trades into the unified exchanges table and drops the legacy tables.
 * Transactions become completed one-way exchanges; trades keep their status and become two-way exchanges.
 *
 * @param {import("sqlite3").Database} database
 * @returns {Promise<void>}
 */
async function runMigration(database) {
    await runStep(database, "05_00_consolidate_exchanges", async () => {
        await run(database, EXCHANGES_TABLE_SQL);

        // Pool exchanges record the pool's top shareholder as the acting user, matching the exchange service.
        const canResolvePoolHolders =
            (await tableExists(database, "inventory")) &&
            (await tableExists(database, "digipog_pools")) &&
            (await columns(database, "digipog_pools")).includes("share_item");
        const poolHolders = new Map();
        const poolHolder = async (poolId) => {
            if (poolId == null || !canResolvePoolHolders) return null;
            if (!poolHolders.has(poolId)) {
                const row = await get(
                    database,
                    `SELECT inventory.user_id FROM digipog_pools
                     JOIN inventory ON inventory.item_id = digipog_pools.share_item
                     WHERE digipog_pools.id = ?
                     ORDER BY inventory.quantity DESC, inventory.id ASC
                     LIMIT 1`,
                    [poolId]
                );
                poolHolders.set(poolId, row ? row.user_id : null);
            }
            return poolHolders.get(poolId);
        };

        const exchanges = [];

        if (await tableExists(database, "transactions")) {
            const transactions = await all(database, "SELECT rowid AS legacy_id, * FROM transactions ORDER BY rowid");
            for (const transaction of transactions) {
                const fromType = transaction.from_type === "pool" ? "pool" : "user";
                const toType = transaction.to_type === "pool" ? "pool" : "user";
                const date = toIsoString(transaction.date);
                exchanges.push({
                    order: 0,
                    legacyId: transaction.legacy_id,
                    values: [
                        fromType === "pool" ? await poolHolder(transaction.from_id) : transaction.from_id,
                        fromType === "pool" ? transaction.from_id : null,
                        fromType,
                        JSON.stringify({ 0: transaction.amount }),
                        toType === "pool" ? await poolHolder(transaction.to_id) : transaction.to_id,
                        toType === "pool" ? transaction.to_id : null,
                        toType,
                        "{}",
                        transaction.reason ?? "Transaction",
                        "completed",
                        null,
                        date,
                        date,
                    ],
                });
            }
        }

        if (await tableExists(database, "trades")) {
            const trades = await all(database, "SELECT * FROM trades ORDER BY id");
            for (const trade of trades) {
                const fromType = trade.from_source_type === "pool" ? "pool" : "user";
                const toType = trade.to_source_type === "pool" ? "pool" : "user";
                exchanges.push({
                    order: 1,
                    legacyId: trade.id,
                    values: [
                        trade.from_user,
                        fromType === "pool" ? trade.from_pool_id : null,
                        fromType,
                        JSON.stringify(toPayload(trade.offered_digipogs, trade.offered_items)),
                        trade.to_user,
                        toType === "pool" ? trade.to_pool_id : null,
                        toType,
                        JSON.stringify(toPayload(trade.requested_digipogs, trade.requested_items)),
                        "Trade",
                        trade.status || "pending",
                        trade.failure_reason ?? null,
                        toIsoString(trade.created_at),
                        toIsoString(trade.updated_at ?? trade.created_at),
                    ],
                });
            }
        }

        // Insert in chronological order so exchange IDs follow history.
        const timeOf = (exchange) => {
            const time = Date.parse(exchange.values[11] ?? "");
            return Number.isNaN(time) ? Number.POSITIVE_INFINITY : time;
        };
        exchanges.sort((left, right) => timeOf(left) - timeOf(right) || left.order - right.order || left.legacyId - right.legacyId);

        for (const exchange of exchanges) {
            await run(
                database,
                `INSERT INTO exchanges (from_user_id, from_id, from_type, offer, to_user_id, to_id, to_type,
                                        request, reason, status, failure_reason, created_at, updated_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                exchange.values
            );
        }

        await run(database, "DROP TABLE IF EXISTS transactions");
        await run(database, "DROP TABLE IF EXISTS trades");
        await exec(database, EXCHANGE_INDEXES_SQL);

        if (exchanges.length) console.log(`Moved ${exchanges.length} legacy transactions/trades into exchanges.`);
    });
}

module.exports = { run: runMigration };
