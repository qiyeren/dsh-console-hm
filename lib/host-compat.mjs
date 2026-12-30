
export function hostService(ctx, name) {
  try { return ctx && typeof ctx.get === 'function' ? ctx.get(name) : null } catch (e) { return null }
}

function isFn(v, k) { return !!v && typeof v[k] === 'function' }

// DSH 0.4 workspaces own an environment; earlier versions owned a path.
export function workspaceDirectory(registry, workspace) {
  if (!workspace) return ''
  if (workspace.defaultEnvironmentId) {
    try { return String(registry?.environments?.mainDirectory(workspace.defaultEnvironmentId) || '').trim() } catch (e) { return '' }
  }
  return String(workspace.path || '').trim()
}

export function storedWorkspaceDirectory(tables, workspace) {
  if (!workspace) return ''
  if (workspace.defaultEnvironmentId) {
    const resource = tables?.environments?.[workspace.defaultEnvironmentId]?.resources?.[0]
    return resource?.kind === 'dir' ? String(resource.path || '').trim() : ''
  }
  return String(workspace.path || '').trim()
}

export function buildScheduleTarget(payload) {
  const p = payload || {}
  const pick = (first, second) => (p[first] === undefined || p[first] === null || p[first] === '') ? p[second] : p[first]
  const sid = String(pick('taskSessionId', 'sessionId') || '').trim()
  const kind = String(pick('taskTarget', 'target') || '').trim()
  const cwd = String(pick('taskCwd', 'cwd') || '').trim()
  const workspaceId = String(pick('taskWorkspaceId', 'workspaceId') || '').trim()
  if (workspaceId && cwd) throw new Error('工作区和目录不能同时指定')
  if (workspaceId && (sid || kind === 'session')) throw new Error('工作区和已有会话不能同时指定')
  if (sid && (kind === '' || kind === 'session')) return { kind: 'session', sessionId: sid }
  const targetKind = kind === 'new' ? 'new' : 'new_once'
  if (workspaceId) return { kind: targetKind, create: { workspaceId } }
  if (cwd) return { kind: targetKind, create: { cwd } }
  return { kind: targetKind }
}

export function hasScheduleTargetField(payload) {
  const p = payload || {}
  return ['taskTarget', 'taskCwd', 'taskSessionId', 'taskWorkspaceId', 'workspaceId']
    .some((key) => p[key] !== undefined && p[key] !== null && p[key] !== '')
}

export function readCatalog(ctx, ctl) {
  const mc = hostService(ctx, 'modelController')
  if (isFn(mc, 'catalog')) return Promise.resolve(mc.catalog())
  if (isFn(ctl, 'modelCatalog')) {
    const attempts = [
      () => ctl.modelCatalog({}),
      () => ctl.modelCatalog()
    ]
    let lastErr = null
    const tryAt = (i) => {
      if (i >= attempts.length) return Promise.reject(lastErr || new Error('modelCatalog 不可用'))
      return Promise.resolve().then(attempts[i]).catch((e) => { lastErr = e; return tryAt(i + 1) })
    }
    return tryAt(0)
  }
  return Promise.reject(new Error('这个 DSH 版本没有模型目录（modelController.catalog 与 sessionController.modelCatalog 都不可用）'))
}

function normSelection(sel) {
  if (!sel || !sel.provider || !sel.model) return null
  return {
    provider: String(sel.provider),
    model: String(sel.model),
    reasoningEffort: sel.reasoningEffort ? String(sel.reasoningEffort) : ''
  }
}

export function normalizeCatalog(raw) {
  let v = raw
  if (typeof v === 'string') { try { v = JSON.parse(v) } catch (e) { v = null } }
  v = v || {}
  if (v.value && typeof v.value === 'object') v = v.value
  if (v.catalog && typeof v.catalog === 'object') v = v.catalog
  const groups = (Array.isArray(v.groups) ? v.groups : []).map((g) => ({
    id: String((g && g.id) || ''),
    name: String((g && g.name) || (g && g.id) || ''),
    models: (Array.isArray(g && g.models) ? g.models : []).map((m) => ({
      id: String((m && m.id) || ''),
      name: String((m && m.name) || (m && m.id) || ''),
      description: String((m && m.description) || ''),
      efforts: (m && m.reasoning && Array.isArray(m.reasoning.efforts))
        ? m.reasoning.efforts.map((e) => ({
            id: String((e && e.id) || ''),
            name: String((e && e.name) || (e && e.id) || ''),
            description: String((e && e.description) || '')
          }))
        : [],
      defaultEffort: (m && m.reasoning && m.reasoning.defaultEffort)
        ? String(m.reasoning.defaultEffort) : ''
    }))
  }))
  return {
    default: normSelection(v.default),
    routableProviders: Array.isArray(v.routableProviders) ? v.routableProviders.map((x) => String(x)) : [],
    groups: groups,
    failures: (Array.isArray(v.failures) ? v.failures : []).map((f) => ({
      id: String((f && f.id) || ''),
      name: String((f && f.name) || ''),
      message: String((f && f.message) || '')
    }))
  }
}

export function readSessionSelection(ctx, ctl, sid) {
  const id = String(sid || '')
  if (id === '') return Promise.resolve(null)
  const agents = hostService(ctx, 'agents')
  if (isFn(agents, 'get')) {
    try {
      const agent = agents.get(id)
      if (agent && agent.model && typeof agent.model.current === 'function') {
        const cur = normSelection(agent.model.current())
        if (cur) return Promise.resolve(cur)
      }
    } catch (e) { }
  }
  if (!isFn(ctl, 'list')) return Promise.resolve(null)
  return Promise.resolve(ctl.list()).then((rows) => {
    const list = Array.isArray(rows) ? rows : ((rows && (rows.items || rows.sessions)) || [])
    for (const s of list) {
      if (!s || String(s.sessionId || s.id || '') !== id) continue
      const ms = s.projections && s.projections.values && s.projections.values.modelSelection
      return normSelection(ms && (ms.next || ms.lastUsed))
    }
    return null
  }).catch(() => null)
}

export function readHostDesktop(ctx, ctl) {
  const df = hostService(ctx, 'desktopFiles')
  if (isFn(df, 'hostDesktop')) {
    return Promise.resolve().then(() => df.hostDesktop()).then((raw) => ({
      available: !!(raw && raw.available),
      name: String((raw && raw.name) || ''),
      fileManager: String((raw && raw.fileManager) || '')
    }))
  }
  if (isFn(ctl, 'workspaceDesktop')) {
    return Promise.resolve(ctl.workspaceDesktop({})).then((raw) => ({
      available: !!(raw && raw.available),
      name: String((raw && raw.name) || ''),
      fileManager: String((raw && raw.fileManager) || '')
    }))
  }
  return Promise.reject(new Error('这个 DSH 版本没有桌面能力（desktopFiles 与 sessionController.workspaceDesktop 都不可用）'))
}

export function readSessionHistory(ctx, ctl, req) {
  if (isFn(ctl, 'history')) return Promise.resolve(ctl.history(req))
  if (isFn(ctl, 'page')) {
    const p = {
      address: { kind: 'session', sessionId: String(req && req.sessionId || '') },
      maxMessages: Number(req && (req.maxMessages || req.limit)) || 50
    }
    if (req && Number.isFinite(Number(req.beforeSeq)) && Number(req.beforeSeq) >= 0) p.beforeSeq = Number(req.beforeSeq)
    return Promise.resolve(ctl.page(p))
  }
  return Promise.reject(new Error('这个 DSH 版本没有会话历史入口（page / history 都不可用）'))
}
