#!/usr/bin/env node
// 原生弹幕帧轨迹分析器：纯函数可离线测试；命令行只读调用方传入的 CSV，不自动启动播放器。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const TRACE_COLUMNS = [
  'frame', 'qpc_s', 'media_ms', 'generation', 'active',
  'first_source_index', 'first_x_px', 'first_width_px', 'viewport_w_px', 'viewport_h_px',
  'first_duration_ms', 'interval_ms', 'draw_cpu_ms', 'present_hr',
  'present_count', 'present_refresh_count', 'device_rebuilds', 'playing', 'discontinuity',
  'wait_ms', 'present_call_ms',
];

function finite(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : null;
}

function bool(v) {
  if (v === true || v === 1) return true;
  if (v === false || v === 0) return false;
  const s = String(v == null ? '' : v).trim().toLowerCase();
  return !(s === '0' || s === 'false' || s === '');
}

function percentile(sorted, p) {
  if (!sorted.length) return null;
  const x = Math.max(0, Math.min(1, p)) * (sorted.length - 1);
  const lo = Math.floor(x);
  const hi = Math.ceil(x);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (x - lo);
}

function round(v, digits = 4) {
  if (v === null || !Number.isFinite(v)) return v;
  const k = 10 ** digits;
  return Math.round(v * k) / k;
}

export function parseTraceCsv(text) {
  const lines = String(text || '').replace(/^\uFEFF/, '').split(/\r?\n/).filter((l) => l.trim());
  if (!lines.length) return [];
  const header = lines[0].split(',').map((s) => s.trim());
  for (const need of ['qpc_s', 'interval_ms', 'media_ms', 'playing']) {
    if (!header.includes(need)) throw new Error(`轨迹 CSV 缺少列 ${need}`);
  }
  const rows = [];
  for (let i = 1; i < lines.length; i++) {
    const cols = lines[i].split(',');
    if (cols.length !== header.length) throw new Error(`轨迹 CSV 第 ${i + 1} 行列数不对`);
    const row = {};
    for (let j = 0; j < header.length; j++) {
      const key = header[j];
      const raw = cols[j].trim();
      if (raw === '') { row[key] = null; continue; }
      if (key === 'present_hr' && /^0x[0-9a-f]+$/i.test(raw)) {
        let n = parseInt(raw, 16);
        if (n >= 0x80000000) n -= 0x100000000;
        row[key] = n;
      } else if (key === 'playing' || key === 'discontinuity') {
        row[key] = bool(raw);
      } else {
        row[key] = finite(raw);
      }
    }
    rows.push(row);
  }
  return rows;
}

/**
 * 汇总已提交帧。rows 可来自 parseTraceCsv；空白坐标保持 null，不参与速度统计。
 * CSV 的 playing 列用于把暂停段排除在滚动速度/冻结判定之外。
 */
export function summarizeTrace(rows, options = {}) {
  const refreshHz = Number(options.refreshHz) > 0 ? Number(options.refreshHz) : 165;
  const minFrames = Number.isFinite(Number(options.minFrames)) ? Number(options.minFrames) : 3000;
  const expectedIntervalMs = 1000 / refreshHz;
  const allRows = Array.isArray(rows) ? rows : [];
  // 可选稳态窗口（相对首条 qpc 的毫秒）；只用于排除启动/首排布/结尾停顿，不改原始 CSV。
  const steadyFromMs = finite(options.steadyFromMs) ?? 0;
  const steadyToMs = finite(options.steadyToMs);
  const firstQpc = allRows.length ? finite(allRows[0].qpc_s) : null;
  const hasWindow = firstQpc !== null && (steadyFromMs > 0 || steadyToMs !== null);
  const list = hasWindow ? allRows.filter((r) => {
    const t = finite(r.qpc_s);
    if (t === null) return false;
    const rel = (t - firstQpc) * 1000;
    return rel >= steadyFromMs && (steadyToMs === null || rel <= steadyToMs);
  }) : allRows;

  // -------- S1：出帧节拍 --------
  const intervals = [];
  let lateIntervals = 0;
  let missedVsyncs = 0;
  let longestMissedStreak = 0;
  let streak = 0;
  for (let i = 0; i < list.length; i++) {
    const r = list[i];
    const hr = finite(r.present_hr);
    if (hr !== null && (hr < 0 || hr === 0x087A0001)) continue;
    let dt = finite(r.interval_ms);
    if (dt === null) {
      const now = finite(r.qpc_s);
      const prev = i > 0 ? finite(list[i - 1].qpc_s) : null;
      if (now !== null && prev !== null && now > prev) dt = (now - prev) * 1000;
    }
    if (dt === null || dt <= 0) continue;
    intervals.push(dt);
    if (dt > 1.5 * expectedIntervalMs) lateIntervals++;
    const missed = Math.max(0, Math.round(dt / expectedIntervalMs) - 1);
    if (missed > 0) {
      streak += missed;
      if (streak > longestMissedStreak) longestMissedStreak = streak;
      missedVsyncs += missed;
    } else {
      streak = 0;
    }
  }
  const sortedIntervals = intervals.slice().sort((a, b) => a - b);
  const medianIntervalMs = percentile(sortedIntervals, 0.5);
  const sumIntervals = intervals.reduce((a, b) => a + b, 0);
  const effectiveFps = sumIntervals > 0 ? intervals.length * 1000 / sumIntervals : 0;
  const lateIntervalRatio = intervals.length ? lateIntervals / intervals.length : 0;
  const missedDenominator = intervals.length + missedVsyncs;
  const missedRatio = missedDenominator > 0 ? missedVsyncs / missedDenominator : 0;
  const s1 = {
    frames: list.length,
    intervals: intervals.length,
    expectedIntervalMs: round(expectedIntervalMs),
    medianIntervalMs: round(medianIntervalMs),
    meanIntervalMs: round(intervals.length ? sumIntervals / intervals.length : null),
    effectiveFps: round(effectiveFps),
    lateIntervalRatio: round(lateIntervalRatio, 6),
    missedVsyncs,
    missedRatio: round(missedRatio, 6),
    longestMissedStreak,
    passed: intervals.length + 1 >= minFrames &&
      medianIntervalMs !== null &&
      Math.abs(medianIntervalMs / expectedIntervalMs - 1) <= 0.10 &&
      Math.abs(effectiveFps / refreshHz - 1) <= 0.05 &&
      lateIntervalRatio <= 0.005 &&
      missedRatio <= 0.005 &&
      longestMissedStreak <= 1,
  };

  // -------- S2：首条滚动弹幕位置连续 --------
  const errors = [];
  const ratios = [];
  let samples = 0, frozen = 0, backsteps = 0, jumps = 0, outOfRange = 0, withinRatio = 0;
  let currentRun = 0, longestRun = 0, pausedFrames = 0;
  let prev = null;
  for (const r of list) {
    const playing = r.playing === undefined || r.playing === null ? true : bool(r.playing);
    if (!playing) {
      pausedFrames++;
      currentRun = 0;
      prev = r;
      continue;
    }
    // 时钟明确报告的真实 seek/重同步：标记帧本身落在新位置，从它重新起一段，不比较跳入位移。
    if (r.discontinuity === true) {
      currentRun = 1;
      if (currentRun > longestRun) longestRun = currentRun;
      prev = r;
      continue;
    }
    const src = finite(r.first_source_index);
    const x = finite(r.first_x_px);
    const width = finite(r.first_width_px);
    const vw = finite(r.viewport_w_px);
    const media = finite(r.media_ms);
    const dur = finite(r.first_duration_ms);
    if (src === null || x === null || width === null || vw === null || media === null || dur === null || dur <= 0) {
      currentRun = 0;
      prev = r;
      continue;
    }
    const prevPlaying = prev && !(prev.playing === false || prev.playing === 0 || prev.playing === '0' || prev.playing === 'false');
    const prevSrc = prev ? finite(prev.first_source_index) : null;
    const sameTrajectory = prev && finite(prev.generation) === finite(r.generation) &&
      finite(prev.viewport_w_px) === vw && finite(prev.viewport_h_px) === finite(r.viewport_h_px) &&
      finite(prev.first_width_px) === width && finite(prev.first_duration_ms) === dur;
    if (prevPlaying && prev && prevSrc === src && sameTrajectory && finite(prev.first_x_px) !== null && finite(prev.media_ms) !== null) {
      currentRun = currentRun > 0 ? currentRun + 1 : 2;
      if (currentRun > longestRun) longestRun = currentRun;
      const px = finite(prev.first_x_px);
      const pm = finite(prev.media_ms);
      const dtMedia = (media - pm) / 1000;
      const displacement = px - x; // 向左滚动的正向位移
      if (dtMedia > 1e-9) {
        const expected = dtMedia * (vw + width) / (dur / 1000);
        if (expected > 1e-9) {
          const ratio = displacement / expected;
          ratios.push(ratio);
          errors.push(Math.abs(ratio - 1) * 100);
          samples++;
          if (displacement < -1e-4) backsteps++;
          else if (Math.abs(displacement) <= 1e-4) frozen++;
          if (ratio > 1.5) jumps++;
          if (ratio < 0.5 || ratio > 1.5) outOfRange++;
          if (ratio >= 0.8 && ratio <= 1.2) withinRatio++;
        }
      } else if (displacement <= 1e-4) {
        frozen++;
      }
    } else {
      currentRun = 1;
      if (currentRun > longestRun) longestRun = currentRun;
    }
    prev = r;
  }
  const sortedErrors = errors.slice().sort((a, b) => a - b);
  const sortedRatios = ratios.slice().sort((a, b) => a - b);
  const s2 = {
    samples,
    longestRunFrames: longestRun,
    pausedFrames,
    backsteps,
    frozen,
    jumps,
    outOfRangeFrames: outOfRange,
    withinRatioFrames: withinRatio,
    withinNormalRatio: round(samples ? withinRatio / samples : 0, 6),
    ratioMin: round(sortedRatios.length ? sortedRatios[0] : null),
    ratioMax: round(sortedRatios.length ? sortedRatios[sortedRatios.length - 1] : null),
    absErrorPercent: {
      p50: round(percentile(sortedErrors, 0.50)),
      p95: round(percentile(sortedErrors, 0.95)),
      p99: round(percentile(sortedErrors, 0.99)),
    },
    passed: samples > 0 && longestRun >= 120 && backsteps === 0 && frozen === 0 &&
      jumps === 0 && outOfRange === 0 && withinRatio / samples >= 0.95,
  };

  // -------- S3：暂停/恢复轨迹（真机暂停段通常不提交新帧，因此这里只统计显式标记的段） --------
  let resumes = 0, resumeBacksteps = 0, resumeJumps = 0;
  for (let i = 1; i < list.length; i++) {
    const a = list[i - 1], b = list[i];
    const ap = a.playing === undefined || a.playing === null ? true : bool(a.playing);
    const bp = b.playing === undefined || b.playing === null ? true : bool(b.playing);
    if (ap || !bp) continue;
    resumes++;
    const ax = finite(a.first_x_px), bx = finite(b.first_x_px);
    const am = finite(a.media_ms), bm = finite(b.media_ms);
    const vw = finite(b.viewport_w_px), w = finite(b.first_width_px), d = finite(b.first_duration_ms);
    if (ax === null || bx === null || am === null || bm === null || vw === null || w === null || !(d > 0)) continue;
    const moved = ax - bx;
    const dm = (bm - am) / 1000;
    if (moved < -1e-4 && dm >= 0) resumeBacksteps++;
    if (dm > 1e-9) {
      const expected = dm * (vw + w) / (d / 1000);
      if (expected > 1e-9 && moved > 1.5 * expected) resumeJumps++;
    }
  }
  const s3 = { pausedFrames, resumes, resumeBacksteps, resumeJumps };

  // -------- S5：提交前 CPU 绘制耗时 --------
  const draw = list.map((r) => finite(r.draw_cpu_ms)).filter((v) => v !== null && v >= 0).sort((a, b) => a - b);
  const s5 = {
    samples: draw.length,
    p50Ms: round(percentile(draw, 0.50)),
    p95Ms: round(percentile(draw, 0.95)),
    p99Ms: round(percentile(draw, 0.99)),
    maxMs: round(draw.length ? draw[draw.length - 1] : null),
    passed: draw.length > 0 && percentile(draw, 0.95) <= 3.0 && percentile(draw, 0.99) < 6.06,
  };

  return {
    refreshHz,
    minFrames,
    steadyWindow: hasWindow ? {
      fromMs: steadyFromMs,
      toMs: steadyToMs,
      selectedFrames: list.length,
      totalFrames: allRows.length,
    } : null,
    s1,
    s2,
    s3,
    s5,
    gates: { s1: s1.passed, s2: s2.passed, s5: s5.passed },
  };
}

function makeRows({ refreshHz = 165, count = 3600, fps = refreshHz, start = 0, playing = true, drawMs = 0.4, xAt = null } = {}) {
  const rows = [];
  let media = start * 1000;
  const dt = 1000 / fps;
  const vw = 1920, width = 240, durMs = 20000;
  for (let i = 0; i < count; i++) {
    const t = i * dt;
    if (i > 0) media += (1000 / refreshHz) * (fps / refreshHz);
    // 默认让媒体时间与墙钟同速（fps 只控制出帧快慢，媒体时间仍按 165Hz 采样基准前进）。
    if (i > 0) media = start * 1000 + t;
    const x = xAt ? xAt(i, t, media) : vw - ((media - start * 1000) / durMs) * (vw + width);
    rows.push({
      frame: i,
      qpc_s: t / 1000,
      media_ms: media,
      generation: 1,
      active: 1,
      first_source_index: 42,
      first_x_px: x,
      first_width_px: width,
      viewport_w_px: vw,
      viewport_h_px: 1080,
      first_duration_ms: durMs,
      interval_ms: i === 0 ? null : dt,
      draw_cpu_ms: drawMs,
      present_hr: 0,
      present_count: i,
      present_refresh_count: i,
      device_rebuilds: 0,
      playing,
    });
  }
  return rows;
}

function testSynthetic() {
  // 165 Hz 均匀出帧：S1 必须通过。
  const good = makeRows({ count: 3600 });
  const a = summarizeTrace(good, { refreshHz: 165, minFrames: 3000 });
  assert.equal(a.s1.passed, true, '165Hz 均匀序列应通过 S1');
  assert.ok(Math.abs(a.s1.medianIntervalMs - 1000 / 165) < 0.01);
  assert.equal(a.s1.longestMissedStreak, 0);
  assert.equal(a.s2.passed, true, '匀速滚动轨迹应通过 S2');
  assert.ok(a.s2.longestRunFrames >= 3000);
  assert.equal(a.s2.backsteps + a.s2.frozen + a.s2.jumps, 0);
  assert.ok(a.s2.withinNormalRatio >= 0.999);
  assert.equal(a.s5.passed, true);

  // 60Hz 软件节拍落在 165Hz 显示器上：12.1/18.2ms 交替必须判为出帧不合格。
  const alternating = [];
  for (let i = 0; i < 3600; i++) {
    const dt = i % 2 ? 12.1 : 18.2;
    alternating.push({ ...good[0], frame: i, interval_ms: i === 0 ? null : dt });
  }
  const b = summarizeTrace(alternating, { refreshHz: 165, minFrames: 3000 });
  assert.equal(b.s1.passed, false, '12.1/18.2ms 交替不能通过 165Hz S1');
  assert.ok(b.s1.lateIntervalRatio > 0.9);
  assert.ok(b.s1.longestMissedStreak >= 2, '应识别连续错过垂直同步');
  assert.ok(Math.abs(b.s1.effectiveFps - 165) > 20, '提交率明显低于刷新率');

  // 同一 60Hz 序列在 60Hz 显示器上是合格的，防把固定毫秒当门槛。
  const same60 = makeRows({ refreshHz: 60, fps: 60, count: 3600 });
  assert.equal(summarizeTrace(same60, { refreshHz: 60, minFrames: 3000 }).s1.passed, true);
  assert.equal(summarizeTrace(same60, { refreshHz: 165, minFrames: 3000 }).s1.passed, false);
  // 帧数不足不能宣称过稳态门槛。
  assert.equal(summarizeTrace(good.slice(0, 1000), { refreshHz: 165, minFrames: 3000 }).s1.passed, false);

  // 稳态窗口确实裁掉启动/结束的停顿；全段统计仍保持原值，不能拿窗口结果冒称全段通过。
  const edges = makeRows({ count: 420 });
  edges[1].interval_ms = 100;
  edges[419].interval_ms = 100;
  assert.equal(summarizeTrace(edges, { refreshHz: 165, minFrames: 300 }).s1.passed, false);
  const inner = summarizeTrace(edges, { refreshHz: 165, minFrames: 300, steadyFromMs: 120, steadyToMs: 2400 });
  assert.equal(inner.s1.passed, true);
  assert.ok(inner.steadyWindow && inner.steadyWindow.selectedFrames < 420 && inner.steadyWindow.selectedFrames > 300);
  assert.equal(inner.s1.frames, inner.steadyWindow.selectedFrames);
  assert.equal(inner.steadyWindow.totalFrames, 420);

  // 位置倒退、冻结、巨跳分别被 S2 捕获。
  const back = makeRows({ count: 300 });
  back[150].first_x_px += 6;
  const rb = summarizeTrace(back, { refreshHz: 165, minFrames: 0 });
  assert.ok(rb.s2.backsteps >= 1, 'x 向右移动必须计为倒退');
  assert.equal(rb.s2.passed, false);

  const freeze = makeRows({ count: 300 });
  freeze[150].first_x_px = freeze[149].first_x_px;
  const rf = summarizeTrace(freeze, { refreshHz: 165, minFrames: 0 });
  assert.ok(rf.s2.frozen >= 1, '播放中 x 不动必须计为冻结');
  assert.equal(rf.s2.passed, false);

  const jump = makeRows({ count: 300 });
  jump[150].first_x_px -= 80;
  const rj = summarizeTrace(jump, { refreshHz: 165, minFrames: 0 });
  assert.ok(rj.s2.jumps >= 1, '单帧位移远超媒体时间应计为巨跳');
  assert.equal(rj.s2.passed, false);

  // 暂停段不参与速度/冻结统计；同一轨迹去掉暂停段仍合格。
  const paused = makeRows({ count: 420 });
  const hold = paused[119];
  for (let i = 120; i <= 179; i++) {
    paused[i].playing = false;
    paused[i].media_ms = hold.media_ms;
    paused[i].first_x_px = hold.first_x_px;
  }
  const firstAfter = paused[180];
  const saved = { x: firstAfter.first_x_px, media: firstAfter.media_ms };
  // 暂停期间媒体时钟冻结，恢复第一帧从冻结位置继续走一个正常采样步长。
  for (let i = 180; i < paused.length; i++) {
    const k = i - 120; // 暂停期间墙钟仍流逝，但媒体只推进恢复后的时间
    const media = hold.media_ms + (i - 179) * 1; // 1ms per frame ≈ 165Hz
    paused[i].media_ms = media;
    paused[i].first_x_px = 1920 - ((media - hold.media_ms) / 20000) * (1920 + 240);
  }
  void firstAfter; void saved;
  const rp = summarizeTrace(paused, { refreshHz: 165, minFrames: 0 });
  assert.equal(rp.s2.pausedFrames, 60);
  assert.equal(rp.s2.frozen, 0, '暂停帧不能被算成播放冻结');
  assert.equal(rp.s2.backsteps, 0, '暂停帧不能被算成倒退');
  assert.equal(rp.s2.passed, true, '去掉暂停段后的匀速滚动应通过');
  assert.ok(rp.s2.samples > 300);

  // 真实 seek：标记帧被明确跳过并重起连续段；后续正常滚动不能被误判为巨跳。
  const sought = makeRows({ count: 400 });
  for (let i = 200; i < sought.length; i++) sought[i].first_x_px -= 500;
  sought[200].discontinuity = true;
  const rseek = summarizeTrace(sought, { refreshHz: 165, minFrames: 0 });
  assert.equal(rseek.s2.samples, 398, '跳入边界不参与位移比较');
  assert.equal(rseek.s2.jumps, 0);
  assert.equal(rseek.s2.outOfRangeFrames, 0);
  assert.equal(rseek.s2.passed, true);
  assert.equal(rseek.s2.longestRunFrames, 200);
  // 控制器已经确认并重新同步后，不能把新位置仍当旧原点的残差继续判巨跳。
  sought[200].discontinuity = false;
  assert.ok(summarizeTrace(sought, { refreshHz: 165, minFrames: 0 }).s2.jumps >= 1);

  // 快照换代会合法改变坐标原点；未换代的视口变化也不能拿两套几何算速度。
  const resized = makeRows({ count: 400 });
  for (let i = 200; i < resized.length; i++) {
    resized[i].generation = 2;
    resized[i].viewport_w_px = 1600;
    resized[i].viewport_h_px = 900;
    resized[i].first_x_px = 1600 - (resized[i].media_ms / resized[i].first_duration_ms) * (1600 + 240);
  }
  const rgen = summarizeTrace(resized, { refreshHz: 165, minFrames: 0 });
  assert.equal(rgen.s2.samples, 398);
  assert.equal(rgen.s2.jumps + rgen.s2.outOfRangeFrames + rgen.s2.backsteps, 0);
  assert.equal(rgen.s2.passed, true);
  // 同一代际但视口变化：断开比较，不把旧快照残留帧按新宽高计算。
  const sameGenResize = makeRows({ count: 40 });
  for (let i = 20; i < sameGenResize.length; i++) {
    sameGenResize[i].viewport_w_px = 1600;
    sameGenResize[i].viewport_h_px = 900;
    sameGenResize[i].first_x_px = 1600 - (sameGenResize[i].media_ms / sameGenResize[i].first_duration_ms) * (1600 + 240);
  }
  const rvw = summarizeTrace(sameGenResize, { refreshHz: 165, minFrames: 0 });
  assert.equal(rvw.s2.samples, 38, '视口变化两侧不比较，但仍比较各自内部的连续段');
  assert.equal(rvw.s2.jumps + rvw.s2.outOfRangeFrames, 0);

  // CSV 空坐标必须保留为空，hex HRESULT 与布尔可回读。
  const csv = [TRACE_COLUMNS.join(','),
    [0, '0.000', 0, 1, 0, '', '', '', '', '', '', '', 0.5, '0x887A0005', '', '', 0, 1, 0, 5.25, 0.13].join(','),
    [1, '0.006', 1, 1, 0, '', '', '', '', '', '', '', 0.5, '0x00000000', '', '', 0, 0, 1, '', ''].join(','),
  ].join('\n');
  const parsed = parseTraceCsv(csv);
  assert.equal(parsed[0].first_source_index, null);
  assert.equal(parsed[0].first_x_px, null);
  assert.equal(parsed[0].playing, true);
  assert.equal(parsed[0].discontinuity, false);
  assert.equal(parsed[0].present_count, null);
  assert.equal(parsed[0].wait_ms, 5.25);
  assert.equal(parsed[0].present_call_ms, 0.13);
  assert.equal(parsed[1].playing, false);
  assert.equal(parsed[1].discontinuity, true);
  assert.equal(parsed[1].wait_ms, null);
  const html = '<script>throw new Error("不要执行轨迹内容")</script>';
  assert.equal(parseTraceCsv('qpc_s,interval_ms,media_ms,playing\n0,,0,1\n').length, 1);
  assert.ok(html.length > 0);
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const args = process.argv.slice(2);
  if (args.includes('--selftest')) {
    testSynthetic();
    console.log('native trace analyzer: PASS');
    process.exit(0);
  }
  const file = args[0];
  if (!file || file.startsWith('--')) {
    console.error('用法: node tests/native-trace.mjs --selftest');
    console.error('      node tests/native-trace.mjs <trace.csv> --refresh-hz 165 [--min-frames 3000]');
    process.exit(2);
  }
  let refreshHz = 165, minFrames = 3000, steadyFromMs = 0, steadyToMs = null;
  for (let i = 1; i < args.length; i++) {
    if (args[i] === '--refresh-hz') refreshHz = Number(args[++i]);
    else if (args[i] === '--min-frames') minFrames = Number(args[++i]);
    else if (args[i] === '--steady-from-ms') steadyFromMs = Number(args[++i]);
    else if (args[i] === '--steady-to-ms') steadyToMs = Number(args[++i]);
    else { console.error('未知参数: ' + args[i]); process.exit(2); }
  }
  if (!(refreshHz > 0) || !Number.isFinite(minFrames) || !Number.isFinite(steadyFromMs) || steadyFromMs < 0 ||
      (steadyToMs !== null && (!Number.isFinite(steadyToMs) || steadyToMs < steadyFromMs))) {
    console.error('刷新率/帧数/稳态窗口参数无效'); process.exit(2);
  }
  const rows = parseTraceCsv(readFileSync(file, 'utf8'));
  const summary = summarizeTrace(rows, { refreshHz, minFrames, steadyFromMs, steadyToMs });
  console.log(JSON.stringify(summary, null, 2));
  process.exit((summary.gates.s1 && summary.gates.s2) ? 0 : 1);
}
