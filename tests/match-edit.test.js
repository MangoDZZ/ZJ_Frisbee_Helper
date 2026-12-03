'use strict'

/**
 * 记分页的页面逻辑测试（不联网、不起小程序）。
 *
 *   node tests/match-edit.test.js
 *
 * 为什么值得为一个"页面"写测试：v1.2.3 那个"这场比赛已经录过战绩了，请刷新后重新打开"
 * 的死结就在 `prefill()` 里——它把比分、名单、逐分明细都填了，唯独没填 `matchId`，
 * 于是从已有记录的场次进来再保存会走新建分支，服务端报冲突，刷新重进又漏同一个字段。
 * 这种漏字段的错不会报错、不会崩，只在某一次点击时静默失效，静态检查也看不出来。
 */

const path = require('path')

let passed = 0
const failures = []

function eq (actual, expected, msg) {
  const a = JSON.stringify(actual)
  const b = JSON.stringify(expected)
  if (a !== b) throw new Error((msg || '') + '：期望 ' + b + '，实际 ' + a)
}
function ok (v, msg) {
  if (!v) throw new Error(msg || '期望为真')
}

/** 起一个最小的 Page/wx 环境，把页面对象取出来 */
function loadPage (rel) {
  let captured = null
  const modalCalls = []
  const toastCalls = []
  global.wx = {
    showToast: function (o) { toastCalls.push(o) },
    showLoading: function () {},
    hideLoading: function () {},
    showModal: function (o) { modalCalls.push(o) },
    setNavigationBarTitle: function () {},
    navigateBack: function () {},
    navigateTo: function () {},
    redirectTo: function () {},
    setStorageSync: function () {},
    getStorageSync: function () { return null },
  }
  global.getApp = function () { return { globalData: {} } }
  global.Page = function (o) { captured = o }
  const file = path.join(__dirname, '..', rel)
  delete require.cache[require.resolve(file)]
  require(file)

  const page = Object.create(captured)
  page.data = JSON.parse(JSON.stringify(captured.data))
  page.setData = function (patch, cb) {
    Object.keys(patch).forEach(function (k) { page.data[k] = patch[k] })
    if (typeof cb === 'function') cb()
  }
  return { page: page, modals: modalCalls, toasts: toastCalls }
}

const tests = []
function add (name, fn) { tests.push({ name: name, fn: fn }) }

// ================================================================ 回填

add('回填已有比赛时把 matchId 一起写进页面状态', function () {
  const h = loadPage('miniprogram/pages/match-edit/match-edit.js')
  const p = h.page
  p.data.teams = [
    { index: 0, name: 'A 队', members: [{ _id: 's1', name: '张三', level: 3 }] },
    { index: 1, name: 'B 队', members: [{ _id: 's2', name: '李四', level: 3 }] },
  ]
  p._matches = [{
    _id: 'match-42',
    teamAIndex: 0,
    teamBIndex: 1,
    teamAName: 'A 队',
    teamBName: 'B 队',
    scoreA: 1,
    scoreB: 0,
    status: 'live',
    startedAt: 0,
    endedAt: 0,
    notes: '',
    participantsA: [{ _id: 's1', name: '张三' }],
    participantsB: [{ _id: 's2', name: '李四' }],
    points: [{ team: 'A', scorer: { _id: 's1', name: '张三' }, assist: null, t: 30 }],
    mvps: [],
    forfeits: [],
  }]

  p.prefill('match-42')
  // 这一行就是 v1.2.3 的修复点：漏了它，下一次保存会走"新建"，服务端永远报冲突
  eq(p.data.matchId, 'match-42', '回填必须带上 matchId')
  eq(p.data.points.length, 1, '逐分明细要回填')
  eq(p.data.scoreA, 1)
})

add('保存用的载荷带的是回填后的 id，不是空串', function () {
  const h = loadPage('miniprogram/pages/match-edit/match-edit.js')
  const p = h.page
  p.data.teams = [
    { index: 0, name: 'A 队', members: [{ _id: 's1', name: '张三', level: 3 }] },
    { index: 1, name: 'B 队', members: [{ _id: 's2', name: '李四', level: 3 }] },
  ]
  p._matches = [{
    _id: 'match-7',
    teamAIndex: 0,
    teamBIndex: 1,
    teamAName: 'A 队',
    teamBName: 'B 队',
    scoreA: 2,
    scoreB: 1,
    status: 'live',
    startedAt: 0,
    endedAt: 0,
    notes: '',
    participantsA: [{ _id: 's1', name: '张三' }],
    participantsB: [{ _id: 's2', name: '李四' }],
    points: [],
    mvps: [],
    forfeits: [],
  }]
  p.data.fixtureId = 'fx-1'
  p.prefill('match-7')
  const payload = p.buildPayload('live')
  eq(payload.matchId, 'match-7', '载荷里的 matchId 不能是空串')
  eq(payload.fixtureId, 'fx-1')
})

// ================================================================ 冲突处理

add('冲突时有 matchId 就弹「重新载入」选择，没有就不弹', function () {
  const h = loadPage('miniprogram/pages/match-edit/match-edit.js')
  const p = h.page
  p.data.points = [{}, {}, {}]

  const plain = new Error('这场已经有另一条记录')
  plain.code = 'CONFLICT'
  eq(p.handleConflict(plain), false, '没有 detail.matchId 时不该弹窗')

  const withDetail = new Error('这场比赛已经录过战绩了')
  withDetail.code = 'CONFLICT'
  withDetail.detail = { matchId: 'match-9', pointCount: 7 }
  eq(p.handleConflict(withDetail), true, '有 matchId 时应该接管')
  eq(h.modals.length, 1, '要弹一个说明清楚的窗')
  ok(h.modals[0].content.indexOf('已记 7 分') >= 0, '正文要写清对方记了多少分')
  ok(h.modals[0].content.indexOf('本页记的 3 分') >= 0, '正文也要写清本页有多少分')
  eq(h.modals[0].confirmText, '重新载入')
})

add('非冲突的保存失败不会被当成冲突弹窗', function () {
  const h = loadPage('miniprogram/pages/match-edit/match-edit.js')
  const p = h.page
  const e = new Error('网络异常')
  e.code = 'TIMEOUT'
  eq(p.handleConflict(e), false)
  eq(h.modals.length, 0)
})

// ================================================================ 运行

;(function run () {
  for (let i = 0; i < tests.length; i++) {
    try {
      tests[i].fn()
      passed++
    } catch (e) {
      failures.push({ name: tests[i].name, error: e })
    }
  }
  failures.forEach(function (f) {
    console.log('  ✗ ' + f.name)
    console.log('    ' + f.error.message)
  })
  console.log('')
  if (failures.length === 0) {
    console.log('全部通过：' + passed + ' 个用例')
    process.exit(0)
  }
  console.log('通过 ' + passed + ' 个，失败 ' + failures.length + ' 个')
  process.exit(1)
})()
