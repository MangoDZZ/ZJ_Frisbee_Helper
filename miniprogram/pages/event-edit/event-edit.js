'use strict'

const api = require('../../utils/api.js')
const eventConfig = require('../../utils/event-config.js')
const fmt = require('../../utils/format.js')
const signupFields = require('../../utils/signup-fields.js')

/** 类型说明：选不同的类型时下面的提示跟着换，免得建错了才发现。 */
const TYPE_HINTS = {
  personal: '个人积分赛：可以开多场赛事、每场各自分队，名次按个人积分排。',
  classic: '经典 HAT：一个活动只分一次队、只有一个赛事，名次按队伍胜负排。',
  'league-club': '俱乐部联赛：任何人可以建队报名，你审核通过后才算参赛；名次按队伍积分排。',
  'league-dept': '院系联赛（马约翰杯）：以院系为单位组队，一院一队，可两院联合。',
}

/** 联赛里班级和学号固定必填（核验身份），对应的开关要禁用而不是让人点了没反应。 */
const LOCKED_LEAGUE_FIELDS = ['className', 'studentId']

function rowsFor (fields, isLeague) {
  return signupFields.configRows(fields).map(function (r) {
    if (isLeague && LOCKED_LEAGUE_FIELDS.indexOf(r.key) >= 0) {
      return Object.assign({}, r, { enabled: true, required: true, locked: true })
    }
    return r
  })
}

Page({
  data: {
    eventId: '',
    editing: false,
    submitting: false,
    isLeague: false,
    isDeptLeague: false,
    typeHint: TYPE_HINTS[eventConfig.TYPE_PERSONAL],
    fieldRows: rowsFor(null, false),
    typeOptions: Object.keys(eventConfig.TYPES).map(function (k) {
      return { key: k, label: eventConfig.TYPES[k] }
    }),
    form: {
      // 活动类型只在新建时可选，之后不可改（见云函数 hat-event 的 update）
      type: eventConfig.TYPE_PERSONAL,
      name: '',
      location: '',
      startDate: '',
      startTime: '',
      endDate: '',
      endTime: '',
      deadlineDate: '',
      deadlineTime: '',
      teamCount: '4',
      capacity: '24',
      notes: '',
      // 「仅限群聊转发可见」：勾上后活动不进公开列表，只能凭分享链接进入
      groupOnly: false,
      // 联赛设置（非联赛类型时不提交）
      teamCap: '16',
      minRoster: '7',
      maxRoster: '20',
      minLineupSize: '5',
      forfeitScore: '13',
      format: 'single',
      pointsWin: '3',
      pointsDraw: '1',
      pointsLoss: '0',
      departments: '',
    },
  },

  onLoad: function (q) {
    const that = this
    if (!q.eventId) {
      // 新建时给个合理默认：下周六 19:00-21:00。
      // 结束日期故意留空：留空就按开始当天算，这样改了开始日期也不会把结束时间带偏；
      // 只有跨天的活动才需要显式选结束日期。
      const d = new Date()
      d.setDate(d.getDate() + ((6 - d.getDay() + 7) % 7 || 7))
      const s = fmt.splitTimestamp(d.getTime())
      this.setData({
        'form.startDate': s.date,
        'form.startTime': '19:00',
        'form.endTime': '21:00',
      })
      return
    }

    this.setData({ eventId: q.eventId, editing: true })
    wx.setNavigationBarTitle({ title: '编辑活动' })
    api.event('detail', { eventId: q.eventId }, { loading: '加载中' })
      .then(function (d) {
        const e = d.event
        const s = fmt.splitTimestamp(e.startTime)
        const en = fmt.splitTimestamp(e.endTime)
        const dl = fmt.splitTimestamp(e.signupDeadline)
        const isLeague = eventConfig.isLeagueType(e.type)
        const lc = e.leagueConfig || {}
        that.setData({
          isLeague: isLeague,
          isDeptLeague: e.type === eventConfig.TYPE_LEAGUE_DEPT,
          typeHint: TYPE_HINTS[e.type] || '',
          fieldRows: rowsFor(e.signupFields, isLeague),
          form: {
            type: e.type || eventConfig.TYPE_PERSONAL,
            name: e.name,
            location: e.location || '',
            startDate: s.date,
            startTime: s.time,
            endDate: en.date,
            endTime: en.time,
            deadlineDate: dl.date,
            deadlineTime: dl.time,
            teamCount: String(e.teamCount),
            capacity: String(e.capacity),
            notes: e.notes || '',
            groupOnly: !!e.groupOnly,
            teamCap: String(lc.teamCap || 16),
            minRoster: String(lc.minRoster || 7),
            maxRoster: String(lc.maxRoster || 20),
            minLineupSize: String(lc.minLineupSize || 5),
            forfeitScore: String(lc.forfeitScore === undefined ? 13 : lc.forfeitScore),
            format: lc.format === 'double' ? 'double' : 'single',
            pointsWin: String(lc.pointsWin === undefined ? 3 : lc.pointsWin),
            pointsDraw: String(lc.pointsDraw === undefined ? 1 : lc.pointsDraw),
            pointsLoss: String(lc.pointsLoss === undefined ? 0 : lc.pointsLoss),
            departments: (lc.departments || []).join('\n'),
          },
        })
      })
      .catch(function () {})
  },

  onInput: function (e) {
    const patch = {}
    patch['form.' + e.currentTarget.dataset.field] = e.detail.value
    this.setData(patch)
  },

  clearDeadline: function () {
    this.setData({ 'form.deadlineDate': '', 'form.deadlineTime': '' })
  },

  clearEnd: function () {
    this.setData({ 'form.endDate': '', 'form.endTime': '' })
  },

  /** 勾选「仅限群聊转发可见」。 */
  toggleGroupOnly: function (e) {
    this.setData({ 'form.groupOnly': !!e.detail.value })
  },

  /** 选活动类型（只在新建时可见）。 */
  pickType: function (e) {
    const type = e.currentTarget.dataset.type
    if (!eventConfig.TYPES[type]) return
    const isLeague = eventConfig.isLeagueType(type)
    this.setData({
      'form.type': type,
      isLeague: isLeague,
      isDeptLeague: type === eventConfig.TYPE_LEAGUE_DEPT,
      typeHint: TYPE_HINTS[type] || '',
      fieldRows: rowsFor(null, isLeague),
    })
  },

  /** 赛制：单循环 / 双循环。 */
  pickFormat: function (e) {
    const v = e.currentTarget.dataset.value
    if (v !== 'single' && v !== 'double') return
    this.setData({ 'form.format': v })
  },

  /**
   * 报名表字段的两个开关：采集 / 必填。
   *
   * 「必填」只在采集时才有意义，所以关掉采集时顺手把必填一起关掉——否则会留下
   * 一个"不采集但必填"的矛盾配置，用户下次打开会看到两个都亮着的开关。
   */
  toggleField: function (e) {
    const key = e.currentTarget.dataset.key
    const prop = e.currentTarget.dataset.prop
    const on = !!e.detail.value
    const rows = this.data.fieldRows.map(function (r) {
      if (r.key !== key) return r
      const next = Object.assign({}, r)
      next[prop] = on
      if (prop === 'enabled' && !on) next.required = false
      return next
    })
    this.setData({ fieldRows: rows })
  },

  submit: function () {
    const f = this.data.form
    const isLeague = this.data.isLeague
    const isDept = this.data.isDeptLeague

    if (!f.name.trim()) return warn('请填写活动名称')
    if (!f.startDate || !f.startTime) return warn('请选择开始时间')

    const teamCount = Number(f.teamCount)
    const capacity = Number(f.capacity)
    if (!isLeague && !(teamCount >= 2 && teamCount <= 20 && Math.floor(teamCount) === teamCount)) {
      return warn('队伍数需要是 2 到 20 之间的整数')
    }
    if (!(capacity >= (isLeague ? 2 : teamCount) && capacity <= 500 &&
        Math.floor(capacity) === capacity)) {
      return warn('人数上限不能少于队伍数，且不超过 500')
    }

    // 联赛设置：客户端先拦一遍明显写错的，免得来回一次才发现
    let leagueConfig = null
    if (isLeague) {
      const teamCap = Number(f.teamCap)
      const minRoster = Number(f.minRoster)
      const maxRoster = Number(f.maxRoster)
      const lineup = Number(f.minLineupSize)
      const forfeitScore = Number(f.forfeitScore)
      const win = Number(f.pointsWin)
      const draw = Number(f.pointsDraw)
      const loss = Number(f.pointsLoss)

      if (!(teamCap >= 2 && teamCap <= 32 && Math.floor(teamCap) === teamCap)) {
        return warn('队伍数上限需要是 2 到 32 之间的整数')
      }
      if (!(minRoster >= 1 && minRoster <= 40 && Math.floor(minRoster) === minRoster)) {
        return warn('大名单下限需要是 1 到 40 之间的整数')
      }
      if (!(maxRoster >= minRoster && maxRoster <= 40 && Math.floor(maxRoster) === maxRoster)) {
        return warn('大名单上限不能小于下限，且不超过 40')
      }
      if (!(lineup >= 1 && lineup <= Math.min(maxRoster, 20) && Math.floor(lineup) === lineup)) {
        return warn('每场上场下限需要是 1 到 ' + Math.min(maxRoster, 20) + ' 之间的整数')
      }
      if (![win, draw, loss].every(function (n) { return n >= 0 && n <= 10 && Math.floor(n) === n })) {
        return warn('胜平负积分需要是 0 到 10 之间的整数')
      }
      if (win <= loss) return warn('胜场积分必须高于负场积分')
      if (draw < loss || draw > win) return warn('平局积分需要在负场和胜场之间')
      if (!(forfeitScore >= 0 && forfeitScore <= 99 && Math.floor(forfeitScore) === forfeitScore)) {
        return warn('弃权判分需要是 0 到 99 之间的整数')
      }

      const depts = String(f.departments || '')
        .split(/[\n,，、]/)
        .map(function (s) { return s.trim() })
        .filter(function (s) { return !!s })
      const uniq = depts.filter(function (s, i) { return depts.indexOf(s) === i })
      if (isDept && uniq.length === 0) return warn('院系联赛请填写院系名单')
      if (isDept && uniq.length > teamCap) {
        return warn('院系有 ' + uniq.length + ' 个，队伍数上限只有 ' + teamCap + '，请调大上限')
      }
      leagueConfig = {
        teamCap: teamCap,
        minRoster: minRoster,
        maxRoster: maxRoster,
        minLineupSize: lineup,
        format: f.format,
        pointsWin: win,
        pointsDraw: draw,
        pointsLoss: loss,
        forfeitScore: forfeitScore,
        departments: uniq,
      }
    }

    const startTime = fmt.toTimestamp(f.startDate, f.startTime)
    // 结束时间可选，且**可以跨天**：选了结束日期就按它算，没选就按开始当天算
    // （同一天的短活动不用特意再选一次日期）。只填了日期没填时分，按当天 23:59 算。
    const endTime = (f.endDate || f.endTime)
      ? fmt.toTimestamp(f.endDate || f.startDate, f.endTime || '23:59')
      : null
    if (endTime && endTime < startTime) return warn('结束时间不能早于开始时间')

    const signupDeadline = f.deadlineDate
      ? fmt.toTimestamp(f.deadlineDate, f.deadlineTime || '23:59')
      : null
    if (signupDeadline && signupDeadline > startTime) {
      return warn('报名截止时间不能晚于活动开始时间')
    }

    const payload = {
      eventId: this.data.eventId,
      name: f.name,
      location: f.location,
      notes: f.notes,
      teamCount: teamCount,
      capacity: capacity,
      startTime: startTime,
      endTime: endTime,
      signupDeadline: signupDeadline,
      // 报名表采集哪些字段 + 活动可见性
      signupFields: this.collectSignupFields(),
      visibility: f.groupOnly ? 'group' : 'public',
    }
    // 类型只在新建时提交：编辑页不显示这个选择器，云函数也不会改它
    if (!this.data.editing) payload.type = f.type
    // 联赛配置：编辑时也提交（组织者可以改队伍上限、判分规则）
    if (leagueConfig) payload.leagueConfig = leagueConfig

    const that = this
    this.setData({ submitting: true })
    api.event(this.data.editing ? 'update' : 'create', payload, { loading: '保存中' })
      .then(function (d) {
        wx.showToast({ title: '已保存', icon: 'success' })
        setTimeout(function () {
          if (that.data.editing) {
            wx.navigateBack()
          } else {
            // 新建后直接进详情页，方便马上转发到群里。
            wx.redirectTo({ url: '/pages/event-detail/event-detail?id=' + d._id })
          }
        }, 700)
      })
      .catch(function () {
        that.setData({ submitting: false })
      })
  },

  /** fieldRows → 服务端要的 { [key]: { enabled, required } }。 */
  collectSignupFields: function () {
    const out = {}
    this.data.fieldRows.forEach(function (r) {
      out[r.key] = { enabled: !!r.enabled, required: !!(r.enabled && r.required) }
    })
    return out
  },

  removeEvent: function () {
    const that = this
    wx.showModal({
      title: '删除活动',
      content: '会同时删掉这场活动的所有报名、约束和分队记录，无法恢复。确定吗？',
      confirmText: '删除',
      confirmColor: '#b4322c',
      success: function (r) {
        if (!r.confirm) return
        api.event('remove', { eventId: that.data.eventId }, { loading: '删除中' })
          .then(function () {
            wx.showToast({ title: '已删除', icon: 'success' })
            setTimeout(function () {
              // 详情页已经失效，退回列表。
              wx.reLaunch({ url: '/pages/index/index' })
            }, 700)
          })
          .catch(function () {})
      },
    })
  },
})

function warn (msg) {
  wx.showToast({ title: msg, icon: 'none' })
}
