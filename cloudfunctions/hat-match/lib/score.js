'use strict'

/**
 * 积分推导。纯函数，不依赖云环境，可在 Node 里直接测试。
 *
 * 积分刻意不入库，每次按比赛记录实时推导。存一份积分字段就一定会漂移——
 * 改一次比分、删一场比赛、换一次 MVP，存量数字就对不上了。
 *
 * 积分榜是**活动级汇总**：报名在活动层，signupId 就是活动内的人员主键，
 * 所以跨赛事按它合并天然正确，计分过程压根不需要知道分队。
 */

// 规则分值。将来要调分值改这三行即可。
const WIN = 3
const LOSS = 1
const MVP_BONUS = 1
const FORFEIT = -3

/** 累计弃赛达到这个次数，最终积分归零（活动级规则）。 */
const FORFEIT_RESET = 2

/**
 * 单场比赛最多记录多少分（得分记录条数）。正常飞盘一局到 15 分、最多 21 分，
 * 这个上限只是兜住"客户端疯狂提交把文档撑爆"。
 */
const MAX_POINTS_PER_MATCH = 200

/** 得分记录。没有 points 字段的是老比赛（点位明细是 v1.1.0 才加的）。 */
function matchPoints (match) {
  return asArray(match && match.points)
}

/** 这场比赛是否有逐分明细。没有明细的比赛只算积分，不进得分/助攻榜。 */
function hasPoints (match) {
  return matchPoints(match).length > 0
}

/**
 * 比分。明细是唯一来源，但入库时已经把它折算成 scoreA/scoreB 一并存下，
 * 所以这里优先读明细、读不到再退回存量字段——老比赛和积分推导因此都不用改。
 */
function scoresOf (match) {
  const list = matchPoints(match)
  if (list.length > 0) {
    let a = 0
    let b = 0
    for (let i = 0; i < list.length; i++) {
      if (list[i].team === 'A') a++
      else if (list[i].team === 'B') b++
    }
    return { a: a, b: b }
  }
  return { a: match.scoreA, b: match.scoreB }
}

/** 单场比赛的胜负判定。不允许平局，录入时已挡，这里再兜一次底。 */
function winnerOf (match) {
  if (match.scoreA > match.scoreB) return 'A'
  if (match.scoreB > match.scoreA) return 'B'
  return null
}

function asArray (v) { return Array.isArray(v) ? v : [] }

/**
 * 把逐分明细累计到 rowOf 里的人头上，返回场次与总分条数。
 *
 * 只有**有逐分明细**的比赛才统计：老比赛只有比分，分不出谁得了哪一分。
 * 积分榜的"得分+助攻"并列判定和数据页的榜单必须是同一套数，所以两边共用这一处。
 *
 * row 需要具备 goals / assists / total 三个字段。
 */
function accumulatePoints (matches, rowOf) {
  const list = asArray(matches)
  let matchCount = 0
  let pointCount = 0
  for (let m = 0; m < list.length; m++) {
    const pts = matchPoints(list[m])
    if (pts.length === 0) continue
    matchCount++
    for (let i = 0; i < pts.length; i++) {
      pointCount++
      const scorer = rowOf[pts[i].scorer]
      if (scorer) {
        scorer.goals++
        scorer.total++
      }
      const assist = pts[i].assist
      if (assist && rowOf[assist]) {
        rowOf[assist].assists++
        rowOf[assist].total++
      }
    }
  }
  return { matchCount: matchCount, pointCount: pointCount }
}

/**
 * @param {Array}  matches     该活动下所有赛事的比赛记录
 * @param {object} signupsById 活动的全部报名 { [signupId]: { name, gender } }
 * @param {Array}  [adjustments] 随机事件调整 [{ signupIds: [...], delta: N }]
 * @returns {{ rows: Array, totals: object }}
 *
 * 行里不带 level：积分榜对所有人可见，而球员水平是不公开的。
 * 也不带队伍——同一个人在不同赛事属于不同队，汇总层面没有唯一队伍。
 *
 * 行里带 goals / assists / total：**只用于"积分相同时"的并列判定**（v1.1.2），
 * 页面也展示 total 让名次可解释。它不是积分的一部分，别把它加进 points。
 */
function computeStandings (matches, signupsById, adjustments) {
  const byId = signupsById || {}

  // 先给每个报名的人建一行，积分 0。一场没打的人也要出现在榜上。
  const rows = []
  const rowOf = {}
  const ids = Object.keys(byId)
  for (let i = 0; i < ids.length; i++) {
    const id = ids[i]
    const p = byId[id]
    const row = {
      signupId: id,
      name: p ? p.name : '(已退出)',
      gender: p ? p.gender : 'U',
      points: 0,
      // 比赛得来的分与随机事件调整分分开留档，前端可以标"其中事件 +N"
      matchPoints: 0,
      eventDelta: 0,
      eventCount: 0,
      reset: false,
      played: 0,
      won: 0,
      lost: 0,
      mvpCount: 0,
      forfeitCount: 0,
      tournamentCount: 0,
      // 得分 + 助攻：只用来做"积分相同时"的并列判定，也顺便给页面展示用
      goals: 0,
      assists: 0,
      total: 0,
    }
    rowOf[id] = row
    rows.push(row)
  }

  // 记录每个人上过场的赛事，用来算「参加了几场赛事」
  const tourSeen = {}
  function noteTournament (signupId, tournamentId) {
    if (!tournamentId) return
    const key = signupId + '|' + tournamentId
    if (tourSeen[key]) return
    tourSeen[key] = true
    rowOf[signupId].tournamentCount++
  }

  const list = asArray(matches)
  let counted = 0
  for (let m = 0; m < list.length; m++) {
    const match = list[m]
    const winner = winnerOf(match)
    if (winner === null) continue        // 平局不计分（正常录不进来）
    counted++

    const winners = asArray(winner === 'A' ? match.participantsA : match.participantsB)
    const losers = asArray(winner === 'A' ? match.participantsB : match.participantsA)

    for (let i = 0; i < winners.length; i++) {
      const row = rowOf[winners[i]]
      if (!row) continue                 // 不在报名名单里的人直接忽略
      row.points += WIN
      row.played++
      row.won++
      noteTournament(winners[i], match.tournamentId)
    }
    for (let i = 0; i < losers.length; i++) {
      const row = rowOf[losers[i]]
      if (!row) continue
      row.points += LOSS
      row.played++
      row.lost++
      noteTournament(losers[i], match.tournamentId)
    }

    // MVP 由胜方从败方的上场队员里选出，每人额外 +1。
    const mvps = asArray(match.mvpIds)
    for (let i = 0; i < mvps.length; i++) {
      const row = rowOf[mvps[i]]
      if (!row) continue
      row.points += MVP_BONUS
      row.mvpCount++
    }

    // 弃赛人员单独记录：不计该场胜负分，但扣 3 分。
    const forfeits = asArray(match.forfeitIds)
    for (let i = 0; i < forfeits.length; i++) {
      const row = rowOf[forfeits[i]]
      if (!row) continue
      row.points += FORFEIT
      row.forfeitCount++
      noteTournament(forfeits[i], match.tournamentId)
    }
  }

  // 比赛得来的分在这里定格：随机事件调整和"弃赛归零"都在它之上再算。
  rows.forEach(function (row) { row.matchPoints = row.points })

  // ---- 随机事件调整 ----
  // adjustments 是 [{ signupIds: [...], delta: N }]，由已触发的随机事件摊平而来。
  // 名单里已经不在报名表上的人直接忽略（名单被删过），不凭空造行。
  // 同一条事件里重复出现的人只算一次——否则一个手滑的重复能把分数加两遍。
  const adjs = asArray(adjustments)
  for (let i = 0; i < adjs.length; i++) {
    const a = adjs[i] || {}
    const delta = Number(a.delta)
    if (!isFinite(delta) || delta === 0) continue
    const targets = asArray(a.signupIds)
    const seen = {}
    for (let j = 0; j < targets.length; j++) {
      const id = targets[j]
      if (!id || seen[id]) continue
      seen[id] = true
      const row = rowOf[id]
      if (!row) continue
      row.points += delta
      row.eventDelta += delta
      row.eventCount++
    }
  }

  // 活动级规则：累计弃赛两次及以上，最终积分归零。
  // 连随机事件调整一起归零——规则说的是"积分归零"，那就该看到 0 而不是"归零后又加回来"。
  // 事件调整的数额仍然留在 eventDelta 里，前端可以解释这笔分是怎么没的。
  rows.forEach(function (row) {
    if (row.forfeitCount >= FORFEIT_RESET) {
      row.reset = true
      row.points = 0
    }
  })

  // 得分 + 助攻：仅用于"积分相同时"的并列判定，页面也会展示它来解释名次。
  // 与数据页共用 accumulatePoints，两边的数字必须一模一样——否则同一个人在两页
  // 看到的进球数不同，名次就没法解释。
  accumulatePoints(list, rowOf)

  rows.sort(function (a, b) {
    if (b.points !== a.points) return b.points - a.points
    // 积分相同时按"得分 + 助攻"的总数排名（v1.1.2 第 4 条）。
    // 这是唯一一条靠个人数据决定名次的规则，所以排在胜场/MVP 之前。
    if (b.total !== a.total) return b.total - a.total
    if (b.won !== a.won) return b.won - a.won
    if (b.mvpCount !== a.mvpCount) return b.mvpCount - a.mvpCount
    return a.name < b.name ? -1 : a.name > b.name ? 1 : 0
  })

  // 并列同名次：积分、得分+助攻、胜场、MVP 都相同才算并列。
  let lastKey = null
  let lastRank = 0
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i]
    const key = r.points + '/' + r.total + '/' + r.won + '/' + r.mvpCount
    if (key !== lastKey) {
      lastRank = i + 1
      lastKey = key
    }
    r.rank = lastRank
  }

  return {
    rows: rows,
    totals: {
      playerCount: rows.length,
      matchCount: counted,
      playedCount: rows.filter(function (r) { return r.played > 0 }).length,
      eventCount: adjs.length,
      eventResetCount: rows.filter(function (r) { return r.reset }).length,
    },
  }
}

/**
 * 得分 / 助攻统计，活动级汇总。
 *
 * 只统计**有逐分明细**的比赛：老比赛只有比分，分不出谁得了哪一分。所以榜单上的
 * 场次数可能小于积分榜的场次数，返回里用 matchCount / pointCount 把这个差异说清楚，
 * 别让组织者以为"统计漏了"。
 *
 * @param {Array}  matches     该活动下所有赛事的比赛记录
 * @param {object} signupsById 活动的全部报名 { [signupId]: { name, gender } }
 */
function computePointStats (matches, signupsById) {
  const byId = signupsById || {}
  const rows = []
  const rowOf = {}
  const ids = Object.keys(byId)
  for (let i = 0; i < ids.length; i++) {
    const id = ids[i]
    const p = byId[id]
    const row = {
      signupId: id,
      name: p ? p.name : '(已退出)',
      gender: p ? p.gender : 'U',
      goals: 0,
      assists: 0,
      total: 0,
    }
    rowOf[id] = row
    rows.push(row)
  }

  const totals = accumulatePoints(matches, rowOf)

  // 得分优先、再助攻、最后按名字，保证同一份数据每次算出的顺序一致。
  rows.sort(function (a, b) {
    if (b.goals !== a.goals) return b.goals - a.goals
    if (b.assists !== a.assists) return b.assists - a.assists
    return a.name < b.name ? -1 : a.name > b.name ? 1 : 0
  })

  return {
    rows: rows,
    totals: {
      playerCount: rows.length,
      matchCount: totals.matchCount,
      pointCount: totals.pointCount,
    },
  }
}

/**
 * 某个人的得分 / 助攻，含逐场明细。给「我的数据」页用。
 *
 * 返回 null 表示这个 signupId 不在名单里（报名记录被删了）。
 */
function computeMyPoints (matches, signupsById, signupId) {
  const p = signupsById ? signupsById[signupId] : null
  if (!p) return null

  const out = {
    signupId: signupId,
    name: p.name,
    gender: p.gender,
    goals: 0,
    assists: 0,
    total: 0,
    matchCount: 0,
    matches: [],
  }

  const list = asArray(matches)
  for (let m = 0; m < list.length; m++) {
    const match = list[m]
    const pts = matchPoints(match)
    if (pts.length === 0) continue

    let goals = 0
    let assists = 0
    for (let i = 0; i < pts.length; i++) {
      if (pts[i].scorer === signupId) goals++
      if (pts[i].assist && pts[i].assist === signupId) assists++
    }
    if (goals === 0 && assists === 0) continue

    out.goals += goals
    out.assists += assists
    out.matchCount++
    out.matches.push({
      matchId: match._id || '',
      tournamentId: match.tournamentId || '',
      goals: goals,
      assists: assists,
      scoreA: match.scoreA,
      scoreB: match.scoreB,
    })
  }
  out.total = out.goals + out.assists
  return out
}

/** 队伍战绩。只在单场赛事内有意义，所以仍然要传该赛事的分队。 */
function computeTeamRecords (matches, division) {
  const teams = (division && Array.isArray(division.teams)) ? division.teams : []
  const out = teams.map(function (t) {
    return {
      index: t.index,
      name: t.name,
      won: 0,
      lost: 0,
      scoreFor: 0,
      scoreAgainst: 0,
    }
  })
  const byIndex = {}
  out.forEach(function (r) { byIndex[r.index] = r })

  const list = asArray(matches)
  for (let m = 0; m < list.length; m++) {
    const match = list[m]
    const winner = winnerOf(match)
    if (winner === null) continue
    const a = byIndex[match.teamAIndex]
    const b = byIndex[match.teamBIndex]
    if (a) {
      a.scoreFor += match.scoreA
      a.scoreAgainst += match.scoreB
      if (winner === 'A') a.won++
      else a.lost++
    }
    if (b) {
      b.scoreFor += match.scoreB
      b.scoreAgainst += match.scoreA
      if (winner === 'B') b.won++
      else b.lost++
    }
  }
  return out
}

/**
 * 联赛积分榜：按**队伍**汇总胜平负、得分失分与积分。
 *
 * 与 computeTeamRecords 的区别（所以没有合并成一个函数）：
 *  - 联赛的平局是正常结果，必须计入 played/drawn；HAT 的"平局"只可能是比赛中
 *  - 联赛有整队弃权，按一个约定比分判负，而不是个人 -3 分
 *  - 联赛要算积分（胜 3 平 1 负 0，可配置）
 *
 * @param {Array} teams     [{ _id, name }]
 * @param {Array} matchList 已录入的比赛（带 teamAId / teamBId / scoreA / scoreB）
 * @param {Array} fixtures   赛程（只用来读整队弃权：status=finished 且 forfeitTeamId 非空、无 matchId）
 * @param {object} [opts]   { pointsWin, pointsDraw, pointsLoss, forfeitScore }
 */
function computeLeagueTable (teams, matchList, fixtures, opts) {
  const o = opts || {}
  const win = num(o.pointsWin, 3)
  const draw = num(o.pointsDraw, 1)
  const loss = num(o.pointsLoss, 0)
  const forfeitScore = num(o.forfeitScore, 13)

  const rows = []
  const byId = {}
  const list = asArray(teams)
  for (let i = 0; i < list.length; i++) {
    const t = list[i]
    const row = {
      teamId: t._id,
      name: t.name,
      played: 0,
      won: 0,
      drawn: 0,
      lost: 0,
      scoreFor: 0,
      scoreAgainst: 0,
      diff: 0,
      forfeitCount: 0,
      points: 0,
    }
    rows.push(row)
    byId[t._id] = row
  }

  const played = asArray(matchList)
  for (let i = 0; i < played.length; i++) {
    const m = played[i]
    const a = byId[m.teamAId]
    const b = byId[m.teamBId]
    if (!a || !b) continue
    a.played++
    b.played++
    a.scoreFor += m.scoreA
    a.scoreAgainst += m.scoreB
    b.scoreFor += m.scoreB
    b.scoreAgainst += m.scoreA
    if (m.scoreA > m.scoreB) {
      a.won++
      b.lost++
    } else if (m.scoreA < m.scoreB) {
      b.won++
      a.lost++
    } else {
      a.drawn++
      b.drawn++
    }
  }

  const fixturesList = asArray(fixtures)
  for (let i = 0; i < fixturesList.length; i++) {
    const f = fixturesList[i]
    if (!f.forfeitTeamId) continue
    if (f.status !== 'finished') continue
    // 已经录了比赛记录的场次以比赛记录为准，弃权标记不再叠加
    if (f.matchId) continue
    const loserId = f.forfeitTeamId
    const winnerId = loserId === f.teamAId ? f.teamBId : f.teamAId
    const w = byId[winnerId]
    const l = byId[loserId]
    if (!w || !l) continue
    w.played++
    l.played++
    w.scoreFor += forfeitScore
    l.scoreAgainst += forfeitScore
    w.won++
    l.lost++
    l.forfeitCount++
  }

  for (let i = 0; i < rows.length; i++) {
    const r = rows[i]
    r.diff = r.scoreFor - r.scoreAgainst
    r.points = r.won * win + r.drawn * draw + r.lost * loss
  }
  return rows
}

/**
 * 给联赛积分榜排名次。
 *
 * 排序依据（plan v1.2.0 第 6 条，v1.2.4 修正）：积分 → 相互战绩 → 净胜分 → 总得分 → 队名。
 *
 * "相互战绩"只算**并列队伍之间**的比赛（小联赛积分），这是足球/飞盘联赛的通行做法：
 * 用全联赛总分比较会让"欺负弱队刷净胜球"变成最优策略。
 *
 * **但只有迷你联赛完整时才认相互战绩**（v1.2.4）：并列队伍必须两两都交过手、且交手场次
 * 相同，才算"它们之间的比较"有意义。否则会出现这种荒唐结果——6 支队同为 3 分，
 * 其中一支净胜分 +11（全联赛最好）却因为"还没和那几支队伍打过"而 h2h=0，被排到最后。
 * 不完整时直接跳过相互战绩，按净胜分比，与普通积分榜一致。
 *
 * 四项完全相同则并列同名次——不给它硬造一个先后，否则名次会随队伍 id 变。
 *
 * 分组赛（v1.2.1）：传 opts.groupOf（teamId → 组名）时**各小组独立排名**，
 * 名次在每个组内从 1 开始。跨组比积分没有意义——不同组的对手不同，
 * A 组第一和 B 组第一哪个更强只能靠淘汰赛回答，不该由这张表决定。
 */
function rankTeamRows (rows, matchList, opts) {
  const o = opts || {}
  const win = num(o.pointsWin, 3)
  const draw = num(o.pointsDraw, 1)
  const loss = num(o.pointsLoss, 0)
  const played = asArray(matchList)
  const groupOf = o.groupOf && typeof o.groupOf === 'object' ? o.groupOf : null

  const base = asArray(rows).slice()
  // 分组时先按组切片，否则同分的两组队伍会被拉进同一个并列组互相比相互战绩
  let buckets = []
  if (groupOf) {
    const byKey = {}
    for (let i = 0; i < base.length; i++) {
      const key = groupOf[base[i].teamId] || ''
      if (!byKey[key]) {
        byKey[key] = []
        buckets.push(key)
      }
      byKey[key].push(base[i])
    }
    buckets.sort(function (a, b) { return String(a).localeCompare(String(b), 'zh-Hans-CN') })
    buckets = buckets.map(function (k) { return byKey[k] })
  } else {
    buckets.push(base)
  }

  const out = []
  for (let b = 0; b < buckets.length; b++) {
    const group = buckets[b]
    group.sort(function (a, c) { return c.points - a.points })

    const ranked = []
    let i = 0
    while (i < group.length) {
      let j = i
      while (j < group.length && group[j].points === group[i].points) j++
      const tie = group.slice(i, j)
      const peerIds = tie.map(function (x) { return x.teamId })
      // 只有"并列队伍两两交手且场次相同"时，相互战绩才是一个公平的比较口径
      const useH2h = tie.length > 1 && completeMiniLeague(peerIds, played)

      const withH2h = tie.map(function (r) {
        return Object.assign({}, r, {
          h2h: useH2h
            ? headToHeadPoints(r.teamId, peerIds, played, { win: win, draw: draw, loss: loss })
            : 0,
          h2hUsed: useH2h,
        })
      })
      withH2h.sort(function (a, c) {
        if (c.h2h !== a.h2h) return c.h2h - a.h2h
        if (c.diff !== a.diff) return c.diff - a.diff
        if (c.scoreFor !== a.scoreFor) return c.scoreFor - a.scoreFor
        return String(a.name).localeCompare(String(c.name), 'zh-Hans-CN')
      })
      for (let k = 0; k < withH2h.length; k++) ranked.push(withH2h[k])
      i = j
    }

    let rank = 0
    let prevKey = null
    for (let k = 0; k < ranked.length; k++) {
      const r = ranked[k]
      r.diff = r.scoreFor - r.scoreAgainst
      // 没用相互战绩时不要把它写进 key：都是 0，写进去只会让人以为它参与了比较
      const key = [r.points, r.h2hUsed ? r.h2h : '-', r.diff, r.scoreFor].join('|')
      if (key !== prevKey) {
        rank = k + 1
        prevKey = key
      }
      r.rank = rank
      out.push(r)
    }
  }
  return out
}

/**
 * 并列队伍之间是否打完了"完整的迷你联赛"：两两都交过手，且每对场次相同。
 *
 * 只要有一对没打过（赛程还没排完、或者只录了一部分），迷你联赛就不成立——
 * 少打几场的那支队必然 h2h 偏低，这时候用它排序等于按"谁运气好先打完"排名。
 * 场次不相等同样不行：A 跟 B 打了两场、跟 C 只打了一场，A 的 h2h 天然更容易堆高。
 */
function completeMiniLeague (peerIds, matchList) {
  const n = peerIds.length
  if (n < 2) return false
  const index = {}
  for (let i = 0; i < n; i++) index[peerIds[i]] = i

  const count = {}
  for (let i = 0; i < matchList.length; i++) {
    const m = matchList[i]
    const a = index[m.teamAId]
    const b = index[m.teamBId]
    if (a === undefined || b === undefined || a === b) continue
    const key = a < b ? a + '|' + b : b + '|' + a
    count[key] = (count[key] || 0) + 1
  }

  let expect = null
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      const c = count[i + '|' + j] || 0
      if (c === 0) return false
      if (expect === null) expect = c
      else if (c !== expect) return false
    }
  }
  return true
}

/** 一支队在"并列组内部"的积分。 */
function headToHeadPoints (teamId, peerIds, matchList, p) {
  const peers = {}
  for (let i = 0; i < peerIds.length; i++) peers[peerIds[i]] = true
  let pts = 0
  for (let i = 0; i < matchList.length; i++) {
    const m = matchList[i]
    let mine = null
    let theirs = null
    if (m.teamAId === teamId) {
      mine = m.scoreA
      theirs = m.scoreB
    } else if (m.teamBId === teamId) {
      mine = m.scoreB
      theirs = m.scoreA
    } else {
      continue
    }
    const other = m.teamAId === teamId ? m.teamBId : m.teamAId
    if (!peers[other]) continue
    if (mine > theirs) pts += p.win
    else if (mine === theirs) pts += p.draw
    else pts += p.loss
  }
  return pts
}

function num (v, fallback) {
  const n = Number(v)
  return isFinite(n) ? n : fallback
}

module.exports = {
  WIN: WIN,
  LOSS: LOSS,
  MVP_BONUS: MVP_BONUS,
  FORFEIT: FORFEIT,
  FORFEIT_RESET: FORFEIT_RESET,
  MAX_POINTS_PER_MATCH: MAX_POINTS_PER_MATCH,
  matchPoints: matchPoints,
  hasPoints: hasPoints,
  scoresOf: scoresOf,
  winnerOf: winnerOf,
  computeStandings: computeStandings,
  computePointStats: computePointStats,
  computeMyPoints: computeMyPoints,
  computeTeamRecords: computeTeamRecords,
  computeLeagueTable: computeLeagueTable,
  rankTeamRows: rankTeamRows,
  completeMiniLeague: completeMiniLeague,
}
