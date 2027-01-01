// Run against local Wrangler only. The log contains local verification links.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";

const origin = "http://127.0.0.1:8787";
const log = process.argv[2];
const password = crypto.randomUUID();
const mail = () =>
  readFileSync(log, "utf8").match(/Local email http:\/\/127\.0\.0\.1:8787\/api\/auth\/[^\s]+/g) ?? [];
async function confirmation(action) {
  const count = mail().length;
  await action();
  for (let i = 0; i < 100 && mail().length === count; i++) await sleep(100);
  assert.ok(mail().length > count, "Expected a new local link");
  const link = mail().at(-1).slice("Local email ".length);
  const result = await fetch(link, { redirect: "manual" });
  assert.ok(result.ok || result.status === 302);
  return result.headers.get("location");
}

async function call(path, body, cookie = "", expected = 200, method = "POST") {
  const file = method === "PUT";
  const response = await fetch(origin + "/api/" + path, {
    method,
    redirect: "manual",
    headers: { origin, cookie, "Content-Type": file ? "application/pdf" : "application/json" },
    body: file ? body : JSON.stringify(body),
  });
  assert.equal(response.status, expected, path + " " + (body?.name ?? body?.table ?? ""));
  return response;
}
async function account() {
  const email = crypto.randomUUID() + "@example.com";
  await confirmation(() =>
    call("auth/sign-up/email", { name: "Local", email, password, callbackURL: "/login" }),
  );
  const login = await call("auth/sign-in/email", { email, password });
  const cookie = login.headers
    .getSetCookie()
    .map((item) => item.split(";")[0])
    .join("; ");
  const {
    user: { id },
  } = await login.json();
  const op = async (name, args = {}, status) =>
    (await call("operation", { name, args }, cookie, status)).json();
  const data = async (query, status) =>
    (await call("data", { filters: {}, sort: [], ...query }, cookie, status)).json();
  const insert = (table, values, status) =>
    data({ table, action: "insert", values: { ...values, user_id: id } }, status);
  return { email, id, cookie, op, data, insert };
}

for (const route of ["/", "/login", "/dashboard", "/dashboard/cases", "/auth/recovery/confirm"]) {
  const page = await fetch(origin + route);
  assert.equal(page.status, 200, route);
  assert.match(page.headers.get("content-type"), /text\/html/);
}
await call("data", {}, "", 401);
const a = await account(),
  b = await account();
console.log("Verified two accounts and signed in");
const [c] = await a.insert("cases", {
  project_name: "House",
  canton: "ZH",
  contract_date: "2026-01-01",
  discovery_date: "2026-04-01",
  defect_statement: "Private",
});
const case_id = c.id,
  target = { target_case_id: case_id };
assert.deepEqual(await b.data({ table: "cases" }), []);
await b.data({ table: "user" }, 400);
await b.data(
  { table: "cases", action: "update", values: { status: "review" }, filters: { id: case_id } },
  400,
);
const protocol = {
  case_id,
  project_name: "House",
  contractor: "A",
  client: "B",
  signature_data: "private",
  status: "finalized",
};
await b.insert("protocols", protocol, 400);
const [p] = await a.insert("protocols", protocol);
await a.data(
  { table: "protocols", action: "update", filters: { id: p.id }, values: { signature_data: "other" } },
  400,
);
assert.equal((await a.data({ table: "protocol_register_records" }))[0].signature_captured, true);
const snapshot = { target_owner_id: a.id };
await b.op("get_compliance_work_queue_snapshot", snapshot, 400);
await a.op("grant_compliance_queue_access", { target_collaborator_email: b.email });
const shared = await b.op("get_compliance_work_queue_snapshot", snapshot);
assert.equal(shared.cases[0].id, case_id);
assert.ok(!("defect_statement" in shared.cases[0]));
assert.deepEqual(shared.protocols, [{ id: p.id, case_id }]);
await a.op("revoke_compliance_queue_access", { target_collaborator_id: b.id });
await b.op("get_compliance_work_queue_snapshot", snapshot, 400);
console.log("Verified ownership, protocol protections, queue scope and revocation");
const path = a.id + "/" + case_id + "/test.pdf";
const content = Buffer.from("%PDF-test");
const job = {
  case_id,
  storage_path: path,
  original_name: "test.pdf",
  mime_type: "application/pdf",
  size_bytes: content.length,
};
const setStatus = (status) =>
  a.data({ table: "cases", action: "update", filters: { id: case_id }, values: { status } });
await setStatus("archived");
assert.equal((await a.op("get_vault_audit_snapshot")).cases[0].status, "archived");
await setStatus("active");
await a.insert("case_evidence_upload_jobs", job, 400);
await a.insert("case_evidence", job, 400);
const file = "file?path=" + encodeURIComponent(path);
await call(file, content, a.cookie, 404, "PUT");
await call(file, undefined, a.cookie, 404, "GET");
assert.deepEqual(await a.data({ table: "case_evidence_upload_jobs" }), []);
assert.deepEqual(await a.data({ table: "case_evidence" }), []);
const before = await a.op("get_vault_audit_snapshot");
assert.equal(before.cases[0].status, "active");
assert.equal(before.cases[0].checklist.evidenceAttached, false);
assert.equal(before.protocols[0].case_id, case_id);
await a.op("set_case_checklist_item", { ...target, target_key: "evidenceAttached", target_value: true });
assert.equal((await a.op("get_vault_audit_snapshot")).cases[0].checklist.evidenceAttached, true);
const [draft] = await a.insert("case_notice_drafts", {
  ...c,
  case_id,
  notice_recipient_name: "Recipient",
  notice_recipient_address: "Address",
  regime: "new",
});
const [dispatch] = await a.insert("case_notice_dispatches", {
  case_id,
  notice_draft_id: draft.id,
  dispatched_at: new Date().toISOString(),
  channel: "courier",
});
assert.equal(dispatch.case_id, case_id);
const deletion = await a.op("delete_case_with_evidence", target);
assert.deepEqual(deletion.storage_paths, []);
assert.equal(await a.op("complete_case_evidence_cleanup", target), true);
assert.deepEqual(await a.data({ table: "case_evidence_cleanup_jobs" }), []);
assert.equal((await a.data({ table: "protocol_register_records" }))[0].case_id, null);
assert.deepEqual(await a.data({ table: "case_activity_events" }), []);
console.log("Verified archived and active projects, blocked uploads, audit, dispatch and deletion");
const redirect = await confirmation(() =>
  call("auth/request-password-reset", { email: a.email, redirectTo: origin + "/auth/recovery/confirm" }),
);
const token = new URL(redirect, origin).searchParams.get("token");
assert.ok(token);
const newPassword = crypto.randomUUID();
await call("auth/reset-password", { token, newPassword });
await call("auth/reset-password", { token, newPassword }, "", 400);
await call("data", { table: "cases" }, a.cookie, 401);
await call("auth/sign-in/email", { email: a.email, password: newPassword });
console.log("Verified single-use reset and session revocation");
