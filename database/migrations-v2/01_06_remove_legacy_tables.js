const { run, runStep } = require("./00_helpers");

/**
 * Drops tables that are superseded by the normalized role schema or no longer used by v3.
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
            for (const table of ["class_permissions", "lessons", "plugins", "stats"]) {
                await run(database, `DROP TABLE IF EXISTS "${table}"`);
            }
        },
        ["01_normalize_legacy_schema"]
    );
}

module.exports = { run: runMigration };
