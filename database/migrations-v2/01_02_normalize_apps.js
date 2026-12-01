const { all, columns, run, runStep, tableExists } = require("./00_helpers");

/**
 * Drops the legacy apps table (owner/key/full columns).
 * v3 apps need a digipog pool, share item and hashed API key, none of which legacy apps had,
 * so they cannot be carried over; 04_features_and_tokens recreates an empty v3 apps table.
 *
 * @param {import("sqlite3").Database} database
 * @returns {Promise<void>}
 */
async function runMigration(database) {
    await runStep(
        database,
        "01_02_normalize_apps",
        async () => {
            if (!(await tableExists(database, "apps"))) return;
            if (!(await columns(database, "apps")).includes("owner")) return;
            const [{ count }] = await all(database, "SELECT COUNT(*) AS count FROM apps");
            if (count) console.warn(`Dropping ${count} legacy app(s); their owners must re-register them in v3.`);
            await run(database, "DROP TABLE apps");
        },
        ["01_normalize_legacy_schema"]
    );
}

module.exports = { run: runMigration };
