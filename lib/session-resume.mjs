const FRESH_MS = 10000
const MAX_AGE_MS = 5 * 60 * 1000

// One instance per mounted console. Retain only normalized summaries, never history,
// credentials or command results. No timer: idle phones induce no refresh work.
export function createSessionResume(load, { now = () => performance.now() } = {}) {
  let snapshot = null
  let pending = null
  let changes = null
  let disposed = false

  function update(id, fields) {
    const row = snapshot?.byId.get(id)
    // First activity can give a hidden placeholder its title and model.
    if (row?.__blank && (fields.running || fields.updatedAt)) return invalidate()
    if (row) {
      Object.assign(row, fields)
      if (fields.updatedAt) snapshot.reorder = true
    }
    // A status event can arrive while the host is yielding between list rows.
    if (changes) changes.set(id, { ...changes.get(id), ...fields })
  }

  function refresh() {
    if (disposed) return Promise.reject(new Error('Console disposed'))
    if (pending) return pending
    changes = new Map()
    const request = Promise.resolve().then(load).then(rows => {
      if (pending === request) {
        snapshot = { rows, byId: new Map(rows.map(row => [row.id, row])), at: now() }
        const duringRead = changes
        changes = null
        for (const [id, fields] of duringRead) update(id, fields)
      }
    }).finally(() => {
      if (pending === request) {
        pending = null
        changes = null
      }
    })
    pending = request
    return request
  }

  function invalidate() {
    snapshot = null
    changes = null
    pending = null // an older scan must not repopulate the snapshot
  }

  function dispose() {
    disposed = true
    invalidate()
  }

  // If a mutation raced the scan, use its replacement or retry just once.
  async function readCurrent() {
    await refresh()
    if (!snapshot) await refresh()
    if (!snapshot) throw new Error('Session list changed during refresh')
    return snapshot
  }

  async function list() {
    const age = snapshot ? now() - snapshot.at : Infinity
    const current = age >= MAX_AGE_MS ? await readCurrent() : snapshot
    if (age >= FRESH_MS && age < MAX_AGE_MS && !pending) {
      const previous = snapshot
      refresh().catch(() => {
        // Don't cover up a persistent host failure on subsequent requests.
        if (snapshot === previous) snapshot = null
      })
    }
    if (current.reorder) {
      current.rows.sort((a, b) => b.updatedAt - a.updatedAt)
      current.reorder = false
    }
    return current.rows
  }

  async function find(id) {
    const row = snapshot && now() - snapshot.at < MAX_AGE_MS && snapshot.byId.get(id)
    if (row) return row
    return (await readCurrent()).byId.get(id)
  }

  return { list, find, update, invalidate, dispose }
}
