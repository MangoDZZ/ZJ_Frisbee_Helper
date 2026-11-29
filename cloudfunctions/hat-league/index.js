'use strict'

/**
 * 联赛云函数：队伍、入队申请、赛程。
 *
 * 为什么单开一个云函数而不是塞进 hat-team：hat-team 的职责是"HAT 的赛事/检录/分队"，
 * 联赛是另一套参赛单位（持久队伍），两者的权限模型、状态机、数据都不重叠。
 * 混在一起的话，读代码的人要在一千行里分辨"这句是分队的还是组队的"。
 *
 * 比赛记录不在这里，仍在 hat-match：一场比赛的逐分记录、时间轴、规则快照
 * 对 HAT 和联赛完全一样，只有"双方从哪来"不同（见 hat-match 的 resolveMatchContext）。
 *
 * 层级：活动(event, type = league-*) → 队伍(leagueTeams) → 赛程(leagueFixtures) → 比赛(matches)
 */

const cloud = require('wx-server-sdk')

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })

const common = require('./lib/common.js')
const eventConfig = require('./lib/event-config.js')
const roles = require('./lib/roles.js')
const store = require('./lib/store.js')
const schedule = require('./lib/schedule.js')

const db = cloud.database()
const events = db.collection('events')
const signups = db.collection('signups')
const leagueTeams = db.collection('leagueTeams')
const leagueFixtures = db.collection('leagueFixtures')
const leagueRequests = db.collection('leagueRequests')
const matches = db.collection('matches')
const _ = db.command

const ok = common.ok
const err = common.err
const ensureEnvelope = common.ensureEnvelope
const trimStr = common.trimStr
const asInt = common.asInt
const fetchAll = common.fetchAll
const fetchByIds = common.fetchByIds
const removeWhere = common.removeWhere

const MAX_TEAM_NAME = 20
const MAX_DEPT_PER_TEAM = 3
const MAX_REQUESTS = 300
const MIN_TEAMS_TO_SCHEDULE = 2
/** 小组名只用来分栏（A / B / 甲 / 乙），不需要长。 */
const MAX_GROUP_NAME = 4
const MAX_GROUPS = 16
const MIN_TEAMS_PER_GROUP = 2
// 一次批量删除的上限。云函数默认 3 秒超时，删太多会删到一半被打断，
// 剩下的比赛留在库里反而更难收拾
const MAX_BULK_DELETE = 200

/**
 * 联赛不采集水平（needsLevel 对联赛返回 false），但 signups 里这个字段 everywhere
 * 被当成"有效水平"。存一个中性值，既满足历史字段结构，也不会被任何联赛页面读出来。
 */
const LEVEL_PLACEHOLDER = 3

// ---------------------------------------------------------------- 读取

async function loadLeagueEvent (eventId) {
  const e = await store.loadEvent(db, eventId)
  if (e.error) return e
  if (!eventConfig.isLeague(e.value)) {
    return { error: err('NOT_LEAGUE', '这个活动不是联赛，没有队伍和赛程') }
  }
  return e
}

function leagueConfigOf (evt) {
  return eventConfig.normalizeLeagueConfig(evt.leagueConfig, eventConfig.typeOf(evt))
}

async function loadTeam (teamId) {
  const id = trimStr(teamId)
  if (!id) return { error: err('INVALID_INPUT', '缺少队伍 id') }
  const res = await leagueTeams.doc(id).get().catch(function () { return null })
  if (!res || !res.data) return { error: err('NOT_FOUND', '队伍不存在或已被解散') }
  const team = Object.assign({ _id: id }, res.data)
  const e = await loadLeagueEvent(team.eventId)
  if (e.error) return e
  return { value: { team: team, evt: e.value } }
}

async function loadTeamsOf (eventId) {
  return fetchAll(function () {
    return leagueTeams.where({ eventId: eventId }).orderBy('createTime', 'asc')
  }, { label: '联赛队伍' })
}

async function loadRosters (eventId) {
  const list = await fetchAll(function () {
    return signups.where({ eventId: eventId, status: 'signed' }).orderBy('createTime', 'asc')
  }, { label: '联赛报名名单' })
  const byTeam = {}
  for (let i = 0; i < list.length; i++) {
    const s = list[i]
    if (!s.teamId) continue
    if (!byTeam[s.teamId]) byTeam[s.teamId] = []
    byTeam[s.teamId].push(s)
  }
  return { list: list, byTeam: byTeam }
}

async function findMySignup (eventId, openid) {
  const res = await signups.where({ eventId: eventId, openid: openid, status: 'signed' })
    .limit(1).get()
  return (res.data && res.data[0]) || null
}

// ---------------------------------------------------------------- 权限

function requireManage (evt, r) {
  if (!roles.canManageEvent(r, evt)) {
    return err('FORBIDDEN', '只有活动创建者、组织者或管理员可以进行此操作')
  }
  return null
}

function isCaptainOf (r, team) {
  return !!team && !!team.captainOpenid && team.captainOpenid === r.openid
}

/** 队伍级操作：队长本人，或活动的管理身份。 */
function requireCaptainOrManage (evt, team, r) {
  if (isCaptainOf(r, team)) return null
  if (roles.canManageEvent(r, evt)) return null
  return err('FORBIDDEN', '只有队长、组织者或管理员可以进行此操作')
}

// ---------------------------------------------------------------- 视图裁剪

/**
 * 队员信息的可见范围。
 *
 * 班级和学号是**核验院系归属用的**，不是给全联赛看的通讯录。只有队长和活动管理
 * 身份能看到；其他人看到的只是姓名和性别。这条必须在云函数出口做——前端不渲染
 * 并不等于数据没发出去。
 */
function memberView (s, seePrivate) {
  const base = {
    _id: s._id,
    name: s.name,
    gender: s.gender,
    isCaptain: s.teamRole === 'captain',
    joinedAt: s.createTime || 0,
  }
  if (seePrivate) {
    base.className = s.className || ''
    base.studentId = s.studentId || ''
    base.phone = s.phone || ''
  }
  return base
}

function teamView (t, roster, opts) {
  const o = opts || {}
  const members = roster || []
  const captain = members.filter(function (m) { return m.teamRole === 'captain' })[0]
  return {
    _id: t._id,
    name: t.name,
    departmentKeys: t.departmentKeys || [],
    status: t.status,
    // 分组名（'' = 未分组）。只是一个标签，赛程生成时按它分栏
    group: t.group || '',
    memberCount: members.length,
    captainName: captain ? captain.name : '',
    isCaptain: !!o.isCaptain,
    pendingRequests: o.pendingRequests || 0,
    rejectReason: t.rejectReason || '',
    createTime: t.createTime || 0,
  }
}

/** 报名表单的身份字段：姓名、性别必填，班级/学号按活动配置（联赛强制必填）。 */
function validatePerson (d, evt) {
  const name = trimStr(d.name)
  if (!name) return { error: err('INVALID_INPUT', '请填写姓名或昵称') }
  if (name.length > 20) return { error: err('INVALID_INPUT', '姓名不要超过 20 个字') }

  const gender = d.gender === 'M' || d.gender === 'F' ? d.gender : null
  if (!gender) return { error: err('INVALID_INPUT', '请选择性别') }

  const extra = eventConfig.validateSignupValues(
    d, eventConfig.effectiveSignupFields(eventConfig.typeOf(evt), evt.signupFields))
  if (extra.error) return { error: err(extra.error.code, extra.error.message) }

  return {
    value: {
      name: name,
      gender: gender,
      age: extra.value.age === '' ? null : extra.value.age,
      phone: extra.value.phone,
      className: extra.value.className,
      studentId: extra.value.studentId,
    },
  }
}

/**
 * 占名额 + 建报名记录。失败要把名额退回去，否则名额会凭空消失。
 *
 * 名额逻辑走 shared/store.js 的 claimSeats，与个人报名、名单导入是同一份实现——
 * 各写一份的话，"联赛报名的并发"和"个人报名的并发"迟早会出现不一样的超卖行为。
 */
async function registerPerson (evt, r, person, teamId, teamRole) {
  if (!(await store.claimSeats(db, evt._id, 1))) {
    return { error: err('EVENT_FULL', '活动名额已满，请联系组织者调大上限') }
  }
  try {
    const res = await signups.add({
      data: {
        eventId: evt._id,
        openid: r.openid,
        teamId: teamId,
        teamRole: teamRole,
        name: person.name,
        gender: person.gender,
        selfLevel: LEVEL_PLACEHOLDER,
        adminLevel: null,
        age: person.age,
        phone: person.phone,
        className: person.className,
        studentId: person.studentId,
        remark: '',
        status: 'signed',
        createTime: Date.now(),
        updateTime: Date.now(),
      },
    })
    return { value: { _id: res._id } }
  } catch (e) {
    await store.releaseSeats(db, evt._id, 1).catch(function (e2) {
      console.error('[hat-league] 名额补偿失败 eventId=' + evt._id, e2)
    })
    throw e
  }
}

/** 这个人是否已经以队员身份出现在任何一场比赛里（上了场或被登记弃赛）。 */
async function signupUsedInMatches (eventId, signupId) {
  const res = await matches.where({
    eventId: eventId,
    participantsA: signupId,
  }).limit(1).count()
  if (res.total > 0) return true
  const res2 = await matches.where({ eventId: eventId, participantsB: signupId }).limit(1).count()
  return res2.total > 0
}

async function countPendingRequests (teamId) {
  const res = await leagueRequests.where({ teamId: teamId, status: 'pending' }).count()
  return res.total
}

function signupClosed (evt) {
  if (evt.status !== 'open') return err('SIGNUP_CLOSED', '报名已关闭')
  if (evt.signupDeadline && Date.now() > evt.signupDeadline) {
    return err('SIGNUP_CLOSED', '报名已截止')
  }
  return null
}

const actions = {
  // ---------------------------------------------------------------- 队伍

  /** 队伍列表。参与者只看审核通过的队；管理身份能看到待审核与被拒的。 */
  async listLeagueTeams (d, r) {
    const e = await loadLeagueEvent(d.eventId)
    if (e.error) return e.error
    const evt = e.value
    const noView = await store.requireEventView(db, evt, r)
    if (noView) return noView

    const isOrganizer = roles.canManageEvent(r, evt)
    const cfg = leagueConfigOf(evt)
    const all = await loadTeamsOf(evt._id)
    const ro = await loadRosters(evt._id)
    const mine = await findMySignup(evt._id, r.openid)

    const visible = isOrganizer ? all : all.filter(function (t) {
      return t.status === 'approved' || t.status === 'locked'
    })
    // 自己刚建的队还在待审核时，也要能在列表里看到，否则建完就"消失"了
    for (let i = 0; i < all.length && !isOrganizer; i++) {
      if (all[i].status === 'pending' && isCaptainOf(r, all[i]) &&
          visible.indexOf(all[i]) < 0) {
        visible.push(all[i])
      }
    }

    const list = []
    for (let i = 0; i < visible.length; i++) {
      const t = visible[i]
      const roster = ro.byTeam[t._id] || []
      list.push(teamView(t, roster, {
        isCaptain: isCaptainOf(r, t),
        pendingRequests: isCaptainOf(r, t) || isOrganizer
          ? await countPendingRequests(t._id) : 0,
      }))
    }

    const approvedCount = all.filter(function (t) {
      return t.status === 'approved' || t.status === 'locked'
    }).length
    const hasFixtures = (await leagueFixtures.where({ eventId: evt._id }).limit(1).count()).total > 0

    // 分组概览：页面要显示"分了几个组、还有几支没分"，以及生成赛程时该走哪条路
    const groupKeys = []
    let ungroupedCount = 0
    for (let i = 0; i < list.length; i++) {
      const st = list[i].status
      if (st !== 'approved' && st !== 'locked') continue
      if (!list[i].group) ungroupedCount++
      else if (groupKeys.indexOf(list[i].group) < 0) groupKeys.push(list[i].group)
    }
    groupKeys.sort(function (a, b) { return a.localeCompare(b, 'zh-Hans-CN') })

    return ok({
      eventName: evt.name,
      eventType: eventConfig.typeOf(evt),
      isOrganizer: isOrganizer,
      config: cfg,
      // 队伍列表为空时页面要能提示"还没人建队"，而不是显示一个空卡片
      teamCount: approvedCount,
      myTeamId: mine ? (mine.teamId || '') : '',
      canCreateTeam: !mine && evt.status === 'open' && !hasFixtures,
      signupOpen: evt.status === 'open',
      hasFixtures: hasFixtures,
      groups: groupKeys,
      ungroupedCount: ungroupedCount,
      list: list,
    })
  },

  /** 队伍详情：成员、队长、我能不能加入。 */
  async getLeagueTeam (d, r) {
    const t = await loadTeam(d.teamId)
    if (t.error) return t.error
    const team = t.value.team
    const evt = t.value.evt
    const noView = await store.requireEventView(db, evt, r)
    if (noView) return noView

    const isOrganizer = roles.canManageEvent(r, evt)
    const isCaptain = isCaptainOf(r, team)
    const seePrivate = isOrganizer || isCaptain

    const ro = await loadRosters(evt._id)
    const roster = ro.byTeam[team._id] || []
    const mine = await findMySignup(evt._id, r.openid)
    const cfg = leagueConfigOf(evt)

    let joinBlock = ''
    if (team.status === 'rejected') joinBlock = '这支队伍没有通过审核'
    else if (team.status === 'withdrawn') joinBlock = '这支队伍已退出'
    else if (team.status === 'locked') joinBlock = '报名已截止'
    else if (!evt.status || evt.status !== 'open') joinBlock = '报名已关闭'
    else if (evt.signupDeadline && Date.now() > evt.signupDeadline) joinBlock = '报名已截止'
    else if (mine) joinBlock = mine.teamId === team._id ? '你已经在这支队伍里' : '你已经在另一支队伍里'
    else if (roster.length >= cfg.maxRoster) joinBlock = '这支队伍的大名单已满（上限 ' + cfg.maxRoster + ' 人）'

    const pending = await leagueRequests.where({
      teamId: team._id, openid: r.openid, status: 'pending',
    }).limit(1).get()
    const myRequest = (pending.data && pending.data[0]) || null

    return ok({
      eventId: evt._id,
      eventName: evt.name,
      eventType: eventConfig.typeOf(evt),
      isOrganizer: isOrganizer,
      isCaptain: isCaptain,
      canSeePrivate: seePrivate,
      config: cfg,
      departmentOptions: cfg.departments,
      team: teamView(team, roster, {
        isCaptain: isCaptain,
        pendingRequests: seePrivate ? await countPendingRequests(team._id) : 0,
      }),
      members: roster.map(function (s) { return memberView(s, seePrivate) }),
      canJoin: !joinBlock && !myRequest,
      joinBlock: joinBlock,
      myRequest: myRequest ? { _id: myRequest._id, status: myRequest.status } : null,
      inThisTeam: !!(mine && mine.teamId === team._id),
    })
  },

  /** 建队。建队者自动成为队长，同时完成他自己的报名。 */
  async createLeagueTeam (d, r) {
    const e = await loadLeagueEvent(d.eventId)
    if (e.error) return e.error
    const evt = e.value
    const noView = await store.requireEventView(db, evt, r)
    if (noView) return noView
    const closed = signupClosed(evt)
    if (closed) return closed

    const cfg = leagueConfigOf(evt)
    const all = await loadTeamsOf(evt._id)
    const alive = all.filter(function (t) {
      return t.status !== 'rejected' && t.status !== 'withdrawn'
    })
    if (alive.length >= cfg.teamCap) {
      return err('TEAM_CAP_REACHED', '队伍数已达上限（' + cfg.teamCap + ' 支）')
    }

    const mine = await findMySignup(evt._id, r.openid)
    if (mine) {
      const myTeam = all.filter(function (t) { return t._id === mine.teamId })[0]
      return err('ALREADY_IN_TEAM',
        '你已经在「' + (myTeam ? myTeam.name : '某支队伍') + '」里了。' +
        '同一联赛只能属于一支队伍，请先退出原队伍')
    }

    const name = trimStr(d.teamName)
    if (!name) return err('INVALID_INPUT', '请填写队伍名称')
    if (name.length > MAX_TEAM_NAME) {
      return err('INVALID_INPUT', '队伍名称不要超过 ' + MAX_TEAM_NAME + ' 个字')
    }
    for (let i = 0; i < alive.length; i++) {
      if (alive[i].name === name) return err('DUPLICATE_TEAM_NAME', '已经有同名队伍了：' + name)
    }

    const deptCheck = pickDepartments(d.departmentKeys, cfg)
    if (deptCheck.error) return deptCheck.error

    const person = validatePerson(d, evt)
    if (person.error) return person.error

    const now = Date.now()
    const res = await leagueTeams.add({
      data: {
        eventId: evt._id,
        name: name,
        departmentKeys: deptCheck.value,
        captainOpenid: r.openid,
        // 建队一律进待审核：这是 plan 里"建队需组织者审核"的落点。
        // 队员入队不需要组织者，但队伍本身要有一个把关的环节（尤其是院系队）。
        status: 'pending',
        rejectReason: '',
        createTime: now,
        updateTime: now,
        createdBy: r.openid,
      },
    })

    const reg = await registerPerson(evt, r, person.value, res._id, 'captain')
    if (reg.error) {
      // 队长自己没登记成功，队伍就是个没有队长的空壳，删掉
      await leagueTeams.doc(res._id).remove().catch(function () {})
      return reg.error
    }
    return ok({ _id: res._id, status: 'pending' })
  },

  async updateLeagueTeam (d, r) {
    const t = await loadTeam(d.teamId)
    if (t.error) return t.error
    const team = t.value.team
    const evt = t.value.evt
    const forbidden = requireCaptainOrManage(evt, team, r)
    if (forbidden) return forbidden
    if (team.status === 'locked') return err('TEAM_LOCKED', '报名已截止，队伍信息不能再改')

    const name = trimStr(d.teamName)
    if (!name) return err('INVALID_INPUT', '请填写队伍名称')
    if (name.length > MAX_TEAM_NAME) {
      return err('INVALID_INPUT', '队伍名称不要超过 ' + MAX_TEAM_NAME + ' 个字')
    }
    const all = await loadTeamsOf(evt._id)
    for (let i = 0; i < all.length; i++) {
      if (all[i]._id !== team._id && all[i].name === name &&
          all[i].status !== 'rejected' && all[i].status !== 'withdrawn') {
        return err('DUPLICATE_TEAM_NAME', '已经有同名队伍了：' + name)
      }
    }

    const cfg = leagueConfigOf(evt)
    const deptCheck = pickDepartments(d.departmentKeys, cfg)
    if (deptCheck.error) return deptCheck.error

    const prevDept = (team.departmentKeys || []).join('|')
    const nextDept = deptCheck.value.join('|')
    const patch = { name: name, departmentKeys: deptCheck.value, updateTime: Date.now() }
    // 院系是院系联赛的参赛资格依据，改了就必须重新审一次；
    // 队长改自己的队名不需要重审，否则体验太差。
    const deptChanged = prevDept !== nextDept
    if (deptChanged && !roles.canManageEvent(r, evt)) {
      patch.status = 'pending'
      patch.rejectReason = ''
    }
    await leagueTeams.doc(team._id).update({ data: patch })
    return ok({ _id: team._id, reapprove: deptChanged && !roles.canManageEvent(r, evt) })
  },

  /** 审核通过。院系联赛在这里校验"一院一队"。 */
  async approveLeagueTeam (d, r) {
    const t = await loadTeam(d.teamId)
    if (t.error) return t.error
    const team = t.value.team
    const evt = t.value.evt
    const forbidden = requireManage(evt, r)
    if (forbidden) return forbidden

    if (team.status === 'approved' || team.status === 'locked') {
      return ok({ _id: team._id, status: team.status })
    }
    if (team.status === 'withdrawn') return err('TEAM_WITHDRAWN', '这支队伍已经退出联赛')

    if (eventConfig.isDeptLeague(evt)) {
      const clash = await findDepartmentClash(evt._id, team)
      if (clash) {
        return err('DEPARTMENT_TAKEN',
          '「' + clash.keyword + '」已经由「' + clash.teamName + '」占用，一个院系只能有一支队伍',
          { departmentKey: clash.keyword, teamId: clash.teamId })
      }
    }

    const now = Date.now()
    await leagueTeams.doc(team._id).update({
      data: { status: 'approved', rejectReason: '', approvedBy: r.openid, approvedAt: now, updateTime: now },
    })
    return ok({ _id: team._id, status: 'approved' })
  },

  async rejectLeagueTeam (d, r) {
    const t = await loadTeam(d.teamId)
    if (t.error) return t.error
    const team = t.value.team
    const forbidden = requireManage(t.value.evt, r)
    if (forbidden) return forbidden
    if (team.status === 'locked') return err('TEAM_LOCKED', '报名已截止，不能再改审核结果')

    const reason = trimStr(d.reason).slice(0, 100)
    await leagueTeams.doc(team._id).update({
      data: { status: 'rejected', rejectReason: reason, updateTime: Date.now() },
    })
    return ok({ _id: team._id, status: 'rejected' })
  },

  /** 解散队伍。要求"没有任何一场已记录的比赛"——否则比赛记录会指向不存在的队。 */
  async disbandLeagueTeam (d, r) {
    const t = await loadTeam(d.teamId)
    if (t.error) return t.error
    const team = t.value.team
    const evt = t.value.evt
    const forbidden = requireCaptainOrManage(evt, team, r)
    if (forbidden) return forbidden

    // 只要本队参与过任何一场已录入的比赛，就不允许解散
    const used = await matches.where({ eventId: evt._id, teamAId: team._id }).limit(1).count()
    const used2 = await matches.where({ eventId: evt._id, teamBId: team._id }).limit(1).count()
    if (used.total > 0 || used2.total > 0) {
      return err('MATCHES_EXIST',
        '这支队伍已经打过比赛了，不能解散。如果确实要退出，请让组织者标记整队弃权')
    }

    const ro = await loadRosters(evt._id)
    const roster = ro.byTeam[team._id] || []
    for (let i = 0; i < roster.length; i++) {
      await signups.doc(roster[i]._id).remove()
    }
    if (roster.length > 0) await store.releaseSeats(db, evt._id, roster.length)
    await removeWhere(db, 'leagueRequests', { teamId: team._id })
    await removeWhere(db, 'leagueFixtures', { eventId: evt._id, teamAId: team._id })
    await removeWhere(db, 'leagueFixtures', { eventId: evt._id, teamBId: team._id })
    await leagueTeams.doc(team._id).remove()
    return ok({ removed: true, membersReleased: roster.length })
  },

  /** 移交队长。导入名单没有微信账号，不能当队长。 */
  async transferCaptain (d, r) {
    const t = await loadTeam(d.teamId)
    if (t.error) return t.error
    const team = t.value.team
    const evt = t.value.evt
    const forbidden = requireCaptainOrManage(evt, team, r)
    if (forbidden) return forbidden

    const signupId = trimStr(d.signupId)
    const ro = await loadRosters(evt._id)
    const roster = ro.byTeam[team._id] || []
    const target = roster.filter(function (s) { return s._id === signupId })[0]
    if (!target) return err('NOT_FOUND', '这个人不在本队名单里')
    if (!target.openid || /^(import|test)-/.test(String(target.openid))) {
      return err('INVALID_INPUT', target.name + ' 是导入或测试数据，没有微信账号，不能当队长')
    }
    if (target.openid === team.captainOpenid) return ok({ _id: team._id, captainOpenid: target.openid })

    await leagueTeams.doc(team._id).update({
      data: { captainOpenid: target.openid, updateTime: Date.now() },
    })
    for (let i = 0; i < roster.length; i++) {
      if (roster[i].teamRole === 'captain') {
        await signups.doc(roster[i]._id).update({ data: { teamRole: 'member' } })
      }
    }
    await signups.doc(target._id).update({ data: { teamRole: 'captain' } })
    return ok({ _id: team._id, captainOpenid: target.openid })
  },

  /**
   * 锁定报名。锁定前逐个检查大名单人数，**一支不合格就整批不锁**：
   * 部分锁定会让"哪些队还能加人"变成一个没人说得清的状态。
   */
  async lockLeagueTeams (d, r) {
    const e = await loadLeagueEvent(d.eventId)
    if (e.error) return e.error
    const evt = e.value
    const forbidden = requireManage(evt, r)
    if (forbidden) return forbidden

    const cfg = leagueConfigOf(evt)
    const all = await loadTeamsOf(evt._id)
    const pending = all.filter(function (t) { return t.status === 'pending' })
    if (pending.length > 0) {
      return err('PENDING_TEAMS',
        '还有 ' + pending.length + ' 支队伍等待审核：' +
        pending.slice(0, 5).map(function (t) { return t.name }).join('、') +
        (pending.length > 5 ? ' 等' : '') + '。请先审核完再锁定',
        { teamIds: pending.map(function (t) { return t._id }) })
    }
    const accepted = all.filter(function (t) { return t.status === 'approved' || t.status === 'locked' })
    if (accepted.length < MIN_TEAMS_TO_SCHEDULE) {
      return err('NOT_ENOUGH_TEAMS', '至少要有 ' + MIN_TEAMS_TO_SCHEDULE + ' 支审核通过的队伍才能锁定')
    }

    const ro = await loadRosters(evt._id)
    const short = []
    for (let i = 0; i < accepted.length; i++) {
      const n = (ro.byTeam[accepted[i]._id] || []).length
      if (n < cfg.minRoster) short.push({ _id: accepted[i]._id, name: accepted[i].name, count: n })
    }
    if (short.length > 0) {
      return err('ROSTER_TOO_SMALL',
        '这些队伍人数不足 ' + cfg.minRoster + ' 人：' +
        short.map(function (t) { return t.name + '（' + t.count + ' 人）' }).join('、'),
        { teams: short })
    }

    for (let i = 0; i < accepted.length; i++) {
      if (accepted[i].status === 'locked') continue
      await leagueTeams.doc(accepted[i]._id).update({
        data: { status: 'locked', updateTime: Date.now() },
      })
    }
    return ok({ locked: accepted.length })
  },

  /**
   * 取消锁定。让队伍可以继续增减队员、组织者可以继续审核。
   *
   * **有比赛记录时不允许**：锁定保证的是"记录在案的队伍就是当时那批人"，
   * 打完再解锁改名单，历史比赛里就会出现一支当时还缺人的队伍。
   * 只生成了赛程还没开打时允许解锁——那种情况下组织者本来就要重排赛程。
   */
  async unlockLeagueTeams (d, r) {
    const e = await loadLeagueEvent(d.eventId)
    if (e.error) return e.error
    const evt = e.value
    const forbidden = requireManage(evt, r)
    if (forbidden) return forbidden

    const played = await matches.where({ eventId: evt._id }).limit(1).count()
    if (played.total > 0) {
      return err('MATCHES_EXIST',
        '联赛已经录入了比赛记录，不能取消锁定：那会让"当时上场的队伍"和"现在名单里的队伍"对不上。' +
        '要改名单请先删掉全部比赛记录',
        { matchCount: played.total })
    }

    const all = await loadTeamsOf(evt._id)
    const locked = all.filter(function (t) { return t.status === 'locked' })
    if (locked.length === 0) return ok({ unlocked: 0 })

    for (let i = 0; i < locked.length; i++) {
      await leagueTeams.doc(locked[i]._id).update({
        data: { status: 'approved', updateTime: Date.now() },
      })
    }
    return ok({ unlocked: locked.length })
  },

  /**
   * 手动设置小组。一次提交整份分组（覆盖式），和约束、随机事件池一个路子：
   * 增量改会留下"一半新一半旧"的分组，而分组没有版本可以回溯。
   *
   * 规则：
   *  - 传空数组 = 清空分组，回到全体单循环
   *  - 只接受**通过审核 / 已锁定**的队伍，否则会被赛程生成静默跳过
   *  - 一支队伍只能在一个组里
   *  - 组名 1-4 个字，最多 16 个组
   *
   * 这里**不**要求每组至少 2 支队伍：分组是边想边调的，允许先建个空组/单人组，
   * 到生成赛程时才严格校验（那时必须每组 ≥2，否则那组的比赛一场也排不出来）。
   */
  async setTeamGroups (d, r) {
    const e = await loadLeagueEvent(d.eventId)
    if (e.error) return e.error
    const evt = e.value
    const forbidden = requireManage(evt, r)
    if (forbidden) return forbidden

    const teams = await loadTeamsOf(evt._id)
    const eligible = {}
    for (let i = 0; i < teams.length; i++) {
      if (teams[i].status === 'approved' || teams[i].status === 'locked') {
        eligible[teams[i]._id] = teams[i]
      }
    }

    const raw = Array.isArray(d.groups) ? d.groups : []
    if (raw.length > MAX_GROUPS) {
      return err('INVALID_INPUT', '最多 ' + MAX_GROUPS + ' 个小组')
    }

    const clean = []
    const seenGroup = {}
    const seenTeam = {}
    for (let i = 0; i < raw.length; i++) {
      const g = raw[i] || {}
      const key = trimStr(g.key)
      if (!key) return err('INVALID_INPUT', '第 ' + (i + 1) + ' 个小组缺少名称')
      if (key.length > MAX_GROUP_NAME) {
        return err('INVALID_INPUT', '小组名称不要超过 ' + MAX_GROUP_NAME + ' 个字：' + key)
      }
      if (seenGroup[key]) return err('DUPLICATE_GROUP_NAME', '小组名称重复：' + key)
      seenGroup[key] = true

      const ids = Array.isArray(g.teamIds) ? g.teamIds : []
      const members = []
      for (let j = 0; j < ids.length; j++) {
        const id = trimStr(ids[j])
        if (!id) continue
        if (!eligible[id]) {
          return err('INVALID_INPUT',
            '「' + key + '」组里包含了不存在或还没通过审核的队伍',
            { teamId: id, group: key })
        }
        if (seenTeam[id]) {
          return err('DUPLICATE_TEAM_GROUP',
            '「' + eligible[id].name + '」同时出现在「' + seenTeam[id] + '」和「' + key + '」组',
            { teamId: id })
        }
        seenTeam[id] = key
        members.push(id)
      }
      clean.push({ key: key, teamIds: members })
    }

    // 覆盖式写入：先把"当前有分组"的队伍清空，再按提交结果写回。
    // 不这样做的话，某支队伍从 A 组"移除"就永远清不掉它身上的 A。
    for (let i = 0; i < teams.length; i++) {
      if (!teams[i].group) continue
      await leagueTeams.doc(teams[i]._id).update({
        data: { group: _.set(''), updateTime: Date.now() },
      })
    }
    const now = Date.now()
    for (let i = 0; i < clean.length; i++) {
      for (let j = 0; j < clean[i].teamIds.length; j++) {
        await leagueTeams.doc(clean[i].teamIds[j]).update({
          data: { group: clean[i].key, updateTime: now },
        })
      }
    }

    const ungrouped = Object.keys(eligible).filter(function (id) { return !seenTeam[id] })
    return ok({
      groups: clean.map(function (g) {
        return { key: g.key, teamCount: g.teamIds.length }
      }),
      ungroupedCount: ungrouped.length,
    })
  },

  // ---------------------------------------------------------------- 入队

  /** 申请入队。**不占名额**——只有队长批准后才真正成为队员。 */
  async applyJoinTeam (d, r) {
    const t = await loadTeam(d.teamId)
    if (t.error) return t.error
    const team = t.value.team
    const evt = t.value.evt
    const noView = await store.requireEventView(db, evt, r)
    if (noView) return noView

    const closed = signupClosed(evt)
    if (closed) return closed
    if (team.status === 'rejected' || team.status === 'withdrawn') {
      return err('TEAM_CLOSED', '这支队伍不能加入了')
    }
    if (team.status === 'locked') return err('TEAM_LOCKED', '报名已截止，不能再加入')

    const mine = await findMySignup(evt._id, r.openid)
    if (mine) {
      return err('ALREADY_IN_TEAM',
        mine.teamId === team._id ? '你已经在这支队伍里了' : '你已经在另一支队伍里了，请先退出')
    }

    const person = validatePerson(d, evt)
    if (person.error) return person.error

    const cfg = leagueConfigOf(evt)
    if (eventConfig.isDeptLeague(evt)) {
      const key = trimStr(d.departmentKey)
      if (!key) return err('INVALID_INPUT', '请选择你所在的院系')
      if ((team.departmentKeys || []).indexOf(key) < 0) {
        return err('DEPARTMENT_MISMATCH',
          '「' + key + '」不在本队的院系范围内（' + (team.departmentKeys || []).join('、') + '）')
      }
      // 学号/班级里要能找到院系线索太脆弱了，这里只做"选项必须在队伍院系内"，
      // 真实归属由队长在审批时人工核对（页面会把班级学号显示给队长）。
      person.value.departmentKey = key
    }

    const ro = await loadRosters(evt._id)
    const roster = ro.byTeam[team._id] || []
    const pendingCount = await countPendingRequests(team._id)
    if (roster.length + pendingCount >= cfg.maxRoster) {      return err('ROSTER_FULL', '这支队伍的大名单已满（上限 ' + cfg.maxRoster + ' 人）')
    }

    // 同一个人的旧申请（换队重投）直接覆盖，不留下互相矛盾的多条
    const prev = await leagueRequests.where({
      eventId: evt._id, openid: r.openid, status: 'pending',
    }).get()
    for (let i = 0; i < (prev.data || []).length; i++) {
      await leagueRequests.doc(prev.data[i]._id).update({
        data: { status: 'cancelled', handledAt: Date.now() },
      })
    }
    const total = await leagueRequests.where({ teamId: team._id }).count()
    if (total.total >= MAX_REQUESTS) {
      return err('TOO_MANY', '这支队伍的申请记录太多了，请联系组织者清理')
    }

    const res = await leagueRequests.add({
      data: {
        eventId: evt._id,
        teamId: team._id,
        openid: r.openid,
        name: person.value.name,
        gender: person.value.gender,
        className: person.value.className,
        studentId: person.value.studentId,
        phone: person.value.phone,
        departmentKey: person.value.departmentKey || '',
        message: trimStr(d.message).slice(0, 60),
        status: 'pending',
        createTime: Date.now(),
        handledBy: '',
        handledAt: 0,
      },
    })
    return ok({ _id: res._id, status: 'pending' })
  },

  async cancelJoinRequest (d, r) {
    const id = trimStr(d.requestId)
    if (!id) return err('INVALID_INPUT', '缺少申请 id')
    const res = await leagueRequests.doc(id).get().catch(function () { return null })
    if (!res || !res.data) return err('NOT_FOUND', '申请不存在')
    if (res.data.openid !== r.openid) return err('FORBIDDEN', '只能取消自己的申请')
    if (res.data.status !== 'pending') return err('NOT_PENDING', '这条申请已经处理过了')
    await leagueRequests.doc(id).update({ data: { status: 'cancelled', handledAt: Date.now() } })
    return ok({ _id: id, status: 'cancelled' })
  },

  /** 待处理申请列表。队长看自己队的，组织者可以指定任何队。 */
  async listJoinRequests (d, r) {
    const t = await loadTeam(d.teamId)
    if (t.error) return t.error
    const team = t.value.team
    const evt = t.value.evt
    const forbidden = requireCaptainOrManage(evt, team, r)
    if (forbidden) return forbidden

    const list = await fetchAll(function () {
      return leagueRequests.where({ teamId: team._id, status: 'pending' })
        .orderBy('createTime', 'asc')
    }, { label: '入队申请' })

    return ok({
      teamName: team.name,
      departmentKeys: team.departmentKeys || [],
      list: list.map(function (x) {
        return {
          _id: x._id,
          name: x.name,
          gender: x.gender,
          className: x.className || '',
          studentId: x.studentId || '',
          departmentKey: x.departmentKey || '',
          message: x.message || '',
          createTime: x.createTime,
        }
      }),
    })
  },

  /** 批准入队：这一刻才真正占名额、写报名记录。 */
  async approveJoinRequest (d, r) {
    const id = trimStr(d.requestId)
    if (!id) return err('INVALID_INPUT', '缺少申请 id')
    const res = await leagueRequests.doc(id).get().catch(function () { return null })
    if (!res || !res.data) return err('NOT_FOUND', '申请不存在')
    const req = Object.assign({ _id: id }, res.data)
    if (req.status !== 'pending') return err('NOT_PENDING', '这条申请已经处理过了')

    const t = await loadTeam(req.teamId)
    if (t.error) return t.error
    const team = t.value.team
    const evt = t.value.evt
    const forbidden = requireCaptainOrManage(evt, team, r)
    if (forbidden) return forbidden

    if (team.status === 'rejected' || team.status === 'withdrawn') {
      return err('TEAM_CLOSED', '这支队伍已不能加入')
    }

    const cfg = leagueConfigOf(evt)
    const ro = await loadRosters(evt._id)
    const roster = ro.byTeam[team._id] || []
    if (roster.length >= cfg.maxRoster) {
      return err('ROSTER_FULL', '大名单已满（上限 ' + cfg.maxRoster + ' 人）')
    }
    // 申请期间他可能自己在别处报了名
    const mine = await signups.where({
      eventId: evt._id, openid: req.openid, status: 'signed',
    }).limit(1).get()
    if (mine.data && mine.data.length > 0) {
      await leagueRequests.doc(id).update({
        data: { status: 'approved', handledBy: r.openid, handledAt: Date.now() },
      })
      return err('ALREADY_IN_TEAM', req.name + ' 已经在' +
        (mine.data[0].teamId === team._id ? '本队' : '另一支队伍') + '里了')
    }

    const reg = await registerPerson(
      evt, { openid: req.openid }, {
        name: req.name,
        gender: req.gender,
        age: null,
        phone: req.phone || '',
        className: req.className || '',
        studentId: req.studentId || '',
      }, team._id, 'member')
    if (reg.error) return reg.error

    await leagueRequests.doc(id).update({
      data: { status: 'approved', handledBy: r.openid, handledAt: Date.now() },
    })
    return ok({ _id: id, signupId: reg.value._id })
  },

  async rejectJoinRequest (d, r) {
    const id = trimStr(d.requestId)
    if (!id) return err('INVALID_INPUT', '缺少申请 id')
    const res = await leagueRequests.doc(id).get().catch(function () { return null })
    if (!res || !res.data) return err('NOT_FOUND', '申请不存在')
    const req = Object.assign({ _id: id }, res.data)
    if (req.status !== 'pending') return err('NOT_PENDING', '这条申请已经处理过了')

    const t = await loadTeam(req.teamId)
    if (t.error) return t.error
    const forbidden = requireCaptainOrManage(t.value.evt, t.value.team, r)
    if (forbidden) return forbidden

    await leagueRequests.doc(id).update({
      data: {
        status: 'rejected',
        rejectReason: trimStr(d.reason).slice(0, 60),
        handledBy: r.openid,
        handledAt: Date.now(),
      },
    })
    return ok({ _id: id, status: 'rejected' })
  },

  /** 组织者直接把一个已有报名挂到队伍上（导入名单、临时补人用）。 */
  async addLeagueMember (d, r) {
    const t = await loadTeam(d.teamId)
    if (t.error) return t.error
    const team = t.value.team
    const evt = t.value.evt
    const forbidden = requireManage(evt, r)
    if (forbidden) return forbidden

    const signupId = trimStr(d.signupId)
    const res = await signups.doc(signupId).get().catch(function () { return null })
    if (!res || !res.data) return err('NOT_FOUND', '这条报名不存在')
    const s = Object.assign({ _id: signupId }, res.data)
    if (s.eventId !== evt._id) return err('FORBIDDEN', '这条报名不属于本活动')
    if (s.teamId) return err('ALREADY_IN_TEAM', s.name + ' 已经在队伍里了')

    const cfg = leagueConfigOf(evt)
    const ro = await loadRosters(evt._id)
    if ((ro.byTeam[team._id] || []).length >= cfg.maxRoster) {
      return err('ROSTER_FULL', '大名单已满（上限 ' + cfg.maxRoster + ' 人）')
    }
    await signups.doc(signupId).update({
      data: { teamId: team._id, teamRole: 'member', updateTime: Date.now() },
    })
    return ok({ _id: signupId, teamId: team._id })
  },

  /** 主动退队。上过场的人不能退——比赛记录里的上场名单是按 signupId 存的。 */
  async leaveLeagueTeam (d, r) {
    const t = await loadTeam(d.teamId)
    if (t.error) return t.error
    const team = t.value.team
    const evt = t.value.evt

    const mine = await findMySignup(evt._id, r.openid)
    if (!mine || mine.teamId !== team._id) return err('NOT_FOUND', '你不在这个队里')
    if (mine.teamRole === 'captain') {
      return err('CAPTAIN_CANNOT_LEAVE',
        '队长不能直接退队。请先把队长移交给队友，或者解散队伍')
    }
    if (await signupUsedInMatches(evt._id, mine._id)) {
      return err('SIGNUP_IN_USE', '你已经代表这支队伍上过场了，不能退队。请联系组织者处理')
    }

    await signups.doc(mine._id).remove()
    await store.releaseSeats(db, evt._id, 1)
    return ok({ removed: true })
  },

  /** 队长/组织者移除队员。判定与退队一致。 */
  async removeLeagueMember (d, r) {
    const t = await loadTeam(d.teamId)
    if (t.error) return t.error
    const team = t.value.team
    const evt = t.value.evt
    const forbidden = requireCaptainOrManage(evt, team, r)
    if (forbidden) return forbidden

    const signupId = trimStr(d.signupId)
    const res = await signups.doc(signupId).get().catch(function () { return null })
    if (!res || !res.data) return err('NOT_FOUND', '这个人不在本队名单里')
    const s = Object.assign({ _id: signupId }, res.data)
    if (s.teamId !== team._id) return err('FORBIDDEN', '这个人不属于本队')
    if (s.teamRole === 'captain') {
      return err('CAPTAIN_CANNOT_LEAVE', '队长不能被移除。请先把队长移交给别人')
    }
    if (await signupUsedInMatches(evt._id, signupId)) {
      return err('SIGNUP_IN_USE', s.name + ' 已经代表这支队伍上过场了，不能移除')
    }

    await signups.doc(signupId).remove()
    await store.releaseSeats(db, evt._id, 1)
    return ok({ removed: true })
  },

  // ---------------------------------------------------------------- 赛程

  async listFixtures (d, r) {
    const e = await loadLeagueEvent(d.eventId)
    if (e.error) return e.error
    const evt = e.value
    const noView = await store.requireEventView(db, evt, r)
    if (noView) return noView

    const isOrganizer = roles.canManageEvent(r, evt)
    const cfg = leagueConfigOf(evt)
    const teams = await loadTeamsOf(evt._id)
    const teamName = {}
    for (let i = 0; i < teams.length; i++) teamName[teams[i]._id] = teams[i].name

    const fixtures = await fetchAll(function () {
      return leagueFixtures.where({ eventId: evt._id }).orderBy('round', 'asc')
    }, { label: '联赛赛程' })

    const matchRows = await fetchAll(function () {
      return matches.where({ eventId: evt._id }).orderBy('createTime', 'asc')
    }, { label: '联赛比赛' })
    const byFixture = {}
    for (let i = 0; i < matchRows.length; i++) {
      if (matchRows[i].fixtureId) byFixture[matchRows[i].fixtureId] = matchRows[i]
    }

    const list = fixtures.slice().sort(function (a, b) {
      // 分组赛程的"轮次"是组内独立的，所以先按组再按轮，否则两组的第一轮会混在一起
      const ga = a.group || ''
      const gb = b.group || ''
      if (ga !== gb) return ga.localeCompare(gb, 'zh-Hans-CN')
      if (a.round !== b.round) return a.round - b.round
      return (a.seq || 0) - (b.seq || 0)
    }).map(function (f) {
      const m = byFixture[f._id]
      return {
        _id: f._id,
        group: f.group || '',
        round: f.round,
        seq: f.seq,
        teamAId: f.teamAId,
        teamAName: teamName[f.teamAId] || '(已解散)',
        teamBId: f.teamBId,
        teamBName: teamName[f.teamBId] || '(已解散)',
        scheduledAt: f.scheduledAt || 0,
        venue: f.venue || '',
        status: f.status || 'scheduled',
        manual: !!f.manual,
        forfeitTeamId: f.forfeitTeamId || '',
        forfeitTeamName: f.forfeitTeamId ? (teamName[f.forfeitTeamId] || '') : '',
        matchId: m ? m._id : '',
        scoreA: m ? m.scoreA : null,
        scoreB: m ? m.scoreB : null,
        matchStatus: m ? (m.status === 'live' ? 'live' : 'finished') : '',
        hasPoints: !!(m && Array.isArray(m.points) && m.points.length > 0),
      }
    })

    const locked = teams.filter(function (t) { return t.status === 'locked' })
    const groupKeys = []
    for (let i = 0; i < teams.length; i++) {
      const st = teams[i].status
      if (st !== 'approved' && st !== 'locked') continue
      const g = teams[i].group || ''
      if (g && groupKeys.indexOf(g) < 0) groupKeys.push(g)
    }
    groupKeys.sort(function (a, b) { return a.localeCompare(b, 'zh-Hans-CN') })

    return ok({
      eventName: evt.name,
      eventType: eventConfig.typeOf(evt),
      isOrganizer: isOrganizer,
      config: cfg,
      teams: teams.filter(function (t) {
        return t.status === 'approved' || t.status === 'locked'
      }).map(function (t) { return { _id: t._id, name: t.name, group: t.group || '' } }),
      lockedTeamCount: locked.length,
      hasFixtures: list.length > 0,
      // 已录入战绩的场次。重新生成赛程的前提是它必须为 0（见 generateFixtures）
      recordedCount: matchRows.length,
      groups: groupKeys,
      list: list,
    })
  },

  /**
   * 生成赛程。**已经有比赛记录时拒绝重排**：重排会改变"谁跟谁打过"，
   * 而已录入的比赛按 fixtureId 挂着，半新半旧的赛程没有任何解释得通的语义。
   */
  async generateFixtures (d, r) {
    const e = await loadLeagueEvent(d.eventId)
    if (e.error) return e.error
    const evt = e.value
    const forbidden = requireManage(evt, r)
    if (forbidden) return forbidden

    const cfg = leagueConfigOf(evt)
    const played = await matches.where({ eventId: evt._id }).limit(1).count()
    if (played.total > 0) {
      return err('MATCHES_EXIST',
        '联赛已经录入了比赛记录，不能再重新生成赛程。' +
        '要重排请先删掉全部比赛记录')
    }

    const teams = await loadTeamsOf(evt._id)
    const accepted = teams.filter(function (t) { return t.status === 'approved' || t.status === 'locked' })

    // 分组有两种合法状态：一组都没分（全体单循环），或者**全部分好**。
    // 一半分一半没分是说不通的——没分的那几支队要么该在某组里、要么本就该单独成组，
    // 系统替组织者猜哪个都是错的。
    const grouped = accepted.filter(function (t) { return !!t.group })
    if (grouped.length > 0 && grouped.length !== accepted.length) {
      const missing = accepted.filter(function (t) { return !t.group })
        .slice(0, 5).map(function (t) { return t.name })
      return err('GROUPS_INCOMPLETE',
        '还有 ' + (accepted.length - grouped.length) + ' 支队伍没有分组：' +
        missing.join('、') + (accepted.length - grouped.length > 5 ? ' 等' : '') +
        '。要么全部队伍都分组，要么全部不分（打单循环）',
        { ungroupedCount: accepted.length - grouped.length })
    }

    if (accepted.length < MIN_TEAMS_TO_SCHEDULE) {
      return err('NOT_ENOUGH_TEAMS', '至少要有 2 支审核通过的队伍才能生成赛程')
    }

    let built
    if (grouped.length > 0) {
      const byGroup = {}
      const order = []
      for (let i = 0; i < accepted.length; i++) {
        const g = accepted[i].group
        if (!byGroup[g]) {
          byGroup[g] = []
          order.push(g)
        }
        byGroup[g].push(accepted[i]._id)
      }
      order.sort(function (a, b) { return a.localeCompare(b, 'zh-Hans-CN') })
      built = schedule.buildGroupedSchedule(order.map(function (k) {
        return { key: k, teamIds: byGroup[k] }
      }), { format: cfg.format })
    } else {
      built = schedule.buildSchedule(accepted.map(function (t) { return t._id }), {
        format: cfg.format,
      })
    }
    if (built.error) {
      return err(built.error.code, built.error.message, built.error.detail)
    }

    // 只清掉"自动生成且还没打过"的场次，手动加赛保留
    const old = await fetchAll(function () {
      return leagueFixtures.where({ eventId: evt._id })
    }, { label: '旧赛程' })
    let removed = 0
    for (let i = 0; i < old.length; i++) {
      if (old[i].manual || old[i].matchId) continue
      await leagueFixtures.doc(old[i]._id).remove()
      removed++
    }

    const now = Date.now()
    for (let i = 0; i < built.value.length; i++) {
      const f = built.value[i]
      await leagueFixtures.add({
        data: {
          eventId: evt._id,
          // 分组快照：赛程页要按组显示，事后组织者改了分组也不该让既有赛程换组
          group: f.group || '',
          round: f.round,
          seq: f.seq,
          teamAId: f.teamAId,
          teamBId: f.teamBId,
          scheduledAt: 0,
          venue: '',
          status: 'scheduled',
          manual: false,
          matchId: '',
          forfeitTeamId: '',
          ruleOverride: null,
          createTime: now + i,
          updateTime: now,
        },
      })
    }
    return ok({
      created: built.value.length,
      removed: removed,
      grouped: grouped.length > 0,
      groupCount: grouped.length > 0
        ? built.value.map(function (f) { return f.group }).filter(function (g, i, a) {
          return a.indexOf(g) === i
        }).length
        : 0,
      rounds: built.value.length > 0
        ? Math.max.apply(null, built.value.map(function (f) { return f.round }))
        : 0,
    })
  },

  /** 新增或修改一场比赛（时间、场地、对阵）。手动新增的场次会打上 manual 标记。 */
  async saveFixture (d, r) {
    const e = await loadLeagueEvent(d.eventId)
    if (e.error) return e.error
    const evt = e.value
    const forbidden = requireManage(evt, r)
    if (forbidden) return forbidden

    const teams = await loadTeamsOf(evt._id)
    const okStatus = {}
    for (let i = 0; i < teams.length; i++) {
      if (teams[i].status === 'approved' || teams[i].status === 'locked') {
        okStatus[teams[i]._id] = teams[i]
      }
    }

    const teamAId = trimStr(d.teamAId)
    const teamBId = trimStr(d.teamBId)
    if (!okStatus[teamAId]) return err('INVALID_INPUT', '甲方队伍不存在或还没通过审核')
    if (!okStatus[teamBId]) return err('INVALID_INPUT', '乙方队伍不存在或还没通过审核')
    if (teamAId === teamBId) return err('INVALID_INPUT', '两支队伍不能是同一队')

    const scheduledAt = d.scheduledAt == null || d.scheduledAt === '' ? 0 : asInt(d.scheduledAt)
    if (scheduledAt !== null && scheduledAt < 0) return err('INVALID_INPUT', '比赛时间不对')
    const venue = trimStr(d.venue).slice(0, 40)

    const fixtureId = trimStr(d.fixtureId)
    if (fixtureId) {
      const res = await leagueFixtures.doc(fixtureId).get().catch(function () { return null })
      if (!res || !res.data) return err('NOT_FOUND', '这场比赛不存在')
      if (res.data.eventId !== evt._id) return err('FORBIDDEN', '这场比赛不属于本活动')
      if (res.data.matchId) return err('MATCHES_EXIST', '这场比赛已经录入战绩了，不能再改对阵')
      await leagueFixtures.doc(fixtureId).update({
        data: { teamAId: teamAId, teamBId: teamBId, scheduledAt: scheduledAt || 0, venue: venue, updateTime: Date.now() },
      })
      return ok({ _id: fixtureId, updated: true })
    }

    const round = asInt(d.round)
    const roundNo = round !== null && round > 0 ? round : 1
    const siblings = await leagueFixtures.where({ eventId: evt._id, round: roundNo }).count()
    const res2 = await leagueFixtures.add({
      data: {
        eventId: evt._id,
        round: roundNo,
        seq: siblings.total + 1,
        teamAId: teamAId,
        teamBId: teamBId,
        scheduledAt: scheduledAt || 0,
        venue: venue,
        status: 'scheduled',
        // 手动加的场次在重新生成赛程时会被保留：组织者手排的补赛/友谊赛不该被算法冲掉
        manual: true,
        matchId: '',
        forfeitTeamId: '',
        ruleOverride: null,
        createTime: Date.now(),
        updateTime: Date.now(),
      },
    })
    return ok({ _id: res2._id, updated: false })
  },

  async removeFixture (d, r) {
    const id = trimStr(d.fixtureId)
    if (!id) return err('INVALID_INPUT', '缺少赛程 id')
    const res = await leagueFixtures.doc(id).get().catch(function () { return null })
    if (!res || !res.data) return err('NOT_FOUND', '这场比赛不存在')
    const fx = Object.assign({ _id: id }, res.data)

    const e = await loadLeagueEvent(fx.eventId)
    if (e.error) return e.error
    const forbidden = requireManage(e.value, r)
    if (forbidden) return forbidden
    if (fx.matchId) {
      return err('MATCHES_EXIST', '这场比赛已经录入战绩了，请先删掉比赛记录')
    }
    await leagueFixtures.doc(id).remove()
    return ok({ removed: true })
  },

  /**
   * 批量删除赛程。
   *
   * **只要有一场已录入战绩，整批拒绝**，和单场删除同一条规则：比赛记录按 fixtureId
   * 挂着，删了赛程就成孤儿。半删半留的语义没法解释，所以宁可整批不动。
   */
  async removeFixtures (d, r) {
    const e = await loadLeagueEvent(d.eventId)
    if (e.error) return e.error
    const evt = e.value
    const forbidden = requireManage(evt, r)
    if (forbidden) return forbidden

    const raw = Array.isArray(d.fixtureIds) ? d.fixtureIds : []
    const ids = []
    for (let i = 0; i < raw.length; i++) {
      const id = trimStr(raw[i])
      if (id && ids.indexOf(id) < 0) ids.push(id)
    }
    if (ids.length === 0) return err('INVALID_INPUT', '没有选中任何赛程')
    if (ids.length > MAX_BULK_DELETE) {
      return err('INVALID_INPUT', '一次最多删除 ' + MAX_BULK_DELETE + ' 场，请分批操作')
    }

    // 云数据库没有"按 id 批量删"，先按 id 取出来做校验，再按条件删
    const rows = await fetchByIds(db, 'leagueFixtures', ids, { label: '待删除赛程' })
    const mine = {}
    for (let i = 0; i < rows.length; i++) {
      if (rows[i].eventId === evt._id) mine[rows[i]._id] = rows[i]
    }
    const missing = ids.filter(function (id) { return !mine[id] })
    if (missing.length > 0) {
      return err('NOT_FOUND', '有 ' + missing.length + ' 场赛程不存在或不属于本活动，请刷新后重试')
    }

    const blocked = ids.filter(function (id) { return !!mine[id].matchId })
    if (blocked.length > 0) {
      return err('MATCHES_EXIST',
        '选中的比赛里有 ' + blocked.length + ' 场已经录入了战绩，请先删掉比赛记录再删赛程',
        { blockedCount: blocked.length })
    }

    let removed = 0
    for (let i = 0; i < ids.length; i += 100) {
      removed += await removeWhere(db, 'leagueFixtures', {
        eventId: evt._id,
        _id: _.in(ids.slice(i, i + 100)),
      })
    }
    return ok({ removed: removed })
  },

  /** 整队弃权：对方按联赛配置的弃权分判胜，不写比赛记录。 */
  async forfeitFixture (d, r) {
    const id = trimStr(d.fixtureId)
    if (!id) return err('INVALID_INPUT', '缺少赛程 id')
    const res = await leagueFixtures.doc(id).get().catch(function () { return null })
    if (!res || !res.data) return err('NOT_FOUND', '这场比赛不存在')
    const fx = Object.assign({ _id: id }, res.data)

    const e = await loadLeagueEvent(fx.eventId)
    if (e.error) return e.error
    const evt = e.value
    const forbidden = requireManage(evt, r)
    if (forbidden) return forbidden
    if (fx.matchId) {
      return err('MATCHES_EXIST', '这场比赛已经录入战绩了，请先删掉比赛记录再登记弃权')
    }

    const teamId = trimStr(d.forfeitTeamId)
    if (teamId !== fx.teamAId && teamId !== fx.teamBId) {
      return err('INVALID_INPUT', '弃权的队伍必须是这场比赛的两方之一')
    }

    await leagueFixtures.doc(id).update({
      data: {
        status: 'finished',
        forfeitTeamId: teamId,
        note: trimStr(d.note).slice(0, 60),
        updateTime: Date.now(),
      },
    })
    return ok({ _id: id, forfeitTeamId: teamId })
  },
}

// ---------------------------------------------------------------- 院系冲突

/**
 * 院系联赛的"一院一队"。
 *
 * 判在**审核通过**这一刻，而不是建队时：组织者可以先建一堆队、再逐个调整院系，
 * 建队时就卡死会让"补一个院系、改一下归属"变成一堆删除重建。
 *
 * 允许联队（一支队挂多个院系），所以冲突判定是"任何一个院系已经被别的队占用"。
 */
async function findDepartmentClash (eventId, team) {
  const keys = team.departmentKeys || []
  if (keys.length === 0) return null
  const other = await fetchAll(function () {
    return leagueTeams.where({ eventId: eventId })
  }, { label: '院系占用检查' })
  for (let i = 0; i < other.length; i++) {
    const t = other[i]
    if (t._id === team._id) continue
    if (t.status !== 'approved' && t.status !== 'locked') continue
    const theirs = t.departmentKeys || []
    for (let j = 0; j < keys.length; j++) {
      if (theirs.indexOf(keys[j]) >= 0) {
        return { keyword: keys[j], teamId: t._id, teamName: t.name }
      }
    }
  }
  return null
}

/**
 * 校验并清洗队伍的院系绑定。
 * 自由组队模式忽略这个字段（一律存空数组）——存着只会让人以为它有用。
 */
function pickDepartments (raw, cfg) {
  if (cfg.teamMode !== 'department') return { value: [] }
  const list = Array.isArray(raw) ? raw : []
  const out = []
  for (let i = 0; i < list.length; i++) {
    const s = trimStr(list[i])
    if (!s) continue
    if (cfg.departments.indexOf(s) < 0) {
      return { error: err('INVALID_INPUT', '院系列表里没有「' + s + '」') }
    }
    if (out.indexOf(s) < 0) out.push(s)
  }
  if (out.length === 0) return { error: err('INVALID_INPUT', '请选择队伍所属院系') }
  if (out.length > MAX_DEPT_PER_TEAM) {
    return { error: err('INVALID_INPUT', '一支队伍最多绑定 ' + MAX_DEPT_PER_TEAM + ' 个院系') }
  }
  return { value: out }
}

/** 联赛级默认比赛规则（供比赛页和赛程页展示用）。 */
exports.main = async function (event) {
  const wxContext = cloud.getWXContext()
  const openid = wxContext.OPENID
  if (!openid) return err('NO_AUTH', '无法获取用户身份')

  const action = event && event.action
  const handler = Object.prototype.hasOwnProperty.call(actions, action) ? actions[action] : null
  if (!handler) return err('UNKNOWN_ACTION', '未知操作：' + action)

  try {
    const r = await roles.loadRoles(db, openid)
    return ensureEnvelope(await handler(event.data || {}, r), action)
  } catch (e) {
    console.error('[hat-league] action=' + action, e)
    return err('INTERNAL', (e && e.message) || '服务异常，请重试')
  }
}
