'use strict'

const api = require('../../utils/api.js')
const eventConfig = require('../../utils/event-config.js')
const fmt = require('../../utils/format.js')
const share = require('../../utils/share.js')

/**
 * 联赛主页：队伍 / 赛程 / 积分榜。
 *
 * 三块数据来自两个云函数（hat-league 管队伍与赛程，hat-match 管积分榜），
 * 所以用 Promise.all 并行取。积分榜允许失败——队伍还没建齐时它本来就没内容，
 * 不该让整页变成错误状态。
 */

const TEAM_STATUS_TEXT = {
  pending: '待审核',
  approved: '已通过',
  locked: '已锁定',
  rejected: '未通过',
  withdrawn: '已退出',
}
const TEAM_STATUS_CLASS = {
  pending: 'tag-draft',
  approved: 'tag-open',
  locked: 'tag-divided',
  rejected: 'tag-full',
  withdrawn: 'tag-closed',
}
const FIXTURE_STATUS_TEXT = {
  scheduled: '未开始',
  live: '进行中',
  finished: '已结束',
  postponed: '延期',
  cancelled: '已取消',
}

Page({
  data: {
    eventId: '',
    tab: 'teams',
    loading: true,
    failMessage: '',
    eventName: '',
    eventType: 'league-club',
    isOrganizer: false,
    isDept: false,
    config: null,
    configText: '',
    boardLabel: '积分榜',

    teams: [],
    teamCount: 0,
    myTeamId: '',
    canCreateTeam: false,
    signupOpen: false,
    lockedTeamCount: 0,
    canGenerate: false,
    groups: [],
    ungroupedCount: 0,
    groupText: '',

    rounds: [],
    fixtureCount: 0,
    totalRounds: 0,
    // 批量删除赛程：selMap 以 fixtureId 为键，WXML 里直接 selMap[f._id] 取，
    // 嵌套两层 wx:for 下没有别的办法逐场判断选中状态
    selectMode: false,
    selMap: {},
    selCount: 0,
    allSelected: false,

    table: [],
    matchCount: 0,
    liveMatchCount: 0,
    tableRulesText: '',
    tableFailText: '',
  },

  onLoad: function (q) {
    this.setData({ eventId: q.eventId || '' })
  },

  onShow: function () {
    if (this.data.eventId) this.load()
  },

  onPullDownRefresh: function () {
    this.load().then(function () { wx.stopPullDownRefresh() })
  },

  onShareAppMessage: function () {
    return share.withImage({
      title: (this.data.eventName || '飞盘联赛'),
      path: '/pages/league/league?eventId=' + this.data.eventId,
    })
  },

  load: function () {
    const that = this
    const eventId = this.data.eventId
    this.setData({ loading: true, failMessage: '' })

    return Promise.all([
      api.league('listLeagueTeams', { eventId: eventId }, { loading: false, toastError: false }),
      api.league('listFixtures', { eventId: eventId }, { loading: false, toastError: false }),
      api.match('leaderboard', { eventId: eventId }, { loading: false, toastError: false })
        .catch(function (e) { return { __error: e.message } }),
    ]).then(function (r) {
      const t = r[0]
      const f = r[1]
      const b = r[2]

      wx.setNavigationBarTitle({ title: t.eventName || '联赛' })
      const cfg = t.config || {}
      const tableFail = b && b.__error ? b.__error : ''

      that.setData({
        loading: false,
        eventName: t.eventName,
        eventType: t.eventType,
        isOrganizer: !!t.isOrganizer,
        isDept: t.eventType === eventConfig.TYPE_LEAGUE_DEPT,
        config: cfg,
        boardLabel: eventConfig.boardLabel(t.eventType),
        configText: configTextOf(cfg),
        teams: (t.list || []).map(function (x) {
          return Object.assign({}, x, {
            statusText: TEAM_STATUS_TEXT[x.status] || x.status,
            statusClass: TEAM_STATUS_CLASS[x.status] || 'tag-closed',
          })
        }),
        teamCount: t.teamCount || 0,
        myTeamId: t.myTeamId || '',
        canCreateTeam: !!t.canCreateTeam,
        signupOpen: !!t.signupOpen,
        lockedTeamCount: (f && f.lockedTeamCount) || 0,
        // 只要还没录过战绩就可以重新生成赛程——解锁加队伍之后正需要这个
        canGenerate: !!t.isOrganizer && (t.teamCount || 0) >= 2 &&
          (f ? (f.recordedCount || 0) === 0 : true),
        groups: t.groups || [],
        ungroupedCount: t.ungroupedCount || 0,
        groupText: (t.groups || []).length > 0
          ? (t.groups || []).join(' / ') + ' 组'
          : '',

        rounds: groupByRound(f && f.list),
        fixtureCount: (f && f.list ? f.list.length : 0),
        totalRounds: maxRound(f && f.list),

        // 每次重新载入都退出批量选择：赛程可能已经被重新生成，旧的选中 id 会指向不存在的场次
        selectMode: false,
        selMap: {},
        selCount: 0,
        allSelected: false,

        tableFailText: tableFail,
        table: b && b.teams ? b.teams.map(decorateTableRow) : [],
        matchCount: b && b.matchCount ? b.matchCount : 0,
        liveMatchCount: b && b.liveMatchCount ? b.liveMatchCount : 0,
        tableRulesText: b && b.rules
          ? '胜 ' + b.rules.win + ' 分 · 平 ' + b.rules.draw + ' 分 · 负 ' +
            b.rules.loss + ' 分 · 弃权判 0:' + b.rules.forfeitScore
          : '',
      })
    }).catch(function (e) {
      that.setData({ loading: false, failMessage: e.message })
    })
  },

  switchTab: function (e) {
    const tab = e.currentTarget.dataset.tab
    // 批量删除只在赛程页有意义，切走时一并退出，免得回来时是一堆已勾选的旧状态
    this.setData({ tab: tab, selectMode: false, selMap: {}, selCount: 0, allSelected: false })
  },

  openTeam: function (e) {
    wx.navigateTo({
      url: '/pages/league-team/league-team?teamId=' + e.currentTarget.dataset.id,
    })
  },

  createTeam: function () {
    wx.navigateTo({
      url: '/pages/league-team-edit/league-team-edit?eventId=' + this.data.eventId,
    })
  },

  setGroups: function () {
    wx.navigateTo({
      url: '/pages/league-groups/league-groups?eventId=' + this.data.eventId,
    })
  },

  unlock: function () {
    const that = this
    wx.showModal({
      title: '取消锁定',
      content: '取消后队伍可以继续增减队员，组织者也可以继续审核。' +
        '已经录入比赛记录时不允许取消。确定吗？',
      success: function (r) {
        if (!r.confirm) return
        api.league('unlockLeagueTeams', { eventId: that.data.eventId }, { loading: '处理中' })
          .then(function (d) {
            wx.showToast({ title: d.unlocked ? '已解除 ' + d.unlocked + ' 支' : '本来就没锁定', icon: 'success' })
            return that.load()
          })
          .catch(function () {})
      },
    })
  },

  addFixture: function () {
    wx.navigateTo({
      url: '/pages/league-fixture/league-fixture?eventId=' + this.data.eventId,
    })
  },

  openFixture: function (e) {
    const id = e.currentTarget.dataset.id
    const status = e.currentTarget.dataset.status
    const matchId = e.currentTarget.dataset.match
    // 批量删除模式下点一场比赛是"选中它"，不是进记录页
    if (this.data.selectMode) {
      this.togglePick(id)
      return
    }
    if (status === 'cancelled') {
      wx.showToast({ title: '这场比赛已取消', icon: 'none' })
      return
    }
    if (!this.data.isOrganizer) {
      // 参与者看只读的逐分记录。还没有战绩的场次没什么可看的，给一句能解释的提示。
      if (!matchId) {
        wx.showToast({ title: '这场还没录入战绩', icon: 'none' })
        return
      }
      wx.navigateTo({ url: '/pages/match-report/match-report?matchId=' + matchId })
      return
    }
    wx.navigateTo({ url: '/pages/match-edit/match-edit?fixtureId=' + id })
  },

  editFixture: function (e) {
    wx.navigateTo({
      url: '/pages/league-fixture/league-fixture?eventId=' + this.data.eventId +
        '&fixtureId=' + e.currentTarget.dataset.id,
    })
  },

  approveTeam: function (e) {
    const that = this
    const id = e.currentTarget.dataset.id
    api.league('approveLeagueTeam', { teamId: id }, { loading: '审核中' })
      .then(function () {
        wx.showToast({ title: '已通过', icon: 'success' })
        return that.load()
      })
      .catch(function () {})
  },

  rejectTeam: function (e) {
    const that = this
    const id = e.currentTarget.dataset.id
    wx.showModal({
      title: '不通过这支队伍',
      editable: true,
      placeholderText: '原因（选填，队长能看到）',
      success: function (r) {
        if (!r.confirm) return
        api.league('rejectLeagueTeam', { teamId: id, reason: r.content || '' },
          { loading: '处理中' })
          .then(function () {
            wx.showToast({ title: '已处理', icon: 'success' })
            return that.load()
          })
          .catch(function () {})
      },
    })
  },

  lockTeams: function () {
    const that = this
    wx.showModal({
      title: '锁定报名',
      content: '锁定后队伍不能再增减队员，之后就可以生成赛程了。确定锁定吗？',
      success: function (r) {
        if (!r.confirm) return
        api.league('lockLeagueTeams', { eventId: that.data.eventId }, { loading: '锁定中' })
          .then(function (d) {
            wx.showToast({ title: '已锁定 ' + d.locked + ' 支', icon: 'success' })
            return that.load()
          })
          .catch(function () {})
      },
    })
  },

  generate: function () {
    const that = this
    const cfg = this.data.config || {}
    const grouped = this.data.groups.length > 0 && this.data.ungroupedCount === 0
    wx.showModal({
      title: this.data.fixtureCount > 0 ? '重新生成赛程' : '生成赛程',
      content: grouped
        ? '按 ' + this.data.groups.join('/') + ' 各组内部' +
          (cfg.format === 'double' ? '双循环' : '单循环') + '排赛程。' +
          '已手动添加的场次会保留，自动生成的会被替换。'
        : '按' + (cfg.format === 'double' ? '双循环' : '单循环') + '为 ' +
          this.data.teamCount + ' 支队伍排赛程。已手动添加的场次会保留。',
      success: function (r) {
        if (!r.confirm) return
        api.league('generateFixtures', { eventId: that.data.eventId }, { loading: '生成中' })
          .then(function (d) {
            wx.showToast({
              title: d.grouped
                ? '已生成 ' + d.groupCount + ' 组共 ' + d.created + ' 场'
                : '已生成 ' + d.created + ' 场',
              icon: 'success',
            })
            that.setData({ tab: 'schedule' })
            return that.load()
          })
          .catch(function () {})
      },
    })
  },

  forfeit: function (e) {
    const that = this
    const d = e.currentTarget.dataset
    wx.showActionSheet({
      itemList: [d.an + ' 弃权', d.bn + ' 弃权'],
      success: function (r) {
        const teamId = r.tapIndex === 0 ? d.a : d.b
        api.league('forfeitFixture', { fixtureId: d.id, forfeitTeamId: teamId },
          { loading: '登记中' })
          .then(function () {
            wx.showToast({ title: '已登记弃权', icon: 'success' })
            return that.load()
          })
          .catch(function () {})
      },
    })
  },

  /**
   * 可删除的场次 = 还没录入战绩的场次。已录战绩的干脆不让选中：
   * 后端也会整批拒绝，让人先选中再吃一个失败提示是多余的一步。
   */
  deletableIds: function () {
    const out = []
    for (let i = 0; i < this.data.rounds.length; i++) {
      const list = this.data.rounds[i].list
      for (let j = 0; j < list.length; j++) {
        if (!list[j].matchId) out.push(list[j]._id)
      }
    }
    return out
  },

  toggleSelectMode: function () {
    const on = !this.data.selectMode
    this.setData({ selectMode: on, selMap: {}, selCount: 0, allSelected: false })
    if (on) wx.showToast({ title: '点比赛选中，再点底部删除', icon: 'none' })
  },

  togglePick: function (e) {
    const id = typeof e === 'string' ? e : e.currentTarget.dataset.id
    if (this.deletableIds().indexOf(id) < 0) {
      wx.showToast({ title: '这场已录入战绩，先删比赛记录', icon: 'none' })
      return
    }
    const map = Object.assign({}, this.data.selMap)
    if (map[id]) delete map[id]
    else map[id] = true
    this.applySelection(map)
  },

  selectAll: function () {
    if (this.data.allSelected) {
      this.applySelection({})
      return
    }
    const ids = this.deletableIds()
    const map = {}
    for (let i = 0; i < ids.length; i++) map[ids[i]] = true
    this.applySelection(map)
  },

  applySelection: function (map) {
    const ids = this.deletableIds()
    let n = 0
    for (let i = 0; i < ids.length; i++) {
      if (map[ids[i]]) n++
    }
    this.setData({
      selMap: map,
      selCount: n,
      allSelected: ids.length > 0 && n === ids.length,
    })
  },

  bulkDelete: function () {
    const that = this
    const map = this.data.selMap
    const ids = this.deletableIds().filter(function (id) { return map[id] })
    if (ids.length === 0) return
    wx.showModal({
      title: '删除 ' + ids.length + ' 场赛程',
      content: '删除后不可恢复。已登记的弃权会一起清掉，积分榜随之变化。',
      confirmText: '删除',
      success: function (r) {
        if (!r.confirm) return
        api.league('removeFixtures', { eventId: that.data.eventId, fixtureIds: ids },
          { loading: '删除中' })
          .then(function (d) {
            wx.showToast({ title: '已删除 ' + d.removed + ' 场', icon: 'success' })
            return that.load()
          })
          .catch(function () {})
      },
    })
  },

  goStats: function () {
    wx.navigateTo({ url: '/pages/stats/stats?eventId=' + this.data.eventId })
  },

  goManage: function () {
    wx.navigateTo({ url: '/pages/manage/manage?eventId=' + this.data.eventId })
  },

  goEdit: function () {
    wx.navigateTo({ url: '/pages/event-edit/event-edit?eventId=' + this.data.eventId })
  },
})

function configTextOf (cfg) {
  if (!cfg || !cfg.teamCap) return ''
  return '最多 ' + cfg.teamCap + ' 支 · 大名单 ' + cfg.minRoster + '-' + cfg.maxRoster +
    ' 人 · ' + (cfg.format === 'double' ? '双循环' : '单循环')
}

function groupByRound (list) {
  const rows = list || []
  const byKey = {}
  const order = []
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i]
    // 分组赛程的轮次是组内独立的：A 组第 1 轮和 B 组第 1 轮要分开显示，
    // 否则"第 1 轮"里会混进两组毫不相干的比赛
    const key = (r.group || '') + '|' + r.round
    if (!byKey[key]) {
      byKey[key] = { group: r.group || '', round: r.round, list: [] }
      order.push(key)
    }
    byKey[key].list.push(decorateFixture(r))
  }
  return order.map(function (k) { return byKey[k] })
}

function maxRound (list) {
  const rows = list || []
  let max = 0
  for (let i = 0; i < rows.length; i++) {
    if (rows[i].round > max) max = rows[i].round
  }
  return max
}

function decorateFixture (f) {
  const hasScore = f.scoreA !== null && f.scoreA !== undefined
  return Object.assign({}, f, {
    statusText: FIXTURE_STATUS_TEXT[f.status] || f.status,
    statusClass: f.status === 'finished' ? 'tag-divided'
      : f.status === 'live' ? 'tag-live'
        : f.status === 'cancelled' ? 'tag-closed' : 'tag-open',
    scoreText: hasScore ? (f.scoreA + ' : ' + f.scoreB) : '未开赛',
    timeText: f.scheduledAt ? fmt.formatFullDateTime(f.scheduledAt) : '',
    forfeitText: f.forfeitTeamId ? (f.forfeitTeamName + ' 弃权') : '',
  })
}

function decorateTableRow (t) {
  return Object.assign({}, t, {
    diffText: (t.diff > 0 ? '+' : '') + t.diff,
    recordText: t.played + ' 场 ' + t.won + ' 胜 ' + t.drawn + ' 平 ' + t.lost + ' 负',
    forfeitText: t.forfeitCount > 0 ? '弃权 ' + t.forfeitCount + ' 场' : '',
    rankClass: t.rank <= 3 && t.played > 0 ? 'rank-top rank-' + t.rank : '',
  })
}