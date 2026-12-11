"use strict";

const noticeVersion = 1;
const consentHeader = "X-Speakside-AI-Consent";
const scopes = Object.freeze([
  "homeAnalyze",
  "decisionChat",
  "decisionWebSearch",
  "voiceRealtime",
  "voiceWebSearch",
]);
const maxRevision = 2_147_483_647;

class ProviderConsentRequired extends Error {
  constructor(scope) {
    super("AI provider consent required");
    this.scope = scope;
  }
}

class ProviderConsentUnavailable extends Error {
  constructor(cause) {
    super("AI provider consent service unavailable", { cause });
  }
}

function validRevision(value) {
  return Number.isInteger(value) && value >= 0 && value <= maxRevision;
}

function readWitness(req) {
  const raw = req.get(consentHeader);
  const witness = Object.create(null);
  if (typeof raw !== "string" || raw.length > 512) return witness;

  try {
    const candidate = JSON.parse(raw);
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
      return witness;
    }
    for (const scope of scopes) {
      const revision = candidate[scope];
      if (validRevision(revision) && revision > 0) witness[scope] = revision;
    }
  } catch {
    // Invalid evidence gives no permission to transmit.
  }
  return witness;
}

async function initializeProviderConsent(pool) {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS ai_provider_consents (
      project_id TEXT NOT NULL,
      uid TEXT NOT NULL,
      scope TEXT NOT NULL,
      notice_version INTEGER NOT NULL CHECK (notice_version > 0),
      granted BOOLEAN NOT NULL,
      revision INTEGER NOT NULL CHECK (revision > 0),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (project_id, uid, scope),
      CHECK (length(project_id) BETWEEN 1 AND 128),
      CHECK (length(uid) BETWEEN 1 AND 128)
    )
  `);
}

async function readScopes(db, projectId, uid, requested = scopes, lock = false) {
  const result = await db.query(`
    SELECT scope, notice_version, granted, revision
    FROM ai_provider_consents
    WHERE project_id = $1 AND uid = $2 AND scope = ANY($3::text[])
    ORDER BY scope
    ${lock ? "FOR SHARE" : ""}
  `, [projectId, uid, requested]).catch((error) => {
    throw new ProviderConsentUnavailable(error);
  });
  const states = Object.fromEntries(requested.map((scope) => [
    scope, { granted: false, revision: 0 },
  ]));
  for (const row of result.rows) {
    states[row.scope] = {
      granted: row.granted === true && row.notice_version === noticeVersion,
      revision: row.revision,
    };
  }
  return states;
}

async function readProviderConsent(pool, projectId, uid) {
  return { provider: "openai", noticeVersion, scopes: await readScopes(pool, projectId, uid) };
}

function isConsentChange(body) {
  return body && typeof body === "object" && !Array.isArray(body) &&
    Object.keys(body).length === 4 && scopes.includes(body.scope) &&
    typeof body.granted === "boolean" && body.noticeVersion === noticeVersion &&
    validRevision(body.expectedRevision);
}

async function writeProviderConsent(pool, projectId, uid, body) {
  const { scope, granted, expectedRevision } = body;
  const bindings = [projectId, uid, scope, noticeVersion, granted, expectedRevision];

  const result = expectedRevision === 0
    ? await pool.query(`
        INSERT INTO ai_provider_consents
          (project_id, uid, scope, notice_version, granted, revision)
        SELECT $1, $2, $3, $4, $5, 1
        WHERE $6::integer = 0
        ON CONFLICT (project_id, uid, scope) DO NOTHING
        RETURNING revision
      `, bindings)
    : await pool.query(`
        UPDATE ai_provider_consents
        SET revision = CASE WHEN notice_version = $4 AND granted = $5
          THEN revision ELSE revision + 1 END,
          notice_version = $4, granted = $5, updated_at = NOW()
        WHERE project_id = $1 AND uid = $2 AND scope = $3 AND revision = $6
        RETURNING revision
      `, bindings);
  return result.rows.length === 1;
}

function requireWitness(witness, scope) {
  if (!witness[scope]) throw new ProviderConsentRequired(scope);
}

function hasGrant(states, witness, scope) {
  return states[scope]?.granted && states[scope].revision === witness[scope];
}

async function checkProviderGrant(pool, projectId, uid, witness, scope) {
  requireWitness(witness, scope);
  const states = await readScopes(pool, projectId, uid, [scope]);
  if (!hasGrant(states, witness, scope)) throw new ProviderConsentRequired(scope);
}

async function dispatchProvider(pool, projectId, uid, witness, required, optional, start) {
  for (const scope of required) requireWitness(witness, scope);

  const connection = await pool.connect().catch((error) => {
    throw new ProviderConsentUnavailable(error);
  });
  let launched;
  let admitted;
  try {
    await connection.query("BEGIN");
    const states = await readScopes(
      connection, projectId, uid, [...required, ...optional], true,
    );
    for (const scope of required) {
      if (!hasGrant(states, witness, scope)) throw new ProviderConsentRequired(scope);
    }
    admitted = new Set([...required, ...optional.filter((scope) =>
      hasGrant(states, witness, scope)
    )]);

    // Serialize the invocation with mutations of the existing grant rows.
    // The transaction does not stay open while waiting on the provider.
    launched = Promise.resolve(start(admitted));
    launched.catch(() => {});
    await connection.query("COMMIT");
  } catch (error) {
    await connection.query("ROLLBACK").catch(() => {});
    if (error instanceof ProviderConsentRequired ||
        error instanceof ProviderConsentUnavailable) throw error;
    throw new ProviderConsentUnavailable(error);
  } finally {
    connection.release();
  }

  const result = await launched;
  const live = await readScopes(pool, projectId, uid, [...admitted]);
  for (const scope of admitted) {
    if (!hasGrant(live, witness, scope)) throw new ProviderConsentRequired(scope);
  }
  return result;
}

function sendConsentError(res, error) {
  if (error instanceof ProviderConsentUnavailable) {
    res.set("Cache-Control", "private, no-store").status(503).json({
      error: error.message,
      code: "AI_PROVIDER_CONSENT_UNAVAILABLE",
    });
    return true;
  }
  if (!(error instanceof ProviderConsentRequired)) return false;
  res.set("Cache-Control", "private, no-store").status(403).json({
    error: "AI provider consent required",
    code: "AI_PROVIDER_CONSENT_REQUIRED",
    scope: error.scope,
  });
  return true;
}

module.exports = {
  consentHeader,
  noticeVersion,
  ProviderConsentRequired,
  checkProviderGrant,
  dispatchProvider,
  initializeProviderConsent,
  isConsentChange,
  readProviderConsent,
  readWitness,
  requireWitness,
  sendConsentError,
  writeProviderConsent,
};
