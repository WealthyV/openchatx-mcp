import { createHash, randomBytes, randomInt, timingSafeEqual } from "node:crypto"
import express, { type Request, type Response } from "express"
import { z } from "zod"
import { pairPage } from "./pair-pages.js"

const secret = () => randomBytes(32).toString("base64url")
const hash = (s: string) => createHash("sha256").update(s).digest("base64url")
const matches = (value: unknown, digest?: string) =>
  typeof value === "string" &&
  typeof digest === "string" &&
  digest.length === 43 &&
  timingSafeEqual(Buffer.from(hash(value)), Buffer.from(digest))
const digits = () => randomInt(1000000).toString().padStart(6, "0")
const month = 30 * 86400
const sessionCookie = /(?:^|; *)__Host-ocx=([A-Za-z0-9_-]+)(?:;|$)/u
const challengePattern = /^[\w-]{43}$/u
const verifierPattern = /^[\w.~-]{43,128}$/u
const bearer = /^Bearer ([\w-]+)$/iu
const googleCallback =
  /^https:\/\/oauth-redirect(?:-sandbox|-test)?\.googleusercontent\.com\/[ra]\/[A-Za-z0-9_.~-]+$/u
const client = z.object({
  id: z.string(),
  redirects: z.array(z.string().regex(googleCallback)),
  method: z.enum(["client_secret_post", "client_secret_basic"]),
  digest: z.string().length(43),
})
type Client = z.infer<typeof client>
export const storedGrant = z.object({
  route: z.string().regex(/^[a-f0-9]{32}$/u),
  origin: z.string().url(),
  kind: z.enum(["mobile", "gemini"]),
  created: z.number(),
  expires: z.number(),
  digest: z.string().length(43),
  client: client.optional(),
  access: z.string().length(43).optional(),
  accessExpires: z.number().optional(),
})
export type Grant = z.infer<typeof storedGrant>
export interface GatewayServices {
  dashboard: express.Router
  mcp: (req: Request, res: Response) => Promise<void>
}

interface Authorization {
  client: Client
  redirect: string
  challenge: string
  state: string
}

export class RemoteGateway {
  readonly app = express()
  origin = ""
  readonly pin: string
  expires = 0
  private failures = 0
  private clients = new Map<string, Client>()
  private pending?: { ticket: string; match: string; approved: boolean; auth?: Authorization }
  private exchange?: { digest: string; auth: Authorization; expires: number }
  private budget = 120
  private refill = Date.now()
  private closed = false

  constructor(
    readonly kind: Grant["kind"],
    readonly route: string,
    private services: GatewayServices,
    private save: (grant: Grant) => void,
    private cancel: () => void,
    public grant?: Grant
  ) {
    this.pin = kind === "mobile" ? secret() : digits()
    this.app.disable("x-powered-by")
    this.app.set("query parser", "simple")
    this.app.use((req, res, next) => {
      res.set({
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
        "X-Content-Type-Options": "nosniff",
        "X-Frame-Options": "DENY",
      })
      if (
        this.closed ||
        !this.origin ||
        `https://${req.headers.host}` !== this.origin ||
        !req.url.startsWith("/") ||
        (req.headers.origin && req.headers.origin !== this.origin)
      )
        return res.sendStatus(403)
      const now = Date.now()
      this.budget = Math.min(120, this.budget + (now - this.refill) / 100)
      this.refill = now
      if (this.budget < 1) return res.sendStatus(429)
      this.budget--
      next()
    })
    if (kind === "gemini") this.oauth()
    else this.mobile()
    this.app.post(
      ["/pair", "/finish"],
      express.json({ limit: "4kb", inflate: false }),
      (req, res) => {
        if (!this.open || req.get("origin") !== this.origin || !req.is("application/json"))
          return res.sendStatus(403)
        if (req.path === "/finish") return this.finish(req, res)
        if (this.pending || this.exchange) return res.sendStatus(403)
        const auth = this.authorization(req)
        if (kind === "gemini" && !auth) return res.sendStatus(400)
        if (!matches(req.body?.pin, hash(this.pin))) {
          if (++this.failures >= 5) this.expire()
          return res.sendStatus(403)
        }
        const ticket = secret()
        const match = digits()
        this.pending = { ticket: hash(ticket), match, approved: false, auth }
        this.clients.clear()
        res.json({ ticket, match })
      }
    )
    this.app.use((_err: unknown, _req: Request, res: Response, _next: express.NextFunction) => {
      if (!res.headersSent) res.sendStatus(400)
      else res.destroy()
    })
  }

  private get open() {
    return !this.closed && !this.grant && this.expires > Date.now()
  }
  get match() {
    return this.pending?.match
  }
  get approved() {
    return Boolean(this.pending?.approved) || Boolean(this.exchange)
  }
  approve(match: string) {
    if (!this.open || !this.pending || this.pending.approved || this.pending.match !== match)
      return false
    this.pending.approved = true
    return true
  }
  close() {
    this.closed = true
  }
  private expire() {
    this.close()
    this.cancel()
  }
  private commit(grant: Grant) {
    this.save(grant)
    this.grant = grant
  }
  private finish(req: Request, res: Response) {
    const pending = this.pending
    if (!pending || !matches(req.body?.ticket, pending.ticket)) return res.sendStatus(403)
    if (!pending.approved) return res.sendStatus(202)
    this.pending = undefined
    const code = secret()
    if (pending.auth) {
      const next = new URL(pending.auth.redirect)
      next.searchParams.set("code", code)
      next.searchParams.set("state", pending.auth.state)
      this.exchange = { digest: hash(code), auth: pending.auth, expires: Date.now() + 60000 }
      return res.json({ next: next.href })
    }
    this.commit({
      route: this.route,
      kind: this.kind,
      origin: this.origin,
      digest: hash(code),
      expires: Date.now() + month * 1000,
      created: Date.now(),
    })
    res.cookie("__Host-ocx", code, {
      secure: true,
      httpOnly: true,
      path: "/",
      sameSite: "strict",
      maxAge: month * 1000,
    })
    return res.json({ next: "/ui/" })
  }

  private mobile() {
    this.app.get("/pair", (_req, res) => (this.open ? pairPage(res, true) : res.sendStatus(403)))
    const authorize: express.RequestHandler = (req, res, next) => {
      const cookie = sessionCookie.exec(req.headers.cookie ?? "")?.[1]
      if (
        this.closed ||
        !this.grant ||
        this.grant.expires <= Date.now() ||
        !matches(cookie, this.grant.digest)
      )
        return res.sendStatus(401)
      if (
        req.get("sec-fetch-site") === "cross-site" ||
        (!["GET", "HEAD"].includes(req.method) && req.get("origin") !== this.origin)
      )
        return res.sendStatus(403)
      next()
    }
    // Share only the dashboard router. Never forward to the local MCP or pairing endpoints.
    this.app.use(
      "/ui",
      authorize,
      express.json({ limit: "10mb", inflate: false }),
      authorize,
      this.services.dashboard
    )
  }

  private authorization(req: Request): Authorization | undefined {
    const q = req.query
    const registered = typeof q.client_id === "string" ? this.clients.get(q.client_id) : undefined
    if (
      !registered ||
      typeof q.redirect_uri !== "string" ||
      !registered.redirects.includes(q.redirect_uri) ||
      q.response_type !== "code" ||
      q.code_challenge_method !== "S256" ||
      typeof q.code_challenge !== "string" ||
      !challengePattern.test(q.code_challenge) ||
      typeof q.state !== "string" ||
      !q.state ||
      (q.resource !== undefined && q.resource !== `${this.origin}/mcp`) ||
      (q.scope !== undefined && q.scope !== "mcp")
    )
      return
    return {
      client: registered,
      redirect: q.redirect_uri,
      challenge: q.code_challenge,
      state: q.state,
    }
  }

  private oauth() {
    this.app.get(
      ["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"],
      (_req, res) =>
        res.json({
          resource: `${this.origin}/mcp`,
          authorization_servers: [this.origin],
          scopes_supported: ["mcp"],
          bearer_methods_supported: ["header"],
        })
    )
    this.app.get("/.well-known/oauth-authorization-server", (_req, res) =>
      res.json({
        issuer: this.origin,
        authorization_endpoint: `${this.origin}/oauth/authorize`,
        token_endpoint: `${this.origin}/oauth/token`,
        registration_endpoint: `${this.origin}/oauth/register`,
        response_types_supported: ["code"],
        scopes_supported: ["mcp"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: client.shape.method.options,
      })
    )
    this.app.post("/oauth/register", express.json({ limit: "8kb", inflate: false }), (req, res) => {
      if (!this.open || this.pending || this.exchange || this.clients.size >= 8)
        return res.status(403).json({ error: "access_denied" })
      const method = client.shape.method.safeParse(
        req.body?.token_endpoint_auth_method ?? "client_secret_basic"
      )
      const redirects = client.shape.redirects.min(1).max(8).safeParse(req.body?.redirect_uris)
      if (
        !method.success ||
        !redirects.success ||
        redirects.data.some((s) => new URL(s).href !== s)
      )
        return res.status(400).json({ error: "invalid_client_metadata" })
      const id = secret()
      const key = secret()
      this.clients.set(id, {
        id,
        redirects: redirects.data,
        digest: hash(key),
        method: method.data,
      })
      res.status(201).json({
        client_id: id,
        client_secret: key,
        client_secret_expires_at: 0,
        redirect_uris: redirects.data,
        token_endpoint_auth_method: method.data,
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
      })
    })
    this.app.get("/oauth/authorize", (req, res) =>
      this.open && this.authorization(req) ? pairPage(res, false) : res.sendStatus(403)
    )
    this.app.post(
      "/oauth/token",
      express.urlencoded({ extended: false, limit: "8kb", inflate: false }),
      (req, res) => this.token(req, res)
    )
    this.app.all(
      "/mcp",
      (req, res, next) => {
        const token = bearer.exec(req.headers.authorization ?? "")?.[1]
        if (
          !this.grant ||
          this.grant.expires <= Date.now() ||
          (this.grant.accessExpires ?? 0) <= Date.now() ||
          !matches(token, this.grant.access)
        ) {
          res.set(
            "WWW-Authenticate",
            `Bearer resource_metadata="${this.origin}/.well-known/oauth-protected-resource/mcp"`
          )
          return res.sendStatus(401)
        }
        if (req.method !== "POST") return res.sendStatus(405)
        next()
      },
      express.json({ limit: "10mb", inflate: false }),
      async (req, res) => {
        if (
          this.closed ||
          !req.is("application/json") ||
          !this.grant ||
          (this.grant.accessExpires ?? 0) <= Date.now() ||
          !matches(bearer.exec(req.headers.authorization ?? "")?.[1], this.grant.access)
        )
          return res.sendStatus(403)
        // Do not inherit caller-supplied OpenAI identity or local trust headers.
        const protocol = req.get("mcp-protocol-version")
        req.headers = {
          host: "127.0.0.1",
          ...(protocol ? { "mcp-protocol-version": protocol } : {}),
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "x-openai-session": `gemini:${hash(this.route)}`,
        }
        req.rawHeaders = Object.entries(req.headers).flatMap(([name, value]) => [
          name,
          String(value),
        ])
        req.url = "/mcp"
        await this.services.mcp(req, res)
      }
    )
  }

  private token(req: Request, res: Response) {
    const b = req.body ?? {}
    const refresh = b.grant_type === "refresh_token"
    const registered = refresh ? this.grant?.client : this.exchange?.auth.client
    const invalid = () => res.status(400).json({ error: "invalid_grant" })
    if (
      !registered ||
      this.closed ||
      (b.resource !== undefined && b.resource !== `${this.origin}/mcp`) ||
      (b.scope !== undefined && b.scope !== "mcp")
    )
      return invalid()
    let id = b.client_id
    let key = b.client_secret
    if (registered.method === "client_secret_basic") {
      if (!req.headers.authorization?.startsWith("Basic ")) return invalid()
      ;[id, key] = Buffer.from(req.headers.authorization.slice(6), "base64").toString().split(":")
    }
    if (id !== registered.id || !matches(key, registered.digest)) return invalid()
    const now = Date.now()
    if (refresh) {
      if (!this.grant || this.grant.expires <= now || !matches(b.refresh_token, this.grant.digest))
        return invalid()
    } else {
      const ex = this.exchange
      if (
        !this.open ||
        !ex ||
        b.grant_type !== "authorization_code" ||
        ex.expires <= now ||
        !matches(b.code, ex.digest) ||
        b.redirect_uri !== ex.auth.redirect ||
        typeof b.code_verifier !== "string" ||
        !verifierPattern.test(b.code_verifier) ||
        !matches(b.code_verifier, ex.auth.challenge)
      )
        return invalid()
    }
    const access = secret()
    const renew = secret()
    this.commit({
      kind: this.kind,
      route: this.route,
      origin: this.origin,
      created: this.grant?.created ?? now,
      client: registered,
      digest: hash(renew),
      expires: now + month * 1000,
      access: hash(access),
      accessExpires: now + 900000,
    })
    this.exchange = undefined
    res.json({
      access_token: access,
      refresh_token: renew,
      token_type: "Bearer",
      expires_in: 900,
      scope: "mcp",
    })
  }
}
