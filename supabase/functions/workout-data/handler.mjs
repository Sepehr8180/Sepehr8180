const database = "projects/workouttracker-bee8d/databases/(default)";
const firestore = "https://firestore.googleapis.com/v1/" + database + "/documents";
const oauthUrl = "https://oauth2.googleapis.com/token";
const collections = ["daily_logs", "totals"];

class ServiceError extends Error {
  constructor(service, status, code) {
    super(service + " request failed (" + status + ")");
    this.code = code;
  }
}

async function requestJson(url, { method = "GET", headers = {}, body, form } = {}) {
  const options = { method, headers, signal: AbortSignal.timeout(20000) };
  if (body !== undefined) {
    options.headers = { ...headers, "Content-Type": "application/json" };
    options.body = JSON.stringify(body);
  } else if (form) {
    options.body = form;
  }
  const res = await fetch(url, options);
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    throw new ServiceError(new URL(url).host, res.status, data?.code);
  }
  return data;
}

// The workout app stores plain maps, arrays, strings, numbers, booleans and null.
function decodeValue(value) {
  if ("nullValue" in value) return null;
  if ("booleanValue" in value) return value.booleanValue;
  if ("stringValue" in value) return value.stringValue;
  if ("integerValue" in value && Number.isSafeInteger(Number(value.integerValue))) {
    return Number(value.integerValue);
  }
  if ("doubleValue" in value && Number.isFinite(value.doubleValue)) return value.doubleValue;
  if ("mapValue" in value) return decodeFields(value.mapValue.fields ?? {});
  if ("arrayValue" in value) return (value.arrayValue.values ?? []).map(decodeValue);
  throw new Error("Unsupported Firestore value. Migration stopped before writing.");
}

function decodeFields(fields) {
  return Object.fromEntries(Object.entries(fields).map(([name, value]) => [name, decodeValue(value)]));
}

function encodeValue(value) {
  if (value === null) return { nullValue: null };
  if (Array.isArray(value)) return { arrayValue: { values: value.map(encodeValue) } };
  if (typeof value === "object") return { mapValue: { fields: encodeFields(value) } };
  if (typeof value === "boolean") return { booleanValue: value };
  if (typeof value === "string") return { stringValue: value };
  if (Number.isSafeInteger(value)) return { integerValue: String(value) };
  if (Number.isFinite(value)) return { doubleValue: value };
  throw new Error("Unsupported Supabase value. Backup stopped.");
}

function encodeFields(data) {
  return Object.fromEntries(Object.entries(data).map(([name, value]) => [name, encodeValue(value)]));
}

function base64url(bytes) {
  return btoa(String.fromCharCode(...bytes)).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}

async function firebaseHeaders(env) {
  const secret = env.get("WORKOUT_FIREBASE_SERVICE_ACCOUNT");
  if (!secret) throw new Error("Firebase server credentials are not configured");
  const account = JSON.parse(secret);
  const now = Math.floor(Date.now() / 1000);
  const encoder = new TextEncoder();
  const claims = {
    iss: account.client_email,
    scope: "https://www.googleapis.com/auth/datastore",
    aud: oauthUrl,
    iat: now,
    exp: now + 600,
  };
  const unsigned = [ { alg: "RS256", typ: "JWT" }, claims ]
    .map((part) => base64url(encoder.encode(JSON.stringify(part))))
    .join(".");
  const pem = account.private_key.replace(/-----[^-]+-----|\s/g, "");
  const key = await crypto.subtle.importKey(
    "pkcs8", Uint8Array.from(atob(pem), (char) => char.charCodeAt(0)),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"],
  );
  const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, encoder.encode(unsigned));
  const token = await requestJson(oauthUrl, {
    method: "POST",
    form: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: unsigned + "." + base64url(new Uint8Array(signature)),
    }),
  });
  return { Authorization: "Bearer " + token.access_token };
}

async function importFirestore(headers) {
  const { transaction } = await requestJson(firestore + ":beginTransaction", {
    method: "POST", headers, body: { options: { readOnly: {} } },
  });
  try {
    const snapshot = {};
    for (const collection of collections) {
      const records = [];
      let pageToken;
      do {
        const url = new URL(firestore + "/" + collection);
        url.searchParams.set("pageSize", "200");
        url.searchParams.set("transaction", transaction);
        if (pageToken) url.searchParams.set("pageToken", pageToken);
        const page = await requestJson(url, { headers });
        for (const doc of page.documents ?? []) {
          const id = doc.name.split("/").at(-1);
          records.push([id, decodeFields(doc.fields ?? {})]);
        }
        pageToken = page.nextPageToken;
      } while (pageToken);
      snapshot[collection] = Object.fromEntries(records);
      if (records.length !== Object.keys(snapshot[collection]).length) {
        throw new Error("Firestore returned duplicate document IDs");
      }
    }
    return snapshot;
  } finally {
    await requestJson(firestore + ":rollback", {
      method: "POST", headers, body: { transaction },
    }).catch(() => {});
  }
}

async function backupFirestore(headers, snapshot) {
  const id = crypto.randomUUID();
  const root = database + "/documents/supabase_backups/" + id;
  const createdAt = new Date().toISOString();
  const counts = documentCounts(snapshot);
  const encoder = new TextEncoder();
  let writes = [];
  let bytes = 0;
  async function commit() {
    if (!writes.length) return;
    const result = await requestJson(firestore + ":commit", {
      method: "POST", headers, body: { writes },
    });
    if (result.writeResults?.length !== writes.length) {
      throw new Error("Firestore did not acknowledge every backup write");
    }
    writes = [];
    bytes = 0;
  }
  async function add(name, fields) {
    const write = { update: { name, fields }, currentDocument: { exists: false } };
    const size = encoder.encode(JSON.stringify(write)).length;
    if (writes.length >= 100 || bytes + size > 7_000_000) await commit();
    writes.push(write);
    bytes += size;
  }

  for (const collection of collections) {
    for (const [id, data] of Object.entries(snapshot[collection])) {
      await add(root + "/" + collection + "/" + id, encodeFields(data));
    }
  }
  await commit();
  // Publishing the manifest last makes a partially written run ineligible for restore.
  for (const collection of collections) {
    const expected = snapshot[collection];
    let verified = 0;
    let pageToken;
    do {
      const url = new URL(firestore + "/supabase_backups/" + id + "/" + collection);
      if (pageToken) url.searchParams.set("pageToken", pageToken);
      const page = await requestJson(url, { headers });
      for (const doc of page.documents ?? []) {
        const name = doc.name.split("/").at(-1);
        if (!Object.hasOwn(expected, name) || canonical(decodeFields(doc.fields ?? {})) !== canonical(expected[name])) {
          throw new Error("Backup content verification failed");
        }
        verified++;
      }
      pageToken = page.nextPageToken;
    } while (pageToken);
    if (verified !== counts[collection]) throw new Error("Backup count verification failed");
  }
  await add(root, {
    source: { stringValue: "supabase" },
    createdAt: { timestampValue: createdAt },
    counts: encodeValue(counts),
    version: { integerValue: "1" },
  });
  await commit();
  return { id, createdAt, counts };
}

function canonical(value) {
  return JSON.stringify(value, (_, item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return item;
    return Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]]));
  });
}

function documentCounts(snapshot) {
  return Object.fromEntries(collections.map((name) => [name, Object.keys(snapshot[name]).length]));
}

export function createHandler(env) {
  const cors = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "Content-Type, X-Workout-Key",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Cache-Control": "no-store",
  };
  const reply = (data, status = 200) => Response.json(data, { status, headers: cors });
  const supabaseUrl = env.get("SUPABASE_URL");
  const serviceKey = env.get("SUPABASE_SERVICE_ROLE_KEY");
  const rpc = (name, body = {}) => requestJson(supabaseUrl + "/rest/v1/rpc/workout_" + name, {
    method: "POST", headers: { apikey: serviceKey, Authorization: "Bearer " + serviceKey }, body,
  });

  return async (req) => {
    if (req.method === "OPTIONS") return new Response(null, { headers: cors });
    if (req.method !== "POST") return reply({ error: "method" }, 405);
    const key = req.headers.get("X-Workout-Key");
    if (!key || !/^[0-9a-f]{64}$/.test(key)) return reply({ error: "access" }, 401);
    let action;
    try {
      if (!await rpc("access", { p_key: key })) return reply({ error: "access" }, 401);
      const payload = await req.json();
      action = payload.action;
      if (action === "snapshot") return reply(await rpc("snapshot"));
      if (action === "save") {
        await rpc("save_day", {
          p_day: payload.day,
          p_data: payload.data,
          p_prs: payload.prs,
          p_expected_logs: payload.expectedLogs,
        });
        return reply({ ok: true });
      }
      if (action === "import" || action === "backup") {
        const snapshot = await rpc("snapshot");
        if (action === "import" && snapshot.state) {
          return reply({ state: snapshot.state, alreadyImported: true, counts: documentCounts(snapshot) });
        }
        if (action === "backup" && !snapshot.state) return reply({ error: "migration_required" }, 409);
        if (!env.get("WORKOUT_FIREBASE_SERVICE_ACCOUNT")) return reply({ error: "firebase_setup" }, 503);
        const headers = await firebaseHeaders(env);
        if (action === "backup") return reply(await backupFirestore(headers, snapshot));
        const source = await importFirestore(headers);
        const imported = await rpc("import", { p_snapshot: source });
        return reply({ state: imported.state, counts: documentCounts(imported) });
      }
      return reply({ error: "unknown_action" }, 400);
    } catch (err) {
      if (action === "save" && err.code === "40001") return reply({ error: "conflict" }, 409);
      console.error(action ?? "request", err instanceof ServiceError ? err.message : "Unexpected error");
      return reply({ error: "operation_failed" }, 502);
    }
  };
}

