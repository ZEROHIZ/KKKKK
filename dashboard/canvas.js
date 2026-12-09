/**
 * Agent Autoloop 无限画布团队编排器（纯原生 ES Module，零外部依赖）。
 *
 * 核心职责：
 * 1. 提供无限平移/缩放点阵画布（0.35x ~ 2.0x）、左侧 Bot 卡片库（点击加入/拖拽投放/一键示例主从布局）、
 *    顶部模式工具栏（选择 V / 连线 L / 框选成组 G / 缩放 / 居中适应 / 编译应用 / 向主节点派活 / MAX_HOPS=8 护栏提示）
 *    与右侧可折叠拓扑摘要及图例面板。
 * 2. 支持 Bot 节点拖拽吸附（10px 网格）、主/子角色切换、实时运行状态灯（在线/运行中/待拍板/离线）、
 *    端口拖拽与连线模式创建有向边（delegate 蓝色实线 / report 绿色虚线）及边选中浮窗编辑。
 * 3. 支持框选成组（CanvasGroup）自动纳管内部子 Agent、组框拖拽联动与缩放、重命名、
 *    组内互聊开关（peerChat）、指定组长主持（groupLeaderId）、发言可见策略（visibilityMode）、最大轮次（1~10）与一键发起只读会议，并自动绘制组内紫色点线与直连下级展示。
 *
 * 对外接口契约：
 * export function createInfiniteCanvas({
 *   container, getWorkspace, getState, onChange, onCompile, onDispatchLeader, onInspectBot, onStartMeeting, onOpenMeetings, onToast
 * }) => { render(), fitView(), setWorkspace(ws), setState(st) }
 */

const NODE_W = 248;
const NODE_H_FALLBACK = 148;
const GRID_STEP = 10;
const MIN_ZOOM = 0.35;
const MAX_ZOOM = 2.0;

const STYLES_ID = "ic-styles";

const CANVAS_STYLES = `
.ic-root {
  --ic-bg: var(--bg, #0d1117);
  --ic-stage: #090d13;
  --ic-panel: var(--panel, #161b22);
  --ic-panel-2: var(--panel-2, #1b212a);
  --ic-hover: var(--panel-hover, #212833);
  --ic-border: var(--border, #30363d);
  --ic-text: var(--text, #e6edf3);
  --ic-muted: var(--muted, #8b949e);
  --ic-accent: var(--accent, #58a6ff);
  --ic-green: var(--green, #3fb950);
  --ic-yellow: var(--yellow, #d29922);
  --ic-red: var(--red, #f85149);
  --ic-purple: var(--purple, #bc8cff);
  display: flex;
  flex-direction: column;
  width: 100%;
  height: 100%;
  min-height: 520px;
  background: var(--ic-stage);
  border: none;
  border-radius: 0;
  overflow: hidden;
  color: var(--ic-text);
  position: relative;
  user-select: none;
  font-family: inherit;
}

.ic-root * {
  box-sizing: border-box;
}

/* 顶部工具栏 */
.ic-toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px 12px;
  padding: 8px 12px;
  background: var(--ic-panel);
  border-bottom: 1px solid var(--ic-border);
  z-index: 15;
  flex-shrink: 0;
}

.ic-tb-group {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.ic-seg {
  display: inline-flex;
  align-items: center;
  background: var(--ic-bg);
  border: 1px solid var(--ic-border);
  border-radius: 7px;
  padding: 2px;
  gap: 2px;
}

.ic-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  padding: 5px 10px;
  border-radius: 6px;
  border: 1px solid var(--ic-border);
  background: var(--ic-panel-2);
  color: var(--ic-text);
  font-size: 12px;
  line-height: 1.3;
  cursor: pointer;
  transition: background 0.14s, border-color 0.14s, color 0.14s;
  white-space: nowrap;
}

.ic-btn:hover {
  background: var(--ic-hover);
  border-color: #484f58;
}

.ic-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.ic-seg .ic-btn {
  border-color: transparent;
  background: transparent;
  color: var(--ic-muted);
  padding: 5px 9px;
}

.ic-seg .ic-btn:hover {
  color: var(--ic-text);
  background: rgba(255, 255, 255, 0.05);
}

.ic-seg .ic-btn.active {
  background: #1f6feb;
  color: #fff;
  font-weight: 500;
}

.ic-btn.primary {
  background: #238636;
  border-color: rgba(240, 246, 252, 0.12);
  color: #fff;
  font-weight: 500;
}
.ic-btn.primary:hover { background: #2ea043; }

.ic-btn.accent {
  background: #1f6feb;
  border-color: rgba(240, 246, 252, 0.12);
  color: #fff;
  font-weight: 500;
}
.ic-btn.accent:hover { background: #388bfd; }

.ic-btn.danger {
  color: var(--ic-red);
  border-color: rgba(248, 81, 73, 0.42);
  background: rgba(248, 81, 73, 0.08);
}
.ic-btn.danger:hover { background: rgba(248, 81, 73, 0.18); }

.ic-btn.ghost {
  background: transparent;
  border-color: transparent;
  color: var(--ic-muted);
  padding: 4px 7px;
}
.ic-btn.ghost:hover {
  color: var(--ic-text);
  background: rgba(255, 255, 255, 0.06);
}

.ic-zoom-label {
  min-width: 50px;
  text-align: center;
  font-variant-numeric: tabular-nums;
}

.ic-hop-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 4px 9px;
  border-radius: 99px;
  font-size: 11px;
  border: 1px solid rgba(210, 153, 34, 0.45);
  background: rgba(210, 153, 34, 0.11);
  color: #e3b341;
  cursor: help;
}

.ic-hop-pill.idle {
  border-color: rgba(139, 148, 158, 0.35);
  background: rgba(139, 148, 158, 0.08);
  color: var(--ic-muted);
}

.ic-dirty-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--ic-yellow);
  display: inline-block;
  box-shadow: 0 0 6px rgba(210, 153, 34, 0.8);
}

/* 主体三栏 */
.ic-body {
  display: flex;
  flex: 1;
  min-height: 0;
  position: relative;
  overflow: hidden;
}

/* 左侧 Bot 卡片库 */
.ic-sidebar {
  width: 236px;
  flex-shrink: 0;
  background: var(--ic-panel);
  border-right: 1px solid var(--ic-border);
  display: flex;
  flex-direction: column;
  min-height: 0;
  z-index: 10;
}

.ic-side-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 10px 12px;
  border-bottom: 1px solid var(--ic-border);
  font-size: 12px;
  font-weight: 600;
}

.ic-side-actions {
  padding: 8px 10px;
  border-bottom: 1px solid rgba(48, 54, 61, 0.6);
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.ic-side-list {
  flex: 1;
  overflow-y: auto;
  padding: 8px 10px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.ic-palette-item {
  background: var(--ic-panel-2);
  border: 1px solid var(--ic-border);
  border-radius: 8px;
  padding: 9px 10px;
  display: flex;
  flex-direction: column;
  gap: 5px;
  transition: border-color 0.14s, background 0.14s;
}

.ic-palette-item[draggable="true"] {
  cursor: grab;
}

.ic-palette-item[draggable="true"]:hover {
  border-color: var(--ic-accent);
  background: var(--ic-hover);
}

.ic-palette-item.on-canvas {
  border-color: rgba(63, 185, 80, 0.35);
  cursor: pointer;
}

.ic-palette-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}

.ic-palette-name {
  font-size: 13px;
  font-weight: 600;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.ic-palette-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  align-items: center;
}

.ic-palette-cwd {
  font-size: 11px;
  color: var(--ic-muted);
  font-family: "Cascadia Code", Consolas, monospace;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.ic-tag {
  display: inline-flex;
  align-items: center;
  padding: 1px 6px;
  border-radius: 99px;
  font-size: 10px;
  border: 1px solid var(--ic-border);
  color: var(--ic-muted);
  background: rgba(13, 17, 23, 0.55);
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.ic-tag.blue { color: var(--ic-accent); border-color: rgba(88, 166, 255, 0.4); background: rgba(88, 166, 255, 0.1); }
.ic-tag.green { color: var(--ic-green); border-color: rgba(63, 185, 80, 0.4); background: rgba(63, 185, 80, 0.1); }
.ic-tag.purple { color: var(--ic-purple); border-color: rgba(188, 140, 255, 0.4); background: rgba(188, 140, 255, 0.1); }
.ic-tag.yellow { color: #e3b341; border-color: rgba(210, 153, 34, 0.45); background: rgba(210, 153, 34, 0.12); }
.ic-tag.leader-badge { color: #ffd37a; border-color: rgba(227, 179, 65, 0.65); background: rgba(210, 153, 34, 0.22); font-weight: 600; }

/* 无限画布视口 */
.ic-stage {
  flex: 1;
  position: relative;
  overflow: hidden;
  background-color: var(--ic-stage);
  background-image: radial-gradient(circle, rgba(139, 148, 158, 0.28) 1.25px, transparent 1.25px);
  touch-action: none;
  cursor: grab;
}

.ic-stage.is-panning { cursor: grabbing; }
.ic-stage.mode-connect { cursor: crosshair; }
.ic-stage.mode-group { cursor: crosshair; }
.ic-stage.drag-over {
  box-shadow: inset 0 0 0 2px var(--ic-accent);
}

.ic-world {
  position: absolute;
  top: 0;
  left: 0;
  transform-origin: 0 0;
  will-change: transform;
}

.ic-groups-layer {
  position: absolute;
  top: 0;
  left: 0;
  z-index: 1;
}

.ic-edges-svg {
  position: absolute;
  top: 0;
  left: 0;
  width: 1px;
  height: 1px;
  overflow: visible;
  pointer-events: none;
  z-index: 2;
}

.ic-nodes-layer {
  position: absolute;
  top: 0;
  left: 0;
  z-index: 3;
}

/* 框选分组框 */
.ic-group {
  position: absolute;
  border-radius: 12px;
  border: 2px dashed rgba(139, 148, 158, 0.45);
  background: rgba(139, 148, 158, 0.05);
  transition: border-color 0.15s, background 0.15s;
}

.ic-group.peer-on {
  border-color: rgba(188, 140, 255, 0.58);
  background: rgba(188, 140, 255, 0.065);
  box-shadow: 0 0 0 1px rgba(188, 140, 255, 0.14) inset;
}

.ic-group-header {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  padding: 6px 10px;
  background: rgba(22, 27, 34, 0.92);
  border-bottom: 1px solid rgba(48, 54, 61, 0.85);
  border-radius: 10px 10px 0 0;
  cursor: grab;
  touch-action: none;
}

.ic-group-header:active { cursor: grabbing; }

.ic-group-name {
  background: rgba(13, 17, 23, 0.7);
  border: 1px solid transparent;
  color: var(--ic-text);
  font-size: 12px;
  font-weight: 600;
  padding: 2px 6px;
  border-radius: 5px;
  width: 112px;
  user-select: text;
}

.ic-group-name:hover { border-color: var(--ic-border); }
.ic-group-name:focus {
  outline: none;
  border-color: var(--ic-purple);
  background: var(--ic-bg);
}

.ic-group-check {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 11px;
  color: var(--ic-text);
  cursor: pointer;
  white-space: nowrap;
}

.ic-group-check input {
  margin: 0;
  cursor: pointer;
  accent-color: var(--ic-purple);
}

.ic-group-rounds {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  font-size: 11px;
  color: var(--ic-muted);
}

.ic-group-rounds select,
.ic-group-leader select,
.ic-group-vis select {
  width: auto;
  max-width: 112px;
  padding: 1px 4px;
  font-size: 11px;
  border-radius: 4px;
  background: var(--ic-bg);
  color: var(--ic-text);
  border: 1px solid var(--ic-border);
}

.ic-group-leader {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  font-size: 11px;
  color: #e3b341;
}

.ic-group-vis {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  font-size: 11px;
  color: var(--ic-purple);
}

.ic-group-meet {
  padding: 2px 7px;
  border-radius: 4px;
  font-size: 11px;
  cursor: pointer;
  border: 1px solid rgba(188, 140, 255, 0.5);
  background: rgba(188, 140, 255, 0.16);
  color: #e2c5ff;
}

.ic-group-meet:hover:not(:disabled) {
  background: rgba(188, 140, 255, 0.28);
}

.ic-group-meet:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}

.ic-group-del {
  margin-left: auto;
  background: transparent;
  border: none;
  color: var(--ic-muted);
  cursor: pointer;
  font-size: 13px;
  padding: 2px 5px;
  border-radius: 4px;
  line-height: 1;
}

.ic-group-del:hover {
  color: var(--ic-red);
  background: rgba(248, 81, 73, 0.14);
}

.ic-group-resize {
  position: absolute;
  right: 2px;
  bottom: 2px;
  width: 16px;
  height: 16px;
  cursor: nwse-resize;
  touch-action: none;
  opacity: 0.65;
}

.ic-group-resize::after {
  content: "";
  position: absolute;
  right: 3px;
  bottom: 3px;
  width: 8px;
  height: 8px;
  border-right: 2px solid var(--ic-muted);
  border-bottom: 2px solid var(--ic-muted);
  border-radius: 1px;
}

.ic-marquee {
  position: absolute;
  border: 2px dashed var(--ic-purple);
  background: rgba(188, 140, 255, 0.14);
  border-radius: 10px;
  pointer-events: none;
  z-index: 8;
}

/* Bot 节点卡片 */
.ic-node {
  position: absolute;
  width: 248px;
  background: var(--ic-panel);
  border: 1.5px solid var(--ic-border);
  border-radius: 10px;
  box-shadow: 0 6px 20px rgba(0, 0, 0, 0.42);
  transition: border-color 0.14s, box-shadow 0.14s;
}

.ic-node:hover {
  border-color: #4b5563;
}

.ic-node.role-leader {
  border-color: rgba(88, 166, 255, 0.72);
  box-shadow: 0 6px 22px rgba(31, 111, 235, 0.22);
}

.ic-node.role-leader .ic-node-header {
  background: linear-gradient(90deg, rgba(31, 111, 235, 0.22), rgba(22, 27, 34, 0.9));
}

.ic-node.is-selected {
  border-color: var(--ic-accent);
  box-shadow: 0 0 0 2px rgba(88, 166, 255, 0.35), 0 8px 24px rgba(0, 0, 0, 0.5);
}

.ic-node.is-flash {
  animation: ic-flash 0.9s ease;
}

@keyframes ic-flash {
  0%, 100% { box-shadow: 0 6px 20px rgba(0, 0, 0, 0.42); }
  40% { box-shadow: 0 0 0 4px rgba(88, 166, 255, 0.7), 0 8px 28px rgba(88, 166, 255, 0.4); }
}

.ic-node.connect-target {
  border-color: var(--ic-green);
  box-shadow: 0 0 0 3px rgba(63, 185, 80, 0.35);
}

.ic-node-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  padding: 8px 10px;
  border-bottom: 1px solid rgba(48, 54, 61, 0.75);
  border-radius: 8px 8px 0 0;
  background: var(--ic-panel-2);
  cursor: grab;
  touch-action: none;
}

.ic-node-header:active { cursor: grabbing; }

.ic-node-title-wrap {
  display: flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
  flex: 1;
}

.ic-node-name {
  font-size: 13px;
  font-weight: 600;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* 实时状态灯 */
.ic-status-dot {
  width: 9px;
  height: 9px;
  border-radius: 50%;
  flex-shrink: 0;
  background: var(--ic-red);
}

.ic-status-dot.is-online {
  background: var(--ic-green);
  box-shadow: 0 0 7px rgba(63, 185, 80, 0.7);
}

.ic-status-dot.is-running {
  background: var(--ic-accent);
  box-shadow: 0 0 0 0 rgba(88, 166, 255, 0.8);
  animation: ic-pulse 1.5s infinite;
}

.ic-status-dot.is-waiting {
  background: var(--ic-yellow);
  box-shadow: 0 0 7px rgba(210, 153, 34, 0.8);
}

.ic-status-dot.is-offline {
  background: var(--ic-red);
}

@keyframes ic-pulse {
  0% { box-shadow: 0 0 0 0 rgba(88, 166, 255, 0.75); }
  70% { box-shadow: 0 0 0 7px rgba(88, 166, 255, 0); }
  100% { box-shadow: 0 0 0 0 rgba(88, 166, 255, 0); }
}

.ic-role-btn {
  padding: 2px 7px;
  border-radius: 99px;
  font-size: 10px;
  font-weight: 600;
  cursor: pointer;
  border: 1px solid var(--ic-border);
  background: var(--ic-bg);
  color: var(--ic-muted);
  flex-shrink: 0;
  transition: all 0.14s;
}

.ic-role-btn.leader {
  background: rgba(88, 166, 255, 0.18);
  border-color: rgba(88, 166, 255, 0.6);
  color: #79c0ff;
}

.ic-role-btn.mid {
  background: rgba(163, 113, 247, 0.16);
  border-color: rgba(163, 113, 247, 0.58);
  color: #d2a8ff;
}

.ic-role-btn.worker {
  background: rgba(63, 185, 80, 0.12);
  border-color: rgba(63, 185, 80, 0.45);
  color: #7ee787;
}

.ic-role-btn:hover { filter: brightness(1.18); }

.ic-node-body {
  padding: 8px 10px;
  display: flex;
  flex-direction: column;
  gap: 5px;
}

.ic-node-badges {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
}

.ic-node-cwd {
  font-size: 11px;
  color: var(--ic-muted);
  font-family: "Cascadia Code", Consolas, monospace;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.ic-node-prompt {
  font-size: 11px;
  color: #9ba5b1;
  line-height: 1.35;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
  word-break: break-word;
}

.ic-node-subs {
  font-size: 11px;
  color: #79c0ff;
  background: rgba(88, 166, 255, 0.08);
  border: 1px solid rgba(88, 166, 255, 0.25);
  border-radius: 5px;
  padding: 2px 6px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.ic-node-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  padding: 6px 10px 7px;
  border-top: 1px solid rgba(48, 54, 61, 0.55);
}

.ic-node-status-text {
  font-size: 10px;
  color: var(--ic-muted);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.ic-node-actions {
  display: flex;
  gap: 4px;
  flex-shrink: 0;
}

.ic-mini-btn {
  padding: 2px 7px;
  font-size: 11px;
  border-radius: 5px;
  border: 1px solid var(--ic-border);
  background: var(--ic-panel-2);
  color: var(--ic-text);
  cursor: pointer;
}

.ic-mini-btn:hover { background: var(--ic-hover); border-color: #484f58; }
.ic-mini-btn.del:hover { color: var(--ic-red); border-color: rgba(248, 81, 73, 0.45); }

/* 输入/输出端口圆点 */
.ic-port {
  position: absolute;
  width: 13px;
  height: 13px;
  border-radius: 50%;
  background: var(--ic-panel-2);
  border: 2px solid var(--ic-muted);
  cursor: crosshair;
  touch-action: none;
  z-index: 5;
  transition: transform 0.12s, border-color 0.12s, background 0.12s;
}

.ic-port:hover,
.ic-stage.mode-connect .ic-port {
  transform: scale(1.22);
}

.ic-port.port-in {
  border-color: var(--ic-green);
}
.ic-port.port-in:hover { background: var(--ic-green); }

.ic-port.port-out {
  border-color: var(--ic-accent);
}
.ic-port.port-out:hover { background: var(--ic-accent); }

.ic-port.pos-left   { left: -7px; top: 50%; margin-top: -6.5px; }
.ic-port.pos-top    { top: -7px; left: 50%; margin-left: -6.5px; }
.ic-port.pos-right  { right: -7px; top: 50%; margin-top: -6.5px; }
.ic-port.pos-bottom { bottom: -7px; left: 50%; margin-left: -6.5px; }

/* SVG 连线与标签 */
.ic-edge-hit {
  fill: none;
  stroke: transparent;
  stroke-width: 18;
  cursor: pointer;
  pointer-events: stroke;
}

.ic-edge-path {
  fill: none;
  stroke-width: 2.3;
  pointer-events: none;
  transition: stroke-width 0.12s;
}

.ic-edge-path.delegate { stroke: #58a6ff; }
.ic-edge-path.report { stroke: #3fb950; stroke-dasharray: 7 5; }
.ic-edge-path.selected { stroke-width: 3.6; filter: drop-shadow(0 0 5px rgba(88, 166, 255, 0.7)); }
.ic-edge-path.report.selected { filter: drop-shadow(0 0 5px rgba(63, 185, 80, 0.7)); }

.ic-edge-label-g {
  cursor: pointer;
  pointer-events: all;
}

.ic-peer-path {
  fill: none;
  stroke: rgba(188, 140, 255, 0.68);
  stroke-width: 1.8;
  stroke-dasharray: 3 5;
  pointer-events: none;
}

.ic-temp-edge {
  fill: none;
  stroke: #79c0ff;
  stroke-width: 2.2;
  stroke-dasharray: 6 4;
  pointer-events: none;
}

/* 边选中浮窗 */
.ic-popover {
  position: absolute;
  z-index: 25;
  background: #1b222c;
  border: 1px solid #444c56;
  border-radius: 9px;
  padding: 9px 11px;
  box-shadow: 0 10px 28px rgba(0, 0, 0, 0.55);
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 205px;
  transform: translate(-50%, -100%);
  margin-top: -12px;
}

.ic-popover-title {
  font-size: 12px;
  font-weight: 600;
  color: var(--ic-text);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.ic-popover-actions {
  display: flex;
  gap: 6px;
}

/* 派活主节点选择浮窗 */
.ic-dispatch-menu {
  position: absolute;
  top: 46px;
  right: 12px;
  z-index: 30;
  background: #1b222c;
  border: 1px solid #444c56;
  border-radius: 9px;
  padding: 8px;
  box-shadow: 0 10px 28px rgba(0, 0, 0, 0.55);
  min-width: 210px;
  display: flex;
  flex-direction: column;
  gap: 5px;
}

.ic-dispatch-menu-title {
  font-size: 11px;
  color: var(--ic-muted);
  padding: 2px 6px 4px;
}

/* 空画布引导 */
.ic-empty-hint {
  position: absolute;
  left: 50%;
  top: 50%;
  transform: translate(-50%, -50%);
  background: rgba(22, 27, 34, 0.9);
  border: 1px dashed var(--ic-border);
  border-radius: 12px;
  padding: 20px 24px;
  text-align: center;
  max-width: 380px;
  z-index: 6;
}

.ic-empty-hint h4 {
  margin: 0 0 6px;
  font-size: 15px;
}

.ic-empty-hint p {
  margin: 0 0 12px;
  font-size: 12px;
  color: var(--ic-muted);
  line-height: 1.55;
}

/* 右侧拓扑摘要与图例面板 */
.ic-inspector {
  width: 262px;
  flex-shrink: 0;
  background: var(--ic-panel);
  border-left: 1px solid var(--ic-border);
  display: flex;
  flex-direction: column;
  min-height: 0;
  z-index: 10;
  transition: width 0.18s ease;
}

.ic-inspector.collapsed {
  width: 36px;
}

.ic-insp-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 10px 10px;
  border-bottom: 1px solid var(--ic-border);
  font-size: 12px;
  font-weight: 600;
  gap: 6px;
}

.ic-inspector.collapsed .ic-insp-title,
.ic-inspector.collapsed .ic-insp-body {
  display: none;
}

.ic-insp-body {
  flex: 1;
  overflow-y: auto;
  padding: 10px 12px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.ic-stat-grid {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: 6px;
}

.ic-stat-box {
  background: var(--ic-panel-2);
  border: 1px solid var(--ic-border);
  border-radius: 7px;
  padding: 7px 6px;
  text-align: center;
}

.ic-stat-num {
  font-size: 17px;
  font-weight: 700;
  line-height: 1.2;
}

.ic-stat-lbl {
  font-size: 10px;
  color: var(--ic-muted);
  margin-top: 2px;
}

.ic-insp-sec-title {
  font-size: 11px;
  font-weight: 600;
  color: var(--ic-muted);
  margin-bottom: 6px;
  text-transform: uppercase;
  letter-spacing: 0.3px;
}

.ic-flow-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.ic-flow-card {
  background: var(--ic-bg);
  border: 1px solid var(--ic-border);
  border-radius: 7px;
  padding: 7px 9px;
  font-size: 11px;
  line-height: 1.5;
  color: #c9d1d9;
  word-break: break-word;
}

.ic-flow-warn {
  background: rgba(210, 153, 34, 0.08);
  border: 1px solid rgba(210, 153, 34, 0.35);
  border-radius: 7px;
  padding: 7px 9px;
  font-size: 11px;
  color: #e3b341;
  line-height: 1.45;
}

.ic-legend-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
  font-size: 11px;
  color: var(--ic-muted);
}

.ic-legend-row {
  display: flex;
  align-items: center;
  gap: 8px;
}

.ic-swatch {
  width: 24px;
  height: 0;
  flex-shrink: 0;
}

.ic-swatch.delegate { border-top: 2.5px solid #58a6ff; }
.ic-swatch.report { border-top: 2.5px dashed #3fb950; }
.ic-swatch.peer { border-top: 2px dotted #bc8cff; }

.ic-kbd-hint {
  font-size: 11px;
  color: var(--ic-muted);
  line-height: 1.6;
  background: var(--ic-bg);
  border: 1px solid var(--ic-border);
  border-radius: 7px;
  padding: 7px 9px;
}

.ic-kbd-hint kbd {
  display: inline-block;
  padding: 0 4px;
  border-radius: 4px;
  border: 1px solid var(--ic-border);
  background: var(--ic-panel-2);
  color: var(--ic-text);
  font-family: inherit;
  font-size: 10px;
}

/* 底部提示条 */
.ic-statusbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 5px 12px;
  font-size: 11px;
  color: var(--ic-muted);
  background: var(--ic-panel);
  border-top: 1px solid var(--ic-border);
  flex-shrink: 0;
}

@media (max-width: 980px) {
  .ic-sidebar { width: 196px; }
  .ic-inspector { width: 220px; }
}
`;

function injectStyles() {
  if (typeof document === "undefined") return;
  if (document.getElementById(STYLES_ID)) return;
  const style = document.createElement("style");
  style.id = STYLES_ID;
  style.textContent = CANVAS_STYLES;
  document.head.appendChild(style);
}

function esc(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function clamp(val, min, max) {
  return Math.max(min, Math.min(max, val));
}

function snap(val) {
  return Math.round(val / GRID_STEP) * GRID_STEP;
}

function uid(prefix) {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

function nextGroupId(groups) {
  const used = new Set((groups || []).map((g) => g.id));
  let idx = 1;
  while (used.has(`g${idx}`)) idx += 1;
  return `g${idx}`;
}

function shortPath(p) {
  if (!p) return "未设置目录";
  const str = String(p);
  if (str.length <= 32) return str;
  const parts = str.split(/[\\/]/).filter(Boolean);
  if (parts.length <= 2) return `…${str.slice(-28)}`;
  return `${parts[0]}\\…\\${parts.slice(-2).join("\\")}`;
}

function deepClone(obj) {
  if (typeof structuredClone === "function") return structuredClone(obj);
  return JSON.parse(JSON.stringify(obj));
}

function normalizeWorkspace(ws) {
  const base = ws && typeof ws === "object" ? deepClone(ws) : {};
  const bots = Array.isArray(base.bots) ? base.bots : [];
  const rawCanvas = base.canvas && typeof base.canvas === "object" ? base.canvas : {};
  const rawVp = rawCanvas.viewport && typeof rawCanvas.viewport === "object" ? rawCanvas.viewport : {};
  const viewport = {
    x: Number.isFinite(Number(rawVp.x)) ? Number(rawVp.x) : 40,
    y: Number.isFinite(Number(rawVp.y)) ? Number(rawVp.y) : 40,
    zoom: clamp(Number.isFinite(Number(rawVp.zoom)) ? Number(rawVp.zoom) : 1, MIN_ZOOM, MAX_ZOOM),
  };
  const nodes = Array.isArray(rawCanvas.nodes)
    ? rawCanvas.nodes.map((n) => ({
        botId: String(n.botId || ""),
        x: Number.isFinite(Number(n.x)) ? Number(n.x) : 80,
        y: Number.isFinite(Number(n.y)) ? Number(n.y) : 80,
        role: n.role === "leader" ? "leader" : "worker",
      }))
    : [];
  const edges = Array.isArray(rawCanvas.edges)
    ? rawCanvas.edges.map((e, i) => ({
        id: String(e.id || `edge-${i + 1}`),
        from: String(e.from || ""),
        to: String(e.to || ""),
        kind: e.kind === "report" ? "report" : "delegate",
      }))
    : [];
  const groups = Array.isArray(rawCanvas.groups)
    ? rawCanvas.groups.map((g, i) => {
        const botIds = Array.isArray(g.botIds) ? [...new Set(g.botIds.map(String))] : [];
        const peerChat = Boolean(g.peerChat);
        const rawLeader = typeof g.groupLeaderId === "string" ? g.groupLeaderId.trim() : "";
        const groupLeaderId = botIds.includes(rawLeader) ? rawLeader : peerChat && botIds.length > 0 ? botIds[0] : "";
        const visibilityMode = ["leader-summary", "full-shared", "blind-only"].includes(g.visibilityMode)
          ? g.visibilityMode
          : "leader-summary";
        return {
          id: String(g.id || `g${i + 1}`),
          name: String(g.name || `协作组 ${i + 1}`),
          x: Number.isFinite(Number(g.x)) ? Number(g.x) : 40,
          y: Number.isFinite(Number(g.y)) ? Number(g.y) : 40,
          width: Math.max(180, Number.isFinite(Number(g.width)) ? Number(g.width) : 320),
          height: Math.max(140, Number.isFinite(Number(g.height)) ? Number(g.height) : 240),
          botIds,
          peerChat,
          groupLeaderId,
          visibilityMode,
          maxPeerRounds: clamp(Math.round(Number(g.maxPeerRounds) || 3), 1, 10),
        };
      })
    : [];
  base.bots = bots;
  base.canvas = { viewport, nodes, edges, groups };
  return base;
}

/**
 * 根据内核实时状态计算单个 Bot 节点的显示状态。
 * 返回 { cls: 'is-online'|'is-running'|'is-waiting'|'is-offline', label, tip }
 */
function resolveBotStatus(botId, st) {
  if (!st || st.offline) {
    return { cls: "is-offline", label: "中台未连接", tip: "中台当前离线" };
  }
  const agents = Array.isArray(st.agents) ? st.agents : [];
  const runs = Array.isArray(st.runs) ? st.runs : [];
  const cards = Array.isArray(st.cards) ? st.cards : [];
  const lines = Array.isArray(st.lines) ? st.lines : [];

  const ag = agents.find((a) => a.id === botId);
  const running =
    (ag && ag.totals && ag.totals.running > 0) ||
    runs.some((r) => r.agent === botId && r.state === "claimed");

  if (running) {
    return { cls: "is-running", label: "运行中", tip: "当前有正在执行的轮次" };
  }

  const ruleToAgent = new Map(lines.map((l) => [l.name, l.agent]));
  const waitingCard = cards.some((c) => {
    if (c.agent === botId) return true;
    const ruleName = c.rule || "";
    if (ruleToAgent.get(ruleName) === botId) return true;
    return (
      ruleName === `bot:${botId}` ||
      ruleName === `canvas:leader:${botId}` ||
      ruleName.startsWith(`canvas:leader:${botId}:s`) ||
      ruleName === `canvas:task:${botId}` ||
      ruleName === `canvas:report:${botId}` ||
      ruleName.endsWith(`:${botId}`)
    );
  });

  if (waitingCard) {
    return { cls: "is-waiting", label: "等待拍板", tip: "有待你处理的决策/留意卡片" };
  }

  if (ag && ag.online) {
    if (ag.limited) {
      return { cls: "is-waiting", label: "限流冷却", tip: `限流至 ${ag.limited.until || ""}` };
    }
    return { cls: "is-online", label: "在线就绪", tip: `Worker ${ag.worker || ""} 在线` };
  }

  if (!ag) {
    return { cls: "is-offline", label: "未应用", tip: "尚未编译并应用到中台 rules.json" };
  }
  return { cls: "is-offline", label: "离线", tip: `Worker ${ag.worker || ""} 当前离线` };
}

/**
 * 构建无限画布团队编排器实例。
 */
export function createInfiniteCanvas({
  container,
  getWorkspace,
  getState,
  onChange,
  onCompile,
  onDispatchLeader,
  onInspectBot,
  onStartMeeting,
  onOpenMeetings,
  onToast,
} = {}) {
  if (!container) {
    throw new Error("createInfiniteCanvas 需要有效的 container DOM 节点");
  }

  injectStyles();

  let workspace = normalizeWorkspace(getWorkspace?.());
  let state = getState?.() || null;

  let mode = "select"; // "select" | "connect" | "group"
  let selectedEdgeId = null;
  let selectedNodeId = null;
  let inspectorCollapsed = false;
  let hasUnappliedChanges = false;
  let isCompiling = false;
  let showDispatchMenu = false;
  let spacePressed = false;
  let isInteracting = false;
  let pendingWorkspace = null;
  let wheelPersistTimer = null;

  // 节点实测高度缓存，用于精确计算端口与分组中心点
  const nodeHeights = new Map();

  // 临时交互状态
  let activeDrag = null; // { type: 'pan'|'node'|'group'|'resize'|'connect'|'marquee', ... }
  let tempEdge = null; // { fromBotId, x1, y1, x2, y2, hoverBotId }
  let marqueeRect = null; // { x, y, width, height }

  // 搭建持久化 DOM 骨架
  container.innerHTML = "";
  const root = document.createElement("div");
  root.className = "ic-root";
  root.innerHTML = `
    <div class="ic-toolbar">
      <div class="ic-tb-group">
        <div class="ic-seg" data-role="mode-seg">
          <button type="button" class="ic-btn active" data-mode="select" title="选择节点、拖拽移动、拖拽空白平移 (快捷键 V)">选择/拖拽 (V)</button>
          <button type="button" class="ic-btn" data-mode="connect" title="从源节点拖到目标节点创建派发/汇报连线 (快捷键 L)">连线模式 (L)</button>
          <button type="button" class="ic-btn" data-mode="group" title="在画布拖出框选区域，将子 Agent 编入互聊小组 (快捷键 G)">框选成组 (G)</button>
        </div>
      </div>

      <div class="ic-tb-group">
        <div class="ic-seg">
          <button type="button" class="ic-btn" data-zoom="out" title="缩小">－</button>
          <button type="button" class="ic-btn ic-zoom-label" data-zoom="reset" title="重置为 100%">100%</button>
          <button type="button" class="ic-btn" data-zoom="in" title="放大">＋</button>
        </div>
        <button type="button" class="ic-btn" data-action="fit" title="自动居中并缩放以显示全部节点与分组">居中适应 (Fit)</button>
      </div>

      <div class="ic-tb-group">
        <span class="ic-hop-pill idle" data-role="hop-pill">只读会议室 · 整场1跳</span>
        <button type="button" class="ic-btn" data-action="meetings" title="查看所有小组只读会议记录与纪要回放">会议记录</button>
        <button type="button" class="ic-btn primary" data-action="compile">校验并应用到中台</button>
        <button type="button" class="ic-btn accent" data-action="dispatch">向主 Agent 派活</button>
      </div>
    </div>

    <div class="ic-body">
      <aside class="ic-sidebar">
        <div class="ic-side-head">
          <span>Bot 卡片库</span>
          <span class="ic-tag" data-role="bot-count">0</span>
        </div>
        <div class="ic-side-actions" data-role="side-actions"></div>
        <div class="ic-side-list" data-role="side-list"></div>
      </aside>

      <div class="ic-stage" data-role="stage">
        <div class="ic-world" data-role="world">
          <div class="ic-groups-layer" data-role="groups-layer"></div>
          <svg class="ic-edges-svg" data-role="edges-svg"></svg>
          <div class="ic-nodes-layer" data-role="nodes-layer"></div>
        </div>
        <div class="ic-empty-hint" data-role="empty-hint" style="display:none;"></div>
        <div class="ic-popover" data-role="edge-popover" style="display:none;"></div>
      </div>

      <aside class="ic-inspector" data-role="inspector">
        <div class="ic-insp-head">
          <span class="ic-insp-title">团队拓扑摘要</span>
          <button type="button" class="ic-btn ghost" data-action="toggle-inspector" title="展开/收起右侧面板">»</button>
        </div>
        <div class="ic-insp-body" data-role="insp-body"></div>
      </aside>
    </div>

    <div class="ic-statusbar">
      <span data-role="status-hint">提示：滚轮以光标为中心缩放，拖拽空白区域或按住 Space 拖拽平移，拖拽节点端口可连线。</span>
      <span data-role="status-coords">缩放 100%</span>
    </div>

    <div class="ic-dispatch-menu" data-role="dispatch-menu" style="display:none;"></div>
  `;
  container.appendChild(root);

  const el = {
    modeSeg: root.querySelector('[data-role="mode-seg"]'),
    zoomLabel: root.querySelector('[data-zoom="reset"]'),
    hopPill: root.querySelector('[data-role="hop-pill"]'),
    btnCompile: root.querySelector('[data-action="compile"]'),
    btnDispatch: root.querySelector('[data-action="dispatch"]'),
    botCount: root.querySelector('[data-role="bot-count"]'),
    sideActions: root.querySelector('[data-role="side-actions"]'),
    sideList: root.querySelector('[data-role="side-list"]'),
    stage: root.querySelector('[data-role="stage"]'),
    world: root.querySelector('[data-role="world"]'),
    groupsLayer: root.querySelector('[data-role="groups-layer"]'),
    edgesSvg: root.querySelector('[data-role="edges-svg"]'),
    nodesLayer: root.querySelector('[data-role="nodes-layer"]'),
    emptyHint: root.querySelector('[data-role="empty-hint"]'),
    edgePopover: root.querySelector('[data-role="edge-popover"]'),
    inspector: root.querySelector('[data-role="inspector"]'),
    inspToggle: root.querySelector('[data-action="toggle-inspector"]'),
    inspBody: root.querySelector('[data-role="insp-body"]'),
    statusHint: root.querySelector('[data-role="status-hint"]'),
    statusCoords: root.querySelector('[data-role="status-coords"]'),
    dispatchMenu: root.querySelector('[data-role="dispatch-menu"]'),
  };

  function toast(msg, type = "ok") {
    if (typeof onToast === "function") onToast(msg, type);
  }

  function getBotMap() {
    const map = new Map();
    for (const b of workspace.bots || []) {
      if (b && b.id) map.set(b.id, b);
    }
    return map;
  }

  function getValidNodes() {
    const botMap = getBotMap();
    return workspace.canvas.nodes.filter((n) => botMap.has(n.botId));
  }

  function getNodeHeight(botId) {
    return nodeHeights.get(botId) || NODE_H_FALLBACK;
  }

  function getNodeRect(node) {
    return {
      x: node.x,
      y: node.y,
      width: NODE_W,
      height: getNodeHeight(node.botId),
    };
  }

  function screenToWorld(clientX, clientY) {
    const rect = el.stage.getBoundingClientRect();
    const vp = workspace.canvas.viewport;
    return {
      x: (clientX - rect.left - vp.x) / vp.zoom,
      y: (clientY - rect.top - vp.y) / vp.zoom,
    };
  }

  function worldToStage(wx, wy) {
    const vp = workspace.canvas.viewport;
    return {
      x: wx * vp.zoom + vp.x,
      y: wy * vp.zoom + vp.y,
    };
  }

  function recomputeGroupMembers() {
    const validNodes = getValidNodes();
    for (const grp of workspace.canvas.groups) {
      const members = [];
      for (const node of validNodes) {
        if (node.role !== "worker") continue;
        const r = getNodeRect(node);
        const cx = r.x + r.width / 2;
        const cy = r.y + r.height / 2;
        if (cx >= grp.x && cx <= grp.x + grp.width && cy >= grp.y && cy <= grp.y + grp.height) {
          members.push(node.botId);
        }
      }
      grp.botIds = members;
      if (grp.groupLeaderId && !members.includes(grp.groupLeaderId)) {
        grp.groupLeaderId = members[0] || "";
      } else if (!grp.groupLeaderId && grp.peerChat && members.length > 0) {
        grp.groupLeaderId = members[0];
      }
    }
  }

  function emitChange(compile = false, markDirty = true) {
    if (markDirty) hasUnappliedChanges = true;
    renderToolbarState();
    const snapshot = deepClone(workspace);
    Promise.resolve(onChange?.(snapshot, compile)).catch((err) => {
      toast(err?.message || "保存画布失败", "err");
    });
  }

  function scheduleViewportPersist() {
    clearTimeout(wheelPersistTimer);
    wheelPersistTimer = setTimeout(() => {
      emitChange(false, false);
    }, 350);
  }

  function applyViewportTransform() {
    const vp = workspace.canvas.viewport;
    const grid = 20 * vp.zoom;
    el.stage.style.backgroundSize = `${grid}px ${grid}px`;
    el.stage.style.backgroundPosition = `${vp.x}px ${vp.y}px`;
    el.world.style.transform = `translate(${vp.x}px, ${vp.y}px) scale(${vp.zoom})`;
    const pct = `${Math.round(vp.zoom * 100)}%`;
    el.zoomLabel.textContent = pct;
    el.statusCoords.textContent = `缩放 ${pct} · 节点 ${getValidNodes().length} · 连线 ${workspace.canvas.edges.length} · 分组 ${workspace.canvas.groups.length}`;
    if (selectedEdgeId) positionEdgePopover();
  }

  function setMode(nextMode) {
    mode = nextMode;
    el.stage.classList.toggle("mode-connect", mode === "connect");
    el.stage.classList.toggle("mode-group", mode === "group");
    for (const btn of el.modeSeg.querySelectorAll("[data-mode]")) {
      btn.classList.toggle("active", btn.dataset.mode === mode);
    }
    const hints = {
      select: "选择/拖拽模式：拖动节点标题栏移动位置，拖动空白处平移，拖动端口圆点快速连线。",
      connect: "连线模式 (L)：从一个 Bot 节点拖向另一个 Bot 节点创建派发/汇报连线，按 Esc 返回选择模式。",
      group: "框选成组模式 (G)：在画布上拖出矩形框，自动框入区域内的子 Agent 并开启组内协作。",
    };
    el.statusHint.textContent = hints[mode] || hints.select;
  }

  /* ==================== 渲染各区域 ==================== */

  function renderToolbarState() {
    const peerGroups = workspace.canvas.groups.filter((g) => g.peerChat && g.botIds.length >= 2);
    const maxRounds = peerGroups.reduce((m, g) => Math.max(m, g.maxPeerRounds || 3), 0);
    if (peerGroups.length > 0) {
      el.hopPill.className = "ic-hop-pill";
      el.hopPill.textContent = `只读会议室（${peerGroups.length}组 · 整场1跳 · ≤${maxRounds}轮）`;
      el.hopPill.title =
        "只读小组会议室（方案二）：讨论阶段强制切只读禁止修改文件，整场多轮会议仅占内核 1 跳，散会由组长决定是否上报主节点。";
    } else {
      el.hopPill.className = "ic-hop-pill idle";
      el.hopPill.textContent = "只读会议室 · 整场1跳";
      el.hopPill.title =
        "框选子 Agent 并开启「组内互相沟通」后，将自动编译为只读小组会议室（讨论禁改文件，整场仅占 1 跳）。";
    }

    el.btnCompile.disabled = isCompiling;
    if (isCompiling) {
      el.btnCompile.textContent = "编译应用中...";
    } else if (hasUnappliedChanges) {
      el.btnCompile.innerHTML = `<span class="ic-dirty-dot"></span> 校验并应用到中台`;
    } else {
      el.btnCompile.textContent = "校验并应用到中台";
    }

    const leaders = getValidNodes().filter((n) => n.role === "leader");
    el.btnDispatch.title =
      leaders.length > 0
        ? `向画布主 Agent 派发协作任务（当前 ${leaders.length} 个主节点）`
        : "请先在画布上将至少一个节点设为主 Agent (Leader)";
  }

  function renderSidebar() {
    const bots = workspace.bots || [];
    const onCanvasIds = new Set(getValidNodes().map((n) => n.botId));
    el.botCount.textContent = `${onCanvasIds.size}/${bots.length}`;

    // 空画布快捷按钮
    if (onCanvasIds.size === 0 && bots.length >= 2) {
      el.sideActions.style.display = "flex";
      el.sideActions.innerHTML = `
        <button type="button" class="ic-btn accent" data-action="quick-layout" style="width:100%;">
          一键放入示例主从布局
        </button>
      `;
    } else {
      el.sideActions.style.display = "none";
      el.sideActions.innerHTML = "";
    }

    if (bots.length === 0) {
      el.sideList.innerHTML = `<div style="font-size:12px;color:var(--ic-muted);padding:12px 4px;line-height:1.6;">
        暂无 Bot 卡片。<br/>请先到「Bot 卡片工坊」创建至少 1 个 Bot。
      </div>`;
      return;
    }

    el.sideList.innerHTML = bots
      .map((bot) => {
        const placed = onCanvasIds.has(bot.id);
        const node = placed ? workspace.canvas.nodes.find((n) => n.botId === bot.id) : null;
        const status = resolveBotStatus(bot.id, state);
        return `
          <div class="ic-palette-item ${placed ? "on-canvas" : ""}"
               data-palette-bot="${esc(bot.id)}"
               draggable="${placed ? "false" : "true"}"
               title="${placed ? "点击定位到画布上的此节点" : "拖拽到右侧画布或点击「+ 加入画布」"}">
            <div class="ic-palette-top">
              <div style="display:flex;align-items:center;gap:6px;min-width:0;">
                <span class="ic-status-dot ${status.cls}" title="${esc(status.tip)}"></span>
                <span class="ic-palette-name">${esc(bot.name || bot.id)}</span>
              </div>
              ${
                placed
                  ? `<span class="ic-tag ${node?.role === "leader" ? "blue" : "green"}">${node?.role === "leader" ? "主" : "子"} · 已在画布</span>`
                  : `<button type="button" class="ic-mini-btn" data-add-bot="${esc(bot.id)}">+ 加入画布</button>`
              }
            </div>
            <div class="ic-palette-meta">
              <span class="ic-tag">${esc(bot.use || "acp")}</span>
              ${bot.model ? `<span class="ic-tag blue">${esc(bot.model)}</span>` : ""}
            </div>
            <div class="ic-palette-cwd" title="${esc(bot.cwd || "")}">${esc(shortPath(bot.cwd))}</div>
          </div>
        `;
      })
      .join("");
  }

  function renderGroups() {
    const groups = workspace.canvas.groups;
    const botMap = getBotMap();
    el.groupsLayer.innerHTML = groups
      .map((g) => {
        const botIds = g.botIds || [];
        const count = botIds.length;
        const activeLeader = botIds.includes(g.groupLeaderId) ? g.groupLeaderId : botIds[0] || "";
        const leaderOpts = botIds.length
          ? botIds
              .map((bid) => {
                const bName = botMap.get(bid)?.name || bid;
                return `<option value="${esc(bid)}" ${activeLeader === bid ? "selected" : ""}>${esc(bName)}</option>`;
              })
              .join("")
          : `<option value="">无成员</option>`;
        const roundOpts = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]
          .map((n) => `<option value="${n}" ${g.maxPeerRounds === n ? "selected" : ""}>${n}轮</option>`)
          .join("");
        const visOpts = [
          ["leader-summary", "摘要共享(推荐)"],
          ["full-shared", "全员原文"],
          ["blind-only", "仅组长可见"],
        ]
          .map(([v, lbl]) => `<option value="${v}" ${(g.visibilityMode || "leader-summary") === v ? "selected" : ""}>${lbl}</option>`)
          .join("");
        const canMeet = g.peerChat && count >= 2;
        return `
          <div class="ic-group ${g.peerChat ? "peer-on" : ""}"
               data-group-id="${esc(g.id)}"
               style="left:${g.x}px;top:${g.y}px;width:${g.width}px;height:${g.height}px;">
            <div class="ic-group-header" data-group-drag="${esc(g.id)}">
              <input type="text" class="ic-group-name" data-group-name="${esc(g.id)}" value="${esc(g.name)}" title="点击重命名分组" />
              <span class="ic-tag ${g.peerChat ? "purple" : ""}">${count} 个子 Agent</span>
              <label class="ic-group-check" title="开启后启用只读小组会议室（讨论强制只读，整场只占1跳）；关闭时各自直接向主 Agent 汇报">
                <input type="checkbox" data-group-peer="${esc(g.id)}" ${g.peerChat ? "checked" : ""} />
                <span>组内互相沟通</span>
              </label>
              <label class="ic-group-leader" title="指定组长：负责中场总结与决定散会后是否汇报主 Agent">
                <span>组长</span>
                <select data-group-leader="${esc(g.id)}" ${g.peerChat && count ? "" : "disabled"}>${leaderOpts}</select>
              </label>
              <label class="ic-group-vis" title="首轮始终并行盲说防从众；第2轮起按所选策略共享信息">
                <span>可见</span>
                <select data-group-visibility="${esc(g.id)}" ${g.peerChat ? "" : "disabled"}>${visOpts}</select>
              </label>
              <label class="ic-group-rounds" title="只读会议室最大轮次上限（1~10轮，整场仅占1跳）">
                <span>上限</span>
                <select data-group-rounds="${esc(g.id)}" ${g.peerChat ? "" : "disabled"}>${roundOpts}</select>
              </label>
              <button type="button" class="ic-group-meet" data-group-meet="${esc(g.id)}" ${canMeet ? "" : "disabled"} title="直接召开该小组只读讨论会议">开会</button>
              <button type="button" class="ic-group-del" data-group-del="${esc(g.id)}" title="删除分组框（保留内部 Bot 节点）">✕</button>
            </div>
            <div class="ic-group-resize" data-group-resize="${esc(g.id)}" title="拖拽右下角调整分组框大小"></div>
          </div>
        `;
      })
      .join("");
  }

  function renderNodes() {
    const botMap = getBotMap();
    const validNodes = getValidNodes();
    const nodeIdSet = new Set(validNodes.map((n) => n.botId));

    // 计算当前每个开启互聊小组的组长集合与每个节点的直接下级集合
    const groupLeaderMap = new Map();
    for (const grp of workspace.canvas.groups) {
      if (!grp.peerChat || (grp.botIds || []).length < 2) continue;
      const gl = grp.botIds.includes(grp.groupLeaderId) ? grp.groupLeaderId : grp.botIds[0];
      if (gl) {
        const list = groupLeaderMap.get(gl) || [];
        list.push(grp.name);
        groupLeaderMap.set(gl, list);
      }
    }
    const directSubsMap = new Map();
    for (const edge of workspace.canvas.edges) {
      if (edge.kind !== "delegate" || !nodeIdSet.has(edge.from) || !nodeIdSet.has(edge.to)) continue;
      const list = directSubsMap.get(edge.from) || [];
      if (!list.includes(edge.to)) list.push(edge.to);
      directSubsMap.set(edge.from, list);
    }

    if (validNodes.length === 0) {
      el.nodesLayer.innerHTML = "";
      el.emptyHint.style.display = "block";
      const canQuick = (workspace.bots || []).length >= 2;
      el.emptyHint.innerHTML = `
        <h4>开始编排你的多 Agent 协作团队</h4>
        <p>从左侧「Bot 卡片库」点击「+ 加入画布」或直接拖拽 Bot 到这里。<br/>
        设定 1 个主 Agent（派发任务）与多个子 Agent（执行与汇报），还可以用「框选成组 (G)」让组内子 Agent 互相沟通！</p>
        ${
          canQuick
            ? `<button type="button" class="ic-btn accent" data-action="quick-layout">一键放入示例主从布局</button>`
            : `<span style="font-size:11px;color:var(--ic-muted);">提示：有 2 个及以上 Bot 卡片后可使用「一键放入示例主从布局」</span>`
        }
      `;
      return;
    }

    el.emptyHint.style.display = "none";

    const delegateEdgesList = (workspace.canvas?.edges || []).filter((e) => e.kind === "delegate");
    el.nodesLayer.innerHTML = validNodes
      .map((node) => {
        const bot = botMap.get(node.botId);
        const isLeader = node.role === "leader";
        const hasUpstream = delegateEdgesList.some((e) => e.to === node.botId);
        const hasDownstream = delegateEdgesList.some((e) => e.from === node.botId);
        const isMiddleLeader = hasUpstream && hasDownstream;
        const roleBtnClass = isMiddleLeader ? "mid" : isLeader ? "leader" : "worker";
        const roleBtnLabel = isMiddleLeader ? "项目组长" : isLeader ? "总控主 Agent" : "子 Agent";
        const status = resolveBotStatus(node.botId, state);
        const selected = selectedNodeId === node.botId;
        const cliText = bot.use || "acp";
        const promptPreview = (bot.rolePrompt || "").trim();
        const leadGroups = groupLeaderMap.get(node.botId) || [];
        const directSubNames = (directSubsMap.get(node.botId) || []).map((id) => botMap.get(id)?.name || id);
        return `
          <div class="ic-node ${isLeader ? "role-leader" : "role-worker"} ${selected ? "is-selected" : ""}"
               data-node-id="${esc(node.botId)}"
               style="left:${node.x}px;top:${node.y}px;">
            <div class="ic-port port-in pos-left" data-port="in" data-port-bot="${esc(node.botId)}" title="输入端口（接收连线）"></div>
            <div class="ic-port port-in pos-top" data-port="in" data-port-bot="${esc(node.botId)}" title="输入端口（接收连线）"></div>
            <div class="ic-port port-out pos-right" data-port="out" data-port-bot="${esc(node.botId)}" title="输出端口（拖出创建连线）"></div>
            <div class="ic-port port-out pos-bottom" data-port="out" data-port-bot="${esc(node.botId)}" title="输出端口（拖出创建连线）"></div>

            <div class="ic-node-header" data-node-drag="${esc(node.botId)}">
              <div class="ic-node-title-wrap">
                <span class="ic-status-dot ${status.cls}" data-status-dot="${esc(node.botId)}" title="${esc(status.tip)}"></span>
                <span class="ic-node-name" title="${esc(bot.name || bot.id)} (${esc(bot.id)})">${esc(bot.name || bot.id)}</span>
              </div>
              <button type="button" class="ic-role-btn ${roleBtnClass}"
                      data-toggle-role="${esc(node.botId)}"
                      title="点击切换主 Agent (Leader) / 子 Agent (Worker)">
                ${roleBtnLabel}
              </button>
            </div>

            <div class="ic-node-body">
              <div class="ic-node-badges">
                <span class="ic-tag">${esc(cliText)}</span>
                ${leadGroups.length ? `<span class="ic-tag leader-badge" title="负责主持小组「${esc(leadGroups.join("、"))}」讨论并决定是否汇报">★ 组长</span>` : ""}
                ${bot.model ? `<span class="ic-tag blue" title="模型：${esc(bot.model)}">${esc(bot.model)}</span>` : ""}
                ${bot.effort ? `<span class="ic-tag purple">深度:${esc(bot.effort)}</span>` : ""}
              </div>
              <div class="ic-node-cwd" title="${esc(bot.cwd || "")}">📁 ${esc(shortPath(bot.cwd))}</div>
              ${directSubNames.length ? `<div class="ic-node-subs" title="直连下级：${esc(directSubNames.join("、"))}">↳ 直连下级：${esc(directSubNames.join("、"))}</div>` : ""}
              ${promptPreview ? `<div class="ic-node-prompt" title="${esc(promptPreview)}">${esc(promptPreview)}</div>` : ""}
            </div>

            <div class="ic-node-footer">
              <span class="ic-node-status-text" data-status-text="${esc(node.botId)}">${esc(status.label)}</span>
              <div class="ic-node-actions">
                <button type="button" class="ic-mini-btn" data-inspect-bot="${esc(node.botId)}">编辑</button>
                <button type="button" class="ic-mini-btn del" data-remove-node="${esc(node.botId)}">移出画布</button>
              </div>
            </div>
          </div>
        `;
      })
      .join("");

    // 测量真实节点高度，避免连线与分组中心偏差
    for (const nodeEl of el.nodesLayer.querySelectorAll(".ic-node")) {
      const id = nodeEl.dataset.nodeId;
      if (id && nodeEl.offsetHeight > 40) {
        nodeHeights.set(id, nodeEl.offsetHeight);
      }
    }
  }

  function updateNodeStatusOnly() {
    for (const dot of el.nodesLayer.querySelectorAll("[data-status-dot]")) {
      const botId = dot.dataset.statusDot;
      const status = resolveBotStatus(botId, state);
      dot.className = `ic-status-dot ${status.cls}`;
      dot.title = status.tip;
      const textEl = el.nodesLayer.querySelector(`[data-status-text="${CSS.escape(botId)}"]`);
      if (textEl) textEl.textContent = status.label;
    }
    // 同步侧边栏小圆点
    for (const item of el.sideList.querySelectorAll("[data-palette-bot]")) {
      const botId = item.dataset.paletteBot;
      const dot = item.querySelector(".ic-status-dot");
      if (!dot) continue;
      const status = resolveBotStatus(botId, state);
      dot.className = `ic-status-dot ${status.cls}`;
      dot.title = status.tip;
    }
  }

  /**
   * 计算两个节点之间贝塞尔曲线的路径与中点，自动避开双向重边重叠。
   */
  function computeEdgeGeometry(fromNode, toNode, hasReverse) {
    const r1 = getNodeRect(fromNode);
    const r2 = getNodeRect(toNode);
    const c1 = { x: r1.x + r1.width / 2, y: r1.y + r1.height / 2 };
    const c2 = { x: r2.x + r2.width / 2, y: r2.y + r2.height / 2 };
    const dx = c2.x - c1.x;
    const dy = c2.y - c1.y;

    let x1, y1, x2, y2, cx1, cy1, cx2, cy2;

    if (Math.abs(dx) >= Math.abs(dy) * 0.65) {
      // 水平为主
      const rightToLeft = dx >= 0;
      const offsetY = hasReverse ? (rightToLeft ? -16 : 16) : 0;
      x1 = rightToLeft ? r1.x + r1.width : r1.x;
      y1 = c1.y + offsetY;
      x2 = rightToLeft ? r2.x : r2.x + r2.width;
      y2 = c2.y + offsetY;
      const bend = clamp(Math.abs(x2 - x1) * 0.45, 55, 190);
      const curveShift = hasReverse ? (rightToLeft ? -28 : 28) : 0;
      cx1 = rightToLeft ? x1 + bend : x1 - bend;
      cy1 = y1 + curveShift;
      cx2 = rightToLeft ? x2 - bend : x2 + bend;
      cy2 = y2 + curveShift;
    } else {
      // 垂直为主
      const topToBottom = dy >= 0;
      const offsetX = hasReverse ? (topToBottom ? -20 : 20) : 0;
      x1 = c1.x + offsetX;
      y1 = topToBottom ? r1.y + r1.height : r1.y;
      x2 = c2.x + offsetX;
      y2 = topToBottom ? r2.y : r2.y + r2.height;
      const bend = clamp(Math.abs(y2 - y1) * 0.45, 50, 170);
      const curveShift = hasReverse ? (topToBottom ? -26 : 26) : 0;
      cx1 = x1 + curveShift;
      cy1 = topToBottom ? y1 + bend : y1 - bend;
      cx2 = x2 + curveShift;
      cy2 = topToBottom ? y2 - bend : y2 + bend;
    }

    // 三次贝塞尔曲线 t=0.5 处精确中点
    const mx = 0.125 * x1 + 0.375 * cx1 + 0.375 * cx2 + 0.125 * x2;
    const my = 0.125 * y1 + 0.375 * cy1 + 0.375 * cy2 + 0.125 * y2;

    return {
      d: `M ${x1} ${y1} C ${cx1} ${cy1}, ${cx2} ${cy2}, ${x2} ${y2}`,
      mx,
      my,
    };
  }

  function renderEdges() {
    const validNodes = getValidNodes();
    const nodeMap = new Map(validNodes.map((n) => [n.botId, n]));
    const edges = workspace.canvas.edges.filter((e) => nodeMap.has(e.from) && nodeMap.has(e.to));

    const defs = `
      <defs>
        <marker id="ic-arrow-delegate" viewBox="0 0 12 12" refX="10" refY="6" markerWidth="8" markerHeight="8" orient="auto-start-reverse">
          <path d="M 1 1.5 L 10.5 6 L 1 10.5 z" fill="#58a6ff"></path>
        </marker>
        <marker id="ic-arrow-report" viewBox="0 0 12 12" refX="10" refY="6" markerWidth="8" markerHeight="8" orient="auto-start-reverse">
          <path d="M 1 1.5 L 10.5 6 L 1 10.5 z" fill="#3fb950"></path>
        </marker>
        <marker id="ic-arrow-temp" viewBox="0 0 12 12" refX="10" refY="6" markerWidth="8" markerHeight="8" orient="auto">
          <path d="M 1 1.5 L 10.5 6 L 1 10.5 z" fill="#79c0ff"></path>
        </marker>
        <marker id="ic-dot-peer" viewBox="0 0 8 8" refX="4" refY="4" markerWidth="5" markerHeight="5">
          <circle cx="4" cy="4" r="3" fill="#bc8cff"></circle>
        </marker>
      </defs>
    `;

    // 1. 组内互聊紫色点线（peerChat === true 的分组）
    const peerParts = [];
    const seenPairs = new Set();
    for (const grp of workspace.canvas.groups) {
      if (!grp.peerChat) continue;
      const members = (grp.botIds || []).filter((id) => nodeMap.has(id));
      if (members.length < 2) continue;

      // 超过 5 个成员时绘制环形+跨接避免过度杂乱，5 个及以内绘制全连接
      const pairs = [];
      if (members.length <= 5) {
        for (let i = 0; i < members.length; i++) {
          for (let j = i + 1; j < members.length; j++) {
            pairs.push([members[i], members[j]]);
          }
        }
      } else {
        for (let i = 0; i < members.length; i++) {
          pairs.push([members[i], members[(i + 1) % members.length]]);
        }
      }

      for (const [aId, bId] of pairs) {
        const key = aId < bId ? `${aId}::${bId}` : `${bId}::${aId}`;
        if (seenPairs.has(key)) continue;
        seenPairs.add(key);

        const na = nodeMap.get(aId);
        const nb = nodeMap.get(bId);
        const ra = getNodeRect(na);
        const rb = getNodeRect(nb);
        const ax = ra.x + ra.width / 2;
        const ay = ra.y + ra.height / 2;
        const bx = rb.x + rb.width / 2;
        const by = rb.y + rb.height / 2;
        const mx = (ax + bx) / 2;
        const my = (ay + by) / 2;
        const dx = bx - ax;
        const dy = by - ay;
        const len = Math.hypot(dx, dy) || 1;
        // 轻微弯曲弧度，视觉上清晰区分于直线/派发线
        const curve = 22;
        const qx = mx - (dy / len) * curve;
        const qy = my + (dx / len) * curve;
        const lx = 0.25 * ax + 0.5 * qx + 0.25 * bx;
        const ly = 0.25 * ay + 0.5 * qy + 0.25 * by;

        peerParts.push(`
          <g class="ic-peer-group">
            <path class="ic-peer-path"
                  d="M ${ax} ${ay} Q ${qx} ${qy}, ${bx} ${by}"
                  marker-start="url(#ic-dot-peer)"
                  marker-end="url(#ic-dot-peer)"></path>
            <g transform="translate(${lx}, ${ly})" style="pointer-events:none;">
              <rect x="-24" y="-9" width="48" height="18" rx="9" fill="#1b1429" stroke="rgba(188,140,255,0.55)" stroke-width="1"></rect>
              <text x="0" y="3.5" text-anchor="middle" fill="#d2a8ff" font-size="10" font-weight="600">⇄ 互聊</text>
            </g>
          </g>
        `);
      }
    }

    // 2. 有向边（delegate / report）
    const edgeParts = edges.map((edge) => {
      const fromNode = nodeMap.get(edge.from);
      const toNode = nodeMap.get(edge.to);
      const hasReverse = edges.some((o) => o.from === edge.to && o.to === edge.from);
      const geom = computeEdgeGeometry(fromNode, toNode, hasReverse);
      const isReport = edge.kind === "report";
      const isSel = edge.id === selectedEdgeId;
      const marker = isReport ? "url(#ic-arrow-report)" : "url(#ic-arrow-delegate)";
      const labelText = isReport ? "汇报" : "派发";
      const pillFill = isReport ? "#0f2417" : "#0e1d36";
      const pillStroke = isReport ? "#3fb950" : "#58a6ff";
      const textFill = isReport ? "#7ee787" : "#79c0ff";

      return `
        <g data-edge-id="${esc(edge.id)}">
          <path class="ic-edge-hit" d="${geom.d}" data-edge-select="${esc(edge.id)}"></path>
          <path class="ic-edge-path ${edge.kind} ${isSel ? "selected" : ""}" d="${geom.d}" marker-end="${marker}"></path>
          <g class="ic-edge-label-g" transform="translate(${geom.mx}, ${geom.my})" data-edge-select="${esc(edge.id)}">
            <rect x="-20" y="-10" width="40" height="20" rx="10"
                  fill="${pillFill}" stroke="${pillStroke}" stroke-width="${isSel ? 1.8 : 1}"></rect>
            <text x="0" y="3.5" text-anchor="middle" fill="${textFill}" font-size="10.5" font-weight="600">${labelText}</text>
          </g>
        </g>
      `;
    });

    // 3. 拖拽连线预览
    let tempPart = "";
    if (tempEdge) {
      const dx = tempEdge.x2 - tempEdge.x1;
      const bend = clamp(Math.abs(dx) * 0.4, 40, 140);
      const dir = dx >= 0 ? 1 : -1;
      const d = `M ${tempEdge.x1} ${tempEdge.y1} C ${tempEdge.x1 + bend * dir} ${tempEdge.y1}, ${tempEdge.x2 - bend * dir} ${tempEdge.y2}, ${tempEdge.x2} ${tempEdge.y2}`;
      tempPart = `<path class="ic-temp-edge" d="${d}" marker-end="url(#ic-arrow-temp)"></path>`;
    }

    el.edgesSvg.innerHTML = defs + peerParts.join("") + edgeParts.join("") + tempPart;
  }

  function positionEdgePopover() {
    if (!selectedEdgeId) {
      el.edgePopover.style.display = "none";
      return;
    }
    const edge = workspace.canvas.edges.find((e) => e.id === selectedEdgeId);
    if (!edge) {
      selectedEdgeId = null;
      el.edgePopover.style.display = "none";
      return;
    }
    const validNodes = getValidNodes();
    const nodeMap = new Map(validNodes.map((n) => [n.botId, n]));
    const fromNode = nodeMap.get(edge.from);
    const toNode = nodeMap.get(edge.to);
    if (!fromNode || !toNode) {
      selectedEdgeId = null;
      el.edgePopover.style.display = "none";
      return;
    }

    const botMap = getBotMap();
    const fromName = botMap.get(edge.from)?.name || edge.from;
    const toName = botMap.get(edge.to)?.name || edge.to;
    const hasReverse = workspace.canvas.edges.some((o) => o.from === edge.to && o.to === edge.from);
    const geom = computeEdgeGeometry(fromNode, toNode, hasReverse);
    const pos = worldToStage(geom.mx, geom.my);

    const stageW = el.stage.clientWidth || 600;
    const left = clamp(pos.x, 120, Math.max(120, stageW - 120));
    const top = Math.max(76, pos.y);

    const isReport = edge.kind === "report";
    el.edgePopover.style.left = `${left}px`;
    el.edgePopover.style.top = `${top}px`;
    el.edgePopover.style.display = "flex";
    el.edgePopover.innerHTML = `
      <div class="ic-popover-title">
        <span>${esc(fromName)} → ${esc(toName)}</span>
        <span class="ic-tag ${isReport ? "green" : "blue"}">${isReport ? "汇总汇报" : "派发任务"}</span>
      </div>
      <div class="ic-popover-actions">
        <button type="button" class="ic-btn" data-edge-toggle="${esc(edge.id)}" style="flex:1;">
          切换为「${isReport ? "派发任务" : "汇总汇报"}」
        </button>
        <button type="button" class="ic-btn danger" data-edge-delete="${esc(edge.id)}">删除</button>
      </div>
    `;
  }

  /**
   * 生成右侧拓扑摘要与精确协作流向预览。
   */
  function renderInspector() {
    const botMap = getBotMap();
    const validNodes = getValidNodes();
    const nodeMap = new Map(validNodes.map((n) => [n.botId, n]));
    const leaders = validNodes.filter((n) => n.role === "leader");
    const workers = validNodes.filter((n) => n.role === "worker");
    const peerGroups = workspace.canvas.groups.filter((g) => g.peerChat && g.botIds.length >= 2);
    const edges = workspace.canvas.edges.filter((e) => nodeMap.has(e.from) && nodeMap.has(e.to));

    const nameOf = (id) => botMap.get(id)?.name || id;

    // 构造流向预览条目
    const flows = [];
    const warnings = [];

    for (const leader of leaders) {
      const lName = nameOf(leader.botId);
      const delegatedIds = [
        ...new Set(edges.filter((e) => e.from === leader.botId && e.kind === "delegate").map((e) => e.to)),
      ];
      const reportingIds = new Set(
        edges.filter((e) => e.to === leader.botId && e.kind === "report").map((e) => e.from),
      );

      if (delegatedIds.length === 0) {
        warnings.push(`主节点「${lName}」尚未连出任何「派发任务」箭头。`);
        continue;
      }

      const handledWorkers = new Set();

      // 先展示有子成员被此主节点派发的分组
      for (const grp of workspace.canvas.groups) {
        const grpDelegated = (grp.botIds || []).filter((id) => delegatedIds.includes(id));
        if (grpDelegated.length === 0) continue;
        grpDelegated.forEach((id) => handledWorkers.add(id));
        const sep = grp.peerChat && grpDelegated.length >= 2 ? " ⇄ " : "、";
        const membersLabel = grpDelegated.map(nameOf).join(sep);
        const anyReport = grpDelegated.some((id) => reportingIds.has(id));
        const glId = (grp.botIds || []).includes(grp.groupLeaderId) ? grp.groupLeaderId : grp.botIds?.[0] || "";
        const leaderTag = grp.peerChat && grpDelegated.length >= 2 && glId ? ` · 组长:${nameOf(glId)}` : "";
        const visLabel =
          grp.visibilityMode === "full-shared"
            ? "全员原文"
            : grp.visibilityMode === "blind-only"
              ? "仅组长可见"
              : "摘要共享";
        const tail =
          grp.peerChat && grpDelegated.length >= 2
            ? " ──▶ 只读会议室(1跳) · 组长自主决定是否汇报"
            : anyReport
              ? ` ──汇报──▶ 主节点 ${lName}`
              : "（未连回汇报箭头）";
        const roundTag =
          grp.peerChat && grpDelegated.length >= 2 ? ` · ${visLabel} · ≤${grp.maxPeerRounds}轮` : "";
        flows.push(`主节点 ${lName} ──派活──▶ [${grp.name}: ${membersLabel}${leaderTag}${roundTag}]${tail}`);
      }

      // 再展示未在任何分组中的独立子 Agent
      for (const wid of delegatedIds) {
        if (handledWorkers.has(wid)) continue;
        const reportsBack = reportingIds.has(wid);
        const tail = reportsBack ? ` ──汇报──▶ 主节点 ${lName}` : "（单向派发）";
        flows.push(`主节点 ${lName} ──派活──▶ ${nameOf(wid)}${tail}`);
      }
    }

    // 检查未绑定任何派发边的纯汇报或孤立节点
    if (leaders.length === 0 && validNodes.length > 0) {
      warnings.push("当前画布还没有「主 Agent (Leader)」，点击节点右上角角色标签可切换。");
    }
    for (const grp of workspace.canvas.groups) {
      if (grp.peerChat && (grp.botIds || []).length < 2) {
        warnings.push(`分组「${grp.name}」开启了组内互聊，但目前仅含 ${(grp.botIds || []).length} 个子 Agent（需 ≥2 个）。`);
      }
    }

    const delegateCount = edges.filter((e) => e.kind === "delegate").length;
    const reportCount = edges.filter((e) => e.kind === "report").length;

    el.inspBody.innerHTML = `
      <div>
        <div class="ic-insp-sec-title">节点与编排概览</div>
        <div class="ic-stat-grid">
          <div class="ic-stat-box">
            <div class="ic-stat-num" style="color:var(--ic-accent);">${leaders.length}</div>
            <div class="ic-stat-lbl">主 Agent</div>
          </div>
          <div class="ic-stat-box">
            <div class="ic-stat-num" style="color:var(--ic-green);">${workers.length}</div>
            <div class="ic-stat-lbl">子 Agent</div>
          </div>
          <div class="ic-stat-box">
            <div class="ic-stat-num" style="color:var(--ic-purple);">${peerGroups.length}</div>
            <div class="ic-stat-lbl">互聊组</div>
          </div>
        </div>
        <div style="font-size:11px;color:var(--ic-muted);margin-top:6px;text-align:center;">
          派发连线 ${delegateCount} 条 · 汇报连线 ${reportCount} 条
        </div>
      </div>

      <div>
        <div class="ic-insp-sec-title">通信流向预览</div>
        <div class="ic-flow-list">
          ${
            flows.length
              ? flows.map((f) => `<div class="ic-flow-card">${esc(f)}</div>`).join("")
              : `<div class="ic-flow-card" style="color:var(--ic-muted);">尚未建立主从派发链路。连接主节点 → 子节点即可预览编译后的协作拓扑。</div>`
          }
          ${warnings.map((w) => `<div class="ic-flow-warn">⚠ ${esc(w)}</div>`).join("")}
        </div>
      </div>

      <div>
        <div class="ic-insp-sec-title">连线与状态图例</div>
        <div class="ic-legend-list">
          <div class="ic-legend-row"><span class="ic-swatch delegate"></span><span>派发任务（主 → 子，点击可切换/删）</span></div>
          <div class="ic-legend-row"><span class="ic-swatch report"></span><span>汇总汇报（子 → 主，完成后回传）</span></div>
          <div class="ic-legend-row"><span class="ic-swatch peer"></span><span>组内互聊（开启 peerChat 自动生成）</span></div>
          <div class="ic-legend-row"><span class="ic-status-dot is-online"></span><span>在线就绪</span></div>
          <div class="ic-legend-row"><span class="ic-status-dot is-running"></span><span>正在执行任务</span></div>
          <div class="ic-legend-row"><span class="ic-status-dot is-waiting"></span><span>等待卡片拍板 / 限流</span></div>
          <div class="ic-legend-row"><span class="ic-status-dot is-offline"></span><span>离线 / 尚未编译应用</span></div>
        </div>
      </div>

      <div class="ic-kbd-hint">
        <div><kbd>V</kbd> 选择拖拽 · <kbd>L</kbd> 连线 · <kbd>G</kbd> 框选成组</div>
        <div><kbd>Space</kbd>+拖动 或 中键：平移画布</div>
        <div><kbd>滚轮</kbd> 缩放 · <kbd>Delete</kbd> 删除选中连线</div>
      </div>
    `;
  }

  function renderAll() {
    renderToolbarState();
    renderSidebar();
    renderGroups();
    renderNodes();
    renderEdges();
    applyViewportTransform();
    renderInspector();
    positionEdgePopover();
    if (!showDispatchMenu) {
      el.dispatchMenu.style.display = "none";
    }
  }

  /* ==================== 拓扑变更操作 ==================== */

  function findFreeSpot(prefX, prefY) {
    let x = snap(prefX);
    let y = snap(prefY);
    const existing = getValidNodes();
    for (let tries = 0; tries < 25; tries++) {
      const clash = existing.some((n) => Math.abs(n.x - x) < 50 && Math.abs(n.y - y) < 50);
      if (!clash) break;
      x = snap(x + 40);
      y = snap(y + 40);
    }
    return { x, y };
  }

  function addBotToCanvas(botId, worldX = null, worldY = null) {
    const botMap = getBotMap();
    if (!botMap.has(botId)) return;
    if (workspace.canvas.nodes.some((n) => n.botId === botId)) {
      focusNode(botId);
      return;
    }

    let x, y;
    if (worldX !== null && worldY !== null) {
      x = snap(worldX - NODE_W / 2);
      y = snap(worldY - NODE_H_FALLBACK / 2);
    } else {
      const rect = el.stage.getBoundingClientRect();
      const center = screenToWorld(rect.left + rect.width / 2, rect.top + rect.height / 2);
      const spot = findFreeSpot(center.x - NODE_W / 2, center.y - NODE_H_FALLBACK / 2);
      x = spot.x;
      y = spot.y;
    }

    const hasLeader = getValidNodes().some((n) => n.role === "leader");
    workspace.canvas.nodes.push({
      botId,
      x,
      y,
      role: hasLeader ? "worker" : "leader",
    });

    recomputeGroupMembers();
    selectedNodeId = botId;
    renderAll();
    emitChange(false);
    toast(`已将「${botMap.get(botId).name || botId}」加入画布`, "ok");
  }

  function removeNodeFromCanvas(botId) {
    workspace.canvas.nodes = workspace.canvas.nodes.filter((n) => n.botId !== botId);
    workspace.canvas.edges = workspace.canvas.edges.filter((e) => e.from !== botId && e.to !== botId);
    for (const grp of workspace.canvas.groups) {
      grp.botIds = (grp.botIds || []).filter((id) => id !== botId);
    }
    if (selectedNodeId === botId) selectedNodeId = null;
    if (selectedEdgeId && !workspace.canvas.edges.some((e) => e.id === selectedEdgeId)) {
      selectedEdgeId = null;
    }
    renderAll();
    emitChange(false);
  }

  function toggleNodeRole(botId) {
    const node = workspace.canvas.nodes.find((n) => n.botId === botId);
    if (!node) return;
    node.role = node.role === "leader" ? "worker" : "leader";
    recomputeGroupMembers();
    renderAll();
    emitChange(false);
  }

  function createDirectedEdge(fromId, toId) {
    if (!fromId || !toId || fromId === toId) return;
    const fromNode = workspace.canvas.nodes.find((n) => n.botId === fromId);
    const toNode = workspace.canvas.nodes.find((n) => n.botId === toId);
    if (!fromNode || !toNode) return;

    // 默认方向语义：子 -> 主 为 report，其余为 delegate
    let kind = fromNode.role === "worker" && toNode.role === "leader" ? "report" : "delegate";

    // 如果该默认类型已存在，看看另一种类型是否存在；都不重复则创建
    const existsDefault = workspace.canvas.edges.some(
      (e) => e.from === fromId && e.to === toId && e.kind === kind,
    );
    if (existsDefault) {
      const alt = kind === "delegate" ? "report" : "delegate";
      const existsAlt = workspace.canvas.edges.some(
        (e) => e.from === fromId && e.to === toId && e.kind === alt,
      );
      if (existsAlt) {
        toast("这两个节点之间已存在相同连线", "err");
        return;
      }
      kind = alt;
    }

    const edge = { id: uid("edge"), from: fromId, to: toId, kind };
    workspace.canvas.edges.push(edge);
    selectedEdgeId = edge.id;
    renderEdges();
    renderInspector();
    positionEdgePopover();
    emitChange(false);
    toast(kind === "delegate" ? "已创建「派发任务」连线" : "已创建「汇总汇报」连线", "ok");
  }

  function toggleEdgeKind(edgeId) {
    const edge = workspace.canvas.edges.find((e) => e.id === edgeId);
    if (!edge) return;
    const nextKind = edge.kind === "delegate" ? "report" : "delegate";
    const dup = workspace.canvas.edges.some(
      (e) => e.id !== edgeId && e.from === edge.from && e.to === edge.to && e.kind === nextKind,
    );
    if (dup) {
      toast("该方向已存在另一条同类型连线", "err");
      return;
    }
    edge.kind = nextKind;
    renderEdges();
    renderInspector();
    positionEdgePopover();
    emitChange(false);
  }

  function deleteEdge(edgeId) {
    workspace.canvas.edges = workspace.canvas.edges.filter((e) => e.id !== edgeId);
    if (selectedEdgeId === edgeId) selectedEdgeId = null;
    renderEdges();
    renderInspector();
    positionEdgePopover();
    emitChange(false);
  }

  function applyQuickMasterSubLayout() {
    const bots = workspace.bots || [];
    if (bots.length < 2) {
      toast("至少需要 2 个 Bot 卡片才能生成示例主从布局", "err");
      return;
    }
    const leaderBot = bots[0];
    const workerBots = bots.slice(1, Math.min(bots.length, 5));

    const workerStartY = 100;
    const workerGapY = 190;
    const totalWorkerH = (workerBots.length - 1) * workerGapY + NODE_H_FALLBACK;
    const leaderY = snap(workerStartY + (totalWorkerH - NODE_H_FALLBACK) / 2);

    const nodes = [
      { botId: leaderBot.id, x: 60, y: leaderY, role: "leader" },
      ...workerBots.map((b, i) => ({
        botId: b.id,
        x: 490,
        y: snap(workerStartY + i * workerGapY),
        role: "worker",
      })),
    ];

    const edges = [];
    for (const wb of workerBots) {
      edges.push({ id: uid("edge"), from: leaderBot.id, to: wb.id, kind: "delegate" });
      edges.push({ id: uid("edge"), from: wb.id, to: leaderBot.id, kind: "report" });
    }

    const groups = [];
    if (workerBots.length >= 2) {
      groups.push({
        id: "g1",
        name: "协作小组 1",
        x: 400,
        y: workerStartY - 60,
        width: 430,
        height: totalWorkerH + 96,
        botIds: workerBots.map((b) => b.id),
        peerChat: true,
        maxPeerRounds: 2,
      });
    }

    workspace.canvas.nodes = nodes;
    workspace.canvas.edges = edges;
    workspace.canvas.groups = groups;
    selectedEdgeId = null;
    selectedNodeId = leaderBot.id;
    renderAll();
    fitView();
    emitChange(false);
    toast("已放入示例主从协作布局，点击「校验并应用到中台」即可生效", "ok");
  }

  function focusNode(botId) {
    const node = workspace.canvas.nodes.find((n) => n.botId === botId);
    if (!node) return;
    const rect = el.stage.getBoundingClientRect();
    if (rect.width < 10 || rect.height < 10) return;
    const vp = workspace.canvas.viewport;
    const r = getNodeRect(node);
    vp.x = Math.round(rect.width / 2 - (r.x + r.width / 2) * vp.zoom);
    vp.y = Math.round(rect.height / 2 - (r.y + r.height / 2) * vp.zoom);
    selectedNodeId = botId;
    applyViewportTransform();
    const nodeEl = el.nodesLayer.querySelector(`[data-node-id="${CSS.escape(botId)}"]`);
    if (nodeEl) {
      nodeEl.classList.remove("is-flash");
      void nodeEl.offsetWidth;
      nodeEl.classList.add("is-flash");
    }
    scheduleViewportPersist();
  }

  function zoomAround(factor, clientX = null, clientY = null) {
    const rect = el.stage.getBoundingClientRect();
    if (rect.width < 10 || rect.height < 10) return;
    const cx = clientX !== null ? clientX - rect.left : rect.width / 2;
    const cy = clientY !== null ? clientY - rect.top : rect.height / 2;
    const vp = workspace.canvas.viewport;
    const nextZoom = clamp(Number((vp.zoom * factor).toFixed(3)), MIN_ZOOM, MAX_ZOOM);
    if (nextZoom === vp.zoom) return;
    const wx = (cx - vp.x) / vp.zoom;
    const wy = (cy - vp.y) / vp.zoom;
    vp.zoom = nextZoom;
    vp.x = Math.round(cx - wx * nextZoom);
    vp.y = Math.round(cy - wy * nextZoom);
    applyViewportTransform();
    scheduleViewportPersist();
  }

  function fitView() {
    const rect = el.stage.getBoundingClientRect();
    if (rect.width < 20 || rect.height < 20) return;

    const validNodes = getValidNodes();
    const groups = workspace.canvas.groups;
    if (validNodes.length === 0 && groups.length === 0) {
      workspace.canvas.viewport = { x: 40, y: 40, zoom: 1 };
      applyViewportTransform();
      return;
    }

    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;

    for (const n of validNodes) {
      const r = getNodeRect(n);
      minX = Math.min(minX, r.x);
      minY = Math.min(minY, r.y);
      maxX = Math.max(maxX, r.x + r.width);
      maxY = Math.max(maxY, r.y + r.height);
    }
    for (const g of groups) {
      minX = Math.min(minX, g.x);
      minY = Math.min(minY, g.y);
      maxX = Math.max(maxX, g.x + g.width);
      maxY = Math.max(maxY, g.y + g.height);
    }

    const contentW = Math.max(120, maxX - minX);
    const contentH = Math.max(120, maxY - minY);
    const pad = 64;
    const zoom = clamp(
      Math.min((rect.width - pad * 2) / contentW, (rect.height - pad * 2) / contentH, 1.15),
      MIN_ZOOM,
      MAX_ZOOM,
    );
    const x = Math.round((rect.width - contentW * zoom) / 2 - minX * zoom);
    const y = Math.round((rect.height - contentH * zoom) / 2 - minY * zoom);

    workspace.canvas.viewport = { x, y, zoom: Number(zoom.toFixed(3)) };
    applyViewportTransform();
    scheduleViewportPersist();
  }

  /* ==================== 交互事件绑定 ==================== */

  // 工具栏点击
  root.addEventListener("click", async (e) => {
    const target = e.target;

    // 关闭派活选择菜单（如果点到外部）
    if (showDispatchMenu && !target.closest('[data-role="dispatch-menu"]') && !target.closest('[data-action="dispatch"]')) {
      showDispatchMenu = false;
      el.dispatchMenu.style.display = "none";
    }

    const modeBtn = target.closest("[data-mode]");
    if (modeBtn) {
      setMode(modeBtn.dataset.mode);
      return;
    }

    const zoomBtn = target.closest("[data-zoom]");
    if (zoomBtn) {
      const z = zoomBtn.dataset.zoom;
      if (z === "in") zoomAround(1.18);
      else if (z === "out") zoomAround(1 / 1.18);
      else if (z === "reset") {
        const rect = el.stage.getBoundingClientRect();
        const vp = workspace.canvas.viewport;
        const cx = (rect.width || 600) / 2;
        const cy = (rect.height || 400) / 2;
        const wx = (cx - vp.x) / vp.zoom;
        const wy = (cy - vp.y) / vp.zoom;
        vp.zoom = 1;
        vp.x = Math.round(cx - wx);
        vp.y = Math.round(cy - wy);
        applyViewportTransform();
        scheduleViewportPersist();
      }
      return;
    }

    const actionBtn = target.closest("[data-action]");
    if (actionBtn) {
      const act = actionBtn.dataset.action;
      if (act === "fit") {
        fitView();
        return;
      }
      if (act === "meetings") {
        onOpenMeetings?.();
        return;
      }
      if (act === "quick-layout") {
        applyQuickMasterSubLayout();
        return;
      }
      if (act === "toggle-inspector") {
        inspectorCollapsed = !inspectorCollapsed;
        el.inspector.classList.toggle("collapsed", inspectorCollapsed);
        el.inspToggle.textContent = inspectorCollapsed ? "«" : "»";
        return;
      }
      if (act === "compile") {
        if (isCompiling) return;
        isCompiling = true;
        renderToolbarState();
        try {
          // 编译前先确保当前画布已落盘
          await Promise.resolve(onChange?.(deepClone(workspace), false));
          await Promise.resolve(onCompile?.());
          hasUnappliedChanges = false;
        } catch (err) {
          toast(err?.message || "编译应用失败", "err");
        } finally {
          isCompiling = false;
          renderToolbarState();
        }
        return;
      }
      if (act === "dispatch") {
        const leaders = getValidNodes().filter((n) => n.role === "leader");
        if (leaders.length === 0) {
          toast("请先将画布上至少一个 Bot 切换为「主 Agent」", "err");
          return;
        }
        if (leaders.length === 1) {
          onDispatchLeader?.(leaders[0].botId);
          return;
        }
        // 多个主节点时弹出快捷菜单选择
        const botMap = getBotMap();
        showDispatchMenu = !showDispatchMenu;
        if (showDispatchMenu) {
          el.dispatchMenu.innerHTML = `
            <div class="ic-dispatch-menu-title">选择要派活的主 Agent：</div>
            ${leaders
              .map(
                (l) => `
              <button type="button" class="ic-btn" data-dispatch-pick="${esc(l.botId)}" style="justify-content:flex-start;">
                👑 ${esc(botMap.get(l.botId)?.name || l.botId)}
              </button>`,
              )
              .join("")}
          `;
          el.dispatchMenu.style.display = "flex";
        } else {
          el.dispatchMenu.style.display = "none";
        }
        return;
      }
    }

    const pickLeader = target.closest("[data-dispatch-pick]");
    if (pickLeader) {
      showDispatchMenu = false;
      el.dispatchMenu.style.display = "none";
      onDispatchLeader?.(pickLeader.dataset.dispatchPick);
      return;
    }

    // 侧边栏加入画布 / 定位
    const addBotBtn = target.closest("[data-add-bot]");
    if (addBotBtn) {
      e.stopPropagation();
      addBotToCanvas(addBotBtn.dataset.addBot);
      return;
    }
    const paletteItem = target.closest("[data-palette-bot]");
    if (paletteItem && paletteItem.classList.contains("on-canvas")) {
      focusNode(paletteItem.dataset.paletteBot);
      return;
    }

    // 节点快捷操作
    const roleBtn = target.closest("[data-toggle-role]");
    if (roleBtn) {
      e.stopPropagation();
      toggleNodeRole(roleBtn.dataset.toggleRole);
      return;
    }
    const inspectBtn = target.closest("[data-inspect-bot]");
    if (inspectBtn) {
      e.stopPropagation();
      onInspectBot?.(inspectBtn.dataset.inspectBot);
      return;
    }
    const removeBtn = target.closest("[data-remove-node]");
    if (removeBtn) {
      e.stopPropagation();
      removeNodeFromCanvas(removeBtn.dataset.removeNode);
      return;
    }

    const groupMeetBtn = target.closest("[data-group-meet]");
    if (groupMeetBtn) {
      e.stopPropagation();
      const grp = workspace.canvas.groups.find((g) => g.id === groupMeetBtn.dataset.groupMeet);
      if (grp) onStartMeeting?.(deepClone(grp));
      return;
    }

    // 分组删除
    const groupDelBtn = target.closest("[data-group-del]");
    if (groupDelBtn) {
      e.stopPropagation();
      const gid = groupDelBtn.dataset.groupDel;
      workspace.canvas.groups = workspace.canvas.groups.filter((g) => g.id !== gid);
      renderAll();
      emitChange(false);
      toast("已移除分组框（节点已保留）", "ok");
      return;
    }

    // 边选中与浮窗操作
    const edgeSel = target.closest("[data-edge-select]");
    if (edgeSel) {
      e.stopPropagation();
      selectedEdgeId = edgeSel.getAttribute("data-edge-select");
      renderEdges();
      positionEdgePopover();
      return;
    }
    const edgeToggle = target.closest("[data-edge-toggle]");
    if (edgeToggle) {
      e.stopPropagation();
      toggleEdgeKind(edgeToggle.dataset.edgeToggle);
      return;
    }
    const edgeDel = target.closest("[data-edge-delete]");
    if (edgeDel) {
      e.stopPropagation();
      deleteEdge(edgeDel.dataset.edgeDelete);
      return;
    }
  });

  // 分组控件变更（重命名、peerChat 开关、最大互聊轮次）
  el.groupsLayer.addEventListener("change", (e) => {
    const target = e.target;
    if (target.matches("[data-group-name]")) {
      const grp = workspace.canvas.groups.find((g) => g.id === target.dataset.groupName);
      if (!grp) return;
      grp.name = target.value.trim() || grp.name;
      target.value = grp.name;
      renderInspector();
      emitChange(false);
      return;
    }
    if (target.matches("[data-group-peer]")) {
      const grp = workspace.canvas.groups.find((g) => g.id === target.dataset.groupPeer);
      if (!grp) return;
      grp.peerChat = Boolean(target.checked);
      if (grp.peerChat && (!grp.groupLeaderId || !(grp.botIds || []).includes(grp.groupLeaderId))) {
        grp.groupLeaderId = grp.botIds?.[0] || "";
      }
      renderAll();
      emitChange(false);
      return;
    }
    if (target.matches("[data-group-leader]")) {
      const grp = workspace.canvas.groups.find((g) => g.id === target.dataset.groupLeader);
      if (!grp) return;
      grp.groupLeaderId = target.value;
      renderAll();
      emitChange(false);
      return;
    }
    if (target.matches("[data-group-visibility]")) {
      const grp = workspace.canvas.groups.find((g) => g.id === target.dataset.groupVisibility);
      if (!grp) return;
      grp.visibilityMode = target.value;
      renderInspector();
      emitChange(false);
      return;
    }
    if (target.matches("[data-group-rounds]")) {
      const grp = workspace.canvas.groups.find((g) => g.id === target.dataset.groupRounds);
      if (!grp) return;
      grp.maxPeerRounds = clamp(Number(target.value) || 3, 1, 10);
      renderToolbarState();
      renderInspector();
      emitChange(false);
    }
  });

  // 防止点击分组内表单元素触发拖动
  el.groupsLayer.addEventListener("pointerdown", (e) => {
    if (e.target.closest("input, select, button, label")) {
      e.stopPropagation();
    }
  });

  /* ==================== 侧边栏拖拽投放 ==================== */

  el.sideList.addEventListener("dragstart", (e) => {
    const item = e.target.closest("[data-palette-bot]");
    if (!item || item.getAttribute("draggable") !== "true") return;
    e.dataTransfer.setData("text/x-autoloop-bot", item.dataset.paletteBot);
    e.dataTransfer.effectAllowed = "copy";
  });

  el.stage.addEventListener("dragover", (e) => {
    if (e.dataTransfer.types.includes("text/x-autoloop-bot")) {
      e.preventDefault();
      e.dataTransfer.dropEffect = "copy";
      el.stage.classList.add("drag-over");
    }
  });

  el.stage.addEventListener("dragleave", () => {
    el.stage.classList.remove("drag-over");
  });

  el.stage.addEventListener("drop", (e) => {
    el.stage.classList.remove("drag-over");
    const botId = e.dataTransfer.getData("text/x-autoloop-bot");
    if (!botId) return;
    e.preventDefault();
    const worldPos = screenToWorld(e.clientX, e.clientY);
    addBotToCanvas(botId, worldPos.x, worldPos.y);
  });

  /* ==================== 滚轮缩放 ==================== */

  el.stage.addEventListener(
    "wheel",
    (e) => {
      e.preventDefault();
      const factor = e.deltaY < 0 ? 1.1 : 1 / 1.1;
      zoomAround(factor, e.clientX, e.clientY);
    },
    { passive: false },
  );

  /* ==================== Pointer 拖拽：平移 / 节点 / 分组 / 连线 / 框选 ==================== */

  function findNodeAtWorld(wx, wy, excludeBotId = null) {
    const validNodes = getValidNodes();
    for (let i = validNodes.length - 1; i >= 0; i--) {
      const n = validNodes[i];
      if (n.botId === excludeBotId) continue;
      const r = getNodeRect(n);
      if (wx >= r.x - 10 && wx <= r.x + r.width + 10 && wy >= r.y - 10 && wy <= r.y + r.height + 10) {
        return n;
      }
    }
    return null;
  }

  function highlightConnectTarget(botId) {
    for (const nodeEl of el.nodesLayer.querySelectorAll(".ic-node.connect-target")) {
      nodeEl.classList.remove("connect-target");
    }
    if (botId) {
      const targetEl = el.nodesLayer.querySelector(`[data-node-id="${CSS.escape(botId)}"]`);
      if (targetEl) targetEl.classList.add("connect-target");
    }
  }

  function renderMarqueeDom() {
    let mq = el.world.querySelector(".ic-marquee");
    if (!marqueeRect) {
      if (mq) mq.remove();
      return;
    }
    if (!mq) {
      mq = document.createElement("div");
      mq.className = "ic-marquee";
      el.world.appendChild(mq);
    }
    mq.style.left = `${marqueeRect.x}px`;
    mq.style.top = `${marqueeRect.y}px`;
    mq.style.width = `${marqueeRect.width}px`;
    mq.style.height = `${marqueeRect.height}px`;
  }

  function finishInteraction(e) {
    if (!activeDrag) return;
    const drag = activeDrag;
    activeDrag = null;
    isInteracting = false;

    try {
      if (e && el.stage.hasPointerCapture?.(e.pointerId)) {
        el.stage.releasePointerCapture(e.pointerId);
      }
    } catch {
      // 忽略已释放的 pointer capture
    }

    el.stage.classList.remove("is-panning");

    if (drag.type === "pan") {
      if (drag.moved) scheduleViewportPersist();
    } else if (drag.type === "node") {
      if (drag.moved) {
        recomputeGroupMembers();
        renderAll();
        emitChange(false);
      }
    } else if (drag.type === "group") {
      if (drag.moved) {
        recomputeGroupMembers();
        renderAll();
        emitChange(false);
      }
    } else if (drag.type === "resize") {
      if (drag.moved) {
        recomputeGroupMembers();
        renderAll();
        emitChange(false);
      }
    } else if (drag.type === "connect") {
      const hovered = tempEdge?.hoverBotId || null;
      tempEdge = null;
      highlightConnectTarget(null);
      if (hovered && hovered !== drag.fromBotId) {
        createDirectedEdge(drag.fromBotId, hovered);
      } else {
        renderEdges();
      }
    } else if (drag.type === "marquee") {
      const rect = marqueeRect;
      marqueeRect = null;
      renderMarqueeDom();
      if (rect && rect.width >= 40 && rect.height >= 40) {
        const grp = {
          id: nextGroupId(workspace.canvas.groups),
          name: `协作组 ${workspace.canvas.groups.length + 1}`,
          x: snap(rect.x),
          y: snap(rect.y),
          width: Math.max(320, snap(rect.width)),
          height: Math.max(180, snap(rect.height)),
          botIds: [],
          peerChat: true,
          groupLeaderId: "",
          visibilityMode: "leader-summary",
          maxPeerRounds: 3,
        };
        workspace.canvas.groups.push(grp);
        recomputeGroupMembers();
        setMode("select");
        renderAll();
        emitChange(false);
        toast(`已创建「${grp.name}」（包含 ${grp.botIds.length} 个子 Agent）`, "ok");
      }
    }

    if (pendingWorkspace) {
      const next = pendingWorkspace;
      pendingWorkspace = null;
      workspace = normalizeWorkspace(next);
      renderAll();
    }
  }

  el.stage.addEventListener("pointerdown", (e) => {
    // 点击浮窗本身不触发画布拖拽
    if (e.target.closest('[data-role="edge-popover"]')) return;
    if (e.target.closest('[data-role="empty-hint"]')) return;

    // 1. 中键或按住 Space：强制平移画布
    if (e.button === 1 || (e.button === 0 && spacePressed)) {
      e.preventDefault();
      isInteracting = true;
      el.stage.classList.add("is-panning");
      el.stage.setPointerCapture?.(e.pointerId);
      activeDrag = {
        type: "pan",
        pointerId: e.pointerId,
        startX: e.clientX,
        startY: e.clientY,
        origX: workspace.canvas.viewport.x,
        origY: workspace.canvas.viewport.y,
        moved: false,
      };
      return;
    }

    if (e.button !== 0) return;

    // 2. 点击端口圆点：从输出端口拖出创建连线
    const portEl = e.target.closest("[data-port]");
    if (portEl && portEl.dataset.port === "out") {
      e.preventDefault();
      e.stopPropagation();
      const fromBotId = portEl.dataset.portBot;
      const worldPt = screenToWorld(e.clientX, e.clientY);
      isInteracting = true;
      selectedEdgeId = null;
      positionEdgePopover();
      el.stage.setPointerCapture?.(e.pointerId);
      tempEdge = { fromBotId, x1: worldPt.x, y1: worldPt.y, x2: worldPt.x, y2: worldPt.y, hoverBotId: null };
      activeDrag = { type: "connect", pointerId: e.pointerId, fromBotId };
      renderEdges();
      return;
    }

    // 3. 连线模式 (L)：从任意节点拖向另一节点
    if (mode === "connect") {
      const nodeEl = e.target.closest("[data-node-id]");
      if (nodeEl && !e.target.closest("button")) {
        e.preventDefault();
        e.stopPropagation();
        const fromBotId = nodeEl.dataset.nodeId;
        const fromNode = workspace.canvas.nodes.find((n) => n.botId === fromBotId);
        if (!fromNode) return;
        const r = getNodeRect(fromNode);
        const worldPt = screenToWorld(e.clientX, e.clientY);
        isInteracting = true;
        selectedEdgeId = null;
        positionEdgePopover();
        el.stage.setPointerCapture?.(e.pointerId);
        tempEdge = {
          fromBotId,
          x1: r.x + r.width / 2,
          y1: r.y + r.height / 2,
          x2: worldPt.x,
          y2: worldPt.y,
          hoverBotId: null,
        };
        activeDrag = { type: "connect", pointerId: e.pointerId, fromBotId };
        renderEdges();
        return;
      }
    }

    // 4. 框选成组模式 (G)：拖出矩形框
    if (mode === "group" && !e.target.closest("button, input, select")) {
      e.preventDefault();
      const startW = screenToWorld(e.clientX, e.clientY);
      isInteracting = true;
      selectedEdgeId = null;
      positionEdgePopover();
      el.stage.setPointerCapture?.(e.pointerId);
      marqueeRect = { x: startW.x, y: startW.y, width: 0, height: 0 };
      activeDrag = { type: "marquee", pointerId: e.pointerId, startX: startW.x, startY: startW.y };
      renderMarqueeDom();
      return;
    }

    // 5. 拖拽节点头部
    const nodeHeader = e.target.closest("[data-node-drag]");
    if (nodeHeader && !e.target.closest("button")) {
      e.preventDefault();
      e.stopPropagation();
      const botId = nodeHeader.dataset.nodeDrag;
      const node = workspace.canvas.nodes.find((n) => n.botId === botId);
      if (!node) return;
      selectedNodeId = botId;
      selectedEdgeId = null;
      positionEdgePopover();
      for (const nEl of el.nodesLayer.querySelectorAll(".ic-node")) {
        nEl.classList.toggle("is-selected", nEl.dataset.nodeId === botId);
      }
      isInteracting = true;
      el.stage.setPointerCapture?.(e.pointerId);
      activeDrag = {
        type: "node",
        pointerId: e.pointerId,
        botId,
        startX: e.clientX,
        startY: e.clientY,
        origX: node.x,
        origY: node.y,
        moved: false,
      };
      return;
    }

    // 6. 调整分组框大小
    const groupResize = e.target.closest("[data-group-resize]");
    if (groupResize) {
      e.preventDefault();
      e.stopPropagation();
      const gid = groupResize.dataset.groupResize;
      const grp = workspace.canvas.groups.find((g) => g.id === gid);
      if (!grp) return;
      isInteracting = true;
      el.stage.setPointerCapture?.(e.pointerId);
      activeDrag = {
        type: "resize",
        pointerId: e.pointerId,
        groupId: gid,
        startX: e.clientX,
        startY: e.clientY,
        origW: grp.width,
        origH: grp.height,
        moved: false,
      };
      return;
    }

    // 7. 拖拽分组头部（同步移动内部成员节点）
    const groupHeader = e.target.closest("[data-group-drag]");
    if (groupHeader && !e.target.closest("input, select, button, label")) {
      e.preventDefault();
      e.stopPropagation();
      const gid = groupHeader.dataset.groupDrag;
      const grp = workspace.canvas.groups.find((g) => g.id === gid);
      if (!grp) return;
      isInteracting = true;
      selectedEdgeId = null;
      positionEdgePopover();
      el.stage.setPointerCapture?.(e.pointerId);
      const memberSet = new Set(grp.botIds || []);
      for (const n of getValidNodes()) {
        if (n.role !== "worker") continue;
        const r = getNodeRect(n);
        const cx = r.x + r.width / 2;
        const cy = r.y + r.height / 2;
        if (cx >= grp.x && cx <= grp.x + grp.width && cy >= grp.y && cy <= grp.y + grp.height) {
          memberSet.add(n.botId);
        }
      }
      const memberOrigins = [...memberSet]
        .map((id) => workspace.canvas.nodes.find((n) => n.botId === id))
        .filter(Boolean)
        .map((n) => ({ botId: n.botId, x: n.x, y: n.y }));
      activeDrag = {
        type: "group",
        pointerId: e.pointerId,
        groupId: gid,
        startX: e.clientX,
        startY: e.clientY,
        origX: grp.x,
        origY: grp.y,
        memberOrigins,
        moved: false,
      };
      return;
    }

    // 8. 点击边标签或命中区域由 click 事件处理，不启动平移
    if (e.target.closest("[data-edge-select]")) return;

    // 9. 点击节点主体（非按钮）选中节点
    const anyNode = e.target.closest("[data-node-id]");
    if (anyNode) {
      selectedNodeId = anyNode.dataset.nodeId;
      selectedEdgeId = null;
      positionEdgePopover();
      for (const nEl of el.nodesLayer.querySelectorAll(".ic-node")) {
        nEl.classList.toggle("is-selected", nEl.dataset.nodeId === selectedNodeId);
      }
      renderEdges();
      return;
    }

    // 10. 空白处拖拽：平移画布并取消选中
    if (selectedEdgeId || selectedNodeId) {
      selectedEdgeId = null;
      selectedNodeId = null;
      for (const nEl of el.nodesLayer.querySelectorAll(".ic-node.is-selected")) {
        nEl.classList.remove("is-selected");
      }
      positionEdgePopover();
      renderEdges();
    }

    isInteracting = true;
    el.stage.classList.add("is-panning");
    el.stage.setPointerCapture?.(e.pointerId);
    activeDrag = {
      type: "pan",
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      origX: workspace.canvas.viewport.x,
      origY: workspace.canvas.viewport.y,
      moved: false,
    };
  });

  el.stage.addEventListener("pointermove", (e) => {
    if (!activeDrag || activeDrag.pointerId !== e.pointerId) return;
    const zoom = workspace.canvas.viewport.zoom;

    if (activeDrag.type === "pan") {
      const dx = e.clientX - activeDrag.startX;
      const dy = e.clientY - activeDrag.startY;
      if (Math.abs(dx) > 2 || Math.abs(dy) > 2) activeDrag.moved = true;
      workspace.canvas.viewport.x = Math.round(activeDrag.origX + dx);
      workspace.canvas.viewport.y = Math.round(activeDrag.origY + dy);
      applyViewportTransform();
      return;
    }

    if (activeDrag.type === "node") {
      const dx = (e.clientX - activeDrag.startX) / zoom;
      const dy = (e.clientY - activeDrag.startY) / zoom;
      if (Math.abs(dx) > 2 || Math.abs(dy) > 2) activeDrag.moved = true;
      const node = workspace.canvas.nodes.find((n) => n.botId === activeDrag.botId);
      if (!node) return;
      node.x = snap(activeDrag.origX + dx);
      node.y = snap(activeDrag.origY + dy);
      const nodeEl = el.nodesLayer.querySelector(`[data-node-id="${CSS.escape(node.botId)}"]`);
      if (nodeEl) {
        nodeEl.style.left = `${node.x}px`;
        nodeEl.style.top = `${node.y}px`;
      }
      renderEdges();
      return;
    }

    if (activeDrag.type === "group") {
      const dx = (e.clientX - activeDrag.startX) / zoom;
      const dy = (e.clientY - activeDrag.startY) / zoom;
      if (Math.abs(dx) > 2 || Math.abs(dy) > 2) activeDrag.moved = true;
      const grp = workspace.canvas.groups.find((g) => g.id === activeDrag.groupId);
      if (!grp) return;
      const nextX = snap(activeDrag.origX + dx);
      const nextY = snap(activeDrag.origY + dy);
      const stepX = nextX - activeDrag.origX;
      const stepY = nextY - activeDrag.origY;
      grp.x = nextX;
      grp.y = nextY;
      const grpEl = el.groupsLayer.querySelector(`[data-group-id="${CSS.escape(grp.id)}"]`);
      if (grpEl) {
        grpEl.style.left = `${grp.x}px`;
        grpEl.style.top = `${grp.y}px`;
      }
      for (const m of activeDrag.memberOrigins) {
        const node = workspace.canvas.nodes.find((n) => n.botId === m.botId);
        if (!node) continue;
        node.x = m.x + stepX;
        node.y = m.y + stepY;
        const nEl = el.nodesLayer.querySelector(`[data-node-id="${CSS.escape(node.botId)}"]`);
        if (nEl) {
          nEl.style.left = `${node.x}px`;
          nEl.style.top = `${node.y}px`;
        }
      }
      renderEdges();
      return;
    }

    if (activeDrag.type === "resize") {
      const dx = (e.clientX - activeDrag.startX) / zoom;
      const dy = (e.clientY - activeDrag.startY) / zoom;
      if (Math.abs(dx) > 2 || Math.abs(dy) > 2) activeDrag.moved = true;
      const grp = workspace.canvas.groups.find((g) => g.id === activeDrag.groupId);
      if (!grp) return;
      grp.width = Math.max(200, snap(activeDrag.origW + dx));
      grp.height = Math.max(150, snap(activeDrag.origH + dy));
      const grpEl = el.groupsLayer.querySelector(`[data-group-id="${CSS.escape(grp.id)}"]`);
      if (grpEl) {
        grpEl.style.width = `${grp.width}px`;
        grpEl.style.height = `${grp.height}px`;
      }
      return;
    }

    if (activeDrag.type === "connect" && tempEdge) {
      const worldPt = screenToWorld(e.clientX, e.clientY);
      tempEdge.x2 = worldPt.x;
      tempEdge.y2 = worldPt.y;
      const targetNode = findNodeAtWorld(worldPt.x, worldPt.y, activeDrag.fromBotId);
      tempEdge.hoverBotId = targetNode ? targetNode.botId : null;
      highlightConnectTarget(tempEdge.hoverBotId);
      renderEdges();
      return;
    }

    if (activeDrag.type === "marquee") {
      const curW = screenToWorld(e.clientX, e.clientY);
      marqueeRect = {
        x: Math.min(activeDrag.startX, curW.x),
        y: Math.min(activeDrag.startY, curW.y),
        width: Math.abs(curW.x - activeDrag.startX),
        height: Math.abs(curW.y - activeDrag.startY),
      };
      renderMarqueeDom();
    }
  });

  el.stage.addEventListener("pointerup", finishInteraction);
  el.stage.addEventListener("pointercancel", finishInteraction);

  /* ==================== 键盘快捷键 ==================== */

  function isCanvasVisible() {
    return root.isConnected && root.offsetParent !== null;
  }

  function isTypingTarget(target) {
    if (!target) return false;
    const tag = target.tagName;
    return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target.isContentEditable;
  }

  function onKeyDown(e) {
    if (!isCanvasVisible() || isTypingTarget(e.target)) return;
    if (e.code === "Space" && !e.repeat) {
      spacePressed = true;
      el.stage.classList.add("is-panning");
      e.preventDefault();
      return;
    }
    const key = e.key.toLowerCase();
    if (key === "v" && !e.ctrlKey && !e.metaKey) {
      setMode("select");
    } else if (key === "l" && !e.ctrlKey && !e.metaKey) {
      setMode("connect");
    } else if (key === "g" && !e.ctrlKey && !e.metaKey) {
      setMode("group");
    } else if (e.key === "Escape") {
      if (selectedEdgeId) {
        selectedEdgeId = null;
        renderEdges();
        positionEdgePopover();
      }
      if (showDispatchMenu) {
        showDispatchMenu = false;
        el.dispatchMenu.style.display = "none";
      }
      if (mode !== "select") setMode("select");
    } else if ((e.key === "Delete" || e.key === "Backspace") && selectedEdgeId) {
      e.preventDefault();
      deleteEdge(selectedEdgeId);
    }
  }

  function onKeyUp(e) {
    if (e.code === "Space") {
      spacePressed = false;
      if (!activeDrag || activeDrag.type !== "pan") {
        el.stage.classList.remove("is-panning");
      }
    }
  }

  window.addEventListener("keydown", onKeyDown);
  window.addEventListener("keyup", onKeyUp);

  // 容器尺寸变化时刷新位置与节点高度
  if (typeof ResizeObserver === "function") {
    const ro = new ResizeObserver(() => {
      if (!isCanvasVisible()) return;
      let changed = false;
      for (const nodeEl of el.nodesLayer.querySelectorAll(".ic-node")) {
        const id = nodeEl.dataset.nodeId;
        if (id && nodeEl.offsetHeight > 40 && nodeHeights.get(id) !== nodeEl.offsetHeight) {
          nodeHeights.set(id, nodeEl.offsetHeight);
          changed = true;
        }
      }
      if (changed) renderEdges();
      if (selectedEdgeId) positionEdgePopover();
    });
    ro.observe(el.stage);
  }

  /* ==================== 初始渲染与对外控制器 ==================== */

  setMode("select");
  renderAll();

  return {
    render() {
      const latestWs = getWorkspace?.();
      if (latestWs) workspace = normalizeWorkspace(latestWs);
      const latestSt = getState?.();
      if (latestSt !== undefined) state = latestSt;
      renderAll();
    },

    fitView() {
      fitView();
    },

    setWorkspace(ws) {
      if (!ws) return;
      if (isInteracting) {
        pendingWorkspace = ws;
        return;
      }
      workspace = normalizeWorkspace(ws);
      renderAll();
    },

    setState(st) {
      state = st || null;
      if (isInteracting) return;
      updateNodeStatusOnly();
    },
  };
}
