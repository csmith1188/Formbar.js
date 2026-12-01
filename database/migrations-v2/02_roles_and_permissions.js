const { ROLES, LEVEL_TO_ROLE, DEFAULT_ROLE_COLORS } = require("../../modules/roles");
const { addMissingColumns, all, exec, get, run, runStep, tableExists } = require("./00_helpers");

/**
 * Creates v3 roles and preserves legacy permission assignments.
 * Default roles are only inserted when no default role with that name exists, and only
 * classrooms without any roles get the default roles, so custom and removed class roles are left alone.
 *
 * @param {import("sqlite3").Database} database
 * @returns {Promise<void>}
 */
async function runMigration(database) {
    await runStep(database, "02_roles_and_permissions", async () => {
        await exec(
            database,
            `CREATE TABLE IF NOT EXISTS roles (
                id INTEGER NOT NULL UNIQUE,
                name TEXT NOT NULL,
                isDefault INTEGER NOT NULL DEFAULT 0,
                scopes TEXT NOT NULL DEFAULT '[]',
                color TEXT NOT NULL DEFAULT '#808080',
                PRIMARY KEY (id AUTOINCREMENT)
            );
            CREATE TABLE IF NOT EXISTS class_roles (
                roleId INTEGER NOT NULL,
                classId INTEGER NOT NULL,
                orderIndex INTEGER
            );
            CREATE TABLE IF NOT EXISTS user_roles (
                userId INTEGER NOT NULL,
                roleId INTEGER NOT NULL,
                classId INTEGER
            );
            CREATE UNIQUE INDEX IF NOT EXISTS idx_class_roles_unique ON class_roles (classId, roleId);
            CREATE INDEX IF NOT EXISTS idx_class_roles_classId ON class_roles (classId);
            CREATE UNIQUE INDEX IF NOT EXISTS idx_user_roles_unique ON user_roles (userId, roleId, COALESCE(classId, -1))`
        );
        await addMissingColumns(database, "class_roles", [["orderIndex", "INTEGER"]]);

        const roleIds = new Map();
        for (const [name, definition] of Object.entries(ROLES)) {
            const existing = await get(database, "SELECT id FROM roles WHERE name = ? AND isDefault = 1 ORDER BY id LIMIT 1", [name]);
            if (existing) {
                roleIds.set(name, existing.id);
                continue;
            }

            const scopes = JSON.stringify([...new Set([...(definition.global || []), ...(definition.class || [])])]);
            await run(database, "INSERT INTO roles (name, isDefault, scopes, color) VALUES (?, 1, ?, ?)", [
                name,
                scopes,
                DEFAULT_ROLE_COLORS[name] || "#808080",
            ]);
            roleIds.set(name, (await get(database, "SELECT last_insert_rowid() AS id")).id);
        }

        if (await tableExists(database, "legacy_permissions")) {
            const permissions = await all(database, "SELECT user_id, class_id, permission FROM legacy_permissions");
            for (const row of permissions) {
                const roleId = roleIds.get(LEVEL_TO_ROLE[row.permission]) ?? roleIds.get("Guest");
                if (roleId == null) continue;
                await run(database, "INSERT OR IGNORE INTO user_roles (userId, roleId, classId) VALUES (?, ?, ?)", [
                    row.user_id,
                    roleId,
                    row.class_id,
                ]);
            }
        }

        // Classes that already have roles keep exactly the roles their teacher set up; only role-less classes get the defaults.
        const classrooms = await all(database, "SELECT id FROM classroom WHERE id NOT IN (SELECT classId FROM class_roles)");
        for (const classroom of classrooms) {
            for (const roleId of roleIds.values()) {
                await run(database, "INSERT OR IGNORE INTO class_roles (roleId, classId) VALUES (?, ?)", [roleId, classroom.id]);
            }
        }

        await run(database, "DROP TABLE IF EXISTS legacy_permissions");
    });
}

module.exports = { run: runMigration };
