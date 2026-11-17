const fs = require('node:fs')
const http = require('node:http')
const path = require('node:path')
const { spawn } = require('node:child_process')

const port = Number(process.env.WEB_PORT || 8080)
const appRoot = process.env.APP_ROOT || '/usr/src/microsoft-rewards-script'
const accountsFile = path.join(appRoot, 'dist/config/accounts.json')
const scheduleFile = path.join(appRoot, 'dist/config/schedule.json')
const publicDir = process.env.PUBLIC_DIR || '/opt/rewards-web/public'
const lockFile = process.env.LOCK_FILE || '/tmp/run_daily.lock'
const logFile = process.env.LOG_FILE || '/var/log/microsoft-rewards.log'
const sessionsDir = path.join(appRoot, 'dist/browser/sessions')

function json(res, status, value) {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
    res.end(JSON.stringify(value))
}

function body(req) {
    return new Promise((resolve, reject) => {
        const chunks = []
        let length = 0
        req.on('data', chunk => {
            length += chunk.length
            if (length > 65536) return reject(new Error('请求过大'))
            chunks.push(chunk)
        })
        req.on('end', () => {
            try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')) }
            catch { reject(new Error('JSON 无效')) }
        })
        req.on('error', reject)
    })
}

function readJson(file, fallback) {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')) }
    catch { return fallback }
}

function atomicWrite(file, value) {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
    const temporary = `${file}.${process.pid}.tmp`
    fs.writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 })
    fs.renameSync(temporary, file)
    fs.chmodSync(file, 0o600)
}

// 读取锁文件里的 PID（锁由官方 run_daily.sh 写入）
function lockOwner() {
    try {
        const pid = Number(fs.readFileSync(lockFile, 'utf8').trim())
        return Number.isInteger(pid) && pid > 0 ? pid : null
    } catch { return null }
}

// 校验该 PID 确实是 run_daily.sh，避免容器重启后 /tmp 残留锁 + PID 复用造成假 RUNNING
function isRunDailyProcess(pid) {
    try {
        const cmdline = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0/g, ' ')
        return cmdline.includes('run_daily.sh')
    } catch { return false }
}

function running() {
    const pid = lockOwner()
    if (!pid) return false
    try { process.kill(pid, 0) } catch { return false }
    // 非 Linux（本地调试）没有 /proc，退化为主机存活判断
    if (!fs.existsSync('/proc')) return true
    return isRunDailyProcess(pid)
}

function stopRunner() {
    if (!running()) return false
    const pid = lockOwner()
    if (!pid) return false
    try {
        process.kill(-pid, 'SIGTERM')
    } catch {
        try { process.kill(pid, 'SIGTERM') } catch { return false }
    }
    return true
}

function accounts() {
    const value = readJson(accountsFile, [])
    return Array.isArray(value) ? value : []
}

function maskedAccounts() {
    return accounts().map(account => ({
        email: account.email,
        geoLocale: account.geoLocale,
        langCode: account.langCode,
        hasPassword: Boolean(account.password),
        hasTotp: Boolean(account.totpSecret),
        desktopSession: fs.existsSync(path.join(sessionsDir, String(account.email), 'session_desktop.json')),
        mobileSession: fs.existsSync(path.join(sessionsDir, String(account.email), 'session_mobile.json'))
    }))
}

function accountFrom(input) {
    const email = typeof input.email === 'string' ? input.email.trim() : ''
    const password = typeof input.password === 'string' ? input.password : ''
    if (!/^\S+@\S+\.\S+$/.test(email)) throw new Error('Microsoft 邮箱无效')
    if (!password || password.length > 512) throw new Error('Microsoft 密码不能为空且不能超过 512 位')
    return {
        email,
        password,
        totpSecret: typeof input.totpSecret === 'string' ? input.totpSecret.trim() : '',
        recoveryEmail: typeof input.recoveryEmail === 'string' ? input.recoveryEmail.trim() : '',
        geoLocale: typeof input.geoLocale === 'string' && input.geoLocale.trim() ? input.geoLocale.trim() : 'auto',
        langCode: typeof input.langCode === 'string' && input.langCode.trim() ? input.langCode.trim() : 'zh',
        proxy: { proxyAxios: false, url: '', port: 0, username: '', password: '' },
        saveFingerprint: { mobile: true, desktop: true }
    }
}

function tailLog() {
    try { return fs.readFileSync(logFile, 'utf8').slice(-50000) }
    catch { return '' }
}

// ─────────────────────────────────────────────────────────────────────────────
//  自动调度（web-ui 内置，不修改官方 cron / run_daily.sh / 主脚本）
//
//  支持两种互斥模式：
//    - interval:  每隔 N（分钟/小时/天）自动执行一次
//    - daily:     每天固定 HH:mm 自动执行一次
//  默认不开启。配置持久化到 dist/config/schedule.json，容器重启不丢。
//  到点只会触发 run_daily.sh（与「立即运行」同一入口，复用其锁与随机延迟）。
// ─────────────────────────────────────────────────────────────────────────────
const DEFAULT_SCHEDULE = { enabled: false, mode: 'daily', intervalValue: 6, intervalUnit: 'hours', time: '07:00', lastFireAt: 0 }

// 磁盘配置一律走 normalize：旧版本/手工编辑导致的缺字段会让 nextRunAt 算出 NaN，
// 而 setTimeout(fn, NaN) 等于立即执行 → 0 毫秒死循环并反复拉起任务。
function readSchedule() {
    const value = readJson(scheduleFile, null)
    if (!value || typeof value !== 'object') return { ...DEFAULT_SCHEDULE }
    return normalizeSchedule(value)
}

function normalizeSchedule(input, previous = null) {
    const value = { ...DEFAULT_SCHEDULE }
    if (typeof input !== 'object' || input === null) input = {}

    value.enabled = input.enabled === true
    value.mode = input.mode === 'interval' ? 'interval' : 'daily'

    if (value.mode === 'interval') {
        let intervalValue = Number(input.intervalValue)
        if (!Number.isInteger(intervalValue) || intervalValue < 1) intervalValue = DEFAULT_SCHEDULE.intervalValue
        value.intervalValue = intervalValue
        const unit = String(input.intervalUnit || 'hours')
        value.intervalUnit = ['minutes', 'hours', 'days'].includes(unit) ? unit : 'hours'
        // 保留另一种模式的时间设置，避免来回切换丢配置
        const time = String(input.time || '')
        if (/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) value.time = time
    } else {
        let time = String(input.time || '')
        if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) time = DEFAULT_SCHEDULE.time
        value.time = time
        let intervalValue = Number(input.intervalValue)
        if (Number.isInteger(intervalValue) && intervalValue >= 1) value.intervalValue = intervalValue
        const unit = String(input.intervalUnit || 'hours')
        if (['minutes', 'hours', 'days'].includes(unit)) value.intervalUnit = unit
    }

    // 上次触发时间：前端提交时通常不带，沿用旧值，否则补跑判断会失真
    const lastFireAt = input.lastFireAt === undefined
        ? Number((previous && previous.lastFireAt) || 0)
        : Number(input.lastFireAt)
    value.lastFireAt = Number.isFinite(lastFireAt) && lastFireAt > 0 ? lastFireAt : 0
    return value
}

function writeSchedule(schedule) {
    atomicWrite(scheduleFile, schedule)
    return schedule
}

// 计算 mode=interval 时的毫秒间隔
function intervalMs(schedule) {
    const unitMap = { minutes: 60 * 1000, hours: 60 * 60 * 1000, days: 24 * 60 * 60 * 1000 }
    return schedule.intervalValue * (unitMap[schedule.intervalUnit] || unitMap.hours)
}

// 计算下一次应触发的时间戳
function nextRunAt(schedule) {
    const now = Date.now()
    if (schedule.mode === 'interval') return now + intervalMs(schedule)

    const [hour, minute] = schedule.time.split(':').map(Number)
    const next = new Date()
    next.setHours(hour, minute, 0, 0)
    if (next.getTime() <= now) next.setDate(next.getDate() + 1)
    return next.getTime()
}

// 调度器：持有当前配置、下次触发时间与定时器句柄
const scheduler = {
    schedule: readSchedule(),
    timer: null,
    nextAt: 0
}

function launchRun() {
    if (running()) return false
    const child = spawn('bash', [process.env.RUN_SCRIPT || path.join(appRoot, 'scripts/docker/run_daily.sh')], {
        cwd: appRoot,
        detached: true,
        stdio: 'ignore',
        env: { ...process.env, SKIP_RANDOM_SLEEP: 'true' }
    })
    // 不监听 error 的话，脚本缺失会抛未捕获异常直接把 web-ui 打死
    child.on('error', error => console.error(`[web-ui] 启动任务失败: ${error.message}`))
    child.unref()
    return true
}

// setTimeout 的上限是 24 天，这里只用 24h 做分片，避免一次性排一个超长定时器；
// 分片醒来时若还没到点，只重新布防，不执行任务。
const MAX_TIMEOUT = 24 * 60 * 60 * 1000

function armTimer() {
    if (scheduler.timer) { clearTimeout(scheduler.timer); scheduler.timer = null }
    if (!scheduler.schedule.enabled || scheduler.nextAt <= 0) return
    const wait = Math.max(0, scheduler.nextAt - Date.now())
    scheduler.timer = setTimeout(onTimer, Math.min(wait, MAX_TIMEOUT))
}

// 分片到期：真到点才触发，否则重新布防（间隔 > 24h 的场景靠这里兜住）
function onTimer() {
    scheduler.timer = null
    if (!scheduler.schedule.enabled) { scheduler.nextAt = 0; return }
    if (Date.now() < scheduler.nextAt) return armTimer()
    schedulerFire()
}

// 调度触发回调：到点执行一轮，并从此刻起排下一轮
function schedulerFire() {
    scheduler.schedule = { ...scheduler.schedule, lastFireAt: Date.now() }
    try { writeSchedule(scheduler.schedule) } catch (error) { console.error(`[web-ui] 调度状态写入失败: ${error.message}`) }
    // 任务已在进行则跳过本轮，等待下一轮
    if (!running()) launchRun()
    scheduler.nextAt = nextRunAt(scheduler.schedule)
    armTimer()
}

function scheduleTimer() {
    scheduler.nextAt = scheduler.schedule.enabled ? nextRunAt(scheduler.schedule) : 0
    armTimer()
}

function applySchedule(schedule) {
    scheduler.schedule = schedule
    writeSchedule(schedule)
    scheduleTimer()
    return schedule
}

// 容器停机期间错过的时间点：今天的目标时刻已过、调度器上次触发早于该时刻、
// 且日志在目标时刻之后没有更新（官方 cron 也没跑过），才允许开机后补跑一次。
function catchUpPending() {
    const schedule = scheduler.schedule
    if (!schedule.enabled) return false
    const now = Date.now()
    const last = Number(schedule.lastFireAt || 0)
    if (schedule.mode === 'interval') return last > 0 && now - last >= intervalMs(schedule)

    const [hour, minute] = schedule.time.split(':').map(Number)
    const target = new Date()
    target.setHours(hour, minute, 0, 0)
    if (!Number.isFinite(target.getTime()) || now < target.getTime()) return false
    if (last >= target.getTime()) return false
    try {
        if (fs.statSync(logFile).mtimeMs >= target.getTime()) return false
    } catch { /* 没有日志就当作没跑过 */ }
    return true
}

function startScheduler() {
    if (catchUpPending()) {
        console.log('[web-ui] 检测到今日计划未执行，60 秒后补跑一次')
        scheduler.nextAt = Date.now() + 60 * 1000
        return armTimer()
    }
    scheduleTimer()
}

// 启动时加载磁盘配置
startScheduler()

// 返回给前端的调度状态：配置 + 下次运行时刻（可读）
function scheduleState() {
    const info = { ...scheduler.schedule }
    if (scheduler.schedule.enabled && scheduleValid(scheduler.nextAt)) {
        info.nextRun = new Date(scheduler.nextAt).toISOString()
    } else {
        info.nextRun = null
    }
    info.lastRun = info.lastFireAt ? new Date(info.lastFireAt).toISOString() : null
    return info
}

function scheduleValid(timestamp) {
    return Number.isFinite(timestamp) && timestamp > 0
}

async function api(req, res, pathname) {
    if (pathname === '/api/state' && req.method === 'GET') return json(res, 200, { running: running(), accounts: maskedAccounts(), schedule: scheduleState(), log: tailLog() })
    if (pathname === '/api/schedule' && req.method === 'GET') return json(res, 200, scheduleState())
    if (pathname === '/api/schedule' && req.method === 'PUT') {
        let schedule
        try { schedule = normalizeSchedule(await body(req), scheduler.schedule) } catch (error) { return json(res, 400, { error: error.message }) }
        applySchedule(schedule)
        return json(res, 200, scheduleState())
    }
    if (pathname === '/api/accounts' && req.method === 'POST') {
        let account
        try { account = accountFrom(await body(req)) } catch (error) { return json(res, 400, { error: error.message }) }
        const next = accounts().filter(item => item.email !== account.email)
        next.push(account)
        atomicWrite(accountsFile, next)
        return json(res, 201, { ok: true })
    }
    const match = pathname.match(/^\/api\/accounts\/(.+)$/)
    if (match && req.method === 'DELETE') {
        const email = decodeURIComponent(match[1])
        const current = accounts()
        const next = current.filter(item => item.email !== email)
        if (next.length === current.length) return json(res, 404, { error: '账号不存在' })
        atomicWrite(accountsFile, next)
        return json(res, 200, { ok: true })
    }
    if (pathname === '/api/run' && req.method === 'POST') {
        if (!launchRun()) return json(res, 409, { error: '任务已经在运行' })
        return json(res, 202, { ok: true })
    }
    if (pathname === '/api/stop' && req.method === 'POST') {
        return stopRunner() ? json(res, 202, { ok: true }) : json(res, 409, { error: '当前没有运行中的任务' })
    }
    return json(res, 404, { error: '接口不存在' })
}

function staticFile(res, pathname) {
    const file = pathname === '/' ? path.join(publicDir, 'index.html') : path.resolve(publicDir, pathname.replace(/^\/+/, ''))
    if (!file.startsWith(`${publicDir}${path.sep}`) && file !== path.join(publicDir, 'index.html')) return json(res, 403, { error: '禁止访问' })
    const target = fs.existsSync(file) ? file : path.join(publicDir, 'index.html')
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'X-Content-Type-Options': 'nosniff' })
    fs.createReadStream(target).pipe(res)
}

http.createServer((req, res) => {
    const pathname = new URL(req.url || '/', 'http://localhost').pathname
    if (pathname === '/health') return json(res, 200, { ok: true })
    if (pathname.startsWith('/api/')) return api(req, res, pathname).catch(() => json(res, 500, { error: '服务器内部错误' }))
    staticFile(res, pathname)
}).listen(port, '0.0.0.0', () => console.log(`[web-ui] listening on ${port}`))
