'use strict'

const api = require('../../utils/api.js')
const eventConfig = require('../../utils/event-config.js')

/**
 * 队伍详情与队伍管理。
 *
 * 谁能看到什么：
 *  - 所有人：队名、院系、人数、队长名、队员姓名
 *  - 队长和组织者：队员的班级/学号（院系联赛核验归属用）、待处理申请
 */
const STATUS_TEXT = {
  pending: '待审核',
  approved: '已通过',
  locked: '已锁定',
  rejected: '未通过',
  withdrawn: '已退出',
}
const STATUS_CLASS = {
  pending: 'tag-draft',
  approved: 'tag-open',
  locked: 'tag-divided',
  rejected: 'tag-full',
  withdrawn: 'tag-closed',
}

Page({
  data: {
    teamId: '',
    loading: true,
    failMessage: '',
    eventId: '',
    eventName: '',
    isDept: false,
    isOrganizer: false,
    isCaptain: false,
    canSeePrivate: false,
    team: null,
    statusText: '',
    statusClass: '',
    members: [],
    canJoin: false,
    joinBlock: '',
    myRequest: null,
    inThisTeam: false,
    requests: [],
    departmentOptions: [],
    deptIndex: -1,

    form: { name: '', gender: '', className: '', studentId: '', departmentKey: '', message: '' },
  },

  onLoad: function (q) {
    this.setData({ teamId: q.teamId || '' })
  },

  onShow: function () {
    if (this.data.teamId) this.load()
  },

  onPullDownRefresh: function () {
    this.load().then(function () { wx.stopPullDownRefresh() })
  },

  load: function () {
    const that = this
    return api.league('getLeagueTeam', { teamId: this.data.teamId },
      { loading: false, toastError: false })
      .then(function (d) {
        const t = d.team
        that.setData({
          loading: false,
          failMessage: '',
          eventId: d.eventId,
          eventName: d.eventName,
          isDept: d.eventType === eventConfig.TYPE_LEAGUE_DEPT,
          isOrganizer: !!d.isOrganizer,
          isCaptain: !!d.isCaptain,
          canSeePrivate: !!d.canSeePrivate,
          team: t,
          statusText: STATUS_TEXT[t.status] || t.status,
          statusClass: STATUS_CLASS[t.status] || 'tag-closed',
          members: d.members || [],
          canJoin: !!d.canJoin,
          joinBlock: d.joinBlock || '',
          myRequest: d.myRequest || null,
          inThisTeam: !!d.inThisTeam,
          departmentOptions: d.departmentOptions || [],
        })
        wx.setNavigationBarTitle({ title: t.name || '队伍' })
        if (d.isCaptain || d.isOrganizer) return that.loadRequests()
        return null
      })
      .catch(function (e) {
        that.setData({ loading: false, failMessage: e.message })
      })
  },

  loadRequests: function () {
    const that = this
    if (!this.data.teamId) return Promise.resolve()
    return api.league('listJoinRequests', { teamId: this.data.teamId },
      { loading: false, toastError: false })
      .then(function (d) {
        that.setData({ requests: d.list || [] })
      })
      .catch(function () {
        that.setData({ requests: [] })
      })
  },

  // ---------------------------------------------------------------- 申请入队

  onInput: function (e) {
    const patch = {}
    patch['form.' + e.currentTarget.dataset.field] = e.detail.value
    this.setData(patch)
  },

  pickGender: function (e) {
    this.setData({ 'form.gender': e.currentTarget.dataset.value })
  },

  pickDepartment: function (e) {
    const i = Number(e.detail.value)
    this.setData({
      deptIndex: i,
      'form.departmentKey': this.data.departmentOptions[i] || '',
    })
  },

  apply: function () {
    const f = this.data.form
    if (!f.name.trim()) return warn('请填写姓名')
    if (!f.gender) return warn('请选择性别')
    if (this.data.isDept && !f.departmentKey) return warn('请选择所在院系')

    const that = this
    api.league('applyJoinTeam', {
      teamId: this.data.teamId,
      name: f.name,
      gender: f.gender,
      className: f.className,
      studentId: f.studentId,
      departmentKey: f.departmentKey,
      message: f.message,
    }, { loading: '提交中' })
      .then(function () {
        wx.showToast({ title: '已提交申请', icon: 'success' })
        return that.load()
      })
      .catch(function () {})
  },

  cancelRequest: function () {
    const that = this
    const req = this.data.myRequest
    if (!req) return
    api.league('cancelJoinRequest', { requestId: req._id }, { loading: '取消中' })
      .then(function () {
        wx.showToast({ title: '已取消', icon: 'success' })
        return that.load()
      })
      .catch(function () {})
  },

  // ---------------------------------------------------------------- 队内管理

  approveRequest: function (e) {
    const that = this
    api.league('approveJoinRequest', { requestId: e.currentTarget.dataset.id },
      { loading: '处理中' })
      .then(function () {
        wx.showToast({ title: '已入队', icon: 'success' })
        return that.load()
      })
      .catch(function () {})
  },

  rejectRequest: function (e) {
    const that = this
    api.league('rejectJoinRequest', { requestId: e.currentTarget.dataset.id },
      { loading: '处理中' })
      .then(function () {
        wx.showToast({ title: '已拒绝', icon: 'success' })
        return that.load()
      })
      .catch(function () {})
  },

  memberOps: function (e) {
    const that = this
    // 名单是公开的，管理动作不是：不是队长也不是组织者时，点一下什么都不做
    if (!this.data.isCaptain && !this.data.isOrganizer) return
    const id = e.currentTarget.dataset.id
    const name = e.currentTarget.dataset.name
    const isCaptain = e.currentTarget.dataset.captain === true ||
      e.currentTarget.dataset.captain === 'true'
    const items = isCaptain ? ['把队长移交给 TA'] : ['设为队长', '移出队伍']

    wx.showActionSheet({
      itemList: items,
      success: function (r) {
        const action = items[r.tapIndex]
        if (action === '设为队长' || action === '把队长移交给 TA') {
          api.league('transferCaptain', { teamId: that.data.teamId, signupId: id },
            { loading: '移交中' })
            .then(function () {
              wx.showToast({ title: '已移交', icon: 'success' })
              return that.load()
            })
            .catch(function () {})
          return
        }
        wx.showModal({
          title: '移出队伍',
          content: '把「' + name + '」移出队伍？名额会归还活动。',
          success: function (m) {
            if (!m.confirm) return
            api.league('removeLeagueMember', { teamId: that.data.teamId, signupId: id },
              { loading: '处理中' })
              .then(function () {
                wx.showToast({ title: '已移出', icon: 'success' })
                return that.load()
              })
              .catch(function () {})
          },
        })
      },
    })
  },

  leaveTeam: function () {
    const that = this
    wx.showModal({
      title: '退出队伍',
      content: '退出后名额会归还活动，你可以再加入别的队伍。确定退出吗？',
      success: function (r) {
        if (!r.confirm) return
        api.league('leaveLeagueTeam', { teamId: that.data.teamId }, { loading: '处理中' })
          .then(function () {
            wx.showToast({ title: '已退出', icon: 'success' })
            wx.navigateBack()
          })
          .catch(function () {})
      },
    })
  },

  disband: function () {
    const that = this
    wx.showModal({
      title: '解散队伍',
      content: '解散会移除全部队员并归还名额，只在还没有比赛记录时可用。确定吗？',
      confirmColor: '#b4322c',
      success: function (r) {
        if (!r.confirm) return
        api.league('disbandLeagueTeam', { teamId: that.data.teamId }, { loading: '解散中' })
          .then(function () {
            wx.showToast({ title: '已解散', icon: 'success' })
            setTimeout(function () { wx.navigateBack() }, 600)
          })
          .catch(function () {})
      },
    })
  },

  rename: function () {
    const that = this
    wx.showModal({
      title: '修改队名',
      editable: true,
      placeholderText: this.data.team.name,
      success: function (r) {
        if (!r.confirm || !r.content) return
        api.league('updateLeagueTeam', { teamId: that.data.teamId, teamName: r.content },
          { loading: '保存中' })
          .then(function () {
            wx.showToast({ title: '已保存', icon: 'success' })
            return that.load()
          })
          .catch(function () {})
      },
    })
  },

  // ---------------------------------------------------------------- 组织者

  approveTeam: function () {
    const that = this
    api.league('approveLeagueTeam', { teamId: this.data.teamId }, { loading: '审核中' })
      .then(function () {
        wx.showToast({ title: '已通过', icon: 'success' })
        return that.load()
      })
      .catch(function () {})
  },

  rejectTeam: function () {
    const that = this
    wx.showModal({
      title: '不通过这支队伍',
      editable: true,
      placeholderText: '原因（选填）',
      success: function (r) {
        if (!r.confirm) return
        api.league('rejectLeagueTeam', { teamId: that.data.teamId, reason: r.content || '' },
          { loading: '处理中' })
          .then(function () {
            wx.showToast({ title: '已处理', icon: 'success' })
            return that.load()
          })
          .catch(function () {})
      },
    })
  },
})

function warn (msg) {
  wx.showToast({ title: msg, icon: 'none' })
}
