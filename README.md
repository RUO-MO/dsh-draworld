# 画界 · Xenra DrawWorld

**在 DeepSeek Harness 里放一块真正属于你的画布。**

![release](https://img.shields.io/github/v/release/RUO-MO/dsh-draworld?label=release)
![license](https://img.shields.io/badge/install-local%20plugin-blue)

画布是**数据**而不是截图：每一笔都是带压感的点序列，存在 `doc.json` 里。
你和模型在同一份文档上画——你用鼠标，模型用 `paint_canvas` 工具，界面做的每件事工具里都有对应动作。

- 两个入口：左栏「画界」整页画板，或右栏一个边聊边画的画布标签页，共用同一份画布。
- 32 支参数化笔刷、8 个分类、13 种落笔方式，笔笔有压感。
- 图层：缩略图、显隐、不透明度、正片叠底、真擦除（擦成透明，露出下层）。
- 模型侧一个 `paint_canvas` 工具，24 个动作覆盖画、改、看、导出、新建。
- **按会话绑定**：只有打开过画界的会话才拿得到画布工具，别的会话不会被画布协议带偏。

## 安装

插件没有第三方依赖（纯 ESM，渲染在浏览器里做）。三种装法：

**A. 从 npm 装（推荐：管理页会显示「版本 / 可更新到 x」，能一键更新）**

```
@xenra/dsh-draworld
```

装完在插件详情里就有「版本」区块（`可更新到 x.y.z` / `已是最新` / `上次检查于`）和原生「更新」按钮——这块只有注册表安装才渲染，git 安装没有。

**B. 从仓库地址装（便于改源码，但没有管理页的版本区块）**

在 DeepSeek Harness 的插件管理里填安装地址，任选其一：

```
github:RUO-MO/dsh-draworld
https://github.com/RUO-MO/dsh-draworld
```

插件管理器会先用 `git ls-remote` 检查仓库连通性，再用 pnpm 装源码（仓库无构建脚本，`--ignore-scripts` 即可）。
需要本机有 `git`、能访问 `github.com`；**用 https，不要用 ssh**——很多网络下 22 端口被拒。git 装的情况下更新走画界自己的一键更新（见下）。

**C. 从本地目录装**

1. 下载 [最新 Release](https://github.com/RUO-MO/dsh-draworld/releases) 的 zip 解压，或 `git clone https://github.com/RUO-MO/dsh-draworld.git`。
2. 插件管理里添加这个目录。

装完都要**重启 DSH**（宿主代码生效）。只改界面代码时 `Ctrl+R` 刷新页面即可。

> **注意**：在插件管理里「停用再启用」**不会**让宿主代码生效——Node 的 ESM 模块是缓存的，
> 进程不重启就还是旧代码。判断方法：`<数据目录>/endpoint.json` 里有 `pid`，看那个进程的启动时间，
> 早于你更新文件的时间就是在跑旧代码。
想确认装的是新版本：打开画界后访问 `http://127.0.0.1:<DSH端口>/canvas-api/diagnostics`，`api=3`、`scope.mode=session`；
不确定端口就打开画界右列的「版本」卡，或直接读 `<数据目录>/endpoint.json`（里面有 `origin`/`port`/`pid`/`version`）。

> **更新**：npm 装的，管理页自己会查、点「更新」即可；git 装的，画界右列「版本」卡里有「检查更新 / 一键更新」（走宿主 `pluginManager.updateBundle`，按 tag 重装）。两条路都不用重新找安装地址。

> 插件管理按 `package.json` 的 `version` 判断版本。本地目录装了插件、文件改了但版本号没动，它不认——升级请先改版本号。

## 界面

### 整页模式（左栏「画界」）

按四块分区：

- **C1 顶栏**：`xenra.画界` 标识，右侧「＋ 新建」「右栏画布」「回到对话」。
- **A1 画板**：占满左侧，滚轮缩放（0.06×~16×，以指针为锚）、空格/中键平移、右下角缩放 HUD（`−` / 百分比 / `＋` / 适应 / 1:1）。
- **A1 右侧 图层视窗**：见下面「图层」一节，可折叠成 34px 窄轨。
- **B1 右上**：当前工具按钮（点开是弹窗卡片，选笔/擦/线/矩形/圆，八类 32 支笔刷每格带样笔预览）、颜色、笔宽、图层开关。
- **B2 右下**：撤销 / 重做 / 回放 / 清空，以及「画布 1024×1024」按钮（点开是尺寸预设、背景、缓存目录、保存路径、另存 PNG）。

### 右栏模式

右栏「开始」列表里的**画界**一行，点开在右侧开一个画布标签页，边聊边画。窄条版只保留画板与最小工具行，图层与设置仍在整页模式里。

配色全部使用宿主真实设计变量（`--dsw-alias-label-primary/secondary/tertiary/caption`、`--dsw-alias-bg-layer-1/2/3`、`--dsw-alias-border-l1/l2/l3`、`--dsw-alias-brand-primary`），浅色主题下不会白字白底。

## 画笔

一支笔四个可调量：**工具**（笔/擦/线/矩形/圆）、**笔刷**、**颜色**、**笔宽**，外加「起收笔渐细」开关。
笔刷照画世界Pro 的画笔库分八类共 32 支，差别都在渲染上（`engine` 不同，不是换名字）：

| 分类 | 笔刷 |
|---|---|
| 常规 | `round` 圆头、`hard` 硬边圆、`softround` 软边圆、`ballpoint` 圆珠笔、`marker` 马克笔、`flat` 平头 |
| 勾线 | `liner` 勾线笔、`gpen` G 笔、`ink` 墨水笔、`outline` 描边笔、`willow` 柳叶笔 |
| 铅笔 / 素描 | `pencil` 铅笔、`sketch` 素描铅笔、`charcoal` 炭笔、`charcoalStick` 炭条、`chalk` 粉笔 |
| 水彩 | `watercolor` 水彩笔、`wash` 铺色、`wetedge` 湿边、`blender` 晕染 |
| 水墨 | `inkbrush` 水墨毛笔、`hairbrush` 尖锋毛笔、`drybrush` 干笔 |
| 油画 / 厚涂 | `oil` 油画笔、`impasto` 厚涂、`palette` 刮刀 |
| 喷枪 | `airbrush` 软喷枪、`airhard` 硬喷枪、`airnoise` 噪点喷枪 |
| 特效 | `halftone` 漫画网点、`glow` 光效、`sparkle` 粒子 |

![32 支笔刷样张](docs/assets/brushes.png)

十三种落笔方式（`BRUSH_ENGINES`）撑着这 32 支，加一支只在表里加一行参数：

- **solid** 实边 ribbon，宽度随压感变；**flat** 平头/方头等宽（马克、平头、刮刀）
- **soft** 多层渐宽 —— 软边圆、晕染
- **grain** 淡底 + 颗粒散点 —— 铅笔、素描、炭笔、炭条；种子取笔迹 id，**回放与导出永远一致**
- **chalk** 颗粒再叠一层粗粉点
- **dry** 沿法线劈成几股细毛、随机断开的飞白 —— 干笔、刮刀
- **wet** 淡圆斑、边缘比中心深（湿边），叠几笔才出浓度 —— 水彩三支
- **inkflow** 外圈淡墨 + 实心芯 —— 水墨毛笔、尖锋毛笔
- **oil** 厚底 + 毛刷拖痕，`thick` 多压一遍 —— 油画、厚涂
- **spray** 按点撒小圆 —— 三种喷枪（软/硬/噪点靠散布与半径区分）
- **halftone** 按格挑点、每格一个圆 —— 漫画网点，密处自然连片
- **glow** 径向渐变叠光晕；**scatter** 稀疏粒子 + 偶尔大光斑

`taper=true` 时两端按 15% 长度渐细到 `minSize`（默认取笔刷自带值，0~1），形状工具不吃这一套。
橡皮固定走圆头实心 `destination-out`，不吃笔刷参数。

**渲染时曲线补点**：控制点稀疏（相邻点平均距离 >2.5px）的笔迹，先用 Catmull-Rom 补成曲线采样再落笔，压感按段线性插值。所以模型给的几十个点、人手快速拖动留下的长段，都不会画成一段段折角。

模型侧同一套：`draw` 带 `brush`（32 个 id 之一，未知值回退 `round`）、`taper`、`minSize`。
系统提示里的用法建议：描线用 `liner/gpen/ink` + taper，草稿用 `pencil/sketch`，排线用 `charcoal`，铺底用 `wash/watercolor`，厚涂用 `oil/impasto`，光晕用 `airbrush/glow`，网点才用 `halftone`。

## 图层

文档是 v2 结构：`layers[{ id, name, visible, opacity, blend, strokes }]`，每笔带全局 `seq`；旧版顶层 `strokes` 的文档读进来会自动搬进第一层并落盘成 v2。

右侧「图层」视窗（照画世界Pro 的侧边 dock）：

- 头部：`图层` + 层数 + `›` 收起；收起后是 34px 窄轨（`▤` + 竖排「图层」+ 层数），点一下展开。
- 列表：上层在上，每行有**30px 真实缩略图**（按该层笔迹/图片缩小渲染）、眼睛 `◉/○`、层名、`N 笔`、不透明度、`正片叠底` 标记；当前层高亮，点行即切当前层。
- 底部：当前层不透明度滑杆（拖动时先用本地值，不等轮询回包）、混合模式（正常 / 正片叠底）、`＋ 新建层`、`删除`。
- 缩略图只在“这一层笔迹数变了”时重画，多图层也不会拖慢画布。

其它行为：

- 橡皮擦成透明（`destination-out`），露出下层，不涂背景色；
- 带橡皮、不透明度或混合模式的层先画到离屏再合成，擦不到背景；
- 撤销/重做是数据，重启后仍可重做（redo 栈随文档落盘，上限 200 笔）；
- 图层可按名字引用：`layer="线稿"`，不存在会自动建。

## 新建一幅

顶栏「＋ 新建」两步：

1. **当前这幅要不要留？**「保存并新建」把当前渲染存成 PNG（`画界-<时间>.png`，落在保存路径）；「不保存，直接新建」丢掉旧画布；「取消」什么都不做。
2. **新画布怎么来？**「空白画布」挑尺寸（1:1 / 4:3 / 16:9 / 9:16 / A4 / 当前尺寸，另有「更多尺寸 / 背景」跳到画布设置）；「导入图片」选 PNG/JPEG/WebP/GIF——**画布尺寸取图片尺寸**，图片压成最底层（图层 1），上面原空层改名「绘画」并设为当前层，点开就能描。

对应 `POST /canvas-api/new`（`{ save, width, height, background, dataUrl|path, name }`）与 `paint_canvas action=new`。

## 图片层

「新建时用图片建画布」（推荐，尺寸跟图走）或「图层弹窗里导入到当前画布」（作为最底层，默认 `contain` 居中，也支持 `cover`/`stretch`）。

素材存进 `<缓存目录>/images/`，用 `/canvas-api/image/<file>` 取原字节；前端预载后参与同一套图层合成，所以显隐、不透明度、正片叠底、导出、透明底导出对图片层一样生效；换缓存目录时 `images/` 跟着搬。

## 画布设置与预设

在 B2 的「画布」卡片里（和整页画板并排，改完立刻看得见）：

- 尺寸预设 —— 比例：1:1 1024、4:3 1024×768、3:4 768×1024、16:9 1024×576、9:16 576×1024；纸张 300dpi：1920×1080、A4 2480×3508、A5 1748×2480、A6 1240×1748、B5 2079×2953；像素画布：16/32/64/128/256/512。
- 自定义宽高 16~4096、背景色 `#rrggbb`；
- **缓存目录**：`doc.json` 与 `preview.png` 放哪。改它会把画布整体搬过去；新目录已有 `doc.json` 就读新的，没有就沿用当前，不会把画了一半的画弄丢。
- **保存路径**：默认 `<缓存目录>/exports/`，另存成品落这里。
- 「另存当前画布」把最新渲染存成 PNG（可勾透明底）。

路径只接受绝对路径，目录不存在会自动创建；这两条存在 `<插件根>/settings.json`，和画布数据分开，所以缓存目录可以随便挪。改尺寸不挪动已有笔迹，只改画布边界。

## 画布视角

缩放/平移只改视图，不改文档坐标；落笔坐标走 `canvas.getBoundingClientRect()`（已含 CSS 变换），放大到 800% 落笔也不会偏。用户没手动缩放过时，视口尺寸变化会重新「适应」，手动缩放之后就不再抢。

## 模型接口

`paint_canvas` 一个工具，`action` 24 个：

| 动作 | 说明 |
|---|---|
| `doc` | 看尺寸、组、图层 role/blend/clipTo/lockAlpha/ready、笔迹数、内容范围、版本 |
| `check` | 关层自检：逐层隐藏 diff（impactPct）+ 06 固有色覆盖率 + 超载警告 |
| `copy` | **一键复刻**：`style=lineart/flat/anime/paint`。lineart/flat/anime 走「抽轮廓 + 区域配色」，建「色块 / 线稿」两层，并顺带跑 compare 返回覆盖率；`colors`、`minFill` 可调；`mode` 不传则自动判断参考图是线稿还是照片（回报 `mode`、`inkRatio`）；描线默认做**三次贝塞尔拟合**（`fit=false` 退回磨圆 `smooth=0~3`）；每根线按量出来的**原线宽**落笔，`splitLines=true` 再把粗细分到「线稿 / 粗线」两层。<br>**`style=paint`（0.1.45 起是完整 14 层栈）**：构图草稿 → 精线稿 → 线稿上色（clipTo line + lockAlpha）→ 闭塞线 → 固有色五部件（皮肤/头发/上装/下装/道具，色阶+位置拆分）→ 一级暗部/二级暗部（tone map、multiply）→ 铺光（overlay）→ 材质纹理（程序纸纹、clipTo base）→ 高光（screen、clipTo base）→ 镭射（clipTo highlight、linear-dodge）→ 氛围（overlay）→ 调色（参数化）。默认全跑，`paintStages` 可只选几步；总笔数默认 4000；`paintColors`/`paintBlocks` 调固有色，`paintStep` 调笔距。paint 固定走**宿主侧**，回报 `computedBy:"host"`、`paintLayers`（每层 role/blend/clipTo）、`paintStats` |
| `posterize` | **彩图复刻成图**：先 k-means 量化成 `colors` 档（2~12，默认 8），再把每一色的连通区按 marching squares 轮廓各自落成一块可编辑填色（大块先垫、小块压上；细长条不过滤，避免交界白缝），建「色块」层；`lines=true` 顺手把色块边界描成「线稿」层。**彩稿用这个，别用 `copy`**——`copy` 的墨迹阈值会把黑袍当一整块墨，只出 160 根长线。`minArea`（默认面积/4000）、`maxFills`（默认 1600）、`tolerance`、`colors` 可调。**0.1.42 起固定走宿主侧**（面板开着也能用，不再报「未知像素任务」） |
| `fix` | **自动补漏**：只看 compare 的 `topGaps` 重描最漏的几块，`target=90`、`maxRounds=3`，达标或没得补就停，返回每轮数字；落在色块洞里（高光）的缺口会跳过（`skippedHoles`） |
| `fill` | **点一下填色**：`x`、`y` 是区域内的种子点，边界取现有笔迹，颜色默认取参考图该点并映射到主色；`color`、`rect`、`fillLayer` 可调；区域里的洞按轮廓嵌套自动挖掉（`evenodd` 填充） |
| `select` | 选区：`rect=[x,y,w,h]` 或 `points`（套索），之后落笔只保留选区内的点（越界会切段）；`clearSelection=true` 取消 |
| `draw` | 一笔：稀疏控制点 + 每点压感，颜色/笔宽/不透明度/笔刷/taper 自定；`layer="线稿"` 按名落层；`shape=line/rect/ellipse` 只给两个对角点；`batches=[…]` 一次交多笔；`mirror=x/y` 同时镜像画 |
| `view` | 取最新渲染；**`rect=[x,y,w,h]` 裁切 + `zoom=1~8` 放大 + `layer="线稿"` 只看单层**，并返回每层包围盒 `bbox` 与覆盖率 `inkPct` |
| `ref` | 参考图导出：整张直接给原图路径，或 `rect`+`zoom` 裁一块出来，用 `read_image` 看细节 |
| `trace` | 参考图 → 轮廓折线：返回 `paths`（画布坐标，直接当 draw 的 points），`threshold` 调深浅、`tolerance` 调概括；`mode=center` 走骨架中心线（线稿用），默认 `edge` 沿墨迹边界；`smooth=0~3` 控制磨圆遍数（默认 1），`fit=true` 改用三次贝塞尔拟合（长弧一条曲线走完） |
| `pick` | 读某点颜色与透明度（`x`、`y`，`on=ref/canvas`）：`ink=true` 说明这点在线条上 |
| `compare` | 当前画面 vs 参考图：差分图（品红=漏画、青=多画）+ `coveragePct`、`extraPct`、`meanColorDiff`、`topGaps`（最漏的几块） |
| `palette` | 参考图主色聚类（真 k-means，`k` 2~12）+ 每色占比 |
| `snapshot` / `restore` | 整幅存档 / 回到某一版（比逐笔 undo 干净，跨进程也在） |
| `layer` | `layerOp=list/add/select/set/remove`；`set` 改 `name`、`visible`、`layerOpacity`、`blend`（normal/multiply/screen/overlay/soft-light/linear-dodge）、`role`、`clipTo`、`lockAlpha`、`hue`、`locked`。`role` 决定 z 高度与默认混合模式 |
| `import` | 本机图片或 dataUrl 导入成最底层；落位用 `placement=contain/cover/stretch`（旧的 `fit` 字符串仍兼容） |
| `canvas` | 改尺寸（16~4096）与背景 |
| `new` | 另起一幅：可先 `save` 存当前，或给 `path`/`dataUrl` 按图建画布 |
| `export` | 导出 `format=png/svg/pngs/all`：PNG、分层矢量 SVG、逐层 PNG 序列（含 composite）；`transparent=true` 取透明底；`psd` 仅保留显式兼容、不再验证也不在 all 里；**面板没开时宿主用 `rasterDoc` 自己画一遍再导出** |
| `undo` / `redo` | 按全局顺序撤/恢复最近 N 笔 |
| `clear` | 清空整幅；带 `layer` 只清那层（`all`/`*` 等同整幅） |

### 图层栈 v3（0.1.44）

文档从 v2 的「平铺图层」升级成 **组 → role → 层**：`group = {id,name,kind,visible,locked,opacity,collapsed}`，`layer` 多了 `role / groupId / blend / clipTo / lockAlpha / hue`。旧文档加载时按层名映射 role（铺底→base、塑形→shadow1、过渡→shadow2、收边→line、点睛→highlight），并按 `GROUP_ORDER → ROLE_ORDER` 重排，`revision+1`。

- **role 决定 z 高度**（由底到面）：`ref / sketch / perspective / line / lineColor / occlusion / base / shadow1 / shadow2 / lightblock / texture / highlight / iridescent / atmosphere / grade`。建层给 `role`，位置和默认 blend 都自动对。
- **层缓冲合成**：`blend≠normal`、有 `clipTo`、`hue≠0`、`lockAlpha` 或半透明的层先画进独立 buffer，层内所有笔按 normal 叠，层间按 `layer.blend` **只合成一次**——同一层 20 笔 multiply 就是一次压暗，不会越叠越黑。`multiply / screen / overlay / soft-light / linear-dodge` 都按 W3C 公式实现。
- **clipTo**：显式层 id（跨组也成立），合成前用目标层 alpha 做掩码。
- **lockAlpha**：追加笔迹时按「落笔前的层内容」裁点（不用落笔后的 alpha，避免自举扩张）；空层锁定会直接拒绝。
- **hue**：层级色相偏移 −180~180°，只作用于该层 buffer，不引入调整层。
- **铺底给线稿让位**：渲染时 base 层的 alpha 会乘上 `(1 − line 层 alpha)`，所以 line 在 base 下面也露得出来；base 的内缩描边在有 line 时自动跳过。
- **组**：`groups[]` 的顺序就是 z 顺序（由底到面），`layers[]` 是唯一渲染顺序且**同组必须连续**。5 个骨架组（`ref/sketch/lineart/color/final`）永远存在、id 固定、不能删；在这之外可以随便建自定义组（`kind=custom`），压在最顶或插在任意组之后。
- **组操作**（`action=group`）：

  | groupOp | 做什么 |
  |---|---|
  | `list` | 列组，并带上每组里的层 |
  | `add` | 新建自定义组（`name`、`after` 插在哪个组之后） |
  | `set` | 改组属性（`visible / layerOpacity / name / locked / collapsed / color`） |
  | `remove` | 删自定义组；组里有层时带 `force` 把层并到相邻组 |
  | `move` | 组上移 `offset:1` / 下移 `offset:-1`，`layers[]` 同步重排 |
  | `moveLayer` | 把层移进某组（`layer` + `groupId` + 可选 `index` 组内第几位） |

- **组路径**：`layer="线稿/精线稿"`、`layer="色稿:铺光"` 都能直接定位到组内那一层；不存在的组内层会按路径建在该组里。
- **组不透明度**：`opacity<1` 的组先画进组 buffer，再对整组结果乘一次——多层不会越乘越淡；`opacity=1` 时直通合成，保持跨组 multiply 语义。
- **面板**：组头 = 折叠 / 组显隐 / 名称·层数 / `⋯`（组不透明度滑杆、改名、上移、下移、删组）；层可以拖到组头上换组，也能拖到别的层上落到同一组；底部 `＋ 组` 新建自定义组。
- **ready**：`action=doc` 每层带 `ready`（有笔迹或有图），模型能直接看出哪层已经有人/算法填过。

**paint → v3 层**：`base→固有色(06a–e + underlay)`、`block→一级暗部(shadow1 × 3 个 tone 档)`、`blend→二级暗部(shadow2)`、`edge→精线稿(line)`、`accent→高光(highlight)`，另有 sketch/lineColor/occlusion/lightblock/texture/iridescent/atmosphere/grade。层序由 role 决定，不再依赖 append 顺序。

**复刻只要一条命令**（不用自己拼 copy / trace / compare / fix）：

让模型调 `paint_canvas action=replicate path="D:\ref\xxx.png"`——结果直接落在你眼前那块画布上，人和模型都能接着改。

想绕过模型自己触发，走同一个文档（**不是另起一份**）：

```
POST /canvas-api/op  {"op":"replicate","path":"D:\\ref\\xxx.png","target":0.95}
```

它写进宿主当前正在编辑的 `doc.json`，撤销、调层、继续画全都照常，等价于模型帮你按了一次。

`tools/replicate.mjs` 是开发自测/批量出图用的**离线**副本（临时目录跑完吐 PNG，不碰宿主画布），不算使用入口：

```
node tools/replicate.mjs --ref 参考图.png --out 成品.png --target 0.95 --formats png,svg,pngs
```

CLI 参数：`--ref`、`--style paint|flat|lineart|anime`、`--strokes N`、`--step N`、`--target 0.95`（自动加笔/缩 step 收敛）、`--rounds N`、`--rect x,y,w,h`（只复刻局部）、`--autofix`、`--no-check`、`--formats png,svg,pngs`。路径带空格加引号。

它一次跑完：按图建画布 → 参考图压成最底图片层 → **判型** → 对应管线 → 关层自检 → diff，打印一份报告（判型依据、层数、笔数、整幅/墨迹两种覆盖率、ΔE、下一步建议）。

判型规则（`detectRefStyle`，采样 20 万点，约 30ms）：

| 条件 | 走哪条 |
|---|---|
| 彩色像素 < 6% 且白底 > 35% | `lineart` — 白底墨线，只出线稿 |
| 量化色数 ≤ 14 且边缘密度 < 14% | `flat` — 平涂色块 |
| 其余 | `paint` — 14 层栈 |

参数只有几个：`--ref` 必填；`--style auto|paint|flat|lineart` 强制覆盖判型；`--strokes 4000` 总笔数（paint）；`--step 10` 笔距；`--target 0.95` 收敛目标（相对墨迹覆盖率）；`--rounds 3`；`--autofix` 让线稿/平涂自动补漏；`--no-check` 跳过自检；`--out` 成品路径；`--formats png,svg,pngs`。

**覆盖率要看两个数**：整幅覆盖率会被白底稀释（白底 78% 的线稿，画满也只有 22%），所以报告同时给 `coveragePct`（整幅）和 `inkCoveragePct`（相对参考图非白区域）。判断"画够没有"看后者。

**复刻一张图**的闭环：彩稿分两种走法——平涂/线色分明的走 `posterize`（色阶分区铺色 ± 边界线稿）；厚涂、渐变、火焰、毛发这种没有闭合边界的走 `copy style=paint`（五步铺色，默认 5 层、约 2000 笔）；纯线稿走 `copy`/`trace` → 再 `fix` 补漏；想手工精修再按 `ref` 看细节 → `palette` 定配色 → `trace` 抽轮廓 → `pick` 确认某点在不在线上 → `draw`（长线用 `batches`）→ `view layer=… rect=… zoom=2` 看自己那块 → `compare` 看差多少（`coveragePct` 往 90+ 推、`extraPct` 压下去）→ 收尾前 `snapshot` 兜底。整段流程与协议文本都写进了会话提示词，模型看得到。

**`style=paint` 14 层栈复刻出来的样子**（1080×1440 彩稿 → 14 层：固有色 400 块 + 部件级缝隙 underlay 约 800 块 + 暗部/线稿/纹理/高光等约 4300 笔；v3 层缓冲合成，shadow/line 走 multiply、highlight 走 screen，全矢量可编辑）：

![笔触复刻](docs/assets/paint-replica.png)

| # | 层 / role | 算法怎么填 | 默认 blend |
|---|---|---|---|
| 01 | 构图草稿 `sketch` | 色阶边界粗折线，锁定 + 0.35 透明度 | normal |
| 02 | 透视辅助 `perspective` | 空层等人画（`ready:false`） | normal |
| 03 | 精线稿 `line` | 色阶边界短硬笔，ΔL/Δchroma 过线才描 | multiply |
| 04 | 线稿上色 `lineColor` | 复用 03 线形、取原图局部色；`clipTo: role:line` + `lockAlpha` | normal |
| 05 | 闭塞线 `occlusion` | tone map 比固有色暗 35+ 的窄缝，短笔 | multiply |
| 06a–f | 固有色 `base` | 肤色连通域 + 位置拆 脸/头发/上装/下装/手/道具；每个部件只补「色块没盖到的缝」，闭运算把小高光洞并进 underlay；按部件平均色做色差再分配；大色块 fill + 覆盖率贪心 | normal |
| 07 | 一级暗部 `shadow1` | 按 tone map 拆 **浅/中/深 3 层**（−4/−13/−28 起），各自笔宽/笔压/透明度；结构张量方向场 | multiply |
| 08 | 二级暗部 `shadow2` | 更深的明暗交界（tone<−8），小笔补 | multiply |
| 09 | 铺光大关系 `lightblock` | 亮区（tone>8）宽笔、低透明度 | overlay |
| 10 | 材质纹理 `texture` | 程序纸纹碎笔，`clipTo: role:base` | normal |
| 11 | 高光 `highlight` | 最亮/对比最强点，`clipTo: role:base` | screen |
| 12 | 镭射反光 `iridescent` | 沿高光位置按 x 做色相渐变，`clipTo: role:highlight` | linear-dodge |
| 13 | 氛围光效 `atmosphere` | 画面边缘大范围宽笔 | overlay |
| 14 | 调色调整 `grade` | 参数化 brightness/contrast/saturation/hue，不产生笔迹 | — |

14 层全部由 `role` 决定 z 高度与默认 blend；`paintStages` 可只跑其中几步（默认全跑）。09/10/12/13 标了 `approx:true`：10 是从原图取色的程序纸纹、12 是色相渐变、13 是边缘色光，**不是真花纹/真镭射膜**；CLI 会打 `~近似`，觉得过头就用 `paintStages` 关掉。方向场是结构张量 `J=[Ix²,IxIy;IxIy,Iy²]` 平滑后取主轴再旋 90°，所以笔触沿形体/等色线走。

**自检**：`action=check`（面板图层栏也有「自检」按钮）逐层隐藏做 diff，返回每层 `impactPct`、06 固有色覆盖率和警告（变化 >35% 的层建议拆；06 <85% 先别进高光/纹理）。

**大批落笔能边画边看（0.1.40 起）**：`copy` / `draw batches` 不再一次性把几千笔塞进文档末尾才刷新，而是每 120 笔一块写进去、中间让出事件循环，同时 `state.painting = {layer, done, total}` 通过 `GET /canvas-api/doc` 的 `painting` 字段给面板。侧边标签页的进度条（左上角 ✎ 层名 + `800/3000`）就是读这个字段，停顿和「卡住不动」能一眼分清。

**改局部别糊整幅**：先 `select` 框住范围（`rect` 或套索 `points`），再 `draw` / `fill`，越界点会被裁掉；改完 `select clearSelection=true`。选区存在 `doc.json` 的 `selection` 字段里，会跟着文档走。

**像素任务（两套引擎，自动择一）**：裁切、取色、差分、主色、描线、复刻、填色这些活有两处可算。

- **前端**：浏览器早就把参考图解码进 `<canvas>` 了，最快。宿主把任务塞队列，前端 500ms 轮询 `/canvas-api/jobs` 取走（0.1.40 起由 700ms 缩短），算完 POST `/canvas-api/job`，宿主落盘成 PNG 或转成折线/数值交给模型。
- **宿主侧（0.1.35 起）**：面板没开（`/jobs` 2.5 秒没人来取）时，宿主自己算——`pixels.js` 是纯 JS 的 PNG 解码/编码（8bit，colorType 0/2/4/6，不支持调色板/隔行/16bit）+ 光栅化 + marching squares / Zhang-Suen 骨架 / RDP / Chaikin / 三次贝塞尔，`pixelops.js` 跑 crop / ref / pick / palette / trace / copy / fill / compare。所以「不开界面也能 `copy` → `fix`」这条已经通了，不再 5 秒超时。非 PNG 参考图（JPEG 等）会用 PowerShell 的 `System.Drawing` 转一次临时 PNG 再读。
- **宿主算不出来才回落到队列**，超时默认 5 秒（`trace`/`copy`/`fill`/`compare`/`palette` 这类整幅重活 30 秒，`heavyTimeout` 可调）、话术直说「宿主侧没算成、面板也没接任务」。不想让宿主插手、只走浏览器：插件配置写 `headless: false`（也可 `POST /canvas-api/config {"headless": false}` 临时切）。
- **`paint` / `posterize` 只保留一份实现（0.1.42 起）**：五步 paint 管线、posterize 色阶分区都只在宿主 `pixelops.js` 里，有面板也固定走宿主——不再出现「有面板出 160 根乱线、没面板才画对」的两套结果。工具回报里 `computedBy` 会写 `host` 或 `panel`；`copy` / `trace` 这些仍自动择一，想强制宿主排查就给 `forceHeadless=true`。
- **工具这一轮还没挂上时也能算**：`POST /canvas-api/pixel {kind:"copy", params:{style:"paint", …}}` 直接调宿主像素引擎，返回 `paintStages`（每步的笔迹/色块），再按层 `POST /canvas-api/stroke` 落画布——不用再自己写 Node 脚本 import `pixelops.js`。`/stroke` 现在也认 `mode:"fill"` 与 `holes`，铺底的大色块能直接推。
- **`trace` 带调参反馈（0.1.39 起）**：返回体里多了 `stats` —— `inkRatio`（墨迹占比，判断阈值是不是把阴影也吃进来了）、`widthAvg/Min/Max`（量出来的线宽，拿来设笔刷 size）、`pointsPerLine`（重采样疏密，对应 `fitStep`/`step`）、`droppedPct`（被 `minLength` 丢掉的短段比例）。调 `threshold`/`tolerance`/`fitStep` 时看这几个数，不用只靠肉眼比成品。
- **画的过程能看见了（0.1.40 起）**：前端 tick 里发现「最上层追加了普通笔迹、其他层没变」就直接 paintStroke 补画那一笔（paintAppended），不再整幅 
enderDoc 重绘；轮询 500ms。模型一批 300 笔过去，画布是逐笔长出来的，跳变间隔从 0.7 秒缩到半秒。
- **图片类型按内容判**：`import` 不看扩展名，读魔数认 PNG / JPEG / WebP / GIF，缓存名统一是 `img-<stamp>-<rand>.<真扩展名>`；`ref` 遇到非 PNG 会先转一份 `views/ref-…-<mtime>.png` 再交给 `read_image`（同一文件按 mtime 复用，原文件保留不动）。

**填色边界**：`copy` 走中心线时，色块另跑一遍边界追踪取闭合轮廓（骨架不闭合），洞按嵌套层数 even-odd 挖掉；`fill` 的泛洪边界只认笔迹（不含已填色块），区域撞到「超过画布 62%」会拒填并提示先有线稿或用 `rect` 收窄。

**会话绑定**：工具和画布协议挂在 `agent.ctx` 上，只有打开过画界的会话才有。打开画界时前端 POST `/canvas-api/attach`（带 `sessionId`），关掉 15 秒后 `/detach`。attach 会先按 id 找 agent（`get` 找不到就从列表里翻），找不到就每秒重试、最多 20 秒；20 秒还拿不到就**退回全局注册**（`diagnostics.scope.fallback = "attach-pending"`），保证工具至少能用。想直接退回「所有会话都有」：插件配置写 `toolScope: "global"`（不推荐，会把正在写代码的会话带偏）。

**服务是懒注入的（0.1.39 修）**：`tools` / `systemPrompt` / `agents` 不能在 `apply()` 里 `ctx.get` 一次就算——DSH 的 cordis 容器按需注入，插件加载那一刻这几个常常还是 `undefined`，于是 `paint_canvas` 永远挂不上（`diagnostics.tools.service:false`）。现在改成 `ctx.inject(["tools"|"systemPrompt"|"agents"], cb)`，服务一到位就把 `wanted` 里的会话重绑一遍，所以「先开会话、后开面板」也不会再丢工具。诊断里新增 `services`（四个服务到没到位）、`tools.bindError`（绑不上的具体原因）、`endpoint`、`timeouts`，出问题不用再猜。

**单一文档**：同一缓存目录只保留一个内存文档（`Document.forDir`，按目录缓存到 `globalThis`），插件被重复加载也不会出现两份各画各的；每次请求与每次工具执行前都核对 `doc.json` mtime，别的窗口刚画过就整份换成更新的那版，避免「模型画了但界面不更新」。

## HTTP 接口

```
GET  /canvas-api/doc            文档 + 版本 + api/brushes 自检字段
GET  /canvas-api/summary        摘要（尺寸、图层、笔迹、内容范围、预览路径）
GET  /canvas-api/config         尺寸 / 背景 / 缓存目录 / 保存路径
POST /canvas-api/config         改尺寸、背景或两个目录
POST /canvas-api/stroke         追加笔迹（body 可带 layer）
POST /canvas-api/op             clear | undo | redo | layer.add | layer.set | layer.remove
POST /canvas-api/preview        前端回传双帧渲染（dataUrl + alphaDataUrl）
POST /canvas-api/export         另存 PNG（可 transparent）
POST /canvas-api/import         导入图片成底层
POST /canvas-api/new            新建（可先保存当前）
POST /canvas-api/attach         把画布工具绑到会话（body: sessionId, variant）
POST /canvas-api/detach         解绑（15 秒宽限）
GET  /canvas-api/jobs           前端取像素任务（crop / ref / pick / compare / palette）
POST /canvas-api/job            前端回传任务结果（body: id, result）
POST /canvas-api/pixel          直接跑宿主像素引擎（body: kind, params），返回结果、不落画布
GET  /canvas-api/update         版本自检（`?force=1` 立刻查一次）
GET  /canvas-api/endpoint       当前端点（origin/port/pid/version/dataDir），也落盘成 `<数据目录>/endpoint.json`
GET  /canvas-api/image/<file>   取素材原字节
GET  /canvas-api/diagnostics    工具/路由/文档/绑定/任务队列/版本状态
```

## 数据在哪

```
<插件配置 dir>/settings.json    缓存目录与保存路径
<缓存目录>/doc.json             画布文档（v2：图层 + 笔迹 + redo 栈）
<缓存目录>/preview.png          最近一次渲染（带背景）
<缓存目录>/preview-alpha.png    最近一次渲染（透明底）
<缓存目录>/images/              图片层素材
<缓存目录>/views/               view/ref 裁切放大、compare 差分图（按时间戳留档）
<缓存目录>/snapshots/           snapshot 存档（最近 12 版，跨进程保留）
<保存路径>/画界-时间戳.png      另存成品；透明底带 -alpha 后缀
```

默认目录是宿主进程的 `.dsh-draworld`；想换位置可在 `cordis.patch.yml` 的 `config.dir` 指定，或在画布设置里改缓存目录。

## 版本与发布
**0.1.81**：默认总笔数 4000 → 8000。上一轮结论是「预算已经效率最优，要提升只能加总预算」，这一轮把它落地。扫了一遍笔数曲线：

| maxStrokes | 实际笔数 | SSIM | 边缘召回 | 脸区 | 色差 | 耗时 |
|---|---|---|---|---|---|---|
| 4000（旧默认） | 4414 | 0.524 | 0.506 | 0.387 | 19.3 | 17s |
| **8000（新默认）** | **7247** | **0.540** | **0.522** | **0.405** | **18.8** | **20s** |
| 12000 | 9567 | 0.547 | 0.525 | 0.402 | — | 22s |

取 8000：**五项指标全部提升**，代价只有 +3s。12000 边际收益已经很小。

第二张图同样提升：SSIM 0.690→**0.701**、边缘召回 0.621→**0.647**、色差 14.7→**12.7**。

> 又一次踩同一个坑：改完库默认值后指标逐位不变，因为 `tools/bench-paint.mjs` 里写死了 `maxStrokes: Number(flags.strokes) || 4000`，不传参数时会显式传 4000 覆盖掉库默认值。这已经是第二次（上次是 `paintColors`）。已把两种参数都改成 `flags.X === undefined ? undefined : ...`。

**0.1.80**：色数默认 12 → 16。先用 oracle 量了天花板：把参考图亮部（L≥160）贴到成品上，SSIM 从 0.518 能涨到 **0.677**、边缘召回 0.507→**0.784**——亮部是当前最大一块没吃到的空间（59.6 万像素）。

试过两条路：
- **高光轮改用笔上最亮色**：实测「成稿-高光」320 笔的笔色亮度中位数只有 120（参考最亮区 224+），确实有问题；但改完 SSIM 还是往下走，亮部偏差纹丝不动 -22.9。笔数太少（320/4404 = 7%），量级不够。
- **色数 12 → 16**：分层后亮部从 3 档变 4 档（`#fffefe/#d3b6a7/#fbe4c7/#f8af61`），亮部偏差 -22.9→**-20.5**。

| 指标 | 0.1.79 | 0.1.80 |
|---|---|---|
| SSIM | 0.518 | **0.524** |
| 色差 | 21.0 | **19.3** |
| ΔE | 8.2 | **7.6** |
| 覆盖率 | 69.9% | **75.1%** |
| 细节量 | 0.606 | **0.612** |

第二张图：SSIM 0.667→**0.690**、色差 14.7→**13.1**（细节量 1.444→1.355、脸 0.622→0.602 小降）。

> 踩坑：改完默认值后指标逐位不变，查下来是 `tools/bench-paint.mjs` 里写死了 `paintColors: Number(flags.colors) || 12`，不传参数时会显式传 12 覆盖掉库默认值。已改。

**0.1.79**：亮度分层调色板。之前一直以为亮部偏暗是「色稿取了区域平均色」，试了分位取色（亮单元取 p75、暗单元取 p25），亮部偏差只从 -23.5 改善到 -21.3，SSIM 反而从 0.509 掉到 0.507，回退。

真正的根因在**调色板**：直接对全图跑 k-means 时，像素数占优的暗部会吃光色位。实测这张图暗部占 47.8%、中间调 30.7%、亮部 21.5%，而 k=12/16 的调色板里**只有 2 个亮部色**（其余 10~14 个全暗）。亮部只能挤在 2 档上，怎么取色都救不回来。

改法：`posterizeFills` 里按亮度把样本分三层（<70 / 70~160 / ≥160），色位按面积权重分配（45%/30%/25%，每层保底 1 个），每层内部各自 k-means。k=12 时亮部从 2 档变成 3 档，色值也更准（`#f6ad64` 正是火焰亮部）。

| 指标 | 0.1.78 | 0.1.79 |
|---|---|---|
| SSIM | 0.509 | **0.518** |
| 边缘召回 | 0.505 | **0.507** |
| 色差 | 22.1 | **21.0** |
| ΔE | 8.7 | **8.2** |
| 手区 SSIM | 0.582 | **0.613** |
| 细节量 | 0.615 | 0.606 |

第二张图同样全面提升：SSIM 0.647→**0.667**、边缘召回 0.619→**0.623**、细节量 1.420→**1.444**、脸 0.604→**0.622**。

**0.1.78**：色块内缩量 1.2px → 0.4px。这是本会话**唯一一个五项指标同时变好**的改动，而它只是一行常数。

起因是新加了一个诊断脚本 `tools/eval-ssimmap.mjs`（64px 网格 SSIM 热图，红=差绿=好）。一眼看出红色全在**边缘和空白交界处**，绿色都在大块平涂区。再把参考图主体分成「内部」和「边缘带（2px 内有白底）」分别统计：

| 区域 | 像素数 | 平均误差 |
|---|---|---|
| 主体内部 | 880318 | 39.7 |
| 边缘带 | 111825 | **184.5** |

边缘误差是内部的 **4.65 倍**，而边缘只占 11% 的像素——SSIM 的损失几乎全在这一圈。根因是每个色块多边形都做了 `shrinkPolygon(1.2)`，注释写「给线稿让出 1px 缝」，实际效果是沿白底边界往里缩 1.2px、露出一圈白。

扫了四个值：

| inset | SSIM | 边缘召回 | 脸区 | 手区 |
|---|---|---|---|---|
| 1.2（旧默认） | 0.496 | 0.492 | 0.376 | 0.562 |
| 0.8 | 0.503 | 0.500 | 0.382 | 0.577 |
| **0.4（新默认）** | **0.509** | **0.505** | **0.390** | **0.582** |
| 0 | 0.500 | 0.490 | 0.386 | 0.572 |

0.4 最优；完全不缩（0）反而回退，因为相邻色块之间还是要留一丝缝让线稿透出来。第二张图同样全面提升：SSIM 0.647→**0.662**、边缘召回 0.619→**0.625**、脸 0.604→**0.624**。

> 方法论教训：之前几轮一直在调线稿阈值、补笔轮次、色块上限，都是「顺着已有假设往下调」。真正有用的一步来自**先做误差分区诊断**，而不是继续猜。

**0.1.77**：修图层分组。面板上 15 个绘画层全挤在「色稿」组里，草图/线稿/成稿三组永远是空的。两个原因叠在一起：

1. `PAINT_STAGE_ROLE` 只认旧五步管线的 stage key（`base/block/edge/accent…`），而闭环管线的键是 `draft`、`flat-*`、`finish1..5`、`ridge`、`line`——**一个都匹配不上**，全部落到默认 `base`，而 `base` 属于色稿组。
2. `GROUP_ORDER` 同时承担「面板分组顺序」和「渲染 z 序」。0.1.76 之前所有层都在色稿组里，靠「后加的在上面」让线稿最后画；一旦按语义分组，线稿组会排到色稿下面被整片盖掉（实测边缘召回 0.491→0.438）。

改法：补全闭环 stage 的 role；新增 `PAINT_STAGE_GROUP` 把 `ridge` 放进线稿组、`finish*` 放进成稿组（`ROLE_GROUP` 把 `shadow1/shadow2/lightblock` 都算色稿，光靠 role 推不出「成稿」）；新增 `PAINT_STAGE_BLEND` 让闭环阶段一律 `normal`（role 只为落对组，不能顺带改掉混合模式）；`GROUP_ORDER` 改成 `ref/sketch/color/final/lineart`，线稿组排最后也就是最上层。

现在面板上是 **参考 / 草图 / 色稿 / 成稿 / 线稿** 五组，每组里的层也对了。指标基本持平（这次只改分组、不该改画面），第二张图边缘召回 0.611→0.619、细节量 1.373→1.420。

**0.1.76**：短脊兜底。0.1.75 把五官暗块交还给脸部件后，结构暗脊那一轮却**只画出 7 笔**皮肤脊——查下来是 `traceFlowStroke` 的问题：眼线、眉毛、唇线、鼻影本来就是又细又短的脊，方向场在那里没有连贯性，`minLen: 3` + `tol: 22` 直接把它判成「没东西」。实测五官区有 **162 个**皮肤上的暗脊候选，绝大部分死在这一步。

现在追踪失败时不再直接跳过，而是把这个点落成一小段短笔（沿 8 邻域最暗方向 ±2.2px，压感 0.45/0.9/0.45，颜色仍用脊本色）。

| 指标 | 0.1.75 | 0.1.76 |
|---|---|---|
| SSIM | 0.489 | **0.497** |
| 边缘召回 | 0.460 | **0.491** |
| 脸区 SSIM | 0.366 | **0.376** |
| 色差 | 22.5 | **22.3** |
| 手区 SSIM | 0.561 | 0.563 |
| 细节量 | 0.615 | 0.602 |

细节量略降 0.013（短笔比长笔碎一点），但 SSIM / 边缘召回 / 脸区 / 色差四项同时变好。笔长试过 1.0 / 1.6 / 2.2 / 3.0，2.2 之后饱和。

**0.1.75**：修部件标签。`splitFillParts` 里原本有一条 `(inHead && lum < 100) → hair`——只要暗色块落在头部区域就判成头发，于是**眼睛、眉毛、鼻影、唇线这些「头部里的暗块」全被吃进 hair**，脸部件里几乎没有暗色块。这就是为什么之前所有「按部件分配预算」的尝试（结构暗脊保底名额、色稿分块）都落不到皮肤上。

改成「暗块只要贴近皮肤连通域就算脸」（新增 `nearSkin` 判定，半径约画布短边的 2.2%），色稿-脸的暗块从 **~0 变成 97 个**（fills 325→329）。这一版整体指标是**中性**的，价值在于把五官暗块交还给脸部件，为 0.1.76 铺路。

同轮还试了五种结构暗脊分配策略（部件配额、中亮保底、细节密度自适应去重、放宽去重半径、放宽总额），收益都在 ±0.004 之间、且往往「脸涨了细节量就掉」，已全部回退并记进交接文档 §8——避免下一轮重复这段弯路。

**0.1.74**：新增第六轮「成稿-结构暗脊」。前五轮成稿是按误差降序取点、顺方向场画长笔、取笔上平均色——本质上在**铺平均色**，天生会把眼睛轮廓、唇线、鼻影这类「细而比周围暗的脊」抹平，这就是脸区一直糊的原因。之前试过调线稿阈值、调线色、调补笔透明度，全都没用。

用 oracle 实验定了方向：只把参考图脸区 5408 个真实暗脊像素贴到成品上，脸区 SSIM 就从 0.366 跳到 **0.498**——缺的不是颜色，是暗脊本身。因此加一轮专门画它们：全画面找「比 4px 邻域暗 ≥20」的点，按落差降序、间距去重，沿方向场追一小段，用**脊本身的颜色**（不是笔上平均色，平均色会洗淡）以 1.5px 细笔、0.75 透明度落笔。这一轮先画到副本上、算完误差才决定收不收。

默认 4000 笔实测：

| 指标 | 0.1.73 | 0.1.74 |
|---|---|---|
| SSIM | 0.486 | **0.489** |
| 边缘召回 | 0.440 | **0.463** |
| 细节量 | 0.575 | **0.617** |
| 色差 | 22.4 | 22.4 |
| 耗时 | 8.1s | 8.4s |

第二张参考图同样全面提升（SSIM 0.646→0.650、边缘召回 0.580→0.611、细节量 1.344→1.374）。

**0.1.73**：色稿的色块上限原来是死写的 800，`paintBaseMinArea` 调到 60/30/8 时色块能到 1100/1800/3000 个，全被 800 截掉——那三档**出图逐字节相同**，又是一个「参数在 schema 里、在回显里，就是不生效」的坑。同时默认 `minArea` 是 `w*h/12000`（1080×1440 约 130px），眼睛、嘴唇、花钿、发丝分叉这种小结构直接被当噪点丢掉，整张脸只剩几块大色团。

现在 `hardCap = paintBlocks × 8`（上限 4000），默认 `minArea = min(24, w*h/40000)`（同图约 8px）。默认 4000 笔的实测：

| 版本 | SSIM | 边缘召回 | 细节量 | 脸区 SSIM | 色差 |
|---|---|---|---|---|---|
| 0.1.72 | 0.475 | 0.385 | 0.529× | 0.345 | 22.7 |
| 0.1.73 | **0.486** | **0.440** | **0.575×** | **0.366** | **22.4** |

给到 12000 笔时差距更明显（SSIM 0.506→0.518、边缘召回 0.403→0.454、细节量 0.533→0.574）。第二张参考图（白发仙人）同样全面上升：SSIM 0.636→0.646、边缘召回 0.544→0.580、色差 13.7→13.4。笔数几乎不变，耗时 +0.2s。

**0.1.72**：`maxStrokes` 在闭环模式下真的生效了。以前成稿五轮的上限是硬编码的 `240/420/640/860/320`（合计 2480），预算永远大于它，所以 `maxStrokes=4000` 和 `12000` 出图**逐字节相同**，而回报里还写着「已加到 12000」。现在上限、取样间距、笔宽一起跟着预算缩放，默认 4000 的行为保持不变（逐字节一致）。实测同一张参考图：

| maxStrokes | 实际笔数 | 色差 | ΔE | SSIM | 边缘召回 | 耗时 |
|---|---|---|---|---|---|---|
| 4000（默认） | 2775 | 22.7 | 8.9 | 0.475 | 0.385 | ~11s |
| 12000 | 7500 | 21.5 | 8.4 | 0.506 | 0.403 | ~14s |
| 24000 | 14794 | 20.9 | 8.2 | 0.525 | 0.409 | ~21s |

12000 是性价比拐点，再往上边际收益递减。顺带把补笔去重的 O(n²) 换成格子哈希，40000 笔 36 秒内能出（以前卡到不可用）。`next` 建议不再说「闭环不看 maxStrokes」。

同时补了 5 个客观评测脚本（`tools/bench-paint.mjs`、`eval-quality.mjs`、`eval-regions.mjs`、`eval-lines.mjs`、`eval-seams.mjs`）：覆盖率 68.7%、色差 22.7 这两个数**报喜不报忧**——同一次复刻的 SSIM 只有 0.475、细节量只有参考图的一半、脸区 SSIM 0.345，肉眼看就是「脸糊、发丝成块」。以后改算法要先看这四个新指标。

**0.1.71**：草稿补重心/主轴 gesture——对主体 mask 做 PCA，沿主轴画一条穿过重心的长线（带一点弧度、0.055 透明度），草稿 33→34 笔；覆盖 68.7%、色差 22.7、ΔE 8.9 不变。

**0.1.70**：部件标签按头部区域修正——脸 bbox 左右扩 25%、下扩 5% 做 head 区域，深色填充只有落在头部附近才判头发，肩部深色衣料不再算头发；脸/手匹配阈值 0.4→0.5。色稿-头发 211→275、上装 624→580、脸 253→240；色差 22.7、ΔE 8.9 不变。

**0.1.69**：成稿补第五轮「成稿-高光」——亮度 ≥185 的点优先 ×1.3，范围外 ×0.45，320 笔；`meanColorDiff` 22.9→**22.7**、`meanDeltaE` 9.0→**8.9**，覆盖 68.7% 不变，耗时约 8.2s。成稿现在是 大关系 → 中间调 → 暗部 → 收形 → 高光。

**0.1.68**：色稿每个线稿单元按参考图局部平均取色（≥24px 才用局部均值，小单元沿用原色块），不再整块继承原色；`meanColorDiff` 23.3→**22.9**、`meanDeltaE` 9.1→**9.0**，覆盖 68.7% 不变，耗时约 12.4s。

**0.1.67**：色稿按线稿约束——线稿膨胀 1px 做 barrier，色块用扫描线栅格化后切成线稿缝里的连通块，不再跨线；逐 fill 切分改成扫描线后耗时 28s → **11.8s**，色块 800→约 1000，覆盖 68.7%、色差 23.3、ΔE 9.1；`paintStats.lineClippedFills` 记录切开数量。

**0.1.66**：线稿跨部件接笔——脸/发/衣/手/道具这些相邻部件的断线允许合并，但端点 ≤22px、方向 ≤0.55rad（比同部件更严），发梢搭脸、飘带压肩这类断线能接；首图线稿 368→360 笔，覆盖 69.0%、色差 23.2、ΔE 9.1 不变。

**0.1.65**：成稿四轮补上语义偏好——大关系仍全画面按误差补；中间调优先中间亮度区（55~215），暗部优先暗区（≤140），范围外的高误差点权重降到 0.72 不放弃；收形保持全画面。笔数保持 129/420/640/860，覆盖率 69.0%、色差 23.2、ΔE 9.1 不变。

**0.1.64**：草稿模块补构图辅助线——除 5 条主体轮廓外，从色阶边界抽 28 条长结构线，铅笔低透明、起收压感；草稿从 5 笔变 33 笔，先定大形再进线稿。指标保持：覆盖率 69.0%、色差 23.2、ΔE 9.1。

**0.1.63**：生成顺序改成真正的人类流程——草稿 → **线稿** → 色稿 → 成稿；线稿在色稿之前计算，最终层仍提到最上面，`paintStats.process` 和 CLI「过程」按人类顺序输出（`草稿 → 线稿 → 色稿-* → 成稿-*`），图层 z 序仍是 线稿在最上。首图 368 条线、色差 23.1，指标不变。

**0.1.62**：线稿按画师笔触经济合并——同部件、端点 ≤26px、方向差 ≤0.85rad 的骨架段接成一笔，按弧长给压感（起收 0.32、中间 0.9），线宽按部件 1.6/1.8/2.1，`taper=true`；首图线稿 571 → 368 笔、次图 541 → 329 笔；首图色差 23.1。

**0.1.61**：线稿按部件给窗口/阈值——脸/手/发小窗低阈值（`r 8~9, k .2~.24`），衣料大窗高阈值（`r 18, k .42`）压纹理噪点；线色按局部底色自动压暗（浅袍/白发不再留浅灰线）；骨架路径经过背景/非主体一律计弱，长直线伪线明显减少。首图结构线 571 条、色差 23.1；第二张 541 条、色差 13.2。

**0.1.60**：线稿专项——丢掉全图 top 7% Sobel 阈值，改**局部对比自适应**：窗口内梯度均值/标准差 + 暗部增益（深色衣褶/发丝不再被平均梯度吞），强种子 + 弱连通双阈值滞后接断线，骨架中心线描线；线稿层提到成稿补笔**之上**，不再被宽笔盖掉。参考图 758 条结构线（旧版 268），第二张彩稿 646 条；覆盖率/色差断言保留。

**0.1.59**：复刻管线按画师的顺序重做成**闭环四阶段**。用户提的原话是「这张拿到手不应该先起草稿然后线稿、色稿、成稿吗」——旧管线的顺序确实是「固有色平铺 → 暗部 → 过渡 → 精线稿 → 高光 → *构图草稿*」，等于先把颜色铺满再回头补草图。现在改成：

1. **草稿**：主体轮廓降采样后描 3~5 条粗线，从色阶边界抽 28 条长结构线，再沿主体主轴画 1 条重心 gesture；铅笔色、0.055~0.16 透明度、起收压感，只定形不抢戏
2. **线稿**：先勾线——按部件自适应（脸/发小窗低阈值、衣料大窗高阈值），窗口内梯度均值/标准差 + 暗部增益；强种子 + 弱连通滞后，沿骨架中心线描，断线合并成一笔并带压感；线色按局部底色自动压暗。线稿层最终提到最上面，但生成顺序在色稿之前
3. **色稿**：线稿之下按部件拆六层——`色稿-头发 / 上装 / 下装 / 道具 / 手 / 脸`（图层顺序按头发打底、脸压最上）；色块按线稿 barrier 切成缝里的连通块，不跨线；每个连通块按参考图局部平均取色；只铺固有色、故意画平，明暗留给成稿
4. **成稿**：五轮「渲染-做差-补笔」——大关系全画面；中间调优先中间亮度、暗部优先暗区、高光优先亮部，范围外高误差点降权不放弃；收形全画面。每轮按误差降序取上限，用顺方向场的长笔补，补完再算误差，不降就停

同一张白发仙人（1330×1773）：ΔE 10.3 → **4.5**，7 层 3870 笔。彩稿（1080×1440）：ΔE 10.3 → **8.5**，12 层 3676 笔。

顺带修的几处硬伤：
- 色块**按连通域**逐个提轮廓。以前整类像素合成一张 mask 再 marching squares，不相邻的碎片会被 stitch 串成一个奇形大环——实测有一块 `#98736e` 的环面积 22372，横穿浅蓝衣服，这才是「脸变棕、头发出蓝斑」的真凶
- 色块简化容差从 1.4 收到 0.95，腰带那种装饰纹样才不会被抹成方块
- 线稿过滤加「三成以上落在平滑渐变区就丢」，断边被连成横穿画面的直线不再出现
- 色块之间补一圈 1.6px 同色描边填白缝——`renderOps` 和 `rasterDoc` 两头都做了，保证 CLI 出的 png 和面板/导出的是同一张
- 整块落在白底上的白色块直接剔掉（以前会在深色衣服上压出一块白斑）
- `fix` 的守卫认出闭环层名（`草稿/色稿-*/线稿/成稿-*`），不再允许在彩稿上描黑线
- `next` 建议按闭环给：报补笔误差从多少降到多少，而不是劝 `maxStrokes`、`paintStages` 这些闭环根本不吃的老参数

**0.1.58**：复刻落笔方式重做——以前每一笔都是**网格里的一根固定长度短棒**（宽 26px、长 55px，401 根排在 20px 见方的规则网格上），所以整幅是点彩/碎笔质感，脸糊、衣料上有斑点阵列、发丝成锯齿。现在改成**沿形体刷**：从种子点顺着方向场走，走到「色差超阈值 / 出主体 / 走出本档明暗」才收笔，颜色取全程平均，一根笔只落在一个色区里，长度是按内容走出来的而不是给定的。同时：
- 暗部三档 + 过渡**共用一张覆盖图**，一块地方只刷一遍（以前同一处被 multiply 叠四层，颜色会叠灰）
- 底色从 8 色 120 块提到 **12 色 220 块**（上限 800），最小块面积门槛降一半，手指、五官这种小结构才分得出来
- 聚类时**排除白底**——白底原本参与 k-means，占着色位还把灰阶混成灰紫
- 精线稿 ΔL 6→10、ΔC 10→13，两侧都亮的亮度渐变不再描线；线稿上色不再拿白色描线（原来会在发光区画出一撮白米粒）
- 高光不落纯白，透明度 0.8→0.5，screen 不再把掌心烧成一坨死白

实测同一张 1080×1440 彩稿：ΔE 13.4 → **10.3**，笔数 4037 → 3602，耗时 20s → 15s。笔触从「胶囊短棒阵列」变成顺着火焰、衣褶、发流走的长笔。

**0.1.57**：删掉 `复刻.bat`。它包的是离线 CLI——另起临时目录跑完吐一张 PNG，跟你眼前那块画布毫无关系：笔迹不进文档、不能撤销、不能接着改。插件不该有这种"单独启动"的旁路，等于把最核心的东西（同一份文档）绕掉了。需要"不经过模型"时的正确入口已补进 `/op`：`{"op":"replicate","path":…}` 直接写进宿主当前文档，撤销/调层/继续画照常。`tools/replicate.mjs` 降级为开发自测与批量出图工具，不算使用入口。

**0.1.56**：修「每次启动都要老半天」的根因——`paint_canvas` 默认改成**全局注册**（以前默认按会话绑定，新会话里模型看不到这个工具，只能读目录/找端口去猜"画界是什么"）。诊断接口加 `hint`，`tools.ok:false` 时直接用中文说明原因和两种修法。`--target` 收敛改成双口径：同时报「非白区覆盖率」和「对应整幅」，并写明白底多少比例不落笔——避免"报达标但整幅只有 75%"看起来像骗人。

**0.1.55**：取消输入框斜杠命令 `/replicate` / `/rep`。命令面不进模型消息，跑完模型完全不知道发生了什么，接着想改图还得重新解释一遍；附件那条路也只在命令面上有，反而多一层。现在入口只剩两个：模型调 `paint_canvas action=replicate`（人在同一个会话里能继续对话改图），或 CLI `tools/replicate.mjs`（不依赖宿主）。`index.js` 里 `ctx.inject(["commands"])` / `commands.register` / 附件 readImage 那段全删，`tools/command-test.mjs` 一并删除。

**0.1.54**：去掉 PS 验证负担——删除 `psd-check.py` / `verify-0151.mjs` 和 README 里的 psd-tools/Photoshop 验证说明；`export format=all` 不再含 PSD（只出 PNG/SVG/PNG 序列）；`psd` 仅保留显式兼容，不验证、不再作为交付路径。

**0.1.53**：06 高光补洞——对每个部件做二值闭运算（手 7px、其余 5px），把部件内部的小白洞（高光/反光）并进 underlay，大背景洞保留；06 覆盖 86.7% → **97.9%**，`meanColorDiff` 32.3 → **32.1**，`meanDeltaE` 保持 12.6，自检 0 警告。

**0.1.52**：06 专项——部件级 underlay 改为只补「该部件色块没盖到的缝」，不再整块罩色；部件内按面积做色差再分配；自检 06 覆盖 63% → **86.7%**，`meanDeltaE` 13.1 → **12.6**，smoke 增加「6 个部件齐全 / 覆盖 ≥85 / 色差 ≤34」断言。

**0.1.51**：复刻内核二轮——06 改肤色连通域 + 主体启发式（脸/发/上装/下装/手/道具）+ 部件级缝隙 underlay（每部件只补自己的缝，按面积做色差再分配），06 自检覆盖从 63% 提到 86.7%；07 按 tone map 拆 3 个暗部层；笔迹加 `linkStrokes` 收笔/起笔衔接；`--target 0.95` 自动加笔数/缩 step 收敛；flat 判型/管线补测试并改用色阶连通域出块；10/12/13 标 `approx`（CLI 打 `~近似`）。工程：组 opacity 改整组 buffer 后乘一次；`export` 支持 SVG / 逐层 PNG；CLI 与 `/replicate` 补 `--target`/`--rounds`/`--rect`/`--formats`；`doc.json` 按层分文件（`layers/<id>.json`，哈希命中不重写）。

同一轮：`/replicate` 与 `/rep` 声明 `input.attachments: true`，支持「拖图进输入框 + 一条命令」直接复刻（此前会弹「不接受附件」）。


**0.1.50**：输入框斜杠命令 `/replicate`（简写 `/rep`）。这是宿主 `ctx.commands` 的命令面：命令直接对 agent 执行，**不产生模型消息、不耗 token**，所以不用等模型理解你在说什么。带参数解析（路径加不加引号都行、`--style` / `--strokes` / `--step` / `--rect x,y,w,h` / `--autofix` / `--no-check`），跑完把判型依据、层数笔数、两个覆盖率、自检、耗时、下一步直接渲染在会话里。新增 `tools/command-test.mjs`（注册面 / 空参数用法 / 引号空格路径 / 坏路径报错 / 参数解析，五组断言）。

**0.1.49**：把 `tools/replicate.mjs` 打进 npm 包（`files` 补一项）。0.1.48 只打了插件本体，从 registry 装下来的副本里没有这条 CLI；现在 `node node_modules/@xenra/dsh-draworld/tools/replicate.mjs --ref …` 也能直接跑，插件内的 `action=replicate` 不受影响。

**0.1.48**：复刻加单一入口——`action=replicate`（给 path 就建画布→导入→判型→跑管线→自检→diff）与 `tools/replicate.mjs` 一条 CLI 命令出成品。判型按「彩色像素占比 + 白底占比 + 量化色数 + 边缘密度」三选一（lineart / flat / paint），采样 20 万点约 30ms。报告新增 `inkCoveragePct`（相对参考图非白区域的覆盖率）——整幅覆盖率会被白底稀释，白底 78% 的线稿画满也只有 22%。顺手修 `copy` 线稿路径的 `maxLines` 默认 160 → 2400、`minLength` 16 → 8（原来 160 条只够画个记号，覆盖率只有 2%）。`replicate` 支持 `rect` 只复刻局部、`autoFix` 自动补漏、`autoCheck=false` 跳过自检。PROTOCOL 把这条命令提到了最前面。

**0.1.47**：修「装了新版但界面还说已是最新」——`localVersion` 原来在进程启动时算一次就冻住（`readLocalVersion()` 读插件目录的 `package.json`），运行中 pnpm/npm 覆盖了副本它也不认；改成每次 `checkUpdate` 都重新读。顺带把定时检查从 **6 小时缩到 30 分钟**，发版后最多半小时就能在界面上看到，不用重启。`/canvas-api/update` 现在回报的 `local` 永远是当前磁盘上的真实版本。

**0.1.46**：图层组从「固定 5 个壳」升级成真组——`groups[]` 顺序即 z 序、自定义组可增删改序、层可跨组移动与组内重排，`layers[]` 保持「同组连续」不变式（迁移与重载都守住）；新增 `action=group`（list/add/set/remove/move/moveLayer）与 `/op` 的 `group.*` / `layer.move`；`layer()` 支持 `组/层`、`组:层` 路径；骨架组禁止删除，删自定义组时 `force` 把层并到相邻组；面板组头加 `⋯`（组不透明度、改名、上移、下移、删组）、层拖拽换组、底部 `＋ 组`；新增 `tools/group-test.mjs`。



**0.1.45**：paint 补齐 14 层栈——01 构图草稿、02 透视空层、03 精线稿、04 线稿上色（clipTo line + lockAlpha）、05 闭塞线、06a–e 固有色五部件、07/08 两级暗部（tone map）、09 铺光、10 程序纹理、11 高光（clipTo base）、12 镭射反光（clipTo highlight）、13 氛围、14 调色层；`clipTo` 支持 `role:` 并集；面板加组折叠/组显隐、blend/lockAlpha/hue/clipTo/grade 控件与「自检」；新增 `action=check` 与 `/canvas-api/check`。

**0.1.44**：图层模型升级 v3——组 + role + `blend/clipTo/lockAlpha/hue`；宿主与面板渲染都改层缓冲合成（同一层 20 笔 multiply 只压一次）；`clipTo` 跨组掩码、`lockAlpha` 按基线裁点、`hue` 只转本层；旧文档按 role 迁移重排；paint 五步映射到 固有色/一级暗部/二级暗部/精线稿/高光（multiply/screen），base 给 line 让位；补 `tools/layer-render-test.mjs` 与 `tools/migrate-test.mjs`。

**0.1.43**：按四十二点评审重做 paint 内核——铺底 120→400 块（覆盖率贪心、白背景按四边连通域剔除、同色描边堵缝）；排序改成浅色先铺/深色后压；亮部不再被 `whiteFrac`/亮度门槛整片排除；过渡冷暖取色要求对侧 `whiteFrac<0.15`；收边改 ΔL/Δchroma 判据、暗侧原色×0.7、按 path 长度分配配额、法向 5 点取样；取色改量化众数、步长≤2；方向场改 RGB 三通道张量 + 双角插值；caps 真跟 `maxStrokes` 挂钩（默认 2000）；笔迹改单向+逐点压感、相干度/转角自适应；`paint` 跳过无用的 trace；彩稿验收改覆盖率+色差（ΔE 近似）；`fix` 在 paint 画布上直接拒绝；重跑前自动 snapshot。

**0.1.42**：`copy style=paint` 从「网格采样铺短线」改成画师五步管线（铺底/塑形/过渡/收边/点睛，5 层）；`paint` 与 `posterize` 只保留宿主一份实现（面板开着也走宿主）；工具回报加 `computedBy` / `paintLayers`，`/canvas-api/pixel` 可在工具没挂上时直接调宿主引擎；工具出口统一做无损 JSON 清洗（修 `view`/`doc` 的 `-0` 报错）；`/stroke` 支持 `mode:"fill"` 与 `holes`。

- 升号：`node tools/bump-version.mjs`（`--dry` 只打印）
- 回归：`node tools/tool-smoke.mjs`（假 ctx 跑 new → copy paint → posterize → doc/view，并断言返回体是无损 JSON）；`node tools/layer-render-test.mjs`（multiply 只压一次 / clipTo / hue / 组显隐）；`node tools/migrate-test.mjs`（v2→v3 role 归位与重排）；`node tools/paint-lab.mjs` + `python tools/render_lab.py` 生成五步带收笔预览，改笔法时看这个。
- 常驻监听：`node tools/watch-version.mjs`，盯 `index.js`、`client.js`、`README.md`、`icon.svg`、`cordis.patch.yml`、`locale/`，停手 8 秒补丁号 +1
- 发布：改完版本 → `git commit` → 打 tag → `gh release create v<version>`，再 `gh release upload <tag> <zip>`（本机 gh 不支持 `--attach`）
- zip 用 `git archive --format=zip --prefix=dsh-draworld/ -o <zip> <tag>` 生成，仓库 Release 里的 zip 就是可安装的完整插件

**更新提示**：插件自己会查有没有新版本——挂载后 3 秒查一次、之后每 6 小时查一次，画界顶栏出现「有新版本 vX（当前 vY）」+「一键更新」按钮 +「去 Release 下载」链接。查版本优先用 `git ls-remote --tags`（不依赖 TLS 信任链，公司网络里 Node 的 fetch 常被中间证书拦掉），git 不可用才退到 GitHub API。

「一键更新」走宿主暴露的 `pluginManager`（`ctx.get("pluginManager")`）：按 tag 拼出 `git+https://github.com/RUO-MO/dsh-draworld.git#vX`，交给 `updateBundle` 重装，和 git 安装的插件自己更新的方式一样。所以 git 地址装的也能收到更新，不需要等 npm 发版；宿主没暴露 `pluginManager`（非 DSH Desktop）时按钮会直说「这条就先去 Release 手动下载安装」。更新完成后一般要重启 DSH 才生效，页面会提示。不想让它上网：插件配置写 `updateCheck: false`；`pixelTimeout` 可调像素任务等待毫秒（默认 5000）。

## 已知限制

- 选区只有矩形与套索，没有魔棒；选区没有可视化的虚线框（只生效在落笔裁切上），`fill` 的边界也只认笔迹、不认选区。
- 混合模式只有 `normal` 与 `multiply`；滤镜、液化、透视变形属于像素管线，暂不做。
- 图层不能拖动排序、合并、复制，也不能双击改名。
- `view` / `ref` / `pick` / `compare` / `palette` / `trace` / `fill` 在没有界面时由宿主侧算，结果与面板渲染会有细微差异（笔刷边缘、抗锯齿）；`copy` / `fix` 自动择一，`copy style=paint` 与 `posterize` **固定宿主**（0.1.42 起）。量线宽、覆盖率这类指标仍然可信。
- `fill` 会按轮廓嵌套挖洞（区域里的高光、瞳孔不会被涂掉），但只在同一片连通区域里生效；种子点落在连通整片背景时会直接拒绝，提示你先有线稿或缩小 `rect`。
- `copy` 的自动判断看墨迹占比：线稿（占比 <13%）走中心线，照片走得边界；整幅偏灰、扫描发白时可能判成照片，此时显式传 `mode="center"` 更稳。
- `copy` 的色块也按轮廓嵌套挖洞；洞的判定是「被最小的更大闭合轮廓包住」，所以线断开、区域没闭合的地方不会被当成洞。
- `trace` / `copy` 的 `smooth` 会磨圆尖角：画得太顺但丢了锐角时给 0 或 1；要更顺给 3。`copy` 默认走贝塞尔拟合，发梢这类锐角可能被圆弧化，介意就 `fit=false`。
- `mode="center"` 的骨架追踪会给粗线量出中心路径，但交叉、发丝并线处会被切成多段（一条长线变几条短线），需要连笔时用 `mode="edge"` 或事后手工补。
- 宿主侧只吃 8bit PNG（不带调色板、不隔行、不是 16bit）；JPEG／WebP 会先转临时 PNG 再读，转出来的尺寸与原图一致，但色彩按系统解码器的默认色彩空间算。
- 线宽沿法线量、上限 16px：极粗的块面会被量宽，此时给 `size` 或用 `splitLines` 把它单独分到「粗线」层。
- `trace` 抽的是「墨迹边界」不是中心线：线很粗或图很糊时，描出来会略微偏外；`tolerance` 给到 2~4 通常能压成一条线。
- v3 14 层已落，但 02 透视仍是空层；06 是经典 CV 分割（肤色连通域 + 位置启发式），会拆错；10/12/13 是 `approx` 近似。
- 文档已按层分文件：主 `doc.json` 只存元数据，笔迹在 `layers/<id>.json`；保存时按层哈希只重写变化的层。快照仍是整份 JSON，所以大文档的 snapshot 会偏大。
- `copy style=paint` 的铺底上限 400 块，部件缝隙 underlay 另加约 700 块；极复杂彩稿仍可能漏边，自检 06 覆盖会直接报出来。重跑某一步会先 snapshot 再清空同名层，手画的笔迹要另存或改层名。
- 会话绑定对「打开画界之后」的请求生效；attach 成功的那一轮如果看不到 `paint_canvas`，它会在**下一轮**工具表里出现（运行中的 agent 不会动态长出新工具），这一轮可以先用 `/canvas-api/*` 顶着。`POST /attach` 的回报里带 `note` 说明。
- 界面代码改动后需要刷新一次页面才会生效；宿主代码改动需要停用再启用插件。
