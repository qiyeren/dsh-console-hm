import test from 'node:test'
import assert from 'node:assert/strict'
import { workspaceDirectory, storedWorkspaceDirectory } from '../lib/host-compat.mjs'

test('workspace registry supports old paths and v3 environment main directory', () => {
  assert.equal(workspaceDirectory({}, { path: 'C:/old' }), 'C:/old')
  const registry = { environments: { mainDirectory: (id) => id === 'env1' ? 'C:/main' : '' } }
  assert.equal(workspaceDirectory(registry, { defaultEnvironmentId: 'env1' }), 'C:/main')
  assert.equal(workspaceDirectory(registry, { defaultEnvironmentId: 'missing' }), '')
  assert.equal(workspaceDirectory({ environments: { mainDirectory() { throw Error('gone') } } }, { defaultEnvironmentId: 'missing' }), '')
})

test('stored workspace supports v2 path and v3 environment resources', () => {
  const tables = { environments: { env1: { resources: [{ kind: 'dir', path: 'C:/main' }, { kind: 'dir', path: 'D:/second' }] } } }
  assert.equal(storedWorkspaceDirectory(tables, { path: 'C:/old' }), 'C:/old')
  assert.equal(storedWorkspaceDirectory(tables, { defaultEnvironmentId: 'env1' }), 'C:/main')
  assert.equal(storedWorkspaceDirectory(tables, { defaultEnvironmentId: 'missing' }), '')
  assert.equal(storedWorkspaceDirectory({ environments: { bad: { resources: [{ kind: 'other', path: 'C:/wrong' }] } } }, { defaultEnvironmentId: 'bad' }), '')
})
