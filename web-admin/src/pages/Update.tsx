import { useCallback, useEffect, useState } from "react"
import { ChevronRight, Copy } from "lucide-react"
import { toast } from "sonner"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { Switch } from "@/components/ui/switch"

import { Command, ConfirmDialog, copy, OptionRow } from "@/components/common"
import { api, behind, type Node, outdatedAgents } from "@/lib/api"
import { upgradeCommand } from "@/lib/commands"

export type Versions = { hub: string; hub_latest: string; agent_latest: string; notice: boolean }

/**
 * What is running and what is published. Read once per panel load: the hub holds
 * the answer for six hours, so this costs a GitHub lookup a few times a day at
 * most, and nothing at all while nobody opens the panel.
 *
 * A hub that cannot reach github.com answers with empty latest fields, which
 * render as no update rather than as an error.
 */
export function useVersions() {
  const [versions, setVersions] = useState<Versions | null>(null)
  const load = useCallback(() => api<Versions>("/version").then(setVersions).catch(() => {}), [])
  useEffect(() => { load() }, [load])
  return { versions, reload: load }
}

const releaseUrl = (repo: string, version: string) => `https://github.com/${repo}/releases/tag/v${version}`

/** `v1.2.0 → v1.3.0` when something is published, the running version alone otherwise. */
function VersionPair({ current, latest }: { current: string; latest: string }) {
  if (!behind(current, latest)) {
    return <span className="text-xs text-muted-foreground">{latest ? `已是最新 v${current}` : `当前 v${current}`}</span>
  }
  return (
    <span className="text-xs text-muted-foreground">
      v{current} <span className="px-0.5">→</span>
      <span className="ml-0.5 font-medium text-foreground">v{latest}</span>
    </span>
  )
}

type HubUpdateState = "unavailable" | "idle" | "queued" | "running" | "current" | "success" | "error"
type HubUpdate = { state: HubUpdateState }

const updateStatus: Record<HubUpdateState, string> = {
  unavailable: "启用宿主机更新服务后，即可在这里更新 Hub。",
  idle: "",
  queued: "已提交更新请求，正在等待宿主机处理。",
  running: "正在更新，Hub 重启时连接可能短暂中断。",
  current: "",
  success: "Hub 更新完成。",
  error: "更新未完成，请查看宿主机更新服务日志后重试。",
}

function updateInProgress(state: HubUpdateState) {
  return state === "queued" || state === "running"
}

function HubVersionCard({ versions, reload }: { versions: Versions; reload: () => void }) {
  const [update, setUpdate] = useState<HubUpdate | null>(null)
  const [confirm, setConfirm] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const hasNewVersion = behind(versions.hub, versions.hub_latest)
  const loading = update === null
  const updating = update !== null && updateInProgress(update.state)

  useEffect(() => {
    if (!loading && !updating) return
    const lifetime = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined

    async function check() {
      const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(10_000)])
      try {
        const next = await api<HubUpdate>("/hub-update", { signal, cache: "no-store" })
        if (lifetime.signal.aborted) return
        setUpdate(next)
        if (updating && !updateInProgress(next.state)) reload()
        if (!updateInProgress(next.state)) return
      } catch {
        if (lifetime.signal.aborted) return
        // A normal container restart can drop a status request. Resume when it answers again.
      }
      timer = setTimeout(check, 2_000)
    }

    void check()
    return () => {
      lifetime.abort()
      clearTimeout(timer)
    }
  }, [loading, reload, updating])

  async function requestUpdate() {
    setSubmitting(true)
    try {
      const next = await api<HubUpdate>("/hub-update", { method: "POST", body: "{}" })
      setUpdate(next)
      setConfirm(false)
    } catch (error) {
      toast.error((error as Error).message)
      setUpdate(null)
      setConfirm(false)
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <Card className="gap-4 p-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-medium">hub</h3>
        <div className="flex flex-wrap items-center gap-3">
          <VersionPair current={versions.hub} latest={versions.hub_latest} />
          {hasNewVersion && (
            <Button size="sm" variant="ghost" asChild>
              <a href={releaseUrl("1331244/monitor", versions.hub_latest)} target="_blank" rel="noreferrer">
                发布说明
              </a>
            </Button>
          )}
          {hasNewVersion && update && update.state !== "unavailable" && (
            <Button size="sm" disabled={submitting || updating} onClick={() => setConfirm(true)}>
              {updating ? "更新中" : "在线更新"}
            </Button>
          )}
        </div>
      </div>
      <p role="status" className="text-xs text-muted-foreground empty:sr-only">
        {update ? updateStatus[update.state] : ""}
      </p>
      {confirm && (
        <ConfirmDialog
          title="在线更新 Hub"
          description="宿主机会检查并拉取最新镜像。如有新版，Hub 将短暂重启，探针会自动重新连接。"
          confirmLabel={submitting ? "提交中" : "检查并更新"}
          busy={submitting}
          locked={submitting}
          onClose={() => setConfirm(false)}
          onConfirm={() => void requestUpdate()}
        />
      )}
    </Card>
  )
}

/** Outdated nodes grouped by the version they run, oldest first. */
function byVersion(nodes: Node[]): [string, Node[]][] {
  const groups = new Map<string, Node[]>()
  for (const n of nodes) groups.set(n.agent_version, [...(groups.get(n.agent_version) ?? []), n])
  return [...groups].sort(([a], [b]) => a.localeCompare(b, undefined, { numeric: true }))
}

/**
 * What is published for the hub and the agents. Its own route rather than a
 * banner on the node list; the dot in the navigation is what says there is
 * something here.
 */
export function Update({ versions, reload, nodes, site, refusal }: {
  versions: Versions | null
  reload: () => void
  nodes: Node[]
  site: string
  refusal: string
}) {
  const [saving, setSaving] = useState(false)
  if (!versions) return null
  const outdated = outdatedAgents(nodes, versions.agent_latest)
  const offline = outdated.filter((n) => !n.online).length
  const upgrade = refusal ? "" : upgradeCommand(site)
  const unreachable = !versions.hub_latest && !versions.agent_latest

  // Applied on the spot: one switch, and the navigation changes with it.
  async function setNotice(on: boolean) {
    setSaving(true)
    try {
      await api("/settings", { method: "PUT", body: JSON.stringify({ update_notice: on ? "on" : "off" }) })
      reload()
    } catch (e) {
      toast.error((e as Error).message)
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="space-y-4">
      {unreachable && (
        <Card className="p-5">
          <p className="text-sm text-muted-foreground">
            查不到最新版本：这台 hub 连不上 api.github.com。GitHub 代理不作用于这一项。
          </p>
        </Card>
      )}

      <HubVersionCard versions={versions} reload={reload} />

      <Card className="gap-4 p-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-sm font-medium">agent</h3>
          <span className="text-xs text-muted-foreground">
            {versions.agent_latest
              ? outdated.length
                ? <>最新 v{versions.agent_latest} · <span className="font-medium text-foreground">{outdated.length} 台待升级</span></>
                : `全部已是最新 v${versions.agent_latest}`
              : "查不到版本"}
          </span>
        </div>
        {/* Also where the lookup failed: the command does not depend on it, and a
            hub that fetches agents through the GitHub proxy cannot read tags. */}
        {(outdated.length > 0 || !versions.agent_latest) && (
          <>
            <p className="text-xs leading-relaxed text-muted-foreground">
              以 root 在每台机器上执行一次。不含凭证，沿用机器上已有的设置，不会新建节点。
            </p>
            {upgrade ? (
              <>
                <Command>{upgrade}</Command>
                <div className="flex flex-wrap gap-2">
                  <Button size="sm" variant="secondary" onClick={() => copy(upgrade)}>
                    <Copy className="size-4" /> 复制命令
                  </Button>
                  {versions.agent_latest && (
                    <Button size="sm" variant="ghost" asChild>
                      <a href={releaseUrl("1331244/agent", versions.agent_latest)} target="_blank" rel="noreferrer">
                        发布说明
                      </a>
                    </Button>
                  )}
                  <Button size="sm" variant="ghost" asChild>
                    <a href="https://monitor-document.pages.dev/install/batch" target="_blank" rel="noreferrer">
                      批量升级的做法
                    </a>
                  </Button>
                </div>
              </>
            ) : (
              <p className="text-xs text-muted-foreground">{refusal}</p>
            )}
            {/* Collapsed until asked for, grouped by version, and bounded in height
                once open, so any number of nodes stays one line on the page. */}
            {outdated.length > 0 && (
              <details className="group border-t pt-3">
                <summary className="flex cursor-pointer list-none items-center justify-between gap-3 rounded-md text-xs text-muted-foreground outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50 [&::-webkit-details-marker]:hidden">
                  <span className="flex items-center gap-1.5">
                    <ChevronRight className="size-4 transition-transform group-open:rotate-90" />
                    待升级的节点
                  </span>
                  {offline > 0 && <span>其中 {offline} 台离线</span>}
                </summary>
                <div className="mt-3 max-h-60 space-y-3 overflow-auto">
                  {byVersion(outdated).map(([version, group]) => (
                    <div key={version} className="space-y-1.5">
                      <div className="text-xs text-muted-foreground">v{version} · {group.length} 台</div>
                      <div className="flex flex-wrap gap-1.5">
                        {group.map((n) => (
                          <Badge
                            key={n.id}
                            variant="secondary"
                            className={`font-normal ${n.online ? "" : "opacity-50"}`}
                            title={n.online ? undefined : "离线"}
                          >
                            {n.name}
                          </Badge>
                        ))}
                      </div>
                    </div>
                  ))}
                </div>
              </details>
            )}
          </>
        )}
      </Card>

      <OptionRow
        title="更新提醒"
        hint="有新版本时在导航的「更新」旁显示小圆点。关闭只是不再显示圆点，这一页照常检查"
        toggle
      >
        <Switch checked={versions.notice} disabled={saving} onCheckedChange={setNotice} />
      </OptionRow>
    </div>
  )
}
