const { addMissingColumns, all, columns, rebuild, runStep, tableExists } = require("./00_helpers");

/**
 * poll_history columns added by the old migration chain or by v3 that a database may still be missing.
 * @type {Array<[string, string]>}
 */
const POLL_HISTORY_COLUMNS = [
    ["auto_end_timer", "INTEGER"],
    ["auto_end_threshold", "INTEGER"],
    ["blind_until_ended", "INTEGER NOT NULL DEFAULT 0 CHECK (blind_until_ended IN (0, 1))"],
    ["promptMD", "TEXT"],
    ["promptHTML", "TEXT"],
];

/**
 * Parses a legacy button response into a list of selected answers.
 *
 * @param {unknown} buttonResponse
 * @returns {string[]}
 */
function parseButtonAnswers(buttonResponse) {
    if (buttonResponse == null || buttonResponse === "") return [];
    try {
        const parsed = JSON.parse(String(buttonResponse));
        if (Array.isArray(parsed)) return parsed.map(String);
        if (typeof parsed === "string") return [parsed];
        return [];
    } catch {
        return [String(buttonResponse)];
    }
}

/**
 * Normalizes poll options so each has a stable `id` (its index) and an `isCorrect` flag.
 *
 * @param {unknown} responses
 * @returns {Array<Record<string, unknown>>}
 */
function normalizePollResponses(responses) {
    if (!responses || typeof responses !== "object") return [];
    const list = Array.isArray(responses) ? responses : Object.values(responses);
    return list.map((response, index) => {
        const normalized = response && typeof response === "object" ? { ...response } : { answer: response };
        normalized.id = normalized.id ?? index;
        normalized.isCorrect = Boolean(normalized.isCorrect ?? normalized.correct);
        delete normalized.correct;
        return normalized;
    });
}

/**
 * Splits the legacy poll_history `data` JSON blob into the v3 columns.
 *
 * @param {import("sqlite3").Database} database
 * @returns {Promise<void>}
 */
async function convertLegacyPollHistory(database) {
    const history = await all(database, "SELECT id, class, data, date FROM poll_history");
    const historyRows = history.map((row) => {
        let data = {};
        try {
            data = JSON.parse(row.data || "{}");
        } catch {
            data = {};
        }
        const responses = normalizePollResponses(data.responses);
        const createdAt = Date.parse(`${row.date || ""}T00:00:00.000Z`);
        return [
            row.id,
            row.class,
            data.prompt || null,
            responses.length ? JSON.stringify(responses) : null,
            data.allowMultipleResponses ? 1 : 0,
            data.blind ? 1 : 0,
            data.allowTextResponses ? 1 : 0,
            Number.isNaN(createdAt) ? 0 : createdAt,
        ];
    });
    await rebuild(
        database,
        "poll_history",
        `CREATE TABLE poll_history__migration (
            id INTEGER NOT NULL UNIQUE,
            class INTEGER NOT NULL,
            prompt TEXT,
            responses TEXT,
            allowMultipleResponses INTEGER NOT NULL DEFAULT 0,
            blind INTEGER NOT NULL DEFAULT 0,
            allowTextResponses INTEGER NOT NULL DEFAULT 0,
            createdAt INTEGER NOT NULL,
            auto_end_timer INTEGER,
            auto_end_threshold INTEGER,
            blind_until_ended INTEGER NOT NULL DEFAULT 0 CHECK (blind_until_ended IN (0, 1)),
            promptMD TEXT,
            promptHTML TEXT,
            PRIMARY KEY (id AUTOINCREMENT)
        )`,
        "INSERT INTO poll_history__migration (id, class, prompt, responses, allowMultipleResponses, blind, allowTextResponses, createdAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        historyRows
    );
}

/**
 * Converts legacy poll_answers rows (no key, no responseIds) into one v3 row per student and poll.
 *
 * @param {import("sqlite3").Database} database
 * @returns {Promise<void>}
 */
async function convertLegacyPollAnswers(database) {
    const pollsById = new Map();
    for (const poll of await all(database, "SELECT id, class, responses FROM poll_history")) {
        let responses = [];
        try {
            responses = normalizePollResponses(JSON.parse(poll.responses || "[]"));
        } catch {
            responses = [];
        }
        pollsById.set(poll.id, { classId: poll.class, responses });
    }

    // A student can have several rows for one poll; merge them into one row.
    const answerColumns = await columns(database, "poll_answers");
    const optional = (column) => (answerColumns.includes(column) ? column : `NULL AS ${column}`);
    const answers = await all(
        database,
        `SELECT pollId, userId, buttonResponse, textResponse, ${optional("classId")}, ${optional("createdAt")}
         FROM poll_answers ORDER BY rowid`
    );
    const merged = new Map();
    for (const row of answers) {
        const key = `${row.userId}:${row.pollId}`;
        if (!merged.has(key)) {
            merged.set(key, { pollId: row.pollId, userId: row.userId, classId: row.classId, createdAt: row.createdAt, buttons: [], texts: [] });
        }
        const entry = merged.get(key);
        entry.classId ??= row.classId;
        entry.createdAt ??= row.createdAt;
        for (const answer of parseButtonAnswers(row.buttonResponse)) {
            if (!entry.buttons.includes(answer)) entry.buttons.push(answer);
        }
        if (row.textResponse && !entry.texts.includes(row.textResponse)) entry.texts.push(row.textResponse);
    }

    const answerRows = [...merged.values()].map((entry) => {
        const poll = pollsById.get(entry.pollId);
        const idsByAnswer = new Map((poll?.responses || []).map((response) => [String(response.answer), response.id]));
        const responseIds = entry.buttons.filter((answer) => idsByAnswer.has(answer)).map((answer) => idsByAnswer.get(answer));
        return [
            entry.pollId,
            entry.classId ?? poll?.classId ?? 0,
            entry.userId,
            JSON.stringify(responseIds),
            // poll-service always stores button responses as a JSON array.
            entry.buttons.length ? JSON.stringify(entry.buttons) : null,
            entry.texts.length ? entry.texts.join("\n") : null,
            entry.createdAt,
        ];
    });
    await rebuild(
        database,
        "poll_answers",
        `CREATE TABLE poll_answers__migration (
            pollId INTEGER NOT NULL,
            classId INTEGER NOT NULL,
            userId INTEGER NOT NULL,
            responseIds TEXT,
            buttonResponse TEXT,
            textResponse TEXT,
            createdAt INTEGER,
            PRIMARY KEY (userId, pollId)
        )`,
        "INSERT INTO poll_answers__migration (pollId, classId, userId, responseIds, buttonResponse, textResponse, createdAt) VALUES (?, ?, ?, ?, ?, ?, ?)",
        answerRows
    );
}

/**
 * Converts legacy poll and transaction representations.
 *
 * @param {import("sqlite3").Database} database
 * @returns {Promise<void>}
 */
async function runMigration(database) {
    await runStep(database, "03_polls_and_transactions", async () => {
        const customPollColumns = await columns(database, "custom_polls");
        const promptMD = customPollColumns.includes("promptMD") ? "promptMD" : "prompt";
        const promptHTML = customPollColumns.includes("promptHTML") ? "promptHTML" : "prompt";
        const allowVoteChanges = customPollColumns.includes("allowVoteChanges") ? "allowVoteChanges" : "1";
        const allowMultipleResponses = customPollColumns.includes("allowMultipleResponses") ? "allowMultipleResponses" : "0";
        await rebuild(
            database,
            "custom_polls",
            `CREATE TABLE custom_polls__migration (
                id INTEGER NOT NULL UNIQUE,
                owner TEXT,
                name TEXT,
                prompt TEXT,
                promptMD TEXT,
                promptHTML TEXT,
                answers TEXT NOT NULL,
                textRes INTEGER NOT NULL DEFAULT 0 CHECK (textRes IN (0, 1)),
                blind INTEGER NOT NULL DEFAULT 0 CHECK (blind IN (0, 1)),
                allowVoteChanges INTEGER NOT NULL DEFAULT 1 CHECK (allowVoteChanges IN (0, 1)),
                allowMultipleResponses INTEGER NOT NULL DEFAULT 0 CHECK (allowMultipleResponses IN (0, 1)),
                weight INTEGER NOT NULL DEFAULT 1,
                public INTEGER NOT NULL DEFAULT 0 CHECK (public IN (0, 1)),
                PRIMARY KEY (id AUTOINCREMENT)
            )`,
            `INSERT INTO custom_polls__migration
                (id, owner, name, prompt, promptMD, promptHTML, answers, textRes, blind,
                 allowVoteChanges, allowMultipleResponses, weight, public)
             SELECT id, owner, name, prompt, ${promptMD}, ${promptHTML}, answers, textRes, blind,
                    ${allowVoteChanges}, ${allowMultipleResponses}, weight, public
             FROM custom_polls__migration_source`
        );

        // Databases built by the old migration chain already have the v3 poll layout; keep their rows as they are.
        if ((await columns(database, "poll_history")).includes("data")) await convertLegacyPollHistory(database);
        await addMissingColumns(database, "poll_history", POLL_HISTORY_COLUMNS);
        if (!(await columns(database, "poll_answers")).includes("responseIds")) await convertLegacyPollAnswers(database);

        // Transactions are normalized here and moved into exchanges by 05_00_consolidate_exchanges.
        // Skip databases that already moved them, or that already use the account-based columns.
        const transactionColumns = (await tableExists(database, "transactions")) ? await columns(database, "transactions") : [];
        if (transactionColumns.length && !transactionColumns.includes("from_type")) {
            const transactions = await all(
                database,
                transactionColumns.includes("from_user")
                    ? "SELECT from_user, to_user, pool, amount, reason, date FROM transactions"
                    : 'SELECT "from" AS from_user, "to" AS to_user, NULL AS pool, digipogs AS amount, reason, date FROM transactions'
            );
            await rebuild(
                database,
                "transactions",
                `CREATE TABLE transactions__migration (
                    from_id INTEGER NOT NULL,
                    to_id INTEGER NOT NULL,
                    from_type TEXT NOT NULL,
                    to_type TEXT NOT NULL,
                    amount INTEGER NOT NULL,
                    reason TEXT NOT NULL DEFAULT 'None',
                    date TEXT NOT NULL
                )`,
                "INSERT INTO transactions__migration (from_id, to_id, from_type, to_type, amount, reason, date) VALUES (?, ?, ?, ?, ?, ?, ?)",
                transactions.map((row) => {
                    const fromUser = row.from_user || 0;
                    const toUser = row.to_user || 0;
                    const pool = row.pool || 0;
                    if (!fromUser && pool) return [pool, toUser, "pool", "user", row.amount, row.reason, row.date];
                    if (!toUser && pool) return [fromUser, pool, "user", "pool", row.amount, row.reason, row.date];
                    return [fromUser, toUser, "user", "user", row.amount, row.reason, row.date];
                })
            );
        }
    });
}

module.exports = { run: runMigration };
