/* 示波表面板前端：零依赖原生 JS + SVG。
   所有数据来自 /api/*；轮询只刷新状态面板，导出表单在用户操作时才重绘，避免丢焦点。 */

const $ = sel => document.querySelector(sel)
const esc = value => String(value ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]))

const ui = {
  state: null,
  frameVersion: null,
  selectedMark: null,
  claim: null,
  plan: null,
  busy: false,
}

const tooltip = $('#tooltip')
function showTooltip(html, x, y) {
  tooltip.hidden = false
  tooltip.innerHTML = html
  const rect = tooltip.getBoundingClientRect()
  tooltip.style.left = `${Math.min(window.innerWidth - rect.width - 12, x + 14)}px`
  tooltip.style.top = `${Math.min(window.innerHeight - rect.height - 12, y + 14)}px`
}
function hideTooltip() { tooltip.hidden = true }

let toastTimer = null
function toast(message, kind = 'ok') {
  const el = $('#toast')
  el.textContent = message
  el.className = `toast show ${kind}`
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => { el.className = 'toast' }, 3600)
}

async function api(path, options = {}) {
  const res = await fetch(path, {
    headers: { 'content-type': 'application/json' },
    ...options,
    body: options.body ? JSON.stringify(options.body) : undefined,
  })
  const data = await res.json().catch(() => ({ ok: false, error: 'bad-json' }))
  if (!res.ok || data.ok === false) {
    const error = new Error(data.message ?? data.error ?? `HTTP ${res.status}`)
    error.status = res.status
    error.data = data
    throw error
  }
  return data
}

// ---------- 状态与统计条 ----------

function renderStat() {
  const s = ui.state
  const regs = s.regs ?? {}
  const halves = s.pool?.halves ?? []
  const stat = [
    { label: '板卡 / 时钟', value: `boot ${s.boot} · tick ${s.tick}` },
    { label: '描述符寄存器', value: `h${regs.half} g${regs.generation} rem${regs.remaining} f${regs.frame} trg${regs.trigger}`, small: true },
    ...halves.map(h => ({
      label: `DMA 半区 ${h.index} @RAM${h.start}`,
      value: `gen${h.generation} 完成${h.completed}/${h.capacity}${h.exclusiveLease ? ' · 独占' : h.pins.length ? ` · 钉${h.pins.length}` : ' · 空闲'}`,
      small: true,
    })),
    { label: '帧 / 注记 / 回执 / 缺口', value: `${s.frames.length} 帧 · ${s.marks.length} 注记 · ${s.receipts.length} 回执 · ${s.gaps.length} 缺口`, small: true },
  ]
  $('#statStrip').innerHTML = stat.map(c => `
    <div class="stat">
      <div class="label">${esc(c.label)}</div>
      <div class="value ${c.small ? 'small' : ''}" title="${esc(c.value)}">${esc(c.value)}</div>
    </div>`).join('')
  const conn = $('#connStatus')
  conn.textContent = `● 已连接板卡 · 当前帧 ${s.currentFrameVersion}`
  conn.className = 'conn ok'
}

// ---------- 帧选择与抽取波形 ----------

function currentFrame() {
  const frames = ui.state.frames
  return frames.find(f => f.version === ui.frameVersion) ?? frames[frames.length - 1] ?? null
}

function renderFramePicker() {
  const frames = ui.state.frames
  if (!frames.length) { $('#framePicker').innerHTML = ''; return }
  if (ui.frameVersion == null || !frames.some(f => f.version === ui.frameVersion)) {
    ui.frameVersion = ui.state.currentFrameVersion ?? frames.at(-1).version
  }
  $('#framePicker').innerHTML = frames.map(f => `
    <button class="frame-tab ${f.version === ui.frameVersion ? 'active' : ''}" data-frame="${f.version}" type="button">
      帧 ${f.version} · [${f.window[0]},${f.window[1]})
    </button>`).join('')
}

const CHART = { w: 780, h: 260, l: 46, r: 18, t: 20, b: 52 }
function plotGeom(frame) {
  const { w, h, l, r, t, b } = CHART
  const pw = w - l - r
  const ph = h - t - b
  const [ws, we] = frame.window
  const x = i => l + ((i - ws) / (we - ws)) * pw
  const y = code => t + ph - (code / 255) * ph
  return { w, h, l, r, t, b, pw, ph, x, y }
}

function renderFrameChart() {
  const frame = currentFrame()
  const wrap = $('#frameChart')
  if (!frame) { wrap.innerHTML = '<p class="empty">暂无帧。点击“新触发”或运行班次脚本。</p>'; return }
  const g = plotGeom(frame)
  const grid = [0, 64, 128, 192, 255].map(code => `
    <line x1="${g.l}" x2="${g.w - g.r}" y1="${g.y(code)}" y2="${g.y(code)}" stroke="var(--grid)" stroke-width="1"/>
    <text x="${g.l - 8}" y="${g.y(code) + 4}" text-anchor="end" font-size="10" fill="var(--ink-muted)" font-family="var(--mono)">${code}</text>
  `).join('')

  const bucketShapes = frame.buckets.map(b => {
    const cx = g.x((b.rawRange[0] + b.rawRange[1] + 1) / 2)
    const x0 = g.x(b.rawRange[0])
    const x1 = g.x(b.rawRange[1] + 1)
    return `
      <rect x="${x0}" y="${g.t}" width="${Math.max(1, x1 - x0)}" height="${g.ph}" fill="${b.index % 2 ? 'rgba(255,255,255,0.015)' : 'rgba(255,255,255,0.035)'}"/>
      <line x1="${cx}" x2="${cx}" y1="${g.y(b.max)}" y2="${g.y(b.min)}" stroke="var(--series-1)" stroke-width="2" opacity="0.4"/>
      <circle cx="${cx}" cy="${g.y(b.peak)}" r="2.6" fill="var(--series-1)"/>
      <text x="${cx}" y="${g.h - 30}" text-anchor="middle" font-size="10" fill="var(--ink-muted)" font-family="var(--mono)">[${b.rawRange[0]},${b.rawRange[1]}]</text>
    `
  }).join('')

  const avgPath = frame.buckets.map((b, i) => {
    const cx = g.x((b.rawRange[0] + b.rawRange[1] + 1) / 2)
    return `${i === 0 ? 'M' : 'L'}${cx.toFixed(1)},${g.y(b.avg).toFixed(1)}`
  }).join(' ')

  let triggerMark = ''
  if (frame.trigger?.inWindow) {
    const tx = g.x(frame.trigger.index)
    triggerMark = `
      <line x1="${tx}" x2="${tx}" y1="${g.t - 4}" y2="${g.t + g.ph}" stroke="var(--warning)" stroke-width="1.6" stroke-dasharray="5 4"/>
      <text x="${tx + 5}" y="${g.t + 10}" font-size="11" fill="var(--warning)" font-family="var(--mono)">触发 ${frame.trigger.index} · ${(frame.trigger.relative * 100).toFixed(1)}%</text>`
  }

  wrap.innerHTML = `<svg viewBox="0 0 ${g.w} ${g.h}" role="img" aria-label="帧 ${frame.version} 抽取波形">
    ${grid}
    <line x1="${g.l}" x2="${g.w - g.r}" y1="${g.y(0)}" y2="${g.y(0)}" stroke="var(--axis)" stroke-width="1.2"/>
    ${bucketShapes}
    <path d="${avgPath}" fill="none" stroke="var(--series-1)" stroke-width="2.4" stroke-linejoin="round" stroke-linecap="round"/>
    ${triggerMark}
    <text x="${g.l}" y="${g.h - 8}" font-size="11" fill="var(--ink-secondary)">原样点索引窗口 [${frame.window[0]}, ${frame.window[1]}) · 量程 ${frame.range} A 满幅 · 每桶为 8 点抽取（min/max/avg/peak）</text>
    <rect id="frameHover" x="${g.l}" y="${g.t}" width="${g.pw}" height="${g.ph}" fill="transparent"/>
  </svg>`

  $('#frameLegend').innerHTML = `
    <span class="legend-item"><span class="legend-swatch" style="background:var(--series-1)"></span>抽取均值轨迹</span>
    <span class="legend-item"><span class="legend-swatch fill" style="background:rgba(57,135,229,.4)"></span>桶内 min–max</span>
    <span class="legend-item"><span class="legend-swatch" style="background:var(--warning);height:2px;border-top:2px dashed var(--warning)"></span>相对触发位置</span>
    <span class="legend-item">悬停桶查看统计；点击下方像素网格可标注</span>`

  const svg = wrap.querySelector('svg')
  const hover = wrap.querySelector('#frameHover')
  hover.addEventListener('mousemove', ev => {
    const rect = svg.getBoundingClientRect()
    const px = (ev.clientX - rect.left) / rect.width * g.w
    const rawIndex = frame.window[0] + ((px - g.l) / g.pw) * (frame.window[1] - frame.window[0])
    const bucket = frame.buckets.find(b => rawIndex >= b.rawRange[0] && rawIndex <= b.rawRange[1])
    if (!bucket) { hideTooltip(); return }
    showTooltip(`桶 #${bucket.index} 原始范围 [${bucket.rawRange[0]},${bucket.rawRange[1]}]\nmin ${bucket.min} · max ${bucket.max} · avg ${bucket.avg} · peak ${bucket.peak}（${bucket.count} 点）`, ev.clientX, ev.clientY)
  })
  hover.addEventListener('mouseleave', hideTooltip)
}

// ---------- 触摸像素网格 ----------

function renderTouchGrid() {
  const frame = currentFrame()
  const wrap = $('#touchGrid')
  if (!frame) { wrap.innerHTML = ''; return }
  const Wp = frame.touchMapping.pixelWidth
  const B = frame.buckets.length
  const selectedCandidates = new Set()
  if (ui.claim && ui.claim.scanVersion.boundFrame === frame.version) {
    for (const range of ui.claim.scanVersion.candidateRanges) {
      const b = frame.buckets.find(b => b.rawRange[0] === range[0] && b.rawRange[1] === range[1])
      if (b) selectedCandidates.add(b.index)
    }
  }
  const gx = p => 30 + (p / Wp) * 720
  const buckets = frame.buckets.map((b, i) => {
    const lo = (i * Wp) / B
    const hi = ((i + 1) * Wp) / B
    const x0 = gx(lo), x1 = gx(hi)
    const active = selectedCandidates.has(b.index)
    return `
      <rect x="${x0}" y="26" width="${Math.max(2, x1 - x0)}" height="40" rx="4"
        fill="${active ? 'rgba(25,158,112,.28)' : 'var(--surface-2)'}"
        stroke="${active ? 'var(--candidate)' : 'var(--axis)'}" stroke-width="${active ? 2 : 1}"/>
      <text x="${(x0 + x1) / 2}" y="51" text-anchor="middle" font-size="11" fill="${active ? '#7fe0c0' : 'var(--ink-secondary)'}" font-family="var(--mono)">[${b.rawRange[0]},${b.rawRange[1]}]</text>`
  }).join('')
  const pixels = Array.from({ length: Wp + 1 }, (_, p) => `
    <g class="touch-pixel" data-pixel="${p}">
      <circle cx="${gx(p)}" cy="92" r="15" fill="transparent"/>
      <circle cx="${gx(p)}" cy="92" r="6.5" fill="var(--surface-1)" stroke="var(--ink-secondary)" stroke-width="1.6"/>
      <text x="${gx(p)}" y="116" text-anchor="middle" font-size="11" fill="var(--ink-muted)" font-family="var(--mono)">${p}</text>
    </g>`).join('')
  wrap.innerHTML = `<svg viewBox="0 0 780 126" role="img" aria-label="触摸像素网格，点击像素创建注记">
    <text x="30" y="16" font-size="11" fill="var(--ink-muted)">帧 ${frame.version} 像素坐标 0..${Wp}（边界像素同时属于相邻桶 → 保存候选）</text>
    ${buckets}${pixels}
  </svg>`
  wrap.querySelectorAll('.touch-pixel').forEach(node => {
    node.addEventListener('click', () => createMarkAt(frame.version, Number(node.dataset.pixel)))
  })
}

// ---------- RAM 原始存储条 ----------

function renderRamChart() {
  const wrap = $('#ramChart')
  const ram = ui.state.ram
  if (!Array.isArray(ram)) { wrap.innerHTML = '<p class="empty">板卡 RAM 暂不可读。</p>'; return }
  const w = 780, h = 200, l = 46, r = 18, t = 16, b = 34
  const pw = w - l - r, ph = h - t - b
  const x = i => l + (i / (ram.length - 1)) * pw
  const y = code => t + ph - (code / 255) * ph
  const line = ram.map((v, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(' ')

  const overlays = []
  if (ui.claim) {
    for (const r of ui.claim.scanVersion.authoritativeRanges) {
      overlays.push(`<rect x="${x(r[0])}" y="${t}" width="${Math.max(2, x(r[1]) - x(r[0]) + pw / (ram.length - 1))}" height="${ph}" fill="rgba(213,81,129,.16)" stroke="var(--mark)" stroke-width="1.5"/>`)
    }
    for (const rc of ui.claim.exportReceipts) {
      for (const d of rc.deliveries) {
        overlays.push(`<rect x="${x(d.offset)}" y="${t}" width="${Math.max(2, x(d.offset + d.length - 1) - x(d.offset) + pw / (ram.length - 1))}" height="${ph}" fill="none" stroke="var(--candidate)" stroke-width="1.4" stroke-dasharray="4 3"/>`)
      }
    }
  }
  const halfLine = `<line x1="${x(64)}" x2="${x(64)}" y1="${t - 2}" y2="${t + ph}" stroke="var(--axis)" stroke-width="1.4"/>
    <text x="${x(32)}" y="${h - 12}" text-anchor="middle" font-size="11" fill="var(--ink-muted)" font-family="var(--mono)">半区0 RAM[0,64)</text>
    <text x="${x(96)}" y="${h - 12}" text-anchor="middle" font-size="11" fill="var(--ink-muted)" font-family="var(--mono)">半区1 RAM[64,128)</text>`

  wrap.innerHTML = `<svg viewBox="0 0 ${w} ${h}" role="img" aria-label="板卡 RAM 原始样点">
    ${[0, 128, 255].map(code => `<line x1="${l}" x2="${w - r}" y1="${y(code)}" y2="${y(code)}" stroke="var(--grid)"/><text x="${l - 8}" y="${y(code) + 4}" text-anchor="end" font-size="10" fill="var(--ink-muted)" font-family="var(--mono)">${code}</text>`).join('')}
    ${overlays.join('')}
    <path d="${line}" fill="none" stroke="var(--series-1)" stroke-width="1.8" stroke-linejoin="round"/>
    ${halfLine}
    <rect id="ramHover" x="${l}" y="${t}" width="${pw}" height="${ph}" fill="transparent"/>
  </svg>`
  const svg = wrap.querySelector('svg')
  const hover = wrap.querySelector('#ramHover')
  hover.addEventListener('mousemove', ev => {
    const rect = svg.getBoundingClientRect()
    const px = (ev.clientX - rect.left) / rect.width * w
    const idx = Math.round(((px - l) / pw) * (ram.length - 1))
    if (idx < 0 || idx >= ram.length) { hideTooltip(); return }
    showTooltip(`RAM 样点 index=${idx}（半区 ${idx < 64 ? 0 : 1}）\n电流码 ${ram[idx]} · ≈ ${(ram[idx] / 255 * (ui.state.contract.display?.range ?? 2)).toFixed(2)} A（按量程满幅换算）`, ev.clientX, ev.clientY)
  })
  hover.addEventListener('mouseleave', hideTooltip)
}

// ---------- 注记列表 ----------

function renderMarks() {
  const list = $('#marksList')
  const marks = ui.state.marks
  if (!marks.length) { list.innerHTML = '<p class="empty">暂无注记。在下方触摸网格点击像素，或运行班次脚本。</p>'; return }
  list.innerHTML = marks.slice().reverse().map(m => `
    <button class="mark-item ${ui.selectedMark === m.sequence ? 'active' : ''}" data-mark="${m.sequence}" type="button">
      <span class="row1"><strong>标记 #${m.sequence}</strong><span>帧 ${m.frameVersion} · t=${m.at}</span></span>
      <span class="ranges">权威范围 ${m.sourceRanges.map(r => `[${r[0]},${r[1]}]`).join(' ')}</span>
      <span class="meta">${m.id}</span>
    </button>`).join('')
  list.querySelectorAll('.mark-item').forEach(btn => {
    btn.addEventListener('click', () => selectMark(Number(btn.dataset.mark)))
  })
}

// ---------- 领取答案 ----------

function badge(kind, text, icon = '') {
  return `<span class="badge ${kind}">${icon ? `${icon} ` : ''}${esc(text)}</span>`
}

function renderClaim() {
  const panel = $('#claimPanel')
  const c = ui.claim
  if (!c) { panel.innerHTML = '<p class="empty">选择左侧一笔注记，查看三源证据拼出的具体范围。</p>'; return }
  const recheck = c.reconciliation.recheck
  const regRows = Object.entries(c.descriptorEvidence?.regs ?? {}).map(([k, v]) => `<tr><td>${esc(k)}</td><td class="mono">${esc(v)}</td></tr>`).join('')
  const receiptRows = c.exportReceipts.length ? c.exportReceipts.map(r => `
    <tr>
      <td class="mono">${esc(r.id)}</td>
      <td>${esc(r.strategy)}${r.leaseHeld ? ' <span class="badge warn">租约持有</span>' : ''}</td>
      <td class="mono">${r.totalBytes}B</td>
      <td class="mono">${r.deliveries.map(d => `[${d.offset},${d.span[1]})`).join(' ')}</td>
    </tr>`).join('') : '<tr><td colspan="4" class="empty">暂无导出回执</td></tr>'
  const gapRows = c.gaps.length ? c.gaps.map(g => `
    <div class="gap-item ${g.status === 'open' ? '' : g.status === 'blocked' ? 'blocked' : 'closed'}">
      <div class="ghead"><span>${esc(g.id)} · ${esc(g.channel)}/${esc(g.kind)}</span>
        ${g.status === 'open' ? badge('warn', '缺段未闭合', '⚠') : g.status === 'blocked' ? badge('bad', '阻断', '✕') : badge('good', esc(g.status), '✓')}</div>
      <div class="gdesc">${esc(g.description)}${g.range ? ` · 区间 <b class="mono">[${g.range[0]},${g.range[1]})</b>` : ''}</div>
    </div>`).join('') : '<p class="empty">无缺段台账记录。</p>'

  panel.innerHTML = `
    <div class="claim-section">
      <h4>结论</h4>
      <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-bottom:8px">
        ${recheck.match ? badge('good', `重查通过 ${recheck.checked} 个钉选区间`, '✓') : badge('bad', '重查不一致', '✕')}
        ${badge('mark', `标记 #${c.sequence}`)}
        ${badge('info', `扫描帧 ${c.scanVersion.boundFrame}`)}
      </div>
      <dl class="kv">
        <dt>候选原始桶</dt><dd>${c.scanVersion.candidateRanges.map(r => `[${r[0]},${r[1]}]`).join(' ')}</dd>
        <dt>权威领取范围</dt><dd>${c.scanVersion.authoritativeRanges.map(r => `[${r[0]},${r[1]}]（闭区间）`).join(' ')}</dd>
        <dt>触摸像素/映射坐标</dt><dd>pixel=${c.scanVersion.touchPixel} → raw ${c.scanVersion.mappedRawCoordinate}</dd>
        <dt>量程 / 触发</dt><dd>range=${c.scanVersion.frame.range} A；trigger=${c.scanVersion.frame.trigger?.index ?? '-'}（relative=${c.scanVersion.frame.trigger?.relative ?? '-'}）</dd>
      </dl>
    </div>
    <div class="claim-section">
      <h4>① 屏扫描版本证据</h4>
      <table class="data"><tbody>
        <tr><td>绑定帧</td><td class="mono">${c.scanVersion.boundFrame}（触摸报告自带 frame）</td></tr>
        ${c.scanVersion.evidence.screenTelemetry.map(e => `<tr><td>t=${e.at} 屏来件</td><td class="mono">actual=${e.fields?.actual ?? '-'} requested=${e.fields?.requested ?? '-'}</td></tr>`).join('')}
        ${c.scanVersion.screenTimeline.filter(e => !c.scanVersion.evidence.screenTelemetry.some(t => t.at === e.at)).map(e => `<tr><td>t=${e.at} 屏来件</td><td class="mono">actual=${e.fields?.actual ?? '-'} requested=${e.fields?.requested ?? '-'}</td></tr>`).join('')}
      </tbody></table>
    </div>
    <div class="claim-section">
      <h4>② 真正读到的描述符（标记办理时回读）</h4>
      <table class="data"><thead><tr><th>寄存器</th><th>回读值</th></tr></thead><tbody>${regRows}</tbody></table>
      <dl class="kv" style="margin-top:6px">
        <dt>归一化视图</dt><dd>dialect=${c.descriptorAtMark.dialect} gen=${c.descriptorAtMark.generation} half=${c.descriptorAtMark.halfIndex} start=${c.descriptorAtMark.start} remaining=${c.descriptorAtMark.remaining} completed=${JSON.stringify(c.descriptorAtMark.completed)}</dd>
        <dt>板卡</dt><dd>boot=${c.descriptorEvidence?.boot} tick=${c.descriptorEvidence?.tick}</dd>
      </dl>
    </div>
    <div class="claim-section">
      <h4>③ 导出回执</h4>
      <table class="data"><thead><tr><th>回执</th><th>策略</th><th>字节</th><th>实际区间</th></tr></thead><tbody>${receiptRows}</tbody></table>
      ${c.exportReceipts.some(r => r.leaseHeld) ? `<button class="btn btn-small" id="btnRelease" type="button" style="margin-top:8px">释放整块租约</button>` : ''}
    </div>
    <div class="claim-section">
      <h4>缺段与同意</h4>
      <div class="gap-list" style="max-height:none">${gapRows}</div>
    </div>
    <div class="claim-section">
      <h4>领取时板卡现状（证明复用不覆盖来源）</h4>
      <dl class="kv">
        <dt>当前寄存器</dt><dd class="mono">${Object.entries(c.currentBoard.regs ?? {}).map(([k, v]) => `${k}=${v}`).join(' ')}</dd>
        <dt>不可变来源</dt><dd>${c.reconciliation.immutableSource.pinnedSamples.map(p => `[${p.rawRange[0]},${p.rawRange[1]}] ${p.bytesLength}B ${p.sha256.slice(0, 12)}…`).join('<br>')}</dd>
      </dl>
    </div>`
  const releaseBtn = $('#btnRelease')
  if (releaseBtn) releaseBtn.addEventListener('click', releaseHeldReceipts)
}

// ---------- 导出办理面板 ----------

function renderExport() {
  const panel = $('#exportPanel')
  if (ui.selectedMark == null || !ui.claim) { panel.innerHTML = '<p class="empty">先选择一笔标记。</p>'; return }
  const c = ui.claim
  const hasWholeHeld = c.exportReceipts.some(r => r.leaseHeld)
  panel.innerHTML = `
    <div class="export-controls">
      <div class="field"><label for="radius">半径 radius（样点）</label><input id="radius" type="number" min="0" max="128" value="10"/></div>
      <div class="field"><label for="strategy">锁法</label>
        <select id="strategy">
          <option value="subrange">subrange · 只锁子范围（保连续读取）</option>
          <option value="whole">whole · 整块移交（下一帧或缺口）</option>
        </select>
      </div>
      <button class="btn" id="btnPlan" type="button">生成缺段说明</button>
      <button class="btn btn-primary" id="btnTake" type="button">同意并执行导出</button>
    </div>
    <div class="checks" style="margin-top:8px">
      <label><input type="checkbox" id="consentSubset" checked/> 导出端同意子集：接受未锁定高分辨前史缺失（acceptSubset）</label>
      <label><input type="checkbox" id="consentGap" checked/> 实时侧同意缺段：整块独占期间下一帧允许缺口（acceptGap）</label>
    </div>
    <div id="planArea" style="margin-top:10px"></div>
    ${hasWholeHeld ? '<p class="empty" style="margin-top:8px">存在持有中的整块租约，可在“领取答案”中释放。</p>' : ''}`
  $('#btnPlan').addEventListener('click', buildPlan)
  $('#btnTake').addEventListener('click', executeTake)
  renderPlan()
}

function renderPlan() {
  const area = $('#planArea')
  if (!area) return
  const plan = ui.plan
  if (!plan) { area.innerHTML = ''; return }
  const card = (key, p) => `
    <div class="plan-card" id="plan-${key}">
      <h5>${esc(p.title)} <span class="badge info">${esc(p.consentKey)}</span></h5>
      <p>锁定：${p.lock.mode} @半区${p.lock.halfIndex} · 出货 ${p.deliveries.map(d => `[${d.span[0]},${d.span[1]}) ${d.length}B`).join('')}（共 ${p.lockedBytes}B；契约窗口上限 ${plan.budget}B，${plan.withinWindowBudget ? '符合' : '超限'}）</p>
      ${p.exporterTradeoff ? `<div class="tradeoff"><span class="badge warn">导出代价</span> ${esc(p.exporterTradeoff.description)}</div>` : ''}
      ${p.continuousImpact.liveGap ? `<div class="tradeoff"><span class="badge warn">实时代价</span> ${esc(p.continuousImpact.liveGap.description)}</div>` : '<div class="tradeoff"><span class="badge good">实时影响</span> 不阻断轮换，保持部分连续读取。</div>'}
    </div>`
  area.innerHTML = `<div class="plan-grid">${card('subrange', plan.plans.subrange)}${card('whole', plan.plans.whole)}</div>
    <p class="empty" style="margin-top:6px">两方先阅读具体缺段区间并勾选同意，再执行；引擎会把同意记录写入账本。</p>`
}

async function buildPlan() {
  const radius = Number($('#radius').value || 10)
  try {
    const data = await api('/api/export/plan', { method: 'POST', body: { mark: ui.selectedMark, radius } })
    ui.plan = data.disclosure
    renderPlan()
    toast('已生成两种锁法的缺段说明')
  } catch (error) {
    toast(error.message, 'error')
  }
}

async function executeTake() {
  if (ui.busy) return
  ui.busy = true
  const btn = $('#btnTake')
  btn.disabled = true
  const radius = Number($('#radius').value || 10)
  const strategy = $('#strategy').value
  const consents = { acceptSubset: $('#consentSubset').checked, acceptGap: $('#consentGap').checked }
  try {
    const data = await api('/api/export/take', { method: 'POST', body: { mark: ui.selectedMark, radius, strategy, consents } })
    ui.plan = data.disclosure
    toast(`导出回执 ${data.receipt.id}：${data.receipt.totalBytes} 字节（${strategy}）`)
    await refresh()
    await loadClaim(ui.selectedMark)
  } catch (error) {
    if (error.status === 412 && error.data?.disclosure) {
      ui.plan = error.data.disclosure
      renderPlan()
      toast('缺少对应同意：请勾选缺段同意后重试', 'error')
    } else if (error.status === 409) {
      toast(`缓冲占用：${error.data?.message ?? error.message}`, 'error')
      await refresh()
    } else {
      toast(error.message, 'error')
    }
  } finally {
    ui.busy = false
    if ($('#btnTake')) $('#btnTake').disabled = false
  }
}

async function releaseHeldReceipts() {
  const held = ui.claim?.exportReceipts.filter(r => r.leaseHeld) ?? []
  for (const r of held) {
    await api('/api/export/release', { method: 'POST', body: { receiptId: r.id } })
  }
  toast(`已释放 ${held.length} 个整块租约`)
  await refresh()
  await loadClaim(ui.selectedMark)
}

// ---------- 缺口台账 ----------

function renderGaps() {
  const list = $('#gapList')
  const gaps = ui.state.gaps ?? []
  if (!gaps.length) { list.innerHTML = '<p class="empty">暂无缺口。运行脚本或执行整块导出后这里会出现缺段记录。</p>'; return }
  list.innerHTML = gaps.slice().reverse().map(g => {
    const cls = g.status === 'open' ? '' : g.status === 'blocked' ? 'blocked' : 'closed'
    const badgeHtml = g.status === 'open' ? badge('warn', '开放', '⚠')
      : g.status === 'blocked' ? badge('bad', '阻断', '✕')
      : badge('good', esc(g.status), '✓')
    return `<div class="gap-item ${cls}">
      <div class="ghead"><span>${esc(g.id)} · ${esc(g.channel)}/${esc(g.kind)}</span>${badgeHtml}</div>
      <div class="gdesc">${esc(g.description)}${g.range ? ` · <b class="mono">[${g.range[0]},${g.range[1]})</b>` : ''}</div>
    </div>`
  }).join('')
}

// ---------- 选择与动作 ----------

async function selectMark(sequence) {
  ui.selectedMark = sequence
  ui.plan = null
  renderMarks()
  await loadClaim(sequence)
}

async function loadClaim(sequence) {
  try {
    const data = await api(`/api/marks/${encodeURIComponent(sequence)}/claim`)
    ui.claim = data.claim
    renderClaim()
    renderExport()
    renderTouchGrid()
    renderRamChart()
  } catch (error) {
    ui.claim = null
    renderClaim()
    renderExport()
    toast(`领取答案失败：${error.message}`, 'error')
  }
}

async function createMarkAt(frameVersion, pixel) {
  try {
    const data = await api('/api/mark', { method: 'POST', body: { frame: frameVersion, pixel, includeRaw: true } })
    toast(`已保存注记 #${data.mark.sequence}（候选 ${data.mark.touchResolution.candidateRanges.map(r => `[${r}]`).join(' ')}）`)
    await refresh()
    await selectMark(data.mark.sequence)
  } catch (error) {
    toast(`标注失败：${error.message}`, 'error')
  }
}

async function refresh() {
  try {
    ui.state = await api('/api/state')
    renderStat()
    renderFramePicker()
    renderFrameChart()
    renderTouchGrid()
    renderRamChart()
    renderMarks()
    renderGaps()
    if (ui.selectedMark != null) renderClaim()
  } catch (error) {
    const conn = $('#connStatus')
    conn.textContent = '● 服务连接失败'
    conn.className = 'conn bad'
  }
}

$('#btnTrigger').addEventListener('click', async () => {
  try {
    const data = await api('/api/trigger', { method: 'POST', body: {} })
    toast(`新触发 gen${data.trigger.generation} → 帧 ${data.trigger.frameVersion}；板卡读回一致=${data.trigger.readbackMatches}`)
    ui.frameVersion = data.trigger.frameVersion
    await refresh()
  } catch (error) {
    if (error.status === 409) toast(`无可用内存：${error.data?.message ?? error.message}（请先释放整块租约）`, 'error')
    else toast(`触发失败：${error.message}`, 'error')
    await refresh()
  }
})

$('#btnLive').addEventListener('click', async () => {
  try {
    const data = await api('/api/live', { method: 'POST', body: { allowsGap: true, observer: 'observer' } })
    toast(`实时显示已延长（会话 ${data.session.id}，允许缺段=${data.session.allowsGap}）`)
    await refresh()
  } catch (error) { toast(error.message, 'error') }
})

$('#btnDemo').addEventListener('click', async () => {
  const btn = $('#btnDemo')
  btn.disabled = true
  btn.textContent = '正在办理班次脚本…'
  try {
    const data = await api('/api/demo/shift', { method: 'POST', body: { strategy: 'subrange', cycles: 3 } })
    toast(`班次脚本办理完成：mark-41，重复周期 ${data.cycles ?? 0} 个`)
    await refresh()
    ui.frameVersion = 19
    await selectMark(41)
  } catch (error) {
    toast(`脚本回放失败：${error.message}`, 'error')
  } finally {
    btn.disabled = false
    btn.textContent = '▶ 载入班次脚本（mark-41 全流程）'
  }
})

$('#btnRefresh').addEventListener('click', refresh)

$('#framePicker').addEventListener('click', event => {
  const tab = event.target.closest('.frame-tab')
  if (!tab) return
  ui.frameVersion = Number(tab.dataset.frame)
  renderFramePicker()
  renderFrameChart()
  renderTouchGrid()
  renderRamChart()
})

refresh().then(() => {
  // 首屏若账本里已有 mark-41（持久化），自动展示其领取答案。
  if (ui.state?.marks?.some(m => m.sequence === 41)) selectMark(41)
})
setInterval(refresh, 2500)
