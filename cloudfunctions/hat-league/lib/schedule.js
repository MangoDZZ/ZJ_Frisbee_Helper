'use strict'

/**
 * 联赛赛程生成（circle method，轮转法）。纯函数，不碰数据库。
 *
 * 为什么不用随机配对：联赛赛程要可解释、可复现，而且必须保证**每支队伍每轮正好一场**。
 * 轮转法是这个问题的教科书解法：固定一支队，其余队循环移位，每轮两两配对。
 *
 * 奇数支队伍时补一个"轮空位"，轮到它的那支队本轮不打——这不是缺陷，是联赛的常态。
 *
 * 双循环 = 单循环再打一遍，主客对调。
 */

const ERR = {
  NOT_ENOUGH_TEAMS: 'NOT_ENOUGH_TEAMS',
  DUPLICATE_TEAM: 'DUPLICATE_TEAM',
  INVALID_GROUP: 'INVALID_GROUP',
  GROUP_TOO_SMALL: 'GROUP_TOO_SMALL',
}

function fail (code, message, detail) {
  return { error: { code: code, message: message, detail: detail || null } }
}

function normalizeIds (raw) {
  const list = Array.isArray(raw) ? raw : []
  const out = []
  for (let i = 0; i < list.length; i++) {
    const id = list[i] === null || list[i] === undefined ? '' : String(list[i]).trim()
    if (!id) continue
    out.push(id)
  }
  return out
}

/**
 * @param {string[]} teamIds 参赛队伍 id（顺序即队伍顺序，会影响具体对阵）
 * @param {object} [opts] { format: 'single'|'double' }
 * @returns {{value: Array<{round:number,seq:number,teamAId:string,teamBId:string}>}|{error:object}}
 */
function buildSchedule (teamIds, opts) {
  const ids = normalizeIds(teamIds)
  const o = opts || {}

  if (ids.length < 2) {
    return fail(ERR.NOT_ENOUGH_TEAMS, '至少需要 2 支队伍才能生成赛程')
  }
  const seen = {}
  for (let i = 0; i < ids.length; i++) {
    if (seen[ids[i]]) {
      return fail(ERR.DUPLICATE_TEAM, '队伍重复出现在赛程里：' + ids[i], { id: ids[i] })
    }
    seen[ids[i]] = true
  }

  const double = o.format === 'double'
  const BYE = '__bye__'
  const ring = ids.slice()
  if (ring.length % 2 === 1) ring.push(BYE)

  const n = ring.length
  const rounds = n - 1
  const half = n / 2
  const single = []

  let order = ring.slice()
  for (let r = 0; r < rounds; r++) {
    let seq = 0
    for (let i = 0; i < half; i++) {
      const a = order[i]
      const b = order[n - 1 - i]
      if (a === BYE || b === BYE) continue
      seq++
      // 交替主客，让同一支队不会连续多轮都是"主队"——实际赛程里这个细节会影响
      // 谁负责带场地、谁负责买水，纯属体验问题，但改起来只有一行。
      const swap = (r + i) % 2 === 1
      single.push({
        round: r + 1,
        seq: seq,
        teamAId: swap ? b : a,
        teamBId: swap ? a : b,
      })
    }
    // 固定第 0 位，其余顺时针轮转
    const fixed = order[0]
    const rest = order.slice(1)
    rest.unshift(rest.pop())
    order = [fixed].concat(rest)
  }

  if (!double) return { value: single }

  const out = single.slice()
  for (let i = 0; i < single.length; i++) {
    const f = single[i]
    out.push({
      round: f.round + rounds,
      seq: f.seq,
      teamAId: f.teamBId,
      teamBId: f.teamAId,
    })
  }
  return { value: out }
}

/** 赛程里出现过的队伍 id，按首次出现顺序。校验"队伍都存在"时用。 */
function teamsInSchedule (fixtures) {
  const list = Array.isArray(fixtures) ? fixtures : []
  const out = []
  for (let i = 0; i < list.length; i++) {
    const f = list[i]
    if (out.indexOf(f.teamAId) < 0) out.push(f.teamAId)
    if (out.indexOf(f.teamBId) < 0) out.push(f.teamBId)
  }
  return out
}

/**
 * 分组循环：每个小组内部各排一个（单/双）循环。
 *
 * 为什么分组要单独一个函数而不是给 buildSchedule 加参数：分组后**轮次是小组内独立的**，
 * A 组第 3 轮和 B 组第 3 轮不是同一批队伍，页面上也要分组显示。硬塞进一个数组会让
 * "第几轮"这件事失去意义。
 *
 * 约束：
 *  - 每个小组至少 2 支队伍（1 支队伍的小组打不了比赛，是无意义的分组）
 *  - 一支队伍只能出现在一个小组里（调用方负责，这里也会校验）
 *
 * @param {Array<{key: string, teamIds: string[]}>} groups
 * @param {object} [opts] { format: 'single'|'double' }
 */
function buildGroupedSchedule (groups, opts) {
  const list = Array.isArray(groups) ? groups : []
  const o = opts || {}
  if (list.length === 0) {
    return fail(ERR.NOT_ENOUGH_TEAMS, '至少要有一个小组才能生成赛程')
  }

  const seen = {}
  const out = []
  for (let i = 0; i < list.length; i++) {
    const g = list[i] || {}
    const key = normalizeIds([g.key])[0] || ''
    if (!key) return fail(ERR.INVALID_GROUP, '第 ' + (i + 1) + ' 个小组没有名称')
    const ids = normalizeIds(g.teamIds)
    if (ids.length < 2) {
      return fail(ERR.GROUP_TOO_SMALL,
        '「' + key + '」组只有 ' + ids.length + ' 支队伍，至少需要 2 支', { group: key })
    }
    for (let j = 0; j < ids.length; j++) {
      if (seen[ids[j]]) {
        return fail(ERR.DUPLICATE_TEAM,
          '队伍 ' + ids[j] + ' 同时出现在「' + seen[ids[j]] + '」和「' + key + '」组', { id: ids[j] })
      }
      seen[ids[j]] = key
    }

    const built = buildSchedule(ids, { format: o.format })
    if (built.error) return built
    for (let j = 0; j < built.value.length; j++) {
      const f = built.value[j]
      out.push({
        group: key,
        round: f.round,
        seq: f.seq,
        teamAId: f.teamAId,
        teamBId: f.teamBId,
      })
    }
  }
  return { value: out }
}

module.exports = {
  ERR: ERR,
  buildSchedule: buildSchedule,
  buildGroupedSchedule: buildGroupedSchedule,
  teamsInSchedule: teamsInSchedule,
}
