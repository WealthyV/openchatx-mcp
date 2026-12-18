import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { once } from "node:events"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { type TestContext, test } from "node:test"
import { createMcpExpressApp } from "@modelcontextprotocol/express"
import { toNodeHandler } from "@modelcontextprotocol/node"
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server"
import { createDashboardRouter } from "../src/agent/dashboard-routes.js"
import { createAgentObserver } from "../src/agent/observer.js"
import { RemoteAccess } from "../src/server/remote-access.js"
import { type Grant, RemoteGateway } from "../src/server/remote-gateway.js"

test("pairing controls stay local and idle until started, reject parallel starts and close on cancel", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ocx-pair-"))
  const signals: AbortSignal[] = []
  const remote = new RemoteAccess(
    dir,
    {
      dashboard: createDashboardRouter(createAgentObserver()),
      mcp: async () => assert.fail(),
    },
    async () => ({
      dispose: async () => {},
      tunnel: {
        connect: async ({ routes, profile, signal }) => {
          assert.equal(profile, "openchatx")
          assert.ok(signal)
          signals.push(signal)
          const route = Object.keys(routes)[0]
          assert.ok(route)
          return {
            urls: { [route]: `https://${route}.example.test` },
            closed: once(signal, "abort").then(() => {}),
          }
        },
      },
    })
  )
  const app = createMcpExpressApp()
  app.post("/local-pairing", remote.control)
  const server = app.listen(0, "127.0.0.1")
  await once(server, "listening")
  t.after(async () => {
    await remote.close()
    server.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const address = server.address()
  assert.ok(address && typeof address !== "string")
  const base = `http://127.0.0.1:${address.port}`
  const control = (action: string, route?: string, origin = base) =>
    fetch(`${base}/local-pairing`, {
      method: "POST",
      headers: { origin, "content-type": "application/json", "x-openchatx-local": "1" },
      body: JSON.stringify({ action, kind: "mobile", route }),
    })
  await remote.restore()
  assert.equal((await control("start", undefined, "http://localhost:1234")).status, 403)
  assert.equal((await control("status")).status, 200)
  assert.equal(signals.length, 0)
  const { pending } = await (await control("start")).json()
  assert.ok(pending.qr.startsWith("data:image/png"))
  assert.equal(pending.pin, undefined)
  assert.equal((await control("start")).status, 409)
  assert.equal((await control("remove", pending.route)).status, 200)
  assert.ok(signals[0]?.aborted)
  assert.equal((await (await control("status")).json()).pending, undefined)
})

async function fixture(t: TestContext, kind: Grant["kind"]) {
  const handler = createMcpHandler(() => new McpServer({ name: "local-test", version: "1" }), {
    legacy: "stateless",
  })
  const node = toNodeHandler(handler)
  const gateway = new RemoteGateway(
    kind,
    "a".repeat(32),
    {
      dashboard: createDashboardRouter(createAgentObserver()),
      mcp: async (req, res) => {
        await node(req, res, req.body)
      },
    },
    () => {},
    () => {}
  )
  const server = gateway.app.listen(0, "127.0.0.1")
  await once(server, "listening")
  t.after(async () => {
    gateway.close()
    server.close()
    server.closeAllConnections()
    await handler.close()
  })
  const address = server.address()
  assert.ok(address && typeof address !== "string")
  const base = `http://127.0.0.1:${address.port}`
  gateway.origin = base.replace("http:", "https:")
  gateway.expires = Date.now() + 180000
  function post(path: string, body: unknown, headers: Record<string, string> = {}) {
    return fetch(base + path, {
      method: "POST",
      headers: { origin: gateway.origin, "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    })
  }
  return { base, gateway, post }
}

test("Gemini: discovery, DCR, PIN, local confirmation, code binding, real MCP, refresh and revocation", async (t) => {
  const { gateway, base, post } = await fixture(t, "gemini")
  const redirect = "https://oauth-redirect.googleusercontent.com/r/example"
  const register = { redirect_uris: [redirect], token_endpoint_auth_method: "client_secret_post" }
  const denied = await post("/mcp", {})
  assert.equal(denied.status, 401)
  assert.ok(denied.headers.get("www-authenticate")?.includes("oauth-protected-resource"))
  assert.equal((await fetch(`${base}/ui`)).status, 404)
  assert.equal((await post("/local-pairing", { action: "start" })).status, 404)
  assert.equal(
    (await post("/oauth/register", { ...register, token_endpoint_auth_method: "none" })).status,
    400
  )
  assert.equal(
    (await post("/oauth/register", { redirect_uris: ["https://example.org"] })).status,
    400
  )
  const { client_id, client_secret } = await (await post("/oauth/register", register)).json()
  assert.ok(client_secret)
  const verifier = "v".repeat(64)
  const query = new URLSearchParams({
    client_id,
    redirect_uri: redirect,
    response_type: "code",
    state: "test",
    code_challenge_method: "S256",
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
  })
  assert.equal((await fetch(`${base}/oauth/authorize?${query}`)).status, 200)
  assert.equal(gateway.match, undefined)
  assert.equal((await post(`/pair?${query}`, { pin: "invalid" })).status, 403)
  assert.equal(gateway.match, undefined)
  const { ticket, match } = await (await post(`/pair?${query}`, { pin: gateway.pin })).json()
  assert.equal((await post("/finish", { ticket })).status, 202)
  assert.equal(gateway.approve("wrong"), false)
  assert.ok(gateway.approve(match))
  const { next } = await (await post("/finish", { ticket })).json()
  const url = new URL(next)
  assert.equal(url.searchParams.get("state"), "test")
  assert.equal((await post("/finish", { ticket })).status, 403)
  const exchange = (params: Record<string, string>) =>
    fetch(`${base}/oauth/token`, {
      method: "POST",
      body: new URLSearchParams({ client_id, client_secret, ...params }),
    })
  const grant = {
    grant_type: "authorization_code",
    redirect_uri: redirect,
    code: url.searchParams.get("code") ?? "",
    code_verifier: verifier,
  }
  assert.equal((await exchange({ ...grant, code_verifier: "x".repeat(64) })).status, 400)
  const tokens = await (await exchange(grant)).json()
  assert.ok(tokens.access_token)
  assert.equal((await exchange(grant)).status, 400)
  assert.equal((await post("/oauth/register", register)).status, 403)
  assert.equal((await post(`/pair?${query}`, { pin: gateway.pin })).status, 403)
  const rpc = { jsonrpc: "2.0", id: 10, method: "tools/list" }
  for (const credential of ["invalid", tokens.refresh_token, client_secret, ticket, grant.code]) {
    assert.equal(
      (
        await post("/mcp", rpc, {
          authorization: `Bearer ${credential}`,
          "x-openai-subject": "owner",
          "x-openchatx-local": "1",
        })
      ).status,
      401
    )
  }
  assert.equal(
    (
      await post("/mcp", rpc, {
        authorization: `Bearer ${tokens.access_token}`,
        origin: "https://example.org",
      })
    ).status,
    403
  )
  const call = (token: string) =>
    post(
      "/mcp",
      {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "test", version: "1" },
        },
      },
      { authorization: `Bearer ${token}` }
    )
  const response = await call(tokens.access_token)
  assert.equal(response.status, 200)
  assert.ok((await response.text()).includes("local-test"))
  const refresh = { grant_type: "refresh_token", refresh_token: tokens.refresh_token }
  assert.equal((await exchange({ ...refresh, client_secret: "invalid" })).status, 400)
  const rotated = await (await exchange(refresh)).json()
  assert.ok(rotated.access_token)
  assert.equal((await exchange(refresh)).status, 400)
  assert.equal((await call(tokens.access_token)).status, 401)
  gateway.close()
  assert.equal((await call(rotated.access_token)).status, 403)
})

test("mobile: desktop dashboard, same-origin actions, events and pairing isolation", async (t) => {
  const { gateway, base, post } = await fixture(t, "mobile")
  assert.equal((await fetch(`${base}/ui/`)).status, 401)
  assert.equal(
    (await post("/pair", { pin: gateway.pin }, { origin: "https://example.org" })).status,
    403
  )
  const { ticket, match } = await (await post("/pair", { pin: gateway.pin })).json()
  assert.ok(gateway.approve(match))
  const finish = await post("/finish", { ticket })
  const raw = finish.headers.get("set-cookie") ?? ""
  assert.ok(raw.includes("Secure") && raw.includes("HttpOnly") && raw.includes("SameSite=Strict"))
  const headers = { cookie: raw.split(";")[0] ?? "" }
  assert.equal((await finish.json()).next, "/ui/")
  assert.equal((await fetch(`${base}/ui/api/agents`)).status, 401)
  assert.deepEqual(await (await fetch(`${base}/ui/api/agents`, { headers })).json(), { agents: [] })
  assert.equal((await fetch(`${base}/ui/api/settings`, { headers })).status, 200)
  const path = "/ui/api/agents/missing/steer"
  assert.equal(
    (await post(path, { message: "hello" }, { ...headers, origin: "https://example.org" })).status,
    403
  )
  assert.equal((await fetch(base + path, { method: "POST", headers })).status, 403)
  assert.equal((await post(path, {}, headers)).status, 400)
  assert.equal((await post(path, { message: "hello" }, headers)).status, 404)
  assert.equal((await post("/local-pairing", { action: "start" }, headers)).status, 404)
  assert.equal((await post("/mcp", {}, headers)).status, 404)
  assert.equal((await post("/pair", { pin: gateway.pin })).status, 403)
  const events = await fetch(`${base}/ui/api/events`, { headers })
  assert.equal(events.status, 200)
  assert.equal(events.headers.get("content-type"), "text/event-stream")
  await events.body?.cancel()
  gateway.close()
  assert.equal((await fetch(`${base}/ui/api/agents`, { headers })).status, 403)
})

test("five failed guesses close pairing without prompting; expired codes cannot create a request", async (t) => {
  const { gateway, post } = await fixture(t, "mobile")
  gateway.expires = Date.now() - 1
  assert.equal((await post("/pair", { pin: gateway.pin })).status, 403)
  gateway.expires = Date.now() + 10000
  for (let i = 0; i < 5; i++) assert.equal((await post("/pair", { pin: "bad" })).status, 403)
  assert.equal((await post("/pair", { pin: gateway.pin })).status, 403)
  assert.equal(gateway.match, undefined)
})
