'use strict'

const api = require('../../utils/api.js')

/**
 * 设置小组（联赛分组循环用）。
 *
 * 为什么单独一页而不是在队伍列表里逐个改：分组是**一次决定一批**的事
 * （"前四支 A 组、后四支 B 组"），逐个点开一行改一个组，改到第五支就忘了前面分过什么。
 * 这里把全部队伍和组名摆在一起，边调边看每组几支。
 *
 * 保存时提交的是**整份分组**（覆盖式），所以"把某队从 A 组移出去"这种操作也能生效。
 */
Page({
  data: {
    eventId: '',
    loading: true,
    failMessage: '',
    eventName: '',
    teams: [],      // [{ _id, name, group }]
    groups: [],     // ['A', 'B']
    counts: {},     // { A: 4, B: 3, '': 1 }
    saving: false,
    warningText: '',
  },

  onLoad: function (q) {
    this.setData({ eventId: q.eventId || '' })
    this.load()
  },

  onPullDownRefresh: function () {
    this.load().then(function () { wx.stopPullDownRefresh() })
  },

  load: function () {
    const that = this
    if (!this.data.eventId) {
      this.setData({ loading: false, failMessage: '缺少活动 id' })
      return Promise.resolve()
    }
    return api.league('listLeagueTeams', { eventId: this.data.eventId },
      { loading: '加载中', toastError: false })
      .then(function (d) {
        const teams = (d.list || []).filter(function (t) {
          return t.status === 'approved' || t.status === 'locked'
        }).map(function (t) {
          return { _id: t._id, name: t.name, group: t.group || '' }
        })
        that.setData({ loading: false, eventName: d.eventName, teams: teams })
        that.refresh(teams)
        wx.setNavigationBarTitle({ title: '设置小组' })
      })
      .catch(function (e) {
        that.setData({ loading: false, failMessage: e.message })
      })
  },

  /**
   * 重算组名列表与每组人数。
   *
   * 组名列表 = 现有分组里出现过的名字，按字典序。新增组要靠「新建小组」按钮，
   * 不会因为某队被移走就把空组从列表里删掉——组织者正打算往里放人呢。
   */
  refresh: function (teams) {
    const groups = this.data.groups.slice()
    const counts = {}
    for (let i = 0; i < teams.length; i++) {
      const g = teams[i].group || ''
      counts[g] = (counts[g] || 0) + 1
      if (g && groups.indexOf(g) < 0) groups.push(g)
    }
    groups.sort(function (a, b) { return a.localeCompare(b, 'zh-Hans-CN') })

    const warnings = []
    for (let i = 0; i < groups.length; i++) {
      const n = counts[groups[i]] || 0
      if (n === 1) warnings.push('「' + groups[i] + '」组只有 1 支队伍，打不了比赛')
    }
    if (counts[''] > 0 && groups.length > 0) {
      warnings.push('还有 ' + counts[''] + ' 支队伍没分组，生成赛程前要全部分好')
    }

    this.setData({
      teams: teams,
      groups: groups,
      counts: counts,
      warningText: warnings.join('；'),
    })
  },

  /**
   * 按队伍 _id 定位，不按下标。
   *
   * 用下标是踩过的坑：外层 `wx:for="{{teams}}"` 的 `index` 会被内层
   * `wx:for="{{groups}}"` 的同名 `index` 覆盖，于是每支队的组按钮递上来的都是组的序号，
   * 表现就是"点哪支队都在改第一支队"。id 不会被嵌套循环遮蔽。
   */
  pickGroup: function (e) {
    const id = e.currentTarget.dataset.id
    const key = e.currentTarget.dataset.key || ''
    const teams = this.data.teams.map(function (t) {
      return t._id === id ? { _id: t._id, name: t.name, group: key } : t
    })
    this.refresh(teams)
  },

  addGroup: function () {
    const that = this
    wx.showModal({
      title: '新建小组',
      editable: true,
      placeholderText: '组名，如 A / 甲 / 上半区（最多 4 字）',
      success: function (r) {
        if (!r.confirm) return
        const key = String(r.content || '').trim().slice(0, 4)
        if (!key) return
        if (that.data.groups.indexOf(key) >= 0) {
          wx.showToast({ title: '已经有这个组了', icon: 'none' })
          return
        }
        that.setData({ groups: that.data.groups.concat([key]).sort(function (a, b) {
          return a.localeCompare(b, 'zh-Hans-CN')
        }) }, function () { that.refresh(that.data.teams) })
      },
    })
  },

  removeGroup: function (e) {
    const key = e.currentTarget.dataset.key
    const that = this
    wx.showModal({
      title: '删除小组',
      content: '「' + key + '」组里的队伍会变回未分组。确定吗？',
      success: function (r) {
        if (!r.confirm) return
        const teams = that.data.teams.map(function (t) {
          return t.group === key ? { _id: t._id, name: t.name, group: '' } : t
        })
        that.setData({
          groups: that.data.groups.filter(function (g) { return g !== key }),
        }, function () { that.refresh(teams) })
      },
    })
  },

  save: function () {
    const groups = this.data.groups.slice()
    const byGroup = {}
    for (let i = 0; i < groups.length; i++) byGroup[groups[i]] = []

    const ungrouped = []
    for (let i = 0; i < this.data.teams.length; i++) {
      const t = this.data.teams[i]
      if (!t.group) {
        ungrouped.push(t.name)
        continue
      }
      if (!byGroup[t.group]) byGroup[t.group] = []
      byGroup[t.group].push(t._id)
    }

    if (groups.length > 0 && ungrouped.length > 0) {
      return warn('还有 ' + ungrouped.length + ' 支队伍没分组：' + ungrouped.slice(0, 3).join('、'))
    }

    const payload = groups.map(function (k) {
      return { key: k, teamIds: byGroup[k] || [] }
    }).filter(function (g) { return g.teamIds.length > 0 })

    const that = this
    this.setData({ saving: true })
    api.league('setTeamGroups', { eventId: this.data.eventId, groups: payload },
      { loading: '保存中' })
      .then(function (d) {
        wx.showToast({
          title: d.groups.length > 0 ? '已分 ' + d.groups.length + ' 组' : '已清空分组',
          icon: 'success',
        })
        setTimeout(function () { wx.navigateBack() }, 700)
      })
      .catch(function () {
        that.setData({ saving: false })
      })
  },
})

function warn (msg) {
  wx.showToast({ title: msg, icon: 'none' })
}
