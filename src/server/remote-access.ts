import { randomBytes } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import { dirname, join } from "node:path"
import type { OpenTunnelPromiseClient } from "@opentunnel/client"
import type { Request, Response } from "express"
import QRCode from "qrcode"
import { z } from "zod"
import { type GatewayServices, type Grant, RemoteGateway, storedGrant } from "./remote-gateway.js"

interface Slot {
  gateway: RemoteGateway
  online: boolean
  stop: () => void
  qr?: string
}

interface TunnelProvider {
  tunnel: {
    connect: (
      options: Parameters<OpenTunnelPromiseClient["tunnel"]["connect"]>[0]
    ) => Promise<{ urls: Readonly<Record<string, string>>; closed: Promise<void> }>
  }
  dispose: () => Promise<void>
}

export class RemoteAccess {
  private slots = new Map<string, Slot>()
  private grants = new Map<string, Grant>()
  private client?: TunnelProvider
  private file: string
  private timer?: NodeJS.Timeout
  private closed = false
  private busy = false
  private failed = false
  constructor(
    dir: string,
    private services: GatewayServices,
    private factory: () => Promise<TunnelProvider> = async () =>
      (await import("@opentunnel/client")).create()
  ) {
    this.file = join(dir, "remote-grants.json")
  }

  async restore() {
    if (!existsSync(this.file)) return
    this.busy = true
    try {
      for (const grant of z
        .array(storedGrant)
        .max(12)
        .parse(JSON.parse(readFileSync(this.file, "utf8")))) {
        if (grant.expires > Date.now()) this.grants.set(grant.route, grant)
      }
      for (const grant of [...this.grants.values()]) {
        if (this.closed) break
        if (!this.grants.has(grant.route)) continue
        await this.start(grant.kind, grant).catch(() => {
          this.failed = true
        })
      }
    } finally {
      this.busy = false
    }
  }

  private persist(route: string, grant?: Grant) {
    const next = new Map(this.grants)
    if (grant) next.set(route, grant)
    else next.delete(route)
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 })
    const tmp = `${this.file}.${randomBytes(8).toString("hex")}`
    writeFileSync(tmp, JSON.stringify([...next.values()]), { mode: 0o600, flag: "wx" })
    renameSync(tmp, this.file)
    this.grants = next
  }

  private remove(route: string) {
    if (this.grants.has(route)) this.persist(route)
    this.slots.get(route)?.stop()
    this.slots.delete(route)
  }

  private async start(kind: Grant["kind"], grant?: Grant) {
    const route = grant?.route ?? randomBytes(16).toString("hex")
    const gateway = new RemoteGateway(
      kind,
      route,
      this.services,
      (g) => this.persist(route, g),
      () => this.remove(route),
      grant
    )
    const server = createServer(gateway.app)
    server.maxConnections = 64
    server.requestTimeout = 30000
    const abort = new AbortController()
    const slot: Slot = {
      gateway,
      online: false,
      stop: () => {
        gateway.close()
        abort.abort()
        server.close()
        server.closeAllConnections()
      },
    }
    this.slots.set(route, slot)
    const timeout = setTimeout(() => abort.abort(), 120000)
    try {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject)
        server.listen(0, "127.0.0.1", resolve)
      })
      const address = server.address()
      if (!address || typeof address === "string") throw new Error("No loopback address")
      this.client ??= await this.factory()
      if (this.closed || abort.signal.aborted) throw new Error("Tunnel cancelled")
      const connection = await this.client.tunnel.connect({
        profile: "openchatx",
        routes: { [route]: `127.0.0.1:${address.port}` },
        signal: abort.signal,
        onRouteConflict: "fail",
        onEvent: (event) => {
          if (event.type === "connected") slot.online = true
          if (event.type === "disconnected" || event.type === "reconnecting") slot.online = false
        },
      })
      if (abort.signal.aborted) throw new Error("Tunnel closed")
      const origin = connection.urls[route]
      if (
        !origin?.startsWith(`https://${route}.`) ||
        new URL(origin).origin !== origin ||
        (grant && grant.origin !== origin)
      )
        throw new Error("Unexpected route identity")
      gateway.origin = origin
      slot.online = true
      const stopped = () => {
        if (this.slots.get(route) === slot) {
          slot.stop()
          this.slots.delete(route)
          this.failed = true
        }
      }
      void connection.closed.then(stopped, stopped)
      if (!grant) {
        if (kind === "mobile")
          slot.qr = await QRCode.toDataURL(`${origin}/pair#${gateway.pin}`, { width: 280 })
        gateway.expires = Date.now() + 180000
      }
      this.timer ??= setInterval(() => {
        for (const [key, s] of this.slots) {
          const until = s.gateway.grant?.expires ?? s.gateway.expires
          if (until && until <= Date.now()) {
            try {
              this.remove(key)
            } catch {
              this.failed = true
              s.stop()
            }
          }
        }
      }, 1000).unref()
    } catch (cause) {
      slot.stop()
      this.slots.delete(route)
      throw new Error("OpenTunnel unavailable", { cause })
    } finally {
      clearTimeout(timeout)
    }
  }

  private local(req: Request) {
    const host = req.headers.host
    if (
      !["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.socket.remoteAddress ?? "") ||
      !host ||
      !["127.0.0.1", "localhost", "[::1]"].some((h) => host === `${h}:${req.socket.localPort}`) ||
      req.headers.origin !== `http://${host}` ||
      req.get("x-openchatx-local") !== "1" ||
      !req.is("application/json") ||
      req.get("x-openai-subject") ||
      req.get("x-openchatx-remote")
    )
      return false
    return true
  }

  private canStart(kind: unknown) {
    return (
      (kind === "mobile" || kind === "gemini") &&
      (kind !== "gemini" || ![...this.grants.values()].some((g) => g.kind === "gemini")) &&
      this.grants.size < 12 &&
      ![...this.slots.values()].some((s) => !s.gateway.grant)
    )
  }

  // Deliberately outside /ui, which can also be reached via Tailscale Serve.
  control = async (req: Request, res: Response) => {
    res.set("Cache-Control", "no-store")
    if (!this.local(req)) return res.sendStatus(403)
    const { action, kind, route, match } = req.body ?? {}
    if (this.closed) return res.sendStatus(503)
    if (action !== "status" && action !== "remove" && this.busy) return res.sendStatus(409)
    try {
      if (action === "start") {
        if (!this.canStart(kind)) return res.sendStatus(409)
        this.busy = true
        try {
          await this.start(kind)
        } finally {
          this.busy = false
        }
      } else if (action === "approve") {
        if (!this.slots.get(route)?.gateway.approve(match)) return res.sendStatus(409)
      } else if (action === "remove") {
        this.remove(route)
      } else if (action === "retry") {
        const grant = this.grants.get(route)
        if (!grant || this.slots.has(route) || grant.expires <= Date.now())
          return res.sendStatus(409)
        this.busy = true
        try {
          await this.start(grant.kind, grant)
          this.failed = false
        } finally {
          this.busy = false
        }
      } else if (action !== "status") return res.sendStatus(400)
      return res.json(this.status())
    } catch {
      return res.sendStatus(503)
    }
  }
  private status() {
    const slot = [...this.slots.values()].find(
      (s) => !s.gateway.grant && s.gateway.expires > Date.now()
    )
    const g = slot?.gateway
    const instructions =
      g?.kind === "mobile" ? { qr: slot?.qr } : { url: `${g?.origin}/mcp`, pin: g?.pin }
    return {
      busy: this.busy,
      failed: this.failed,
      pending: g
        ? {
            kind: g.kind,
            route: g.route,
            expires: g.expires,
            match: g.match,
            approved: g.approved,
            ...(!g.match && !g.approved ? instructions : {}),
          }
        : undefined,
      grants: [...this.grants.values()].map(({ route, kind, created }) => ({
        route,
        kind,
        created,
        online: Boolean(this.slots.get(route)?.online),
        retry: !this.slots.has(route),
      })),
    }
  }
  async close() {
    this.closed = true
    clearInterval(this.timer)
    for (const s of this.slots.values()) s.stop()
    this.slots.clear()
    await this.client?.dispose()
  }
}
