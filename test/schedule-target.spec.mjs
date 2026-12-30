import test from 'node:test'
import assert from 'node:assert/strict'
import { buildScheduleTarget, hasScheduleTargetField } from '../lib/host-compat.mjs'

test('schedule keeps session and independent cwd semantics', () => {
  assert.deepEqual(buildScheduleTarget({ taskSessionId: 's1', taskTarget: 'session' }), { kind: 'session', sessionId: 's1' })
  assert.deepEqual(buildScheduleTarget({ taskCwd: 'C:/independent' }), { kind: 'new_once', create: { cwd: 'C:/independent' } })
  assert.deepEqual(buildScheduleTarget({ taskTarget: 'new' }), { kind: 'new' })
})

test('schedule accepts explicit workspace identity for new and new_once', () => {
  assert.deepEqual(buildScheduleTarget({ taskTarget: 'new', taskWorkspaceId: ' w1 ' }), { kind: 'new', create: { workspaceId: 'w1' } })
  assert.deepEqual(buildScheduleTarget({ workspaceId: 'w2' }), { kind: 'new_once', create: { workspaceId: 'w2' } })
  assert.equal(hasScheduleTargetField({ workspaceId: 'w2' }), true)
  assert.equal(hasScheduleTargetField({ taskWorkspaceId: 'w1' }), true)
  assert.equal(hasScheduleTargetField({ taskTitle: 'title only' }), false)
})

test('schedule rejects conflicting destinations instead of guessing', () => {
  assert.throws(() => buildScheduleTarget({ taskWorkspaceId: 'w1', taskCwd: 'C:/same' }), /工作区.*目录/)
  assert.throws(() => buildScheduleTarget({ workspaceId: 'w1', taskSessionId: 's1' }), /工作区.*会话/)
  assert.throws(() => buildScheduleTarget({ taskTarget: 'session', taskWorkspaceId: 'w1' }), /工作区.*会话/)
})
