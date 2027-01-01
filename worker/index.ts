import type { D1Database, R2Bucket } from "@cloudflare/workers-types";
import { betterAuth } from "better-auth";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { query, operation } from "./data";
import { evidenceUploadsEnabled } from "../lib/evidence-uploads";
import { files } from "./files";

export interface Env {
  DB: D1Database;
  EVIDENCE?: R2Bucket;
  APP_ORIGIN: string;
  BETTER_AUTH_SECRET: string;
  RESEND_API_KEY?: string;
  EMAIL_FROM?: string;
  AUTH_ALLOWED_EMAIL?: string;
}

function localEmail(env: Env) {
  return ["localhost", "127.0.0.1"].includes(new URL(env.APP_ORIGIN).hostname);
}

function emailAllowed(env: Env, email: unknown) {
  const allowed = env.AUTH_ALLOWED_EMAIL?.trim().toLowerCase();
  if (!allowed) return localEmail(env);
  return typeof email === "string" && email.trim().toLowerCase() === allowed;
}

function authentication(env: Env) {
  async function email(to: string, subject: string, url: string) {
    if (!emailAllowed(env, to)) throw Error("Email access is restricted");
    if (localEmail(env)) {
      console.log("Local email", url);
      return;
    }
    if (!env.RESEND_API_KEY || !env.EMAIL_FROM) throw Error("Email unavailable");
    const response = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: "Bearer " + env.RESEND_API_KEY, "Content-Type": "application/json" },
      body: JSON.stringify({ from: env.EMAIL_FROM, to: [to], subject, text: subject + "\n\n" + url }),
    });
    if (!response.ok) throw Error("Email delivery failed");
  }
  return betterAuth({
    baseURL: env.APP_ORIGIN,
    secret: env.BETTER_AUTH_SECRET,
    database: env.DB,
    advanced: {
      database: { generateId: "uuid" },
      ipAddress: { ipAddressHeaders: ["cf-connecting-ip"] },
    },
    rateLimit: { enabled: true, storage: "database" },
    hooks: {
      before: createAuthMiddleware(async (context) => {
        if (
          ["/sign-up/email", "/sign-in/email", "/request-password-reset", "/send-verification-email"].includes(context.path) &&
          !emailAllowed(env, context.body?.email)
        ) {
          throw APIError.from("FORBIDDEN", { code: "PRIVATE_ACCESS", message: "This app is currently private." });
        }
      }),
    },
    user: { additionalFields: { attribution: { type: "string", required: false, returned: false } } },
    emailAndPassword: {
      enabled: true,
      minPasswordLength: 6,
      requireEmailVerification: true,
      revokeSessionsOnPasswordReset: true,
      sendResetPassword: ({ user, url }) => email(user.email, "BauCompliance – Reset password", url),
    },
    emailVerification: {
      sendOnSignUp: true,
      sendOnSignIn: true,
      sendVerificationEmail: ({ user, url }) => email(user.email, "BauCompliance – Verify email", url),
    },
  });
}

export function json(value: unknown, status = 200) {
  return Response.json(value, { status, headers: { "Cache-Control": "private, no-store" } });
}

const worker = {
  async fetch(request: Request, env: Env) {
    const url = new URL(request.url);
    const origin = request.headers.get("Origin");
    if (!env.BETTER_AUTH_SECRET || !env.APP_ORIGIN) return json({}, 503);
    if (url.origin !== env.APP_ORIGIN || (origin && origin !== env.APP_ORIGIN)) return json({}, 403);
    if (request.method !== "GET" && origin !== env.APP_ORIGIN) return json({}, 403);
    // Avoid creating unconfirmable accounts while the sender is being provisioned.
    if (
      request.method === "POST" &&
      (url.pathname.startsWith("/api/auth/sign-up/") || url.pathname === "/api/auth/request-password-reset") &&
      !localEmail(env) &&
      (!env.RESEND_API_KEY || !env.EMAIL_FROM || !env.AUTH_ALLOWED_EMAIL?.trim())
    ) {
      return json({ message: "Authentication unavailable" }, 503);
    }
    if (url.pathname === "/api/file" && (!evidenceUploadsEnabled || !env.EVIDENCE)) {
      return json({ message: "File storage is disabled" }, 404);
    }
    const auth = authentication(env);
    if (url.pathname.startsWith("/api/auth/")) return auth.handler(request);
    const session = await auth.api.getSession({ headers: request.headers });
    if (!session?.user.emailVerified || !emailAllowed(env, session.user.email)) return json({}, 401);
    const owner = session.user.id;
    try {
      if (url.pathname === "/api/file") return await files(request, env, owner);
      if (request.method !== "POST") return json({}, 405);
      if (url.pathname === "/api/data") return json(await query(env, owner, await request.json()));
      if (url.pathname === "/api/operation")
        return json(await operation(env, owner, await request.json()));
      return json({}, 404);
    } catch {
      return json({ message: "Request could not be completed" }, 400);
    }
  },
};

export default worker;
