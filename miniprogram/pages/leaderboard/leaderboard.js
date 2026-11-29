'use strict'

const api = require('../../utils/api.js')
const eventConfig = require('../../utils/event-config.js')
const fmt = require('../../utils/format.js')
const share = require('../../utils/share.js')

Page({
  data: {
    eventId: '',
    loading: true,
    failMessage: '',
    eventName: '',
    // personal = 个人积分榜；team = 经典 HAT 的队伍战绩
    mode: 'personal',
    eventType: 'personal',
    boardLabel: '积分榜',
    tournamentName: '',
    hasDivision: false,
    matchCount: 0,
    teamCount: 0,
    // 分组赛：每个小组独立排名，所以要单独给出一列组名，否则会被误读成总排名
    groups: [],
    leagueTeams: [],
    leagueRulesText: '',
    teams: [],
    rows: [],
    totals: null,
    tournamentCount: 0,
    liveMatchCount: 0,
    ruleGroups: [],
    recentDraws: [],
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
      title: (this.data.eventName || '飞盘 HAT') + ' ' + this.data.boardLabel,
      path: '/pages/leaderboard/leaderboard?eventId=' + this.data.eventId,
    })
  },

  load: function () {
    const that = this
    return api.match('leaderboard', { eventId: this.data.eventId },
      { loading: false, toastError: false })
      .then(function (d) {
        const mode = d.mode === 'team' ? 'team' : d.mode === 'league' ? 'league' : 'personal'
        const boardLabel = eventConfig.boardLabel(d.eventType)
        // 经典 HAT 这一页显示的是队伍胜负，导航标题跟着类型走
        wx.setNavigationBarTitle({ title: boardLabel })
        that.setData({
          loading: false,
          failMessage: '',
          mode: mode,
          eventType: d.eventType || 'personal',
          boardLabel: boardLabel,
          eventName: d.eventName,
          tournamentName: d.tournamentName || '',
          hasDivision: !!d.hasDivision,
          matchCount: d.matchCount || 0,
          teamCount: d.teamCount || 0,
          groups: d.groups || [],
          leagueTeams: (d.teams || []).map(function (t) {
            return Object.assign({}, t, {
              diffText: (t.diff > 0 ? '+' : '') + t.diff,
              recordText: t.played + ' 场 ' + t.won + ' 胜 ' + t.drawn + ' 平 ' + t.lost + ' 负',
              forfeitText: t.forfeitCount > 0 ? '弃权 ' + t.forfeitCount + ' 场' : '',
              // 组内名次：前三的高亮只看组内，跨组比名次没有意义
              rankClass: t.rank <= 3 && t.played > 0 ? 'rank-top rank-' + t.rank : '',
            })
          }),
          leagueRulesText: d.rules && d.mode === 'league'
            ? '胜 ' + d.rules.win + ' 分 · 平 ' + d.rules.draw + ' 分 · 负 ' +
              d.rules.loss + ' 分 · 弃权判 0:' + d.rules.forfeitScore
            : '',
          teams: (d.teams || []).map(function (t) {
            return Object.assign({}, t, {
              diffText: (t.diff > 0 ? '+' : '') + t.diff,
            })
          }),
          totals: d.totals || { matchCount: 0, playedCount: 0, playerCount: 0 },
          tournamentCount: d.tournamentCount || 0,
          liveMatchCount: d.liveMatchCount || 0,
          ruleGroups: ruleGroupsOf(d.rules),
          recentDraws: (d.recentDraws || []).map(function (x) {
            return Object.assign({}, x, {
              timeText: fmt.formatDateTime(x.createTime),
              namesText: (x.names || []).join('、'),
            })
          }),
          rows: (d.rows || []).map(function (r) {
            return Object.assign({}, r, {
              genderText: fmt.genderText(r.gender),
              // 事件调整单独标出来，免得看到"比赛没打却有分"觉得算错了
              eventText: r.eventDelta
                ? '含随机事件 ' + (r.eventDelta > 0 ? '+' : '') + r.eventDelta
                : '',
              resetText: r.reset ? '累计弃赛 ' + ruleValue(d.rules, 'forfeitReset') + ' 次，积分归零' : '',
              // 积分相同时按"得分+助攻"排名，所以必须把这条数据摆出来——否则同样的积分
              // 却一个第三一个第四，看榜的人无法自己核对。没有逐分明细时不显示。
              pointText: r.total > 0
                ? '得分 ' + r.goals + ' · 助攻 ' + r.assists + '（共 ' + r.total + '）'
                : '',
              recordText: r.played > 0 || r.forfeitCount > 0
                ? r.tournamentCount + ' 场赛事 · ' + r.played + ' 战 ' +
                  r.won + ' 胜 ' + r.lost + ' 负' +
                  (r.forfeitCount > 0 ? ' · 弃赛 ' + r.forfeitCount + ' 次' : '')
                : '未上场',
              // 前三名给个高亮，其余保持朴素
              rankClass: r.points > 0 && r.rank <= 3 ? 'rank-top rank-' + r.rank : '',
              dimClass: r.played === 0 && !r.eventDelta ? 'row-dim' : '',
            })
          }),
        })
      })
      .catch(function (e) {
        that.setData({ loading: false, failMessage: e.message })
      })
  },

  goTournaments: function () {
    wx.navigateTo({ url: '/pages/tournaments/tournaments?eventId=' + this.data.eventId })
  },

  goStats: function () {
    wx.navigateTo({ url: '/pages/stats/stats?eventId=' + this.data.eventId })
  },
})

/**
 * 计分规则的兜底默认值，与云函数 lib/score.js 保持一致。
 *
 * 必须有一份兜底：改前端要审核、改云函数立即生效，线上必然存在"新前端 + 旧云函数"的
 * 组合。旧云函数不回 forfeit / forfeitReset 时，直接拼字符串会显示成
 * 「弃赛 undefined」，所以这里逐个字段校验，缺了就用默认值。
 */
const RULE_FALLBACK = { win: 3, loss: 1, mvp: 1, forfeit: -3, forfeitReset: 2 }

function ruleValue (raw, key) {
  const n = Number(raw && raw[key])
  return isFinite(n) ? n : RULE_FALLBACK[key]
}

/** 把规则拆成分级条目（胜负 / MVP / 弃赛 / 并列判定），一条一行。 */
function ruleGroupsOf (raw) {
  const r = {
    win: ruleValue(raw, 'win'),
    loss: ruleValue(raw, 'loss'),
    mvp: ruleValue(raw, 'mvp'),
    forfeit: ruleValue(raw, 'forfeit'),
    forfeitReset: ruleValue(raw, 'forfeitReset'),
  }
  return [
    { label: '胜负', text: '胜 +' + r.win + '　负 +' + r.loss },
    { label: 'MVP', text: '每获选一次 +' + r.mvp },
    { label: '弃赛', text: r.forfeit + ' 分，累计 ' + r.forfeitReset + ' 次积分归零' },
    { label: '同分', text: '积分相同时，比得分 + 助攻的总数' },
  ]
}
