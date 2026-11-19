'use strict'

/**
 * 活动类型与报名表字段规格。**唯一源头是本文件**，各云函数 lib/ 下的副本由
 * `node scripts/sync-shared.js` 生成，不要直接改副本。
 *
 * 为什么规格要在服务端：报名表哪些字段要采集、哪些必填，是**活动自己的配置**，
 * 校验必须按配置在云函数里做。只在前端隐藏字段没有意义——改一行前端就能提交
 * 任意字段，而"这个活动居然收到了学号"是事后无法解释的数据。
 */

/**
 * 活动类型。v1.1.3 之前创建的活动没有 type 字段，读取时一律按个人积分赛对待
 * （见 typeOf），所以加类型不会改动任何老活动的行为。
 *
 * 个人赛的两种只在"怎么算名次"上不同，分队算法、报名、记分方式完全相同：
 *  - personal 个人积分赛：可以开多场赛事各自分队，名次按个人积分排
 *  - classic  经典 HAT：一个活动只分一次队、一个赛事，名次按队伍胜负排
 *
 * 联赛的两种则换了参赛单位——**队伍**是持久实体，不再现场分队：
 *  - league-club 俱乐部联赛：任何人可以建队报名
 *  - league-dept 院系联赛（马约翰杯）：必须以院系为单位组队，一院一队（允许联队）
 *
 * 类型**创建后不可改**（见 hat-event 的 update）：它决定了"只能有一个赛事"
 * 这类结构性约束，中途改会让已录入的赛事和比赛记录处在一个说不清语义的状态里。
 */
const TYPE_PERSONAL = 'personal'
const TYPE_CLASSIC = 'classic'
const TYPE_LEAGUE_CLUB = 'league-club'
const TYPE_LEAGUE_DEPT = 'league-dept'

const TYPES = {
  personal: '个人积分赛',
  classic: '经典 HAT',
  'league-club': '俱乐部联赛',
  'league-dept': '院系联赛',
}

const LEAGUE_TYPES = [TYPE_LEAGUE_CLUB, TYPE_LEAGUE_DEPT]

function typeOf (evt) {
  const t = evt && evt.type
  return TYPES[t] ? t : TYPE_PERSONAL
}

function typeLabel (evt) {
  return TYPES[typeOf(evt)]
}

/** 经典 HAT：分一次队，名次看队伍胜负。 */
function isClassic (evt) {
  return typeOf(evt) === TYPE_CLASSIC
}

function isLeagueType (type) {
  return LEAGUE_TYPES.indexOf(type) >= 0
}

/** 联赛：参赛单位是持久队伍，没有现场分队。 */
function isLeague (evt) {
  return isLeagueType(typeOf(evt))
}

/** 院系联赛：队伍必须绑定院系。 */
function isDeptLeague (evt) {
  return typeOf(evt) === TYPE_LEAGUE_DEPT
}

/**
 * 联赛不采集水平：水平只服务于"现场随机均衡分队"，联赛不分队，
 * 采集它只会让报名表多一项没人用的必填。
 */
function needsLevel (type) {
  return !isLeagueType(type)
}

/**
 * 名次页的入口文案。经典 HAT 那个页面显示的是队伍胜负，叫「积分榜」会误导，
 * 所以文案跟着类型走——但这个判断只此一处，各页面都从这里取，免得又写散。
 *
 * @param {string} type 活动类型
 */
function boardLabel (type) {
  return type === TYPE_CLASSIC ? '战绩' : '积分榜'
}

/**
 * 报名表字段。
 *
 * locked 的三个（姓名 / 性别 / 水平）**不允许关掉**：
 *  - 姓名是整份名单的主键，分队、检录、比赛记录、积分榜全靠它认人
 *  - 性别和水平是分队算法的两个均衡维度，关掉就等于放弃均衡
 * 所以它们只出现在「必填」列表里给用户看，不进配置项。
 */
const LOCKED_FIELDS = [
  { key: 'name', label: '姓名 / 昵称', kind: 'text', max: 20 },
  { key: 'gender', label: '性别', kind: 'gender' },
  { key: 'selfLevel', label: '水平等级', kind: 'level' },
]

/** 可配置字段：组织者可以决定采不采集、要不要必填。 */
const CONFIGURABLE_FIELDS = [
  { key: 'age', label: '年龄', kind: 'int', min: 5, max: 99 },
  { key: 'phone', label: '手机号', kind: 'phone' },
  { key: 'className', label: '班级', kind: 'text', max: 30 },
  { key: 'studentId', label: '学号', kind: 'text', max: 30 },
]

/**
 * 默认配置。手机号维持原样（采集但选填），另外三项默认不采集——
 * 飞盘 HAT 局不需要年龄/班级/学号，默认打开只会让报名表变长。
 */
const DEFAULT_SIGNUP_FIELDS = {
  age: { enabled: false, required: false },
  phone: { enabled: true, required: false },
  className: { enabled: false, required: false },
  studentId: { enabled: false, required: false },
}

/** 活动可见性。group 表示"仅限群聊转发可见"。 */
const VISIBILITY_PUBLIC = 'public'
const VISIBILITY_GROUP = 'group'

function visibilityOf (evt) {
  return evt && evt.visibility === VISIBILITY_GROUP ? VISIBILITY_GROUP : VISIBILITY_PUBLIC
}

/**
 * 规整字段配置：只认已知的 key，值一律布尔；必填只在采集时才有意义。
 * 传入 undefined / 老活动 → 全部按默认值，所以老活动的行为不变。
 */
function normalizeSignupFields (raw) {
  const src = raw && typeof raw === 'object' ? raw : {}
  const out = {}
  for (let i = 0; i < CONFIGURABLE_FIELDS.length; i++) {
    const key = CONFIGURABLE_FIELDS[i].key
    const def = DEFAULT_SIGNUP_FIELDS[key]
    const cur = src[key] && typeof src[key] === 'object' ? src[key] : {}
    const enabled = cur.enabled === undefined ? def.enabled : !!cur.enabled
    out[key] = {
      enabled: enabled,
      // 不采集的字段不存在"必填"，强制归 false，免得客户端显示出一个矛盾的开关
      required: enabled && (cur.required === undefined ? def.required : !!cur.required),
    }
  }
  return out
}

function specOf (key) {
  for (let i = 0; i < CONFIGURABLE_FIELDS.length; i++) {
    if (CONFIGURABLE_FIELDS[i].key === key) return CONFIGURABLE_FIELDS[i]
  }
  return null
}

/**
 * 按活动类型给出真正生效的报名表字段配置。
 *
 * 联赛要核验身份（plan v1.2.0 第 7 条），所以班级和学号**强制采集且必填**，
 * 不受组织者配置影响：院系联赛要靠学号/班级判断"这个人属不属于这个院系"，
 * 关掉这两项，院系归属就没有任何依据了。
 */
function effectiveSignupFields (type, raw) {
  const base = normalizeSignupFields(raw)
  if (isLeagueType(type)) {
    base.className = { enabled: true, required: true }
    base.studentId = { enabled: true, required: true }
  }
  return base
}

function text (v) {
  return v === null || v === undefined ? '' : String(v).trim()
}

/** 与 common.asInt 同义：Number(null) / Number('') 都是 0，不能直接用。 */
function parseInt10 (v) {
  if (typeof v === 'number') {
    return isFinite(v) && Math.floor(v) === v ? v : null
  }
  const s = text(v)
  if (s === '') return null
  const n = Number(s)
  return isFinite(n) && Math.floor(n) === n ? n : null
}

/**
 * 按活动配置校验并清洗报名表里那些可配置字段。
 *
 * 返回的 value 里，**不采集的字段一律存空串**——既让下游代码不用到处判空，
 * 也保证"这个活动没要求年龄"时数据库里真的没有年龄，而不是残留一份上次填的。
 *
 * @param {object} d      提交的数据
 * @param {object} fields 活动的 signupFields 配置（可传 undefined，走默认值）
 * @returns {{value: object}|{error: object}}
 */
function validateSignupValues (d, fields) {
  const cfg = normalizeSignupFields(fields)
  const value = {}
  for (let i = 0; i < CONFIGURABLE_FIELDS.length; i++) {
    const spec = CONFIGURABLE_FIELDS[i]
    const c = cfg[spec.key]
    value[spec.key] = ''
    if (!c.enabled) continue

    const raw = d ? d[spec.key] : ''
    if (spec.kind === 'int') {
      const n = parseInt10(raw)
      const empty = raw === null || raw === undefined || text(raw) === ''
      if (empty) {
        if (c.required) {
          return { error: { code: 'INVALID_INPUT', message: '请填写' + spec.label } }
        }
        continue
      }
      if (n === null || n < spec.min || n > spec.max) {
        return {
          error: {
            code: 'INVALID_INPUT',
            message: spec.label + '需要是 ' + spec.min + ' 到 ' + spec.max + ' 之间的整数',
          },
        }
      }
      value[spec.key] = n
      continue
    }

    const s = text(raw)
    if (!s) {
      if (c.required) {
        return { error: { code: 'INVALID_INPUT', message: '请填写' + spec.label } }
      }
      continue
    }
    if (spec.kind === 'phone' && !/^[0-9+\-\s]{6,20}$/.test(s)) {
      return { error: { code: 'INVALID_INPUT', message: '手机号格式不对' } }
    }
    if (spec.max && s.length > spec.max) {
      return {
        error: {
          code: 'INVALID_INPUT',
          message: spec.label + '不要超过 ' + spec.max + ' 个字',
        },
      }
    }
    value[spec.key] = s
  }
  return { value: value }
}

/**
 * 联赛配置的默认值与校验。**唯一源头是本文件**，小程序端读的是同步过去的副本。
 *
 * 这些字段只影响"怎么组队、怎么排赛、怎么算名次"，不影响比赛本身的计分——
 * 比赛规则仍然走 match-rules.js（联赛级默认 + 单场覆盖）。
 */
const DEFAULT_LEAGUE_CONFIG = {
  teamMode: 'free',      // free | department。由 type 决定，不接受客户端自选
  teamCap: 16,           // 队数上限
  minRoster: 7,          // 大名单下限（锁定报名、生成赛程前校验）
  maxRoster: 20,         // 大名单上限（入队时校验）
  minLineupSize: 5,      // 每场上场人数下限
  departments: [],       // 仅院系联赛
  format: 'single',      // single | double
  pointsWin: 3,
  pointsDraw: 1,
  pointsLoss: 0,
  forfeitScore: 13,      // 整队弃权时对方按此分判胜
}

const LEAGUE_LIMITS = {
  teamCapMin: 2,
  teamCapMax: 32,
  rosterMin: 1,
  rosterMax: 40,
  lineupMin: 1,
  lineupMax: 20,
  departmentMax: 60,
}

function intIn (v, min, max, fallback) {
  const n = parseInt10(v)
  if (n === null || n < min || n > max) return fallback
  return n
}

/** 院系列表：去空、去重、截长度。院系名不是主键，只是给人看的标签。 */
function normalizeDepartments (raw) {
  const list = Array.isArray(raw) ? raw : []
  const out = []
  for (let i = 0; i < list.length && out.length < LEAGUE_LIMITS.departmentMax; i++) {
    const s = text(list[i]).slice(0, 20)
    if (!s) continue
    if (out.indexOf(s) >= 0) continue
    out.push(s)
  }
  return out
}

/**
 * 归一化：读老文档 / 缺字段 / 客户端漏传都走同一套默认值。
 *
 * `type` 是必传的：院系联赛的 teamMode 由类型决定，不允许文档里存成 free——
 * "类型说这是院系联赛、配置说自由组队"这种自相矛盾的状态没有任何一方能解释。
 */
function normalizeLeagueConfig (raw, type) {
  const src = raw && typeof raw === 'object' ? raw : {}
  const dept = type === TYPE_LEAGUE_DEPT
  const minRoster = intIn(src.minRoster, LEAGUE_LIMITS.rosterMin,
    LEAGUE_LIMITS.rosterMax, DEFAULT_LEAGUE_CONFIG.minRoster)
  const maxRoster = intIn(src.maxRoster, minRoster,
    LEAGUE_LIMITS.rosterMax, Math.max(minRoster, DEFAULT_LEAGUE_CONFIG.maxRoster))
  return {
    teamMode: dept ? 'department' : 'free',
    teamCap: intIn(src.teamCap, LEAGUE_LIMITS.teamCapMin,
      LEAGUE_LIMITS.teamCapMax, DEFAULT_LEAGUE_CONFIG.teamCap),
    minRoster: minRoster,
    maxRoster: maxRoster,
    minLineupSize: intIn(src.minLineupSize, LEAGUE_LIMITS.lineupMin,
      Math.min(maxRoster, LEAGUE_LIMITS.lineupMax), Math.min(minRoster, DEFAULT_LEAGUE_CONFIG.minLineupSize)),
    departments: dept ? normalizeDepartments(src.departments) : [],
    format: src.format === 'double' ? 'double' : 'single',
    pointsWin: intIn(src.pointsWin, 0, 10, DEFAULT_LEAGUE_CONFIG.pointsWin),
    pointsDraw: intIn(src.pointsDraw, 0, 10, DEFAULT_LEAGUE_CONFIG.pointsDraw),
    pointsLoss: intIn(src.pointsLoss, 0, 10, DEFAULT_LEAGUE_CONFIG.pointsLoss),
    forfeitScore: intIn(src.forfeitScore, 0, 99, DEFAULT_LEAGUE_CONFIG.forfeitScore),
  }
}

/**
 * 校验联赛配置。比 normalize 严格：normalize 负责"缺了就给默认"，
 * 这里负责"给了但不合理就报错"——否则组织者填了 3 支队却要打双循环，
 * 系统会默默按默认值存下，他以为生效了。
 *
 * 字段**不存在**（旧前端根本没传）→ 取默认值；显式传了非法值 → 报错。
 * 这条区分和 match-rules 的 normalizeRules 是同一套原则。
 */
function validateLeagueConfig (raw, type) {
  const src = raw && typeof raw === 'object' ? raw : {}
  const dept = type === TYPE_LEAGUE_DEPT
  const pick = function (key) {
    return src[key] === undefined || src[key] === null || src[key] === ''
      ? DEFAULT_LEAGUE_CONFIG[key]
      : src[key]
  }

  const teamCap = asIntStrict(pick('teamCap'))
  if (teamCap === null || teamCap < LEAGUE_LIMITS.teamCapMin || teamCap > LEAGUE_LIMITS.teamCapMax) {
    return {
      error: {
        code: 'INVALID_INPUT',
        message: '联赛队伍数上限需要是 ' + LEAGUE_LIMITS.teamCapMin + ' 到 ' +
          LEAGUE_LIMITS.teamCapMax + ' 之间的整数',
      },
    }
  }

  const minRoster = asIntStrict(pick('minRoster'))
  const maxRoster = asIntStrict(pick('maxRoster'))
  if (minRoster === null || minRoster < LEAGUE_LIMITS.rosterMin || minRoster > LEAGUE_LIMITS.rosterMax) {
    return {
      error: {
        code: 'INVALID_INPUT',
        message: '大名单人数下限需要是 ' + LEAGUE_LIMITS.rosterMin + ' 到 ' +
          LEAGUE_LIMITS.rosterMax + ' 之间的整数',
      },
    }
  }
  if (maxRoster === null || maxRoster < minRoster || maxRoster > LEAGUE_LIMITS.rosterMax) {
    return {
      error: {
        code: 'INVALID_INPUT',
        message: '大名单人数上限需要不小于下限（' + minRoster + '），且不超过 ' +
          LEAGUE_LIMITS.rosterMax,
      },
    }
  }

  const minLineupSize = asIntStrict(pick('minLineupSize'))
  if (minLineupSize === null || minLineupSize < LEAGUE_LIMITS.lineupMin ||
      minLineupSize > Math.min(maxRoster, LEAGUE_LIMITS.lineupMax)) {
    return {
      error: {
        code: 'INVALID_INPUT',
        message: '上场人数下限需要是 ' + LEAGUE_LIMITS.lineupMin + ' 到 ' +
          Math.min(maxRoster, LEAGUE_LIMITS.lineupMax) + ' 之间的整数',
      },
    }
  }

  if (src.format !== undefined && src.format !== 'single' && src.format !== 'double') {
    return { error: { code: 'INVALID_INPUT', message: '赛制只能是单循环或双循环' } }
  }

  const win = asIntStrict(pick('pointsWin'))
  const draw = asIntStrict(pick('pointsDraw'))
  const loss = asIntStrict(pick('pointsLoss'))
  if (win === null || draw === null || loss === null ||
      win < 0 || win > 10 || draw < 0 || draw > 10 || loss < 0 || loss > 10) {
    return { error: { code: 'INVALID_INPUT', message: '胜平负积分需要是 0 到 10 之间的整数' } }
  }
  if (win <= loss) {
    return { error: { code: 'INVALID_INPUT', message: '胜场积分必须高于负场积分' } }
  }
  if (draw < loss || draw > win) {
    return { error: { code: 'INVALID_INPUT', message: '平局积分需要在负场和胜场之间' } }
  }

  const forfeitScore = asIntStrict(pick('forfeitScore'))
  if (forfeitScore === null || forfeitScore < 0 || forfeitScore > 99) {
    return { error: { code: 'INVALID_INPUT', message: '弃权判分需要是 0 到 99 之间的整数' } }
  }

  if (dept) {
    const departments = normalizeDepartments(src.departments)
    if (departments.length === 0) {
      return { error: { code: 'INVALID_INPUT', message: '院系联赛至少要填一个院系' } }
    }
    if (departments.length > teamCap) {
      return {
        error: {
          code: 'INVALID_INPUT',
          message: '院系有 ' + departments.length + ' 个，但队伍数上限只有 ' + teamCap +
            '，请把上限调到不小于院系数',
        },
      }
    }
  }

  return { value: normalizeLeagueConfig(src, type) }
}

/** 与 asInt 同义，但只接受真的传了值的情况交给上层判空。 */
function asIntStrict (v) {
  return parseInt10(v)
}

module.exports = {
  TYPE_PERSONAL: TYPE_PERSONAL,
  TYPE_CLASSIC: TYPE_CLASSIC,
  TYPE_LEAGUE_CLUB: TYPE_LEAGUE_CLUB,
  TYPE_LEAGUE_DEPT: TYPE_LEAGUE_DEPT,
  TYPES: TYPES,
  LEAGUE_TYPES: LEAGUE_TYPES,
  typeOf: typeOf,
  typeLabel: typeLabel,
  isClassic: isClassic,
  isLeagueType: isLeagueType,
  isLeague: isLeague,
  isDeptLeague: isDeptLeague,
  needsLevel: needsLevel,
  boardLabel: boardLabel,
  LOCKED_FIELDS: LOCKED_FIELDS,
  CONFIGURABLE_FIELDS: CONFIGURABLE_FIELDS,
  DEFAULT_SIGNUP_FIELDS: DEFAULT_SIGNUP_FIELDS,
  DEFAULT_LEAGUE_CONFIG: DEFAULT_LEAGUE_CONFIG,
  LEAGUE_LIMITS: LEAGUE_LIMITS,
  normalizeLeagueConfig: normalizeLeagueConfig,
  validateLeagueConfig: validateLeagueConfig,
  VISIBILITY_PUBLIC: VISIBILITY_PUBLIC,
  VISIBILITY_GROUP: VISIBILITY_GROUP,
  visibilityOf: visibilityOf,
  normalizeSignupFields: normalizeSignupFields,
  effectiveSignupFields: effectiveSignupFields,
  specOf: specOf,
  validateSignupValues: validateSignupValues,
}
