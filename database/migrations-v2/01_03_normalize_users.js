const { hashBcrypt, isBcryptHash, sha256 } = require("../../modules/crypto");
const { all, columns, exec, rebuild, run, runStep, tableExists } = require("./00_helpers");

/**
 * Tables and columns that hold a user id and must follow a merged account.
 * @type {Array<[string, string]>}
 */
const USER_REFERENCES = [
    ["classroom", "owner"],
    ["classusers", "studentId"],
    ["poll_answers", "userId"],
    ["user_roles", "userId"],
    ["legacy_permissions", "user_id"],
    ["custom_polls", "owner"],
    ["shared_polls", "userId"],
    ["refresh_tokens", "user_id"],
    ["transactions", "from"],
    ["transactions", "to"],
    ["transactions", "from_user"],
    ["transactions", "to_user"],
];

/**
 * Moves every reference from one user id to another, skipping rows that would duplicate an existing membership.
 *
 * @param {import("sqlite3").Database} database
 * @param {number} fromId
 * @param {number} toId
 * @returns {Promise<void>}
 */
async function reassignUser(database, fromId, toId) {
    if (await tableExists(database, "legacy_permissions")) {
        // The kept account's global and per-class permissions win over the merged account's.
        await run(
            database,
            `DELETE FROM legacy_permissions WHERE user_id = ?
               AND (class_id IS NULL OR class_id IN (SELECT class_id FROM legacy_permissions WHERE user_id = ? AND class_id IS NOT NULL))`,
            [fromId, toId]
        );
    }
    if (await tableExists(database, "classusers")) {
        await run(database, "DELETE FROM classusers WHERE studentId = ? AND classId IN (SELECT classId FROM classusers WHERE studentId = ?)", [
            fromId,
            toId,
        ]);
    }

    for (const [table, column] of USER_REFERENCES) {
        if (!(await tableExists(database, table)) || !(await columns(database, table)).includes(column)) continue;
        // OR IGNORE keeps unique indexes (e.g. user_roles) intact; rows that conflicted are leftovers of the merged account.
        await run(database, `UPDATE OR IGNORE "${table}" SET "${column}" = ? WHERE "${column}" = ?`, [toId, fromId]);
        await run(database, `DELETE FROM "${table}" WHERE "${column}" = ?`, [fromId]);
    }
}

/**
 * Lowercases emails and merges accounts that only differ by email case into the oldest account.
 * Login lowercases emails, so mixed-case accounts would otherwise be unreachable.
 *
 * @param {import("sqlite3").Database} database
 * @returns {Promise<void>}
 */
async function mergeEmailCaseDuplicates(database) {
    const users = await all(database, "SELECT id, email, digipogs FROM users WHERE email IS NOT NULL ORDER BY id ASC");
    const groups = new Map();
    for (const user of users) {
        const email = String(user.email).trim().toLowerCase();
        if (!groups.has(email)) groups.set(email, []);
        groups.get(email).push(user);
    }

    for (const [email, group] of groups) {
        const [primary, ...duplicates] = group;
        let digipogs = Number(primary.digipogs) || 0;
        for (const duplicate of duplicates) {
            digipogs += Number(duplicate.digipogs) || 0;
            await reassignUser(database, duplicate.id, primary.id);
            await run(database, "DELETE FROM users WHERE id = ?", [duplicate.id]);
        }
        if (duplicates.length) {
            console.log(`Merged ${duplicates.length} duplicate account(s) into user ${primary.id} (${email}).`);
        }
        await run(database, "UPDATE users SET email = ?, digipogs = ? WHERE id = ?", [email, digipogs, primary.id]);
    }
}

/**
 * Renames duplicate display names (keeping the oldest account's name) so the unique index can be created.
 *
 * @param {import("sqlite3").Database} database
 * @returns {Promise<void>}
 */
async function dedupeDisplayNames(database) {
    const users = await all(database, "SELECT id, displayName FROM users WHERE displayName IS NOT NULL ORDER BY id ASC");
    const taken = new Set(users.map((user) => user.displayName));
    const seen = new Set();
    for (const user of users) {
        if (!seen.has(user.displayName)) {
            seen.add(user.displayName);
            continue;
        }

        let suffix = user.id;
        let name = `${user.displayName}_${suffix}`;
        while (taken.has(name)) name = `${user.displayName}_${++suffix}`;
        taken.add(name);
        seen.add(name);
        await run(database, "UPDATE users SET displayName = ? WHERE id = ?", [name, user.id]);
        console.log(`Renamed duplicate display name for user ${user.id} to "${name}".`);
    }
}

/**
 * Rebuilds users with the common v3 columns and constraints, moving plaintext API keys into api_keys and hashing PINs.
 *
 * @param {import("sqlite3").Database} database
 * @returns {Promise<void>}
 */
async function runMigration(database) {
    await runStep(
        database,
        "01_03_normalize_users",
        async () => {
            await mergeEmailCaseDuplicates(database);
            await dedupeDisplayNames(database);

            const userColumns = await columns(database, "users");
            const select = (column, fallback) => (userColumns.includes(column) ? `"${column}"` : `${fallback} AS "${column}"`);
            const users = await all(
                database,
                `SELECT id, email, password, ${select("API", "NULL")}, secret, digipogs, ${select("pin", "NULL")}, displayName,
                        verified, ${select("pog_meter", "0")}
                 FROM users ORDER BY id`
            );

            await exec(
                database,
                `CREATE TABLE IF NOT EXISTS api_keys (id INTEGER PRIMARY KEY AUTOINCREMENT, entity_type TEXT NOT NULL, entity_id INTEGER NOT NULL, api_key_hash TEXT NOT NULL UNIQUE, created_at DATETIME DEFAULT CURRENT_TIMESTAMP);
                 CREATE UNIQUE INDEX IF NOT EXISTS idx_api_keys_entity ON api_keys (entity_type, entity_id)`
            );

            let unrecoverableKeys = 0;
            const rows = [];
            for (const user of users) {
                const apiKey = typeof user.API === "string" ? user.API.trim() : "";
                if (apiKey && isBcryptHash(apiKey)) {
                    unrecoverableKeys++;
                } else if (apiKey) {
                    await run(database, "INSERT OR IGNORE INTO api_keys (entity_type, entity_id, api_key_hash) VALUES ('user', ?, ?)", [
                        user.id,
                        sha256(apiKey),
                    ]);
                }

                const pin = user.pin == null || user.pin === "" ? null : String(user.pin);
                rows.push([
                    user.id,
                    user.email,
                    user.password,
                    user.secret,
                    Number(user.digipogs) || 0,
                    pin && !isBcryptHash(pin) ? await hashBcrypt(pin) : pin,
                    user.displayName,
                    Number(user.verified) || 0,
                    Math.max(Number(user.pog_meter) || 0, 0),
                ]);
            }
            if (unrecoverableKeys) {
                console.warn(
                    `${unrecoverableKeys} user API key(s) were stored as bcrypt hashes and cannot be migrated; those users must regenerate them.`
                );
            }

            await rebuild(
                database,
                "users",
                `CREATE TABLE users__migration (
                    id INTEGER NOT NULL UNIQUE,
                    email TEXT NOT NULL UNIQUE,
                    password TEXT,
                    API TEXT UNIQUE,
                    secret TEXT NOT NULL UNIQUE,
                    digipogs INTEGER NOT NULL DEFAULT 0,
                    pin TEXT,
                    displayName TEXT,
                    verified INTEGER NOT NULL DEFAULT 0,
                    pog_meter INTEGER NOT NULL DEFAULT 0 CHECK (pog_meter >= 0),
                    PRIMARY KEY (id AUTOINCREMENT)
                )`,
                `INSERT INTO users__migration (id, email, password, API, secret, digipogs, pin, displayName, verified, pog_meter)
                 VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, ?)`,
                rows
            );
            await run(database, "CREATE UNIQUE INDEX IF NOT EXISTS idx_display_name_unique ON users (displayName)");
        },
        ["01_normalize_legacy_schema"]
    );
}

module.exports = { run: runMigration };
