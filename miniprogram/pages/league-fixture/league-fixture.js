'use strict'

const api = require('../../utils/api.js')
const fmt = require('../../utils/format.js')

/**
 * 单场赛程的新增 / 改期。
 *
 * 自动生成的赛程也能在这里改时间和场地——生成算法只管"谁跟谁打"，
 * 具体哪天几点、哪块场地是现实里天天要变的。
 */
Page({
  data: {
    eventId: '',
    fixtureId: '',
    loading: true,
    failMessage: '',
    eventName: '',
    teams: [],
    teamNames: [],
    teamAIndex: -1,
    teamBIndex: -1,
    round: '1',
    date: '',
    time: '',
    venue: '',
    submitting: false,
    // 已录入战绩或已弃权的场次不允许再改对阵
    locked: false,
    statusText: '',
    scoreText: '',
    isEdit: false,
  },

  onLoad: function (q) {
    const that = this
    const eventId = q.eventId || ''
    const fixtureId = q.fixtureId || ''
    this.setData({ eventId: eventId, fixtureId: fixtureId, isEdit: !!fixtureId })

    api.league('listFixtures', { eventId: eventId }, { loading: '加载中', toastError: false })
      .then(function (d) {
        const teams = d.teams || []
        let teamAIndex = -1
        let teamBIndex = -1
        let round = '1'
        let date = ''
        let time = ''
        let venue = ''
        let locked = false
        let statusText = ''
        let scoreText = ''

        if (fixtureId) {
          const f = (d.list || []).filter(function (x) { return x._id === fixtureId })[0]
          if (!f) {
            that.setData({ loading: false, failMessage: '这场比赛不存在或已被删除' })
            return
          }
          teamAIndex = indexOfTeam(teams, f.teamAId)
          teamBIndex = indexOfTeam(teams, f.teamBId)
          round = String(f.round)
          if (f.scheduledAt) {
            const s = fmt.splitTimestamp(f.scheduledAt)
            date = s.date
            time = s.time
          }
          venue = f.venue || ''
          locked = !!f.matchId || !!f.forfeitTeamId
          statusText = f.status === 'cancelled' ? '已取消' : (f.matchId ? '已录入战绩' : '')
          scoreText = (f.scoreA === null || f.scoreA === undefined) ? '' : (f.scoreA + ' : ' + f.scoreB)
        }

        that.setData({
          loading: false,
          eventName: d.eventName,
          teams: teams,
          teamNames: teams.map(function (t) { return t.name }),
          teamAIndex: teamAIndex,
          teamBIndex: teamBIndex,
          round: round,
          date: date,
          time: time,
          venue: venue,
          locked: locked,
          statusText: statusText,
          scoreText: scoreText,
        })
        wx.setNavigationBarTitle({ title: fixtureId ? '修改比赛' : '添加比赛' })
      })
      .catch(function (e) {
        that.setData({ loading: false, failMessage: e.message })
      })
  },

  pickTeamA: function (e) {
    this.setData({ teamAIndex: Number(e.detail.value) })
  },

  pickTeamB: function (e) {
    this.setData({ teamBIndex: Number(e.detail.value) })
  },

  onInput: function (e) {
    const patch = {}
    patch[e.currentTarget.dataset.field] = e.detail.value
    this.setData(patch)
  },

  pickDate: function (e) {
    this.setData({ date: e.detail.value })
  },

  pickTime: function (e) {
    this.setData({ time: e.detail.value })
  },

  clearTime: function () {
    this.setData({ date: '', time: '' })
  },

  submit: function () {
    const A = this.data.teamAIndex
    const B = this.data.teamBIndex
    if (A < 0 || B < 0) return warn('请选择对阵双方')
    if (A === B) return warn('两支队伍不能是同一队')

    const teams = this.data.teams
    const scheduledAt = this.data.date
      ? fmt.toTimestamp(this.data.date, this.data.time || '00:00')
      : 0

    const that = this
    this.setData({ submitting: true })
    api.league('saveFixture', {
      eventId: this.data.eventId,
      fixtureId: this.data.fixtureId,
      round: Number(this.data.round) || 1,
      teamAId: teams[A]._id,
      teamBId: teams[B]._id,
      scheduledAt: scheduledAt,
      venue: this.data.venue,
    }, { loading: '保存中' })
      .then(function () {
        wx.showToast({ title: '已保存', icon: 'success' })
        setTimeout(function () { wx.navigateBack() }, 600)
      })
      .catch(function () {
        that.setData({ submitting: false })
      })
  },

  forfeit: function () {
    const A = this.data.teamAIndex
    const B = this.data.teamBIndex
    const teams = this.data.teams
    if (A < 0 || B < 0) return warn('先选好对阵双方')
    const that = this
    wx.showActionSheet({
      itemList: [teams[A].name + ' 弃权', teams[B].name + ' 弃权'],
      success: function (r) {
        const teamId = r.tapIndex === 0 ? teams[A]._id : teams[B]._id
        api.league('forfeitFixture', {
          fixtureId: that.data.fixtureId, forfeitTeamId: teamId,
        }, { loading: '登记中' })
          .then(function () {
            wx.showToast({ title: '已登记弃权', icon: 'success' })
            setTimeout(function () { wx.navigateBack() }, 600)
          })
          .catch(function () {})
      },
    })
  },

  remove: function () {
    const that = this
    wx.showModal({
      title: '删除这场比赛',
      content: '只删除赛程，不影响已录入的战绩（有战绩时不允许删）。',
      confirmColor: '#b4322c',
      success: function (r) {
        if (!r.confirm) return
        api.league('removeFixture', { fixtureId: that.data.fixtureId }, { loading: '删除中' })
          .then(function () {
            wx.showToast({ title: '已删除', icon: 'success' })
            setTimeout(function () { wx.navigateBack() }, 600)
          })
          .catch(function () {})
      },
    })
  },
})

function indexOfTeam (teams, id) {
  for (let i = 0; i < teams.length; i++) {
    if (teams[i]._id === id) return i
  }
  return -1
}

function warn (msg) {
  wx.showToast({ title: msg, icon: 'none' })
}
