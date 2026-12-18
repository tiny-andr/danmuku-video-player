/*!
 * native-player.js — mpv 播放层与 Artplayer 的接线（桌面版）
 *
 * 解码和渲染都在 mpv.exe（渲染到 WebView 之下的宿主子窗口），本文件只做三件事：
 *   1. 给 Artplayer 一个「假 video」：时间轴从 mpv 的 250ms 状态推送读，媒体事件自己发；
 *   2. 把打开/播放/暂停/跳转/倍速/音量/轨道转发回 mpv；
 *   3. 让弹幕、进度条、控制条按原来的逻辑工作 —— 弹幕插件一行都不用改。
 *
 * 本文件是手机仓 `bplayer-android/ui/android-native-player.js` 的桌面版。最大区别不是
 * 业务逻辑，而是**调用是异步的**：Android 那边 `@JavascriptInterface` 同步返回，这里只能
 * invoke + 事件推送。所以分两层：
 *
 *   window.DesktopMpv       —— 桥面，方法与手机仓 AndroidMpv **逐个同名**。
 *                              同步方法（timePos/duration/paused/...）一律读本地镜像缓存
 *                              + 墙钟外推，绝不 await；命令类方法发 invoke 且不等回包。
 *   window.DesktopNativePlayer —— 接线层，给 index.html 用（proxy/attach/open/close/...）。
 *
 * ---------------------------------------------------------------------------
 * 与 Rust 侧的契约（Rust 还没写，按下面实现即可）：
 *
 * 事件 app.emit：
 * ---------------------------------------------------------------------------
 * 与 Rust 侧的契约（**以 src-tauri/src/lib.rs 的 mpv 段为准确认过一遍**，2026-11-19）：
 *
 * 事件 app.emit：
 *   mpv://state       每 250ms 一帧（必须有；不推等于断流）
 *   mpv://property    { name, data } —— mpv property-change（除 time-pos）
 *   mpv://init-error  { message }，mpv 初始化失败
 *   mpv://died        { reason }，mpv 进程退出
 *   mpv://file-loaded / mpv://end-file / mpv://error 视为**可选**：Rust 现在不发，
 *                     本文件照听不误（不发就永远不触发，不影响主链路）
 *
 * mpv://state 与 mpv_status 的 payload（Rust 用 snake_case；本文件两种拼法都认）：
 *   time_pos / time   f64   mpv time-pos，秒
 *   duration          f64   mpv duration，秒（未知时 null）
 *   paused            bool  mpv pause
 *   eof               bool  mpv eof-reached（= 播完；本文件据此**合成** ended 事件）
 *   rate              f64   mpv speed
 *   volume            f64   mpv volume，0..100（不是 0..1）
 *   muted             bool  mpv mute
 *   video_width  / width   u32  mpv width（VO 配好才有值，加载初期是 null）
 *   video_height / height  u32  mpv height
 *   aid / sid / vid   i64 | "no"
 *   hwdec             string hwdec-current
 *   alive   / ready   bool  mpv 内核是否可用
 *   可选（Rust 现在没有，缺了就退回本文件里的推算值）：
 *     buffering / seeking / mediaTitle / bufferedEnd / endFileReason / error / tracks
 *
 * Rust 命令（invoke 名 + 参数；**参数名以 lib.rs 的函数签名为准**，Tauri 会把
 * snake_case 参数名当 camelCase 收）：
 *   mpv_init()                             -> 幂等初始化（失败原因原样返回给 toast）
 *   mpv_status()                           -> 同 mpv://state 的 payload
 *   mpv_open({ path, startAt })            -> 内部已先 pause=false 再 loadfile
 *   mpv_stop() / mpv_play() / mpv_pause()  -> 空参数
 *   mpv_seek_to({ seconds })               -> absolute
 *   mpv_set_rate({ v }) / mpv_set_volume({ v }) / mpv_set_mute({ muted })
 *   mpv_tracks()                           -> track-list 的 JSON **字符串**
 *   mpv_set_vid({ vid }) / mpv_set_aid({ aid }) / mpv_set_sid({ sid })   数字；关闭轨传 null
 *   mpv_add_sub({ path, select })          select=true 立即切过去，false 只登记
 *   mpv_set_sub_delay({ sec }) / mpv_set_sub_scale({ x })
 *   mpv_set_sub_visible({ visible }) / mpv_set_sub_pos({ pct })
 *   mpv_set_video_rect({ x, y, w, h })     宿主子窗口矩形（物理像素，客户区坐标）
 *   mpv_set_panscan({ v })                 0 = 留黑边(contain)，1 = 裁剪填满(cover)
 *   mpv_set_aspect_override({ aspect })    >0 = 拉伸到该宽高比(fill)，<=0 = 恢复自动
 *
 * 换片时的 eof 竞态（2026-11-19 P2 修）：open() 会铸「开片代际」并开 ~1.5s 静默期。
 * 静默期 / 过渡期（mpv_open 落地之前）/ 还没见过 eof=false 这三种情况下收到的 eof 帧
 * 只更新展示状态，**不合成 ended、不发 mpv_pause** —— 那批帧是上一部 keep-open 的收尾。
 * 异步回调（mpv_init 链、track-list 拉取）回来时比对代际，对不上就丢弃。
 *
 * Rust 侧**还缺**这几条（本文件已经按名字调用，缺了只是日志里报 invoke 失败）：
 *   mpv_add_audio({ path })   = mpv 的 audio-add
 *   mpv_video_visible({ visible })  隐藏/显示 mpv 画面（也可以由 mpv_set_video_rect 传 0 尺寸代替）
 * ---------------------------------------------------------------------------
 */
(function (root) {
  'use strict';

  var T = root.__TAURI__;
  var timelineNs = root.DesktopNativeTimeline;

  // 没有 Tauri 全局对象（拿浏览器直接打开这个页面）时什么都不做：index.html 靠
  // window.DesktopNativePlayer 存在与否决定走不走 mpv 通路，「不存在」是最安全的降级。
  if (!T || !T.core || typeof T.core.invoke !== 'function') return;
  if (!timelineNs || typeof timelineNs.create !== 'function') return;

  var invoke = T.core.invoke;

  var EVENT_STATE = 'mpv://state';
  var EVENT_PROPERTY = 'mpv://property';
  var EVENT_INIT_ERROR = 'mpv://init-error';
  var EVENT_DIED = 'mpv://died';
  var EVENT_FILE_LOADED = 'mpv://file-loaded';
  var EVENT_END_FILE = 'mpv://end-file';
  var EVENT_ERROR = 'mpv://error';

  var PUSH_MS = 250; // Rust 的推送间隔；也是本文件兜底轮询的间隔
  var STALL_MS = 1200; // 超过这么久没收到 push 就认为事件通道断了，自动起轮询
  // 时钟外推上限：推送断了（mpv 卡死 / IPC 断）就不能让进度条自己往前爬，
  // 否则暂停都按不住，弹幕也会继续流。
  var EXTRAPOLATE_MAX_MS = 1500;
  var SEEK_STALE_MS = 5000; // seek 发出去这么久还没落地就放弃 seeking 标志（垫片自己有 3s 兜底）
  // 换片静默期：open() 之后 mpv 还在播上一部的收尾帧（keep-open 下 eof-reached 一直是 true），
  // 这批帧晚到一拍就会被当成「新片播完」。静默期内 eof 只更新展示状态，不合成 ended、不发 pause。
  var OPEN_SILENCE_MS = 1500;
  // 过渡期上限：mpv_open 落地（或超时）之前同样按静默处理 —— 网盘片读头要几秒，
  // 只靠 1.5s 静默不够，`loadfile` 没完成时收到的 eof 一律是上一部的。
  var OPEN_GUARD_MS = 6000;

  var verbose = !!root.__bplayerVerbose;

  function now() {
    return typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now();
  }
  function isNum(v) {
    return typeof v === 'number' && v === v;
  }
  function toNum(v) {
    if (v === null || v === undefined || v === '') return null;
    var n = Number(v);
    return isNum(n) ? n : null;
  }
  function clamp(v, lo, hi) {
    if (!(v > lo)) v = lo;
    return v > hi ? hi : v;
  }
  function log(msg) {
    if (!verbose) return;
    try {
      console.log('[mpv] ' + msg);
    } catch (e) {}
  }
  // 与 index.html 的 diag() 同一份约定：累积在 window.__bplayerDiag，DevTools 直接读
  function diag(step, data) {
    try {
      var list = root.__bplayerDiag || (root.__bplayerDiag = []);
      if (list.length > 200) list.shift();
      var entry = { step: step, at: Math.round(now()) };
      if (data) for (var k in data) if (Object.prototype.hasOwnProperty.call(data, k)) entry[k] = data[k];
      list.push(entry);
    } catch (e) {}
  }

  function normTrackId(v) {
    if (v === null || v === undefined || v === false || v === 'no') return 'no';
    var n = toNum(v);
    return n === null ? v : n;
  }
  // 轨号转命令参数：mpv 的 aid/sid/vid 关闭时是字符串 "no"，而命令签名是数字，
  // 所以关闭一律发 null（Rust 收到 null 应转成 "no"；i32 签名收不了 null，会报错而不是静默选错轨）。
  function trackArg(id) {
    if (id === null || id === undefined || id === 'no' || id === 'auto') return null;
    return toNum(id);
  }
  // payload 字段别名：Rust 现在用 snake_case（time_pos / video_width），本文件同时认两种拼法，
  // 这样 Rust 改字段名不用回来改前端。
  function pickNum(p, a, b) {
    var n = toNum(p[a]);
    if (n !== null) return n;
    return b ? toNum(p[b]) : null;
  }
  function pickBool(p, a, b) {
    if (typeof p[a] === 'boolean') return p[a];
    return b && typeof p[b] === 'boolean' ? p[b] : null;
  }

  // ---------------------------------------------------------------- 本地镜像
  //
  // mpv 是权威，这里只是「同步可读」的缓存：所有同步方法都读它，250ms 的推送负责刷新。
  // 命令类方法顺手做乐观更新，否则 UI 要等一拍才跟手（暂停按钮按下去 250ms 才变）。
  var cache = {
    valid: false, // 收到过至少一帧状态
    ready: false, // mpv 实例就绪
    time: 0, // 最近一次 mpv 报告的原始时间
    duration: 0,
    paused: true,
    ended: false,
    eof: false,
    rate: 1,
    volume: 100, // mpv 口径 0..100
    muted: false,
    seeking: false,
    buffering: true,
    width: 0,
    height: 0,
    bufferedEnd: 0,
    vid: 0,
    aid: 0,
    sid: 0,
    subDelay: 0,
    subScale: 1,
    subVisible: true,
    subPos: 100,
    subColor: '',
    subBorder: 0,
    panscan: 0,
    aspectOverride: 0,
    tracks: [],
    hwdec: '',
    mediaTitle: '',
    error: '',
    at: now() // 这一帧到达的墙钟，外推用
  };

  // 本文件发出去的 seek：{ active, target, at }
  var seekReq = { active: false, target: 0, at: 0 };

  // 上一次推给垫片的快照（用来跳过「暂停且啥也没变」的重复推送）
  var sent = { time: -1, duration: -1, width: -1, height: -1, paused: null, eof: false };
  // 上一次已知的画面宽度：用来抓「尺寸刚刚变得可用」那一次跃变
  var lastWidth = 0;
  // 片尾/错误去重：同一部片只能发一次 ended、同一条错误只 fail 一次
  var endedSent = false;
  var lastEndReason = null;
  var lastErrorText = '';
  // 上一帧的 eof：从「播完」这一刻合成 ended 事件（Rust 只推 eof 状态，不发 end-file）
  var eofPrev = false;
  // 开片代际：open() 每次自增。异步回调（mpv_init 链、track-list 拉取）回来时比对它，
  // 代际对不上就丢弃 —— 那是上一次开片发出的请求。
  var openGen = 0;
  // 静默截止墙钟（open() 之后 1.5s）与过渡期截止墙钟（mpv_open 落地/超时之前）
  var silenceUntil = 0;
  var loadGuardUntil = 0;
  // 这次开片之后有没有见过 eof=false。真片尾必然先播过（eof=false），
  // 没见过的 eof 帧只可能是上一部的残留 —— 这条判据不依赖静默期长短，兜住读头很慢的片源。
  var sawEofFalseSinceOpen = false;
  // track-list 变更的订阅者（index.html 靠它重建字幕/音轨菜单）
  var trackListeners = [];
  // track-list 拉取期间的变更要排队补拉：push 一拍 250ms，光靠 inFlight 守卫会漏掉换轨
  var tracksDirty = false;

  var shim = null;
  var lastPushAt = 0;
  // Rust 的 payload 里有没有 `alive`/`ready` 这个字段：有就以它为准判断内核可用性
  // （mpv 进程死了要能立刻变 false，否则后续命令会打到一个死连接上）
  var aliveSeen = false;
  var channels = {
    started: false,
    listening: false,
    unlisten: [],
    polling: false,
    poll: null,
    watchdog: null,
    source: 'none' // 'event' | 'poll' | 'none'
  };
  var pollInFlight = false;
  var tracksInFlight = false;

  function resetSent() {
    sent = { time: -1, duration: -1, width: -1, height: -1, paused: null, eof: false };
    lastWidth = 0;
  }

  // ---------------------------------------------------------------- 换片代际 / 静默期
  /**
   * 开片之前铸新代际并开始静默：上一部停在片尾时，mpv 在 loadfile 之后还会推几帧
   * eof=true（上一部的收尾状态）。旧实现把这些帧判成「新片播完」，于是补发一次
   * mpv_pause，新片加载成功却停在 0 秒（P1 实测可复现）。这里把这段时间圈出来。
   */
  function armOpenSilence() {
    openGen++;
    silenceUntil = now() + OPEN_SILENCE_MS;
    loadGuardUntil = now() + OPEN_GUARD_MS;
    sawEofFalseSinceOpen = false;
    diag('mpv-open-silence', { gen: openGen });
  }

  /** mpv_open 落地（成功或失败）就把过渡期提前结束，静默期仍按 OPEN_SILENCE_MS 走 */
  function endLoadGuard(gen) {
    if (gen !== openGen) return;
    loadGuardUntil = 0;
  }

  /** 这一帧是不是还处在「换片过渡」里：是的话 eof 只用于展示，不能当真片尾 */
  function openTransitional() {
    if (now() < silenceUntil) return true;
    if (now() < loadGuardUntil) return true;
    // 开片后还没见过 eof=false：连「播过」都没确认，这时的 eof 一律不是这一部的片尾
    return !sawEofFalseSinceOpen;
  }

  function notifyTracks(list) {
    for (var i = 0; i < trackListeners.length; i++) {
      try {
        trackListeners[i](list.slice());
      } catch (e) {
        log('tracks 订阅者抛错: ' + e);
      }
    }
  }

  // ---------------------------------------------------------------- invoke 薄壳
  function cmd(name, args) {
    try {
      var p = invoke(name, args || {});
      if (p && typeof p.then === 'function') {
        // 只是旁边记日志，不动返回值：命令类方法的调用方不关心结果，
        // 也不能因为某个命令 reject 就产生 unhandledrejection 把整页日志刷满。
        p.then(null, function (err) {
          log(name + ' 失败: ' + err);
          diag('mpv-cmd-fail', { cmd: name, err: String(err) });
        });
      }
      return p;
    } catch (e) {
      log(name + ' 抛错: ' + e);
      diag('mpv-cmd-throw', { cmd: name, err: String(e) });
      return null;
    }
  }

  // ---------------------------------------------------------------- 同步读：时间
  function estimateTime() {
    if (!cache.valid) return cache.time;
    // seek 未落地：报 mpv 最后报告的真实位置，不假装已经到了目标。
    // 钉在目标上是垫片自己的事（pending → currentTime 直接返回 target），
    // 这里要是也跟着报目标，垫片的「丢弃陈旧帧」就彻底失效了。
    if (cache.paused || cache.eof || seekReq.active) return cache.time;
    var dt = now() - cache.at;
    if (dt < 0) dt = 0;
    if (dt > EXTRAPOLATE_MAX_MS) dt = EXTRAPOLATE_MAX_MS;
    var t = cache.time + (dt / 1000) * (cache.rate > 0 ? cache.rate : 1);
    if (t < cache.time) t = cache.time; // 墙钟回拨保护
    if (cache.duration > 0 && t > cache.duration) t = cache.duration;
    return t;
  }

  // ---------------------------------------------------------------- 状态落地
  function applyState(p) {
    if (!p || typeof p !== 'object') return;
    var n;
    cache.valid = true;
    cache.at = now();

    // Rust 的字段名是 time_pos / video_width / video_height / alive，
    // 上面 pick* 同时认 camelCase 版本，两边改名都不用互相等。
    n = pickBool(p, 'ready', 'alive');
    if (n !== null) {
      cache.ready = n;
      aliveSeen = true;
    }

    n = pickNum(p, 'time', 'time_pos');
    if (n !== null) cache.time = n;
    n = pickNum(p, 'duration');
    if (n !== null && n >= 0) cache.duration = n;
    n = pickBool(p, 'paused');
    if (n !== null) cache.paused = n;
    n = pickBool(p, 'eof');
    if (n !== null) cache.eof = n;
    n = pickNum(p, 'rate');
    if (n !== null && n > 0) cache.rate = n;
    n = pickNum(p, 'volume');
    if (n !== null) cache.volume = clamp(n, 0, 100); // mpv 允许 >100，JS 侧只认 0..1
    n = pickBool(p, 'muted');
    if (n !== null) cache.muted = n;
    n = pickNum(p, 'width', 'video_width');
    if (n !== null && n >= 0) cache.width = n;
    n = pickNum(p, 'height', 'video_height');
    if (n !== null && n >= 0) cache.height = n;
    n = pickBool(p, 'buffering');
    if (n !== null) cache.buffering = n;
    else cache.buffering = cache.duration <= 0; // 本地文件不做网络缓冲，有 duration 就算能放
    n = pickNum(p, 'bufferedEnd');
    if (n !== null) cache.bufferedEnd = n;
    else if (cache.duration > 0) cache.bufferedEnd = cache.duration;
    if (p.vid !== undefined) cache.vid = normTrackId(p.vid);
    if (p.aid !== undefined) cache.aid = normTrackId(p.aid);
    if (p.sid !== undefined) cache.sid = normTrackId(p.sid);
    if (typeof p.hwdec === 'string') cache.hwdec = p.hwdec;
    if (typeof p.mediaTitle === 'string') cache.mediaTitle = p.mediaTitle;
    if (p.tracks instanceof Array) cache.tracks = p.tracks;
    n = pickBool(p, 'seeking');
    if (n !== null) {
      cache.seeking = n;
      // mpv 自己说「没在 seek」就以它为准：不要再拿距离猜（mpv 可能把目标夹到关键帧，
      // 位置永远不会等于目标，按距离判会白等满超时）。
      if (!n) seekReq.active = false;
    }

    // seek 的落地判定：mpv 报 seeking=false 最好；它没实现这个字段时，就用
    // 「位置够接近目标」自己收尾 —— 否则 provider.seeking() 恒 true，垫片会一直丢帧，
    // 只能等 3 秒兜底超时才动，拖进度条会明显发肉。
    if (seekReq.active) {
      if (Math.abs(cache.time - seekReq.target) <= 0.6) {
        seekReq.active = false;
        cache.seeking = false;
      } else if (now() - seekReq.at > SEEK_STALE_MS) {
        seekReq.active = false;
        cache.seeking = false;
        diag('mpv-seek-stale', { target: seekReq.target, time: cache.time });
      } else {
        cache.seeking = true;
      }
    }

    // eof 的上升沿就是「播完」：Rust 只推 eof 状态、不发 end-file 事件，
    // 所以 ended 必须在这里合成，否则自动连播和「删续播记录」两条路都不会触发。
    if (cache.eof && !eofPrev) {
      eofPrev = true;
      if (openTransitional()) {
        // 换片过渡期收到的 eof：这是上一部的收尾帧（keep-open 下 eof-reached 一直亮着）。
        // 只更新展示状态（cache.eof 已置位），**不合成 ended、不发 mpv_pause** ——
        // 发出去的那次 pause 会落到刚 loadfile 的新片上，表现就是「新片停在 0 秒」。
        cache.ended = false;
        diag('mpv-eof-silenced', { gen: openGen, t: Math.round(cache.time) });
      } else {
        onEndFile(0);
      }
    } else if (!cache.eof) {
      // 见过 eof=false 才算「这一部真的播过」：之前不允许把 eof 上升沿当真片尾，
      // 所以读头很慢的文件多推几秒残留帧也不会误触发 ended。
      sawEofFalseSinceOpen = true;
      eofPrev = false;
      // eof 落回 false = 播完之后又继续了（拖回去重看 / 换了新文件但没走 open）。
      // 解锁「发过 ended」的记账，否则同一部片再看一次播完就再也不发 ended。
      endedSent = false;
    }
  }

  /** 片尾 / 致命错误：state 帧里带这两个字段，或者单独的事件，两条路都收 */
  function handleEndFields(p) {
    var reason = toNum(p.endFileReason);
    if (reason !== null) onEndFile(reason);
    if (p.error) onError(String(p.error));
  }

  function onEndFile(reason) {
    reason = toNum(reason);
    if (reason === null) return;
    // 换片过渡期：上一部的 end-file / eof 残留一律不算。Rust 现在不发 end-file，
    // 这条是为「哪天补上 end-file 事件」预备的同一道闸门。
    if (openTransitional()) {
      diag('mpv-endfile-silenced', { gen: openGen, reason: reason });
      return;
    }
    if (reason === 0) {
      // EOF：只认 0。STOP(2)/QUIT(3) 是我们自己 stop()/换片/关窗触发的正常收尾，
      // 当成 ended 会让「自动下一集」在用户主动停止时也跳集。
      if (endedSent) return; // 250ms 的 push 可能把同一个 reason 反复送过来
      // 迟到的 EOF（上一部片、换片时还没派发完）不能算到新片上：open() 会把
      // duration 清 0，新片状态没到之前收到的 EOF 一律忽略，否则会莫名跳集。
      if (!(cache.valid && cache.duration > 0)) {
        diag('mpv-ended-ignored', { at: Math.round(now()) });
        return;
      }
      endedSent = true;
      lastEndReason = 0;
      eofPrev = true;
      cache.eof = true;
      cache.ended = true;
      cache.paused = true;
      cmd('mpv_pause'); // 停在片尾，别让 mpv 在末尾空转反复触发 end-file
      diag('mpv-ended', { at: Math.round(cache.time) });
      if (shim) shim.emit('ended');
      return;
    }
    lastEndReason = reason;
    if (reason === 4) onError('mpv 播放失败（END_FILE reason=4）');
  }

  function onError(text) {
    if (!text || text === lastErrorText) return; // 去重：一阵错误会连着来很多帧
    lastErrorText = text;
    cache.error = text;
    diag('mpv-error', { text: text });
    // 垫片的 error 属性恒 null（真 <video> 才有的东西），所以「解不了」必须靠这条
    // 路径暴露：fail() 发一次 video:error，art 会走它自己的重连提示分支。
    if (shim) shim.fail();
  }

  function onFileLoaded(p) {
    lastEndReason = null;
    endedSent = false;
    lastErrorText = '';
    eofPrev = false;
    if (p && typeof p === 'object') applyState(p);
    syncTracks();
    diag('mpv-file-loaded', { title: cache.mediaTitle, w: cache.width, h: cache.height });
    if (shim) {
      shim.sync();
      // 让 art 按真实画面尺寸重算矩形：字幕层、信息卡分辨率都吃 videoWidth/Height
      shim.notifyResize();
    }
    // track-list 到这一刻才完整（sub-auto=fuzzy 拉进来的外挂轨也在此刻出现），
    // 前端要靠这次回调重建字幕/音轨菜单。
    if (typeof root.__bplayerMpvFileLoaded === 'function') {
      try {
        root.__bplayerMpvFileLoaded(p);
      } catch (e) {
        log('__bplayerMpvFileLoaded 抛错: ' + e);
      }
    }
  }

  function normalizeTracks(res) {
    if (!res) return [];
    if (res instanceof Array) return res;
    if (typeof res === 'string') {
      // Rust 若沿用手机仓做法把 mpv 的 track-list JSON 原样透传，这里也能吃
      try {
        var arr = JSON.parse(res);
        return arr instanceof Array ? arr : [];
      } catch (e) {
        return [];
      }
    }
    if (typeof res === 'object' && res.tracks instanceof Array) return res.tracks;
    return [];
  }

  function syncTracks() {
    if (tracksInFlight) {
      // 拉取途中又来了变更（换轨的 property-change 常常比一次 IPC 往返快）：
      // 记一下，等这一拍回来再补拉，不然菜单会停在中途状态。
      tracksDirty = true;
      return;
    }
    tracksInFlight = true;
    var gen = openGen;
    var p = cmd('mpv_tracks');
    if (!p || typeof p.then !== 'function') {
      tracksInFlight = false;
      return;
    }
    p.then(
      function (res) {
        tracksInFlight = false;
        if (gen !== openGen) {
          // 这份结果属于上一次开片的文件：丢掉，按新代际重拉
          diag('mpv-tracks-stale', { gen: gen, now: openGen });
          tracksDirty = true;
        } else {
          cache.tracks = normalizeTracks(res);
          diag('mpv-tracks', { count: cache.tracks.length });
          notifyTracks(cache.tracks);
        }
        if (tracksDirty) {
          tracksDirty = false;
          syncTracks();
        }
      },
      function (err) {
        tracksInFlight = false;
        diag('mpv-tracks-fail', { err: String(err) });
        if (tracksDirty) {
          tracksDirty = false;
          syncTracks();
        }
      }
    );
  }

  // ---------------------------------------------------------------- 推给垫片
  function pushState(p) {
    applyState(p);
    handleEndFields(p);
    // 原生弹幕层用真实 mpv 时钟外推；只在页面注册了桥时才调用，避免旧页面报错。
    if (typeof root.__bplayerMpvState === 'function') {
      try {
        root.__bplayerMpvState({
          time: cache.time,
          paused: cache.paused,
          eof: cache.eof,
          rate: cache.rate
        });
      } catch (e) {
        log('__bplayerMpvState 抛错: ' + e);
      }
    }
    forwardToShim();
  }

  function forwardToShim() {
    var s = shim;
    if (!s) return;
    var prevWidth = lastWidth;
    var moved = sent.time < 0 || Math.abs(cache.time - sent.time) > 0.25;
    var durChanged = cache.duration !== sent.duration;
    var sizeChanged = cache.width !== sent.width || cache.height !== sent.height;

    // 暂停且时间没动、时长和尺寸都没变：垫片已经冻结在暂停点上，重复推只是白跑事件。
    if (cache.paused && !cache.eof && !moved && !durChanged && !sizeChanged) return;

    sent.time = cache.time;
    sent.duration = cache.duration;
    sent.width = cache.width;
    sent.height = cache.height;
    sent.paused = cache.paused;
    sent.eof = cache.eof;

    s.push({
      time: cache.time,
      duration: cache.duration,
      paused: cache.paused,
      // 用 cache.ended（只有真正合成过 ended 才 true）：换片静默期里 mpv 还报着上一部的
      // eof=true，直接透传会让垫片认为「新片已经播完」，进度条/播放图标都会僵住。
      ended: !!cache.ended,
      rate: cache.rate,
      width: cache.width,
      height: cache.height,
      bufferedEnd: cache.bufferedEnd,
      seeking: cache.seeking // 桌面补充字段：mpv 还在 seek 时这一帧是旧位置，垫片直接丢
    });

    // ③ canplay 只在 duration 出现的那一帧发过一次，而那一刻 width 常常还是 0（mpv 的
    //    width 要等 VO 配置完）。「进入播放页」的判据要求 videoWidth 非零，不补这一发就
    //    再也没有第二次机会 —— 表现是声音已经在放、画面一直挂着「正在缓冲」。
    if (cache.width > 0 && prevWidth === 0) {
      lastWidth = cache.width;
      s.emit('loadedmetadata');
      s.emit('canplay');
    } else if (sizeChanged && prevWidth > 0) {
      // 换分辨率 / 竖屏片：画面几何变了，字幕层与位图层都按 videoWidth/Height 摆位
      s.notifyResize();
    }

    // ② 垫片在暂停态不发 timeupdate（弹幕循环要停），但进度条和时间显示只认这个事件：
    //    暂停中拖进度条、或刚暂停，必须手动补一发，否则 UI 停在旧秒数上。
    if (cache.paused && moved) s.emitTimeupdate();
  }

  // ---------------------------------------------------------------- 事件通道
  function listen(name, fn) {
    if (!T.event || typeof T.event.listen !== 'function') return false;
    try {
      var p = T.event.listen(name, fn);
      if (p && typeof p.then === 'function') {
        p.then(
          function (un) {
            if (typeof un === 'function') channels.unlisten.push(un);
          },
          function (err) {
            log('监听 ' + name + ' 失败: ' + err);
            if (name === EVENT_STATE) startPolling();
          }
        );
      }
      return true;
    } catch (e) {
      log('监听 ' + name + ' 抛错: ' + e);
      return false;
    }
  }

  function onPush(ev) {
    var p = ev && ev.payload;
    if (!p || typeof p !== 'object') return;
    lastPushAt = now();
    channels.source = 'event';
    if (channels.polling) stopPolling(); // 事件回来了，轮询让位（看门狗会在它再断时接管）
    pushState(p);
  }

  function startPolling() {
    if (channels.polling) return;
    channels.polling = true;
    channels.source = 'poll';
    log('状态轮询开启（' + PUSH_MS + 'ms）');
    diag('mpv-poll-start', {});
    pollStatus();
    channels.poll = setInterval(pollStatus, PUSH_MS);
  }

  function stopPolling() {
    if (!channels.polling) return;
    channels.polling = false;
    if (channels.poll) clearInterval(channels.poll);
    channels.poll = null;
    log('状态轮询关闭');
  }

  function pollStatus() {
    if (pollInFlight) return; // 上一拍还没回来：跳过，别让 IPC 堆起来
    pollInFlight = true;
    var p = cmd('mpv_status');
    if (!p || typeof p.then !== 'function') {
      pollInFlight = false;
      return;
    }
    p.then(
      function (st) {
        pollInFlight = false;
        lastPushAt = now();
        if (st && typeof st === 'object') pushState(st);
      },
      function () {
        pollInFlight = false;
      }
    );
  }

  /**
   * 兜底看门狗：事件通道建立成功也不代表它一直活着（Rust panic、webview 重载、
   * 监听器被清掉都会静默断流）。超过 STALL_MS 没 push 就自己接管。
   * 代价只是每 500ms 一次比较，比「画面还在放、进度条冻住」好得多。
   */
  function watchdog() {
    if (!channels.started) return;
    if (channels.polling) return;
    if (now() - (lastPushAt || 0) > STALL_MS) {
      log('已 ' + Math.round(now() - lastPushAt) + 'ms 没收到状态推送，起兜底轮询');
      diag('mpv-push-stall', { silentMs: Math.round(now() - lastPushAt) });
      startPolling();
    }
  }

  function startChannels() {
    if (channels.started) return;
    channels.started = true;
    channels.listening = listen(EVENT_STATE, onPush);
    // property-change：轨道表 / aid / sid / vid 这些低频但要及时的变化走这条路，
    // 不用等下一帧 250ms 的状态推送（换轨时菜单会「点了没反应」一拍）。
    listen(EVENT_PROPERTY, function (ev) {
      var p = ev && ev.payload;
      var name = p && p.name;
      if (name === 'track-list' || name === 'aid' || name === 'sid' || name === 'vid') syncTracks();
    });
    // 初始化失败 / 进程崩掉：两条都必须冒到 UI（前者是「找不到 mpv.exe」，后者是「内核挂了」）
    listen(EVENT_INIT_ERROR, function (ev) {
      var p = ev && ev.payload;
      onError(p && typeof p === 'object' ? String(p.message || '') : String(p || ''));
    });
    listen(EVENT_DIED, function (ev) {
      var p = ev && ev.payload;
      // 进程没了：把「内核可用」两个标记一起清掉，下一次 open 会重新走 mpv_init
      // 把 mpv 拉起来（Rust 的 mpv_init 是幂等的，换代重拉是它的职责）。
      cache.ready = false;
      cache.valid = false;
      onError(p && typeof p === 'object' ? String(p.reason || 'mpv 进程已退出') : 'mpv 进程已退出');
    });
    // 下面三个 Rust 现在不发，留着是为了「发了就能用」，不发也永远不触发
    listen(EVENT_FILE_LOADED, function (ev) {
      onFileLoaded(ev && ev.payload);
    });
    listen(EVENT_END_FILE, function (ev) {
      var p = ev && ev.payload;
      onEndFile(p && typeof p === 'object' ? p.reason : p);
    });
    listen(EVENT_ERROR, function (ev) {
      var p = ev && ev.payload;
      onError(p && typeof p === 'object' ? String(p.message || p.error || '') : String(p || ''));
    });
    if (!channels.listening) startPolling();
    channels.watchdog = setInterval(watchdog, PUSH_MS * 2);
  }

  // ---------------------------------------------------------------- provider
  /**
   * 垫片的 provider：全部同步（读缓存）。桌面没有同步宿主调用，任何一处 await 都会
   * 把 4Hz 的采样变成「永远欠一拍」，进度条与弹幕会跳。
   */
  function makeProvider() {
    return {
      time: function () {
        return estimateTime();
      },
      duration: function () {
        return cache.duration;
      },
      paused: function () {
        return cache.paused;
      },
      seek: function (t) {
        bridge.seekTo(t);
      },
      play: function () {
        bridge.play();
      },
      pause: function () {
        bridge.pause();
      },
      rate: function (v) {
        if (arguments.length) {
          bridge.setRate(v);
          return v;
        }
        return bridge.rate();
      },
      volume: function (v) {
        // JS 侧 0..1 ↔ mpv 0..100：这个换算是桌面/手机都要做的（手机仓 android-native-player.js:37-40）
        if (arguments.length) {
          bridge.setVolume(v * 100);
          return v;
        }
        return bridge.volume() / 100;
      },
      muted: function (v) {
        if (arguments.length) {
          bridge.setMute(!!v);
          return !!v;
        }
        return bridge.muted();
      },
      seeking: function () {
        return !!cache.seeking;
      },
      ended: function () {
        return !!cache.ended;
      },
      size: function () {
        return { width: cache.width, height: cache.height };
      },
      buffered: function () {
        return cache.duration > 0 ? [[0, Math.max(cache.bufferedEnd, cache.time)]] : [];
      },
      // 垫片的 src setter 会调 provider.load(src)；桌面没有任何东西需要真加载，
      // 真换成 mpv 的片源是 DesktopNativePlayer.open() 的活。
      load: function () {}
    };
  }

  function ensure() {
    if (shim) return shim;
    shim = timelineNs.create({
      provider: makeProvider(),
      // mode 'raf'：每帧用「锚点 + 墙钟 × 倍速」外推 currentTime，250 ms 拉一次真实值校准。
      // 默认的 'interval' 只有 4 Hz 更新 currentTime，弹幕插件按它逐帧取时间
      // → 一帧走一帧停（用户实测「走两步停一步」）。外推让时间轴连续。
      mode: 'raf',
      pollHz: 4,
      extrapolate: true,
      log: verbose
        ? function (m) {
            log(m);
          }
        : null
    });
    startChannels();
    return shim;
  }

  // ---------------------------------------------------------------- 桥面
  function resetForOpen(startAt) {
    var t = toNum(startAt);
    cache.valid = false; // 新文件的状态还没到
    cache.ready = false;
    cache.time = t !== null && t > 0 ? t : 0;
    cache.duration = 0;
    cache.paused = false; // open() 里主动发了 pause=no
    cache.ended = false;
    cache.eof = false;
    cache.seeking = false;
    cache.buffering = true;
    cache.width = 0;
    cache.height = 0;
    cache.bufferedEnd = 0;
    cache.error = '';
    cache.tracks = [];
    cache.at = now();
    seekReq.active = false;
    endedSent = false;
    lastEndReason = null;
    lastErrorText = '';
    eofPrev = false;
    sawEofFalseSinceOpen = false;
    resetSent();
    // rate/volume/mute 不重置：mpv 的这些是播放器属性，换文件不会回默认（音量尤其不能跳）
  }

  function resetForStop() {
    cache.valid = false;
    cache.ready = false;
    cache.time = 0;
    cache.duration = 0;
    cache.paused = true;
    cache.ended = false;
    cache.eof = false;
    cache.seeking = false;
    cache.buffering = true;
    cache.width = 0;
    cache.height = 0;
    cache.bufferedEnd = 0;
    cache.tracks = [];
    cache.mediaTitle = '';
    cache.at = now();
    seekReq.active = false;
    endedSent = false;
    lastEndReason = null;
    eofPrev = false;
    // 停止之后不再有「片尾」：静默期一并清掉，下次 open 会重新铸代际
    sawEofFalseSinceOpen = false;
    silenceUntil = 0;
    loadGuardUntil = 0;
    resetSent();
  }

  /** 新片 track-list 要重拉：sub-auto=fuzzy 拉进来的外挂轨是文件头读完才出现的。
   *  校验代际：上一次 open() 排的定时任务不能把新代的轨道表盖掉。 */
  function scheduleTracks(gen) {
    var delays = [800, 2200];
    for (var i = 0; i < delays.length; i++) {
      (function (ms) {
        setTimeout(function () {
          if (gen !== openGen) return;
          syncTracks();
        }, ms);
      })(delays[i]);
    }
  }

  /** mpv_open 落地（成功/失败）就结束「过渡期上限」，但不动返回值语义 */
  function openWith(p, gen) {
    if (!p || typeof p.then !== 'function') {
      endLoadGuard(gen);
      return p;
    }
    try {
      p.then(
        function () {
          endLoadGuard(gen);
        },
        function () {
          endLoadGuard(gen);
        }
      );
    } catch (e) { /* 非 Promise 的 thenable 已经自己处理了 */ }
    return p;
  }

  var bridge = {
    /** mpv 实例是否就绪（Rust 报 alive 时以它为准，否则只要求收到过状态帧） */
    ready: function () {
      if (aliveSeen) return !!cache.ready;
      return !!(cache.ready || cache.valid);
    },
    /** 打开片源。path 是 mpv 能直接吃的原始 Windows 绝对路径（不是 asset://） */
    open: function (path, startAt) {
      ensure();
      // 内核是否可用要在 resetForOpen 之前判：reset 会把 ready/valid 清掉（那是「新文件」的
      // 状态），拿清完的值去判断就永远走「先初始化」那条串行路径，白多一次 IPC 往返。
      var kernelsReady = bridge.ready();
      resetForOpen(startAt);
      // 铸新代际 + 开静默期：上一部停在片尾时（--keep-open=yes，eof-reached 一直 true），
      // loadfile 之后还会推几帧 eof=true。旧实现把这批帧当「新片播完」又发一次 mpv_pause，
      // 新片就卡在 0 秒 —— 静默期内 eof 只更新展示，不合成 ended、不发 pause。
      armOpenSilence();
      var gen = openGen;
      var args = {
        path: String(path),
        startAt: toNum(startAt) === null ? -1 : toNum(startAt)
      };
      diag('mpv-open', args);
      // ① pause=false 必须在 loadfile 之前发：mpv 会拿「loadfile 之后、文件就绪之前」
      //    落下的 pause=true 覆盖掉前面的 pause=false，表现是加载完停在 0 秒。
      //    Rust 的 mpv_open_impl 内部也先 set pause=false 再 loadfile（lib.rs:988），
      //    这里再发一次是双保险（两条 invoke 之间没有顺序保证）。
      cmd('mpv_play');
      if (kernelsReady) {
        scheduleTracks(gen);
        return openWith(cmd('mpv_open', args), gen);
      }
      // 冷启动竞态：setup 的 mpv 初始化是后台线程，用户可能在它完成前就点了开片；
      // 上一次初始化失败时（mpv://init-error）也是这条路。**必须串行**：mpv_open 打到
      // 未初始化的内核会直接报「mpv 还没初始化」，串行才能自愈。
      diag('mpv-open-wait-init', {});
      var initP = cmd('mpv_init');
      if (!initP || typeof initP.then !== 'function') return openWith(cmd('mpv_open', args), gen);
      return initP.then(
        function () {
          // 初始化期间用户又换了一部：这次 opening 已经作废，别再 loadfile（会把新片顶掉）
          if (gen !== openGen) {
            diag('mpv-open-stale', { gen: gen, now: openGen });
            endLoadGuard(gen);
            return null;
          }
          cmd('mpv_play');
          scheduleTracks(gen);
          return openWith(cmd('mpv_open', args), gen);
        },
        function (err) {
          endLoadGuard(gen);
          // 初始化失败的原因由 Rust 原样给（找不到 mpv.exe / 连不上管道），
          // 交给 video:error 分支显示，别在这里吞掉。
          onError('mpv 初始化失败：' + err);
          return null;
        }
      );
    },
    timePos: function () {
      return estimateTime();
    },
    duration: function () {
      return cache.duration;
    },
    paused: function () {
      return cache.paused;
    },
    eof: function () {
      return cache.eof;
    },
    playing: function () {
      return !cache.paused && !cache.eof;
    },
    buffering: function () {
      return !!cache.buffering;
    },
    play: function () {
      cache.paused = false;
      cache.ended = false;
      cache.eof = false;
      cache.at = now(); // 从这一刻起按倍速外推
      return cmd('mpv_play');
    },
    pause: function () {
      // 先把「还在播」状态下外推出来的当前位置钉住，再切暂停：
      // 反过来的话 estimateTime() 会因为 paused=true 直接返回旧值，画面会往回跳一小截。
      var t = estimateTime();
      cache.paused = true;
      cache.time = t;
      cache.at = now();
      return cmd('mpv_pause');
    },
    seekTo: function (t) {
      var target = toNum(t);
      if (target === null) return undefined;
      if (target < 0) target = 0;
      if (cache.duration > 0 && target > cache.duration) target = cache.duration;
      // 时间戳不动：mpv 真正到位之前 timePos() 还是旧位置，这样垫片能靠「离目标太远」
      // 把迟到帧丢掉；UI 上钉在目标由垫片自己负责。
      seekReq.active = true;
      seekReq.target = target;
      seekReq.at = now();
      cache.seeking = true;
      cache.ended = false;
      return cmd('mpv_seek_to', { seconds: target });
    },
    setRate: function (r) {
      var v = toNum(r);
      if (v === null || v <= 0) return undefined;
      // 换倍速前先按旧倍速算出当前位置，再重锚；否则外推会拿新倍速去乘旧时长，
      // 2x 切 1x 的那一拍画面会往前窜一截。
      var t = estimateTime();
      cache.rate = v;
      cache.time = t;
      cache.at = now();
      return cmd('mpv_set_rate', { v: v });
    },
    rate: function () {
      return cache.rate;
    },
    setVolume: function (v) {
      var x = toNum(v);
      if (x === null) return undefined;
      x = clamp(x, 0, 100);
      cache.volume = x;
      return cmd('mpv_set_volume', { v: x });
    },
    volume: function () {
      return cache.volume;
    },
    setMute: function (b) {
      cache.muted = !!b;
      return cmd('mpv_set_mute', { muted: cache.muted });
    },
    muted: function () {
      return cache.muted;
    },
    /** 同步读缓存的 track-list（mpv track-list 原样结构，元素有 id/type/codec/lang/title/external…） */
    tracks: function () {
      return cache.tracks.slice();
    },
    vid: function () {
      return cache.vid;
    },
    aid: function () {
      return cache.aid;
    },
    sid: function () {
      return cache.sid;
    },
    setVid: function (id) {
      cache.vid = normTrackId(id);
      return cmd('mpv_set_vid', { vid: trackArg(cache.vid) });
    },
    setAid: function (id) {
      cache.aid = normTrackId(id);
      return cmd('mpv_set_aid', { aid: trackArg(cache.aid) });
    },
    setSid: function (id) {
      cache.sid = normTrackId(id);
      var p = cmd('mpv_set_sid', { sid: trackArg(cache.sid) });
      // 切字幕轨会改 track-list 的 selected 标记，菜单要跟着重画
      setTimeout(syncTracks, 300);
      return p;
    },
    addSub: function (path, select) {
      // select=true 立即切过去；false 只登记（Rust 翻成 sub-add <path> auto）
      var p = cmd('mpv_add_sub', { path: String(path), select: select !== false });
      setTimeout(syncTracks, 300);
      return p;
    },
    addAudio: function (path) {
      var p = cmd('mpv_add_audio', { path: String(path) });
      setTimeout(syncTracks, 300);
      return p;
    },
    setSubDelay: function (seconds) {
      var v = toNum(seconds);
      if (v === null) return undefined;
      cache.subDelay = v;
      return cmd('mpv_set_sub_delay', { sec: v });
    },
    setSubScale: function (scale) {
      var v = toNum(scale);
      if (v === null) return undefined;
      cache.subScale = v;
      return cmd('mpv_set_sub_scale', { x: v });
    },
    setSubVisible: function (visible) {
      cache.subVisible = !!visible;
      return cmd('mpv_set_sub_visible', { visible: cache.subVisible });
    },
    setSubPos: function (pos) {
      var v = toNum(pos);
      if (v === null) return undefined;
      cache.subPos = v;
      return cmd('mpv_set_sub_pos', { pct: v });
    },
    /** 换片必须调：mpv 的 sid 是黏性 option，上一部的手动轨号（甚至 sid=no）会带到下一部 */
    setSidAuto: function () {
      cache.sid = 'auto';
      var p = cmd('mpv_set_sid_auto');
      setTimeout(syncTracks, 300);
      return p;
    },
    setSubColor: function (color) {
      cache.subColor = color == null ? '' : String(color);
      return cmd('mpv_set_sub_color', { color: cache.subColor });
    },
    setSubBorder: function (size) {
      var v = toNum(size);
      if (v === null) return undefined;
      cache.subBorder = v;
      return cmd('mpv_set_sub_border', { size: v });
    },
    /** 画面适配（Rust 的 mpv_set_panscan）：0 = 留黑边，1 = 裁剪填满 */
    setPanscan: function (v) {
      var x = toNum(v);
      if (x === null) return undefined;
      x = clamp(x, 0, 1);
      cache.panscan = x;
      return cmd('mpv_set_panscan', { v: x });
    },
    /** 画面适配（Rust 的 mpv_set_aspect_override）：>0 = 拉伸到该宽高比；<=0 = 恢复自动。
     *  Rust 把 0/负数映射成 mpv 的 "no"，**不能自己传 mpv 的 0**（0 是「方形像素」不是自动）。 */
    setAspectOverride: function (aspect) {
      var x = toNum(aspect);
      if (x === null) return undefined;
      if (x < 0) x = 0;
      cache.aspectOverride = x;
      return cmd('mpv_set_aspect_override', { aspect: x });
    },
    stop: function () {
      cmd('mpv_stop');
      resetForStop();
    },
    videoWidth: function () {
      return cache.width;
    },
    videoHeight: function () {
      return cache.height;
    },
    hwdec: function () {
      return cache.hwdec;
    },
    mediaTitle: function () {
      return cache.mediaTitle;
    },
    /** 桌面诊断面：手机仓那边是 vo/attaches 之类的字符串，这里返回完整镜像快照 */
    debug: function () {
      return {
        source: channels.source, // 'event' | 'poll'
        eventListening: channels.listening,
        pollFallback: channels.polling,
        lastPushAgoMs: lastPushAt ? Math.round(now() - lastPushAt) : -1,
        valid: cache.valid,
        ready: cache.ready,
        time: cache.time,
        timeExtrapolated: estimateTime(),
        duration: cache.duration,
        paused: cache.paused,
        ended: cache.ended,
        eof: cache.eof,
        rate: cache.rate,
        volume: cache.volume,
        muted: cache.muted,
        seeking: cache.seeking,
        seekTarget: seekReq.active ? seekReq.target : null,
        buffering: cache.buffering,
        width: cache.width,
        height: cache.height,
        hwdec: cache.hwdec,
        mediaTitle: cache.mediaTitle,
        error: cache.error,
        vid: cache.vid,
        aid: cache.aid,
        sid: cache.sid,
        openGen: openGen,
        openSilenceLeftMs: Math.max(0, Math.round(silenceUntil - now())),
        loadGuardLeftMs: Math.max(0, Math.round(loadGuardUntil - now())),
        sawEofFalseSinceOpen: sawEofFalseSinceOpen,
        panscan: cache.panscan,
        aspectOverride: cache.aspectOverride,
        sub: {
          delay: cache.subDelay,
          scale: cache.subScale,
          visible: cache.subVisible,
          pos: cache.subPos,
          color: cache.subColor,
          border: cache.subBorder
        },
        trackCount: cache.tracks.length
      };
    }
  };

  root.DesktopMpv = bridge;

  // ---------------------------------------------------------------- 接线层
  function attach() {
    var s = ensure();
    s.provider = makeProvider(); // art 重建时 attach 会被再调一次，provider 无状态、直接换掉
    // 手机仓的 Kotlin 用 evaluateJavascript 调这两个全局函数；桌面改成事件驱动，
    // 但保留同名钩子：Rust 若想直接 eval 也能用，两份实现互不冲突。
    root.__mpvFileLoaded = function (payload) {
      onFileLoaded(payload);
    };
    root.__mpvEndFile = function (reason) {
      onEndFile(reason);
    };
    // 页面重载 / 播放器重建时事件流是空的，先主动拉一次状态与轨道表，
    // 否则第一次 open 之前 art 拿到的是一个全零的镜像。
    sync();
    syncTracks();
    return s;
  }

  function open(path, startAt) {
    ensure();
    // 垫片的时间轴要靠 art.url 换源（shim 的 src setter 会清时间），
    // 这里只负责把片源交给 mpv。调用顺序与手机仓一致：先 open，再 setVideoFromUrl。
    return bridge.open(path, startAt);
  }

  function close() {
    bridge.stop();
    // 垫片暂停态不发 timeupdate，但「停止」之后还得让 art 收到一次 pause，
    // 否则控制条的播放/暂停图标不会复位。
    if (shim) shim.emit('pause');
  }

  function sync() {
    // 主动拉一次真实状态（异步落地），同时立刻让垫片按缓存拍一拍
    var p = cmd('mpv_status');
    if (p && typeof p.then === 'function') {
      p.then(
        function (st) {
          if (st && typeof st === 'object') {
            lastPushAt = now();
            pushState(st);
          }
        },
        function () {}
      );
    }
    if (shim) shim.sync();
    return shim ? shim.state : null;
  }

  /** 宿主子窗口矩形（物理像素）。index.html 在 resize / 全屏 / fit / 画面尺寸变化时调 */
  function setVideoRect(x, y, w, h) {
    var r = { x: Math.round(toNum(x) || 0), y: Math.round(toNum(y) || 0) };
    r.w = Math.max(0, Math.round(toNum(w) || 0));
    r.h = Math.max(0, Math.round(toNum(h) || 0));
    return cmd('mpv_set_video_rect', r);
  }

  /** 播放页显示 mpv 画面（离开播放页要藏起来，否则最后一帧挂在首页下面） */
  function setVideoVisible(visible) {
    return cmd('mpv_video_visible', { visible: !!visible });
  }

  root.DesktopNativePlayer = {
    /** 传给 Artplayer 的 option.proxy：用法 `proxy: DesktopNativePlayer.proxy()` */
    proxy: function () {
      return function () {
        return ensure().video;
      };
    },
    attach: attach,
    open: open,
    close: close,
    /** 显式初始化 mpv（幂等）。setup 已自动初始化，这里是「上次失败后重试」和预热入口 */
    init: function () {
      return cmd('mpv_init');
    },
    provider: makeProvider,
    sync: sync,
    seek: function (t) {
      return shim ? shim.seek(t) : 0;
    },
    state: function () {
      return shim ? shim.state : null;
    },
    stats: function () {
      return shim ? shim.stats : null;
    },
    /** 同步读：mpv track-list（空数组 = 还没拉到） */
    tracks: function () {
      return root.DesktopMpv.tracks();
    },
    /** 订阅 track-list 变化（换片 / sub-auto 拉起外挂轨 / 换轨都会触发）。
     *  fn 收到的是 mpv track-list 原样数组的副本；返回取消订阅函数。 */
    onTracks: function (fn) {
      if (typeof fn !== 'function') return function () {};
      trackListeners.push(fn);
      return function () {
        for (var i = trackListeners.length - 1; i >= 0; i--) {
          if (trackListeners[i] === fn) trackListeners.splice(i, 1);
        }
      };
    },
    videoWidth: function () {
      return cache.width;
    },
    videoHeight: function () {
      return cache.height;
    },
    hwdec: function () {
      return cache.hwdec;
    },
    mediaTitle: function () {
      return cache.mediaTitle;
    },
    /** 手动让 art 重算矩形（等价垫片的 emit('loadedmetadata')） */
    notifyResize: function () {
      if (shim) shim.notifyResize();
    },
    // 桌面独有：mpv 的画面是 WebView 底下的宿主子窗口，几何与显隐必须由前端驱动
    setVideoRect: setVideoRect,
    setVideoVisible: setVideoVisible,
    /** 桥面本体（= window.DesktopMpv），方便集成方按名取用 */
    mpv: bridge
  };
})(window);
