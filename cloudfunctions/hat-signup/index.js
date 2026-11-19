'use strict'

/**
 * 报名管理云函数。
 *
 * 名额上限的并发控制是这个文件的重点，见 submit。
 */

const cloud = require('wx-server-sdk')

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })

const common = require('./lib/common.js')
const roles = require('./lib/roles.js')
const store = require('./lib/store.js')
const eventConfig = require('./lib/event-config.js')
const importList = require('./lib/import-list.js')

const db = cloud.database()
const _ = db.command
const events = db.collection('events')
const signups = db.collection('signups')
const tournaments = db.collection('tournaments')

const ok = common.ok
const err = common.err
const ensureEnvelope = common.ensureEnvelope
const trimStr = common.trimStr
const asInt = common.asInt
const fetchAll = common.fetchAll
const fetchByIds = common.fetchByIds
const removeWhere = common.removeWhere

const MIN_LEVEL = 1
const MAX_LEVEL = 5
const MAX_IMPORT_ROWS = 500

/** 联赛不采集水平（needsLevel 为 false），signups 里仍要有这个字段，存中性值。 */
const LEVEL_PLACEHOLDER = 3

/**
 * 把异常压缩成一句能挂在提示后面的短原因。
 *
 * 直接把 `e.message` 丢给用户会出现「ENOENT: no such file or directory, open
 * '/tmp/xxx'」这种只对开发者有意义的原文；但完全不提原因又没法排查。
 * 所以截断并去掉换行，附在中文说明后面，既能看懂也留了线索。
 */
function shortReason (e) {
  const raw = (e && (e.errMsg || e.message)) || ''
  const one = String(raw).replace(/\s+/g, ' ').trim()
  if (!one) return '原因未知'
  return one.length > 120 ? one.slice(0, 120) + '…' : one
}

// ---------------------------------------------------------------- 测试数据

const MAX_TEST_SEED = 60

const TEST_SURNAMES = '王李张刘陈杨赵黄周吴徐孙胡朱高林何郭马罗'
const TEST_GIVEN = ['伟', '芳', '娜', '敏', '静', '磊', '洋', '勇', '艳', '杰',
  '涛', '明', '超', '霞', '平', '刚', '桂', '丹', '萍', '鑫']

// 水平分布：以 3 为中心，两头少——接近真实俱乐部，均衡效果才测得出来。
const TEST_LEVEL_WEIGHTS = [0.1, 0.2, 0.35, 0.25, 0.1]
const TEST_FEMALE_RATIO = 0.4

function pickWeighted (weights) {
  let r = Math.random()
  for (let i = 0; i < weights.length; i++) {
    r -= weights[i]
    if (r < 0) return i
  }
  return weights.length - 1
}

/**
 * 生成一个假报名。openid 带 test- 前缀且全局唯一，不会撞上 signups 的
 * (eventId, openid) 唯一索引，也不会和任何真实微信用户重合。
 */
function makeTestSignup (eventId, batch, i) {
  const gender = Math.random() < TEST_FEMALE_RATIO ? 'F' : 'M'
  const level = pickWeighted(TEST_LEVEL_WEIGHTS) + 1
  const name = '测试' +
    TEST_SURNAMES[Math.floor(Math.random() * TEST_SURNAMES.length)] +
    TEST_GIVEN[Math.floor(Math.random() * TEST_GIVEN.length)] + (i + 1)
  const now = Date.now()
  return {
    eventId: eventId,
    openid: 'test-' + batch + '-' + i,
    name: name,
    gender: gender,
    selfLevel: level,
    adminLevel: null,
    age: null,
    phone: '',
    className: '',
    studentId: '',
    remark: '测试数据',
    status: 'signed',
    isTest: true,
    createTime: now + i,      // 错开 1ms，名单顺序稳定
    updateTime: now,
  }
}

/**
 * 管理权校验。管理员和组织者可以管任意活动，创建者管自己建的活动。
 * 球员水平只在这条路径上返回，其他任何出口都不带 level——参与者只能看到自己的自评。
 */
function requireManage (evt, r) {
  if (!roles.canManageEvent(r, evt)) {
    return err('FORBIDDEN', '只有活动创建者、组织者或管理员可以进行此操作')
  }
  return null
}

/**
 * 哪些赛事的**赛前检录名单**里出现了这些人。
 *
 * 删报名前必须为空：赛事记录的是 signupId，人删了就会留下指向不存在的人的引用，
 * 而分队名单和比赛记录都以这份检录名单为基准。
 */
async function tournamentsUsing (eventId, signupIds) {
  const list = await fetchAll(function () {
    return tournaments.where({ eventId: eventId }).field({ name: true, attendeeIds: true })
  }, { label: '活动赛事' })
  return list.filter(function (t) {
    const ids = t.attendeeIds || []
    return ids.some(function (id) { return signupIds.indexOf(id) >= 0 })
  })
}

/**
 * 把这些人从活动的分队约束里摘掉；摘完不足 2 人的整条删除。
 * 返回受影响的约束条数（调用方可以据此提示用户"约束也动了"）。
 */
async function stripFromConstraints (eventId, signupIds) {
  const consCol = db.collection('constraints')
  const cons = await fetchAll(function () {
    return consCol.where({ eventId: eventId }).field({ signupIds: true })
  }, { label: '活动约束' })

  let touched = 0
  for (let i = 0; i < cons.length; i++) {
    const ids = cons[i].signupIds || []
    const kept = ids.filter(function (id) { return signupIds.indexOf(id) < 0 })
    if (kept.length === ids.length) continue
    if (kept.length < 2) await consCol.doc(cons[i]._id).remove()
    else await consCol.doc(cons[i]._id).update({ data: { signupIds: kept } })
    touched++
  }
  return touched
}

/**
 * 把这些人从随机事件的**触发名单**里摘掉；摘完一个人都不剩的整条删除。
 *
 * 不摘的话，那条事件以后被抽中时会**静默少算几个人**（名单里有的人已经不存在了），
 * 组织者看着是"这几个人各扣 1 分"，实际只扣了还在的人——这种错最难发现。
 * 已触发的记录不动：那是历史快照，当时确实发生了。
 */
async function stripFromRandomEvents (eventId, signupIds) {
  const col = db.collection('randomEvents')
  const list = await fetchAll(function () {
    return col.where({ eventId: eventId }).field({ signupIds: true })
  }, { label: '随机事件池' })

  let touched = 0
  for (let i = 0; i < list.length; i++) {
    const ids = list[i].signupIds || []
    const kept = ids.filter(function (id) { return signupIds.indexOf(id) < 0 })
    if (kept.length === ids.length) continue
    if (kept.length === 0) await col.doc(list[i]._id).remove()
    else await col.doc(list[i]._id).update({ data: { signupIds: kept } })
    touched++
  }
  return touched
}

/**
 * 校验报名表。
 *
 * 分两段：前三个字段是固定的（姓名 / 性别 / 水平，分队和积分都要用，不允许关掉），
 * 后面几个按**活动自己的 signupFields 配置**校验——不同活动采集的东西不一样，
 * 所以配置必须作为参数传进来，不能在这里写死。
 *
 * @param {object} d    提交的数据
 * @param {object} evt  活动文档（读它的 signupFields）
 */
function validateSignup (d, evt) {
  const name = trimStr(d.name)
  if (!name) return { error: err('INVALID_INPUT', '请填写姓名或昵称') }
  if (name.length > 20) return { error: err('INVALID_INPUT', '姓名不要超过 20 个字') }

  const gender = d.gender === 'M' || d.gender === 'F' ? d.gender : null
  if (!gender) return { error: err('INVALID_INPUT', '请选择性别') }

  // 水平只服务于"现场随机均衡分队"。联赛不分队，所以联赛活动不采集水平：
  // 传了就记下，没传就存中性值——绝不让它变成一道必填题。
  const needLevel = eventConfig.needsLevel(eventConfig.typeOf(evt))
  let selfLevel = asInt(d.selfLevel)
  if (selfLevel === null || selfLevel < MIN_LEVEL || selfLevel > MAX_LEVEL) {
    if (needLevel) return { error: err('INVALID_INPUT', '请选择水平（1-5）') }
    selfLevel = LEVEL_PLACEHOLDER
  }

  // 可配置字段：不采集的一律存空串，采集的按是否必填/格式校验。
  // event-config 是与云环境无关的纯模块，只回 {code,message}，这里包成统一信封。
  const fields = eventConfig.effectiveSignupFields(eventConfig.typeOf(evt), evt.signupFields)
  const extra = eventConfig.validateSignupValues(d, fields)
  if (extra.error) {
    return { error: err(extra.error.code, extra.error.message) }
  }

  return {
    value: {
      name: name,
      gender: gender,
      selfLevel: selfLevel,
      age: extra.value.age === '' ? null : extra.value.age,
      phone: extra.value.phone,
      className: extra.value.className,
      studentId: extra.value.studentId,
      remark: trimStr(d.remark).slice(0, 200),
    },
  }
}

const actions = {
  /**
   * 提交报名。
   *
   * 防超卖用"原子占位 + 失败补偿"，不用 runTransaction：
   * 事务对象只有 doc.get/update/set/remove，没有 where 也没有聚合，
   * "还剩几个名额"这类条件查询在事务内做不了；而且默认只重试 3 次，
   * 开抢瞬间大家争同一个 event 文档的锁很容易耗尽。
   * 更新指令对单条记录本身就是原子的，这里用它足够。
   */
  async submit (d, r) {
    const e = await store.loadEvent(db, d.eventId)
    if (e.error) return e.error
    const evt = e.value

    // 群内可见的活动：没从链接进来过的人不能报名。否则只要拿到活动 id，
    // 就能绕过"仅限群内"直接给自己占个名额。
    const noView = await store.requireEventView(db, evt, r)
    if (noView) return noView

    // 联赛的参赛单位是队伍，报名就是入队。走通用报名表会留下"报了名但没有队"的人，
    // 而这样的人在赛程里没有任何位置。
    if (eventConfig.isLeague(evt)) {
      return err('LEAGUE_JOIN_TEAM', '这是联赛活动，请到队伍列表里选择一支队伍报名')
    }

    if (evt.status !== 'open') {
      return err('SIGNUP_CLOSED', '报名已关闭')
    }
    if (evt.signupDeadline && Date.now() > evt.signupDeadline) {
      return err('SIGNUP_CLOSED', '报名已截止')
    }

    const v = validateSignup(d, evt)
    if (v.error) return v.error

    // 快速路径：已报名就直接改资料，不再占名额。
    const existing = await signups.where({
      eventId: evt._id, openid: r.openid, status: 'signed',
    }).limit(1).get()
    if (existing.data && existing.data.length > 0) {
      await signups.doc(existing.data[0]._id).update({
        data: Object.assign({}, v.value, { updateTime: Date.now() }),
      })
      return ok({ _id: existing.data[0]._id, updated: true })
    }

    // 第一步：一条 update 同时完成"检查"和"占位"。这一步是原子的，无锁竞争。
    // remaining 和 signupCount 放在同一次 update 里，保证两者不会脱节。
    const claim = await events.where({
      _id: evt._id,
      remaining: _.gt(0),
    }).update({
      data: { remaining: _.inc(-1), signupCount: _.inc(1) },
    })
    // stats.updated === 0 说明条件没命中，即名额已满。
    if (!claim.stats || claim.stats.updated !== 1) {
      return err('EVENT_FULL', '名额已满')
    }

    // 第二步：占到位了再写明细。写失败必须把名额补偿回去，否则名额会凭空消失。
    try {
      const res = await signups.add({
        data: Object.assign({}, v.value, {
          eventId: evt._id,
          openid: r.openid,
          adminLevel: null,
          status: 'signed',
          createTime: Date.now(),
          updateTime: Date.now(),
        }),
      })
      return ok({ _id: res._id, updated: false })
    } catch (addError) {
      await events.doc(evt._id).update({
        data: { remaining: _.inc(1), signupCount: _.inc(-1) },
      }).catch(function (e2) {
        // 补偿也失败只能靠日志兜底，名额会少一个，需要人工核对。
        console.error('[hat-signup] 名额补偿失败 eventId=' + evt._id, e2)
      })
      throw addError
    }
  },

  /**
   * 取消报名。先删明细成功再把名额加回，顺序反了会在并发下把名额加多。
   *
   * 删掉的人也要从分队约束和随机事件的触发名单里摘掉——否则后面覆盖式保存那两份数据时
   * 会报"引用了不存在的报名记录"，抽取随机事件还会静默少算几个人。
   *
   * 已经被某场赛事**赛前检录**的人不能自己取消：赛事、分队和比赛记录都按检录名单引用
   * signupId，人一删就留下悬空引用。这里和 removeSignup 是同一条判定。
   *
   * 注：event.status 只会是 open/closed，**没有 divided**（"已分队"是赛事级的状态，
   * 见 tournaments.status）。所以这里不能靠活动状态来判断。
   */
  async cancel (d, r) {
    const e = await store.loadEvent(db, d.eventId)
    if (e.error) return e.error
    const evt = e.value

    // 联赛退队要走队伍页：那里要判断"是不是队长""是不是已经上过场"，
    // 就地删报名会让队伍名单和比赛记录对不上。
    if (eventConfig.isLeague(evt)) {
      return err('LEAGUE_LEAVE_TEAM', '这是联赛活动，请到队伍页退出队伍')
    }

    const mine = await signups.where({
      eventId: evt._id, openid: r.openid, status: 'signed',
    }).limit(1).get()
    if (!mine.data || mine.data.length === 0) {
      return err('NOT_FOUND', '你还没有报名这场活动')
    }
    const signupId = mine.data[0]._id

    const blocking = await tournamentsUsing(evt._id, [signupId])
    if (blocking.length > 0) {
      return err('SIGNUP_IN_USE',
        '你已经在「' + blocking.map(function (t) { return t.name }).join('」「') +
        '」的赛前检录名单里，取消报名请联系组织者把你移出检录名单。',
        { tournamentIds: blocking.map(function (t) { return t._id }) })
    }

    await stripFromConstraints(evt._id, [signupId])
    await stripFromRandomEvents(evt._id, [signupId])

    const removed = await signups.doc(signupId).remove()
    if (!removed.stats || removed.stats.removed !== 1) {
      return err('CONFLICT', '取消失败，请重试')
    }
    await events.doc(evt._id).update({
      data: { remaining: _.inc(1), signupCount: _.inc(-1) },
    })
    return ok({ cancelled: true })
  },

  /** 我报名的活动（含活动摘要，供「我的」页展示）。 */
  async mine (d, r) {
    const list = await fetchAll(function () {
      return signups.where({ openid: r.openid, status: 'signed' })
        .orderBy('createTime', 'desc')
    }, { label: '我的报名' })
    if (list.length === 0) return ok({ list: [] })

    const evts = await fetchByIds(db, 'events',
      list.map(function (s) { return s.eventId }))
    const byId = {}
    ;(evts || []).forEach(function (e) { byId[e._id] = e })

    const out = list.map(function (s) {
      const e = byId[s.eventId]
      return {
        _id: s._id,
        eventId: s.eventId,
        name: s.name,
        gender: s.gender,
        selfLevel: s.selfLevel,
        createTime: s.createTime,
        event: e ? {
          _id: e._id,
          name: e.name,
          location: e.location,
          startTime: e.startTime,
          status: e.status,
        } : null,
      }
    }).filter(function (s) { return s.event !== null })

    return ok({ list: out })
  },

  /** 全部报名名单。仅管理身份可调——参与者拿不到别人的手机号。 */
  async listAll (d, r) {
    const e = await store.loadEvent(db, d.eventId)
    if (e.error) return e.error
    const forbidden = requireManage(e.value, r)
    if (forbidden) return forbidden
    const all = await fetchAll(function () {
      return signups.where({ eventId: e.value._id, status: 'signed' })
        .orderBy('createTime', 'asc')
    }, { label: '活动报名名单' })

    const out = all.map(function (s) {
      return {
        _id: s._id,
        name: s.name,
        gender: s.gender,
        selfLevel: s.selfLevel,
        adminLevel: s.adminLevel == null ? null : s.adminLevel,
        // 有效水平统一在这里算，前后端不要各算一遍。
        level: s.adminLevel == null ? s.selfLevel : s.adminLevel,
        age: s.age === undefined || s.age === null ? '' : s.age,
        phone: s.phone || '',
        className: s.className || '',
        studentId: s.studentId || '',
        remark: s.remark || '',
        isTest: s.isTest === true,
        isImported: s.isImported === true,
        // 联赛用：这个人在哪支队、是不是队长。非联赛活动这两个字段是空值
        teamId: s.teamId || '',
        teamRole: s.teamRole || '',
        createTime: s.createTime,
      }
    })
    return ok({ list: out, count: out.length })
  },

  /**
   * 从 xlsx 导入活动层名单。导入人员没有微信 openid，只用于组织者维护名单、
   * 赛事到场和分队；每条记录都带 isImported 标记，避免和真实用户混淆。
   */
  async importSignups (d, r) {
    const e = await store.loadEvent(db, d.eventId)
    if (e.error) return e.error
    const evt = e.value
    const forbidden = requireManage(evt, r)
    if (forbidden) return forbidden
    // 导入只是往活动名单里加人，不会让任何已存在的赛事/分队/比赛失效
    // （那些引用的是各自赛事的检录名单），所以任何状态下都允许。

    const fileID = trimStr(d.fileID)
    if (!fileID || fileID.length > 512) return err('INVALID_INPUT', '缺少导入文件')

    // 下面每一步单独 try：导入失败的常见原因有五六种（依赖没装、文件下载不到、
    // 不是真正的 xlsx、表头不对、名额不够、写入超时），一律回一句"无法读取"的话，
    // 用户和我们都无从下手。每一步给出可执行的说法。
    let XLSX
    try {
      // xlsx 只在真正导入时加载，普通报名请求不增加冷启动依赖开销。
      XLSX = require('xlsx')
    } catch (requireError) {
      console.error('[hat-signup] xlsx 依赖缺失', requireError)
      return err('IMPORT_NO_XLSX',
        '云函数里没装 xlsx 依赖，无法解析 Excel。请在开发者工具里右键 cloudfunctions/hat-signup → ' +
        '「上传并部署：云端安装依赖」后重试')
    }

    let buffer
    try {
      const downloaded = await cloud.downloadFile({ fileID: fileID })
      buffer = downloaded && downloaded.fileContent
    } catch (downloadError) {
      console.error('[hat-signup] import download failed fileID=' + fileID, downloadError)
      return err('IMPORT_DOWNLOAD_FAILED',
        '文件下载失败，可能是上传没完成或文件已被删除，请重新选择文件（' +
        shortReason(downloadError) + '）')
    }
    if (!buffer || !buffer.length) {
      return err('IMPORT_EMPTY_FILE', '上传的文件是空的（0 字节），请检查表格内容后重试')
    }

    let rows
    try {
      const workbook = XLSX.read(buffer, { type: 'buffer', cellDates: false })
      const names = workbook.SheetNames || []
      if (names.length === 0) return err('INVALID_IMPORT', '这个文件里没有工作表')
      rows = XLSX.utils.sheet_to_json(workbook.Sheets[names[0]], { header: 1, defval: '' })
    } catch (readError) {
      console.error('[hat-signup] import read failed', readError)
      return err('IMPORT_BAD_FILE',
        '这个文件不是有效的 Excel，或者已加密 / 用了不支持的格式，请另存为 .xlsx 后重试（' +
        shortReason(readError) + '）')
    }
    if (!Array.isArray(rows) || rows.length === 0) {
      return err('INVALID_IMPORT', '表格里没有内容（第一个工作表是空的）')
    }

    const parsed = importList.parseRows(rows)
    // 注意：parseRows 是纯模块，它的 error 只有 {code, message, detail}，**不是信封**。
    // 直接 `return parsed.error` 会让云函数返回一个没有 ok/error 字段的对象，客户端
    // 拿到的就是一句「操作失败」——第 22 行性别写错了这种能修的问题，看起来像系统坏了。
    if (parsed.error) {
      return err(parsed.error.code, parsed.error.message, parsed.error.detail)
    }
    const list = parsed.value
    if (list.length > MAX_IMPORT_ROWS) {
      return err('INVALID_IMPORT', '一次最多导入 ' + MAX_IMPORT_ROWS + ' 人')
    }
    // remaining 理论上一定存在，但老文档万一是 undefined，"还剩 undefined 个"这种提示
    // 比不给提示更让人困惑。用 asInt 兜一层，把"读不到"如实说出来。
    const remaining = asInt(evt.remaining)
    const remainingText = remaining === null ? '未知（可能被手工改过数据）' : String(remaining)
    if (remaining !== null && remaining < list.length) {
      return err('EVENT_FULL',
        '名额不够：活动只剩 ' + remaining + ' 个名额，这次要导入 ' + list.length +
        ' 人。可以先在「编辑活动」里把人数上限调大，或者删掉表格里多余的行',
        { remaining: remaining, requested: list.length })
    }

    // 和真实报名、测试数据共用原子占位，保证导入不会绕过人数上限。
    const claim = await events.where({ _id: evt._id, remaining: _.gte(list.length) }).update({
      data: { remaining: _.inc(-list.length), signupCount: _.inc(list.length) },
    })
    if (!claim.stats || claim.stats.updated !== 1) {
      return err('EVENT_FULL',
        '名额不足：读取时还剩 ' + remainingText + ' 个，导入需要 ' + list.length +
        ' 个。可能是刚刚有人同时报名或导入了，刷新后再试',
        { remaining: remaining, requested: list.length })
    }

    const batch = Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8)
    // 并发写：一条一条串行写时，500 人要 500 次往返，很容易撞上云函数 3 秒的默认超时，
    // 而超时的表现是"调用失败"，看不出是数据量的问题。分小批并发既快也留得住可控性。
    const CHUNK = 20
    let added = 0
    const writeOne = function (s, i) {
      const now = Date.now()
      return signups.add({ data: {
        eventId: evt._id,
        openid: 'import-' + batch + '-' + i,
        name: s.name,
        gender: s.gender,
        selfLevel: s.selfLevel,
        adminLevel: null,
        age: null,
        phone: s.phone || '',
        className: '',
        studentId: '',
        remark: s.remark || '',
        status: 'signed',
        isImported: true,
        importBatch: batch,
        sourceRow: s.sourceRow,
        createTime: now + i,
        updateTime: now,
      } }).then(function () { added++ })
    }

    let writeError = null
    for (let at = 0; at < list.length && !writeError; at += CHUNK) {
      const slice = list.slice(at, at + CHUNK)
      try {
        await Promise.all(slice.map(function (s, k) { return writeOne(s, at + k) }))
      } catch (e) {
        writeError = e
      }
    }

    if (writeError) {
      console.error('[hat-signup] 导入写入失败 eventId=' + evt._id + ' added=' + added, writeError)
      let rolledBack = true
      if (added > 0) {
        try {
          await removeWhere(db, 'signups', { eventId: evt._id, importBatch: batch })
        } catch (e) {
          rolledBack = false
          console.error('[hat-signup] 导入回滚失败 eventId=' + evt._id, e)
        }
      }
      try {
        await events.doc(evt._id).update({
          data: { remaining: _.inc(list.length), signupCount: _.inc(-list.length) },
        })
      } catch (e2) {
        rolledBack = false
        console.error('[hat-signup] 导入名单名额补偿失败 eventId=' + evt._id, e2)
      }
      // 这里不往上抛：抛出去只会变成一句 INTERNAL，说不清是"写到一半失败"。
      return err('IMPORT_WRITE_FAILED',
        '写入名单失败（成功 ' + added + ' / ' + list.length + ' 条）：' + shortReason(writeError) +
        (rolledBack ? '。已经回滚，名额没有被占用，可以重试'
          : '。回滚也不完整，请刷新活动详情核对人数后再重试'),
        { added: added, total: list.length, rolledBack: rolledBack })
    }
    return ok({ imported: added, batch: batch })
  },

  /** 管理身份覆盖某人的水平。传 null 表示清除覆盖、回到自评值。 */
  async updateLevel (d, r) {
    const e = await store.loadEvent(db, d.eventId)
    if (e.error) return e.error
    const forbidden = requireManage(e.value, r)
    if (forbidden) return forbidden

    const signupId = trimStr(d.signupId)
    if (!signupId) return err('INVALID_INPUT', '缺少报名记录 id')

    let adminLevel = null
    if (d.adminLevel !== null && d.adminLevel !== '' && d.adminLevel !== undefined) {
      adminLevel = asInt(d.adminLevel)
      if (adminLevel === null || adminLevel < MIN_LEVEL || adminLevel > MAX_LEVEL) {
        return err('INVALID_INPUT', '水平需要是 1 到 5 之间的整数')
      }
    }

    const target = await signups.doc(signupId).get().catch(function () { return null })
    if (!target || !target.data) return err('NOT_FOUND', '报名记录不存在')
    if (target.data.eventId !== e.value._id) {
      return err('FORBIDDEN', '该报名记录不属于这场活动')
    }

    await signups.doc(signupId).update({
      data: { adminLevel: adminLevel, updateTime: Date.now() },
    })
    return ok({
      _id: signupId,
      adminLevel: adminLevel,
      level: adminLevel == null ? target.data.selfLevel : adminLevel,
    })
  },

  /**
   * 删掉一条报名，并归还名额。仅管理身份可用。
   *
   * 用于"报了名但确实不该在名单里"的情况：重复报名、信息填错、临时不来的人等等。
   * 参与者自己取消走 cancel；这里是管理端替别人删。
   *
   * 已经被某场赛事**赛前检录**的人不能删——先让他把那个人移出检录名单（或删掉那场赛事）：
   * 分队名单和比赛记录都以检录名单为基准，人一删就会留下悬空引用。
   * 约束里引用了他的，把他摘掉（剩不足 2 人的整条删除），并在返回里说明动了几条。
   */
  async removeSignup (d, r) {
    const e = await store.loadEvent(db, d.eventId)
    if (e.error) return e.error
    const evt = e.value
    const forbidden = requireManage(evt, r)
    if (forbidden) return forbidden

    const signupId = trimStr(d.signupId)
    if (!signupId) return err('INVALID_INPUT', '缺少报名记录 id')

    const target = await signups.doc(signupId).get().catch(function () { return null })
    if (!target || !target.data) return err('NOT_FOUND', '报名记录不存在')
    if (target.data.eventId !== evt._id) {
      return err('FORBIDDEN', '该报名记录不属于这场活动')
    }
    const name = target.data.name

    const blocking = await tournamentsUsing(evt._id, [signupId])
    if (blocking.length > 0) {
      return err('SIGNUP_IN_USE',
        '「' + name + '」已经在「' +
        blocking.map(function (t) { return t.name }).join('」「') +
        '」的赛前检录名单里。请先把他从检录名单里去掉（或删掉那场赛事），再删除报名。',
        { tournamentIds: blocking.map(function (t) { return t._id }) })
    }

    const constraintsTouched = await stripFromConstraints(evt._id, [signupId])
    const randomEventsTouched = await stripFromRandomEvents(evt._id, [signupId])

    // 先删明细再归还名额，顺序反了会在并发下把名额加多。
    const removed = await signups.doc(signupId).remove()
    if (!removed.stats || removed.stats.removed !== 1) {
      return err('CONFLICT', '删除失败，请重试')
    }
    await events.doc(evt._id).update({
      data: { remaining: _.inc(1), signupCount: _.inc(-1) },
    })
    return ok({
      removed: true,
      name: name,
      constraintsTouched: constraintsTouched,
      randomEventsTouched: randomEventsTouched,
    })
  },

  /**
   * 往活动里塞一批假报名，用于人不够时测试分队。仅管理员可用。
   *
   * 假报名照常占名额：防超额靠的是 remaining 计数，测试数据若绕过它，
   * signupCount / remaining 就和真实记录对不上了。
   */
  async seedTestSignups (d, r) {
    if (!r.isAdmin) return err('FORBIDDEN', '只有管理员可以生成测试数据')

    const e = await store.loadEvent(db, d.eventId)
    if (e.error) return e.error
    const evt = e.value

    const count = asInt(d.count)
    if (count === null || count < 1 || count > MAX_TEST_SEED) {
      return err('INVALID_INPUT', '一次生成 1 到 ' + MAX_TEST_SEED + ' 人')
    }

    // 和真实报名同样的原子占位：一条 update 同时完成检查和扣减。
    const claim = await events.where({
      _id: evt._id,
      remaining: _.gte(count),
    }).update({
      data: { remaining: _.inc(-count), signupCount: _.inc(count) },
    })
    if (!claim.stats || claim.stats.updated !== 1) {
      return err('EVENT_FULL',
        '名额只剩 ' + evt.remaining + ' 个，不够生成 ' + count + ' 人。' +
        '可以先在「编辑活动」里调大人数上限。',
        { remaining: evt.remaining })
    }

    const batch = Date.now().toString(36)
    let added = 0
    try {
      for (let i = 0; i < count; i++) {
        await signups.add({ data: makeTestSignup(evt._id, batch, i) })
        added++
      }
    } finally {
      // 中途失败时把没写成的名额补回去，否则名额会凭空消失。
      if (added < count) {
        await events.doc(evt._id).update({
          data: { remaining: _.inc(count - added), signupCount: _.inc(added - count) },
        }).catch(function (e2) {
          console.error('[hat-signup] 测试数据名额补偿失败 eventId=' + evt._id, e2)
        })
      }
    }

    return ok({ added: added })
  },

  /**
   * 清掉活动里的全部测试报名，并归还名额。仅管理员可用。
   *
   * 测试选手如果已经进了某场赛事，直接删会让分队和比赛记录里留下指向不存在的人的引用，
   * 所以这种情况拒绝执行，提示先删掉那场赛事（删赛事会级联清掉它的分队和比赛）。
   */
  async clearTestSignups (d, r) {
    if (!r.isAdmin) return err('FORBIDDEN', '只有管理员可以清理测试数据')

    const e = await store.loadEvent(db, d.eventId)
    if (e.error) return e.error
    const evt = e.value

    const testRows = await fetchAll(function () {
      return signups.where({ eventId: evt._id, isTest: true }).field({ _id: true })
    }, { label: '测试报名' })
    const testIds = testRows.map(function (row) { return row._id })
    if (testIds.length === 0) return ok({ removed: 0 })

    const blocking = await tournamentsUsing(evt._id, testIds)
    if (blocking.length > 0) {
      return err('TEST_DATA_IN_USE',
        '测试选手已经在「' + blocking.map(function (t) { return t.name }).join('」「') +
        '」里了。请先删掉这些赛事，再清理测试数据。',
        { tournamentIds: blocking.map(function (t) { return t._id }) })
    }

    await stripFromConstraints(evt._id, testIds)
    await stripFromRandomEvents(evt._id, testIds)

    // 先删明细再归还名额，顺序反了会在并发下把名额加多。
    const removed = await removeWhere(db, 'signups', { eventId: evt._id, isTest: true })
    if (removed > 0) {
      await events.doc(evt._id).update({
        data: { remaining: _.inc(removed), signupCount: _.inc(-removed) },
      })
    }
    return ok({ removed: removed })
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
    console.error('[hat-signup] action=' + action, e)
    return err('INTERNAL', (e && e.message) || '服务异常，请重试')
  }
}
