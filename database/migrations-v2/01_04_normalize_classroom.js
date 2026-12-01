const { columns, rebuild, runStep } = require("./00_helpers");

/**
 * Rebuilds classroom with the common v3 columns, dropping the legacy tags column.
 *
 * @param {import("sqlite3").Database} database
 * @returns {Promise<void>}
 */
async function runMigration(database) {
    await runStep(
        database,
        "01_04_normalize_classroom",
        async () => {
            const settings = (await columns(database, "classroom")).includes("settings") ? "settings" : "NULL";
            await rebuild(
                database,
                "classroom",
                `CREATE TABLE classroom__migration (
                    id INTEGER NOT NULL UNIQUE,
                    name TEXT NOT NULL,
                    owner INTEGER NOT NULL,
                    key INTEGER NOT NULL,
                    settings TEXT,
                    PRIMARY KEY (id AUTOINCREMENT)
                )`,
                `INSERT INTO classroom__migration (id, name, owner, key, settings)
                 SELECT id, name, owner, key, ${settings} FROM classroom__migration_source`
            );
        },
        ["01_normalize_legacy_schema"]
    );
}

module.exports = { run: runMigration };
