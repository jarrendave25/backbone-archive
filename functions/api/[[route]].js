// Backbone — Cloudflare Pages Worker Backend
// Connects to Neon PostgreSQL (icy-cloud-29866491) for the live Employee Directory
// Uses Cloudflare R2 (BACKBONE_BUCKET) to persist KPI state, compliances, and uploaded files

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  'Cache-Control': 'no-store'
};

const STATE_KEY = 'state/backbone-kpi-state.json';

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      ...CORS_HEADERS,
      'Content-Type': 'application/json; charset=utf-8'
    }
  });
}

async function queryNeonDirectory(env, schemaOverride) {
  const connStr = env.DATABASE_URL;
  if (!connStr) {
    throw new Error('DATABASE_URL is not configured in Worker secrets.');
  }
  const schema = (schemaOverride || env.IRIS_DATABASE_SCHEMA || 'iris_live_20261121').replace(/[^a-zA-Z0-9_]/g, '');
  const u = new URL(connStr.replace(/^postgres(?:ql)?:\/\//, 'https://'));
  const endpoint = `https://${u.hostname}/sql`;

  const sql = `
    SELECT u.id, u.employee_id, u.name, u.email, u.position, u.role, u.work_setup, u.leadership_role,
           COALESCE(
             (SELECT lead.name FROM "${schema}".account_members m JOIN "${schema}".users lead ON lead.id = COALESCE(m.manager_id, m.cross_line_manager_id, u.line_manager_id) WHERE m.user_id = u.id AND m.archived_at IS NULL LIMIT 1),
             lead.name
           ) AS supervisor,
           COALESCE(
             (SELECT l.name FROM "${schema}".employee_account_lobs el JOIN "${schema}".account_lobs l ON l.id = el.lob_id WHERE el.employee_id = u.id LIMIT 1),
             (SELECT l.name FROM "${schema}".employee_lobs el JOIN "${schema}".lines_of_business l ON l.id = el.lob_id WHERE el.employee_id = u.id LIMIT 1)
           ) AS lob,
           (SELECT a.name FROM "${schema}".account_members m JOIN "${schema}".accounts a ON a.id = m.account_id WHERE m.user_id = u.id AND m.archived_at IS NULL LIMIT 1) AS account,
           (SELECT p.name FROM "${schema}".account_members m JOIN "${schema}".projects p ON p.id = m.project_id WHERE m.user_id = u.id AND m.archived_at IS NULL LIMIT 1) AS project,
           COALESCE((SELECT h.status FROM "${schema}".employment_status_history h WHERE h.employee_id = u.id ORDER BY h.effective_day DESC LIMIT 1), 'active') AS employment_status
    FROM "${schema}".users u
    LEFT JOIN "${schema}".users lead ON lead.id = u.line_manager_id
    WHERE u.archived_at IS NULL
    ORDER BY u.name ASC
  `;

  const res = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Neon-Connection-String': connStr
    },
    body: JSON.stringify({ query: sql })
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Neon HTTP SQL failed (${res.status}): ${errText}`);
  }

  const data = await res.json();
  return {
    projectId: env.NEON_PROJECT_ID || 'icy-cloud-29866491',
    schema,
    rows: data.rows || [],
    syncedAt: new Date().toISOString()
  };
}

export async function onRequest(context) {
  const { request, env } = context;
  const url = new URL(request.url);

  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }

  try {
    // 1. Health & Backend Architecture Status
    if (url.pathname === '/api/health') {
      return jsonResponse({
        app: 'backbone',
        status: 'ok',
        worker: true,
        r2Bound: Boolean(env.BACKBONE_BUCKET),
        neonConfigured: Boolean(env.DATABASE_URL),
        neonProjectId: env.NEON_PROJECT_ID || 'icy-cloud-29866491',
        schema: env.IRIS_DATABASE_SCHEMA || 'iris_live_20261121'
      });
    }

    // 2. Live Neon PostgreSQL Employee Directory Endpoint
    if (url.pathname === '/api/directory' && request.method === 'GET') {
      const schema = url.searchParams.get('schema');
      const result = await queryNeonDirectory(env, schema);
      return jsonResponse(result);
    }

    // 3. KPI State Persistence in Cloudflare R2 (GET & POST)
    if (url.pathname === '/api/state') {
      if (!env.BACKBONE_BUCKET) {
        return jsonResponse({ error: 'R2 bucket binding BACKBONE_BUCKET is not available.' }, 503);
      }

      if (request.method === 'GET') {
        const obj = await env.BACKBONE_BUCKET.get(STATE_KEY);
        if (!obj) {
          return jsonResponse({ exists: false, state: null });
        }
        const savedState = await obj.json();
        return jsonResponse({
          exists: true,
          updatedAt: obj.uploaded?.toISOString() || new Date().toISOString(),
          state: savedState
        });
      }

      if (request.method === 'POST' || request.method === 'PUT') {
        const body = await request.json();
        await env.BACKBONE_BUCKET.put(STATE_KEY, JSON.stringify(body), {
          httpMetadata: { contentType: 'application/json' }
        });
        return jsonResponse({
          saved: true,
          key: STATE_KEY,
          updatedAt: new Date().toISOString()
        });
      }
    }

    // 4. Cloudflare R2 File Storage Endpoints (List, Upload, Download, Delete)
    if (url.pathname === '/api/files') {
      if (!env.BACKBONE_BUCKET) {
        return jsonResponse({ error: 'R2 bucket binding BACKBONE_BUCKET is not available.' }, 503);
      }

      // List all uploaded compliance & KPI files in R2
      if (request.method === 'GET') {
        const downloadKey = url.searchParams.get('key');
        if (downloadKey) {
          const object = await env.BACKBONE_BUCKET.get(downloadKey);
          if (!object) {
            return jsonResponse({ error: 'File not found in R2 bucket.' }, 404);
          }
          const headers = new Headers(CORS_HEADERS);
          object.writeHttpMetadata(headers);
          headers.set('etag', object.httpEtag);
          const fileName = object.customMetadata?.originalName || downloadKey.split('/').pop();
          headers.set('Content-Disposition', `attachment; filename="${fileName}"`);
          return new Response(object.body, { headers });
        }

        const listed = await env.BACKBONE_BUCKET.list({ prefix: 'uploads/' });
        const files = listed.objects.map(obj => ({
          key: obj.key,
          name: obj.customMetadata?.originalName || obj.key.replace(/^uploads\/\d+-/, ''),
          category: obj.customMetadata?.category || 'KPI Data Import',
          entity: obj.customMetadata?.entity || 'All Roles',
          metricCode: obj.customMetadata?.metricCode || 'ALL',
          recordsInfo: obj.customMetadata?.recordsInfo || '',
          sizeBytes: obj.size,
          uploadedAt: obj.uploaded?.toISOString() || new Date().toISOString()
        }));
        return jsonResponse({ files });
      }

      // Upload a new file to Cloudflare R2
      if (request.method === 'POST') {
        const contentType = request.headers.get('content-type') || '';
        let fileName = 'upload.dat';
        let fileMime = 'application/octet-stream';
        let category = 'KPI Data Import';
        let entity = 'All Operations Roles';
        let metricCode = 'ALL';
        let recordsInfo = '';
        let fileBuffer;

        if (contentType.includes('multipart/form-data')) {
          const formData = await request.formData();
          const file = formData.get('file');
          if (!file || typeof file === 'string') {
            return jsonResponse({ error: 'No file provided in form data.' }, 400);
          }
          fileName = file.name || fileName;
          fileMime = file.type || fileMime;
          category = formData.get('category') || category;
          entity = formData.get('entity') || entity;
          metricCode = formData.get('metricCode') || metricCode;
          recordsInfo = formData.get('recordsInfo') || '';
          fileBuffer = await file.arrayBuffer();
        } else {
          const payload = await request.json();
          fileName = payload.name || fileName;
          fileMime = payload.mimeType || 'text/csv';
          category = payload.category || category;
          entity = payload.entity || entity;
          metricCode = payload.metricCode || metricCode;
          recordsInfo = payload.recordsInfo || '';
          const rawText = payload.content || '';
          fileBuffer = new TextEncoder().encode(rawText);
        }

        const safeName = fileName.replace(/[^a-zA-Z0-9._-]/g, '_');
        const key = `uploads/${Date.now()}-${safeName}`;

        await env.BACKBONE_BUCKET.put(key, fileBuffer, {
          httpMetadata: { contentType: fileMime },
          customMetadata: {
            originalName: fileName,
            category,
            entity,
            metricCode,
            recordsInfo
          }
        });

        return jsonResponse({
          uploaded: true,
          key,
          name: fileName,
          category,
          entity,
          metricCode,
          recordsInfo,
          sizeBytes: fileBuffer.byteLength,
          uploadedAt: new Date().toISOString()
        });
      }

      // Delete a file from Cloudflare R2
      if (request.method === 'DELETE') {
        const key = url.searchParams.get('key');
        if (!key) return jsonResponse({ error: 'Missing R2 object key.' }, 400);
        await env.BACKBONE_BUCKET.delete(key);
        return jsonResponse({ deleted: true, key });
      }
    }

    return jsonResponse({ error: `Unknown API route: ${url.pathname}` }, 404);
  } catch (err) {
    return jsonResponse({ error: err.message || 'Internal Worker Error' }, 500);
  }
}
