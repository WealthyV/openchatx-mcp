import { useEffect, useRef, useState } from "react"
import { Button } from "../../components/ui/button"
import { Card, CardContent, CardHeader } from "../../components/ui/card"
import { useI18n } from "../../i18n"

interface Connection {
  kind: "mobile" | "gemini"
  route: string
}
interface Status {
  busy: boolean
  failed: boolean
  pending?: Connection & {
    qr?: string
    url?: string
    pin?: string
    match?: string
    approved: boolean
    expires: number
  }
  grants: (Connection & { online: boolean; retry: boolean; created: number })[]
}
async function control(
  action: string,
  options: Record<string, string | undefined> = {}
): Promise<Status> {
  const response = await fetch("/local-pairing", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-OpenChatX-Local": "1" },
    body: JSON.stringify({ action, ...options }),
  })
  if (!response.ok) throw new Error("Remote access unavailable")
  return response.json()
}

export function RemoteAccessCard() {
  const { t } = useI18n()
  const [state, setState] = useState<Status>()
  const [error, setError] = useState(false)
  const [working, setWorking] = useState(false)
  const [copied, setCopied] = useState(false)
  const version = useRef(0)
  const pending = state?.pending
  useEffect(() => {
    if (!["localhost", "127.0.0.1", "[::1]"].includes(location.hostname) || working) return
    const current = ++version.current
    let timer: number
    async function poll() {
      try {
        const status = await control("status")
        if (version.current === current) setState(status)
      } catch {
        if (version.current === current) setError(true)
      }
      if (version.current === current)
        timer = window.setTimeout(poll, pending?.route || state?.busy ? 1000 : 8000)
    }
    void poll()
    return () => {
      version.current++
      window.clearTimeout(timer)
    }
  }, [working, pending?.route, state?.busy])
  async function act(action: string, options: Record<string, string | undefined>) {
    version.current++
    setWorking(true)
    setCopied(false)
    setError(false)
    try {
      setState(await control(action, options))
    } catch {
      setError(true)
    } finally {
      setWorking(false)
    }
  }
  if (!state && !error) return null
  const busy = working || state?.busy
  return (
    <Card>
      <CardHeader className="pb-3">
        <h3 className="text-sm font-semibold">{t("remote.title")} · OpenTunnel</h3>
        <p className="text-xs text-muted-foreground">{t("remote.notice")}</p>
      </CardHeader>
      <CardContent className="space-y-3 text-sm">
        {!pending && (
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              disabled={!state || busy || state.grants.some((g) => g.kind === "gemini")}
              onClick={() => act("start", { kind: "gemini" })}
            >
              {t("remote.gemini")}
            </Button>
            <Button
              type="button"
              variant="outline"
              disabled={!state || busy}
              onClick={() => act("start", { kind: "mobile" })}
            >
              {t("remote.mobile")}
            </Button>
          </div>
        )}
        {busy && <p>{t("remote.wait")}</p>}
        {(error || state?.failed) && <p role="alert">{t("remote.error")}</p>}
        {pending && (
          <div className="space-y-3 rounded-lg border p-4">
            <div className="flex justify-between">
              <strong>{t(`remote.${pending.kind}`)}</strong>
              <time>{new Date(pending.expires).toLocaleTimeString()}</time>
            </div>
            {pending.qr && (
              <>
                <p>{t("remote.scan")}</p>
                <img width="220" height="220" alt={t("remote.scan")} src={pending.qr} />
              </>
            )}
            {pending.url && (
              <>
                <p>{t("remote.paste")}</p>
                <div className="flex items-center gap-2">
                  <input
                    readOnly
                    aria-label="MCP URL"
                    className="min-w-0 flex-1 rounded border bg-background p-2 font-mono text-xs"
                    onFocus={(e) => e.target.select()}
                    value={pending.url}
                  />
                  <Button
                    type="button"
                    variant="outline"
                    onClick={async () => {
                      try {
                        await navigator.clipboard.writeText(pending.url ?? "")
                        setCopied(true)
                      } catch {
                        setError(true)
                      }
                    }}
                  >
                    {t(copied ? "remote.copied" : "remote.copy")}
                  </Button>
                </div>
                <strong className="block font-mono text-xl tracking-widest">{pending.pin}</strong>
              </>
            )}
            <div role="status">
              {pending.approved && t("remote.finalizing")}
              {!pending.approved && pending.match && (
                <p>
                  {t("remote.match")} <strong className="font-mono text-lg">{pending.match}</strong>
                </p>
              )}
            </div>
            <div className="flex gap-2">
              <Button
                type="button"
                disabled={busy}
                variant="outline"
                onClick={() => act("remove", { route: pending.route })}
              >
                {t("remote.cancel")}
              </Button>
              {pending.match && !pending.approved && (
                <Button
                  type="button"
                  disabled={busy}
                  onClick={() => act("approve", { route: pending.route, match: pending.match })}
                >
                  {t("remote.approve")}
                </Button>
              )}
            </div>
          </div>
        )}
        {state?.grants.map((g) => (
          <div key={g.route} className="flex flex-wrap items-center gap-2 border-t pt-3">
            <div className="mr-auto">
              {g.kind === "gemini" ? "Gemini" : t("remote.viewer")} ·{" "}
              {t(g.online ? "remote.online" : "remote.offline")}
              <p className="text-xs text-muted-foreground">
                {new Date(g.created).toLocaleString()}
              </p>
            </div>
            {g.retry && (
              <Button
                type="button"
                disabled={busy}
                variant="outline"
                onClick={() => act("retry", { route: g.route })}
              >
                {t("remote.retry")}
              </Button>
            )}
            <Button
              type="button"
              disabled={working}
              variant="outline"
              onClick={() => act("remove", { route: g.route })}
            >
              {t("remote.revoke")}
            </Button>
          </div>
        ))}
      </CardContent>
    </Card>
  )
}
