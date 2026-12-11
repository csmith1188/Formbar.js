require("module-alias/register");

const fs = require("fs");
const path = require("path");
const readline = require("readline");
const sqlite3 = require("sqlite3").verbose();

const migrationDirectory = path.join(__dirname, "migrations-v2");
const databasePath = path.join(__dirname, "database.db");

/**
 * @param {sqlite3.Database} database
 * @param {string} sql
 * @param {unknown[]} [params]
 * @returns {Promise<void>}
 */
function run(database, sql, params = []) {
    return new Promise((resolve, reject) => {
        database.run(sql, params, (error) => (error ? reject(error) : resolve()));
    });
}

/**
 * @param {sqlite3.Database} database
 * @returns {Promise<void>}
 */
function close(database) {
    return new Promise((resolve, reject) => {
        database.close((error) => (error ? reject(error) : resolve()));
    });
}

/**
 * Draws a progress bar on the last line of a terminal. While it is up, anything
 * printed with console.log or console.warn goes above the bar instead of through it.
 *
 * @param {NodeJS.WriteStream} [stream]
 * @returns {{ update: (completed: number, total: number, label?: string) => void, stop: () => void }}
 */
function createProgressBar(stream = process.stdout) {
    const originals = { log: console.log, warn: console.warn };
    let line = "";

    /** @returns {void} */
    const erase = () => {
        readline.cursorTo(stream, 0);
        readline.clearLine(stream, 0);
    };

    for (const [method, original] of Object.entries(originals)) {
        console[method] = (...args) => {
            erase();
            original(...args);
            stream.write(line);
        };
    }

    return {
        update(completed, total, label = "") {
            const width = 30;
            const filled = Math.round((completed / total) * width);
            const bar = "█".repeat(filled) + "░".repeat(width - filled);
            const percent = String(Math.round((completed / total) * 100)).padStart(3);
            // A line that wraps cannot be erased, so cut it to the terminal width.
            line = `Migrating [${bar}] ${percent}% (${completed}/${total}) ${label}`.slice(0, (stream.columns || 80) - 1);
            erase();
            stream.write(line);
        },
        stop() {
            Object.assign(console, originals);
            if (line) stream.write("\n");
        },
    };
}

/**
 * Runs every migration step in filename order against an open database. Applied steps skip themselves.
 *
 * @param {sqlite3.Database} database
 * @param {{ log?: (message: string) => void, onProgress?: (completed: number, total: number, file?: string) => void }} [options]
 * @returns {Promise<void>}
 */
async function runMigrations(database, { log = console.log, onProgress = () => {} } = {}) {
    // Migrations rebuild tables by renaming them; SQLite recommends foreign keys off while doing that.
    await run(database, "PRAGMA foreign_keys = OFF");
    const files = fs
        .readdirSync(migrationDirectory)
        .filter((file) => /^\d+_.+\.js$/.test(file) && file !== "00_helpers.js")
        .sort((left, right) => left.localeCompare(right));

    for (const [index, file] of files.entries()) {
        onProgress(index, files.length, file);
        const migration = require(path.join(migrationDirectory, file));
        await migration.run(database);
        log(`Completed migration: ${file}`);
    }
    onProgress(files.length, files.length);
}

/**
 * Backs up database/database.db and runs the v2 migration chain against it,
 * whether it is a fresh init.sql database or an existing v2 database.
 *
 * @returns {Promise<void>}
 */
async function migrate() {
    if (!fs.existsSync(databasePath)) throw new Error(`Database does not exist: ${databasePath}`);

    if (!process.env.SKIP_BACKUP) {
        const backupPath = fs.existsSync(path.join(__dirname, "database.bak"))
            ? path.join(__dirname, `database-${Date.now()}.bak`)
            : path.join(__dirname, "database.bak");
        fs.copyFileSync(databasePath, backupPath);
    }

    const database = new sqlite3.Database(databasePath);
    // Redrawing needs a real terminal; piped output keeps one line per migration.
    const progress = process.stdout.isTTY ? createProgressBar() : null;
    try {
        await runMigrations(database, progress ? { log: () => {}, onProgress: progress.update } : {});
    } finally {
        progress?.stop();
        await close(database);
    }
}

if (require.main === module) {
    migrate().catch((error) => {
        console.error("Database migration failed:", error);
        process.exitCode = 1;
    });
}

module.exports = { migrate, runMigrations };
