import type {
  Case,
  Protocol,
  Profile,
  CaseEvidence,
  CaseActivityEvent,
  CaseNoticeDispatch,
  CaseNoticeDraft,
  CaseNoticeDispatchEvidence,
} from "./database.types";

export const CONFIG_ERROR_MESSAGE = "Authentication unavailable";
export type AuthError = { message: string };
export type User = { id: string; email: string; name: string; user_metadata?: { full_name?: string } };
export type Session = { user: User };
type Result<T> = { data: T | null; error: AuthError | null };
type Rows = {
  profiles: Profile;
  cases: Case;
  protocols: Protocol;
  protocol_register_records: Protocol & { signature_captured: boolean };
  case_evidence: CaseEvidence;
  case_activity_events: CaseActivityEvent;
  case_evidence_upload_jobs: { storage_path: string };
  case_evidence_cleanup_jobs: {
    case_id: string;
    storage_paths: string[];
    pending_upload_paths: string[];
  };
  case_notice_drafts: CaseNoticeDraft;
  latest_case_notice_drafts: CaseNoticeDraft;
  case_notice_dispatches: CaseNoticeDispatch;
  case_notice_dispatch_evidence: CaseNoticeDispatchEvidence;
};

async function request<T>(route: string, body?: unknown): Promise<Result<T>> {
  const response = await fetch(
    "/api/" + route,
    body === undefined
      ? { cache: "no-store" }
      : {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        },
  );
  const value = await response.json();
  if (!response.ok) return { data: null, error: { message: value.message ?? CONFIG_ERROR_MESSAGE } };
  return { data: value, error: null };
}

// Keep the dashboard's fluent interface. Only the Worker can issue SQL.
class Query<T> implements PromiseLike<Result<T[]>> {
  private filters: Record<string, string> = {};
  private sort: [string, boolean][] = [];
  private options: Record<string, unknown> = {};
  constructor(private table: string) {}
  select(columns: string) {
    this.options.columns = columns;
    return this;
  }
  eq(key: string, value: string) {
    this.filters[key] = value;
    return this;
  }
  order(key: string, options: { ascending: boolean }) {
    this.sort.push([key, options.ascending]);
    return this;
  }
  not(key: string, op: string, value: null) {
    if (key !== "case_id" || op !== "is" || value !== null) throw Error("Invalid filter");
    this.options.linked = true;
    return this;
  }
  gt(key: string, value: string) {
    if (key !== "id") throw Error("Invalid cursor");
    this.options.after = value;
    return this;
  }
  or(cursor: string) {
    const parts = cursor.match(/^(\w+)\.lt\.([^,]+),and\(\1\.eq\.\2,id\.gt\.([\w-]+)\)$/);
    if (!parts) throw Error("Invalid cursor");
    this.options.cursor = parts.slice(1);
    return this;
  }
  limit(count: number) {
    this.options.limit = count;
    return this;
  }
  insert(values: object) {
    Object.assign(this.options, { action: "insert", values });
    return this;
  }
  update(values: object) {
    Object.assign(this.options, { action: "update", values });
    return this;
  }
  delete() {
    this.options.action = "delete";
    return this;
  }
  private execute() {
    return request<T[]>("data", {
      table: this.table,
      filters: this.filters,
      sort: this.sort,
      ...this.options,
    });
  }
  async maybeSingle(): Promise<Result<T>> {
    const { data, error } = await this.execute();
    if (data && data.length > 1) throw Error("Multiple records");
    return { data: data?.[0] ?? null, error };
  }
  async single(): Promise<Result<T>> {
    const result = await this.maybeSingle();
    if (!result.error && !result.data) return { data: null, error: { message: "Record missing" } };
    return result;
  }
  then<A = Result<T[]>, B = never>(
    resolve?: ((r: Result<T[]>) => A | PromiseLike<A>) | null,
    reject?: ((e: unknown) => B | PromiseLike<B>) | null,
  ) {
    return this.execute().then(resolve, reject);
  }
}

const auth = {
  async getSession() {
    const { data, error } = await request<Session>("auth/get-session");
    return { data: { session: data }, error };
  },
  onAuthStateChange(callback: (event: string, session: Session | null) => void) {
    const refresh = () =>
      void auth
        .getSession()
        .then(({ data }) => callback("refresh", data.session))
        .catch(() => {});
    window.addEventListener("focus", refresh);
    return {
      data: { subscription: { unsubscribe: () => window.removeEventListener("focus", refresh) } },
    };
  },
  async signInWithPassword(credentials: { email: string; password: string }) {
    const { data, error } = await request<Session>("auth/sign-in/email", credentials);
    return { data: { session: data }, error };
  },
  signUp({
    email,
    password,
    options,
  }: {
    email: string;
    password: string;
    options: { data: { full_name: string } };
  }) {
    const { full_name, ...attribution } = options.data;
    return request("auth/sign-up/email", {
      name: full_name,
      email,
      password,
      attribution: JSON.stringify(attribution),
      callbackURL: "/login",
    });
  },
  signOut: () => request("auth/sign-out", {}),
  resetPasswordForEmail: (email: string, options: { redirectTo: string }) =>
    request("auth/request-password-reset", { email, ...options }),
  updateUser: ({ password, currentPassword }: { password: string; currentPassword: string }) =>
    request("auth/change-password", {
      currentPassword,
      newPassword: password,
      revokeOtherSessions: true,
    }),
};
const bucket = {
  async upload(path: string, file: File, options: { contentType: string; upsert: false }) {
    const response = await fetch("/api/file?path=" + encodeURIComponent(path), {
      method: "PUT",
      headers: { "Content-Type": options.contentType },
      body: file,
    });
    return { error: response.ok ? null : { status: response.status } };
  },
  list: (folder: string, options: { search?: string; limit: number; offset?: number }) =>
    request<{ name: string }[]>(
      "file",
      options.search ? { path: folder + "/" + options.search } : { folder, ...options },
    ),
  remove: (paths: string[]) => request("file", { paths }),
  async createSignedUrl(path: string, seconds: number, options: { download: string }) {
    // The Worker checks the current session on every download.
    const url = new URL("/api/file", location.origin);
    url.searchParams.set("path", path);
    url.searchParams.set("download", options.download);
    return { data: { signedUrl: url.href }, error: null };
  },
};
function rpc(
  name: "delete_case_with_evidence",
  args: object,
): Promise<Result<{ deleted: boolean; storage_paths: string[]; cleanup_pending: boolean }>>;
function rpc(name: string, args?: object): Promise<Result<unknown>>;
function rpc(name: string, args: object = {}) {
  return request("operation", { name, args });
}

const client = {
  auth,
  rpc,
  from: <K extends keyof Rows>(table: K) => new Query<Rows[K]>(table),
  storage: {
    from: (name: string) => {
      if (name !== "case-evidence") throw Error("Unknown bucket");
      return bucket;
    },
  },
};
export function getClient() {
  return client;
}
