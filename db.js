const { Pool } = require('pg');

const connectionString = process.env.DATABASE_URL;
if (!connectionString) {
    console.warn('Warning: DATABASE_URL is not set.');
}

const useSsl =
    process.env.PGSSLMODE === 'require' ||
    (connectionString && !connectionString.includes('localhost') && !connectionString.includes('127.0.0.1'));

const pool = new Pool({
    connectionString,
    ssl: useSsl ? { rejectUnauthorized: false } : false
});

async function initDb() {
    await pool.query(`
        CREATE TABLE IF NOT EXISTS app_state (
            id SMALLINT PRIMARY KEY DEFAULT 1,
            current_patient_id TEXT
        );

        INSERT INTO app_state (id, current_patient_id)
        VALUES (1, NULL)
        ON CONFLICT (id) DO NOTHING;

        CREATE TABLE IF NOT EXISTS patients (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            phone TEXT NOT NULL,
            payment_status TEXT NOT NULL DEFAULT 'pending',
            payload JSONB NOT NULL,
            updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );

        CREATE TABLE IF NOT EXISTS messages (
            id TEXT PRIMARY KEY,
            patient_id TEXT NOT NULL REFERENCES patients(id) ON DELETE CASCADE,
            sender TEXT NOT NULL,
            message_text TEXT NOT NULL,
            sent_time TEXT NOT NULL,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
    `);
}

async function loadFullState() {
    const stateRes = await pool.query('SELECT current_patient_id FROM app_state WHERE id = 1');
    const patientsRes = await pool.query('SELECT id, payload FROM patients ORDER BY updated_at ASC');
    const messagesRes = await pool.query(
        'SELECT id, patient_id, sender, message_text, sent_time FROM messages ORDER BY created_at ASC'
    );

    const patients = {};
    const chats = {};

    for (const row of patientsRes.rows) {
        patients[row.id] = row.payload;
        chats[row.id] = [];
    }

    for (const msg of messagesRes.rows) {
        if (!chats[msg.patient_id]) {
            chats[msg.patient_id] = [];
        }
        chats[msg.patient_id].push({
            id: msg.id,
            sender: msg.sender,
            text: msg.message_text,
            time: msg.sent_time
        });
    }

    return {
        currentPatientId: (stateRes.rows[0] && stateRes.rows[0].current_patient_id) || null,
        patients,
        chats
    };
}

async function saveFullState(nextState) {
    const client = await pool.connect();
    try {
        await client.query('BEGIN');

        const currentPatientId = nextState.currentPatientId || null;
        await client.query(
            `
            INSERT INTO app_state (id, current_patient_id)
            VALUES (1, $1)
            ON CONFLICT (id) DO UPDATE SET current_patient_id = EXCLUDED.current_patient_id
            `,
            [currentPatientId]
        );

        const patientsObj = nextState.patients || {};
        for (const [patientId, patientData] of Object.entries(patientsObj)) {
            if (!patientId || !patientData) continue;
            const normalized = { ...patientData, id: patientId };
            await client.query(
                `
                INSERT INTO patients (id, name, phone, payment_status, payload, updated_at)
                VALUES ($1, $2, $3, $4, $5::jsonb, NOW())
                ON CONFLICT (id) DO UPDATE SET
                    name = EXCLUDED.name,
                    phone = EXCLUDED.phone,
                    payment_status = EXCLUDED.payment_status,
                    payload = EXCLUDED.payload,
                    updated_at = NOW()
                `,
                [
                    patientId,
                    normalized.name || 'Patient',
                    normalized.phone || '',
                    normalized.paymentStatus || 'pending',
                    JSON.stringify(normalized)
                ]
            );
        }

        const chatsObj = nextState.chats || {};
        for (const [patientId, msgList] of Object.entries(chatsObj)) {
            if (!Array.isArray(msgList)) continue;
            const existsRes = await client.query('SELECT 1 FROM patients WHERE id = $1', [patientId]);
            if (existsRes.rowCount === 0) continue;

            for (let i = 0; i < msgList.length; i++) {
                const m = msgList[i];
                if (!m || !m.text) continue;
                const msgId = m.id || `${patientId}_${i}_${m.time || ''}_${m.sender || 'msg'}`;
                await client.query(
                    `
                    INSERT INTO messages (id, patient_id, sender, message_text, sent_time)
                    VALUES ($1, $2, $3, $4, $5)
                    ON CONFLICT (id) DO NOTHING
                    `,
                    [
                        String(msgId),
                        patientId,
                        m.sender || 'patient',
                        String(m.text),
                        String(m.time || '')
                    ]
                );
            }
        }

        await client.query('COMMIT');
        return await loadFullState();
    } catch (err) {
        await client.query('ROLLBACK');
        throw err;
    } finally {
        client.release();
    }
}

async function appendChatMessage(patientId, message) {
    const msgId = message.id || `${patientId}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    await pool.query(
        `
        INSERT INTO messages (id, patient_id, sender, message_text, sent_time)
        VALUES ($1, $2, $3, $4, $5)
        ON CONFLICT (id) DO NOTHING
        `,
        [
            String(msgId),
            patientId,
            message.sender || 'patient',
            String(message.text || ''),
            String(message.time || '')
        ]
    );
    return await loadFullState();
}

module.exports = {
    pool,
    initDb,
    loadFullState,
    saveFullState,
    appendChatMessage
};