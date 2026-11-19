'use strict'

const api = require('../../utils/api.js')
const eventConfig = require('../../utils/event-config.js')

/**
 * 建队。
 *
 * 建队者同时完成自己的联赛报名（姓名/性别/班级/学号），所以这张表单是
 * "队伍信息 + 队长本人信息"两段。院系联赛还要选队伍所属院系（可多选，支持联队）。
 */
Page({
  data: {
    eventId: '',
    loading: true,
    failMessage: '',
    eventName: '',
    isDept: false,
    // [{ key, on }] —— WXML 里不能用 indexOf，选中状态只能预先算好
    departments: [],
    pickedCount: 0,
    submitting: false,
    form: { teamName: '', name: '', gender: '', className: '', studentId: '' },
    hint: '',
  },

  onLoad: function (q) {
    const that = this
    const eventId = q.eventId || ''
    this.setData({ eventId: eventId, loading: true })
    if (!eventId) {
      this.setData({ loading: false, failMessage: '缺少活动 id' })
      return
    }
    api.event('detail', { eventId: eventId }, { loading: '加载中', toastError: false })
      .then(function (d) {
        const e = d.event
        const cfg = e.leagueConfig || {}
        const isDept = e.type === eventConfig.TYPE_LEAGUE_DEPT
        that.setData({
          loading: false,
          eventName: e.name,
          isDept: isDept,
          departments: (cfg.departments || []).map(function (k) {
            return { key: k, on: false }
          }),
          pickedCount: 0,
          hint: isDept
            ? '一院一队。院系凑不齐人时可以两院联合组队（最多选 3 个院系）。'
            : '队伍名称通过审核后不能随便改，建议用能代表队伍的名字。',
        })
        wx.setNavigationBarTitle({ title: '建队报名' })
      })
      .catch(function (err) {
        that.setData({ loading: false, failMessage: err.message })
      })
  },

  onInput: function (e) {
    const patch = {}
    patch['form.' + e.currentTarget.dataset.field] = e.detail.value
    this.setData(patch)
  },

  pickGender: function (e) {
    this.setData({ 'form.gender': e.currentTarget.dataset.value })
  },

  toggleDept: function (e) {
    const i = Number(e.currentTarget.dataset.index)
    const rows = this.data.departments.map(function (d, k) {
      return k === i ? { key: d.key, on: !d.on } : d
    })
    const count = rows.filter(function (d) { return d.on }).length
    if (count > 3) {
      wx.showToast({ title: '最多选 3 个院系', icon: 'none' })
      return
    }
    this.setData({ departments: rows, pickedCount: count })
  },

  submit: function () {
    const f = this.data.form
    const picked = this.data.departments
      .filter(function (d) { return d.on })
      .map(function (d) { return d.key })

    if (!f.teamName.trim()) return warn('请填写队伍名称')
    if (!f.name.trim()) return warn('请填写你的姓名')
    if (!f.gender) return warn('请选择性别')
    if (!f.className.trim()) return warn('请填写班级')
    if (!f.studentId.trim()) return warn('请填写学号')
    if (this.data.isDept && picked.length === 0) return warn('请选择队伍所属院系')

    const that = this
    this.setData({ submitting: true })
    api.league('createLeagueTeam', {
      eventId: this.data.eventId,
      teamName: f.teamName,
      name: f.name,
      gender: f.gender,
      className: f.className,
      studentId: f.studentId,
      departmentKeys: picked,
    }, { loading: '提交中' })
      .then(function () {
        wx.showToast({ title: '已提交审核', icon: 'success' })
        setTimeout(function () { wx.navigateBack() }, 700)
      })
      .catch(function () {
        that.setData({ submitting: false })
      })
  },
})

function warn (msg) {
  wx.showToast({ title: msg, icon: 'none' })
}
