const { run, runStep, tableExists } = require("./00_helpers");

/**
 * Drops tables that are superseded by the normalized role schema or no longer used by v3,
 * after merging any separate IP whitelist/blacklist tables into ip_access_list.
 * digipog_pool_users is kept until 04_features_and_tokens has converted pool ownership into shares.
 *
 * @param {import("sqlite3").Database} database
 * @returns {Promise<void>}
 */
async function runMigration(database) {
    await runStep(
        database,
        "01_06_remove_legacy_tables",
        async () => {
            await run(
                database,
                `CREATE TABLE IF NOT EXISTS ip_access_list (
                    id INTEGER NOT NULL UNIQUE,
                    ip TEXT NOT NULL,
                    is_whitelist INTEGER NOT NULL CHECK (is_whitelist IN (0, 1)),
                    PRIMARY KEY (id AUTOINCREMENT)
                )`
            );
            for (const [table, isWhitelist] of [
                ["ip_whitelist", 1],
                ["ip_blacklist", 0],
            ]) {
                if (!(await tableExists(database, table))) continue;
                await run(
                    database,
                    `INSERT INTO ip_access_list (ip, is_whitelist)
                     SELECT ip, ? FROM "${table}"
                     WHERE ip IS NOT NULL AND ip NOT IN (SELECT ip FROM ip_access_list WHERE is_whitelist = ?)`,
                    [isWhitelist, isWhitelist]
                );
                await run(database, `DROP TABLE "${table}"`);
            }

            for (const table of ["class_permissions", "lessons", "plugins", "stats"]) {
                await run(database, `DROP TABLE IF EXISTS "${table}"`);
            }
        },
        ["01_normalize_legacy_schema"]
    );
}

module.exports = { run: runMigration };
