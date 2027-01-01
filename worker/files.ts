import { buildCaseEvidencePath, sanitizeCaseEvidenceDownloadName } from "../lib/case-evidence";
import { json, type Env } from "./index";

export function validatePath(owner: string, values: Record<string, unknown>) {
  const path = String(values.storage_path);
  const name = path.split("/")[2]?.split(".")[0];
  if (
    !name ||
    name.length > 128 ||
    path !== buildCaseEvidencePath(owner, String(values.case_id), String(values.mime_type), () => name)
  )
    throw Error();
}

// R2 writes are create-only. Retrying a committed upload cannot replace evidence.
async function attach(env: Env, owner: string, path: string) {
  const result = await env.DB.prepare(
    `INSERT OR IGNORE INTO case_evidence
    (id,user_id,case_id,storage_path,original_name,mime_type,size_bytes)
    SELECT ?,user_id,case_id,storage_path,original_name,mime_type,size_bytes
    FROM case_evidence_upload_jobs WHERE storage_path=? AND user_id=?`,
  )
    .bind(crypto.randomUUID(), path, owner)
    .run();
  return result.meta.changes > 0;
}

export async function reconcile(env: Env, owner: string, id: string) {
  if (!env.EVIDENCE) return false;
  const jobs = await env.DB.prepare(
    "SELECT storage_path,lease_until FROM case_evidence_upload_jobs WHERE case_id=? AND user_id=? LIMIT 25",
  )
    .bind(id, owner)
    .all<{ storage_path: string; lease_until: number }>();
  let changed = false;
  for (const job of jobs.results) {
    if (await env.EVIDENCE.head(job.storage_path)) {
      if (await attach(env, owner, job.storage_path)) changed = true;
    } else if (job.lease_until * 1000 < Date.now()) {
      await env.DB.prepare(
        "DELETE FROM case_evidence_upload_jobs WHERE storage_path=? AND user_id=? AND lease_until<=unixepoch()",
      )
        .bind(job.storage_path, owner)
        .run();
    }
  }
  return changed;
}

async function cleanupPaths(env: Env, owner: string, id: string) {
  const job = await env.DB.prepare(
    "SELECT storage_paths FROM case_evidence_cleanup_jobs WHERE user_id=? AND case_id=? AND ready_at<=unixepoch()",
  )
    .bind(owner, id)
    .first<{ storage_paths: string }>();
  if (!job) throw Error();
  return JSON.parse(job.storage_paths) as string[];
}

export async function finishCleanup(env: Env, owner: string, id: string) {
  const paths = await cleanupPaths(env, owner, id);
  // Never trust a browser acknowledgement to retire an unfinished job.
  if (paths.length) {
    if (!env.EVIDENCE) throw Error("File cleanup requires storage");
    for (let i = 0; i < paths.length; i += 1000) await env.EVIDENCE.delete(paths.slice(i, i + 1000));
  }
  await env.DB.prepare("DELETE FROM case_evidence_cleanup_jobs WHERE user_id=? AND case_id=?")
    .bind(owner, id)
    .run();
  return true;
}

export async function files(request: Request, env: Env, owner: string) {
  if (!env.EVIDENCE) return json({}, 404);
  if (request.method === "POST") {
    const { path, paths, folder, limit, offset } = await request.json();
    if (Array.isArray(paths)) {
      const allowed = new Set(await cleanupPaths(env, owner, paths[0].split("/")[1]));
      if (!paths.every((key) => allowed.has(key))) throw Error();
      await env.EVIDENCE.delete(paths);
      return json(true);
    }
    if (folder) {
      const rows = await env.DB.prepare(
        "SELECT storage_path FROM case_evidence WHERE user_id=? AND case_id=? ORDER BY storage_path LIMIT ? OFFSET ?",
      )
        .bind(owner, folder.split("/")[1], Math.min(limit, 100), offset)
        .all<{ storage_path: string }>();
      return json(rows.results.map((row) => ({ name: row.storage_path.split("/")[2] })));
    }
    if (!path.startsWith(owner + "/")) throw Error();
    return json((await env.EVIDENCE.head(path)) ? [{ name: path.split("/")[2] }] : []);
  }
  const path = new URL(request.url).searchParams.get("path");
  if (!path?.startsWith(owner + "/")) throw Error();
  if (request.method === "PUT") {
    const job = await env.DB.prepare(
      "SELECT mime_type,size_bytes FROM case_evidence_upload_jobs WHERE user_id=? AND storage_path=? AND lease_until>unixepoch()+60 AND case_id IN (SELECT id FROM cases WHERE status!='archived')",
    )
      .bind(owner, path)
      .first<{ mime_type: string; size_bytes: number }>();
    if (
      !job ||
      request.headers.get("Content-Type") !== job.mime_type ||
      Number(request.headers.get("Content-Length")) !== job.size_bytes
    )
      throw Error();
    const bytes = await request.arrayBuffer();
    if (bytes.byteLength !== job.size_bytes) throw Error();
    await env.EVIDENCE.put(path, bytes, { onlyIf: { etagDoesNotMatch: "*" } });
    await attach(env, owner, path);
    return json(true);
  }
  if (request.method !== "GET") return json({}, 405);
  const row = await env.DB.prepare(
    "SELECT original_name FROM case_evidence WHERE storage_path=? AND user_id=?",
  )
    .bind(path, owner)
    .first<{ original_name: string }>();
  if (!row) return json({}, 404);
  const file = await env.EVIDENCE.get(path);
  if (!file) return json({}, 404);
  const filename = encodeURIComponent(sanitizeCaseEvidenceDownloadName(row.original_name));
  return new Response(file.body as unknown as ReadableStream, {
    headers: {
      "Content-Disposition": "attachment; filename*=UTF-8''" + filename,
      "Content-Type": "application/octet-stream",
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "private, no-store",
    },
  });
}
