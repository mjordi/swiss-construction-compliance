import { evidenceUploadsEnabled } from "../lib/evidence-uploads";
import type { Env } from "./index";
import { finishCleanup, reconcile, validatePath } from "./files";

type Row = Record<string, string | null | number>;
type Query = {
  table: string;
  filters: Record<string, string>;
  sort: [string, boolean][];
  action?: string;
  values: Row;
  columns?: string;
  cursor?: [string, string, string];
  after?: string;
  linked?: boolean;
  limit?: number;
};

const sources = new Set([
  "profiles",
  "cases",
  "protocols",
  "protocol_register_records",
  "case_activity_events",
  "case_evidence",
  "case_evidence_upload_jobs",
  "case_evidence_cleanup_jobs",
  "case_notice_drafts",
  "latest_case_notice_drafts",
  "case_notice_dispatches",
  "case_notice_dispatch_evidence",
]);
const caseFields =
  "project_name canton contract_date discovery_date acceptance_date notice_recipient_name notice_recipient_address defect_statement";
const inserts = new Map([
  ["cases", caseFields],
  ["protocols", "case_id project_name contractor client defect_description signature_data status"],
  [
    "case_notice_drafts",
    "case_id project_name canton notice_recipient_name notice_recipient_address defect_statement contract_date discovery_date notice_deadline regime",
  ],
  ["case_notice_dispatches", "case_id notice_draft_id dispatched_at channel reference"],
  ["case_notice_dispatch_evidence", "case_id dispatch_id evidence_id"],
  ["case_evidence_upload_jobs", "case_id storage_path original_name mime_type size_bytes"],
]);

function decode(row: Row) {
  return Object.fromEntries(
    Object.entries(row).map(([k, v]) => {
      if (k === "signature_captured") return [k, Boolean(v)];
      if (["checklist", "storage_paths", "pending_upload_paths"].includes(k))
        return [k, JSON.parse(String(v))];
      return [k, v];
    }),
  );
}

export async function query(env: Env, owner: string, q: Query) {
  const db = env.DB;
  const { table, filters, values, action } = q;
  if (!sources.has(table) || (filters.user_id && filters.user_id !== owner)) throw Error();
  const scope = table === "profiles" ? "id" : "user_id";
  if (action === "insert") {
    if (values.user_id !== owner) throw Error();
    if (
      (!evidenceUploadsEnabled || !env.EVIDENCE) &&
      ["case_evidence_upload_jobs", "case_evidence"].includes(table)
    ) throw Error("File storage is disabled");
    if (table === "case_evidence") {
      // The upload already commits metadata using the validated intent.
      const row = await db
        .prepare("SELECT * FROM case_evidence WHERE user_id=? AND case_id=? AND storage_path=?")
        .bind(owner, values.case_id, values.storage_path)
        .first();
      if (!row) throw Error();
      return [row];
    }
    const columns = inserts.get(table)?.split(" ");
    if (!columns) throw Error();
    if (table === "case_evidence_upload_jobs") validatePath(owner, values);
    else {
      columns.push("id");
      values.id = crypto.randomUUID();
    }
    if (table === "case_notice_dispatches")
      values.dispatched_at = new Date(String(values.dispatched_at)).toISOString();
    columns.push("user_id");
    return (
      await db
        .prepare(
          `INSERT INTO ${table} (${columns.join()}) VALUES (${columns.map(() => "?")}) RETURNING *`,
        )
        .bind(...columns.map((k) => values[k] ?? null))
        .all<Row>()
    ).results.map(decode);
  }
  if (action === "update") {
    const allowed =
      table === "cases" ? caseFields + " status" : table === "profiles" ? "full_name company" : "";
    const keys = allowed.split(" ").filter((k) => k && Object.hasOwn(values, k));
    if (!keys.length || !filters.id) throw Error();
    if (table === "cases") {
      keys.push("updated_at");
      values.updated_at = new Date().toISOString();
    }
    const result = await db
      .prepare(`UPDATE ${table} SET ${keys.map((k) => k + "=?")} WHERE id=? AND ${scope}=?`)
      .bind(...keys.map((k) => values[k]), filters.id, owner)
      .run();
    if (!result.meta.changes) throw Error();
    return [];
  }
  if (action === "delete" && table === "case_evidence_upload_jobs") {
    // Committed uploads are retired by the attachment trigger. Reconciliation
    // alone can expire abandoned intents after checking the bucket.
    return [];
  }
  if (action) throw Error();
  const where = [scope + "=?"];
  const args: (number | string)[] = [owner];
  for (const [key, value] of Object.entries(filters)) {
    if (!["id", "user_id", "case_id", "status", "storage_path", "dispatch_id"].includes(key))
      throw Error();
    where.push(key + "=?");
    args.push(value);
  }
  if (q.linked) where.push("case_id IS NOT NULL");
  if (q.after) {
    where.push("id>?");
    args.push(q.after);
  }
  if (q.cursor) {
    const [key, time, id] = q.cursor;
    if (!["created_at", "dispatched_at", "finalized_at"].includes(key)) throw Error();
    where.push(`(${key}<? OR (${key}=? AND id>?))`);
    args.push(time, time, id);
  }
  const order = q.sort.map(([key, asc]) => {
    if (
      !["id", "project_name", "created_at", "dispatched_at", "finalized_at", "occurred_at"].includes(key)
    )
      throw Error();
    return key + (asc ? " ASC" : " DESC");
  });
  // Keep large signatures out of the case list.
  const columns = table === "protocols" && !filters.id ? "id,case_id,status,finalized_at" : "*";
  let sql = `SELECT ${columns} FROM ${table} WHERE ${where.join(" AND ")}`;
  if (order.length) sql += " ORDER BY " + order.join();
  if (q.limit) {
    sql += " LIMIT ?";
    args.push(Math.min(q.limit, 1000));
  }
  return (
    await db
      .prepare(sql)
      .bind(...args)
      .all<Row>()
  ).results.map(decode);
}

const grants = `SELECT m.id AS membership_id,m.collaborator_id,u.email AS collaborator_email,m.granted_at
  FROM memberships m JOIN user u ON u.id=m.collaborator_id WHERE m.owner_id=? AND m.revoked_at IS NULL`;

export async function operation(
  env: Env,
  owner: string,
  { name, args }: { name: string; args: Record<string, string | boolean> },
) {
  const db = env.DB;
  const id = String(args.target_case_id);
  switch (name) {
    case "set_case_checklist_item": {
      const key = String(args.target_key);
      if (
        !["defectDocumented", "evidenceAttached", "noticeDrafted", "calendarReminderExported"].includes(
          key,
        ) ||
        typeof args.target_value !== "boolean"
      )
        throw Error();
      const row = await db
        .prepare(
          "UPDATE cases SET checklist=json_set(checklist,?,json(?)),updated_at=? WHERE user_id=? AND id=? RETURNING checklist",
        )
        .bind("$." + key, String(args.target_value), new Date().toISOString(), owner, id)
        .first<{ checklist: string }>();
      if (!row) throw Error();
      return JSON.parse(row.checklist);
    }
    case "get_vault_audit_snapshot": {
      const [cases, protocols] = await db.batch<Row>([
        db.prepare("SELECT * FROM cases WHERE user_id=? ORDER BY id").bind(owner),
        db
          .prepare("SELECT id,case_id,project_name FROM protocols WHERE user_id=? ORDER BY id")
          .bind(owner),
      ]);
      return { cases: cases.results.map(decode), protocols: protocols.results };
    }
    case "get_compliance_work_queue_snapshot": {
      const target = args.target_owner_id ?? owner;
      const access =
        "SELECT 1 WHERE ?=? OR EXISTS(SELECT 1 FROM memberships WHERE owner_id=? AND collaborator_id=? AND revoked_at IS NULL)";
      const params = [owner, target, target, owner];
      const [allowed, cases, protocols] = await db.batch<Row>([
        db.prepare(access).bind(...params),
        db
          .prepare(
            `SELECT id,project_name,canton,contract_date,discovery_date,acceptance_date,checklist,status
          FROM cases WHERE user_id=? AND status!='archived' AND EXISTS(${access}) ORDER BY id`,
          )
          .bind(target, ...params),
        db
          .prepare(
            `SELECT p.id,p.case_id FROM protocols p JOIN cases c ON c.id=p.case_id
          WHERE p.user_id=? AND c.status!='archived' AND EXISTS(${access}) ORDER BY p.id`,
          )
          .bind(target, ...params),
      ]);
      if (!allowed.results.length) throw Error();
      return { cases: cases.results.map(decode), protocols: protocols.results };
    }
    case "grant_compliance_queue_access": {
      const grantId = crypto.randomUUID();
      const [, created] = await db.batch([
        db
          .prepare(
            `INSERT INTO memberships(id,owner_id,collaborator_id)
          SELECT ?,?,id FROM user WHERE email=lower(trim(?)) AND emailVerified=1`,
          )
          .bind(grantId, owner, args.target_collaborator_email),
        db.prepare(grants + " AND m.id=?").bind(owner, grantId),
      ]);
      if (!created.results.length) throw Error();
      return created.results;
    }
    case "list_owned_compliance_queue_grants":
      return (
        await db
          .prepare(grants + " ORDER BY lower(u.email)")
          .bind(owner)
          .all()
      ).results;
    case "list_shared_compliance_queue_owners":
      return (
        await db
          .prepare(
            `SELECT owner_id,full_name AS owner_name,company AS owner_company,granted_at
        FROM memberships JOIN profiles ON profiles.id=owner_id WHERE collaborator_id=? AND revoked_at IS NULL ORDER BY full_name`,
          )
          .bind(owner)
          .all()
      ).results;
    case "revoke_compliance_queue_access":
      return (
        (
          await db
            .prepare(
              "UPDATE memberships SET revoked_at=? WHERE owner_id=? AND collaborator_id=? AND revoked_at IS NULL",
            )
            .bind(new Date().toISOString(), owner, args.target_collaborator_id)
            .run()
        ).meta.changes === 1
      );
    case "delete_case_with_evidence": {
      const [deleted, job] = await db.batch<Row>([
        db.prepare("DELETE FROM cases WHERE id=? AND user_id=?").bind(id, owner),
        db
          .prepare(
            "SELECT storage_paths,ready_at>unixepoch() AS pending FROM case_evidence_cleanup_jobs WHERE case_id=? AND user_id=?",
          )
          .bind(id, owner),
      ]);
      if (!deleted.meta.changes) throw Error();
      return {
        deleted: true,
        storage_paths: JSON.parse(String(job.results[0].storage_paths)),
        cleanup_pending: !!job.results[0].pending,
      };
    }
    case "reconcile_case_evidence_cleanup_uploads":
      return !!(await db
        .prepare(
          "SELECT 1 FROM case_evidence_cleanup_jobs WHERE case_id=? AND user_id=? AND ready_at<=unixepoch()",
        )
        .bind(id, owner)
        .first());
    case "complete_case_evidence_cleanup":
      return finishCleanup(env, owner, id);
    case "reconcile_case_evidence_uploads":
      return evidenceUploadsEnabled && env.EVIDENCE ? reconcile(env, owner, id) : false;
    case "mark_case_evidence_upload_completed":
      return !!(await db
        .prepare("SELECT 1 FROM case_evidence WHERE user_id=? AND storage_path=?")
        .bind(owner, args.target_storage_path)
        .first());
    case "mark_case_evidence_attached":
      return !!(await db
        .prepare(
          "SELECT 1 FROM cases WHERE user_id=? AND id=? AND json_extract(checklist,'$.evidenceAttached')=1",
        )
        .bind(owner, id)
        .first());
    default:
      throw Error();
  }
}
