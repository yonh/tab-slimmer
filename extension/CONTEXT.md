# Vertical Tabs

浏览器扩展：在侧边栏垂直展示所有标签页并统计高频访问；新增的「快捷访问页」覆盖浏览器新标签页，以方格/列表渲染全部标签，供快速访问与分组。

## Language

**Host（宿主）**:
Tab 消息中按 URL 解析出的主机名（hostname），是统计聚合的稳定实体（tabId 会被浏览器复用，宿主不会）。
_Avoid_: 域名、站点、domain

**快捷访问页（Home）**:
覆盖浏览器新标签页的扩展页面；以方格（默认）或列表渲染全部标签，支持分组与快速访问。侧边栏保留跳转入口。
_Avoid_: 首页、New Tab 页

**分组模式（Grouping mode）**:
快捷访问页对标签进行分组的维度。当前确定支持「按域名」；「按功能分类」为规划中的维度，数据模型未定。
_Avoid_: 分组方式

**域名分组（Domain grouping）**:
按 Host 将标签归组；同名 Host 跨窗口合并为一组；无 Host 的页面（chrome://、about: 等）归入「浏览器内部页」兜底组。

**功能分类（Functional category）**:
内置站点分类表（开发/视频/社交/办公…）+ 用户手动归属覆盖的固定分类；每个 Host 属于一个分类，未收录的 Host 归「未分类」。是快捷访问页的第二种分组维度（v2，见 ADR-0003）。
_Avoid_: 分组、逻辑分组

**未分类（Uncategorized）**:
未收录进内置分类表、也未手动归类的 Host 所属的兜底分类；恒排在功能分组视图最后。

**图谱视图（Graph view）**:
快捷访问页第三种分组模式（Obsidian 式节点图）：节点 = 站点 Host（大小∝热度、颜色∝分类），边 = 切换转移计数（background 采集）。见 ADR-0004。
_Avoid_: 节点图、关系图

**转移边（Transition edge）**:
一次标签激活产生的 `prevHost → nextHost` 切换记录的聚合计数；图谱边的粗细 ∝ 计数。与「会话共现」区分（v2 候选，语义不同）。

**方格视图 / 列表视图（Grid view / List view）**:
快捷访问页的两种渲染形态；默认方格，可切换并记忆偏好。

**浏览器内部页（Browser-internal page）**:
无 Host、无法解析为 http/https 站点的页面（chrome://、about:、edge:// 等），在域名分组中归入同名兜底组。