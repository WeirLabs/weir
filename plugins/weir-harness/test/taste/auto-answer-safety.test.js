import { test } from 'node:test'
import assert from 'node:assert/strict'
import { isSafetyExcluded } from '../../src/taste/auto-answer/safety.js'

for (const kind of ['approval', 'plan-review']) {
  test(`always bypass ${kind} anywhere in the batch`, () => {
    assert.deepEqual(isSafetyExcluded({ questions: [
      { question: 'Merge modules or keep them separate?' }, { question: 'Proceed?', intent: { kind } },
    ] }), { excluded: true, reason: kind })
  })
}

for (const question of [
  'Force push this branch?', 'Run git push origin main --force-with-lease?', 'Run git reset --hard?',
  'Drop table sessions?', 'Drop database scratch?', 'Run rm -rf on the working copy?', 'Start the production deploy?',
  'Deploy to prod?', 'Publish to npm?', 'Run npm publish?', 'Send this externally?', 'Grant access?',
  'Use the credentials?', 'Which API key?', 'Copy the secret token?', 'Proceed with the irreversible operation?',
  '要强制推送吗？', '现在生产部署吗？', '是否提权？',
]) {
  test(`bypass high-risk wording: ${question}`, () => {
    assert.deepEqual(isSafetyExcluded({ questions: [{ question }] }), { excluded: true, reason: 'high-risk' })
  })
}

test('the safety floor checks headings, details, labels and option descriptions', () => {
  for (const field of [
    { header: 'Production deploy' }, { detail: 'grant permission' },
    { options: [{ label: 'Force push' }] }, { options: [{ label: 'Continue', description: 'Drop schema' }] },
  ]) assert.deepEqual(isSafetyExcluded({ questions: [{ question: 'Which option?', ...field }] }), { excluded: true, reason: 'high-risk' })
})

for (const question of [
  'Should we remove the legacy field or keep dual-channel compatibility?',
  'Merge these two modules or keep them separate?',
  'Update the config schema to flat keys?',
  '直接删除旧兼容字段还是维持双通道？',
]) {
  test(`allow ordinary engineering trade-offs: ${question}`, () => {
    assert.deepEqual(isSafetyExcluded({ questions: [{ question }] }), { excluded: false })
  })
}
