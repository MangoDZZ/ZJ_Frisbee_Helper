'use strict'

/**
 * 比赛战绩与积分云函数。
 *
 * 比赛挂在**赛事**上；积分榜是**活动级汇总**（把该活动下所有赛事的得分按人合并）。
 * 组织者（含管理员）可以录战绩、看积分，角色增删仍由 hat-admin 单独限制给管理员。
 *
 * 积分不入库，每次由比赛记录实时推导（见 lib/score.js）。校验在这里从严，
 * 因为任何一条录错的比赛都会变成一个说不通的积分，而且事后很难发现。
 */

const cloud = require('wx-server-sdk')

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })

const common = require('./lib/common.js')
const eventConfig = require('./lib/event-config.js')
const score = require('./lib/score.js')
const roles = require('./lib/roles.js')
const store = require('./lib/store.js')
const matchRules = require('./lib/match-rules.js')

const db = cloud.database()
const divisions = db.collection('divisions')
const tournaments = db.collection('tournaments')
const matches = db.collection('matches')
const signups = db.collection('signups')
// 联赛：赛程挂 fixture，双方是持久队伍（见 hat-league）
const leagueTeams = db.collection('leagueTeams')
const leagueFixtures = db.collection('leagueFixtures')
// 随机事件：randomEvents 是事件池（定义），randomDraws 是已触发的记录
const randomEvents = db.collection('randomEvents')
const randomDraws = db.collection('randomDraws')

const ok = common.ok
const err = common.err
const ensureEnvelope = common.ensureEnvelope
const trimStr = common.trimStr
const asInt = common.asInt
const fetchAll = common.fetchAll
const fetchByIds = common.fetchByIds
const removeWhere = common.removeWhere

const MAX_MVP = 2
const MAX_MATCHES = 200
const MAX_NOTES = 200

/**
 * 补记时间戳的容差（秒）。设备时钟与服务器时钟有几十秒偏差很正常，
 * 离线记了几分钟再一起提交也很正常，所以上界放宽 60 秒；下界与"递增"是硬规则。
 */
const CLOCK_SLACK_SEC = 60

/**
 * 单分"比赛用时"的上限（秒）。6 小时，远大于任何真实比赛。
 *
 * 必须有这个上限：新比赛的开表时刻是**从最后一分倒推**出来的（这样离线记的
 * 分钟数不会丢），所以不设上限的话客户端传 t=99999 服务端也会照着倒推，
 * 时间轴就变成了天文数字。
 */
const MAX_POINT_SEC = 6 * 3600

/** 随机事件：池子上限、单次说明长度、效果绝对值上限、一次最多返回多少条触发记录 */
const MAX_RANDOM_EVENTS = 100
const MAX_EVENT_TEXT = 60
const MAX_EVENT_DELTA = 10
const MAX_DRAW_LIST = 200

async function loadPublishedDivision (tournamentId) {
  const res = await divisions.where({ tournamentId: tournamentId, published: true })
    .orderBy('version', 'desc').limit(1).get()
  const div = res.data && res.data[0]
  if (!div) {
    return { error: err('DIVISION_NOT_PUBLISHED', '请先完成分队并发布，再记录比赛') }
  }
  return { value: div }
}

async function loadMatchesOfTournament (tournamentId) {
  const res = await matches.where({ tournamentId: tournamentId })
    .orderBy('createTime', 'asc').limit(MAX_MATCHES).get()
  return res.data || []
}

/** 活动下所有赛事的比赛，用于汇总积分榜。 */
async function loadMatchesOfEvent (eventId) {
  return fetchAll(function () {
    return matches.where({ eventId: eventId }).orderBy('createTime', 'asc')
  }, { label: '活动全部比赛' })
}

/**
 * 活动下每个赛事的最新一份分队，{ [tournamentId]: division }。
 *
 * publishedOnly 为 true 时只看已发布的——参与者不该从摘要里读到组织者还没定稿的分队。
 * 按 version 升序遍历，后写入的覆盖前面的，所以拿到的就是最新版本。
 */
async function loadDivisionByTournament (eventId, publishedOnly) {
  const cond = { eventId: eventId }
  if (publishedOnly) cond.published = true
  const rows = await fetchAll(function () {
    return divisions.where(cond).orderBy('version', 'asc')
  }, { label: '分组记录' })
  const byTour = {}
  for (let i = 0; i < rows.length; i++) {
    if (rows[i].tournamentId) byTour[rows[i].tournamentId] = rows[i]
  }
  return byTour
}

/**
 * 校验一场比赛的全部字段。抽出来是因为 saveMatch 新建和更新都要用，
 * 两边各写一份一定会漂移。
 *
 * 比分有两个来源：
 *  - 有 points 明细时，比分由明细条数**算出来**，客户端传来的 scoreA/scoreB 一概不采信
 *  - 没有明细时，沿用客户端手填的 scoreA/scoreB（v1.1.0 之前的老前端走这条路）
 * 这样新旧前端都能提交，明细也不会和比分对不上。
 *
 * @param {boolean} [allowDraw] 是否允许平局。**比赛中（live）必须允许**：
 *   记分过程中比分本来就会反复持平，不允许的话自动暂存会一直失败，闪退就丢数据。
 *   比赛结束（finished）仍然不允许平局。
 */
function validateMatch (d, division, allowDraw, opts) {
  const o = opts || {}
  // 联赛不设 MVP、不用个人弃赛：一人一队、出场也不均匀，个人荣誉没有比较意义。
  // 服务端直接忽略这两项——旧前端就算传上来也不会落库。
  if (o.noMvp) d = Object.assign({}, d, { mvpIds: [], forfeitIds: [] })
  const minLineup = o.minLineupSize && o.minLineupSize > 0 ? o.minLineupSize : 1

  const teams = division.teams || []

  const a = asInt(d.teamAIndex)
  const b = asInt(d.teamBIndex)
  if (a === null || !teams[a]) return { error: err('INVALID_INPUT', '甲方队伍不存在') }
  if (b === null || !teams[b]) return { error: err('INVALID_INPUT', '乙方队伍不存在') }
  if (a === b) return { error: err('INVALID_INPUT', '两支队伍不能是同一队') }

  // 上场名单必须是该队队员的子集，否则会把别队的人算进积分。
  function pickParticipants (raw, teamIndex, label) {
    const allowed = teams[teamIndex].memberIds || []
    const list = Array.isArray(raw) ? raw : []
    const out = []
    for (let i = 0; i < list.length; i++) {
      const id = trimStr(list[i])
      if (!id) continue
      if (allowed.indexOf(id) < 0) {
        return { error: err('INVALID_PARTICIPANT',
          label + '的上场名单里有不属于该队的人', { id: id, teamIndex: teamIndex }) }
      }
      if (out.indexOf(id) < 0) out.push(id)
    }
    if (out.length === 0) {
      return { error: err('INVALID_INPUT', label + '至少要有 1 名上场队员') }
    }
    return { value: out }
  }

  const pa = pickParticipants(d.participantsA, a, '甲方')
  if (pa.error) return pa
  const pb = pickParticipants(d.participantsB, b, '乙方')
  if (pb.error) return pb

  if (minLineup > 1) {
    if (pa.value.length < minLineup) {
      return {
        error: err('LINEUP_TOO_SMALL',
          '甲方上场人数不能少于 ' + minLineup + ' 人（当前 ' + pa.value.length + ' 人）',
          { side: 'A', count: pa.value.length, min: minLineup }),
      }
    }
    if (pb.value.length < minLineup) {
      return {
        error: err('LINEUP_TOO_SMALL',
          '乙方上场人数不能少于 ' + minLineup + ' 人（当前 ' + pb.value.length + ' 人）',
          { side: 'B', count: pb.value.length, min: minLineup }),
      }
    }
  }

  // ---- 比分与逐分明细 ----
  const rawPoints = Array.isArray(d.points) ? d.points : []
  const points = []
  let scoreA = asInt(d.scoreA)
  let scoreB = asInt(d.scoreB)

  if (rawPoints.length > 0) {
    if (rawPoints.length > score.MAX_POINTS_PER_MATCH) {
      return { error: err('INVALID_INPUT', '一场最多记录 ' + score.MAX_POINTS_PER_MATCH + ' 分') }
    }
    for (let i = 0; i < rawPoints.length; i++) {
      const p = rawPoints[i] || {}
      const team = p.team === 'A' ? 'A' : p.team === 'B' ? 'B' : null
      if (!team) {
        return { error: err('INVALID_POINT', '第 ' + (i + 1) + ' 分的得分队伍不对') }
      }
      const participants = team === 'A' ? pa.value : pb.value
      const label = team === 'A' ? '甲方' : '乙方'

      const scorer = trimStr(p.scorer)
      if (!scorer) return { error: err('INVALID_POINT', '第 ' + (i + 1) + ' 分没有填得分队员') }
      // 得分队员必须是这一队**上过场**的人，否则会把没打的人算进数据。
      if (participants.indexOf(scorer) < 0) {
        return {
          error: err('INVALID_POINT',
            '第 ' + (i + 1) + ' 分的得分队员不在' + label + '的上场名单里', { id: scorer }),
        }
      }

      let assist = null
      if (p.assist !== null && p.assist !== undefined && p.assist !== '') {
        assist = trimStr(p.assist)
        if (participants.indexOf(assist) < 0) {
          return {
            error: err('INVALID_POINT',
              '第 ' + (i + 1) + ' 分的助攻队员不在' + label + '的上场名单里', { id: assist }),
          }
        }
        // 自己助攻自己不算助攻——真发生这种数据，宁可直接报错让人改。
        if (assist === scorer) {
          return { error: err('INVALID_POINT', '第 ' + (i + 1) + ' 分的得分和助攻不能是同一个人') }
        }
      }

      // 得分时刻：**相对开表的秒数**，不是绝对时间。设备时钟可能差好几分钟，
      // 用相对秒数就不受这个影响；没开表的比赛（事后补记）不带 t。
      let t = null
      if (p.t !== null && p.t !== undefined && p.t !== '') {
        t = asInt(p.t)
        if (t === null || t < 0) {
          return {
            error: err('INVALID_POINT', '第 ' + (i + 1) + ' 分的比赛用时不对', { t: p.t }),
          }
        }
        if (t > MAX_POINT_SEC) {
          return {
            error: err('INVALID_POINT',
              '第 ' + (i + 1) + ' 分的比赛用时超过了 ' + (MAX_POINT_SEC / 3600) + ' 小时',
              { t: t }),
          }
        }
      }

      points.push({ team: team, scorer: scorer, assist: assist, t: t })
    }
    scoreA = points.filter(function (p) { return p.team === 'A' }).length
    scoreB = points.filter(function (p) { return p.team === 'B' }).length
  } else {
    if (scoreA === null || scoreA < 0) {
      return { error: err('INVALID_INPUT', '甲方比分要是非负整数（或逐分记录得分明细）') }
    }
    if (scoreB === null || scoreB < 0) {
      return { error: err('INVALID_INPUT', '乙方比分要是非负整数（或逐分记录得分明细）') }
    }
  }

  // 比赛中允许平局：这一分记完正好打成平手是常态，不能让暂存失败。
  if (scoreA === scoreB && !allowDraw) {
    return {
      error: err('DRAW_NOT_ALLOWED',
        rawPoints.length > 0
          ? '当前记录是平局，请把分出胜负的每一分都记上'
          : '不允许平局，请填写分出胜负的比分'),
    }
  }

  // 弃赛人员必须属于本场两队，且不能同时记为上场人员。
  const allowedForfeit = (teams[a].memberIds || []).concat(teams[b].memberIds || [])
  const rawForfeit = Array.isArray(d.forfeitIds) ? d.forfeitIds : []
  const forfeitIds = []
  for (let i = 0; i < rawForfeit.length; i++) {
    const id = trimStr(rawForfeit[i])
    if (!id) continue
    if (allowedForfeit.indexOf(id) < 0) {
      return { error: err('INVALID_FORFEIT', '弃赛人员不属于本场对阵队伍', { id: id }) }
    }
    if (pa.value.indexOf(id) >= 0 || pb.value.indexOf(id) >= 0) {
      return { error: err('INVALID_FORFEIT', '弃赛人员不能同时出现在上场名单中', { id: id }) }
    }
    if (forfeitIds.indexOf(id) >= 0) {
      return { error: err('INVALID_INPUT', '同一个人不能重复登记弃赛', { id: id }) }
    }
    forfeitIds.push(id)
  }

  // 注：这里不需要再检查"弃赛的人不能还得过分"。得分队员必须是上场名单里的人，
  // 而弃赛的人按上面这条规则不可能在上场名单里，两个不变量合起来已经把这种情况排除了。

  // MVP 由胜方从败方的上场队员里选，所以只能落在败方且必须上过场。
  // 比分持平时（只可能是比赛中）没有"败方"，此时不做这一项判定，只要求是上场队员：
  // 否则记分员在阶段三重选过 MVP、又回阶段二记了一分打成平手，自动暂存就会整个失败。
  const decided = scoreA !== scoreB
  const loserParticipants = decided
    ? (scoreA > scoreB ? pb.value : pa.value)
    : pa.value.concat(pb.value)
  const rawMvp = Array.isArray(d.mvpIds) ? d.mvpIds : []
  const mvpIds = []
  for (let i = 0; i < rawMvp.length; i++) {
    const id = trimStr(rawMvp[i])
    if (!id) continue
    if (mvpIds.indexOf(id) >= 0) {
      return { error: err('INVALID_INPUT', '同一个人不能被选为两次 MVP', { id: id }) }
    }
    if (loserParticipants.indexOf(id) < 0) {
      return {
        error: err('INVALID_MVP',
          decided ? 'MVP 只能从败方的上场队员里选' : 'MVP 只能是本场上了场的队员', { id: id }),
      }
    }
    mvpIds.push(id)
  }
  if (mvpIds.length > MAX_MVP) {
    return { error: err('INVALID_INPUT', '最多只能选 ' + MAX_MVP + ' 名 MVP') }
  }

  return {
    value: {
      teamAIndex: a,
      teamBIndex: b,
      scoreA: scoreA,
      scoreB: scoreB,
      points: points,
      participantsA: pa.value,
      participantsB: pb.value,
      mvpIds: mvpIds,
      forfeitIds: forfeitIds,
    },
  }
}

/** 比赛状态。老记录没有 status，按"已结束"对待——否则历史数据会从积分榜上消失。 */
function matchStatus (v) {
  return v === 'live' ? 'live' : 'finished'
}

// ---------------------------------------------------------------- 随机事件

/**
 * 校验事件池。覆盖式保存，和 setConstraints 一个路子：整份提交，不做增量，
 * 避免两边状态不一致。
 */
function validateEventPool (raw, signupsById) {
  const list = Array.isArray(raw) ? raw : []
  if (list.length > MAX_RANDOM_EVENTS) {
    return { error: err('INVALID_INPUT', '随机事件不要超过 ' + MAX_RANDOM_EVENTS + ' 条') }
  }

  const clean = []
  for (let i = 0; i < list.length; i++) {
    const c = list[i] || {}
    const text = trimStr(c.text)
    if (!text) return { error: err('INVALID_INPUT', '第 ' + (i + 1) + ' 条缺少事件说明') }
    if (text.length > MAX_EVENT_TEXT) {
      return { error: err('INVALID_INPUT', '第 ' + (i + 1) + ' 条说明不要超过 ' + MAX_EVENT_TEXT + ' 个字') }
    }

    const delta = asInt(c.delta)
    if (delta === null || delta === 0) {
      return { error: err('INVALID_INPUT', '第 ' + (i + 1) + ' 条的效果要是非 0 整数') }
    }
    if (Math.abs(delta) > MAX_EVENT_DELTA) {
      return { error: err('INVALID_INPUT', '第 ' + (i + 1) + ' 条的效果最大 ±' + MAX_EVENT_DELTA) }
    }

    const rawIds = Array.isArray(c.signupIds) ? c.signupIds : []
    const ids = []
    for (let j = 0; j < rawIds.length; j++) {
      const id = trimStr(rawIds[j])
      if (!id) continue
      if (!signupsById[id]) {
        return { error: err('UNKNOWN_PLAYER', '第 ' + (i + 1) + ' 条引用了不存在的报名记录：' + id, { id: id }) }
      }
      if (ids.indexOf(id) < 0) ids.push(id)
    }
    // 触发名单至少 1 人：没有对象的加分/减分没有意义
    if (ids.length === 0) {
      return { error: err('INVALID_INPUT', '第 ' + (i + 1) + ' 条至少要选 1 个触发的人') }
    }
    clean.push({ text: text, delta: delta, signupIds: ids })
  }
  return { value: clean }
}

/** 已触发的记录，按时间正序（老的在前）。 */
async function loadDraws (eventId) {
  return fetchAll(function () {
    return randomDraws.where({ eventId: eventId }).orderBy('createTime', 'asc')
  }, { label: '随机事件触发记录' })
}

/**
 * 把触发记录摊平成积分调整。
 *
 * 只取 signupIds 和 delta：computeStandings 只关心"谁加/减了多少"。
 */
function drawsToAdjustments (draws) {
  return (draws || []).map(function (d) {
    return { signupIds: d.signupIds || [], delta: d.delta }
  })
}

/** 触发记录补上人名，供页面直接渲染。 */
function decorateDraw (d, byId) {
  return {
    _id: d._id,
    text: d.text,
    delta: d.delta,
    deltaText: (d.delta > 0 ? '+' : '') + d.delta,
    names: (d.signupIds || []).map(function (id) {
      const p = byId[id]
      return p ? p.name : '(已退出)'
    }),
    createTime: d.createTime,
  }
}

/** 把一条比赛记录补上队名和人名。不带 level——球员水平不公开。 */
function decorateMatch (m, division, byId) {
  const teams = division.teams || []
  function nameOf (id) {
    const p = byId[id]
    return { _id: id, name: p ? p.name : '(已退出)' }
  }
  const teamA = teams[m.teamAIndex] || { name: '已失效的队' }
  const teamB = teams[m.teamBIndex] || { name: '已失效的队' }
  const startedAt = m.startedAt || 0
  return {
    _id: m._id,
    teamAIndex: m.teamAIndex,
    teamBIndex: m.teamBIndex,
    teamAName: teamA.name,
    teamBName: teamB.name,
    scoreA: m.scoreA,
    scoreB: m.scoreB,
    status: matchStatus(m.status),
    hasPoints: score.hasPoints(m),
    // 开表/结束时刻给时间轴用；老比赛没有这两个字段，前端按"没有时间轴"处理
    startedAt: startedAt,
    endedAt: m.endedAt || 0,
    notes: m.notes || '',
    points: (m.points || []).map(function (p) {
      const t = typeof p.t === 'number' ? p.t : null
      return {
        team: p.team,
        scorer: nameOf(p.scorer),
        assist: p.assist ? nameOf(p.assist) : null,
        // 得分时刻：t 是相对开表的秒数（时间轴按它画），at 是绝对毫秒（页面上显示）
        t: t,
        at: t !== null && startedAt ? startedAt + t * 1000 : 0,
      }
    }),
    winner: score.winnerOf(m),
    participantsA: (m.participantsA || []).map(nameOf),
    participantsB: (m.participantsB || []).map(nameOf),
    mvps: (m.mvpIds || []).map(nameOf),
    forfeits: (m.forfeitIds || []).map(nameOf),
    createTime: m.createTime,
    updateTime: m.updateTime,
    createdBy: m.createdBy || '',
  }
}

/**
 * 一场比赛需要的"上下文"：双方是谁、名单从哪来、规则是什么。
 *
 * HAT 与联赛在这里分道，**下游一行不用改**：
 *  - HAT：赛事 → 已发布的分队 → teams[i].memberIds
 *  - 联赛：赛程 → 两支持久队伍 → 各自的报名名单
 *
 * 联赛的这支"虚拟分队"只活在这一次校验里，绝不落库：落库的话，以后没人能解释
 * "联赛的分队记录是从哪来的"，而重新分队、发布这些动作对它毫无意义。
 *
 * @returns {{value:{evt,division,fixture,tour,rules,league,minLineupSize,noMvp}}|{error}}
 */
async function resolveMatchContext (d) {
  const fixtureId = trimStr(d.fixtureId)

  if (!fixtureId) {
    const t = await store.loadTournament(db, d.tournamentId)
    if (t.error) return t
    const dv = await loadPublishedDivision(t.value.tournament._id)
    if (dv.error) return dv
    return {
      value: {
        tour: t.value.tournament,
        evt: t.value.evt,
        division: dv.value,
        fixture: null,
        rules: matchRules.normalizeRules(t.value.tournament.matchRules),
        league: false,
        minLineupSize: 1,
        noMvp: false,
      },
    }
  }

  const res = await leagueFixtures.doc(fixtureId).get().catch(function () { return null })
  if (!res || !res.data) return { error: err('NOT_FOUND', '这场比赛不存在或已被删除') }
  const fixture = Object.assign({ _id: fixtureId }, res.data)

  const e = await store.loadEvent(db, fixture.eventId)
  if (e.error) return e
  const evt = e.value
  if (!eventConfig.isLeague(evt)) {
    return { error: err('INVALID_INPUT', '这个活动不是联赛，不能按赛程记录比赛') }
  }
  if (fixture.status === 'cancelled') {
    return { error: err('FIXTURE_CANCELLED', '这场比赛已取消') }
  }
  if (fixture.forfeitTeamId) {
    return { error: err('FIXTURE_FORFEITED', '这场比赛已登记整队弃权，不能再录战绩') }
  }

  const cfg = eventConfig.normalizeLeagueConfig(evt.leagueConfig, eventConfig.typeOf(evt))
  const teamRows = await fetchByIds(db, 'leagueTeams', [fixture.teamAId, fixture.teamBId])
  const byId = {}
  for (let i = 0; i < teamRows.length; i++) byId[teamRows[i]._id] = teamRows[i]
  const teamA = byId[fixture.teamAId]
  const teamB = byId[fixture.teamBId]
  if (!teamA || !teamB) return { error: err('NOT_FOUND', '赛程里的队伍已被解散') }

  const rosterRows = await fetchAll(function () {
    return signups.where({
      eventId: evt._id,
      status: 'signed',
      teamId: db.command.in([teamA._id, teamB._id]),
    }).orderBy('createTime', 'asc')
  }, { label: '联赛队伍名单' })
  const rosterOf = {}
  for (let i = 0; i < rosterRows.length; i++) {
    const s = rosterRows[i]
    if (!rosterOf[s.teamId]) rosterOf[s.teamId] = []
    rosterOf[s.teamId].push(s._id)
  }

  return {
    value: {
      tour: null,
      evt: evt,
      fixture: fixture,
      division: {
        teams: [
          { index: 0, name: teamA.name, memberIds: rosterOf[teamA._id] || [] },
          { index: 1, name: teamB.name, memberIds: rosterOf[teamB._id] || [] },
        ],
      },
      // 单场覆盖（ruleOverride）优先，其次是联赛级默认。都没有就用 match-rules 默认值
      rules: matchRules.normalizeRules(fixture.ruleOverride || cfg.matchRules),
      league: true,
      minLineupSize: cfg.minLineupSize,
      noMvp: true,
    },
  }
}

/**
 * 联赛积分榜的数据：参赛队伍 + 赛程（赛程用来读整队弃权）。
 *
 * 参与者只需要队伍名和战绩，所以这里不碰任何人的报名信息——联赛没有水平，
 * 也不该把名单发出去。
 */
async function loadLeagueBoardData (evt, isOrganizer) {
  const teams = await fetchAll(function () {
    return leagueTeams.where({ eventId: evt._id }).orderBy('createTime', 'asc')
  }, { label: '联赛队伍' })
  const accepted = teams.filter(function (t) {
    return t.status === 'approved' || t.status === 'locked'
  })
  const fixtures = await fetchAll(function () {
    return leagueFixtures.where({ eventId: evt._id })
  }, { label: '联赛赛程' })

  // 队伍都没建起来时给一句能解释得通的提示，而不是一张空表
  if (accepted.length === 0 && !isOrganizer) {
    return { error: err('NO_TEAMS', '还没有审核通过的队伍，暂时没有积分榜') }
  }
  return { value: { teams: accepted, fixtures: fixtures } }
}

function buildLeagueBoard (evt, data, rows, liveCount, isOrganizer) {
  const cfg = eventConfig.normalizeLeagueConfig(evt.leagueConfig, eventConfig.typeOf(evt))
  const raw = score.computeLeagueTable(data.teams, rows, data.fixtures, cfg)

  // 分组：各小组独立排名（跨组比积分没有意义，见 rankTeamRows 的注释）
  const groupOf = {}
  const groupKeys = []
  for (let i = 0; i < data.teams.length; i++) {
    const g = data.teams[i].group || ''
    groupOf[data.teams[i]._id] = g
    if (g && groupKeys.indexOf(g) < 0) groupKeys.push(g)
  }
  groupKeys.sort(function (a, b) { return a.localeCompare(b, 'zh-Hans-CN') })
  const hasGroups = groupKeys.length > 0

  const ranked = score.rankTeamRows(raw, rows, Object.assign({}, cfg, {
    groupOf: hasGroups ? groupOf : null,
  }))

  return {
    mode: 'league',
    eventType: eventConfig.typeOf(evt),
    isOrganizer: isOrganizer,
    eventName: evt.name,
    tournamentCount: 0,
    matchCount: rows.length,
    liveMatchCount: liveCount,
    teamCount: data.teams.length,
    hasGroups: hasGroups,
    groups: groupKeys,
    teams: ranked.map(function (t) {
      return {
        teamId: t.teamId,
        name: t.name,
        group: hasGroups ? (groupOf[t.teamId] || '') : '',
        rank: t.rank,
        played: t.played,
        won: t.won,
        drawn: t.drawn,
        lost: t.lost,
        scoreFor: t.scoreFor,
        scoreAgainst: t.scoreAgainst,
        diff: t.diff,
        forfeitCount: t.forfeitCount,
        points: t.points,
      }
    }),
    rules: {
      win: cfg.pointsWin,
      draw: cfg.pointsDraw,
      loss: cfg.pointsLoss,
      forfeitScore: cfg.forfeitScore,
    },
  }
}

/**
 * 联赛的"比赛记录上下文"。HAT 从已发布的**分队**拿双方名单，联赛从**赛程**拿，
 * 两者都只是"两支队的名字 + 可上场的人"，所以比赛页的后续流程完全一样。
 */
async function buildLeagueMatchContext (ctx) {
  const evt = ctx.evt
  const division = ctx.division
  const fixture = ctx.fixture

  const ids = (division.teams[0].memberIds || []).concat(division.teams[1].memberIds || [])
  const byId = {}
  if (ids.length > 0) {
    const rows = await fetchByIds(db, 'signups', ids)
    for (let i = 0; i < rows.length; i++) {
      // 联赛不公开水平，这里也不返回：比赛页不需要它
      byId[rows[i]._id] = { _id: rows[i]._id, name: rows[i].name, gender: rows[i].gender }
    }
  }

  const existing = await matches.where({ fixtureId: fixture._id }).limit(1).get()
  const rec = (existing.data && existing.data[0]) || null

  return {
    eventId: evt._id,
    eventType: eventConfig.typeOf(evt),
    canSeeLevel: false,
    tournamentName: '第 ' + fixture.round + ' 轮',
    fixture: {
      _id: fixture._id,
      round: fixture.round,
      seq: fixture.seq,
      scheduledAt: fixture.scheduledAt || 0,
      venue: fixture.venue || '',
      status: fixture.status || 'scheduled',
    },
    division: {
      teams: division.teams.map(function (t) {
        return {
          index: t.index,
          name: t.name,
          members: t.memberIds.map(function (id) {
            return byId[id] || { _id: id, name: '(已退出)', gender: 'U' }
          }),
        }
      }),
    },
    rules: ctx.rules,
    minLineupSize: ctx.minLineupSize,
    // 与 listMatches 同形状，match-edit 的回填逻辑不用为联赛写第二套
    list: rec ? [decorateMatch(rec, division, byId)] : [],
  }
}

/** 录战绩的权限：组织者、管理员，以及活动的创建者。 */
function requireManage (evt, r) {
  if (!roles.canManageEvent(r, evt)) {
    return err('FORBIDDEN', '只有组织者或管理员可以录入比赛')
  }
  return null
}

/**
 * 经典 HAT 的名次：按队伍列胜负与净胜分。
 *
 * 这类赛事一个活动只有一个赛事、一份分队，所以名次就是"哪支队伍赢得多"，
 * 而不是"谁的积分高"。比赛记录本身与个人积分赛完全相同，所以数据来源不变，
 * 只是换了个聚合口径（lib/score.js 的 computeTeamRecords，比赛列表页也在用）。
 *
 * 排序刻意按**队伍序号**而不是按胜负：分发名单就是按序号念的，人到现场要能
 * 一眼找到自己队；谁第一由胜负列自己说话。
 */
async function teamLeaderboard (evt, allMatches, liveCount, isOrganizer) {
  const res = await tournaments.where({ eventId: evt._id })
    .orderBy('createTime', 'asc').limit(1).get()
  const tour = (res.data && res.data[0]) || null

  let division = null
  if (tour) {
    // 与比赛列表页同口径：管理身份看最新一份，其他人只看已发布的
    const byTour = await loadDivisionByTournament(evt._id, !isOrganizer)
    division = byTour[tour._id] || null
  }
  const mine = tour
    ? allMatches.filter(function (m) { return m.tournamentId === tour._id })
    : []
  const records = division ? score.computeTeamRecords(mine, division) : []
  records.sort(function (a, b) { return a.index - b.index })

  return {
    mode: 'team',
    eventType: eventConfig.TYPE_CLASSIC,
    isOrganizer: isOrganizer,
    eventName: evt.name,
    tournamentName: tour ? tour.name : '',
    tournamentCount: tour ? 1 : 0,
    // 有赛事但没分队时，页面要能说清"还没分队"而不是显示一个空表
    hasDivision: !!division,
    liveMatchCount: liveCount,
    matchCount: mine.length,
    teams: records.map(function (t) {
      return {
        index: t.index,
        name: t.name,
        played: t.won + t.lost,
        won: t.won,
        lost: t.lost,
        scoreFor: t.scoreFor,
        scoreAgainst: t.scoreAgainst,
        diff: t.scoreFor - t.scoreAgainst,
      }
    }),
  }
}

/**
 * 联赛：把比赛状态镜像到赛程上。
 *
 * 赛程页要能一眼看出"哪些打完了"，所以 fixture.status / matchId 是比赛记录的镜像。
 * 写失败只记日志、不打断保存——比赛记录才是权威数据，赛程状态下次保存时会再同步。
 */
async function syncFixtureStatus (fixture, status, now, matchId) {
  if (!fixture) return
  const patch = {
    status: status === 'live' ? 'live' : 'finished',
    updateTime: now,
  }
  if (matchId) patch.matchId = matchId
  if (status === 'finished') patch.finishedAt = now
  await leagueFixtures.doc(fixture._id).update({ data: patch }).catch(function (e) {
    console.error('[hat-match] 同步赛程状态失败 fixtureId=' + fixture._id, e)
  })
}

const actions = {
  async saveMatch (d, r) {
    const ctx = await resolveMatchContext(d)
    if (ctx.error) return ctx.error
    const evt = ctx.value.evt
    const division = ctx.value.division
    const fixture = ctx.value.fixture
    const tour = ctx.value.tour

    const forbidden = requireManage(evt, r)
    if (forbidden) return forbidden

    // 比赛状态：赛中就存成 live，结束时存 finished。老前端不传，按 finished 处理。
    const status = matchStatus(d.status)

    // 联赛的平局是正常结果（平局各得 1 分），所以 finished 也必须允许平局；
    // HAT 只有"比赛中"允许，结束的比赛必须分出胜负。
    const allowDraw = ctx.value.league || status === 'live'

    // 联赛的双方由赛程固定（A 方 = 主队 / B 方），客户端不需要、也不应该传队伍序号。
    // 这里补上默认值，让 validateMatch 对两种比赛的入参形状保持一致。
    const body = fixture ? Object.assign({ teamAIndex: 0, teamBIndex: 1 }, d) : d

    const v = validateMatch(body, division, allowDraw, {
      minLineupSize: ctx.value.minLineupSize,
      noMvp: ctx.value.noMvp,
    })
    if (v.error) return v.error

    const matchId = trimStr(d.matchId)
    const now = Date.now()

    // 已有记录：读出原来的开表时刻，改记录时不能重置它（否则时间轴会被清零）
    let existing = null
    if (matchId) {
      existing = await matches.doc(matchId).get().catch(function () { return null })
      if (!existing || !existing.data) return err('NOT_FOUND', '比赛记录不存在')
      if (fixture) {
        if (existing.data.fixtureId !== fixture._id) {
          return err('FORBIDDEN', '该比赛记录不属于这场赛程')
        }
      } else if (existing.data.tournamentId !== tour._id) {
        return err('FORBIDDEN', '该比赛记录不属于这场赛事')
      }
    }

    const prevStart = existing && existing.data.startedAt ? existing.data.startedAt : 0
    // 开表时刻：第一次以"比赛中"保存时确定。
    // 用最后一分的用时往回倒推，这样离线记了几分钟再一起提交，时间轴也是从真实开球算起。
    let startedAt = prevStart
    if (!startedAt) {
      let lastT = 0
      for (let i = 0; i < v.value.points.length; i++) {
        if (v.value.points[i].t !== null) lastT = v.value.points[i].t
      }
      startedAt = lastT > 0 ? now - lastT * 1000 : now
    }

    // 得分时刻校验：必须非递减，且不能跑到"现在"之后太远。
    // 这一项只能在知道 startedAt 之后做，所以不能放在 validateMatch 里。
    const elapsed = Math.floor((now - startedAt) / 1000)
    const upper = elapsed + CLOCK_SLACK_SEC
    let prevT = -1
    for (let i = 0; i < v.value.points.length; i++) {
      const p = v.value.points[i]
      if (p.t === null) continue
      if (p.t < prevT) {
        return err('INVALID_POINT', '第 ' + (i + 1) + ' 分的时刻比上一分还早', { t: p.t })
      }
      if (p.t > upper) {
        return err('INVALID_POINT',
          '第 ' + (i + 1) + ' 分的时刻超出了比赛已进行的时长', { t: p.t, elapsed: elapsed })
      }
      prevT = p.t
    }

    const patch = Object.assign({}, v.value, {
      status: status,
      startedAt: startedAt,
      // 备注每场单独填，显示在比赛记录界面上
      notes: trimStr(d.notes).slice(0, MAX_NOTES),
    })
    // 结束时记一笔结束时刻，时间轴上就能画出"第几分钟结束的"
    patch.endedAt = status === 'finished' ? now : null

    if (matchId) {
      // 结束时没传备注就当清空；比赛中的自动暂存会把当前值原样带上，不会误清。
      await matches.doc(matchId).update({
        data: Object.assign({}, patch, { updateTime: now }),
      })
      await syncFixtureStatus(fixture, status, now)
      return ok({ _id: matchId, updated: true, status: status, startedAt: startedAt })
    }

    if (fixture) {
      // 一个赛程只能有一条比赛记录。重复录会变成两场比分，积分榜会重复计分。
      // detail 里带上已存在那条的 id 与比分：客户端能直接说清"去接着哪条记录记"，
      // 而不是让人反复刷新——v1.2.3 之前这个错误确实会一直卡住。
      const dup = await matches.where({ fixtureId: fixture._id }).limit(1).get()
      const dupRow = (dup.data && dup.data[0]) || null
      if (dupRow) {
        return err('CONFLICT', '这场比赛已经录过战绩了', {
          matchId: dupRow._id,
          pointCount: (dupRow.points || []).length,
          scoreA: dupRow.scoreA,
          scoreB: dupRow.scoreB,
        })
      }
    }

    const count = fixture
      ? await matches.where({ eventId: evt._id }).count()
      : await matches.where({ tournamentId: tour._id }).count()
    if (count.total >= MAX_MATCHES) {
      return err('TOO_MANY', '最多记录 ' + MAX_MATCHES + ' 场比赛')
    }

    const res = await matches.add({
      data: Object.assign({}, patch, fixture
        ? {
          fixtureId: fixture._id,
          leagueId: evt._id,
          teamAId: fixture.teamAId,
          teamBId: fixture.teamBId,
          eventId: evt._id,
          divisionId: '',
          matchRules: ctx.value.rules,
        }
        : {
          tournamentId: tour._id,
          // 冗余存一份 eventId，汇总积分榜要按活动一次查出所有比赛。
          eventId: tour.eventId,
          divisionId: division._id,
          // 规则快照：组织者之后改了赛事规则，已经打完的比赛仍按当时的规则解释。
          matchRules: ctx.value.rules,
        }, {
          createTime: now,
          updateTime: now,
          createdBy: r.openid,
        }),
    })
    await syncFixtureStatus(fixture, status, now, res._id)
    return ok({ _id: res._id, updated: false, status: status, startedAt: startedAt })
  },

  /**
   * 保存赛事的比赛规则（目标分 / 软时限 / 硬时限 / 中场）。
   *
   * 存在赛事级：一套规则对这场赛事的每场都适用，不用每开一场重设一遍。
   * 已经打完的比赛读的是自己的 matchRules 快照，所以改规则不会倒改历史。
   */
  async setMatchRules (d, r) {
    const t = await store.loadTournament(db, d.tournamentId)
    if (t.error) return t.error
    const forbidden = requireManage(t.value.evt, r)
    if (forbidden) return forbidden

    const v = matchRules.validateRules(d.rules)
    if (v.error) {
      return err(v.error.code, v.error.message, v.error.detail)
    }

    await tournaments.doc(t.value.tournament._id).update({
      data: { matchRules: v.value, updateTime: Date.now() },
    })
    return ok({ rules: v.value })
  },

  /**
   * 删除比赛记录。HAT 按 tournamentId 定位，联赛按 fixtureId 定位——
   * 两者都要先确认这条记录真的属于调用者所说的那场比赛，否则删掉别人的战绩。
   */
  async removeMatch (d, r) {
    const matchId = trimStr(d.matchId)
    if (!matchId) return err('INVALID_INPUT', '缺少比赛记录 id')
    const target = await matches.doc(matchId).get().catch(function () { return null })
    if (!target || !target.data) return err('NOT_FOUND', '比赛记录不存在')
    const rec = Object.assign({ _id: matchId }, target.data)

    const fixtureId = trimStr(d.fixtureId)
    let fixture = null
    if (fixtureId) {
      const fxRes = await leagueFixtures.doc(fixtureId).get().catch(function () { return null })
      if (!fxRes || !fxRes.data) return err('NOT_FOUND', '这场比赛不存在')
      fixture = Object.assign({ _id: fixtureId }, fxRes.data)
      const e = await store.loadEvent(db, fixture.eventId)
      if (e.error) return e.error
      const forbidden = requireManage(e.value, r)
      if (forbidden) return forbidden
      if (rec.fixtureId !== fixture._id) return err('FORBIDDEN', '该比赛记录不属于这场赛程')
    } else {
      const t = await store.loadTournament(db, d.tournamentId)
      if (t.error) return t.error
      const forbidden = requireManage(t.value.evt, r)
      if (forbidden) return forbidden
      if (rec.tournamentId !== t.value.tournament._id) {
        return err('FORBIDDEN', '该比赛记录不属于这场赛事')
      }
    }

    await matches.doc(matchId).remove()
    // 赛程退回"未开始"，否则它会一直显示成打完了却点不进战绩
    if (fixture) {
      await leagueFixtures.doc(fixture._id).update({
        data: { status: 'scheduled', matchId: '', finishedAt: 0, updateTime: Date.now() },
      }).catch(function (e) {
        console.error('[hat-match] 回退赛程状态失败 fixtureId=' + fixture._id, e)
      })
    }
    return ok({ removed: true })
  },

  /** 联赛比赛页的上下文：赛程 → 两队名单 + 规则 + 已有记录。 */
  async getMatchContext (d, r) {
    const ctx = await resolveMatchContext(d)
    if (ctx.error) return ctx.error
    if (!ctx.value.league) {
      return err('INVALID_INPUT', '只有联赛赛程需要这个接口，个人赛请从赛事页进入')
    }
    const forbidden = requireManage(ctx.value.evt, r)
    if (forbidden) return forbidden
    return ok(await buildLeagueMatchContext(ctx.value))
  },

  /**
   * 单场比赛的逐分记录（只读）。
   *
   * 记分页只对组织者开放，参与者以前看不到某一场的逐分明细。这里给一条**只读**通道：
   * 只要能看到这个活动，就能看这场的比分、每分是谁得的、谁助攻、第几分钟。
   *
   * 两条刻意的限制：
   *  - HAT 的分队结果还没发布时，**参与者**看不到（`DIVISION_NOT_PUBLISHED`）。
   *    比赛记录里带着"谁和谁一队"，提前放出去等于提前泄底，和比赛列表页同一口径。
   *    组织者不受这条限制：他们要能随时回看旧账，哪怕分队后来被撤回重排。
   *  - 联赛不采集水平，所以这里连 level 都不查，只取姓名。
   */
  async getMatchReport (d, r) {
    const matchId = trimStr(d.matchId)
    if (!matchId) return err('INVALID_INPUT', '缺少比赛记录 id')
    const one = await matches.doc(matchId).get().catch(function () { return null })
    if (!one || !one.data) return err('NOT_FOUND', '比赛记录不存在')
    const rec = Object.assign({ _id: matchId }, one.data)

    // 这里刻意**不复用 resolveMatchContext**：那个函数是给"录战绩"用的，
    // 它要求分队必须已发布。看一份历史记录不该被这个条件挡住——组织者要能在
    // 分队撤回重排之后再回头看旧账。所以只读这一侧自己解析上下文。
    const league = !!rec.fixtureId
    let evt = null
    let division = null
    let tournamentName = ''
    let roundText = ''

    if (league) {
      const fxRes = await leagueFixtures.doc(rec.fixtureId).get().catch(function () { return null })
      if (!fxRes || !fxRes.data) return err('NOT_FOUND', '对应的赛程已被删除')
      const fx = fxRes.data
      const e = await store.loadEvent(db, fx.eventId)
      if (e.error) return e.error
      evt = e.value

      const teamRows = await fetchByIds(db, 'leagueTeams', [fx.teamAId, fx.teamBId])
      const byTeam = {}
      for (let i = 0; i < teamRows.length; i++) byTeam[teamRows[i]._id] = teamRows[i]
      // 队伍名按"当时的对阵"来，队伍解散了就明说，不要拿别的队顶替
      division = {
        teams: [
          { index: 0, name: (byTeam[fx.teamAId] || { name: '(已解散)' }).name, memberIds: [] },
          { index: 1, name: (byTeam[fx.teamBId] || { name: '(已解散)' }).name, memberIds: [] },
        ],
      }
      tournamentName = '第 ' + fx.round + ' 轮'
      roundText = (fx.group ? fx.group + ' 组 · ' : '') + '第 ' + fx.round + ' 轮'
    } else {
      const t = await store.loadTournament(db, rec.tournamentId)
      if (t.error) return t.error
      evt = t.value.evt
      tournamentName = t.value.tournament.name || ''
    }

    const noView = await store.requireEventView(db, evt, r)
    if (noView) return noView
    const canManage = roles.canManageEvent(r, evt)

    if (!league) {
      if (!canManage) {
        const dv = await loadPublishedDivision(rec.tournamentId)
        if (dv.error) {
          return err('DIVISION_NOT_PUBLISHED', '这场比赛的队伍还没公布，暂时看不到逐分记录')
        }
        division = dv.value
      } else {
        // 管理身份优先用**这场比赛当时那份**分队：之后重新分队也不会让旧记录的队名错位
        const divRes = rec.divisionId
          ? await divisions.doc(rec.divisionId).get().catch(function () { return null })
          : null
        division = divRes && divRes.data ? divRes.data : null
        if (!division) {
          const dv = await loadPublishedDivision(rec.tournamentId)
          if (dv.error) return dv.error
          division = dv.value
        }
      }
    }

    const su = await store.loadSignups(db, evt._id)
    const m = decorateMatch(rec, division, su.byId)

    return ok({
      eventId: evt._id,
      eventName: evt.name,
      eventType: eventConfig.typeOf(evt),
      isLeague: league,
      canManage: canManage,
      // 组织者从这一页跳去记分页时要用，前端不该反推这两个 id
      fixtureId: rec.fixtureId || '',
      tournamentId: rec.tournamentId || '',
      tournamentName: tournamentName,
      roundText: roundText,
      // 规则快照：这场是按当时的规则打完的，之后改规则不影响这一页的解释
      rules: matchRules.normalizeRules(rec.matchRules),
      match: m,
    })
  },

  /** 单场赛事的比赛列表。参与者需要该赛事已发布分队。 */
  async listMatches (d, r) {
    const t = await store.loadTournament(db, d.tournamentId)
    if (t.error) return t.error
    const tour = t.value.tournament
    const evt = t.value.evt

    // 组织者和管理员既能录战绩也能看未发布的分队；其他人只能看已发布的。
    const canScore = roles.canManageEvent(r, evt)
    const isOrganizer = canScore
    const noView = await store.requireEventView(db, evt, r)
    if (noView) return noView

    const dv = await loadPublishedDivision(tour._id)
    if (dv.error) {
      if (isOrganizer) return dv.error
      return err('DIVISION_NOT_PUBLISHED', '分队结果还没发布')
    }

    const su = await store.loadSignups(db, tour.eventId)
    const rows = await loadMatchesOfTournament(tour._id)
    const list = rows.map(function (m) {
      return decorateMatch(m, dv.value, su.byId)
    })

    return ok({
      isOwner: canScore,
      isOrganizer: isOrganizer,
      canScore: canScore,
      tournamentName: tour.name,
      eventId: tour.eventId,
      eventType: eventConfig.typeOf(evt),
      // 赛事级规则：记分页要靠它画时间轴、判断能不能结束
      rules: matchRules.normalizeRules(tour.matchRules),
      list: list,
      teams: (dv.value.teams || []).map(function (x) {
        return { index: x.index, name: x.name, memberIds: x.memberIds }
      }),
      teamRecords: score.computeTeamRecords(rows, dv.value),
    })
  },

  /**
   * 活动顶层的「比赛记录」摘要：最近几场的比分，给活动详情页直接展示。
   *
   * 为什么单开一个 action 而不是让前端逐场赛事去查：活动详情页只需要"最近两场"
   * 这一点信息，为它把每个赛事的比赛列表都拉一遍是 N 次往返，赛事一多就卡。
   *
   * 队伍名要按**各自赛事的**分队解析——不同赛事的队号是不同的队。
   * 参与者只能看到已发布分队的那些比赛，与单场赛事页的口径保持一致。
   */
  async recentMatches (d, r) {
    const e = await store.loadEvent(db, d.eventId)
    if (e.error) return e.error
    const evt = e.value

    const canManage = roles.canManageEvent(r, evt)
    // 「仅限群聊转发可见」的活动连摘要都不能漏给看不到它的人
    const noView = await store.requireEventView(db, evt, r)
    if (noView) return noView

    const rawLimit = asInt(d.limit)
    const limit = rawLimit === null || rawLimit < 1 || rawLimit > 10 ? 2 : rawLimit

    const tourRows = await fetchAll(function () {
      return tournaments.where({ eventId: evt._id }).orderBy('createTime', 'asc')
    }, { label: '活动赛事' })
    const tourNameOf = {}
    for (let i = 0; i < tourRows.length; i++) tourNameOf[tourRows[i]._id] = tourRows[i].name

    // 每个赛事取最新（管理身份）或最新已发布（其他人）的一份分队
    const byTour = await loadDivisionByTournament(evt._id, !canManage)

    const all = await loadMatchesOfEvent(evt._id)
    const list = []
    // 倒序取最近的：all 是按 createTime 升序的
    for (let i = all.length - 1; i >= 0 && list.length < limit; i--) {
      const m = all[i]
      const div = byTour[m.tournamentId]
      if (!div) continue                     // 分队被删了 / 还没发布，跳过
      const teams = div.teams || []
      const teamA = teams[m.teamAIndex] || { name: '已失效的队' }
      const teamB = teams[m.teamBIndex] || { name: '已失效的队' }
      list.push({
        _id: m._id,
        tournamentId: m.tournamentId,
        tournamentName: tourNameOf[m.tournamentId] || '赛事',
        teamAName: teamA.name,
        teamBName: teamB.name,
        scoreA: m.scoreA,
        scoreB: m.scoreB,
        status: matchStatus(m.status),
        hasPoints: score.hasPoints(m),
        createTime: m.createTime,
      })
    }

    // 只给"能点进去"的赛事 id：没有比赛时退到最新一场赛事，方便组织者直接去录
    const lastTour = tourRows.length > 0 ? tourRows[tourRows.length - 1] : null
    return ok({
      list: list,
      tournamentCount: tourRows.length,
      entryTournamentId: list.length > 0 ? list[0].tournamentId
        : (lastTour ? lastTour._id : ''),
      entryTournamentName: list.length > 0
        ? list[0].tournamentName
        : (lastTour ? lastTour.name : ''),
    })
  },

  /**
   * 积分榜：整个活动的汇总，把该活动下所有赛事的得分按人合并。
   * 实时推导，不读任何存量积分字段。返回里不含球员水平。
   *
   * 经典 HAT 走另一条路：那个赛制只分一次队、只有一个赛事，名次要按**队伍胜负**
   * 算（mode: 'team'），个人积分对它没有意义。但比赛记录和得分助攻榜完全一样，
   * 所以两种模式的比赛数据是同一份。
   */
  async leaderboard (d, r) {
    const e = await store.loadEvent(db, d.eventId)
    if (e.error) return e.error
    const evt = e.value
    const isOrganizer = roles.canManageEvent(r, evt)
    // 群内可见的活动：连积分榜都不能对看不到活动的人开放
    const noView = await store.requireEventView(db, evt, r)
    if (noView) return noView

    // 联赛没有"分队发布"这个概念，门槛是"赛程是否已生成/是否有比赛记录"。
    // 参与者只要能看到比赛记录就应该能看到积分榜。
    let leagueData = null
    if (eventConfig.isLeague(evt)) {
      leagueData = await loadLeagueBoardData(evt, isOrganizer)
      if (leagueData.error) return leagueData.error
    } else {
      const pub = await divisions.where({ eventId: evt._id, published: true }).limit(1).count()
      if (pub.total === 0 && !isOrganizer) {
        return err('DIVISION_NOT_PUBLISHED', '分队结果还没发布')
      }
    }

    const rows = await loadMatchesOfEvent(evt._id)

    // 比赛中的比赛也计分（否则记分员忘了点「结束比赛」就会静默少分），
    // 但要把场次数告诉前端，免得组织者以为数字已经定稿。
    let liveCount = 0
    for (let i = 0; i < rows.length; i++) {
      if (matchStatus(rows[i].status) === 'live') liveCount++
    }

    if (eventConfig.isClassic(evt)) {
      return ok(await teamLeaderboard(evt, rows, liveCount, isOrganizer))
    }

    if (leagueData) {
      return ok(buildLeagueBoard(evt, leagueData.value, rows, liveCount, isOrganizer))
    }

    const su = await store.loadSignups(db, evt._id)
    const draws = await loadDraws(evt._id)
    const standings = score.computeStandings(rows, su.byId, drawsToAdjustments(draws))

    const tourCount = await tournaments.where({ eventId: evt._id }).count()

    // 最近触发的随机事件，让参与者也能看到"这几分是怎么来的"（趣味性全在这儿）。
    // 倒序取最近若干条，完整历史走 listDraws。
    const recentDraws = draws.slice(-20).reverse().map(function (d) {
      return decorateDraw(d, su.byId)
    })

    return ok({
      mode: 'personal',
      eventType: eventConfig.typeOf(evt),
      isOrganizer: isOrganizer,
      eventName: evt.name,
      tournamentCount: tourCount.total,
      liveMatchCount: liveCount,
      rows: standings.rows,
      totals: standings.totals,
      recentDraws: recentDraws,
      rules: {
        win: score.WIN,
        loss: score.LOSS,
        mvp: score.MVP_BONUS,
        forfeit: score.FORFEIT,
        forfeitReset: score.FORFEIT_RESET,
      },
    })
  },

  // ---------------------------------------------------------------- 随机事件

  /** 事件池。只有管理身份能看——对参与者来说池子里的内容该是惊喜。 */
  async listRandomEvents (d, r) {
    const e = await store.loadEvent(db, d.eventId)
    if (e.error) return e.error
    const forbidden = requireManage(e.value, r)
    if (forbidden) return forbidden

    const su = await store.loadSignups(db, e.value._id)
    const list = await fetchAll(function () {
      return randomEvents.where({ eventId: e.value._id }).orderBy('createTime', 'asc')
    }, { label: '随机事件池' })

    return ok({
      eventName: e.value.name,
      eventType: eventConfig.typeOf(e.value),
      list: list.map(function (x) {
        return {
          _id: x._id,
          text: x.text,
          delta: x.delta,
          signupIds: x.signupIds || [],
          names: (x.signupIds || []).map(function (id) {
            const p = su.byId[id]
            return p ? p.name : '(已退出)'
          }),
        }
      }),
    })
  },

  /** 覆盖式保存事件池。传空数组就是清空。 */
  async setRandomEvents (d, r) {
    const e = await store.loadEvent(db, d.eventId)
    if (e.error) return e.error
    const evt = e.value
    const forbidden = requireManage(evt, r)
    if (forbidden) return forbidden

    const su = await store.loadSignups(db, evt._id)
    const v = validateEventPool(d.events, su.byId)
    if (v.error) return v.error

    await removeWhere(db, 'randomEvents', { eventId: evt._id })
    const now = Date.now()
    for (let i = 0; i < v.value.length; i++) {
      await randomEvents.add({
        data: {
          eventId: evt._id,
          text: v.value[i].text,
          delta: v.value[i].delta,
          signupIds: v.value[i].signupIds,
          createTime: now + i,   // 错开 1ms，池子顺序稳定
          createdBy: r.openid,
        },
      })
    }
    return ok({ count: v.value.length })
  },

  /**
   * 抽取一个随机事件并立即生效。
   *
   * 随机在**服务端**做：一是客户端拿不到池子（惊喜感），二是抽中的结果要落库，
   * 落库的东西就不该由客户端说了算。抽中的事件仍留在池子里，可以继续抽。
   */
  async drawRandomEvent (d, r) {
    const e = await store.loadEvent(db, d.eventId)
    if (e.error) return e.error
    const evt = e.value
    const forbidden = requireManage(evt, r)
    if (forbidden) return forbidden

    const pool = await fetchAll(function () {
      return randomEvents.where({ eventId: evt._id }).orderBy('createTime', 'asc')
    }, { label: '随机事件池' })
    if (pool.length === 0) {
      return err('NO_RANDOM_EVENT', '还没有设置随机事件，请先在「随机事件」页里添加')
    }

    const picked = pool[Math.floor(Math.random() * pool.length)]
    // 触发记录存**快照**（说明 + 效果 + 名单），不引用事件池里的 id：
    // 池子是覆盖式保存的，id 每次都会变，引用它必然悬空。
    const res = await randomDraws.add({
      data: {
        eventId: evt._id,
        text: picked.text,
        delta: picked.delta,
        signupIds: (picked.signupIds || []).slice(),
        createTime: Date.now(),
        createdBy: r.openid,
      },
    })

    const su = await store.loadSignups(db, evt._id)
    return ok({
      draw: decorateDraw({
        _id: res._id,
        text: picked.text,
        delta: picked.delta,
        signupIds: picked.signupIds || [],
        createTime: Date.now(),
      }, su.byId),
      poolSize: pool.length,
    })
  },

  /**
   * 已触发的记录。
   *
   * 参与者也能看——随机事件就是给大家看个乐子的。门槛与积分榜一致：
   * 参与者至少要有一场赛事已发布，否则连积分都还没公开。
   */
  async listDraws (d, r) {
    const e = await store.loadEvent(db, d.eventId)
    if (e.error) return e.error
    const evt = e.value
    const isOrganizer = roles.canManageEvent(r, evt)
    const noView = await store.requireEventView(db, evt, r)
    if (noView) return noView

    // 联赛没有随机事件，也不该因为"没分队"就把这个接口挡掉：调用方拿空列表即可
    if (!eventConfig.isLeague(evt)) {
      const pub = await divisions.where({ eventId: evt._id, published: true }).limit(1).count()
      if (pub.total === 0 && !isOrganizer) {
        return err('DIVISION_NOT_PUBLISHED', '分队结果还没发布')
      }
    }

    const su = await store.loadSignups(db, evt._id)
    const list = await loadDraws(evt._id)
    // 最新的排前面：页面第一眼要看到刚抽的那个
    const out = list.slice(-MAX_DRAW_LIST).reverse().map(function (x) {
      return decorateDraw(x, su.byId)
    })
    return ok({
      eventName: evt.name,
      eventType: eventConfig.typeOf(evt),
      isOrganizer: isOrganizer,
      total: list.length,
      list: out,
    })
  },

  /** 撤销一条触发记录。积分是实时推导的，删掉记录这笔调整就跟着消失。 */
  async removeDraw (d, r) {
    const e = await store.loadEvent(db, d.eventId)
    if (e.error) return e.error
    const forbidden = requireManage(e.value, r)
    if (forbidden) return forbidden

    const drawId = trimStr(d.drawId)
    if (!drawId) return err('INVALID_INPUT', '缺少记录 id')

    const target = await randomDraws.doc(drawId).get().catch(function () { return null })
    if (!target || !target.data) return err('NOT_FOUND', '这条记录不存在')
    if (target.data.eventId !== e.value._id) {
      return err('FORBIDDEN', '该记录不属于这场活动')
    }

    await randomDraws.doc(drawId).remove()
    return ok({ removed: true })
  },

  /**
   * 得分助攻榜：活动级汇总，按逐分明细统计每个人的得分与助攻。
   *
   * 只算有明细的比赛——老比赛只有比分，分不出谁得了哪一分。场次数一并返回，
   * 好让页面把"有几场没有明细"讲清楚，而不是让人以为统计漏了。
   */
  async pointStats (d, r) {
    const e = await store.loadEvent(db, d.eventId)
    if (e.error) return e.error
    const evt = e.value
    const isOrganizer = roles.canManageEvent(r, evt)
    const noView = await store.requireEventView(db, evt, r)
    if (noView) return noView

    // 和积分榜同样的门槛：参与者至少要有一场赛事已发布。
    // 联赛没有"分队发布"这回事，选手本来就能看得分助攻，所以不受这条限制。
    if (!eventConfig.isLeague(evt)) {
      const pub = await divisions.where({ eventId: evt._id, published: true }).limit(1).count()
      if (pub.total === 0 && !isOrganizer) {
        return err('DIVISION_NOT_PUBLISHED', '分队结果还没发布')
      }
    }

    const su = await store.loadSignups(db, evt._id)
    const rows = await loadMatchesOfEvent(evt._id)
    const stats = score.computePointStats(rows, su.byId)
    const tourCount = await tournaments.where({ eventId: evt._id }).count()

    return ok({
      isOrganizer: isOrganizer,
      eventName: evt.name,
      eventType: eventConfig.typeOf(evt),
      tournamentCount: tourCount.total,
      matchCount: (rows || []).length,
      rows: stats.rows,
      totals: stats.totals,
    })
  },

  /**
   * 我的数据：报名者查看自己的得分与助攻，含逐场明细。
   *
   * 只返回调用者**自己**的数据（按 openid 反查报名记录），所以不需要额外权限，
   * 也不受"分队已发布"的限制——自己的数据随时能看。
   */
  async myStats (d, r) {
    const e = await store.loadEvent(db, d.eventId)
    if (e.error) return e.error
    const evt = e.value
    // 群内可见的活动：连"我的数据"也不能对没进来过的人开放（它会回活动名）
    const noView = await store.requireEventView(db, evt, r)
    if (noView) return noView

    const mine = await signups.where({
      eventId: evt._id, openid: r.openid, status: 'signed',
    }).limit(1).get()
    const mySignup = (mine.data && mine.data[0]) || null
    if (!mySignup) {
      return ok({
        found: false, eventName: evt.name, eventType: eventConfig.typeOf(evt), me: null,
      })
    }

    const su = await store.loadSignups(db, evt._id)
    const rows = await loadMatchesOfEvent(evt._id)
    const me = score.computeMyPoints(rows, su.byId, mySignup._id)
    if (!me) {
      return ok({
        found: false, eventName: evt.name, eventType: eventConfig.typeOf(evt), me: null,
      })
    }

    // 逐场明细要带赛事名，组织者才看得懂「第 3 场」是哪一场。赛事不多，一次全取。
    const tours = await fetchAll(function () {
      return tournaments.where({ eventId: evt._id }).orderBy('createTime', 'asc')
    }, { label: '活动赛事' })
    const tourById = {}
    const tourSeq = {}
    for (let i = 0; i < tours.length; i++) {
      tourById[tours[i]._id] = tours[i].name
      tourSeq[tours[i]._id] = i + 1
    }

    // 没有明细的比赛照样可能有积分，一并列出来，并标明"无明细"。
    const allOfEvent = (rows || []).filter(function (m) {
      return (m.participantsA || []).indexOf(mySignup._id) >= 0 ||
        (m.participantsB || []).indexOf(mySignup._id) >= 0 ||
        (m.forfeitIds || []).indexOf(mySignup._id) >= 0
    })
    const detailByMatch = {}
    for (let i = 0; i < me.matches.length; i++) detailByMatch[me.matches[i].matchId] = me.matches[i]

    const matchRows = allOfEvent.map(function (m) {
      const detail = detailByMatch[m._id]
      const inA = (m.participantsA || []).indexOf(mySignup._id) >= 0
      return {
        matchId: m._id,
        tournamentId: m.tournamentId,
        tournamentName: tourById[m.tournamentId] || '(已删除的赛事)',
        tournamentSeq: tourSeq[m.tournamentId] || 0,
        teamName: inA
          ? 'A 方'
          : (m.participantsB || []).indexOf(mySignup._id) >= 0 ? 'B 方' : '',
        scoreA: m.scoreA,
        scoreB: m.scoreB,
        goals: detail ? detail.goals : 0,
        assists: detail ? detail.assists : 0,
        hasPoints: score.hasPoints(m),
        forfeited: (m.forfeitIds || []).indexOf(mySignup._id) >= 0,
      }
    })

    return ok({
      found: true,
      eventName: evt.name,
      eventType: eventConfig.typeOf(evt),
      tournamentCount: tours.length,
      me: {
        signupId: me.signupId,
        name: me.name,
        goals: me.goals,
        assists: me.assists,
        total: me.total,
        matchCount: me.matchCount,
        matches: matchRows,
      },
    })
  },
}

exports.main = async function (event) {
  const wxContext = cloud.getWXContext()
  const openid = wxContext.OPENID
  if (!openid) return err('NO_AUTH', '无法获取用户身份')

  const action = event && event.action
  const handler = Object.prototype.hasOwnProperty.call(actions, action) ? actions[action] : null
  if (!handler) return err('UNKNOWN_ACTION', '未知操作：' + action)

  try {
    // 角色只查一次，之后所有权限判定都是纯函数。
    const r = await roles.loadRoles(db, openid)
    return ensureEnvelope(await handler(event.data || {}, r), action)
  } catch (e) {
    console.error('[hat-match] action=' + action, e)
    return err('INTERNAL', (e && e.message) || '服务异常，请重试')
  }
}
