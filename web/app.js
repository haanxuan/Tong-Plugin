(() => {
  "use strict"

  const SESSION_KEY = "tong.web.session.v1"
  const TERMINAL = new Set(["online", "failed", "cancelled", "expired"])
  const STAGES = ["login", "access", "progress", "qr", "verification", "result"]
  const $ = id => document.getElementById(id)

  const state = {
    apiBase: "",
    mode: "qr",
    defaultProtocol: "Linux",
    requiresAccessToken: false,
    session: null,
    snapshot: null,
    pending: null,
    creating: false,
    access: false,
    invalid: false,
    inputBusy: false,
    cancelBusy: false,
    refreshBusy: false,
    healthBusy: false,
    stream: null,
    reconnect: null,
    connection: "idle",
    stage: "",
    challengeKey: "",
    serviceMessage: "",
    feedback: "",
  }

  const timeFormat = new Intl.DateTimeFormat("zh-CN", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  })

  class ApiError extends Error {
    constructor(message, status = 0) {
      super(message)
      this.status = status
    }
  }

  function normalizeBase(value) {
    const url = new URL(value || location.origin)
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash)
      throw new Error("登录服务地址配置无效")
    return url.origin + url.pathname.replace(/\/+$/, "")
  }

  function safeLink(value) {
    try {
      const url = new URL(value)
      return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password ? url.href : ""
    } catch {
      return ""
    }
  }

  const finished = () => state.invalid || TERMINAL.has(state.snapshot?.state)
  const text = value => (typeof value === "string" ? value : "")
  const latestMessage = () => state.snapshot?.messages?.at(-1)?.text || ""

  async function request(endpoint, { method = "GET", body, token = "" } = {}) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 25000)
    try {
      const headers = { Accept: "application/json" }
      if (token) headers.Authorization = `Bearer ${token}`
      if (body !== undefined) headers["Content-Type"] = "application/json"
      const response = await fetch(`${state.apiBase}${endpoint}`, {
        method,
        headers,
        cache: "no-store",
        signal: controller.signal,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      })
      const raw = await response.text()
      let data
      try {
        data = JSON.parse(raw)
      } catch {
        // 非 JSON 响应使用通用错误提示
      }
      if (!response.ok)
        throw new ApiError(text(data?.error) || `请求失败（${response.status}），请稍后重试`, response.status)
      if (!data || typeof data !== "object") throw new ApiError("登录服务返回异常，请稍后重试")
      return data
    } catch (err) {
      if (err instanceof ApiError) throw err
      throw new ApiError(
        controller.signal.aborted ? "连接超时，请稍后重试" : "暂时无法连接登录服务，请检查网络或配置后重试",
      )
    } finally {
      clearTimeout(timer)
    }
  }

  function sessionPath(suffix = "") {
    return `/api/sessions/${encodeURIComponent(state.session.id)}${suffix}`
  }

  function saveSession() {
    try {
      sessionStorage.setItem(SESSION_KEY, JSON.stringify(state.session))
    } catch {
      // 隐私模式下忽略存储错误
    }
  }

  function clearSession() {
    try {
      sessionStorage.removeItem(SESSION_KEY)
    } catch {
      // 存储不可用
    }
  }

  function loadSession() {
    try {
      const saved = JSON.parse(sessionStorage.getItem(SESSION_KEY))
      if (
        saved &&
        normalizeBase(saved.apiBase) === state.apiBase &&
        /^[a-f0-9]{32}$/.test(saved.id) &&
        /^[\w-]{32,256}$/.test(saved.secret)
      ) {
        return {
          apiBase: state.apiBase,
          id: saved.id,
          secret: saved.secret,
          uin: text(saved.uin),
          mode: saved.mode === "password" ? "password" : "qr",
        }
      }
    } catch {
      // 无效或旧地址会话不恢复
    }
    clearSession()
    return null
  }

  function errorAt(id, message) {
    $(id).textContent = message
    $(id).hidden = !message
  }

  function setFeedback(message) {
    state.feedback = message
    $("action-feedback").textContent = message
    $("action-feedback").hidden = !message
  }

  function copyText(value, okMessage = "已复制到剪贴板") {
    if (!value) return
    if (navigator.clipboard?.writeText) {
      navigator.clipboard.writeText(value).then(
        () => setFeedback(okMessage),
        () => setFeedback("复制失败，请手动选中复制"),
      )
      return
    }
    setFeedback("浏览器不支持自动复制，请手动复制")
  }

  function setMode(mode) {
    state.mode = mode === "password" ? "password" : "qr"
    const isQr = state.mode === "qr"
    $("tab-qr").classList.toggle("is-active", isQr)
    $("tab-qr").setAttribute("aria-selected", String(isQr))
    $("tab-password").classList.toggle("is-active", !isQr)
    $("tab-password").setAttribute("aria-selected", String(!isQr))
    $("qr-form").hidden = !isQr
    $("password-form").hidden = isQr
    errorAt("qr-error", "")
    errorAt("password-error", "")
  }

  function currentStage() {
    if (state.creating) return "progress"
    if (state.access) return "access"
    if (!state.session) return "login"
    if (finished()) return "result"
    if (state.snapshot?.challenge) return "verification"
    if (state.snapshot?.qr?.dataUrl) return "qr"
    return "progress"
  }

  function accountText() {
    const snap = state.snapshot
    const parts = []
    if (snap?.protocol) parts.push(snap.protocol)
    const uin = snap?.uin || state.session?.uin || state.pending?.uin || ""
    if (uin) parts.push(`QQ ${uin}`)
    if (snap?.nickname) parts.push(snap.nickname)
    return parts.join(" · ")
  }

  function render() {
    const stage = currentStage()
    const changed = state.stage !== stage
    if (changed) {
      state.stage = stage
      setFeedback("")
    }
    for (const name of STAGES) $(`${name}-stage`).hidden = name !== stage
    $("flow-card").dataset.stage = stage
    $("flow-card").dataset.state = state.snapshot?.state || (state.creating ? "connecting" : "idle")

    const step = stage === "login" || stage === "access" ? 0 : stage === "result" ? 2 : 1
    document.querySelectorAll(".steps li").forEach((item, index) => {
      item.classList.toggle("is-current", index === step)
      item.classList.toggle("is-done", index < step)
      if (index === step) item.setAttribute("aria-current", "step")
      else item.removeAttribute("aria-current")
    })

    $("service-notice").hidden = !state.serviceMessage
    $("service-message").textContent = state.serviceMessage
    $("retry-service").disabled = state.healthBusy
    $("submit-qr").disabled = state.creating || state.healthBusy
    $("submit-password").disabled = state.creating || state.healthBusy
    $("submit-access").disabled = state.creating

    const label = accountText()
    for (const id of ["progress-account", "qr-account", "verification-account", "result-account"]) {
      $(id).textContent = label
      $(id).hidden = !label
    }

    const snapState = state.snapshot?.state
    $("progress-title").textContent = state.creating
      ? "正在创建任务"
      : !state.snapshot
        ? "正在恢复进度"
        : snapState === "connecting-onebot"
          ? "正在确认接入"
          : "正在处理登录"
    $("progress-message").textContent = state.creating
      ? "正在连接 Tong.Bot 登录服务，请稍候…"
      : !state.snapshot
        ? "正在恢复上次的登录进度，请稍候…"
        : latestMessage() || "正在等待登录结果，请稍候…"

    renderQr()
    renderChallenge()
    renderResult()
    renderMessages()

    $("session-support").hidden = !state.session || state.creating || state.access
    $("cancel-session").hidden = !state.session || Boolean(finished())
    $("cancel-session").disabled = state.cancelBusy || snapState === "connecting-onebot"
    $("restart-session").hidden = $("cancel-session").hidden || snapState === "connecting-onebot"
    $("restart-session").disabled = state.cancelBusy || state.inputBusy
    $("cancel-session").textContent = state.cancelBusy ? "正在取消…" : "取消本次登录"
    $("connection-notice").hidden =
      !state.session || Boolean(finished()) || !["retrying", "offline"].includes(state.connection)
    $("connection-message").textContent =
      state.connection === "offline" ? "网络已断开，恢复联网后将自动继续" : "连接暂时中断，正在自动重连…"
    $("refresh-session").disabled = state.refreshBusy
    $("action-feedback").hidden = !state.feedback

    if (changed && stage !== "login") {
      requestAnimationFrame(() => {
        if (state.stage !== stage) return
        const target =
          stage === "access"
            ? $("passphrase")
            : $(`${stage === "verification" ? "challenge" : stage}-title`)
        target?.focus({ preventScroll: true })
      })
    }
  }

  function renderQr() {
    const qr = state.snapshot?.qr
    if (!qr?.dataUrl) return
    const img = $("qr-image")
    if (img.dataset.hash !== qr.hash) {
      img.src = qr.dataUrl
      img.dataset.hash = qr.hash || ""
    }
    const confirmed = state.snapshot?.state === "waiting-confirm"
    $("qr-status").textContent = confirmed
      ? "已扫码，请在手机 QQ 上确认登录"
      : "请使用手机 QQ 摄像头扫码登录"
  }

  function makeActionButton(label, actionText, { primary = false, until = 0 } = {}) {
    const button = document.createElement("button")
    button.type = "button"
    button.className = `button ${primary ? "button-primary" : "button-secondary"}`
    const remain = Math.max(0, Math.ceil((until - Date.now()) / 1000))
    button.textContent = remain > 0 ? `${label}（${remain}s）` : label
    button.disabled = state.inputBusy || state.cancelBusy || remain > 0
    button.dataset.action = actionText
    button.dataset.label = label
    button.dataset.until = String(until || 0)
    button.addEventListener("click", () => submitInput(actionText))
    return button
  }

  function renderChallenge() {
    const challenge = state.snapshot?.challenge
    const key = challenge
      ? `${challenge.id}:${challenge.kind}:${challenge.auto ? "auto" : "manual"}:${challenge.invalid ? "inv" : ""}`
      : ""
    const changed = key !== state.challengeKey
    if (changed) {
      state.challengeKey = key
      $("manual-captcha").open = false
      $("ticket").value = ""
      $("randstr").value = ""
      $("code-input").value = ""
    }
    if (!challenge) return

    $("challenge-warning").hidden = true
    $("challenge-qr-wrap").hidden = true
    $("uplink-box").hidden = true
    $("challenge-link-row").hidden = true
    $("automatic-note").hidden = true
    $("code-form").hidden = true
    $("manual-captcha").hidden = true
    const actionsEl = $("challenge-actions")
    actionsEl.innerHTML = ""
    actionsEl.hidden = true

    const setHeader = (type, title, desc) => {
      $("challenge-type").textContent = type
      $("challenge-title").textContent = title
      $("challenge-message").textContent = desc
    }

    switch (challenge.kind) {
      case "captcha": {
        setHeader(
          "滑块 / 点选验证",
          "请完成安全验证",
          challenge.auto
            ? "打开页面完成验证过后将自动获取 Ticket 并继续登录"
            : "请打开页面完成验证，再在下方手动填写 ticket 和 randstr 提交",
        )
        if (challenge.fallbackError) {
          $("challenge-warning").textContent = `自动获取 Ticket 失败（${challenge.fallbackError}），已切换为手动验证`
          $("challenge-warning").hidden = false
        }
        const url = safeLink(challenge.url)
        if (url) {
          $("challenge-link").href = url
          $("challenge-link-row").hidden = false
        }
        if (challenge.auto) {
          $("automatic-note-text").textContent = "等待验证完成，将自动获取结果并继续登录"
          $("automatic-note").hidden = false
        }
        $("manual-captcha").hidden = false
        if (!challenge.auto && changed) $("manual-captcha").open = true
        $("captcha-submit").disabled = state.inputBusy || state.cancelBusy
        $("captcha-submit").textContent = state.inputBusy ? "正在提交…" : "提交滑块验证"
        break
      }

      case "device_choice": {
        setHeader("设备验证", "选择验证方式", "QQ 要求完成新设备登录验证")
        actionsEl.append(
          makeActionButton("设备扫码", "设备", { primary: true }),
          makeActionButton("短信验证", "手机"),
        )
        actionsEl.hidden = false
        break
      }

      case "device": {
        setHeader(
          "新设备授权",
          "QQ 扫码授权",
          "（支持相册扫码 / 长按识别）",
        )
        if (challenge.qrDataUrl) {
          $("challenge-qr").src = challenge.qrDataUrl
          $("challenge-qr-wrap").hidden = false
        }
        $("automatic-note-text").textContent = "授权通过后将自动继续登录"
        $("automatic-note").hidden = false
        break
      }

      case "phone": {
        setHeader(
          "手机 QQ 验证",
          "扫码完成安全验证",
          "请用手机 QQ 扫描下方二维码并按页面提示完成验证，完成后点击下方按钮继续登录",
        )
        if (challenge.qrDataUrl) {
          $("challenge-qr").src = challenge.qrDataUrl
          $("challenge-qr-wrap").hidden = false
        }
        actionsEl.append(makeActionButton("已完成验证，继续登录", "继续", { primary: true }))
        if (challenge.device) actionsEl.append(makeActionButton("改用设备扫码确认", "设备"))
        actionsEl.hidden = false
        break
      }

      case "sms_request": {
        const phone = challenge.phoneNum ? ` ${challenge.phoneNum}` : ""
        setHeader("短信验证", "选择验证方式", `可使用绑定手机${phone}进行短信验证，或改用手机 QQ 验证`)
        if (challenge.receive)
          actionsEl.append(makeActionButton("获取短信验证码", "收短信", { primary: true }))
        if (challenge.uplink)
          actionsEl.append(makeActionButton("主动发送短信验证", "发短信", { primary: !challenge.receive }))
        actionsEl.append(makeActionButton("改用手机 QQ 验证", "手机"))
        actionsEl.hidden = false
        break
      }

      case "verify_uin": {
        setHeader("账号核对", "确认登录的 QQ 号", "QQ 要求再次核对本次登录的 QQ 号")
        $("code-label").textContent = "QQ 号"
        $("code-input").placeholder = "请输入本次登录的 QQ 号"
        $("code-input").maxLength = 10
        if (changed && state.snapshot?.uin) $("code-input").value = state.snapshot.uin
        $("code-submit").textContent = state.inputBusy ? "正在提交…" : "确认提交"
        $("code-submit").disabled = state.inputBusy || state.cancelBusy
        $("code-form").hidden = false
        actionsEl.append(makeActionButton("改用手机 QQ 验证", "手机"))
        actionsEl.hidden = false
        break
      }

      case "sms": {
        const phone = challenge.phoneNum ? ` ${challenge.phoneNum}` : ""
        setHeader("短信验证码", "输入 6 位验证码", `请输入绑定手机${phone}收到的 6 位短信验证码`)
        if (challenge.invalid) {
          $("challenge-warning").textContent = "短信验证码不正确，请核对后重新输入"
          $("challenge-warning").hidden = false
        }
        $("code-label").textContent = "6 位短信验证码"
        $("code-input").placeholder = "例如 012345"
        $("code-input").maxLength = 6
        $("code-submit").textContent = state.inputBusy ? "正在提交…" : "提交验证码"
        $("code-submit").disabled = state.inputBusy || state.cancelBusy
        $("code-form").hidden = false
        actionsEl.append(
          makeActionButton("重新发送验证码", "重发", { until: challenge.resendAt }),
          makeActionButton("改用手机 QQ 验证", "手机"),
        )
        actionsEl.hidden = false
        break
      }

      case "uplink_sms": {
        const phone = challenge.phoneNum ? ` ${challenge.phoneNum}` : ""
        if (challenge.invalidPayload) {
          setHeader("短信验证", "短信信息不完整", "当前无法获取完整短信内容，请改用手机 QQ 验证")
          actionsEl.append(makeActionButton("改用手机 QQ 验证", "手机", { primary: true }))
          actionsEl.hidden = false
          break
        }
        setHeader("主动发送短信", "用绑定手机发送短信", `请使用绑定手机${phone}发送以下短信，发送完成后点击确认`)
        $("uplink-to").textContent = challenge.sendTo || ""
        $("uplink-sms").textContent = challenge.sms || ""
        $("uplink-box").hidden = false
        actionsEl.append(
          makeActionButton("我已发送短信，检查结果", "已发送", {
            primary: true,
            until: challenge.retryAt,
          }),
          makeActionButton("改用手机 QQ 验证", "手机"),
        )
        actionsEl.hidden = false
        break
      }

      case "sms_issue": {
        setHeader(
          "短信验证异常",
          "暂未完成短信验证",
          `QQ 返回状态码 ${challenge.remoteCode || "未知"}，可稍后重试或改用手机 QQ 验证`,
        )
        if (challenge.canRetry) {
          actionsEl.append(
            makeActionButton("重试短信验证", "重试", { primary: true, until: challenge.retryAt }),
          )
        }
        actionsEl.append(makeActionButton("改用手机 QQ 验证", "手机", { primary: !challenge.canRetry }))
        actionsEl.hidden = false
        break
      }

      default: {
        setHeader(
          "安全验证",
          "请在管理台处理",
          "当前验证步骤暂不支持在网页直接完成，请在 Tong.Bot 管理台处理或取消后改用扫码登录",
        )
        break
      }
    }
  }

  function renderResult() {
    const result = state.invalid ? "expired" : state.snapshot?.state
    $("result-stage").dataset.result = result || "online"
    const copy = {
      online: ["✓", "登录成功", latestMessage() || "QQ 已登录，OneBot 会自动连接，现在可以关闭页面了"],
      failed: ["!", "登录未完成", latestMessage() || "本次登录失败，请重新尝试"],
      cancelled: ["−", "已取消登录", latestMessage() || "本次登录已取消，你可以随时重新开始"],
      expired: ["↻", state.invalid ? "登录会话已失效" : "登录已超时", "请重新发起扫码或密码登录"],
    }[result]
    if (!copy) return
    $("result-icon").textContent = copy[0]
    $("result-title").textContent = copy[1]
    $("result-message").textContent = copy[2]
    $("new-login").textContent = result === "online" ? "登录其他账号" : "重新登录"
  }

  function renderMessages() {
    const list = $("timeline")
    const messages = state.snapshot?.messages || []
    list.innerHTML = ""
    for (const item of messages) {
      const li = document.createElement("li")
      const time = document.createElement("time")
      time.textContent = item.at ? timeFormat.format(new Date(item.at)) : "--:--:--"
      const span = document.createElement("span")
      span.textContent = item.text || ""
      li.append(time, span)
      list.append(li)
    }
  }

  function applySnapshot(snapshot, session = state.session) {
    if (session && state.session !== session) return
    state.snapshot = snapshot
    if (snapshot?.uin && state.session) {
      state.session.uin = snapshot.uin
      saveSession()
    }
    if (TERMINAL.has(snapshot?.state)) {
      stopStream()
      clearSession()
    }
    render()
  }

  async function checkHealth() {
    state.healthBusy = true
    render()
    try {
      const data = await request("/api/health")
      state.requiresAccessToken = Boolean(data.requiresAccessToken)
      if (data.defaultProtocol && ["Linux", "Mac"].includes(data.defaultProtocol)) {
        state.defaultProtocol = data.defaultProtocol
        $("qr-protocol").value = data.defaultProtocol
        $("password-protocol").value = data.defaultProtocol
      }
      state.serviceMessage = data.ready ? "" : "Tong 适配器尚未就绪或已禁用，请先检查配置"
    } catch (err) {
      state.serviceMessage = err.message
    } finally {
      state.healthBusy = false
      render()
    }
  }

  async function createLogin(token = "") {
    if (!state.pending || state.creating) return
    state.creating = true
    errorAt("qr-error", "")
    errorAt("password-error", "")
    errorAt("access-error", "")
    render()
    const body = state.pending
    try {
      const data = await request("/api/sessions", { method: "POST", body, token })
      if (!/^[a-f0-9]{32}$/.test(data.id) || !/^[\w-]{32,256}$/.test(data.sessionToken))
        throw new ApiError("登录服务未返回有效会话，请稍后重试")
      state.session = {
        apiBase: state.apiBase,
        id: data.id,
        secret: data.sessionToken,
        uin: text(data.uin || body.uin),
        mode: body.mode,
      }
      state.pending = null
      state.access = false
      state.invalid = false
      state.snapshot = null
      state.creating = false
      state.connection = "connecting"
      $("password").value = ""
      $("passphrase").value = ""
      saveSession()
      applySnapshot(data)
      openStream()
    } catch (err) {
      if (err.status === 401) {
        const retry = state.access
        state.access = true
        state.creating = false
        render()
        if (retry) errorAt("access-error", err.message)
        $("passphrase").focus()
        return
      }
      state.access = false
      state.pending = null
      state.creating = false
      render()
      errorAt(body.mode === "password" ? "password-error" : "qr-error", err.message)
    } finally {
      state.creating = false
      render()
    }
  }

  function submitQr(event) {
    event.preventDefault()
    if (state.creating || state.session) return
    const protocol = $("qr-protocol").value
    const target = $("qr-target").value.trim()
    state.pending = { mode: "qr", protocol, ...(target ? { target } : {}) }
    if (state.requiresAccessToken) {
      state.access = true
      render()
      $("passphrase").focus()
      return
    }
    createLogin()
  }

  function submitPassword(event) {
    event.preventDefault()
    if (state.creating || state.session) return
    const uin = $("uin").value.trim()
    const password = $("password").value
    const protocol = $("password-protocol").value
    if (!/^[1-9][0-9]{3,9}$/.test(uin)) {
      errorAt("password-error", "请输入 4～10 位有效 QQ 号")
      return $("uin").focus()
    }
    if (!password || password.includes("\0") || new TextEncoder().encode(password).length > 256) {
      errorAt("password-error", "请输入 1～256 字节的 QQ 密码")
      return $("password").focus()
    }
    state.pending = { mode: "password", protocol, uin, password }
    if (state.requiresAccessToken) {
      state.access = true
      render()
      $("passphrase").focus()
      return
    }
    createLogin()
  }

  function submitAccess(event) {
    event.preventDefault()
    const token = $("passphrase").value.trim()
    if (!/^[\x21-\x7e]{1,256}$/.test(token)) return errorAt("access-error", "请输入有效的访问口令")
    createLogin(token)
  }

  async function submitInput(value) {
    if (!state.session || finished() || state.inputBusy || state.cancelBusy) return
    const trimmed = String(value || "").trim()
    if (!trimmed) return setFeedback("请输入有效的验证内容")
    state.inputBusy = true
    setFeedback("")
    render()
    try {
      const data = await request(sessionPath("/input"), {
        method: "POST",
        body: { text: trimmed },
        token: state.session.secret,
      })
      applySnapshot(data)
    } catch (err) {
      if (err.status === 401 || err.status === 404) return invalidate()
      setFeedback(err.message)
    } finally {
      state.inputBusy = false
      render()
    }
  }

  async function cancelSession(restart = false) {
    if (!state.session || finished() || state.cancelBusy) return
    const session = state.session
    state.cancelBusy = true
    setFeedback("")
    render()
    try {
      const data = await request(sessionPath(), {
        method: "DELETE",
        token: state.session.secret,
      })
      if (session !== state.session) return
      if (restart && data.state === "cancelled") resetToLogin()
      else applySnapshot(data)
    } catch (err) {
      if (session !== state.session) return
      if (err.status === 401 || err.status === 404) return invalidate()
      setFeedback(err.message)
    } finally {
      state.cancelBusy = false
      render()
    }
  }

  async function refreshSession() {
    if (!state.session || finished() || state.refreshBusy) return
    state.refreshBusy = true
    render()
    try {
      const data = await request(sessionPath(), { token: state.session.secret })
      applySnapshot(data)
      if (!finished() && !state.stream) openStream()
    } catch (err) {
      if (err.status === 401 || err.status === 404) invalidate()
      else setFeedback(err.message)
    } finally {
      state.refreshBusy = false
      render()
    }
  }

  function clearReconnect() {
    clearTimeout(state.reconnect)
    state.reconnect = null
  }

  function stopStream() {
    clearReconnect()
    const stream = state.stream
    state.stream = null
    if (stream) {
      stream.intentional = true
      clearTimeout(stream.watchdog)
      stream.controller.abort()
    }
  }

  function invalidate() {
    state.invalid = true
    state.connection = "idle"
    clearSession()
    stopStream()
    render()
  }

  function scheduleReconnect() {
    if (!state.session || finished()) return
    state.connection = navigator.onLine === false ? "offline" : "retrying"
    render()
    if (state.reconnect) return
    state.reconnect = setTimeout(() => {
      state.reconnect = null
      if (navigator.onLine === false) scheduleReconnect()
      else openStream()
    }, 2000)
  }

  function processFrame(frame, session) {
    let event = ""
    const data = []
    for (const line of frame.split(/\r?\n/)) {
      if (line.startsWith("event:")) event = line.slice(6).trim()
      if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""))
    }
    if (event === "snapshot" && data.length) {
      try {
        applySnapshot(JSON.parse(data.join("\n")), session)
      } catch {
        // 忽略损坏帧
      }
    }
  }

  async function openStream() {
    if (!state.session || finished() || state.stream) return
    clearReconnect()
    const session = state.session
    const controller = new AbortController()
    const stream = { controller, intentional: false, watchdog: null }
    const armWatchdog = () => {
      clearTimeout(stream.watchdog)
      stream.watchdog = setTimeout(() => controller.abort(), 40000)
    }
    state.stream = stream
    armWatchdog()
    try {
      const response = await fetch(`${state.apiBase}${sessionPath("/events")}`, {
        headers: {
          Accept: "text/event-stream",
          Authorization: `Bearer ${session.secret}`,
        },
        cache: "no-store",
        signal: controller.signal,
      })
      if (response.status === 401 || response.status === 404) return invalidate()
      if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`)
      state.connection = "open"
      render()
      const reader = response.body.getReader()
      const decoder = new TextDecoder()
      let buffer = ""
      while (true) {
        const { value, done } = await reader.read()
        if (done) break
        armWatchdog()
        buffer += decoder.decode(value, { stream: true })
        let split
        while ((split = buffer.search(/\r?\n\r?\n/)) >= 0) {
          const frame = buffer.slice(0, split)
          buffer = buffer.slice(split + (buffer[split] === "\r" ? 4 : 2))
          if (frame.trim()) processFrame(frame, session)
        }
      }
    } catch {
      // 网络断开后走重连
    } finally {
      clearTimeout(stream.watchdog)
      if (state.stream === stream) state.stream = null
      if (!stream.intentional && state.session === session && !finished()) scheduleReconnect()
    }
  }

  function resetToLogin() {
    stopStream()
    clearSession()
    state.session = null
    state.snapshot = null
    state.pending = null
    state.access = false
    state.invalid = false
    state.connection = "idle"
    state.challengeKey = ""
    setFeedback("")
    render()
  }

  function tickCountdowns() {
    if (state.stage !== "verification") return
    const buttons = $("challenge-actions").querySelectorAll("button[data-until]")
    for (const button of buttons) {
      const until = Number(button.dataset.until || 0)
      if (!until) continue
      const remain = Math.max(0, Math.ceil((until - Date.now()) / 1000))
      const base = button.dataset.label || ""
      button.textContent = remain > 0 ? `${base}（${remain}s）` : base
      button.disabled = state.inputBusy || state.cancelBusy || remain > 0
    }
  }

  function bindEvents() {
    $("tab-qr").addEventListener("click", () => setMode("qr"))
    $("tab-password").addEventListener("click", () => setMode("password"))
    $("qr-form").addEventListener("submit", submitQr)
    $("password-form").addEventListener("submit", submitPassword)
    $("access-form").addEventListener("submit", submitAccess)
    $("back-to-login").addEventListener("click", () => {
      state.access = false
      state.pending = null
      errorAt("access-error", "")
      render()
    })
    $("toggle-password").addEventListener("click", () => {
      const input = $("password")
      const show = input.type === "password"
      input.type = show ? "text" : "password"
      $("toggle-password").textContent = show ? "隐藏" : "显示"
      $("toggle-password").setAttribute("aria-pressed", String(show))
      $("toggle-password").setAttribute("aria-label", show ? "隐藏密码" : "显示密码")
    })
    $("retry-service").addEventListener("click", () => checkHealth())
    $("restart-session").addEventListener("click", () => cancelSession(true))
    $("cancel-session").addEventListener("click", () => cancelSession())
    $("refresh-session").addEventListener("click", () => refreshSession())
    $("new-login").addEventListener("click", () => resetToLogin())
    $("copy-link").addEventListener("click", () => copyText($("challenge-link").href, "已复制验证链接"))
    $("copy-uplink-to").addEventListener("click", () => copyText($("uplink-to").textContent, "已复制收件号码"))
    $("copy-uplink-sms").addEventListener("click", () => copyText($("uplink-sms").textContent, "已复制短信内容"))

    $("code-form").addEventListener("submit", event => {
      event.preventDefault()
      submitInput($("code-input").value)
    })

    $("captcha-form").addEventListener("submit", event => {
      event.preventDefault()
      const ticket = $("ticket").value.trim()
      const randstr = $("randstr").value.trim()
      if (!ticket) return setFeedback("请填写 ticket（或完整 JSON）")
      if (ticket.startsWith("{")) return submitInput(ticket)
      if (!randstr) return setFeedback("请同时填写 randstr")
      submitInput(`${ticket} ${randstr}`)
    })

    window.addEventListener("online", () => {
      if (state.session && !finished() && !state.stream) openStream()
    })
    window.addEventListener("offline", () => {
      if (state.session && !finished()) {
        state.connection = "offline"
        render()
      }
    })
  }

  function init() {
    try {
      const configured = window.TONG_WEB_LOGIN_CONFIG?.apiBase || ""
      state.apiBase = normalizeBase(configured)
    } catch (err) {
      state.serviceMessage = err.message
    }
    bindEvents()
    setMode("qr")
    setInterval(tickCountdowns, 1000)

    if (state.apiBase) {
      const restored = loadSession()
      if (restored) {
        state.session = restored
        render()
        openStream()
      }
      checkHealth()
    } else {
      render()
    }
  }

  init()
})()
