---
name: bilibili-danmaku-fetch
description: 给只知道片名或只有 av/BV/ep 号的 agent：用自己已登录的 B 站 cookie，抓取指定视频、番剧或电影的弹幕并写成播放器可用的 XML。附录提供只依赖 Python 标准库的单文件工具。接口行为于 2026-12-19 验证。
---

# 抓取指定视频的 B 站弹幕

## 0. 先看结论

- **抓取方式**：Python 直接请求 B 站官方弹幕接口 `api.bilibili.com/x/v2/dm/web/seg.so`（protobuf 分片，每片 360 秒），解析、去重、排序后写出 B 站格式 XML。
- **需要你自备**：Python 3 运行环境，以及一个已登录 B 站账号的 cookie。脚本从环境变量 `BILI_COOKIE` 或 `BILI_COOKIE_FILE` 读取它。
- **工具**：把附录 A 的完整代码保存成 `bili_dm_tool.py` 即可运行，只用 Python 标准库，无需安装依赖。
- **交付物**：`<本地视频主文件名>.xml`，弹弹play 可直接加载；要与视频**同目录、同主文件名**才会自动挂载。PotPlayer 不原生认 XML（需要 ASS 字幕层），不在本文范围。
- **原则**：只抓用户点名的那一部/那一集，不顺手批量抓整季；不替用户拍板有歧义的片名；不把访客池或残缺结果当完整交付。

| 手里的信息 | 怎么走 | 入口 |
|---|---|---|
| BV 号 | UGC 普通投稿，直接抓 | `fetch --bv`（3.1） |
| av 号 | 脚本内部用官方 `view?aid=` 换成 BV 再抓 | `fetch --av`（3.2） |
| ep_id（PGC 单集全局 ID） | 番剧/国创/电影/纪录片单集，直接抓 | `fetch --ep`（3.3） |
| season_id + 第几集 | 先列集数映射，再按正片序号抓 | `fetch --season ... --list`（3.4） |
| 只有片名 | 先解析成上面某个 ID，再回到 3.1～3.4 | 第 4 节 |

---

## 1. 自行准备运行条件

需要三样：

1. **Python 3**（在 3.13 上验证通过；只用 `urllib/json/gzip/zlib/xml` 等标准库，无需 pip install）。
2. **一个已登录 B 站账号的 cookie**。脚本支持两种注入方式，二选一：
   - `BILI_COOKIE`：完整 Cookie 请求头字符串，建议把 `SESSDATA`、`buvid3`、`buvid4`、`b_nut` 等浏览器已登录状态下请求 `bilibili.com` 时带的字段整条给它。
   - `BILI_COOKIE_FILE`：一个 Netscape 格式（每行制表符分隔、7 列 `domain/flag/path/secure/expiry/name/value`）的 `cookies.txt` 路径，通常是浏览器 cookie 导出插件产出的格式；带 `#HttpOnly_` 前缀的行也能读。
3. **一个可写的输出目录**（给 `--outdir`；`--list`、`search`、`parts`、`check`、`verify` 不写文件）。

设置环境变量（以 PowerShell 为例；Git Bash 用 `export 名字='值'`）：

```powershell
$env:PYTHONIOENCODING = 'utf-8'          # 只为控制台中文不乱码
$env:BILI_COOKIE = '<你自己的完整 Cookie 请求头>'
# 或者用 cookie 文件：
# $env:BILI_COOKIE_FILE = '<你自己的 cookies.txt 路径>'
```

```bash
# Git Bash 写法
export PYTHONIOENCODING=utf-8
export BILI_COOKIE='<你自己的完整 Cookie 请求头>'
# 或者：export BILI_COOKIE_FILE='/path/to/cookies.txt'
```

> cookie 等同登录凭据：只放在你自己的环境变量或本地文件里，不要写进文档、仓库、聊天记录或发给第三方。脚本不会打印 cookie。cookie 过期就重新登录后再取。

**先检查登录态，每次都要：**

```powershell
python bili_dm_tool.py check
```

- 正常输出 `login=True vip=1`，退出码 0，才能继续。
- `seg.so` 对未登录**不会报错**，只会静默给访客池，数量约为登录态的 1/10～1/20。所以看到 `login=False`（退出码 1）时：**停手，重新准备已登录的 cookie**，不要拿访客数据交付，也不要在未登录时反复抓。
- 没设环境变量时脚本直接退出并提示缺少什么。

---

## 2. 准备工具

把**附录 A 的完整 Python 代码**原样保存为自己工作目录下的 `bili_dm_tool.py`。以下命令都假设当前目录里有这个文件。子命令一览：

| 子命令 | 作用 | 联网 | 写文件 |
|---|---|---|---|
| `check` | 检查 cookie 登录态 | 是 | 否 |
| `search pgc\|video "<关键词>"` | 按名字搜官方片源 / UP 主投稿 | 是 | 否 |
| `parts --bv ... \| --av ...` | 看 UGC 稿件的分 P、cid、时长 | 是 | 否 |
| `fetch ... --list` | 看 PGC 季的集数映射（E 号、ep_id、cid） | 是 | 否 |
| `fetch ... --outdir ...` | 抓弹幕、写 XML、自动严格校验 | 是 | 只写 `--outdir` |
| `verify <xml或目录>` | 独立校验已写出的 XML | 否 | 否 |

---

## 3. 情况 B：已知 av / BV / ep 号

这一类不需要搜索，直接对号抓。示例里尖括号是占位符，换成实际值；输出目录与文件名换成用户要的。

### 3.1 给的是 BV 号 → `fetch --bv`

```powershell
# 先看稿件标题、分 P、时长（可选，不写文件）
python bili_dm_tool.py parts --bv "<BV号或含BV号的视频链接>"

# 抓取。--name 是本地视频去掉扩展名的主文件名
python bili_dm_tool.py fetch --bv "<BV号>" --outdir "<输出目录>" --name "<本地视频主文件名>"

# 多 P 投稿只要其中一 P
python bili_dm_tool.py fetch --bv "<BV号>" --part 3 --outdir "<输出目录>" --name "<本地视频主文件名>"
```

- `--bv` 接受纯 BV 号，也接受整条视频链接（脚本用正则 `BV[0-9A-Za-z]{10}` 提取）。
- **`--name` 的作用**：B 站标题和本地文件名常常不同（本地可能是整理后的剧名集号）。不传时脚本用 B 站标题命名；播放器要自动挂载请主动传本地视频的真实主文件名。标题里 `/ : \ * ? " < > |` 会被换成全角，避免路径被切开。
- **多 P 行为**：`pages[]` 里的每一 P 是独立弹幕池。**不给 `--part` 会抓全部 P**，每 P 写一个 XML（自动名 `<标题>.P<page>.xml`）；只要一 P 就用 `--part N`（N 是该 P 的 `page` 序号，1 起，从 `parts` 输出里看）。全要时不要传 `--name`：脚本发现本次会输出多个 XML 且带了 `--name` 会直接报错拒绝，防止同名互相覆盖。
- 多 P 投稿若用户要的是**拼成一条连续时间轴的一集**：本文工具不做跨 P 合并（那需要按 `pages[]` 前序各段时长累加偏移，不能按平均时长乘下标），本文只负责每 P 各自的弹幕池。
- `parts` 输出里的 `cid` 是这一 P 的弹幕池 ID，`stat.danmaku` 是官方历史累计，仅作参照。

### 3.2 给的是 av 号 → `fetch --av`

`av` 号不用自己换算，脚本内部会请求官方 `https://api.bilibili.com/x/web-interface/view?aid=<数字>` 拿到对应的 `bvid`，然后走与 3.1 完全相同的 UGC 流程：

```powershell
python bili_dm_tool.py parts --av 170001          # 只读查看；170001 只是示例，换成目标的 av 号
python bili_dm_tool.py fetch --av 170001 --part 1 --outdir "<输出目录>" --name "<本地视频主文件名>"
```

- `--av` 传数字或 `av170001` 这种写法都行（脚本取其中的数字）；从视频链接里取时只要把 `av` 后面的数字给它。
- 同样是多 P 默认全抓，只要一 P 加 `--part N`；`--name` 只允许本次只输出一个 XML。
- 若接口返回 `code=62002` 之类稿件不可见，脚本报错退出；不要把它当成"这个视频没有弹幕"去交付空文件。

### 3.3 给的是 ep_id → `fetch --ep`

ep_id 是番剧/国创/电影/纪录片等 PGC 内容的**单集全局 ID**（视频页链接里 `ep` 后面的数字，或搜索结果的 `eps[].id`）。它**不是集数**：「第 10 集」里的 10 不是 ep_id。

```powershell
# 只读：看它属于哪一季、在映射表里是哪个 E 号（不写文件）
python bili_dm_tool.py fetch --ep "<ep_id>" --list

# 抓这一集
python bili_dm_tool.py fetch --ep "<ep_id>" --outdir "<输出目录>" --name "<本地视频主文件名>"
```

- 正片在 `episodes[]` 里，默认输出名 `E<正片序号>.xml`。
- **SP / 花絮 / 导演剪辑版在 `result.section[]` 里，不在 `episodes[]`**；脚本会自动继续查 `section[]`，这类默认输出 `sp_<ep_id>.xml`。有些花絮走 `pgc/season/episode/web/info?ep_id=` 会返回 code 0 但内容为空，不能据此判断不存在。
- 请求 PGC 时 Referer 自动设为 `https://www.bilibili.com/bangumi/play/ep<ep_id>`，不用手改。

### 3.4 给的是 season_id 或「某番第 N 集」→ `fetch --season ... --list`

```powershell
# 第一步：只读列映射。输出形如：
# season: <季标题> | raw episodes[] <原始条数> | 正片 <过滤后条数> | trailers/short dropped <丢弃条数>
# E<N>  ep_id=<ID>  cid=<CID>  dur=<毫秒换算的秒数>s  badge=<会员/空>  <本集标题或版本名>
python bili_dm_tool.py fetch --season "<season_id>" --list

# 第二步：按正片序号抓（--from-ep / --to-ep 是闭区间，只抓一集就写同一个数）
python bili_dm_tool.py fetch --season "<season_id>" --from-ep <N> --to-ep <N> --outdir "<输出目录>" --name "<本地视频主文件名>"

# 也可以拿 --list 里该行的 ep_id 改走 3.3
```

- **E 号 = 正片序号，不是 `episodes[]` 的原始下标**：脚本会丢掉 `badge == "预告"` 或 `duration < 300s`（接口里是毫秒）的条目后从 1 重新编号。预告会混在正片列表里，用原始下标对集号会让后面的集整体错位。短剧可加 `--min-duration 120` 放宽秒数阈值。
- `episodes[]` 的长度、顺序和下标是活的（预告会被清理或转正），**每次现跑 `--list` 现算**，不要复用上次存下的映射表。
- 只用 `season_id=` 或 `ep_id=` 定位季，`media_id=` 不保证可用（会回 -404）；脚本已按前两者写。
- **同一季有多个电影版本时按版本名选，不按时长选**：`--list` 每行末尾显示该集的 `show_title`（如原版/配音/普通话/方言版等）。配音版可能比原版还长几秒，但弹幕池只有原版的零头。用户没指明版本且看不出该选哪个时，把各版本列出来问用户。
- 默认命名 `--naming plain` 写 `E<N>.xml`；`--naming series` 写 `<季标题>.S01E<N>.xml`，加 `--style series-dot` 则写 `<季标题>.E<N>.xml`。本次输出多集时不要传 `--name`（脚本会报错拒绝），用 `--naming` 自动命名或一集一集抓。`--name` 只在本次恰好输出一个 XML 时生效。

---

## 4. 情况 A：只知道片子名字

目标：**把名字可靠地解析成一个 season_id / ep_id / BV，再回到第 3 节的命令**。不要拿第一个搜索结果直接开抓——同名投稿、解说、切片、伴奏、配音版很多，抓错池子等于白干。

### 4.1 先判断用户要的是哪种内容

- 「番剧 / 国创 / 电影 / 电视剧 / 纪录片正片」→ 优先找**官方 PGC 片源**（弹幕池通常最大，时间轴与正片对齐）。
- 「某 UP 主的视频 / 某个投稿」或官方没有版权 → 走 **UGC 投稿**。UGC 重温上传拿到的是**那个上传版自己的弹幕池**，通常远少于官方页，交付时要说明。
- 名字里带「第 N 集 / 第 N 季 / 剧场版 / 国语版」等限定，解析时一并带上。

### 4.2 用脚本在线搜（自动处理 WBI 签名）

```powershell
# 找官方片源：一次查两组（番剧/国创 + 电影/纪录片/电视剧等）
python bili_dm_tool.py search pgc "<片名关键词>"

# 找 UP 主投稿
python bili_dm_tool.py search video "<片名关键词>"
```

B 站搜索接口现在需要 **WBI 签名**：脚本每次先从 `nav` 接口取 `wbi_img` 的 `img_url` / `sub_url` 两个 key，按固定的 64 位混淆表拼出 32 位 mixin key，再给参数加 `wts` 时间戳、排序、urlencode、拼 mixin 后取 md5 作为 `w_rid`，请求 `x/web-interface/wbi/search/type`。旧的、不带签名的 `search/type?...&search_type=media_bangumi|media_ft` 不可靠（可能直接回 HTML 被当成 0 命中）。key 会轮换，所以脚本每次现取，不要写死。

输出怎么看：

```text
# search pgc
[media_bangumi] 命中 N 条:
  season_id=<季ID>  <类型如 国创/番剧>  《<标题>》  更新=<状态>  单集数=<原始条数>  前几个=[(<ep_id>, '<版本或集名>'), ...]
[media_ft] 命中 M 条:
  season_id=<季ID>  <类型如 电影/纪录片>  《<标题>》  更新=<上映或更新信息>  单集数=<原始条数>  前几个=[(<ep_id>, '<版本名>'), ...]

# search video
UGC 投稿命中 N 条（第 1 页）:
  BV<...>  aid=<...>  时长=<mm:ss>  UP=<作者>  播放=<播放量>  <标题>
```

- `pgc` 模式下：`season_id` → 走 3.4；`前几个=[(ep_id, 名称)]` 里的 `ep_id` → 可走 3.3。同一片名往往只在两组中的一组命中，所以两组都要查。
- 搜索输出里的`单集数`是索引原始条数，**可能包含预告/花絮，不等于正片集数**；`前几个` 只显示前 3 个；最终选集映射一律以 `fetch --season <id> --list` 的过滤结果为准。
- `video` 模式下：`bvid`（或 `aid`）→ 走 3.1。时长、UP 主、播放量用来判断是不是正片。片名搜索出来一堆同名解说/混剪/切片是常态，不是正片。

### 4.3 从候选到命令的决策规则

1. **唯一且明确**（例如用户说「某官方番剧第 N 集」，官方结果唯一）→ 取 `season_id`，先 `--list` 核对第 N 集对应的 E 号行，再按 3.4 抓；或直接用该行 `ep_id` 按 3.3 抓。输出文件用脚本给的名字或 `--name` 对齐本地文件名。
2. **多个候选 / 同名不同版本 / 用户说电影但只搜到 UGC 解说** → **不要替用户拍板**。列出候选（标题、类型、年份或时长、UP 主或 season_id、单集数）让用户选。只有用户明确说「你挑最匹配的官方正片」时才可自行选明显更匹配的官方条目。
3. **PGC 两组都 0 条** → 可能是没有官方版权，也可能是别名/译名不同。换官方译名、原名、去掉副标题再搜一次；仍为 0 就如实告诉用户「没有搜到官方片源」，用户接受再看 `search video` 的上传版，并说明那是上传版自己的池子。
4. **搜索报错**（退出信息带 `code=` 或请求失败）→ 如实报告错误，不要当成「没有这部片」，也不要循环猛刷。稍后重试一次，或请用户直接提供 BV/ep/season 号走第 3 节。
5. 搜索只列指定页（默认第 1 页）的结果；用户给得出年份、UP 主、演员等辨识信息就并进关键词，找不到可尝试翻页 `--page 2`。

---

## 5. 抓取中与交付前的核对

### 5.1 运行时看三样

```text
login=True vip=1
<BV> | <标题> | <K> part(s) | stat.danmaku=<官方历史累计>
P1 <分段标题> dur=<秒>s cid=<cid>
  danmaku <N>  per-segment [<第1片条数>, <第2片条数>, ...]
  -> <输出路径>  <d> nodes verified: <N>
```

- **`login=True`**：必须是 True，否则脚本直接警告并退出。
- **`per-segment [...]`**：每片条数，共 `ceil(duration/360)` 片。**某片为 0 要警惕**：HTTP 层已内置 3 次重试，仍为 0 通常是被风控/超时丢了这片，不是「这段没人发弹幕」。不要直接当完整交付；隔一会儿重抓该集；仍是 0 就在交付里点名缺哪片。整集 `danmaku 0` 基本就是失败。
- **`<d> nodes verified: N`**：脚本写出后已用 Python 标准库 `xml.etree.ElementTree` 严格解析并核对节点数；不等会直接抛错。每片条数正常、总数与节点数一致才算这一步过。

### 5.2 独立校验

```powershell
python bili_dm_tool.py verify "<xml文件或目录>"
# 需要核对这份 XML 是否属于期望的 cid 时：
python bili_dm_tool.py verify "<文件>" --expect-cid "<期望的cid>"
```

每份文件打印 `ok   文件名  N <d>  chatid=<cid>`，最后汇总 `0 failing`、退出码 0 才算通过。它检查：严格 XML 解析器能读、`<d>` 节点数 == `<d` 起始标签数（防截断）、XML 1.0 禁止的控制字符为 0、可选的 `chatid` 核对。有 `FAIL` 时退出码非 0，把问题如实回报，不要手工改 XML 凑。

### 5.3 交付口径

- **位置和名字**：`--outdir` 指到用户视频所在目录，`--name` 给本地视频真实主文件名。只被要求「抓某视频的弹幕」而没说放哪时，先问清或明确告诉用户输出到了哪个目录；不要默认丢在脚本目录。
- **报告实际条数，不承诺「全部历史弹幕」**：`seg.so` 给的是**当前弹幕池**；官方 `stat.danmaku` 是历史累计，当前池比它少几成是正常的。交付时写「当前弹幕池 N 条」，说明 `per-segment` 有没有 0 片、是不是 UGC 上传版。
- **报告选了什么**：片名、用到的 ID（BV/aid 或 season_id/ep_id）、抓的是哪一集（E 号与 cid）、文件完整路径、条数。若按名字搜出多个候选，写明最终选的是哪一个以及为什么。
- **覆盖已有 XML**：脚本对同名文件直接原地覆盖，不先删除重建。目标已存在且用户没说要更新时，先确认再覆盖。
- **数据如实**：在线抓到的每条弹幕带 `progress/mode/fontsize/color/ctime/dmid/content`，报告以实际写入的为准。用户问「比之前又多了哪几条」是另一件事：应按 dmid 做集合差比较当前池与旧 XML，把新增和消失的都列出来，不能用时间窗口切。

---

## 6. 常见坑速查

| 坑 | 后果 | 做法 |
|---|---|---|
| 不检查登录态直接抓 | 静默拿到 1/10～1/20 的访客池 | 每次先 `check`；`login=False` 停手让 cookie 恢复登录态 |
| 把 cookie 写进文档/日志/发给别人 | 账号登录态泄露 | 只放自己的环境变量或本地 cookie 文件；脚本不打印它 |
| cookie 只有零散字段或已过期 | `login=False` 或搜索失败 | 用浏览器已登录状态的完整 Cookie 头，或重新导出的 cookies.txt |
| UGC 多 P 不传 `--part` | 全部 P 都抓，可能几十个文件 | 只要一集就 `--part N`；先 `parts` 看分 P |
| 多个输出时传 `--name` | 同名互相覆盖 | 脚本已直接拒绝；单目标才用 `--name`，多集用 `--naming` |
| 用 `episodes[]` 原始下标当集号 | 有预告时整季错位 | 用 `fetch --season ... --list` 的 E 号（已过滤预告和超短条目） |
| 把「第 N 集」当 ep_id | 抓错或找不到 | `--ep` 只收 ep_id；集数用 `--season` + `--from-ep/--to-ep`，或 `--list` 后取 ep_id |
| 电影按最长时长选版本 | 选中配音版，弹幕只有零头 | 按 `show_title` 版本名选；拿不准问用户 |
| 片名搜索第一个结果就抓 | 抓到解说/切片/伴奏的池子 | 先分 PGC 还是 UGC；候选对不上就列给用户选 |
| 用不带 WBI 签名的旧 PGC 搜索 | 返回 HTML/空，误以为没版权 | 用脚本的 `search`；两组都 0 再换别名复核 |
| 某片 `per-segment` 为 0 | 结果不完整 | 重抓；仍缺就在交付里写明缺哪片，不报「已抓全」 |
| 拿当前池条数对页面累计数 | 误以为抓漏 | 说明当前池 vs 历史累计，报告实际抓到数 |
| 不传 `--name` 直接交付 | XML 叫 B 站标题，播放器不自动挂载 | `--outdir` 指视频目录，`--name` 用本地视频主文件名 |
| `--outdir` 不明确 | 文件散落 | `fetch` 强制要求 `--outdir`；没给用户目标就先确认 |
| PowerShell 中文输出乱码 | 误以为数据坏了 | `$env:PYTHONIOENCODING='utf-8'`；校验用脚本不要用 `[xml](Get-Content -Raw)` 读 UTF-8 |

---

## 附录 A：完整单文件工具 `bili_dm_tool.py`

```python
#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""B 站弹幕抓取单文件工具（仅用 Python 标准库）。

登录凭据由使用者自备，脚本只从环境变量读取：
  BILI_COOKIE       完整 Cookie 请求头，例如 "SESSDATA=...; buvid3=...; ..."
  BILI_COOKIE_FILE  Netscape 格式 cookies.txt 的路径（二选一）

子命令：
  check                                      检查登录态
  search pgc   "关键词"                       按名字搜官方片源（番剧/国创/电影/纪录片）
  search video "关键词"                       按名字搜 UP 主投稿
  parts  --bv BV... | --av 123               查看 UGC 稿件的分 P
  fetch  --bv BV...  [--part N] ...          抓 UGC 投稿
  fetch  --av 170001 [--part N] ...          抓 UGC 投稿（av 号）
  fetch  --ep 12345 ...                      抓 PGC 单集（含 SP/花絮）
  fetch  --season 123 --list                 只列 PGC 季的集数映射，不写文件
  fetch  --season 123 --from-ep 5 --to-ep 5 ...  抓 PGC 指定正片序号
  verify <xml文件或目录> [--expect-cid CID]  独立校验已写出的 XML
"""
import argparse
import gzip
import hashlib
import html
import json
import os
import re
import sys
import time
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
import zlib

UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36")
SEG_SECONDS = 360
CTRL_RE = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f]")
MIXIN_TAB = [46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35,
             27, 43, 5, 49, 33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13,
             37, 48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4,
             22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36, 20, 34, 44, 52]


# ---------------------------------------------------------------- 登录凭据
def load_cookie():
    """从环境变量取 cookie。绝不把 cookie 打印出来。"""
    cookie = os.environ.get("BILI_COOKIE", "").strip()
    if cookie:
        return cookie
    path = os.environ.get("BILI_COOKIE_FILE", "").strip()
    if path and os.path.isfile(path):
        pairs = []
        with open(path, encoding="utf-8", errors="replace") as fh:
            for line in fh:
                line = line.strip()
                if line.startswith("#HttpOnly_"):
                    line = line[len("#HttpOnly_"):]
                elif not line or line.startswith("#"):
                    continue
                p = line.split("\t")
                if len(p) >= 7:
                    pairs.append((p[5], p[6]))
        if pairs:
            return "; ".join("%s=%s" % (k, v) for k, v in pairs)
    raise SystemExit("没有可用的登录凭据：请先设置环境变量 BILI_COOKIE（完整 Cookie 请求头）"
                     "或 BILI_COOKIE_FILE（Netscape 格式 cookies.txt 的路径）。")


# ---------------------------------------------------------------- 网络
def http_get(url, referer="", cookie="", tries=3, timeout=60):
    last = None
    for attempt in range(tries):
        try:
            headers = {"User-Agent": UA, "Accept-Encoding": "gzip, deflate"}
            if referer:
                headers["Referer"] = referer
            if cookie:
                headers["Cookie"] = cookie
            req = urllib.request.Request(url, headers=headers)
            with urllib.request.urlopen(req, timeout=timeout) as r:
                body = r.read()
                enc = (r.headers.get("Content-Encoding") or "").lower()
            if enc == "gzip":
                body = gzip.decompress(body)
            elif enc == "deflate":
                for wbits in (-15, 15, 47):
                    try:
                        body = zlib.decompress(body, wbits)
                        break
                    except zlib.error:
                        continue
            return body
        except Exception as exc:
            last = exc
            if attempt == tries - 1:
                raise RuntimeError("请求失败：%s（%r）" % (url.split("?")[0], last))
            time.sleep(1 + attempt)
    raise RuntimeError("请求失败：%r" % (last,))


def get_json(url, referer="https://www.bilibili.com/", cookie=""):
    return json.loads(http_get(url, referer, cookie))


def login_state(cookie):
    d = get_json("https://api.bilibili.com/x/web-interface/nav", cookie=cookie)
    data = d.get("data") or {}
    return bool(data.get("isLogin")), data.get("uname"), data.get("vipStatus")


# ---------------------------------------------------------------- 弹幕抓取
def read_varint(buf, i):
    result = shift = 0
    while True:
        b = buf[i]
        i += 1
        result |= (b & 0x7F) << shift
        if not b & 0x80:
            return result, i
        shift += 7


def parse_msg(buf):
    i = 0
    out = {}
    while i < len(buf):
        key, i = read_varint(buf, i)
        field, wire = key >> 3, key & 7
        if wire == 0:
            val, i = read_varint(buf, i)
        elif wire == 2:
            ln, i = read_varint(buf, i)
            val = buf[i:i + ln]
            i += ln
        elif wire == 5:
            val = buf[i:i + 4]
            i += 4
        elif wire == 1:
            val = buf[i:i + 8]
            i += 8
        else:
            raise ValueError("wire type %d" % wire)
        out.setdefault(field, []).append(val)
    return out


def parse_seg(buf):
    """seg.so 的 protobuf -> 弹幕 dict 列表。字段 8 是发送时间 ctime。"""
    top = parse_msg(buf)
    items = []
    for raw in top.get(1, []):
        m = parse_msg(raw)

        def one(k):
            v = m.get(k)
            if not v:
                return None
            return v[0].decode("utf-8", "replace") if isinstance(v[0], bytes) else v[0]

        content = one(7) or ""
        if not content.strip():
            continue
        items.append({"id": one(1), "progress": one(2) or 0, "mode": one(3) or 1,
                      "fontsize": one(4) or 25, "color": one(5) or 16777215,
                      "ctime": one(8) or 0, "content": content})
    return items


def segment_count(duration_s):
    return max(1, -(-int(duration_s) // SEG_SECONDS))


def fetch_episode(cid, aid, duration_s, cookie, referer):
    """抓一个 cid 当前弹幕池的全部分片 -> (items, per_segment_counts)。"""
    seen, items, per = set(), [], []
    for k in range(1, segment_count(duration_s) + 1):
        url = ("https://api.bilibili.com/x/v2/dm/web/seg.so?type=1&oid=%s"
               "&pid=%s&segment_index=%d" % (cid, aid, k))
        try:
            batch = parse_seg(http_get(url, referer, cookie))
        except Exception as exc:
            print("  seg %d failed: %r" % (k, exc))
            per.append(0)
            continue
        per.append(len(batch))
        for d in batch:
            if d["id"] in seen:
                continue
            seen.add(d["id"])
            items.append(d)
    items.sort(key=lambda d: d["progress"])
    return items, per


# ---------------------------------------------------------------- XML
def strip_ctrl(text):
    return CTRL_RE.sub("", text)


def to_xml(cid, items):
    rows = ['<?xml version="1.0" encoding="UTF-8"?><i>',
            "<chatserver>chat.bilibili.com</chatserver><chatid>%s</chatid>" % cid,
            "<mission>0</mission><maxlimit>1000000</maxlimit><state>0</state>",
            "<real_name>0</real_name><source>k-v</source>"]
    for d in items:
        content = html.escape(strip_ctrl(d["content"]), quote=False)
        rows.append('<d p="%.3f,%d,%d,%d,%d,0,0,%s">%s</d>'
                    % (d["progress"] / 1000.0, d["mode"], d["fontsize"], d["color"],
                       d["ctime"], d["id"], content))
    rows.append("</i>")
    return "\n".join(rows)


def write_xml(path, cid, items):
    """写盘并用标准 XML 解析器复验节点数；同名文件原地覆盖。"""
    text = to_xml(cid, items)
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
    with open(path, "w", encoding="utf-8", newline="\n") as fh:
        fh.write(text)
    tree = ET.parse(path)
    n = len(tree.getroot().findall("d"))
    if n != len(items):
        raise RuntimeError("XML 校验失败：<d> 节点 %d，期望 %d（%s）" % (n, len(items), path))
    return n


def safe_name(name):
    table = {"/": "／", ":": "：", "\\": "＼", "*": "＊", "?": "？",
             '"': "＂", "<": "＜", ">": "＞", "|": "｜"}
    return re.sub(r'[\\/:*?"<>|]', lambda m: table[m.group(0)], name).strip().strip(".")


# ---------------------------------------------------------------- 元数据
def aid_to_bv(aid, cookie):
    digits = re.sub(r"\D", "", str(aid))
    if not digits:
        raise SystemExit("--av 需要数字 av 号")
    d = get_json("https://api.bilibili.com/x/web-interface/view?aid=%s" % digits, cookie=cookie)
    if d.get("code") != 0:
        raise SystemExit("view(aid=%s) 失败：code=%s msg=%s" % (digits, d.get("code"), d.get("message")))
    return d["data"]["bvid"]


def ugc_parts(bv_arg, cookie):
    m = re.search(r"BV[0-9A-Za-z]{10}", bv_arg)
    if not m:
        raise SystemExit("无法从 %r 识别 BV 号" % bv_arg)
    bv = m.group(0)
    ref = "https://www.bilibili.com/video/%s" % bv
    d = get_json("https://api.bilibili.com/x/web-interface/view?bvid=%s" % bv, ref, cookie)
    if d.get("code") != 0:
        raise SystemExit("view(bvid=%s) 失败：code=%s msg=%s" % (bv, d.get("code"), d.get("message")))
    data = d["data"]
    return bv, data["aid"], data["title"], data.get("pages") or [], (data.get("stat") or {}).get("danmaku")


def season_episodes(cookie, season_id=None, ep_id=None):
    if season_id:
        url = "https://api.bilibili.com/pgc/view/web/season?season_id=%s" % season_id
    else:
        url = "https://api.bilibili.com/pgc/view/web/season?ep_id=%s" % ep_id
    d = get_json(url, "https://www.bilibili.com/", cookie)
    if d.get("code") != 0:
        raise SystemExit("season 接口失败：code=%s msg=%s" % (d.get("code"), d.get("message")))
    return d["result"]


def main_episodes(eps, min_duration_s=300.0):
    out = []
    for e in eps:
        badge = (e.get("badge") or "").strip()
        dur = (e.get("duration") or 0) / 1000.0
        if badge == "预告":
            continue
        if dur and dur < min_duration_s:
            continue
        out.append(e)
    return out


def find_episode(res, main, ep_id):
    for seq, e in enumerate(main, start=1):
        if str(e.get("ep_id")) == str(ep_id) or str(e.get("id")) == str(ep_id):
            return seq, e
    for sec in res.get("section") or []:
        for e in sec.get("episodes") or []:
            if str(e.get("ep_id")) == str(ep_id) or str(e.get("id")) == str(ep_id):
                return None, e
    return None, None


# ---------------------------------------------------------------- WBI 搜索
class Searcher:
    def __init__(self, cookie):
        self.cookie = cookie
        self.ref = "https://search.bilibili.com/"
        nav = get_json("https://api.bilibili.com/x/web-interface/nav", cookie=cookie)
        wbi = (nav.get("data") or {}).get("wbi_img") or {}
        try:
            raw = (wbi["img_url"].rsplit("/", 1)[-1].split(".")[0]
                   + wbi["sub_url"].rsplit("/", 1)[-1].split(".")[0])
        except Exception:
            raise SystemExit("拿不到 WBI key（nav 未返回 wbi_img），可能被风控或接口变动：%s" % nav.get("message"))
        self.mixin = "".join(raw[i] for i in MIXIN_TAB)[:32]

    def search(self, search_type, keyword, page=1):
        p = {"search_type": search_type, "keyword": keyword, "page": page, "wts": int(time.time())}
        q = urllib.parse.urlencode(sorted(p.items()))
        p["w_rid"] = hashlib.md5((q + self.mixin).encode()).hexdigest()
        url = "https://api.bilibili.com/x/web-interface/wbi/search/type?" + urllib.parse.urlencode(sorted(p.items()))
        d = get_json(url, self.ref, self.cookie)
        if d.get("code") != 0:
            raise RuntimeError("搜索接口 code=%s msg=%s" % (d.get("code"), d.get("message")))
        return (d.get("data") or {}).get("result") or []


def clean_title(s):
    return html.unescape(re.sub(r"<[^>]+>", "", s or "")).strip()


def cmd_search(args):
    cookie = load_cookie()
    try:
        s = Searcher(cookie)
        if args.kind == "video":
            res = s.search("video", args.keyword, args.page)
            print("UGC 投稿命中 %d 条（第 %d 页）:" % (len(res), args.page))
            for r in res:
                print("  %s  aid=%s  时长=%s  UP=%s  播放=%s  %s" % (
                    r.get("bvid"), r.get("aid"), r.get("duration"), r.get("author"),
                    r.get("play"), clean_title(r.get("title"))))
        else:
            for st in ("media_bangumi", "media_ft"):
                res = s.search(st, args.keyword, args.page)
                print("[%s] 命中 %d 条:" % (st, len(res)))
                for r in res:
                    eps = r.get("eps") or []
                    brief = [(e.get("id"), e.get("title")) for e in eps[:3]]
                    print("  season_id=%s  %s  《%s》  更新=%s  单集数=%d  前几个=%s" % (
                        r.get("season_id"), r.get("season_type_name"), clean_title(r.get("title")),
                        r.get("index_show"), len(eps), brief))
    except RuntimeError as exc:
        raise SystemExit(str(exc))


# ---------------------------------------------------------------- 子命令
def cmd_check(args):
    cookie = load_cookie()
    logged, _uname, vip = login_state(cookie)
    print("login=%s vip=%s" % (logged, vip))
    if not logged:
        print("WARNING: 访客状态。seg.so 不会报错，但只会给 1/10～1/20 的访客池；请先自行准备已登录的 cookie。",
              file=sys.stderr)
        return 1
    return 0


def cmd_parts(args):
    cookie = load_cookie()
    bv = aid_to_bv(args.av, cookie) if args.av else args.bv
    bv, aid, title, pages, stat = ugc_parts(bv, cookie)
    print("%s | aid=%s | %s | %d part(s) | stat.danmaku=%s" % (bv, aid, title, len(pages), stat))
    for p in pages:
        print("  P%s  cid=%s  dur=%ss  %s" % (p.get("page"), p.get("cid"), p.get("duration"), p.get("part") or ""))


def do_ugc(args, cookie, bv):
    bv, aid, title, pages, stat = ugc_parts(bv, cookie)
    if not pages:
        raise SystemExit("view 响应里没有 pages：" + bv)
    targets = pages
    if args.part:
        targets = [p for p in pages if int(p.get("page")) == args.part]
        if not targets:
            raise SystemExit("没有 P%d（这份投稿共 %d P）" % (args.part, len(pages)))
    if args.name and len(targets) > 1:
        raise SystemExit("这次会输出 %d 个 XML，不能共用 --name（会互相覆盖）：请加 --part 只抓一 P，或去掉 --name 用自动命名。" % len(targets))
    print("%s | %s | %d part(s) | stat.danmaku=%s" % (bv, title, len(pages), stat))
    ref = "https://www.bilibili.com/video/%s" % bv
    written = 0
    for p in targets:
        cid, dur = p["cid"], p.get("duration") or 0
        print("P%s %s dur=%ss cid=%s" % (p.get("page"), (p.get("part") or "")[:24], dur, cid))
        items, per = fetch_episode(cid, aid, dur, cookie, ref)
        print("  danmaku %d  per-segment %s" % (len(items), per))
        if args.name:
            name = safe_name(args.name)
        else:
            name = safe_name(title if len(pages) == 1 else "%s.P%s" % (title, p.get("page")))
        path = os.path.join(args.outdir, name + ".xml")
        n = write_xml(path, cid, items)
        print("  -> %s  <d> nodes verified: %d" % (path, n))
        written += 1
    print("\n%d file(s) written" % written)
    if stat and len(targets) == 1 and len(pages) == 1:
        print("site-reported cumulative stat.danmaku=%s（历史累计；当前池比它少是正常的）" % stat)


def cmd_fetch_pgc(args, cookie):
    res = season_episodes(cookie, season_id=args.season, ep_id=args.ep)
    eps = res.get("episodes") or []
    main = main_episodes(eps, args.min_duration)
    title = res.get("season_title") or "season"
    if args.list:
        print("season: %s | raw episodes[] %d | 正片 %d | trailers/short dropped %d"
              % (title, len(eps), len(main), len(eps) - len(main)))
        for i, e in enumerate(main, start=1):
            if args.from_ep and i < args.from_ep:
                continue
            if args.to_ep and i > args.to_ep:
                continue
            print("E%03d  ep_id=%s  cid=%s  dur=%ss  badge=%s  %s" % (
                i, e.get("ep_id"), e.get("cid"), (e.get("duration") or 0) // 1000,
                e.get("badge") or "", e.get("show_title") or e.get("long_title") or e.get("title") or ""))
        return
    if args.ep:
        seq, e = find_episode(res, main, args.ep)
        if not e:
            raise SystemExit("ep_id %s 不在这一季的 episodes[] 或 section[] 里" % args.ep)
        work = [(seq, e)]
    else:
        work = list(enumerate(main, start=1))
        if args.from_ep:
            work = [(i, e) for i, e in work if i >= args.from_ep]
        if args.to_ep:
            work = [(i, e) for i, e in work if i <= args.to_ep]
        if not work:
            raise SystemExit("筛选后没有可抓的集，先用 --list 看映射")
    if args.name and len(work) > 1:
        raise SystemExit("这次会输出 %d 个 XML，不能共用 --name：请缩到一集，或去掉 --name 改用 --naming。" % len(work))
    written = 0
    for seq, e in work:
        cid = e.get("cid")
        dur = (e.get("duration") or 0) / 1000.0
        ref = "https://www.bilibili.com/bangumi/play/ep%s" % e.get("ep_id")
        label = "E%03d" % seq if seq else "sp_%s" % e.get("ep_id")
        print("[%s] ep_id=%s cid=%s dur=%.0fs" % (label, e.get("ep_id"), cid, dur))
        items, per = fetch_episode(cid, e.get("aid") or cid, dur, cookie, ref)
        print("  danmaku %d  per-segment %s" % (len(items), per))
        if args.name:
            name = safe_name(args.name)
        elif args.naming == "series":
            base = safe_name(title)
            name = ("%s.S01E%03d" % (base, seq) if args.style == "series-e" else "%s.E%03d" % (base, seq)) if seq else "%s.%s" % (base, label)
        else:
            name = label
        path = os.path.join(args.outdir, name + ".xml")
        n = write_xml(path, cid, items)
        print("  -> %s  <d> nodes verified: %d" % (path, n))
        written += 1
    print("\n%d file(s) written" % written)


def cmd_fetch(args):
    cookie = load_cookie()
    logged, _uname, vip = login_state(cookie)
    print("login=%s vip=%s" % (logged, vip), flush=True)
    if not logged:
        print("WARNING: 访客状态，弹幕池只有登录态的 1/10～1/20。请先自行准备已登录 cookie；不要拿这次结果当完整交付。",
              file=sys.stderr)
        return 2
    if not args.list:
        if not args.outdir:
            raise SystemExit("fetch 必须显式给 --outdir <输出目录>")
        os.makedirs(args.outdir, exist_ok=True)
    if args.bv or args.av:
        bv = aid_to_bv(args.av, cookie) if args.av else args.bv
        do_ugc(args, cookie, bv)
    else:
        cmd_fetch_pgc(args, cookie)
    return 0


def cmd_verify(args):
    paths = []
    if os.path.isdir(args.path):
        for root, _, files in os.walk(args.path):
            paths += [os.path.join(root, f) for f in sorted(files) if f.lower().endswith(".xml")]
    else:
        paths = [args.path]
    if not paths:
        raise SystemExit("没有找到 XML 文件")
    bad = total = 0
    for path in paths:
        with open(path, encoding="utf-8", errors="replace") as fh:
            raw = fh.read()
        problems = []
        try:
            root = ET.parse(path).getroot()
            n = len(root.findall("d"))
            el = root.find("chatid")
            chatid = (el.text or "") if el is not None else ""
        except Exception as exc:
            n, chatid = 0, ""
            problems.append("严格解析器失败: %s" % exc)
        starts = len(re.findall(r"<d\b", raw))
        ctrl = len(CTRL_RE.findall(raw))
        if not problems and n != starts:
            problems.append("<d> 节点 %d != 起始标签 %d（可能截断）" % (n, starts))
        if ctrl:
            problems.append("%d 个 XML 不允许的控制字符" % ctrl)
        if args.expect_cid and chatid and chatid != str(args.expect_cid):
            problems.append("chatid %s != 期望 cid %s（不是同一份内容）" % (chatid, args.expect_cid))
        total += n
        if problems:
            bad += 1
            print("FAIL %s" % path)
            for p in problems:
                print("   - " + p)
        else:
            print("ok   %s  %d <d>  chatid=%s" % (os.path.basename(path), n, chatid))
    print("\n%d file(s), %d danmaku, %d failing" % (len(paths), total, bad))
    return 1 if bad else 0


def build_parser():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)

    p = sub.add_parser("check", help="只读检查登录态")
    p.set_defaults(func=cmd_check)

    p = sub.add_parser("search", help="按名字搜 B 站条目（只读联网）")
    p.add_argument("kind", choices=["pgc", "video"])
    p.add_argument("keyword")
    p.add_argument("--page", type=int, default=1)
    p.set_defaults(func=cmd_search)

    p = sub.add_parser("parts", help="查看 UGC 投稿的分 P 与 cid（不写文件）")
    g = p.add_mutually_exclusive_group(required=True)
    g.add_argument("--bv")
    g.add_argument("--av")
    p.set_defaults(func=cmd_parts)

    p = sub.add_parser("fetch", help="抓弹幕并写 XML（或 --list 只看 PGC 集数映射）")
    src = p.add_mutually_exclusive_group(required=True)
    src.add_argument("--bv", help="UGC 普通投稿的 BV 号")
    src.add_argument("--av", help="UGC 普通投稿的 av 号（纯数字）")
    src.add_argument("--ep", help="PGC 单集全局 ep_id（不是集数）")
    src.add_argument("--season", help="PGC season_id，配合 --from-ep/--to-ep/--list")
    p.add_argument("--outdir", default="", help="输出目录（fetch 必填，--list 不需要）")
    p.add_argument("--name", default="", help="输出主文件名，不带 .xml；只在本次只输出一个文件时可用")
    p.add_argument("--part", type=int, default=0, help="UGC 第几 P；不给则抓全部 P")
    p.add_argument("--naming", choices=["plain", "series"], default="plain", help="PGC 默认名：plain=E123；series=<季名>.S01E123")
    p.add_argument("--style", choices=["series-e", "series-dot"], default="series-e", help="series 命名风格：S01E123 或 E123")
    p.add_argument("--from-ep", type=int, default=0, dest="from_ep")
    p.add_argument("--to-ep", type=int, default=0, dest="to_ep")
    p.add_argument("--min-duration", type=float, default=300.0, help="PGC 过滤短预告的秒数阈值，默认 300")
    p.add_argument("--list", action="store_true", help="只列 PGC 集数映射，不写文件")
    p.set_defaults(func=cmd_fetch)

    p = sub.add_parser("verify", help="独立校验 XML")
    p.add_argument("path")
    p.add_argument("--expect-cid", default="")
    p.set_defaults(func=cmd_verify)
    return ap


if __name__ == "__main__":
    args = build_parser().parse_args()
    sys.exit(args.func(args) or 0)
```

行为与接口按 2026-12-19 的 B 站公开接口验证。上游接口、风控策略或页面结构变化时以实际报错为准，如实向用户报告。