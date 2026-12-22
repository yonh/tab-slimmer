# 10 — background 转移边采集（graphData）

**What to build:** background 在标签激活（tabs.onActivated）时记录 `prevHost → nextHost` 切换转移，聚合为转移计数，持久化到独立 storage 键 `graphData`（Shape: `{ edges: [from, to, count], updatedAt }`）。上限保护：总边数 > 4000 时淘汰 count 最低边；`get-graph` 消息返回 { ok, graph }，图谱视图专用，不进 get-state 广播。

**Blocked by:** 02（骨架）

**Status:** ready-for-agent

- [ ] onActivated 转移记录（同一 host 内部切换不计）
- [ ] graphData 持久化 + 上限淘汰
- [ ] `get-graph` 消息处理（含空数据兜底）