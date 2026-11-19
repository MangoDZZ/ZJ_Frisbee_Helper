'use strict'

/**
 * 联赛赛程生成的单元测试。纯函数，无第三方依赖。
 *
 *   node tests/schedule.test.js
 */

const assert = require('assert')
const sched = require('../cloudfunctions/hat-league/lib/schedule.js')

function ok (v, msg) { assert.ok(v, msg) }
function eq (a, b, msg) { assert.strictEqual(a, b, msg) }

function build (ids, format) {
  const r = sched.buildSchedule(ids, { format: format || 'single' })
  ok(!r.error, r.error && r.error.message)
  return r.value
}

function pairKey (a, b) { return [a, b].sort().join('-') }

// ---------------------------------------------------------------- 基本形状

const two = build(['a', 'b'])
eq(two.length, 1, '2 队打 1 场')
eq(two[0].round, 1)
eq(two[0].seq, 1)

const four = build(['a', 'b', 'c', 'd'])
eq(four.length, 6, '4 队单循环 C(4,2)=6 场')
eq(Math.max.apply(null, four.map(function (f) { return f.round })), 3, '4 队 3 轮')

// 每对正好交手一次
const pairs = {}
four.forEach(function (f) { pairs[pairKey(f.teamAId, f.teamBId)] = (pairs[pairKey(f.teamAId, f.teamBId)] || 0) + 1 })
eq(Object.keys(pairs).length, 6)
Object.keys(pairs).forEach(function (k) { eq(pairs[k], 1, k + ' 只应打一次') })

// 同一轮里一支队只能出现一次——这是轮转法的核心不变量
function assertNoDoubleBooking (fixtures, tag) {
  const byRound = {}
  fixtures.forEach(function (f) {
    if (!byRound[f.round]) byRound[f.round] = []
    byRound[f.round].push(f.teamAId, f.teamBId)
  })
  Object.keys(byRound).forEach(function (r) {
    const seen = {}
    byRound[r].forEach(function (id) {
      ok(!seen[id], tag + ' 第 ' + r + ' 轮里 ' + id + ' 出现了两次')
      seen[id] = true
    })
  })
}
assertNoDoubleBooking(four, '4 队')

// ---------------------------------------------------------------- 奇数队（轮空）

const five = build(['a', 'b', 'c', 'd', 'e'])
eq(five.length, 10, '5 队单循环 C(5,2)=10 场')
eq(Math.max.apply(null, five.map(function (f) { return f.round })), 5, '5 队 5 轮')
assertNoDoubleBooking(five, '5 队')
// 每轮正好有一支队轮空（4 场/轮 × 5 轮 之外剩下的那支）
const playedByRound = {}
five.forEach(function (f) {
  playedByRound[f.round] = (playedByRound[f.round] || 0) + 1
})
Object.keys(playedByRound).forEach(function (r) {
  eq(playedByRound[r], 2, '第 ' + r + ' 轮应有 2 场（5 队里 4 队上场）')
})

const seven = build(['1', '2', '3', '4', '5', '6', '7'])
eq(seven.length, 21, '7 队单循环 21 场')
assertNoDoubleBooking(seven, '7 队')

// ---------------------------------------------------------------- 双循环

const double = build(['a', 'b', 'c', 'd'], 'double')
eq(double.length, 12, '4 队双循环 12 场')
eq(Math.max.apply(null, double.map(function (f) { return f.round })), 6, '双循环 6 轮')
assertNoDoubleBooking(double, '双循环')

// 第二轮腿里主客对调：找出 (a,b) 与 (b,a)
const ab = double.filter(function (f) { return f.teamAId === 'a' && f.teamBId === 'b' })
const ba = double.filter(function (f) { return f.teamAId === 'b' && f.teamBId === 'a' })
eq(ab.length, 1)
eq(ba.length, 1)
ok(ba[0].round > ab[0].round, '主客对调的场次在第二轮腿')

// ---------------------------------------------------------------- 校验

ok(sched.buildSchedule(['a']).error, '1 支队不能排赛程')
ok(sched.buildSchedule([]).error, '空列表不能排赛程')
eq(sched.buildSchedule(['a']).error.code, sched.ERR.NOT_ENOUGH_TEAMS)
ok(sched.buildSchedule(['a', 'a']).error, '重复队伍要报错')
eq(sched.buildSchedule(['a', 'a']).error.code, sched.ERR.DUPLICATE_TEAM)

// 空 id 被忽略，不会变成"和空字符串打一场"
const withBlank = build(['a', '', 'b'])
eq(withBlank.length, 1, '空 id 应被忽略')

// ---------------------------------------------------------------- 可复现

const r1 = build(['x', 'y', 'z'])
const r2 = build(['x', 'y', 'z'])
eq(JSON.stringify(r1), JSON.stringify(r2), '同样的输入必须得到同样的赛程')

// teamsInSchedule
assert.deepStrictEqual(sched.teamsInSchedule(r1).sort(), ['x', 'y', 'z'])

console.log('联赛赛程生成测试通过')
