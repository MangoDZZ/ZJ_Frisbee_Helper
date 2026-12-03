'use strict'

const api = require('../../utils/api.js')
const mr = require('../../utils/match-rules.js')
const share = require('../../utils/share.js')

/**
 * 一场比赛的逐分记录（只读）。
 *
 * 为什么不把记分页设成只读：记分页有阶段切换、计时器、草稿、自动暂存这些
 * "正在记"的状态，给参与者打开会在后台乱跳阶段、甚至误触记分。这里只是一份快照。
 *
 * 谁能看：能看到这个活动的人。HAT 的分队还没发布时参与者看不到（云函数拦）。
 */
Page({
  data: {
    matchId: '',
    fixtureId: '',
    tournamentId: '',
    loading: true,
    failMessage: '',
    eventName: '',
    subText: '',
    isLeague: false,
    canManage: false,

    teamAName: '',
    teamBName: '',
    scoreText: '',
    statusText: '',
    statusClass: '',
    clockText: '',
    notes: '',
    mvpText: '',
    forfeitText: '',
    hasTimeline: false,

    points: [],
    tallyA: [],
    tallyB: [],
  },

  onLoad: function (q) {
    this.setData({ matchId: q.matchId || '' })
    if (!this.data.matchId) {
      this.setData({ loading: false, failMessage: '缺少比赛记录 id' })
      return
    }
    this.load()
  },

  onPullDownRefresh: function () {
    this.load().then(function () { wx.stopPullDownRefresh() })
  },

  onShareAppMessage: function () {
    return share.withImage({
      title: this.data.eventName
        ? this.data.eventName + ' ' + this.data.scoreText
        : '比赛记录',
      path: '/pages/match-report/match-report?matchId=' + this.data.matchId,
    })
  },

  load: function () {
    const that = this
    return api.match('getMatchReport', { matchId: this.data.matchId },
      { loading: false, toastError: false })
      .then(function (d) {
        const m = d.match || {}
        const now = m.endedAt > 0 ? m.endedAt : Date.now()
        const clockText = m.startedAt
          ? '用时 ' + mr.formatClock(Math.max(0, Math.floor((now - m.startedAt) / 1000)))
          : ''

        const points = (m.points || []).map(function (p, i) {
          return {
            key: 'p' + i,
            seq: i + 1,
            team: p.team,
            teamName: p.team === 'A' ? m.teamAName : m.teamBName,
            timeText: p.t !== null && p.t !== undefined ? mr.formatClock(p.t) : '—',
            scorerName: p.scorer ? p.scorer.name : '(已退出)',
            assistName: p.assist ? p.assist.name : '',
          }
        })

        that.setData({
          loading: false,
          failMessage: '',
          eventName: d.eventName || '',
          subText: d.isLeague ? (d.roundText || d.tournamentName || '') : (d.tournamentName || ''),
          isLeague: !!d.isLeague,
          canManage: !!d.canManage,
          fixtureId: d.fixtureId || '',
          tournamentId: d.tournamentId || '',

          teamAName: m.teamAName || '甲方',
          teamBName: m.teamBName || '乙方',
          scoreText: m.scoreA + ' : ' + m.scoreB,
          statusText: m.status === 'live' ? '进行中' : '已结束',
          statusClass: m.status === 'live' ? 'tag-live' : 'tag-divided',
          clockText: clockText,
          notes: m.notes || '',
          mvpText: (m.mvps || []).map(function (x) { return x.name }).join('、'),
          forfeitText: (m.forfeits || []).map(function (x) { return x.name }).join('、'),
          // 老比赛只存了比分、没有逐分明细，这时不要显示一张空表
          hasTimeline: points.length > 0,
          points: points,
          tallyA: tally(points, 'A', m.participantsA || []),
          tallyB: tally(points, 'B', m.participantsB || []),
        })
      })
      .catch(function (e) {
        that.setData({ loading: false, failMessage: e.message })
      })
  },

  /** 组织者从这里直接跳去记分页，改完回来看到的就是最新记录。 */
  goEdit: function () {
    const d = this.data
    const params = d.isLeague
      ? 'fixtureId=' + d.fixtureId
      : 'tournamentId=' + d.tournamentId
    wx.navigateTo({
      url: '/pages/match-edit/match-edit?' + params + '&matchId=' + d.matchId,
    })
  },
})

/**
 * 本场每个上场队员的得分与助攻。
 *
 * 以上场名单为基准而不是"得过分的人"：0 分 0 助攻的队员也要出现在表里，
 * 否则看的人会以为他没上场。
 */
function tally (points, side, participants) {
  const rows = []
  const byName = {}
  function rowOf (id, name) {
    const row = { _id: id, name: name, goals: 0, assists: 0 }
    rows.push(row)
    byName[name] = row
    return row
  }
  for (let i = 0; i < participants.length; i++) {
    rowOf(participants[i]._id, participants[i].name)
  }
  for (let i = 0; i < points.length; i++) {
    const pt = points[i]
    if (pt.team !== side) continue
    // 中途退队的人已经不在名单里，但记录里还有他的分，补一行
    if (pt.scorerName && !byName[pt.scorerName]) {
      rowOf(pt.scorer || pt.scorerName, pt.scorerName)
    }
    if (pt.scorerName && byName[pt.scorerName]) byName[pt.scorerName].goals++
    if (pt.assistName && byName[pt.assistName]) byName[pt.assistName].assists++
  }
  return rows.map(function (r) {
    return Object.assign({}, r, {
      text: r.goals + ' 分' + (r.assists > 0 ? ' · ' + r.assists + ' 助攻' : ''),
    })
  }).sort(function (a, b) {
    if (b.goals !== a.goals) return b.goals - a.goals
    return b.assists - a.assists
  })
}
